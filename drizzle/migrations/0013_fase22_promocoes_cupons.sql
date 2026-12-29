-- Fase 22 — Promoções e cupons (Nexxa).
--
-- Incremental e NÃO destrutiva: nenhuma tabela/coluna é apagada e nenhum
-- dado existente é removido. Cria:
--   promotions             regra da promoção/cupom (13 tipos, centavos)
--   promotion_targets      alvo: product/category/department/brand
--   promotion_banners      banner de campanha (imagem da Central de Mídia)
--   promotion_showcases    vitrine de campanha (grid/carousel/hero)
--   promotion_redemptions  uso efetivo (redeemed/released), sob lock
--   order_promotions       snapshot da promoção aplicada no pedido
-- e a RPC place_order_promo (mesma assinatura de place_order + _coupon_code),
-- que trava as promoções aplicáveis FOR UPDATE, chama place_order, valida o
-- cupom e calcula o desconto em SQL sobre order_items. Cupom inválido lança
-- exceção 'invalid_coupon:<motivo>' e derruba a transação inteira: o pedido
-- NÃO nasce, estoque/reserva não baixam, cupom não é consumido.
--
-- ATENÇÃO AO DEPLOY: migration NÃO aplicada em nenhum ambiente por esta
-- frente. Aplicar somente em ambiente explicitamente identificado, após
-- backup lógico com restore provado e homologação (regra do projeto, mesma
-- da 0008–0012); produção exige autorização explícita separada e nunca o
-- banco oficial do NexaPDV. ORDEM: aplicar DEPOIS da 0012 (Fase 21) — e
-- necessariamente depois da 0011, porque place_order_promo chama o
-- place_order sobre o ledger de estoque da 0011 e lê stores (0008) e
-- media_assets (0009). Sem a 0013, o app continua vendendo pelo
-- place_order legado (fallback honesto em orders.functions.ts): sem cupom
-- vende normal; COM cupom retorna erro claro de cupom indisponível, nunca
-- simula desconto.
--
-- Decisões desta fase (contrato em docs/FASE22-PROMOCOES-CUPONS.md):
--   * Dinheiro em CENTAVOS inteiros (*_cents); percentual 0 < p <= 100.
--     orders/order_items continuam numeric(10,2) em reais — a conversão
--     acontece uma única vez, dentro da RPC (round(x*100)).
--   * Janela starts_at/ends_at é instante absoluto (timestamptz). O
--     timezone da promoção (ou o da loja, stores.timezone, padrão
--     America/Sao_Paulo) interpreta a janela diária de flash
--     (active_weekdays + start_time/end_time locais) e a exibição.
--   * Promoção com coupon_code só aplica via cupom e NUNCA aparece na
--     leitura pública (RLS): código de cupom não vaza para a vitrine.
--     Pública é só a promoção automática ativa, na janela, sem custo
--     (não existe coluna de custo nesta fase; product_costs segue privado).
--   * Desconto calculado sobre o preço gravado em order_items (snapshot
--     do place_order), nunca sobre preço vindo do navegador, com a MESMA
--     semântica do motor puro promo-core.ts (validateCoupon): ordem por
--     priority desc/id, cada promoção incide sobre o RESTANTE da linha,
--     percentual em basis points com half-up por linha, escopo por
--     interseção entre tipos de alvo. Desconto de mercadoria nunca passa
--     do subtotal, o de frete nunca passa do frete, total nunca negativo.
--   * exclusive_group: só a primeira aplicada do grupo vale.
--     stackable=false aplicada bloqueia as seguintes — exceto
--     free_shipping, que nunca bloqueia nem é bloqueada.
--   * Limite total/por cliente e primeira compra são conferidos sob o
--     lock das promoções (FOR UPDATE em ordem canônica): dois checkouts
--     disputando o último uso do cupom serializam, sem estourar o limite.
--   * Cancelamento libera o uso uma única vez (trigger
--     release_promotion_on_cancel: redeemed -> released, idempotente);
--     o snapshot em order_promotions e orders.discount/total do pedido
--     cancelado permanecem como histórico.

-- ---------------------------------------------------------------------------
-- Timezone da loja (janela de flash / exibição). Promoção pode sobrescrever.
-- ---------------------------------------------------------------------------
ALTER TABLE public.stores
  ADD COLUMN IF NOT EXISTS timezone text NOT NULL DEFAULT 'America/Sao_Paulo';
DO $$ BEGIN
  ALTER TABLE public.stores ADD CONSTRAINT stores_timezone_check
    CHECK (char_length(timezone) BETWEEN 1 AND 64 AND timezone ~ '^[A-Za-z0-9_+/-]+$');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ---------------------------------------------------------------------------
-- promotions: a regra. Um tipo por linha; os parâmetros que não valem para
-- o tipo ficam NULL e os CHECKs abaixo barram combinação contraditória
-- (o schema zod do painel, promo-schemas.ts, reforça as mesmas regras).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.promotions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid REFERENCES public.stores(id) ON DELETE SET NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 2 AND 120),
  description text CHECK (description IS NULL OR char_length(description) <= 500),
  type text NOT NULL CHECK (type IN (
    'percent', 'fixed', 'promo_price', 'buy_x_pay_y', 'progressive_qty',
    'combo', 'department', 'brand', 'flash', 'first_purchase',
    'customer_coupon', 'free_shipping', 'min_order')),
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'active', 'paused', 'ended')),
  -- Cupom normalizado (maiúsculas). NULL = promoção automática.
  coupon_code text CHECK (coupon_code IS NULL
    OR coupon_code ~ '^[A-Z0-9][A-Z0-9_-]{2,39}$'),
  -- Cliente exclusivo (só customer_coupon).
  customer_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  -- Percentual em basis points, como no promo-core (1000 = 10%).
  percent_bps integer CHECK (percent_bps IS NULL OR percent_bps BETWEEN 1 AND 10000),
  amount_cents integer CHECK (amount_cents IS NULL OR amount_cents > 0),
  promo_price_cents integer CHECK (promo_price_cents IS NULL OR promo_price_cents >= 0),
  combo_price_cents integer CHECK (combo_price_cents IS NULL OR combo_price_cents >= 0),
  buy_qty integer CHECK (buy_qty IS NULL OR buy_qty BETWEEN 2 AND 999),
  pay_qty integer CHECK (pay_qty IS NULL OR pay_qty BETWEEN 0 AND 998),
  min_qty integer CHECK (min_qty IS NULL OR min_qty BETWEEN 1 AND 999),
  min_subtotal_cents integer CHECK (min_subtotal_cents IS NULL OR min_subtotal_cents > 0),
  max_qty integer CHECK (max_qty IS NULL OR max_qty BETWEEN 1 AND 999999),
  starts_at timestamptz,
  ends_at timestamptz,
  timezone text NOT NULL DEFAULT 'America/Sao_Paulo'
    CHECK (char_length(timezone) BETWEEN 1 AND 64 AND timezone ~ '^[A-Za-z0-9_+/-]+$'),
  -- Janela diária local (flash): 0=domingo … 6=sábado, no timezone acima.
  active_weekdays integer[]
    CHECK (active_weekdays IS NULL
      OR (cardinality(active_weekdays) BETWEEN 1 AND 7
          AND active_weekdays <@ ARRAY[0,1,2,3,4,5,6])),
  start_time time,
  end_time time,
  priority integer NOT NULL DEFAULT 0 CHECK (priority BETWEEN -1000 AND 1000),
  stackable boolean NOT NULL DEFAULT true,
  -- Grupo exclusivo (promo-core): só a primeira aplicada do grupo vale.
  exclusive_group text CHECK (exclusive_group IS NULL
    OR char_length(exclusive_group) BETWEEN 1 AND 80),
  audience text NOT NULL DEFAULT 'all'
    CHECK (audience IN ('all', 'first_purchase', 'specific_customer')),
  usage_limit_total integer
    CHECK (usage_limit_total IS NULL OR usage_limit_total BETWEEN 1 AND 1000000),
  usage_limit_per_customer integer
    CHECK (usage_limit_per_customer IS NULL
      OR usage_limit_per_customer BETWEEN 1 AND 10000),
  -- Regra complementar: {"tiers":[{"min_qty":3,"percent_bps":1000}, ...]} no
  -- progressive_qty. Objeto sempre, nunca array/escalar solto.
  rule jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(rule) = 'object'),
  created_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  updated_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT promotions_window_check
    CHECK (starts_at IS NULL OR ends_at IS NULL OR ends_at > starts_at),
  -- end_time <= start_time = janela diária que cruza a meia-noite.
  CONSTRAINT promotions_daily_window_check
    CHECK ((start_time IS NULL) = (end_time IS NULL)),
  CONSTRAINT promotions_customer_coupon_requires
    CHECK (type <> 'customer_coupon'
      OR (coupon_code IS NOT NULL AND customer_id IS NOT NULL)),
  CONSTRAINT promotions_customer_only_customer_coupon
    CHECK (customer_id IS NULL OR type = 'customer_coupon'
      OR audience = 'specific_customer'),
  CONSTRAINT promotions_specific_audience_requires_customer
    CHECK (audience <> 'specific_customer' OR customer_id IS NOT NULL),
  CONSTRAINT promotions_percent_requires_bps
    CHECK (type NOT IN ('percent', 'flash') OR percent_bps IS NOT NULL),
  CONSTRAINT promotions_fixed_requires_cents
    CHECK (type <> 'fixed' OR amount_cents IS NOT NULL),
  CONSTRAINT promotions_promo_price_requires_price
    CHECK (type <> 'promo_price' OR promo_price_cents IS NOT NULL),
  CONSTRAINT promotions_buy_x_pay_y_requires
    CHECK (type <> 'buy_x_pay_y'
      OR (buy_qty IS NOT NULL AND pay_qty IS NOT NULL AND pay_qty < buy_qty)),
  CONSTRAINT promotions_min_order_requires_minimum
    CHECK (type <> 'min_order' OR min_subtotal_cents IS NOT NULL),
  CONSTRAINT promotions_percent_or_fixed_requires_discount
    CHECK (type NOT IN ('department', 'brand', 'first_purchase',
                        'customer_coupon', 'min_order')
      OR percent_bps IS NOT NULL OR amount_cents IS NOT NULL),
  CONSTRAINT promotions_combo_requires_price
    CHECK (type <> 'combo' OR combo_price_cents IS NOT NULL),
  CONSTRAINT promotions_progressive_requires_tiers
    CHECK (type <> 'progressive_qty' OR (rule ? 'tiers')),
  -- free_shipping: sem percent_bps/amount_cents zera o frete; com um
  -- deles abate percentual/valor do frete. Os dois juntos, não.
  CONSTRAINT promotions_free_shipping_single_discount
    CHECK (type <> 'free_shipping'
      OR percent_bps IS NULL OR amount_cents IS NULL)
);
-- Cupom único por loja enquanto a promoção não encerrou (parcial): encerrar
-- libera o código para reuso futuro sem apagar o histórico de resgates.
-- store_id NULL (vale p/ todas) cai numa loja sentinela, como na 0008.
CREATE UNIQUE INDEX IF NOT EXISTS promotions_coupon_code_key
  ON public.promotions
    (coalesce(store_id, '00000000-0000-0000-0000-000000000000'::uuid), coupon_code)
  WHERE coupon_code IS NOT NULL AND status <> 'ended';
CREATE INDEX IF NOT EXISTS promotions_active_idx
  ON public.promotions (store_id, priority DESC, created_at)
  WHERE status = 'active';
CREATE INDEX IF NOT EXISTS promotions_customer_idx
  ON public.promotions (customer_id) WHERE customer_id IS NOT NULL;

GRANT SELECT ON public.promotions TO anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.promotions TO authenticated;
GRANT ALL ON public.promotions TO service_role;
ALTER TABLE public.promotions ENABLE ROW LEVEL SECURITY;
-- Público: só automática (sem cupom), ativa, na janela, de loja ativa.
-- Sem custo: esta tabela não tem custo; product_costs continua privado.
DROP POLICY IF EXISTS "Promoções: leitura pública das automáticas ativas" ON public.promotions;
CREATE POLICY "Promoções: leitura pública das automáticas ativas" ON public.promotions
  FOR SELECT TO anon, authenticated
  USING (
    status = 'active'
    AND coupon_code IS NULL
    AND (starts_at IS NULL OR starts_at <= now())
    AND (ends_at IS NULL OR ends_at >= now())
    AND (store_id IS NULL
      OR EXISTS (SELECT 1 FROM public.stores s WHERE s.id = store_id AND s.active))
  );
DROP POLICY IF EXISTS "Promoções: admin gerencia" ON public.promotions;
CREATE POLICY "Promoções: admin gerencia" ON public.promotions
  FOR ALL TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')))
  WITH CHECK ((select public.has_role((select auth.uid()), 'admin')));
DROP TRIGGER IF EXISTS promotions_updated_at ON public.promotions;
CREATE TRIGGER promotions_updated_at BEFORE UPDATE ON public.promotions
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ---------------------------------------------------------------------------
-- promotion_targets: a quem a promoção se aplica. Sem nenhum alvo = pedido
-- inteiro. category = products.subcategory; department =
-- products.category_slug (o "departamento" da loja); brand = products.brand
-- (comparação sem caixa, sobre o snapshot order_items.product_brand).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.promotion_targets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  promotion_id uuid NOT NULL REFERENCES public.promotions(id) ON DELETE CASCADE,
  target_type text NOT NULL
    CHECK (target_type IN ('product', 'category', 'department', 'brand')),
  product_id text REFERENCES public.products(id) ON DELETE CASCADE,
  category_slug text CHECK (category_slug IS NULL
    OR char_length(category_slug) BETWEEN 1 AND 80),
  department_slug text REFERENCES public.categories(slug) ON UPDATE CASCADE
    ON DELETE CASCADE,
  brand text CHECK (brand IS NULL OR char_length(brand) BETWEEN 1 AND 120),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT promotion_targets_shape_check CHECK (
    (target_type = 'product' AND product_id IS NOT NULL
      AND category_slug IS NULL AND department_slug IS NULL AND brand IS NULL)
    OR (target_type = 'category' AND category_slug IS NOT NULL
      AND product_id IS NULL AND department_slug IS NULL AND brand IS NULL)
    OR (target_type = 'department' AND department_slug IS NOT NULL
      AND product_id IS NULL AND category_slug IS NULL AND brand IS NULL)
    OR (target_type = 'brand' AND brand IS NOT NULL
      AND product_id IS NULL AND category_slug IS NULL AND department_slug IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS promotion_targets_product_key
  ON public.promotion_targets (promotion_id, product_id)
  WHERE target_type = 'product';
CREATE UNIQUE INDEX IF NOT EXISTS promotion_targets_category_key
  ON public.promotion_targets (promotion_id, category_slug)
  WHERE target_type = 'category';
CREATE UNIQUE INDEX IF NOT EXISTS promotion_targets_department_key
  ON public.promotion_targets (promotion_id, department_slug)
  WHERE target_type = 'department';
CREATE UNIQUE INDEX IF NOT EXISTS promotion_targets_brand_key
  ON public.promotion_targets (promotion_id, lower(brand))
  WHERE target_type = 'brand';
CREATE INDEX IF NOT EXISTS promotion_targets_promotion_idx
  ON public.promotion_targets (promotion_id);

GRANT SELECT ON public.promotion_targets TO anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.promotion_targets TO authenticated;
GRANT ALL ON public.promotion_targets TO service_role;
ALTER TABLE public.promotion_targets ENABLE ROW LEVEL SECURITY;
-- Público só enxerga alvo de promoção que ele já pode ver (automática ativa).
DROP POLICY IF EXISTS "Alvos de promoção: leitura pública" ON public.promotion_targets;
CREATE POLICY "Alvos de promoção: leitura pública" ON public.promotion_targets
  FOR SELECT TO anon, authenticated
  USING (EXISTS (
    SELECT 1 FROM public.promotions p
    WHERE p.id = promotion_id
      AND p.status = 'active' AND p.coupon_code IS NULL
      AND (p.starts_at IS NULL OR p.starts_at <= now())
      AND (p.ends_at IS NULL OR p.ends_at >= now())));
DROP POLICY IF EXISTS "Alvos de promoção: admin gerencia" ON public.promotion_targets;
CREATE POLICY "Alvos de promoção: admin gerencia" ON public.promotion_targets
  FOR ALL TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')))
  WITH CHECK ((select public.has_role((select auth.uid()), 'admin')));

-- ---------------------------------------------------------------------------
-- promotion_banners / promotion_showcases: apresentação da campanha.
-- Imagem vem da Central de Mídia (Fase 18): image_media_id referencia
-- media_assets e image_url guarda a URL https pública resolvida — nunca
-- foto aleatória/de banco de imagem. Campanha é texto livre do operador
-- (ex.: 'black-friday'); promotion_id liga à regra quando houver.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.promotion_banners (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid REFERENCES public.stores(id) ON DELETE SET NULL,
  promotion_id uuid REFERENCES public.promotions(id) ON DELETE SET NULL,
  campaign text NOT NULL CHECK (char_length(campaign) BETWEEN 2 AND 80),
  title text NOT NULL CHECK (char_length(title) BETWEEN 2 AND 160),
  subtitle text CHECK (subtitle IS NULL OR char_length(subtitle) <= 300),
  image_url text CHECK (image_url IS NULL
    OR (image_url ~ '^https://' AND char_length(image_url) <= 1000)),
  image_media_id uuid REFERENCES public.media_assets(id) ON DELETE SET NULL,
  link_url text CHECK (link_url IS NULL OR char_length(link_url) <= 1000),
  sort_order integer NOT NULL DEFAULT 0 CHECK (sort_order BETWEEN 0 AND 100000),
  active boolean NOT NULL DEFAULT true,
  starts_at timestamptz,
  ends_at timestamptz,
  timezone text NOT NULL DEFAULT 'America/Sao_Paulo'
    CHECK (char_length(timezone) BETWEEN 1 AND 64 AND timezone ~ '^[A-Za-z0-9_+/-]+$'),
  created_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  updated_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT promotion_banners_window_check
    CHECK (starts_at IS NULL OR ends_at IS NULL OR ends_at > starts_at)
);
CREATE INDEX IF NOT EXISTS promotion_banners_public_idx
  ON public.promotion_banners (store_id, sort_order, created_at) WHERE active;

CREATE TABLE IF NOT EXISTS public.promotion_showcases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid REFERENCES public.stores(id) ON DELETE SET NULL,
  promotion_id uuid REFERENCES public.promotions(id) ON DELETE SET NULL,
  campaign text NOT NULL CHECK (char_length(campaign) BETWEEN 2 AND 80),
  title text NOT NULL CHECK (char_length(title) BETWEEN 2 AND 160),
  subtitle text CHECK (subtitle IS NULL OR char_length(subtitle) <= 300),
  image_url text CHECK (image_url IS NULL
    OR (image_url ~ '^https://' AND char_length(image_url) <= 1000)),
  image_media_id uuid REFERENCES public.media_assets(id) ON DELETE SET NULL,
  link_url text CHECK (link_url IS NULL OR char_length(link_url) <= 1000),
  layout text NOT NULL DEFAULT 'grid' CHECK (layout IN ('grid', 'carousel', 'hero')),
  sort_order integer NOT NULL DEFAULT 0 CHECK (sort_order BETWEEN 0 AND 100000),
  active boolean NOT NULL DEFAULT true,
  starts_at timestamptz,
  ends_at timestamptz,
  timezone text NOT NULL DEFAULT 'America/Sao_Paulo'
    CHECK (char_length(timezone) BETWEEN 1 AND 64 AND timezone ~ '^[A-Za-z0-9_+/-]+$'),
  created_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  updated_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT promotion_showcases_window_check
    CHECK (starts_at IS NULL OR ends_at IS NULL OR ends_at > starts_at)
);
CREATE INDEX IF NOT EXISTS promotion_showcases_public_idx
  ON public.promotion_showcases (store_id, sort_order, created_at) WHERE active;

GRANT SELECT ON public.promotion_banners, public.promotion_showcases TO anon;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.promotion_banners, public.promotion_showcases TO authenticated;
GRANT ALL ON public.promotion_banners, public.promotion_showcases TO service_role;
ALTER TABLE public.promotion_banners ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.promotion_showcases ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Banners de promoção: leitura pública" ON public.promotion_banners;
CREATE POLICY "Banners de promoção: leitura pública" ON public.promotion_banners
  FOR SELECT TO anon, authenticated
  USING (
    active
    AND (starts_at IS NULL OR starts_at <= now())
    AND (ends_at IS NULL OR ends_at >= now())
    AND (store_id IS NULL
      OR EXISTS (SELECT 1 FROM public.stores s WHERE s.id = store_id AND s.active)));
DROP POLICY IF EXISTS "Banners de promoção: admin gerencia" ON public.promotion_banners;
CREATE POLICY "Banners de promoção: admin gerencia" ON public.promotion_banners
  FOR ALL TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')))
  WITH CHECK ((select public.has_role((select auth.uid()), 'admin')));
DROP POLICY IF EXISTS "Vitrines de promoção: leitura pública" ON public.promotion_showcases;
CREATE POLICY "Vitrines de promoção: leitura pública" ON public.promotion_showcases
  FOR SELECT TO anon, authenticated
  USING (
    active
    AND (starts_at IS NULL OR starts_at <= now())
    AND (ends_at IS NULL OR ends_at >= now())
    AND (store_id IS NULL
      OR EXISTS (SELECT 1 FROM public.stores s WHERE s.id = store_id AND s.active)));
DROP POLICY IF EXISTS "Vitrines de promoção: admin gerencia" ON public.promotion_showcases;
CREATE POLICY "Vitrines de promoção: admin gerencia" ON public.promotion_showcases
  FOR ALL TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')))
  WITH CHECK ((select public.has_role((select auth.uid()), 'admin')));
DROP TRIGGER IF EXISTS promotion_banners_updated_at ON public.promotion_banners;
CREATE TRIGGER promotion_banners_updated_at BEFORE UPDATE ON public.promotion_banners
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
DROP TRIGGER IF EXISTS promotion_showcases_updated_at ON public.promotion_showcases;
CREATE TRIGGER promotion_showcases_updated_at BEFORE UPDATE ON public.promotion_showcases
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ---------------------------------------------------------------------------
-- promotion_redemptions: uso efetivo. Nasce 'redeemed' dentro da transação
-- do pedido; cancelamento vira 'released' uma única vez e devolve o uso ao
-- limite. Escrita só pela RPC/trigger (service_role/SECURITY DEFINER):
-- cliente e admin NÃO escrevem direto via PostgREST.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.promotion_redemptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  promotion_id uuid NOT NULL REFERENCES public.promotions(id) ON DELETE RESTRICT,
  order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  customer_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  -- Telefone (só dígitos) identifica o convidado p/ limite por cliente e
  -- primeira compra quando não há conta. Não é exposto ao público (RLS).
  customer_phone text CHECK (customer_phone IS NULL
    OR customer_phone ~ '^[0-9]{10,11}$'),
  coupon_code text CHECK (coupon_code IS NULL
    OR coupon_code ~ '^[A-Z0-9][A-Z0-9_-]{2,39}$'),
  discount_cents integer NOT NULL CHECK (discount_cents >= 0),
  status text NOT NULL DEFAULT 'redeemed'
    CHECK (status IN ('redeemed', 'released')),
  redeemed_at timestamptz NOT NULL DEFAULT now(),
  released_at timestamptz,
  release_reason text CHECK (release_reason IS NULL
    OR char_length(release_reason) <= 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT promotion_redemptions_released_shape
    CHECK ((status = 'released') = (released_at IS NOT NULL))
);
-- Idempotência: um uso vivo por promoção+pedido. Retry do checkout com a
-- mesma idempotency_key cai no pedido existente e não resgata de novo; se
-- algo tentar inserir o segundo uso, o índice barra.
CREATE UNIQUE INDEX IF NOT EXISTS promotion_redemptions_one_redeemed_key
  ON public.promotion_redemptions (promotion_id, order_id)
  WHERE status = 'redeemed';
CREATE INDEX IF NOT EXISTS promotion_redemptions_promotion_idx
  ON public.promotion_redemptions (promotion_id, status, redeemed_at DESC);
CREATE INDEX IF NOT EXISTS promotion_redemptions_customer_idx
  ON public.promotion_redemptions (promotion_id, customer_id)
  WHERE status = 'redeemed' AND customer_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS promotion_redemptions_phone_idx
  ON public.promotion_redemptions (promotion_id, customer_phone)
  WHERE status = 'redeemed' AND customer_phone IS NOT NULL;
CREATE INDEX IF NOT EXISTS promotion_redemptions_order_idx
  ON public.promotion_redemptions (order_id);

REVOKE ALL ON public.promotion_redemptions FROM anon;
GRANT SELECT ON public.promotion_redemptions TO authenticated;
GRANT ALL ON public.promotion_redemptions TO service_role;
ALTER TABLE public.promotion_redemptions ENABLE ROW LEVEL SECURITY;
-- Só admin ou o dono do pedido/conta. Sem INSERT/UPDATE/DELETE p/ cliente.
DROP POLICY IF EXISTS "Resgates de promoção: admin ou dono lê" ON public.promotion_redemptions;
CREATE POLICY "Resgates de promoção: admin ou dono lê" ON public.promotion_redemptions
  FOR SELECT TO authenticated
  USING (
    (select public.has_role((select auth.uid()), 'admin'))
    OR customer_id = (select auth.uid())
    OR EXISTS (SELECT 1 FROM public.orders o
               WHERE o.id = order_id AND o.user_id = (select auth.uid())));

-- ---------------------------------------------------------------------------
-- order_promotions: snapshot imutável do que foi aplicado (nome, tipo,
-- regra e desconto da época). promotion_id é anulável (ON DELETE SET NULL)
-- para o histórico do pedido sobreviver à exclusão da promoção.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.order_promotions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  promotion_id uuid REFERENCES public.promotions(id) ON DELETE SET NULL,
  promotion_name text NOT NULL CHECK (char_length(promotion_name) BETWEEN 2 AND 120),
  promotion_type text NOT NULL CHECK (promotion_type IN (
    'percent', 'fixed', 'promo_price', 'buy_x_pay_y', 'progressive_qty',
    'combo', 'department', 'brand', 'flash', 'first_purchase',
    'customer_coupon', 'free_shipping', 'min_order')),
  coupon_code text CHECK (coupon_code IS NULL
    OR coupon_code ~ '^[A-Z0-9][A-Z0-9_-]{2,39}$'),
  rule_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(rule_snapshot) = 'object'),
  discount_cents integer NOT NULL CHECK (discount_cents >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS order_promotions_one_per_promotion_key
  ON public.order_promotions (order_id, promotion_id)
  WHERE promotion_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS order_promotions_order_idx
  ON public.order_promotions (order_id);
CREATE INDEX IF NOT EXISTS order_promotions_promotion_idx
  ON public.order_promotions (promotion_id) WHERE promotion_id IS NOT NULL;

REVOKE ALL ON public.order_promotions FROM anon;
GRANT SELECT ON public.order_promotions TO authenticated;
GRANT ALL ON public.order_promotions TO service_role;
ALTER TABLE public.order_promotions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Promoções do pedido: admin ou dono lê" ON public.order_promotions;
CREATE POLICY "Promoções do pedido: admin ou dono lê" ON public.order_promotions
  FOR SELECT TO authenticated
  USING (
    (select public.has_role((select auth.uid()), 'admin'))
    OR EXISTS (SELECT 1 FROM public.orders o
               WHERE o.id = order_id AND o.user_id = (select auth.uid())));

-- ---------------------------------------------------------------------------
-- Janela viva da promoção: status, starts_at/ends_at (instante absoluto) e
-- janela diária local de flash no timezone da promoção/loja. Timezone
-- desconhecido cai para America/Sao_Paulo em vez de derrubar o checkout
-- (o painel valida o nome IANA antes de salvar).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.promotion_is_live(
  _promo public.promotions, _store_timezone text
) RETURNS boolean LANGUAGE plpgsql STABLE SET search_path = public AS $$
DECLARE
  tz text := coalesce(nullif(_promo.timezone, ''), nullif(_store_timezone, ''),
                      'America/Sao_Paulo');
  local_now timestamp;
BEGIN
  IF _promo.status <> 'active' THEN RETURN false; END IF;
  IF _promo.starts_at IS NOT NULL AND _promo.starts_at > now() THEN RETURN false; END IF;
  IF _promo.ends_at IS NOT NULL AND _promo.ends_at < now() THEN RETURN false; END IF;
  IF _promo.active_weekdays IS NULL AND _promo.start_time IS NULL THEN
    RETURN true;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = tz) THEN
    tz := 'America/Sao_Paulo';
  END IF;
  local_now := now() AT TIME ZONE tz;
  IF _promo.active_weekdays IS NOT NULL
     AND NOT (extract(dow FROM local_now)::int = ANY (_promo.active_weekdays)) THEN
    RETURN false;
  END IF;
  IF _promo.start_time IS NOT NULL THEN
    IF _promo.start_time <= _promo.end_time THEN
      IF NOT (local_now::time >= _promo.start_time
              AND local_now::time < _promo.end_time) THEN
        RETURN false;
      END IF;
    ELSIF NOT (local_now::time >= _promo.start_time
               OR local_now::time < _promo.end_time) THEN
      RETURN false; -- janela que cruza a meia-noite
    END IF;
  END IF;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.promotion_is_live(public.promotions, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.promotion_is_live(public.promotions, text)
  TO service_role;

-- ---------------------------------------------------------------------------
-- Desconto (centavos) de UMA promoção sobre um pedido já gravado, com a
-- semântica do promo-core.ts: incide sobre o RESTANTE de cada linha
-- (tabela temporária promo_line_state, criada por place_order_promo na
-- mesma transação), percentual em basis points half-up por linha, escopo
-- por interseção entre tipos de alvo (dentro do tipo, OU), max_qty limita
-- unidades descontadas, buy_x_pay_y libera as unidades mais baratas.
-- Atualiza o restante das linhas e devolve o desconto; free_shipping
-- devolve o abatimento do frete restante informado. 0 = não se aplica.
-- Preço é o snapshot order_items.unit_price (por pacote, em venda por
-- peso), nunca o do navegador.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.promotion_discount_cents(
  _promotion_id uuid, _order_id uuid, _shipping_remaining_cents integer
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = public AS $$
DECLARE
  promo public.promotions;
  ord public.orders;
  subtotal_cents integer;
  eligible_ids uuid[] := '{}';
  eligible_qty integer := 0;
  line_ids uuid[] := '{}';
  line_discounts integer[] := '{}';
  discount integer := 0;
  tier_bps integer;
  combo_sets integer;
  combo_reference_cents integer;
  rec record;
  units_left integer;
  take_units integer;
  base_cents integer;
  total_base integer;
  amount_left integer;
  give_cents integer;
  free_units integer;
  i integer;
BEGIN
  SELECT * INTO promo FROM public.promotions WHERE id = _promotion_id;
  IF NOT FOUND THEN RETURN 0; END IF;
  SELECT * INTO ord FROM public.orders WHERE id = _order_id;
  IF NOT FOUND THEN RETURN 0; END IF;
  subtotal_cents := round(ord.subtotal * 100)::integer;

  IF promo.min_subtotal_cents IS NOT NULL
     AND subtotal_cents < promo.min_subtotal_cents THEN RETURN 0; END IF;

  IF promo.type = 'free_shipping' THEN
    IF coalesce(_shipping_remaining_cents, 0) <= 0 THEN RETURN 0; END IF;
    IF promo.percent_bps IS NOT NULL THEN
      RETURN floor((_shipping_remaining_cents::bigint * promo.percent_bps
                    + 5000) / 10000)::integer;
    ELSIF promo.amount_cents IS NOT NULL THEN
      RETURN least(promo.amount_cents, _shipping_remaining_cents);
    END IF;
    RETURN _shipping_remaining_cents;
  END IF;

  -- Elegíveis: interseção entre tipos de alvo presentes.
  SELECT coalesce(array_agg(oi.id ORDER BY oi.product_id,
                             coalesce(oi.variant_id, ''), oi.unit_price), '{}'),
         coalesce(sum(oi.quantity), 0)
  INTO eligible_ids, eligible_qty
  FROM public.order_items oi
  JOIN public.products p ON p.id = oi.product_id
  WHERE oi.order_id = _order_id
    AND (NOT EXISTS (SELECT 1 FROM public.promotion_targets t
                     WHERE t.promotion_id = promo.id
                       AND t.target_type = 'product')
      OR oi.product_id IN (SELECT t.product_id FROM public.promotion_targets t
                           WHERE t.promotion_id = promo.id
                             AND t.target_type = 'product'))
    AND (NOT EXISTS (SELECT 1 FROM public.promotion_targets t
                     WHERE t.promotion_id = promo.id
                       AND t.target_type = 'category')
      OR p.subcategory IN (SELECT t.category_slug
                           FROM public.promotion_targets t
                           WHERE t.promotion_id = promo.id
                             AND t.target_type = 'category'))
    AND (NOT EXISTS (SELECT 1 FROM public.promotion_targets t
                     WHERE t.promotion_id = promo.id
                       AND t.target_type = 'department')
      OR p.category_slug IN (SELECT t.department_slug
                             FROM public.promotion_targets t
                             WHERE t.promotion_id = promo.id
                               AND t.target_type = 'department'))
    AND (NOT EXISTS (SELECT 1 FROM public.promotion_targets t
                     WHERE t.promotion_id = promo.id
                       AND t.target_type = 'brand')
      OR lower(oi.product_brand) IN (SELECT lower(t.brand)
                                     FROM public.promotion_targets t
                                     WHERE t.promotion_id = promo.id
                                       AND t.target_type = 'brand'));

  IF promo.type = 'combo' THEN
    SELECT min(coalesce(q.qty, 0)), sum(coalesce(q.unit_cents, 0))
    INTO combo_sets, combo_reference_cents
    FROM public.promotion_targets t
    LEFT JOIN (
      SELECT oi.product_id, sum(oi.quantity) AS qty,
             min(round(oi.unit_price * 100)::integer) AS unit_cents
      FROM public.order_items oi WHERE oi.order_id = _order_id
      GROUP BY oi.product_id
    ) q ON q.product_id = t.product_id
    WHERE t.promotion_id = promo.id AND t.target_type = 'product';
    IF coalesce(combo_sets, 0) = 0 OR promo.combo_price_cents IS NULL THEN
      RETURN 0;
    END IF;
    IF promo.max_qty IS NOT NULL THEN
      combo_sets := least(combo_sets, promo.max_qty);
    END IF;
    discount := greatest(0, combo_reference_cents - promo.combo_price_cents)
                * combo_sets;
    IF discount <= 0 THEN RETURN 0; END IF;
    -- Distribui sobre o restante das linhas dos produtos do combo.
    SELECT coalesce(sum(st.remaining_cents), 0) INTO total_base
    FROM public.order_items oi
    JOIN promo_line_state st ON st.order_item_id = oi.id
    WHERE oi.order_id = _order_id
      AND oi.product_id IN (SELECT t.product_id FROM public.promotion_targets t
                            WHERE t.promotion_id = promo.id
                              AND t.target_type = 'product');
    discount := least(discount, total_base);
    amount_left := discount;
    FOR rec IN
      SELECT oi.id, st.remaining_cents
      FROM public.order_items oi
      JOIN promo_line_state st ON st.order_item_id = oi.id
      WHERE oi.order_id = _order_id
        AND oi.product_id IN (SELECT t.product_id
                              FROM public.promotion_targets t
                              WHERE t.promotion_id = promo.id
                                AND t.target_type = 'product')
      ORDER BY oi.product_id, coalesce(oi.variant_id, ''), oi.unit_price
    LOOP
      give_cents := CASE WHEN total_base <= 0 THEN 0
        ELSE least(rec.remaining_cents,
                   round(amount_left::numeric * rec.remaining_cents
                         / total_base)::integer) END;
      line_ids := line_ids || rec.id;
      line_discounts := line_discounts || give_cents;
      amount_left := amount_left - give_cents;
      total_base := total_base - rec.remaining_cents;
    END LOOP;
    discount := discount - amount_left;
  ELSE
    IF eligible_qty = 0 THEN RETURN 0; END IF;
    IF promo.min_qty IS NOT NULL AND eligible_qty < promo.min_qty THEN
      RETURN 0;
    END IF;

    IF promo.type = 'buy_x_pay_y' THEN
      free_units := (least(eligible_qty, coalesce(promo.max_qty, eligible_qty))
                     / promo.buy_qty) * (promo.buy_qty - promo.pay_qty);
      IF free_units <= 0 THEN RETURN 0; END IF;
      FOR rec IN
        SELECT oi.id, oi.quantity, st.remaining_cents
        FROM public.order_items oi
        JOIN promo_line_state st ON st.order_item_id = oi.id
        WHERE oi.id = ANY (eligible_ids)
        ORDER BY oi.unit_price, oi.product_id, coalesce(oi.variant_id, '')
      LOOP
        EXIT WHEN free_units <= 0;
        take_units := least(rec.quantity, free_units);
        free_units := free_units - take_units;
        give_cents := CASE WHEN take_units >= rec.quantity
          THEN rec.remaining_cents
          ELSE floor((2::bigint * rec.remaining_cents * take_units
                      + rec.quantity) / (2 * rec.quantity))::integer END;
        line_ids := line_ids || rec.id;
        line_discounts := line_discounts || give_cents;
      END LOOP;
    ELSIF promo.type = 'progressive_qty' THEN
      SELECT max((tier->>'percent_bps')::integer) INTO tier_bps
      FROM jsonb_array_elements(coalesce(promo.rule->'tiers', '[]'::jsonb)) tier
      WHERE (tier->>'min_qty')::integer <= eligible_qty;
      IF tier_bps IS NULL THEN RETURN 0; END IF;
      units_left := coalesce(promo.max_qty, eligible_qty);
      FOR rec IN
        SELECT oi.id, oi.quantity, st.remaining_cents
        FROM public.order_items oi
        JOIN promo_line_state st ON st.order_item_id = oi.id
        WHERE oi.id = ANY (eligible_ids)
        ORDER BY oi.product_id, coalesce(oi.variant_id, ''), oi.unit_price
      LOOP
        take_units := greatest(0, least(rec.quantity, units_left));
        units_left := units_left - take_units;
        base_cents := CASE WHEN take_units >= rec.quantity
          THEN rec.remaining_cents
          WHEN take_units <= 0 THEN 0
          ELSE floor((2::bigint * rec.remaining_cents * take_units
                      + rec.quantity) / (2 * rec.quantity))::integer END;
        give_cents := floor((base_cents::bigint * tier_bps + 5000)
                            / 10000)::integer;
        line_ids := line_ids || rec.id;
        line_discounts := line_discounts || least(give_cents, rec.remaining_cents);
      END LOOP;
    ELSIF promo.type = 'promo_price' THEN
      units_left := coalesce(promo.max_qty, eligible_qty);
      FOR rec IN
        SELECT oi.id, oi.quantity, st.remaining_cents
        FROM public.order_items oi
        JOIN promo_line_state st ON st.order_item_id = oi.id
        WHERE oi.id = ANY (eligible_ids)
        ORDER BY oi.product_id, coalesce(oi.variant_id, ''), oi.unit_price
      LOOP
        take_units := greatest(0, least(rec.quantity, units_left));
        units_left := units_left - take_units;
        base_cents := CASE WHEN take_units >= rec.quantity
          THEN rec.remaining_cents
          WHEN take_units <= 0 THEN 0
          ELSE floor((2::bigint * rec.remaining_cents * take_units
                      + rec.quantity) / (2 * rec.quantity))::integer END;
        give_cents := greatest(0, least(rec.remaining_cents,
          base_cents - take_units * promo.promo_price_cents));
        line_ids := line_ids || rec.id;
        line_discounts := line_discounts || give_cents;
      END LOOP;
    ELSIF promo.percent_bps IS NOT NULL THEN
      -- percent/flash e percentuais de department/brand/first_purchase/
      -- customer_coupon/min_order.
      units_left := coalesce(promo.max_qty, eligible_qty);
      FOR rec IN
        SELECT oi.id, oi.quantity, st.remaining_cents
        FROM public.order_items oi
        JOIN promo_line_state st ON st.order_item_id = oi.id
        WHERE oi.id = ANY (eligible_ids)
        ORDER BY oi.product_id, coalesce(oi.variant_id, ''), oi.unit_price
      LOOP
        take_units := greatest(0, least(rec.quantity, units_left));
        units_left := units_left - take_units;
        base_cents := CASE WHEN take_units >= rec.quantity
          THEN rec.remaining_cents
          WHEN take_units <= 0 THEN 0
          ELSE floor((2::bigint * rec.remaining_cents * take_units
                      + rec.quantity) / (2 * rec.quantity))::integer END;
        give_cents := floor((base_cents::bigint * promo.percent_bps + 5000)
                            / 10000)::integer;
        line_ids := line_ids || rec.id;
        line_discounts := line_discounts || least(give_cents, rec.remaining_cents);
      END LOOP;
    ELSE
      -- fixed e valores fixos dos tipos acima: distribui o valor sobre a
      -- base elegível (restante proporcional às unidades que entram).
      units_left := coalesce(promo.max_qty, eligible_qty);
      total_base := 0;
      FOR rec IN
        SELECT oi.id, oi.quantity, st.remaining_cents
        FROM public.order_items oi
        JOIN promo_line_state st ON st.order_item_id = oi.id
        WHERE oi.id = ANY (eligible_ids)
        ORDER BY oi.product_id, coalesce(oi.variant_id, ''), oi.unit_price
      LOOP
        take_units := greatest(0, least(rec.quantity, units_left));
        units_left := units_left - take_units;
        base_cents := CASE WHEN take_units >= rec.quantity
          THEN rec.remaining_cents
          WHEN take_units <= 0 THEN 0
          ELSE floor((2::bigint * rec.remaining_cents * take_units
                      + rec.quantity) / (2 * rec.quantity))::integer END;
        line_ids := line_ids || rec.id;
        line_discounts := line_discounts || base_cents; -- base, por enquanto
        total_base := total_base + base_cents;
      END LOOP;
      amount_left := least(coalesce(promo.amount_cents, 0), total_base);
      discount := amount_left;
      FOR i IN 1 .. coalesce(array_length(line_ids, 1), 0) LOOP
        base_cents := line_discounts[i];
        give_cents := CASE WHEN total_base <= 0 THEN 0
          ELSE least(base_cents,
                     round(amount_left::numeric * base_cents
                           / total_base)::integer) END;
        line_discounts[i] := give_cents;
        amount_left := amount_left - give_cents;
        total_base := total_base - base_cents;
      END LOOP;
      discount := discount - amount_left;
    END IF;
    IF promo.type <> 'fixed' AND promo.percent_bps IS NULL
       AND promo.type NOT IN ('buy_x_pay_y', 'progressive_qty', 'promo_price') THEN
      discount := 0; -- sem percent_bps nem amount_cents: configuração inválida
      line_discounts := ARRAY(SELECT 0 FROM unnest(line_discounts));
    ELSE
      SELECT coalesce(sum(d), 0) INTO discount FROM unnest(line_discounts) d;
    END IF;
  END IF;

  IF discount <= 0 THEN RETURN 0; END IF;
  UPDATE promo_line_state st
  SET remaining_cents = greatest(0, st.remaining_cents - x.discount_cents)
  FROM unnest(line_ids, line_discounts) AS x(order_item_id, discount_cents)
  WHERE st.order_item_id = x.order_item_id;
  RETURN discount;
END $$;
REVOKE ALL ON FUNCTION public.promotion_discount_cents(uuid, uuid, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.promotion_discount_cents(uuid, uuid, integer)
  TO service_role;

-- ---------------------------------------------------------------------------
-- Cliente já comprou? (primeira compra) — conta OU telefone, pedido não
-- cancelado, fora o pedido atual. Sem identidade, não dá para provar
-- primeira compra: retorna true (bloqueia) em vez de liberar no escuro.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.customer_has_prior_order(
  _user_id uuid, _phone_digits text, _exclude_order_id uuid
) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public AS $$
  SELECT CASE
    WHEN _user_id IS NULL AND coalesce(_phone_digits, '') = '' THEN true
    ELSE EXISTS (
      SELECT 1 FROM public.orders o
      WHERE o.status <> 'cancelled'
        AND (_exclude_order_id IS NULL OR o.id <> _exclude_order_id)
        AND ((_user_id IS NOT NULL AND o.user_id = _user_id)
          OR (coalesce(_phone_digits, '') <> ''
              AND regexp_replace(o.customer_phone, '\D', '', 'g') = _phone_digits)))
  END;
$$;
REVOKE ALL ON FUNCTION public.customer_has_prior_order(uuid, text, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.customer_has_prior_order(uuid, text, uuid)
  TO service_role;

-- ---------------------------------------------------------------------------
-- Validação do cupom sob o lock da promoção. Qualquer falha lança
-- 'invalid_coupon:<motivo>' — dentro de place_order_promo isso derruba a
-- transação inteira (pedido não nasce). _subtotal_cents NULL = pré-checagem
-- antes de place_order (mínimo ainda desconhecido, confere depois).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.assert_coupon_valid(
  _promo public.promotions, _user_id uuid, _phone_digits text,
  _subtotal_cents integer, _exclude_order_id uuid, _store_timezone text
) RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path = public AS $$
DECLARE
  used_total integer;
  used_customer integer;
BEGIN
  IF _promo.status = 'ended' THEN
    RAISE EXCEPTION 'invalid_coupon:expired';
  END IF;
  IF _promo.status <> 'active' THEN
    RAISE EXCEPTION 'invalid_coupon:inactive';
  END IF;
  IF _promo.starts_at IS NOT NULL AND _promo.starts_at > now() THEN
    RAISE EXCEPTION 'invalid_coupon:not_started';
  END IF;
  IF _promo.ends_at IS NOT NULL AND _promo.ends_at < now() THEN
    RAISE EXCEPTION 'invalid_coupon:expired';
  END IF;
  IF NOT public.promotion_is_live(_promo, _store_timezone) THEN
    RAISE EXCEPTION 'invalid_coupon:not_started';
  END IF;
  IF _promo.customer_id IS NOT NULL
     AND (_user_id IS NULL OR _promo.customer_id <> _user_id) THEN
    RAISE EXCEPTION 'invalid_coupon:customer_mismatch';
  END IF;
  IF (_promo.type = 'first_purchase' OR _promo.audience = 'first_purchase')
     AND public.customer_has_prior_order(_user_id, _phone_digits, _exclude_order_id) THEN
    RAISE EXCEPTION 'invalid_coupon:first_purchase_only';
  END IF;
  IF _promo.usage_limit_total IS NOT NULL THEN
    SELECT count(*) INTO used_total FROM public.promotion_redemptions
    WHERE promotion_id = _promo.id AND status = 'redeemed';
    IF used_total >= _promo.usage_limit_total THEN
      RAISE EXCEPTION 'invalid_coupon:usage_limit';
    END IF;
  END IF;
  IF _promo.usage_limit_per_customer IS NOT NULL THEN
    SELECT count(*) INTO used_customer FROM public.promotion_redemptions
    WHERE promotion_id = _promo.id AND status = 'redeemed'
      AND ((_user_id IS NOT NULL AND customer_id = _user_id)
        OR (coalesce(_phone_digits, '') <> ''
            AND customer_phone = _phone_digits));
    IF used_customer >= _promo.usage_limit_per_customer THEN
      RAISE EXCEPTION 'invalid_coupon:customer_limit';
    END IF;
  END IF;
  IF _subtotal_cents IS NOT NULL AND _promo.min_subtotal_cents IS NOT NULL
     AND _subtotal_cents < _promo.min_subtotal_cents THEN
    RAISE EXCEPTION 'invalid_coupon:min_order';
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.assert_coupon_valid(
  public.promotions, uuid, text, integer, uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assert_coupon_valid(
  public.promotions, uuid, text, integer, uuid, text)
  TO service_role;

-- ---------------------------------------------------------------------------
-- place_order_promo: mesma assinatura de place_order (0011) + _coupon_code.
-- Ordem das operações (tudo numa transação):
--   1. idempotência: pedido já existe -> devolve o gravado (com snapshot);
--      retry com cupom diferente do aplicado é recusado.
--   2. trava FOR UPDATE, em ordem canônica, as promoções automáticas
--      ativas da loja dos itens e a do cupom (mesmo inativa, p/ validar).
--   3. pré-valida o cupom (existe/ativo/janela timezone da loja/limites/
--      primeira compra/exclusivo do cliente) — inválido: exceção, nada nasce.
--   4. chama place_order (preço/estoque/frete/faixa, como sempre). Se ele
--      recusa (ok=false), devolve a recusa sem consumir promoção.
--   5. revalida o cupom com o subtotal real (mínimo) e aplica as
--      candidatas sobre order_items na ordem/semântica do promo-core
--      (priority desc/id, restante por linha, grupo exclusivo, bloqueio
--      de não acumulável exceto frete). Cupom sem desconto no carrinho
--      (alvo ausente, frete já grátis) é 'not_applicable' e cupom
--      bloqueado é 'exclusive_conflict' — nunca ignorado em silêncio,
--      os dois derrubam a transação.
--   6. grava
--      order_promotions (snapshot) + promotion_redemptions e ajusta
--      orders.discount/total (total nunca negativo).
-- Automática esgotada/fora da janela/sem alvo simplesmente não aplica
-- (sem snapshot nem resgate); só o cupom informado pode derrubar o pedido.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.place_order_promo(
  _idempotency_key uuid, _user_id uuid, _customer_name text, _customer_phone text,
  _cep text, _delivery_address text, _delivery_date date, _delivery_slot text,
  _payment_method text, _notes text, _items jsonb, _coupon_code text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  coupon text := nullif(upper(trim(coalesce(_coupon_code, ''))), '');
  phone_digits text := regexp_replace(coalesce(_customer_phone, ''), '\D', '', 'g');
  existing public.orders;
  coupon_promo public.promotions;
  promo public.promotions;
  ord public.orders;
  store_tz text;
  result jsonb;
  subtotal_cents integer;
  fee_cents integer;
  accepted_ids uuid[] := '{}';
  accepted_discounts integer[] := '{}';
  used_exclusive_groups text[] := '{}';
  blocked_by_non_stackable boolean := false;
  shipping_remaining_cents integer := 0;
  i integer;
  total_discount_cents integer := 0;
  applied jsonb := '[]'::jsonb;
BEGIN
  IF coupon IS NOT NULL AND coupon !~ '^[A-Z0-9][A-Z0-9_-]{2,39}$' THEN
    RAISE EXCEPTION 'invalid_coupon:not_found';
  END IF;

  SELECT * INTO existing FROM public.orders WHERE idempotency_key = _idempotency_key;
  IF FOUND THEN
    IF coupon IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.order_promotions
      WHERE order_id = existing.id AND coupon_code = coupon) THEN
      RAISE EXCEPTION 'invalid_coupon:not_applicable';
    END IF;
    SELECT coalesce(jsonb_agg(jsonb_build_object(
             'promotion_id', op.promotion_id, 'name', op.promotion_name,
             'type', op.promotion_type, 'coupon_code', op.coupon_code,
             'discount_cents', op.discount_cents) ORDER BY op.created_at), '[]'::jsonb)
    INTO applied FROM public.order_promotions op WHERE op.order_id = existing.id;
    RETURN jsonb_build_object('ok', true, 'duplicate', true, 'id', existing.id,
      'order_number', existing.order_number, 'subtotal', existing.subtotal,
      'delivery_fee', existing.delivery_fee, 'discount', existing.discount,
      'total', existing.total, 'coupon_code', coupon, 'promotions', applied);
  END IF;

  -- Lock canônico das candidatas (prioridade, criação, id): serializa o
  -- consumo de limite entre checkouts concorrentes, sem deadlock entre si.
  PERFORM 1 FROM public.promotions p
  WHERE (p.store_id IS NULL OR p.store_id IN (
           SELECT pr.store_id FROM public.products pr
           WHERE pr.id IN (SELECT x->>'product_id'
                           FROM jsonb_array_elements(
                             CASE WHEN jsonb_typeof(_items) = 'array'
                                  THEN _items ELSE '[]'::jsonb END) x)
             AND pr.store_id IS NOT NULL))
    AND ((p.coupon_code IS NULL AND p.status = 'active')
      OR (coupon IS NOT NULL AND p.coupon_code = coupon))
  ORDER BY p.priority DESC, p.created_at, p.id
  FOR UPDATE;

  IF coupon IS NOT NULL THEN
    SELECT p.* INTO coupon_promo FROM public.promotions p
    WHERE p.coupon_code = coupon
      AND (p.store_id IS NULL OR p.store_id IN (
             SELECT pr.store_id FROM public.products pr
             WHERE pr.id IN (SELECT x->>'product_id'
                             FROM jsonb_array_elements(
                               CASE WHEN jsonb_typeof(_items) = 'array'
                                    THEN _items ELSE '[]'::jsonb END) x)
               AND pr.store_id IS NOT NULL))
    ORDER BY (p.status <> 'ended') DESC, (p.store_id IS NOT NULL) DESC,
             p.created_at
    LIMIT 1;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'invalid_coupon:not_found';
    END IF;
    SELECT s.timezone INTO store_tz FROM public.stores s
    WHERE s.id = coupon_promo.store_id;
    PERFORM public.assert_coupon_valid(
      coupon_promo, _user_id, phone_digits, NULL, NULL, store_tz);
  END IF;

  result := public.place_order(
    _idempotency_key, _user_id, _customer_name, _customer_phone, _cep,
    _delivery_address, _delivery_date, _delivery_slot, _payment_method,
    _notes, _items);
  IF coalesce((result->>'ok')::boolean, false) IS NOT TRUE THEN
    RETURN result;
  END IF;
  IF coalesce((result->>'duplicate')::boolean, false) THEN
    -- Corrida de idempotência resolvida dentro de place_order: o pedido
    -- gravado já traz desconto/snapshot da primeira tentativa.
    RETURN result || jsonb_build_object('coupon_code', coupon);
  END IF;

  SELECT * INTO ord FROM public.orders WHERE id = (result->>'id')::uuid FOR UPDATE;
  SELECT s.timezone INTO store_tz FROM public.stores s WHERE s.id = ord.store_id;
  subtotal_cents := round(ord.subtotal * 100)::integer;
  fee_cents := round(ord.delivery_fee * 100)::integer;

  IF coupon IS NOT NULL THEN
    SELECT * INTO coupon_promo FROM public.promotions WHERE id = coupon_promo.id;
    PERFORM public.assert_coupon_valid(
      coupon_promo, _user_id, phone_digits, subtotal_cents, ord.id, store_tz);
  END IF;

  -- Restante por linha (promo-core): cada promoção incide sobre o que
  -- sobrou da linha depois das anteriores, na ordem priority desc/id.
  -- IF NOT EXISTS + TRUNCATE (não DROP/CREATE): recriar a temporária
  -- trocaria o OID e quebraria planos plpgsql em cache na sessão.
  CREATE TEMP TABLE IF NOT EXISTS promo_line_state (
    order_item_id uuid PRIMARY KEY,
    remaining_cents integer NOT NULL CHECK (remaining_cents >= 0)
  ) ON COMMIT DROP;
  TRUNCATE promo_line_state;
  INSERT INTO promo_line_state (order_item_id, remaining_cents)
  SELECT id, round(subtotal * 100)::integer
  FROM public.order_items WHERE order_id = ord.id;
  shipping_remaining_cents := fee_cents;

  FOR promo IN
    SELECT p.* FROM public.promotions p
    WHERE (p.store_id IS NULL OR p.store_id = ord.store_id)
      AND ((p.coupon_code IS NULL AND p.status = 'active')
        OR (coupon IS NOT NULL AND p.id = coupon_promo.id))
    ORDER BY p.priority DESC, p.id
  LOOP
    DECLARE
      d integer;
      used_total integer;
      used_customer integer;
      is_coupon boolean := coupon IS NOT NULL AND promo.id = coupon_promo.id;
    BEGIN
      IF NOT is_coupon THEN
        -- Automática: fora da janela, de outro cliente, esgotada ou sem
        -- primeira compra simplesmente não aplica.
        IF NOT public.promotion_is_live(promo, store_tz) THEN CONTINUE; END IF;
        IF promo.customer_id IS NOT NULL
           AND (_user_id IS NULL OR promo.customer_id <> _user_id) THEN
          CONTINUE;
        END IF;
        IF (promo.type = 'first_purchase' OR promo.audience = 'first_purchase')
           AND public.customer_has_prior_order(_user_id, phone_digits, ord.id) THEN
          CONTINUE;
        END IF;
        IF promo.usage_limit_total IS NOT NULL THEN
          SELECT count(*) INTO used_total FROM public.promotion_redemptions
          WHERE promotion_id = promo.id AND status = 'redeemed';
          IF used_total >= promo.usage_limit_total THEN CONTINUE; END IF;
        END IF;
        IF promo.usage_limit_per_customer IS NOT NULL THEN
          SELECT count(*) INTO used_customer FROM public.promotion_redemptions
          WHERE promotion_id = promo.id AND status = 'redeemed'
            AND ((_user_id IS NOT NULL AND customer_id = _user_id)
              OR (phone_digits <> '' AND customer_phone = phone_digits));
          IF used_customer >= promo.usage_limit_per_customer THEN CONTINUE; END IF;
        END IF;
      END IF;
      -- Empilhamento do promo-core: não acumulável aplicada bloqueia as
      -- seguintes, exceto free_shipping; grupo exclusivo, só a primeira.
      IF blocked_by_non_stackable AND promo.type <> 'free_shipping' THEN
        IF is_coupon THEN
          RAISE EXCEPTION 'invalid_coupon:exclusive_conflict';
        END IF;
        CONTINUE;
      END IF;
      IF promo.exclusive_group IS NOT NULL
         AND promo.exclusive_group = ANY (used_exclusive_groups) THEN
        IF is_coupon THEN
          RAISE EXCEPTION 'invalid_coupon:exclusive_conflict';
        END IF;
        CONTINUE;
      END IF;
      d := public.promotion_discount_cents(
        promo.id, ord.id, shipping_remaining_cents);
      IF d <= 0 THEN
        IF is_coupon THEN
          RAISE EXCEPTION 'invalid_coupon:not_applicable';
        END IF;
        CONTINUE;
      END IF;
      accepted_ids := accepted_ids || promo.id;
      accepted_discounts := accepted_discounts || d;
      total_discount_cents := total_discount_cents + d;
      IF promo.type = 'free_shipping' THEN
        shipping_remaining_cents := shipping_remaining_cents - d;
      END IF;
      IF promo.exclusive_group IS NOT NULL THEN
        used_exclusive_groups := used_exclusive_groups || promo.exclusive_group;
      END IF;
      IF NOT promo.stackable AND promo.type <> 'free_shipping' THEN
        blocked_by_non_stackable := true;
      END IF;
    END;
  END LOOP;

  IF coupon IS NOT NULL
     AND NOT (coupon_promo.id = ANY (accepted_ids)) THEN
    RAISE EXCEPTION 'invalid_coupon:not_applicable';
  END IF;

  FOR i IN 1 .. coalesce(array_length(accepted_ids, 1), 0) LOOP
    SELECT * INTO promo FROM public.promotions WHERE id = accepted_ids[i];
    INSERT INTO public.order_promotions
      (order_id, promotion_id, promotion_name, promotion_type, coupon_code,
       rule_snapshot, discount_cents)
    VALUES (ord.id, promo.id, promo.name, promo.type, promo.coupon_code,
      jsonb_build_object(
        'type', promo.type, 'coupon_code', promo.coupon_code,
        'percent_bps', promo.percent_bps,
        'amount_cents', promo.amount_cents,
        'promo_price_cents', promo.promo_price_cents,
        'combo_price_cents', promo.combo_price_cents,
        'buy_qty', promo.buy_qty, 'pay_qty', promo.pay_qty,
        'min_qty', promo.min_qty,
        'min_subtotal_cents', promo.min_subtotal_cents,
        'max_qty', promo.max_qty,
        'starts_at', promo.starts_at, 'ends_at', promo.ends_at,
        'timezone', promo.timezone, 'priority', promo.priority,
        'stackable', promo.stackable,
        'exclusive_group', promo.exclusive_group, 'audience', promo.audience,
        'rule', promo.rule,
        'targets', coalesce((
          SELECT jsonb_agg(jsonb_build_object(
                   'target_type', t.target_type, 'product_id', t.product_id,
                   'category_slug', t.category_slug,
                   'department_slug', t.department_slug, 'brand', t.brand)
                 ORDER BY t.created_at)
          FROM public.promotion_targets t WHERE t.promotion_id = promo.id),
          '[]'::jsonb)),
      accepted_discounts[i]);
    INSERT INTO public.promotion_redemptions
      (promotion_id, order_id, customer_id, customer_phone, coupon_code,
       discount_cents, status)
    VALUES (promo.id, ord.id, _user_id, nullif(phone_digits, ''),
            promo.coupon_code, accepted_discounts[i], 'redeemed')
    ON CONFLICT (promotion_id, order_id) WHERE status = 'redeemed'
    DO NOTHING;
    applied := applied || jsonb_build_object(
      'promotion_id', promo.id, 'name', promo.name, 'type', promo.type,
      'coupon_code', promo.coupon_code, 'discount_cents', accepted_discounts[i]);
  END LOOP;

  UPDATE public.orders
  SET discount = round((round(discount * 100)::integer
                        + total_discount_cents) / 100.0, 2),
      total = greatest(0, round(subtotal + delivery_fee
        - (round(discount * 100)::integer + total_discount_cents) / 100.0, 2))
  WHERE id = ord.id
  RETURNING * INTO ord;

  RETURN result || jsonb_build_object(
    'discount', ord.discount, 'total', ord.total,
    'coupon_code', coupon, 'promotions', applied,
    'discount_cents', total_discount_cents);
END $$;
REVOKE ALL ON FUNCTION public.place_order_promo(
  uuid, uuid, text, text, text, text, date, text, text, text, jsonb, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.place_order_promo(
  uuid, uuid, text, text, text, text, date, text, text, text, jsonb, text)
  TO service_role;

-- ---------------------------------------------------------------------------
-- Cancelamento libera o uso UMA vez: redeemed -> released (idempotente —
-- repetir não muda nada nem devolve limite em dobro). O snapshot e os
-- totais do pedido cancelado ficam como histórico.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.release_promotion_on_cancel(_order_id uuid)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  released integer;
BEGIN
  UPDATE public.promotion_redemptions
  SET status = 'released', released_at = now(),
      release_reason = 'order_cancelled'
  WHERE order_id = _order_id AND status = 'redeemed';
  GET DIAGNOSTICS released = ROW_COUNT;
  RETURN released;
END $$;
REVOKE ALL ON FUNCTION public.release_promotion_on_cancel(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_promotion_on_cancel(uuid)
  TO service_role;

CREATE OR REPLACE FUNCTION public.release_promotion_on_cancel()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.status = 'cancelled' AND OLD.status <> 'cancelled' THEN
    PERFORM public.release_promotion_on_cancel(NEW.id);
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.release_promotion_on_cancel()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS orders_release_promotion_on_cancel ON public.orders;
CREATE TRIGGER orders_release_promotion_on_cancel
  AFTER UPDATE OF status ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.release_promotion_on_cancel();
