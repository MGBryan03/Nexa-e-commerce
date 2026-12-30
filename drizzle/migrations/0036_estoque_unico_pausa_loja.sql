-- 0036 — estoque único + pausa da loja + contagem agregada do catálogo.
--
-- NÃO aplicada por este pacote: aplicar só com autorização separada,
-- backup lógico com restore provado e homologação (coordenador).
-- Aditiva/idempotente; não ativa cobrança, integração nem SaaS.
--
-- Regra central: inventory_balances é a fonte do saldo e
-- stock_movements o ledger. products.stock / product_variants.stock
-- são CACHE derivado (floor do físico), escritos só por
-- sync_stock_cache (GUC transacional app.stock_cache_sync='on').
-- Edição genérica de cadastro (nome, preço, CSV de cadastro, bulk)
-- nunca sobrescreve saldo: o app remove `stock` em edição e este
-- guard recusa UPDATE direto divergente do saldo. Saldo só muda por
-- movimento: venda/cancelamento, reserva/bloqueio, ajuste/contagem
-- (adjust_stock) e estoque inicial de produto/variação NOVOS
-- (trigger de abertura abaixo, com movimento 'entry').

-- ---------------------------------------------------------------------------
-- 1) Pausa da loja (configuração da loja única em public.stores).
--    orders_paused bloqueia pedidos NOVOS (trigger em orders, item 6);
--    pedidos existentes, retry idempotente e leitura seguem normais.
-- ---------------------------------------------------------------------------
ALTER TABLE public.stores
  ADD COLUMN IF NOT EXISTS orders_paused boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS orders_paused_message text
    CHECK (orders_paused_message IS NULL
           OR char_length(orders_paused_message) <= 300);
COMMENT ON COLUMN public.stores.orders_paused IS
  '0036: pausa de pedidos novos da loja (place_order recusa; existentes intactos).';
COMMENT ON COLUMN public.stores.orders_paused_message IS
  '0036: mensagem exibida ao cliente enquanto orders_paused.';

-- ---------------------------------------------------------------------------
-- 2) Contagem por categoria agregada em SQL, com escopo da loja.
--    A versão sem argumento (0029) não recebe loja e o app reduzia até
--    10.000 linhas no processo (contagem errada acima disso / teto do
--    PostgREST). Esta sobrecarga conta no banco: 10k, 100k, sem teto.
--    store_id NULL = visível p/ a loja única (mesma regra do app).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.catalog_category_counts(_store_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT coalesce(jsonb_object_agg(category_slug, total), '{}'::jsonb)
  FROM (
    SELECT category_slug, count(*)::bigint AS total
    FROM public.products
    WHERE active AND status = 'active'
      AND (store_id IS NULL OR store_id = _store_id)
    GROUP BY category_slug
  ) counts
$$;
REVOKE ALL ON FUNCTION public.catalog_category_counts(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.catalog_category_counts(uuid)
  TO anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 3) sync_stock_cache autorizado via GUC: é o ÚNICO caminho que escreve
--    o cache. Liga o GUC transacional só durante o UPDATE e desliga em
--    seguida, para uma escrita direta posterior na mesma transação não
--    herdar a autorização.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.sync_stock_cache(
  _product_id text, _variant_id text, _physical numeric)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF _physical IS NULL THEN RETURN; END IF;
  PERFORM set_config('app.stock_cache_sync', 'on', true);
  IF _variant_id IS NOT NULL THEN
    UPDATE public.product_variants
    SET stock = floor(_physical)::integer
    WHERE id = _variant_id;
  ELSE
    UPDATE public.products
    SET stock = floor(_physical)::integer
    WHERE id = _product_id AND stock_tracking = 'tracked';
  END IF;
  PERFORM set_config('app.stock_cache_sync', 'off', true);
END $$;
REVOKE ALL ON FUNCTION public.sync_stock_cache(text, text, numeric)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_stock_cache(text, text, numeric) TO service_role;

-- ---------------------------------------------------------------------------
-- 4) Estoque inicial: produto/variação novos nascem com saldo (trigger
--    da 0011) E movimento de abertura no ledger quando o estoque
--    inicial informado é > 0. Zero/desconhecido (NULL) não inventa
--    movimento. Se o saldo já existia (conflito), nada é movimentado.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.create_product_stock_balance()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_balance public.inventory_balances;
BEGIN
  INSERT INTO public.inventory_balances
    (product_id, variant_id, store_id, physical_qty, min_qty, unit)
  VALUES (NEW.id, NULL, NEW.store_id, NEW.stock::numeric(14,3),
          coalesce(NEW.min_stock, 0)::numeric(14,3),
          CASE WHEN NEW.sale_mode = 'weight' THEN 'kg' ELSE NEW.unit END)
  ON CONFLICT (product_id, (coalesce(variant_id, ''))) DO NOTHING
  RETURNING * INTO v_balance;
  IF v_balance.id IS NOT NULL AND NEW.stock IS NOT NULL AND NEW.stock > 0 THEN
    INSERT INTO public.stock_movements
      (product_id, variant_id, store_id, movement_type, qty_delta,
       physical_after, reserved_after, blocked_after, reason, origin,
       idempotency_key, metadata)
    VALUES (NEW.id, NULL, v_balance.store_id, 'entry', NEW.stock::numeric(14,3),
       v_balance.physical_qty, v_balance.reserved_qty, v_balance.blocked_qty,
       'Estoque inicial do cadastro do produto', 'system',
       'opening:product:' || NEW.id,
       jsonb_build_object('source', 'initial_stock'))
    ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;
  END IF;
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION public.create_product_stock_balance()
  FROM public, anon, authenticated;
DROP TRIGGER IF EXISTS products_stock_balance ON public.products;
CREATE TRIGGER products_stock_balance AFTER INSERT ON public.products
  FOR EACH ROW EXECUTE FUNCTION public.create_product_stock_balance();

CREATE OR REPLACE FUNCTION public.create_variant_stock_balance()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE p public.products; v_balance public.inventory_balances;
BEGIN
  SELECT * INTO p FROM public.products WHERE id = NEW.product_id;
  INSERT INTO public.inventory_balances
    (product_id, variant_id, store_id, physical_qty, min_qty, unit)
  VALUES (NEW.product_id, NEW.id, coalesce(NEW.store_id, p.store_id),
          NEW.stock::numeric(14,3),
          coalesce(NEW.min_stock, p.min_stock, 0)::numeric(14,3),
          CASE WHEN p.sale_mode = 'weight' THEN 'kg' ELSE p.unit END)
  ON CONFLICT (product_id, (coalesce(variant_id, ''))) DO NOTHING
  RETURNING * INTO v_balance;
  IF v_balance.id IS NOT NULL AND NEW.stock IS NOT NULL AND NEW.stock > 0 THEN
    INSERT INTO public.stock_movements
      (product_id, variant_id, store_id, movement_type, qty_delta,
       physical_after, reserved_after, blocked_after, reason, origin,
       idempotency_key, metadata)
    VALUES (NEW.product_id, NEW.id, v_balance.store_id, 'entry',
       NEW.stock::numeric(14,3),
       v_balance.physical_qty, v_balance.reserved_qty, v_balance.blocked_qty,
       'Estoque inicial do cadastro da variação', 'system',
       'opening:variant:' || NEW.id,
       jsonb_build_object('source', 'initial_stock'))
    ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;
  END IF;
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION public.create_variant_stock_balance()
  FROM public, anon, authenticated;
DROP TRIGGER IF EXISTS product_variants_stock_balance ON public.product_variants;
CREATE TRIGGER product_variants_stock_balance AFTER INSERT ON public.product_variants
  FOR EACH ROW EXECUTE FUNCTION public.create_variant_stock_balance();

-- ---------------------------------------------------------------------------
-- 5) Backfill de divergências SEM inventar saldo:
--    a) saldo AUSENTE: cria a partir do cache legado (única fonte que
--       existia; NULL continua desconhecido) + abertura se > 0 e ainda
--       não há movimento algum do item;
--    b) saldo DESCONHECIDO (physical NULL) com cache informado e
--       tracking 'tracked' (produto) / cache da variação: o cache era
--       o saldo controlado, então preenche o físico a partir dele.
--       Produto 'unknown' NÃO é preenchido: cache não confiável,
--       ninguém finge que sabe o saldo;
--    c) saldo CONHECIDO divergente do cache: o saldo manda; só o
--       cache derivado é ressincronizado (floor do físico). Saldo
--       conhecido nunca é sobrescrito por cache.
-- ---------------------------------------------------------------------------
INSERT INTO public.inventory_balances
  (product_id, variant_id, store_id, physical_qty, min_qty, unit)
SELECT p.id, NULL, p.store_id,
       CASE WHEN p.stock_tracking = 'tracked'
            THEN p.stock::numeric(14,3) END,
       coalesce(p.min_stock, 0)::numeric(14,3),
       CASE WHEN p.sale_mode = 'weight' THEN 'kg' ELSE p.unit END
FROM public.products p
WHERE NOT EXISTS (
  SELECT 1 FROM public.inventory_balances b
  WHERE b.product_id = p.id AND b.variant_id IS NULL)
ON CONFLICT (product_id, (coalesce(variant_id, ''))) DO NOTHING;

INSERT INTO public.inventory_balances
  (product_id, variant_id, store_id, physical_qty, min_qty, unit)
SELECT v.product_id, v.id, coalesce(v.store_id, p.store_id),
       v.stock::numeric(14,3),
       coalesce(v.min_stock, p.min_stock, 0)::numeric(14,3),
       CASE WHEN p.sale_mode = 'weight' THEN 'kg' ELSE p.unit END
FROM public.product_variants v
JOIN public.products p ON p.id = v.product_id
WHERE NOT EXISTS (
  SELECT 1 FROM public.inventory_balances b
  WHERE b.product_id = v.product_id AND b.variant_id = v.id)
ON CONFLICT (product_id, (coalesce(variant_id, ''))) DO NOTHING;

-- Abertura do backfill (a): só item sem nenhum movimento no ledger.
INSERT INTO public.stock_movements
  (product_id, variant_id, store_id, movement_type, qty_delta,
   physical_after, reserved_after, blocked_after, reason, origin,
   idempotency_key, metadata)
SELECT b.product_id, b.variant_id, b.store_id, 'entry', b.physical_qty,
       b.physical_qty, b.reserved_qty, b.blocked_qty,
       'Saldo de abertura do backfill 0036 (cache legado)', 'system',
       '0036-backfill:' || b.product_id || ':' || coalesce(b.variant_id, ''),
       jsonb_build_object('source', 'legacy_stock_cache_0036')
FROM public.inventory_balances b
WHERE b.physical_qty IS NOT NULL AND b.physical_qty > 0
  AND NOT EXISTS (
    SELECT 1 FROM public.stock_movements m
    WHERE m.product_id = b.product_id
      AND coalesce(m.variant_id, '') = coalesce(b.variant_id, ''))
ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;

-- (b) desconhecido com cache controlado: preenche físico + abertura.
WITH filled AS (
  UPDATE public.inventory_balances b
  SET physical_qty = p.stock::numeric(14,3)
  FROM public.products p
  WHERE b.product_id = p.id AND b.variant_id IS NULL
    AND b.physical_qty IS NULL
    AND p.stock IS NOT NULL AND p.stock_tracking = 'tracked'
  RETURNING b.*
)
INSERT INTO public.stock_movements
  (product_id, variant_id, store_id, movement_type, qty_delta,
   physical_after, reserved_after, blocked_after, reason, origin,
   idempotency_key, metadata)
SELECT f.product_id, NULL, f.store_id, 'entry', f.physical_qty,
       f.physical_qty, f.reserved_qty, f.blocked_qty,
       'Saldo conhecido a partir do cache controlado (backfill 0036)', 'system',
       '0036-unknown-fill:' || f.product_id || ':',
       jsonb_build_object('source', 'legacy_stock_cache_0036')
FROM filled f
WHERE f.physical_qty > 0
ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;

WITH filled AS (
  UPDATE public.inventory_balances b
  SET physical_qty = v.stock::numeric(14,3)
  FROM public.product_variants v
  WHERE b.variant_id = v.id AND b.product_id = v.product_id
    AND b.physical_qty IS NULL AND v.stock IS NOT NULL
  RETURNING b.*
)
INSERT INTO public.stock_movements
  (product_id, variant_id, store_id, movement_type, qty_delta,
   physical_after, reserved_after, blocked_after, reason, origin,
   idempotency_key, metadata)
SELECT f.product_id, f.variant_id, f.store_id, 'entry', f.physical_qty,
       f.physical_qty, f.reserved_qty, f.blocked_qty,
       'Saldo conhecido a partir do cache controlado (backfill 0036)', 'system',
       '0036-unknown-fill:' || f.product_id || ':' || f.variant_id,
       jsonb_build_object('source', 'legacy_stock_cache_0036')
FROM filled f
WHERE f.physical_qty > 0
ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;

-- (c) cache derivado acompanha o saldo conhecido. GUC ligado p/ a
-- reaplicação da migration não ser barrada pelo guard já criado.
SELECT set_config('app.stock_cache_sync', 'on', false);
UPDATE public.products p
SET stock = floor(b.physical_qty)::integer
FROM public.inventory_balances b
WHERE b.product_id = p.id AND b.variant_id IS NULL
  AND b.physical_qty IS NOT NULL AND p.stock_tracking = 'tracked'
  AND p.stock IS DISTINCT FROM floor(b.physical_qty)::integer;

UPDATE public.product_variants v
SET stock = floor(b.physical_qty)::integer
FROM public.inventory_balances b
WHERE b.variant_id = v.id AND b.product_id = v.product_id
  AND b.physical_qty IS NOT NULL
  AND v.stock IS DISTINCT FROM floor(b.physical_qty)::integer;
SELECT set_config('app.stock_cache_sync', 'off', false);

-- ---------------------------------------------------------------------------
-- 6) Guard do cache: UPDATE direto de products.stock /
--    product_variants.stock divergente do saldo é recusado.
--    Permitido: sem mudança de valor (aba antiga reenviando o cache
--    atual), valor igual a floor(físico) (cache consistente) ou
--    sync_stock_cache autorizado via GUC. INSERT (estoque inicial de
--    cadastro novo) não passa por aqui: quem cria saldo+abertura é o
--    trigger do item 4. UPSERT sobre linha existente é UPDATE e cai
--    no guard.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_product_stock_cache()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_physical numeric;
BEGIN
  IF NEW.stock IS NOT DISTINCT FROM OLD.stock THEN RETURN NEW; END IF;
  IF coalesce(current_setting('app.stock_cache_sync', true), '') = 'on' THEN
    RETURN NEW;
  END IF;
  SELECT physical_qty INTO v_physical FROM public.inventory_balances
  WHERE product_id = NEW.id AND variant_id IS NULL;
  IF FOUND AND v_physical IS NOT NULL
     AND NEW.stock IS NOT DISTINCT FROM floor(v_physical)::integer THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION
    'stock_direct_update_forbidden: saldo só muda por movimento (venda, ajuste ou contagem), não por edição de cadastro'
    USING ERRCODE = '42501';
END $$;
REVOKE EXECUTE ON FUNCTION public.guard_product_stock_cache()
  FROM public, anon, authenticated;
DROP TRIGGER IF EXISTS products_stock_cache_guard ON public.products;
CREATE TRIGGER products_stock_cache_guard
  BEFORE UPDATE OF stock ON public.products
  FOR EACH ROW EXECUTE FUNCTION public.guard_product_stock_cache();

CREATE OR REPLACE FUNCTION public.guard_variant_stock_cache()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_physical numeric;
BEGIN
  IF NEW.stock IS NOT DISTINCT FROM OLD.stock THEN RETURN NEW; END IF;
  IF coalesce(current_setting('app.stock_cache_sync', true), '') = 'on' THEN
    RETURN NEW;
  END IF;
  SELECT physical_qty INTO v_physical FROM public.inventory_balances
  WHERE product_id = NEW.product_id AND variant_id = NEW.id;
  IF FOUND AND v_physical IS NOT NULL
     AND NEW.stock IS NOT DISTINCT FROM floor(v_physical)::integer THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION
    'stock_direct_update_forbidden: saldo só muda por movimento (venda, ajuste ou contagem), não por edição de cadastro'
    USING ERRCODE = '42501';
END $$;
REVOKE EXECUTE ON FUNCTION public.guard_variant_stock_cache()
  FROM public, anon, authenticated;
DROP TRIGGER IF EXISTS product_variants_stock_cache_guard ON public.product_variants;
CREATE TRIGGER product_variants_stock_cache_guard
  BEFORE UPDATE OF stock ON public.product_variants
  FOR EACH ROW EXECUTE FUNCTION public.guard_variant_stock_cache();

-- ---------------------------------------------------------------------------
-- 7) Pausa: BEFORE INSERT em orders recusa pedido novo da loja pausada.
--    Vale para todos os wrappers (place_order/_promo/_checkout/
--    _loyalty delegam ao mesmo INSERT; a exceção desfaz a transação
--    inteira, inclusive reserva/baixa já feitas). Retry idempotente
--    devolve o pedido existente antes do INSERT e não é barrado;
--    UPDATE de pedido existente (status, cancelamento) não passa por
--    aqui. store_id NULL resolve p/ a loja única ativa (o carimbo
--    zz_single_store_stamp da 0035 roda depois, ordem alfabética).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_orders_paused()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_store uuid := NEW.store_id;
  v_paused boolean;
  v_message text;
BEGIN
  IF v_store IS NULL THEN
    SELECT id INTO v_store FROM public.stores WHERE active
    ORDER BY created_at LIMIT 1;
    -- Só resolve sem ambiguidade: com != 1 loja ativa e sem store_id,
    -- quem recusa é o fence da 0035, não a pausa.
    IF (SELECT count(*) FROM public.stores WHERE active) <> 1 THEN
      RETURN NEW;
    END IF;
  END IF;
  SELECT orders_paused, orders_paused_message
    INTO v_paused, v_message
  FROM public.stores WHERE id = v_store;
  IF coalesce(v_paused, false) THEN
    RAISE EXCEPTION 'orders_paused: %',
      coalesce(nullif(btrim(v_message), ''),
               'A loja está temporariamente sem aceitar pedidos novos.')
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION public.guard_orders_paused()
  FROM public, anon, authenticated;
DROP TRIGGER IF EXISTS orders_paused_guard ON public.orders;
CREATE TRIGGER orders_paused_guard
  BEFORE INSERT ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.guard_orders_paused();
