-- Fase 17 — Nexxa white-label (multi-loja) + venda por peso + variações.
--
-- Incremental e não destrutiva: nenhuma tabela/coluna é apagada e nenhum dado
-- existente é removido. Linhas atuais de products/categories/orders recebem
-- backfill para a loja padrão (slug 'nexxa-ecommerce'). store_id continua
-- NULLABLE nesta fase (produtos/categorias/pedidos legados ou de sincronização
-- podem chegar sem loja); a leitura pública trata store_id NULL como visível e
-- loja inativa como oculta.
--
-- ATENÇÃO AO DEPLOY: o código desta fase (catálogo/admin/CSV) espera estas
-- colunas. O catálogo público tem fallback para o select legado se a migration
-- ainda não tiver sido aplicada, mas o painel administrativo e a importação
-- CSV com os campos novos exigem a migration aplicada antes do uso.
-- product_costs NÃO muda: custo continua privado (só admin, sem leitura pública).

-- ---------------------------------------------------------------------------
-- Lojas (tenant white-label)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.stores (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9-]{1,80}$'),
  name text NOT NULL CHECK (char_length(name) BETWEEN 2 AND 120),
  logo_url text CHECK (logo_url IS NULL OR (logo_url ~ '^https://' AND char_length(logo_url) <= 1000)),
  primary_color text CHECK (primary_color IS NULL OR primary_color ~ '^#[0-9a-fA-F]{6}$'),
  contact_whatsapp text CHECK (contact_whatsapp IS NULL OR contact_whatsapp ~ '^[0-9]{10,15}$'),
  contact_email text CHECK (contact_email IS NULL OR (char_length(contact_email) <= 160 AND contact_email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$')),
  address text CHECK (address IS NULL OR char_length(address) <= 400),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT ON public.stores TO anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.stores TO authenticated;
GRANT ALL ON public.stores TO service_role;
ALTER TABLE public.stores ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Lojas: leitura pública das ativas" ON public.stores;
CREATE POLICY "Lojas: leitura pública das ativas" ON public.stores
  FOR SELECT TO anon, authenticated USING (active);
DROP POLICY IF EXISTS "Lojas: admin vê todas" ON public.stores;
CREATE POLICY "Lojas: admin vê todas" ON public.stores
  FOR SELECT TO authenticated USING ((select public.has_role((select auth.uid()), 'admin')));
DROP POLICY IF EXISTS "Lojas: admin cria" ON public.stores;
CREATE POLICY "Lojas: admin cria" ON public.stores
  FOR INSERT TO authenticated WITH CHECK ((select public.has_role((select auth.uid()), 'admin')));
DROP POLICY IF EXISTS "Lojas: admin edita" ON public.stores;
CREATE POLICY "Lojas: admin edita" ON public.stores
  FOR UPDATE TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')))
  WITH CHECK ((select public.has_role((select auth.uid()), 'admin')));
DROP POLICY IF EXISTS "Lojas: admin apaga" ON public.stores;
CREATE POLICY "Lojas: admin apaga" ON public.stores
  FOR DELETE TO authenticated USING ((select public.has_role((select auth.uid()), 'admin')));
DROP TRIGGER IF EXISTS stores_updated_at ON public.stores;
CREATE TRIGGER stores_updated_at BEFORE UPDATE ON public.stores
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
CREATE INDEX IF NOT EXISTS stores_active_idx ON public.stores (slug) WHERE active;

-- Loja padrão: recebe todo o catálogo/pedidos que já existem (backfill abaixo).
INSERT INTO public.stores (slug, name, active)
VALUES ('nexxa-ecommerce', 'Nexxa e-commerce', true)
ON CONFLICT (slug) DO NOTHING;

-- ---------------------------------------------------------------------------
-- store_id (nullable) em products/categories/orders + backfill
-- ---------------------------------------------------------------------------
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS store_id uuid REFERENCES public.stores(id) ON DELETE SET NULL;
ALTER TABLE public.categories
  ADD COLUMN IF NOT EXISTS store_id uuid REFERENCES public.stores(id) ON DELETE SET NULL;
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS store_id uuid REFERENCES public.stores(id) ON DELETE SET NULL;

UPDATE public.products SET store_id = (SELECT id FROM public.stores WHERE slug = 'nexxa-ecommerce')
WHERE store_id IS NULL;
UPDATE public.categories SET store_id = (SELECT id FROM public.stores WHERE slug = 'nexxa-ecommerce')
WHERE store_id IS NULL;
UPDATE public.orders SET store_id = (SELECT id FROM public.stores WHERE slug = 'nexxa-ecommerce')
WHERE store_id IS NULL;

CREATE INDEX IF NOT EXISTS products_store_idx ON public.products (store_id, status);
CREATE INDEX IF NOT EXISTS categories_store_idx ON public.categories (store_id, sort_order);
CREATE INDEX IF NOT EXISTS orders_store_idx ON public.orders (store_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- Products: categoria desnormalizada, peso/volume, venda por peso, sync externo
-- (updated_at + trigger products_updated_at já existem desde a 0000; o bloco
-- abaixo só garante a trigger se ela tiver sido removida manualmente.)
-- ---------------------------------------------------------------------------
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS category_name text,
  ADD COLUMN IF NOT EXISTS weight_value numeric(12,3),
  ADD COLUMN IF NOT EXISTS weight_unit text,
  ADD COLUMN IF NOT EXISTS volume_value numeric(12,3),
  ADD COLUMN IF NOT EXISTS volume_unit text,
  ADD COLUMN IF NOT EXISTS sale_mode text NOT NULL DEFAULT 'unit',
  ADD COLUMN IF NOT EXISTS price_per_kg numeric(10,2),
  ADD COLUMN IF NOT EXISTS min_increment_grams integer,
  ADD COLUMN IF NOT EXISTS default_grams integer,
  ADD COLUMN IF NOT EXISTS weight_tolerance_percent numeric(5,2),
  ADD COLUMN IF NOT EXISTS external_id text,
  ADD COLUMN IF NOT EXISTS external_source text,
  ADD COLUMN IF NOT EXISTS sync_version bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS synced_at timestamptz;

-- category_name acompanha o nome atual do departamento (snapshot p/ sync/CSV).
UPDATE public.products p SET category_name = c.name
FROM public.categories c
WHERE c.slug = p.category_slug AND p.category_name IS NULL;

DO $$ BEGIN
  ALTER TABLE public.products ADD CONSTRAINT products_sale_mode_check
    CHECK (sale_mode IN ('unit', 'weight'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.products ADD CONSTRAINT products_weight_value_pos
    CHECK (weight_value IS NULL OR weight_value > 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.products ADD CONSTRAINT products_weight_unit_check
    CHECK (weight_unit IS NULL OR weight_unit IN ('mg', 'g', 'kg'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.products ADD CONSTRAINT products_volume_value_pos
    CHECK (volume_value IS NULL OR volume_value > 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.products ADD CONSTRAINT products_volume_unit_check
    CHECK (volume_unit IS NULL OR volume_unit IN ('ml', 'l'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.products ADD CONSTRAINT products_price_per_kg_pos
    CHECK (price_per_kg IS NULL OR price_per_kg > 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.products ADD CONSTRAINT products_min_increment_pos
    CHECK (min_increment_grams IS NULL OR min_increment_grams BETWEEN 1 AND 100000);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.products ADD CONSTRAINT products_default_grams_pos
    CHECK (default_grams IS NULL OR default_grams BETWEEN 1 AND 1000000);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.products ADD CONSTRAINT products_weight_tolerance_range
    CHECK (weight_tolerance_percent IS NULL OR weight_tolerance_percent BETWEEN 0 AND 100);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.products ADD CONSTRAINT products_sync_version_nonneg
    CHECK (sync_version >= 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
-- Venda por peso sem preço por kg não pode ir para a vitrine.
DO $$ BEGIN
  ALTER TABLE public.products ADD CONSTRAINT products_weight_mode_requires_price
    CHECK (sale_mode <> 'weight' OR price_per_kg IS NOT NULL);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.products ADD CONSTRAINT products_default_grams_increment
    CHECK (default_grams IS NULL OR min_increment_grams IS NULL
           OR default_grams >= min_increment_grams);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Identidade externa (ex.: NexaPDV) é única por loja+fonte quando informada.
CREATE UNIQUE INDEX IF NOT EXISTS products_external_key
  ON public.products (store_id, external_source, external_id)
  WHERE external_id IS NOT NULL AND external_source IS NOT NULL;
CREATE INDEX IF NOT EXISTS products_weight_mode_idx
  ON public.products (store_id) WHERE sale_mode = 'weight' AND active;
-- SKU de produto também vira único por loja (era global na 0007).
DROP INDEX IF EXISTS public.products_sku_key;
CREATE UNIQUE INDEX products_sku_key
  ON public.products (coalesce(store_id, '00000000-0000-0000-0000-000000000000'::uuid), sku)
  WHERE sku IS NOT NULL;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'products_updated_at'
                 AND tgrelid = 'public.products'::regclass) THEN
    CREATE TRIGGER products_updated_at BEFORE UPDATE ON public.products
      FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Variações do produto (embalagem/tamanho com preço e estoque próprios)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.product_variants (
  id text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9_-]{1,80}$'),
  product_id text NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  store_id uuid REFERENCES public.stores(id) ON DELETE SET NULL,
  sku text CHECK (sku IS NULL OR char_length(sku) BETWEEN 1 AND 80),
  ean text CHECK (ean IS NULL OR ean ~ '^[0-9]{8,14}$'),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  packaging text CHECK (packaging IS NULL OR char_length(packaging) <= 80),
  size_label text CHECK (size_label IS NULL OR char_length(size_label) <= 80),
  price numeric(10,2) NOT NULL CHECK (price > 0),
  old_price numeric(10,2) CHECK (old_price IS NULL OR old_price > price),
  stock integer CHECK (stock IS NULL OR stock >= 0),
  min_stock integer CHECK (min_stock IS NULL OR min_stock >= 0),
  image_url text CHECK (image_url IS NULL OR (image_url ~ '^https://' AND char_length(image_url) <= 1000)),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive', 'archived')),
  external_id text,
  external_source text,
  sync_version bigint NOT NULL DEFAULT 0 CHECK (sync_version >= 0),
  synced_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- SKU/EAN únicos POR LOJA (duas lojas podem reusar o mesmo código);
-- store_id NULL cai numa loja sentinela para não furar a unicidade.
CREATE UNIQUE INDEX IF NOT EXISTS product_variants_sku_key
  ON public.product_variants (coalesce(store_id, '00000000-0000-0000-0000-000000000000'::uuid), sku)
  WHERE sku IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS product_variants_ean_key
  ON public.product_variants (coalesce(store_id, '00000000-0000-0000-0000-000000000000'::uuid), ean)
  WHERE ean IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS product_variants_external_key
  ON public.product_variants (store_id, external_source, external_id)
  WHERE external_id IS NOT NULL AND external_source IS NOT NULL;
CREATE INDEX IF NOT EXISTS product_variants_product_idx
  ON public.product_variants (product_id, status);
CREATE INDEX IF NOT EXISTS product_variants_store_idx
  ON public.product_variants (store_id, status);

GRANT SELECT ON public.product_variants TO anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.product_variants TO authenticated;
GRANT ALL ON public.product_variants TO service_role;
ALTER TABLE public.product_variants ENABLE ROW LEVEL SECURITY;
-- Público só vê variação ativa de produto ativo (e de loja ativa, se houver loja).
DROP POLICY IF EXISTS "Variações: leitura pública das ativas" ON public.product_variants;
CREATE POLICY "Variações: leitura pública das ativas" ON public.product_variants
  FOR SELECT TO anon, authenticated
  USING (
    status = 'active'
    AND EXISTS (SELECT 1 FROM public.products p WHERE p.id = product_id AND p.active)
    AND (store_id IS NULL OR EXISTS (SELECT 1 FROM public.stores s WHERE s.id = store_id AND s.active))
  );
DROP POLICY IF EXISTS "Variações: admin gerencia" ON public.product_variants;
CREATE POLICY "Variações: admin gerencia" ON public.product_variants
  FOR ALL TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')))
  WITH CHECK ((select public.has_role((select auth.uid()), 'admin')));
DROP TRIGGER IF EXISTS product_variants_updated_at ON public.product_variants;
CREATE TRIGGER product_variants_updated_at BEFORE UPDATE ON public.product_variants
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ---------------------------------------------------------------------------
-- Leitura pública respeita loja inativa (admin continua vendo tudo).
-- store_id NULL = legado/sem loja: continua visível, como antes desta fase.
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS "Produtos: leitura pública dos ativos" ON public.products;
CREATE POLICY "Produtos: leitura pública dos ativos" ON public.products
  FOR SELECT TO anon, authenticated
  USING (
    active
    AND (store_id IS NULL OR EXISTS (SELECT 1 FROM public.stores s WHERE s.id = store_id AND s.active))
  );
DROP POLICY IF EXISTS "Departamentos: leitura pública" ON public.categories;
CREATE POLICY "Departamentos: leitura pública" ON public.categories
  FOR SELECT TO anon, authenticated
  USING (
    store_id IS NULL OR EXISTS (SELECT 1 FROM public.stores s WHERE s.id = store_id AND s.active)
  );
DROP POLICY IF EXISTS "Departamentos: admin vê todos" ON public.categories;
CREATE POLICY "Departamentos: admin vê todos" ON public.categories
  FOR SELECT TO authenticated USING ((select public.has_role((select auth.uid()), 'admin')));

-- ---------------------------------------------------------------------------
-- Order items: snapshot de sku/ean/variação/peso (product_name já existia).
-- variant_id é texto SEM FK de propósito: o snapshot do pedido sobrevive à
-- exclusão da variação/produto no catálogo.
-- ---------------------------------------------------------------------------
ALTER TABLE public.order_items
  ADD COLUMN IF NOT EXISTS sku text,
  ADD COLUMN IF NOT EXISTS ean text,
  ADD COLUMN IF NOT EXISTS variant_id text,
  ADD COLUMN IF NOT EXISTS variant_name text,
  ADD COLUMN IF NOT EXISTS sale_mode text NOT NULL DEFAULT 'unit',
  ADD COLUMN IF NOT EXISTS estimated_grams integer,
  ADD COLUMN IF NOT EXISTS actual_grams integer,
  ADD COLUMN IF NOT EXISTS weight_approval_status text NOT NULL DEFAULT 'not_required',
  ADD COLUMN IF NOT EXISTS approved_at timestamptz;

DO $$ BEGIN
  ALTER TABLE public.order_items ADD CONSTRAINT order_items_sale_mode_check
    CHECK (sale_mode IN ('unit', 'weight'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.order_items ADD CONSTRAINT order_items_estimated_grams_pos
    CHECK (estimated_grams IS NULL OR estimated_grams > 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.order_items ADD CONSTRAINT order_items_actual_grams_pos
    CHECK (actual_grams IS NULL OR actual_grams > 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.order_items ADD CONSTRAINT order_items_weight_approval_check
    CHECK (weight_approval_status IN ('not_required', 'pending', 'approved', 'rejected'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Backfill do snapshot a partir do catálogo atual (pedidos antigos).
UPDATE public.order_items oi
SET sku = p.sku, ean = p.ean, sale_mode = p.sale_mode
FROM public.products p
WHERE p.id = oi.product_id AND oi.sku IS NULL AND oi.ean IS NULL;

CREATE INDEX IF NOT EXISTS order_items_variant_idx
  ON public.order_items (variant_id) WHERE variant_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS order_items_weight_pending_idx
  ON public.order_items (order_id) WHERE weight_approval_status = 'pending';

-- ---------------------------------------------------------------------------
-- place_order: mesma assinatura/contrato da 0002, agora gravando store_id do
-- pedido e o snapshot (sku/ean/variação/modo de venda/gramas estimadas).
-- Itens aceitam, além de {product_id, quantity}, os campos opcionais
-- {variant_id, estimated_grams}:
--   * variação precisa existir, estar ativa e pertencer ao produto; o preço
--     cobrado é o da variação e o estoque baixado é o dela;
--   * produto sale_mode='weight' cobra price_per_kg * estimated_grams/1000
--     por unidade (estimated_grams ausente usa default_grams; precisa ser
--     múltiplo de min_increment_grams quando informado) e o item nasce com
--     weight_approval_status='pending' para conferência do peso real;
--   * itens de lojas diferentes no mesmo pedido são recusados
--     (reason 'mixed_stores'), porque o pedido pertence a uma loja só.
-- Sem variant_id/estimated_grams o comportamento é o anterior.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.place_order(
  _idempotency_key uuid, _user_id uuid, _customer_name text, _customer_phone text,
  _cep text, _delivery_address text, _delivery_date date, _delivery_slot text,
  _payment_method text, _notes text, _items jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  existing public.orders;
  cfg public.delivery_settings;
  z public.delivery_zones;
  s public.delivery_slots;
  local_now timestamp := (now() AT TIME ZONE 'America/Sao_Paulo');
  cep_digits text := regexp_replace(coalesce(_cep, ''), '\D', '', 'g');
  phone_digits text := regexp_replace(coalesce(_customer_phone, ''), '\D', '', 'g');
  used int;
  it record;
  p public.products;
  v public.product_variants;
  line_price numeric(10,2);
  grams int;
  order_store uuid;
  sub numeric(10,2) := 0;
  fee numeric(10,2);
  new_order public.orders;
  problems jsonb := '[]'::jsonb;
BEGIN
  SELECT * INTO existing FROM public.orders WHERE idempotency_key = _idempotency_key;
  IF FOUND THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true, 'id', existing.id, 'order_number', existing.order_number,
      'subtotal', existing.subtotal, 'delivery_fee', existing.delivery_fee, 'discount', existing.discount, 'total', existing.total);
  END IF;
  IF jsonb_typeof(_items) <> 'array' OR jsonb_array_length(_items) = 0 OR jsonb_array_length(_items) > 200 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'empty_cart');
  END IF;

  SELECT * INTO cfg FROM public.delivery_settings WHERE id;
  IF length(cep_digits) <> 8 THEN RETURN jsonb_build_object('ok', false, 'error', 'invalid_cep'); END IF;
  SELECT * INTO z FROM public.delivery_zones WHERE active AND cep_digits BETWEEN cep_start AND cep_end
    ORDER BY fee_override NULLS LAST LIMIT 1;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'out_of_area'); END IF;

  SELECT * INTO s FROM public.delivery_slots WHERE id = _delivery_slot AND active;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'invalid_slot'); END IF;
  IF NOT (extract(dow FROM _delivery_date)::int = ANY (s.weekdays))
     OR EXISTS (SELECT 1 FROM public.delivery_closures WHERE day = _delivery_date) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'closed_day');
  END IF;
  IF _delivery_date + make_interval(hours => s.start_hour) < local_now + make_interval(mins => cfg.min_lead_minutes)
     OR _delivery_date > local_now::date + cfg.max_days_ahead THEN
    RETURN jsonb_build_object('ok', false, 'error', 'slot_unavailable');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('slot:' || _delivery_date::text || ':' || _delivery_slot));
  IF EXISTS (SELECT 1 FROM public.orders WHERE delivery_date = _delivery_date AND delivery_slot = _delivery_slot
      AND status <> 'cancelled' AND regexp_replace(customer_phone, '\D', '', 'g') = phone_digits) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'duplicate_booking');
  END IF;
  SELECT count(*) INTO used FROM public.orders WHERE delivery_date = _delivery_date AND delivery_slot = _delivery_slot AND status <> 'cancelled';
  IF used >= s.capacity THEN RETURN jsonb_build_object('ok', false, 'error', 'slot_full'); END IF;

  -- Linhas agrupadas por produto+variação+gramas (mesma linha repetida soma).
  FOR it IN
    SELECT x->>'product_id' AS pid,
           nullif(x->>'variant_id', '') AS vid,
           nullif(x->>'estimated_grams', '')::int AS grams,
           sum((x->>'quantity')::int)::int AS qty
    FROM jsonb_array_elements(_items) x GROUP BY 1, 2, 3
  LOOP
    SELECT * INTO p FROM public.products WHERE id = it.pid AND active FOR UPDATE;
    IF NOT FOUND THEN
      problems := problems || jsonb_build_object('product_id', it.pid, 'reason', 'unavailable');
      CONTINUE;
    END IF;
    IF order_store IS NULL THEN
      order_store := p.store_id;
    ELSIF p.store_id IS DISTINCT FROM order_store THEN
      problems := problems || jsonb_build_object('product_id', it.pid, 'reason', 'mixed_stores');
      CONTINUE;
    END IF;
    IF it.qty IS NULL OR it.qty < 1 OR it.qty > 999 THEN
      problems := problems || jsonb_build_object('product_id', it.pid, 'reason', 'invalid_quantity');
      CONTINUE;
    END IF;

    v := NULL;
    IF it.vid IS NOT NULL THEN
      SELECT * INTO v FROM public.product_variants
      WHERE id = it.vid AND product_id = p.id AND status = 'active' FOR UPDATE;
      IF NOT FOUND THEN
        problems := problems || jsonb_build_object('product_id', it.pid, 'variant_id', it.vid, 'reason', 'variant_unavailable');
        CONTINUE;
      END IF;
    END IF;

    grams := NULL;
    IF p.sale_mode = 'weight' THEN
      grams := coalesce(it.grams, p.default_grams);
      IF grams IS NULL OR grams < 1
         OR (p.min_increment_grams IS NOT NULL AND grams % p.min_increment_grams <> 0)
         OR p.price_per_kg IS NULL THEN
        problems := problems || jsonb_build_object('product_id', it.pid, 'reason', 'invalid_weight');
        CONTINUE;
      END IF;
      line_price := round(p.price_per_kg * grams / 1000.0, 2);
    ELSE
      line_price := coalesce(v.price, p.price);
    END IF;

    IF v.id IS NOT NULL AND v.stock IS NOT NULL AND v.stock < it.qty THEN
      problems := problems || jsonb_build_object('product_id', it.pid, 'variant_id', it.vid, 'reason', 'out_of_stock', 'available', v.stock);
    ELSIF v.id IS NULL AND p.stock IS NOT NULL AND p.stock < it.qty THEN
      problems := problems || jsonb_build_object('product_id', it.pid, 'reason', 'out_of_stock', 'available', p.stock);
    ELSE
      sub := sub + round(line_price * it.qty, 2);
    END IF;
  END LOOP;
  IF jsonb_array_length(problems) > 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'items', 'problems', problems);
  END IF;
  IF sub < cfg.min_order THEN
    RETURN jsonb_build_object('ok', false, 'error', 'below_minimum', 'min_order', cfg.min_order);
  END IF;

  fee := CASE WHEN cfg.free_threshold IS NOT NULL AND sub >= cfg.free_threshold THEN 0
              ELSE coalesce(z.fee_override, cfg.delivery_fee) END;

  INSERT INTO public.orders (idempotency_key, user_id, store_id, customer_name, customer_phone, delivery_address,
    delivery_date, delivery_slot, subtotal, delivery_fee, discount, total, payment_method, notes)
  VALUES (_idempotency_key, _user_id, order_store, _customer_name, _customer_phone, _delivery_address,
    _delivery_date, _delivery_slot, sub, fee, 0, sub + fee, _payment_method, NULLIF(_notes, ''))
  RETURNING * INTO new_order;

  INSERT INTO public.order_items (order_id, product_id, product_name, product_brand, product_unit,
    quantity, unit_price, subtotal, sku, ean, variant_id, variant_name, sale_mode,
    estimated_grams, weight_approval_status)
  SELECT new_order.id, pr.id, pr.name, pr.brand, pr.unit, q.qty,
    CASE WHEN pr.sale_mode = 'weight'
         THEN round(pr.price_per_kg * coalesce(q.grams, pr.default_grams) / 1000.0, 2)
         ELSE coalesce(vr.price, pr.price) END,
    round((CASE WHEN pr.sale_mode = 'weight'
         THEN round(pr.price_per_kg * coalesce(q.grams, pr.default_grams) / 1000.0, 2)
         ELSE coalesce(vr.price, pr.price) END) * q.qty, 2),
    coalesce(vr.sku, pr.sku), coalesce(vr.ean, pr.ean), vr.id, vr.name, pr.sale_mode,
    CASE WHEN pr.sale_mode = 'weight' THEN coalesce(q.grams, pr.default_grams) END,
    CASE WHEN pr.sale_mode = 'weight' THEN 'pending' ELSE 'not_required' END
  FROM (SELECT x->>'product_id' AS pid,
               nullif(x->>'variant_id', '') AS vid,
               nullif(x->>'estimated_grams', '')::int AS grams,
               sum((x->>'quantity')::int)::int AS qty
        FROM jsonb_array_elements(_items) x GROUP BY 1, 2, 3) q
  JOIN public.products pr ON pr.id = q.pid
  LEFT JOIN public.product_variants vr ON vr.id = q.vid AND vr.product_id = pr.id;

  -- Baixa de estoque: variação quando houver, senão o produto (como antes).
  UPDATE public.product_variants vr SET stock = vr.stock - q.qty
  FROM (SELECT nullif(x->>'variant_id', '') AS vid,
               sum((x->>'quantity')::int)::int AS qty
        FROM jsonb_array_elements(_items) x
        WHERE nullif(x->>'variant_id', '') IS NOT NULL GROUP BY 1) q
  WHERE vr.id = q.vid AND vr.stock IS NOT NULL;

  UPDATE public.products pr SET stock = pr.stock - q.qty
  FROM (SELECT x->>'product_id' AS pid,
               sum((x->>'quantity')::int)::int AS qty
        FROM jsonb_array_elements(_items) x
        WHERE nullif(x->>'variant_id', '') IS NULL GROUP BY 1) q
  WHERE pr.id = q.pid AND pr.stock IS NOT NULL;

  RETURN jsonb_build_object('ok', true, 'duplicate', false, 'id', new_order.id, 'order_number', new_order.order_number,
    'subtotal', new_order.subtotal, 'delivery_fee', new_order.delivery_fee, 'discount', new_order.discount, 'total', new_order.total);
END $$;
REVOKE ALL ON FUNCTION public.place_order(uuid, uuid, text, text, text, text, date, text, text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.place_order(uuid, uuid, text, text, text, text, date, text, text, text, jsonb) TO service_role;

COMMENT ON TABLE public.stores IS 'Fase 17 white-label: tenant/loja. Leitura pública só das ativas; escrita só admin.';
COMMENT ON TABLE public.product_variants IS 'Fase 17: variações (embalagem/tamanho) com preço/estoque próprios. Sem custo: custo continua em product_costs (privado).';
COMMENT ON COLUMN public.products.sale_mode IS 'unit = preço por unidade; weight = price_per_kg * gramas/1000, com conferência do peso real no pedido.';
COMMENT ON COLUMN public.order_items.variant_id IS 'Snapshot sem FK: sobrevive à exclusão da variação no catálogo.';

-- Peso real separado: só admin registra; dentro da tolerância aprova e
-- recalcula item/pedido atomicamente; fora dela exige decisão explícita.
CREATE OR REPLACE FUNCTION public.register_order_item_actual_weight(
  _item_id uuid, _actual_grams integer, _approved boolean DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE item public.order_items%ROWTYPE; tol numeric; diff_pct numeric; new_subtotal numeric; delta numeric;
BEGIN
  IF NOT public.has_role(auth.uid(), 'admin') THEN RAISE EXCEPTION 'forbidden'; END IF;
  IF _actual_grams IS NULL OR _actual_grams <= 0 THEN RAISE EXCEPTION 'invalid_weight'; END IF;
  SELECT * INTO item FROM public.order_items WHERE id=_item_id FOR UPDATE;
  IF NOT FOUND OR item.sale_mode <> 'weight' OR item.estimated_grams IS NULL THEN RAISE EXCEPTION 'weight_item_not_found'; END IF;
  SELECT coalesce(weight_tolerance_percent,0) INTO tol FROM public.products WHERE id=item.product_id;
  diff_pct := abs(_actual_grams-item.estimated_grams)*100.0/item.estimated_grams;
  IF _approved IS NULL AND diff_pct > coalesce(tol,0) THEN
    UPDATE public.order_items SET actual_grams=_actual_grams, weight_approval_status='pending' WHERE id=_item_id;
    RETURN jsonb_build_object('ok',false,'error','approval_required','diff_percent',diff_pct,'tolerance_percent',coalesce(tol,0));
  END IF;
  IF _approved IS FALSE THEN
    UPDATE public.order_items SET actual_grams=_actual_grams, weight_approval_status='rejected', approved_at=now() WHERE id=_item_id;
    RETURN jsonb_build_object('ok',true,'status','rejected','diff_percent',diff_pct);
  END IF;
  new_subtotal := round(item.unit_price * _actual_grams / item.estimated_grams, 2);
  delta := new_subtotal - item.subtotal;
  UPDATE public.order_items SET actual_grams=_actual_grams, subtotal=new_subtotal,
    weight_approval_status='approved', approved_at=now() WHERE id=_item_id;
  UPDATE public.orders SET subtotal=subtotal+delta, total=total+delta WHERE id=item.order_id;
  RETURN jsonb_build_object('ok',true,'status','approved','diff_percent',diff_pct,'subtotal',new_subtotal,'delta',delta);
END $$;
REVOKE EXECUTE ON FUNCTION public.register_order_item_actual_weight(uuid,integer,boolean) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.register_order_item_actual_weight(uuid,integer,boolean) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.bump_sync_version()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN NEW.sync_version := coalesce(OLD.sync_version,0)+1; RETURN NEW; END $$;
REVOKE EXECUTE ON FUNCTION public.bump_sync_version() FROM public, anon, authenticated;
DROP TRIGGER IF EXISTS products_bump_sync_version ON public.products;
CREATE TRIGGER products_bump_sync_version BEFORE UPDATE ON public.products
  FOR EACH ROW EXECUTE FUNCTION public.bump_sync_version();
DROP TRIGGER IF EXISTS variants_bump_sync_version ON public.product_variants;
CREATE TRIGGER variants_bump_sync_version BEFORE UPDATE ON public.product_variants
  FOR EACH ROW EXECUTE FUNCTION public.bump_sync_version();
