-- 0037 — Fase 24 (backend/DB): disponibilidade comercial, CSV
-- transacional, pausa da loja completa, paginação administrativa e
-- demanda de busca p/ BI (suporte às fases 26–29).
--
-- NÃO aplicada por este pacote: aplicar só com autorização separada,
-- backup lógico com restore provado e homologação (coordenador).
-- Aditiva/idempotente; não ativa cobrança, integração nem SaaS.
-- Escala (Fase 30): disponibilidade set-based sem função por linha,
-- busca com normalização/tsvector materializados
-- (product_search_index) e paginação estreita-primeiro com CTEs
-- MATERIALIZED + plano customizado — ver cabeçalhos das seções
-- 1, 2 e 5. Sem isso, admin/busca travavam em catálogo de 5–50 mil
-- no PGlite (plano genérico reexecutando a view por linha).
--
-- Regra central da disponibilidade: o que a vitrine pode vender é
-- físico − reservado − bloqueado − lote vencido ainda não bloqueado
-- (stock_available_qty da 0011), NUNCA products.stock (cache do
-- físico). Estoque desconhecido (físico NULL / tracking 'unknown')
-- continua desconhecido: estado 'unknown', available_qty NULL e
-- requires_confirmation=true — não vira zero nem infinito. A
-- validação final da compra continua no banco (place_order/0011).

-- ---------------------------------------------------------------------------
-- 0) Autorização compartilhada das RPCs administrativas desta fase.
--    service_role (servidor/cron) passa; usuário precisa de admin
--    legado OU da permissão RBAC indicada. Anon nunca passa: sem
--    auth.uid() e sem service_role é forbidden (auth.uid() nulo NÃO
--    é tratado como servidor).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.assert_fase24_permission(_permission text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF coalesce(auth.role(), 'anon') = 'service_role' THEN RETURN; END IF;
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'forbidden'; END IF;
  IF public.has_role(auth.uid(), 'admin')
     OR public.has_permission(auth.uid(), _permission) THEN
    RETURN;
  END IF;
  RAISE EXCEPTION 'forbidden';
END $$;
REVOKE ALL ON FUNCTION public.assert_fase24_permission(text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assert_fase24_permission(text) TO service_role;

-- ---------------------------------------------------------------------------
-- 1) Disponibilidade comercial por variação e por produto.
--    Views internas (sem grant direto): só as RPCs SECURITY DEFINER
--    abaixo leem. Produto com variações ativas agrega as variações
--    (é nelas que o saldo vive); sem variações usa o saldo próprio.
--    Sem linha de saldo (legado pré-backfill) deriva do cache, como
--    stock_available() da 0011 — sem inventar saldo.
--
--    ESCALA (Fase 30): as views são SET-BASED de propósito — nenhuma
--    função por linha. A versão anterior chamava
--    stock_expired_lot_pending_qty/stock_is_unknown/stock_available_qty
--    por linha (a última chama a primeira de novo) e, sob plano
--    genérico das RPCs paginadas, o join com a view podia reexecutar
--    a view inteira por produto: admin_products_page com 5 mil
--    produtos não concluiu em >8 min no PGlite. Aqui a regra da 0011
--    é inline e idêntica, calculada uma vez por linha numa única
--    passagem com joins por índice/hash:
--      desconhecido  = físico NULL ou (produto simples e
--                      stock_tracking='unknown')  [stock_is_unknown]
--      disponível    = desconhecido ? NULL
--                      : greatest(físico − reservado − bloqueado
--                                 − lote vencido não bloqueado, 0)
--                                                   [stock_available_qty]
--      lote vencido  = sum(qty − blocked_qty) dos lotes
--                      active/expired com expires_on < current_date,
--                      agregado UMA vez por produto+variação
--                                   [stock_expired_lot_pending_qty]
--    As funções da 0011 continuam existindo e mandando na escrita/
--    compra (place_order etc.); só a leitura em massa não as chama.
-- ---------------------------------------------------------------------------
-- Lotes vencidos pendentes: o índice cobre o agregado abaixo e a
-- função da 0011 (produto+variação, só lotes que podem vencer).
CREATE INDEX IF NOT EXISTS stock_lots_expired_pending_idx
  ON public.stock_lots (product_id, (coalesce(variant_id, '')), expires_on)
  INCLUDE (qty, blocked_qty)
  WHERE status IN ('active', 'expired') AND expires_on IS NOT NULL;

CREATE OR REPLACE VIEW public.variant_commercial_availability AS
SELECT
  base.product_id,
  base.variant_id,
  base.physical_qty,
  base.reserved_qty,
  base.blocked_qty,
  base.expired_pending_qty,
  CASE WHEN base.physical_qty IS NULL THEN NULL
       ELSE greatest(base.physical_qty - base.reserved_qty
                     - base.blocked_qty - base.expired_pending_qty,
                     0)::numeric(14,3)
  END AS available_qty,
  CASE WHEN base.physical_qty IS NULL THEN 'unknown'
       WHEN greatest(base.physical_qty - base.reserved_qty
                     - base.blocked_qty - base.expired_pending_qty, 0) > 0
       THEN 'available'
       ELSE 'out_of_stock' END AS stock_state,
  base.min_qty,
  base.availability_updated_at
FROM (
  SELECT
    v.product_id,
    v.id AS variant_id,
    CASE WHEN b.id IS NOT NULL THEN b.physical_qty
         ELSE v.stock::numeric(14,3) END AS physical_qty,
    coalesce(b.reserved_qty, 0)::numeric(14,3) AS reserved_qty,
    coalesce(b.blocked_qty, 0)::numeric(14,3) AS blocked_qty,
    coalesce(e.expired_pending_qty, 0)::numeric(14,3)
      AS expired_pending_qty,
    coalesce(b.min_qty, v.min_stock, 0)::numeric(14,3) AS min_qty,
    greatest(v.updated_at, b.updated_at) AS availability_updated_at
  FROM public.product_variants v
  LEFT JOIN public.inventory_balances b
    ON b.product_id = v.product_id AND b.variant_id = v.id
  LEFT JOIN (
    SELECT product_id, variant_id,
           sum(qty - blocked_qty)::numeric(14,3) AS expired_pending_qty
    FROM public.stock_lots
    WHERE variant_id IS NOT NULL
      AND status IN ('active', 'expired')
      AND expires_on IS NOT NULL AND expires_on < current_date
    GROUP BY product_id, variant_id
  ) e ON e.product_id = v.product_id AND e.variant_id = v.id
) base;

CREATE OR REPLACE VIEW public.product_commercial_availability AS
WITH variant_agg AS (
  SELECT
    va.product_id,
    count(*) AS variant_count,
    sum(va.available_qty) AS available_sum,
    bool_or(va.stock_state = 'unknown') AS any_unknown,
    bool_or(va.available_qty > 0) AS any_available,
    CASE WHEN bool_or(va.physical_qty IS NULL) THEN NULL
         ELSE sum(va.physical_qty) END AS physical_sum,
    sum(va.reserved_qty) AS reserved_sum,
    sum(va.blocked_qty) AS blocked_sum,
    sum(va.expired_pending_qty) AS expired_sum,
    sum(va.min_qty) AS min_sum,
    max(va.availability_updated_at) AS updated_max
  FROM public.variant_commercial_availability va
  JOIN public.product_variants v ON v.id = va.variant_id
  WHERE v.status = 'active'
  GROUP BY va.product_id
),
own AS (
  SELECT
    p.id AS product_id,
    CASE WHEN b.id IS NOT NULL THEN b.physical_qty
         ELSE p.stock::numeric(14,3) END AS physical_qty,
    coalesce(b.reserved_qty, 0)::numeric(14,3) AS reserved_qty,
    coalesce(b.blocked_qty, 0)::numeric(14,3) AS blocked_qty,
    coalesce(e.expired_pending_qty, 0)::numeric(14,3)
      AS expired_pending_qty,
    (CASE WHEN b.id IS NOT NULL THEN b.physical_qty
          ELSE p.stock::numeric(14,3) END IS NULL
     OR p.stock_tracking = 'unknown') AS is_unknown,
    coalesce(b.min_qty, p.min_stock, 0)::numeric(14,3) AS min_qty,
    greatest(p.updated_at, b.updated_at) AS availability_updated_at,
    p.updated_at AS product_updated_at
  FROM public.products p
  LEFT JOIN public.inventory_balances b
    ON b.product_id = p.id AND b.variant_id IS NULL
  LEFT JOIN (
    SELECT product_id,
           sum(qty - blocked_qty)::numeric(14,3) AS expired_pending_qty
    FROM public.stock_lots
    WHERE variant_id IS NULL
      AND status IN ('active', 'expired')
      AND expires_on IS NOT NULL AND expires_on < current_date
    GROUP BY product_id
  ) e ON e.product_id = p.id
)
SELECT
  o.product_id,
  NULL::text AS variant_id,
  CASE WHEN va.product_id IS NOT NULL THEN va.physical_sum
       ELSE o.physical_qty END AS physical_qty,
  CASE WHEN va.product_id IS NOT NULL THEN va.reserved_sum
       ELSE o.reserved_qty END AS reserved_qty,
  CASE WHEN va.product_id IS NOT NULL THEN va.blocked_sum
       ELSE o.blocked_qty END AS blocked_qty,
  CASE WHEN va.product_id IS NOT NULL THEN va.expired_sum
       ELSE o.expired_pending_qty END AS expired_pending_qty,
  CASE
    WHEN va.product_id IS NOT NULL THEN
      CASE WHEN va.any_available THEN va.available_sum
           WHEN va.any_unknown THEN NULL
           ELSE 0::numeric(14,3) END
    WHEN o.is_unknown THEN NULL
    ELSE greatest(o.physical_qty - o.reserved_qty - o.blocked_qty
                  - o.expired_pending_qty, 0)::numeric(14,3)
  END AS available_qty,
  CASE
    WHEN va.product_id IS NOT NULL THEN
      CASE WHEN va.any_available THEN 'available'
           WHEN va.any_unknown THEN 'unknown'
           ELSE 'out_of_stock' END
    WHEN o.is_unknown THEN 'unknown'
    WHEN greatest(o.physical_qty - o.reserved_qty - o.blocked_qty
                  - o.expired_pending_qty, 0) > 0 THEN 'available'
    ELSE 'out_of_stock'
  END AS stock_state,
  CASE WHEN va.product_id IS NOT NULL THEN va.min_sum
       ELSE o.min_qty END AS min_qty,
  (va.product_id IS NOT NULL) AS has_variants,
  greatest(o.availability_updated_at, va.updated_max)
    AS availability_updated_at
FROM own o
LEFT JOIN variant_agg va ON va.product_id = o.product_id;

REVOKE ALL ON public.variant_commercial_availability
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.product_commercial_availability
  FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.variant_commercial_availability TO service_role;
GRANT SELECT ON public.product_commercial_availability TO service_role;

-- Vitrine pública: só disponível comercial + estado (sem expor
-- físico/reservado/bloqueado ao anon). Produto + variações ativas.
CREATE OR REPLACE FUNCTION public.catalog_availability(_product_ids text[])
RETURNS TABLE (
  product_id text, variant_id text, available_qty numeric,
  stock_state text, is_available boolean, requires_confirmation boolean,
  availability_updated_at timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
SET plan_cache_mode = 'force_custom_plan' AS $$
  SELECT a.product_id, a.variant_id, a.available_qty, a.stock_state,
         a.stock_state <> 'out_of_stock',
         a.stock_state = 'unknown',
         a.availability_updated_at
  FROM public.product_commercial_availability a
  JOIN public.products p ON p.id = a.product_id
  WHERE p.active AND p.status = 'active'
    AND a.product_id = ANY ((_product_ids)[1:5000])
  UNION ALL
  SELECT a.product_id, a.variant_id, a.available_qty, a.stock_state,
         a.stock_state <> 'out_of_stock',
         a.stock_state = 'unknown',
         a.availability_updated_at
  FROM public.variant_commercial_availability a
  JOIN public.products p ON p.id = a.product_id
  JOIN public.product_variants v ON v.id = a.variant_id
  WHERE p.active AND p.status = 'active' AND v.status = 'active'
    AND a.product_id = ANY ((_product_ids)[1:5000])
$$;
REVOKE ALL ON FUNCTION public.catalog_availability(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.catalog_availability(text[])
  TO anon, authenticated, service_role;

-- Painel: quebra completa físico/reservado/bloqueado/disponível.
CREATE OR REPLACE FUNCTION public.admin_availability(_product_ids text[])
RETURNS TABLE (
  product_id text, variant_id text, physical_qty numeric,
  reserved_qty numeric, blocked_qty numeric, expired_pending_qty numeric,
  available_qty numeric, stock_state text, is_available boolean,
  requires_confirmation boolean, min_qty numeric,
  availability_updated_at timestamptz
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
SET plan_cache_mode = 'force_custom_plan' AS $$
BEGIN
  PERFORM public.assert_fase24_permission('products.view');
  RETURN QUERY
  SELECT a.product_id, a.variant_id, a.physical_qty, a.reserved_qty,
         a.blocked_qty, a.expired_pending_qty, a.available_qty,
         a.stock_state, a.stock_state <> 'out_of_stock',
         a.stock_state = 'unknown', a.min_qty, a.availability_updated_at
  FROM public.product_commercial_availability a
  WHERE a.product_id = ANY ((_product_ids)[1:5000])
  UNION ALL
  SELECT a.product_id, a.variant_id, a.physical_qty, a.reserved_qty,
         a.blocked_qty, a.expired_pending_qty, a.available_qty,
         a.stock_state, a.stock_state <> 'out_of_stock',
         a.stock_state = 'unknown', a.min_qty, a.availability_updated_at
  FROM public.variant_commercial_availability a
  WHERE a.product_id = ANY ((_product_ids)[1:5000]);
END $$;
REVOKE ALL ON FUNCTION public.admin_availability(text[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_availability(text[])
  TO authenticated, service_role;

-- Invalidação de cache: mudança de saldo/lote toca products.updated_at,
-- que é o carimbo que o cache do catálogo compara (catalog-cache.ts).
-- Sem isto, reserva/bloqueio não mudava updated_at e uma resposta
-- antiga podia vencer a nova no cliente.
CREATE OR REPLACE FUNCTION public.touch_product_availability()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_product_id text := coalesce(NEW.product_id, OLD.product_id);
BEGIN
  UPDATE public.products SET updated_at = now() WHERE id = v_product_id;
  RETURN coalesce(NEW, OLD);
END $$;
REVOKE EXECUTE ON FUNCTION public.touch_product_availability()
  FROM public, anon, authenticated;
DROP TRIGGER IF EXISTS inventory_balances_touch_product
  ON public.inventory_balances;
CREATE TRIGGER inventory_balances_touch_product
  AFTER INSERT OR UPDATE OR DELETE ON public.inventory_balances
  FOR EACH ROW EXECUTE FUNCTION public.touch_product_availability();
DROP TRIGGER IF EXISTS stock_lots_touch_product ON public.stock_lots;
CREATE TRIGGER stock_lots_touch_product
  AFTER INSERT OR UPDATE OR DELETE ON public.stock_lots
  FOR EACH ROW EXECUTE FUNCTION public.touch_product_availability();

-- ---------------------------------------------------------------------------
-- 2) Busca paginada com disponibilidade comercial (substitui a 0010:
--    mesmo ranking/filtros; muda o filtro "disponíveis", o campo
--    stock devolvido e ganha available_qty/stock_state/updated_at).
--    DROP antes porque o tipo de retorno muda.
--
--    ESCALA (Fase 30): normalização/tsvector MATERIALIZADOS em
--    product_search_index (trigger + backfill abaixo), nunca
--    search_normalize()/to_tsvector() por linha na consulta — a
--    versão anterior normalizava nome/marca/sku/ean/categoria/
--    subcategoria ~15× por produto (filtro por token com subquery
--    bool_and por linha + score + FTS) e calculava
--    similarity/word_similarity/ts_rank sobre texto recém-
--    normalizado: busca ampla em 50 mil levou ~17 s na página 1 e
--    a página 2 não concluiu em >7 min no PGlite (plano genérico
--    reexecutando a view de disponibilidade por linha). Agora:
--      * token casa no haystack_norm materializado (equivalente
--        exato a "token em algum campo": token é [a-z0-9]+ e os
--        campos são unidos por espaço, logo nenhum token cruza a
--        fronteira entre campos) via LIKE ALL, sem subquery/linha;
--      * score usa as colunas materializadas (similaridade e
--        ts_rank continuam por linha CASADA — é o ranking exato da
--        0010 — mas sobre texto pronto, sem regexp);
--      * disponibilidade só é calculada para o conjunto casado
--        quando o filtro "disponíveis" está ligado; sem ele, só
--        para a página devolvida (CTEs MATERIALIZED: uma passagem,
--        nunca reexecução por linha);
--      * colunas largas do produto só são buscadas para a página;
--      * plan_cache_mode=force_custom_plan: a seletividade depende
--        dos parâmetros (termo/filtros/offset); plano genérico foi
--        a causa do travamento da página 2 em escala;
--      * enable_nestloop=off: consulta de conjunto — nested loop
--        com estimativa errada reexecuta view/CTE por linha e vira
--        quadrático; hash/merge sobre materializados é o plano.
--    Ordenação determinística preservada: mesmos critérios da 0010
--    com desempate final por popularidade e id.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.product_search_index (
  product_id text PRIMARY KEY
    REFERENCES public.products(id) ON DELETE CASCADE,
  name_norm text NOT NULL DEFAULT '',
  brand_norm text NOT NULL DEFAULT '',
  sku_norm text NOT NULL DEFAULT '',
  ean_norm text NOT NULL DEFAULT '',
  category_norm text NOT NULL DEFAULT '',
  subcategory_norm text NOT NULL DEFAULT '',
  haystack_norm text NOT NULL DEFAULT '',
  search_tsv tsvector NOT NULL DEFAULT ''::tsvector,
  updated_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON public.product_search_index FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.product_search_index TO service_role;
ALTER TABLE public.product_search_index ENABLE ROW LEVEL SECURITY;
-- Sem policy: índice interno, leitura só pelas RPCs SECURITY DEFINER.

CREATE OR REPLACE FUNCTION public.sync_product_search_index()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  INSERT INTO public.product_search_index (
    product_id, name_norm, brand_norm, sku_norm, ean_norm,
    category_norm, subcategory_norm, haystack_norm, search_tsv, updated_at)
  VALUES (
    NEW.id,
    public.search_normalize(NEW.name),
    public.search_normalize(NEW.brand),
    public.search_normalize(coalesce(NEW.sku, '')),
    public.search_normalize(coalesce(NEW.ean, '')),
    public.search_normalize(NEW.category_slug),
    public.search_normalize(coalesce(NEW.subcategory, '')),
    public.search_normalize(NEW.name) || ' '
      || public.search_normalize(NEW.brand) || ' '
      || public.search_normalize(coalesce(NEW.sku, '')) || ' '
      || public.search_normalize(coalesce(NEW.ean, '')) || ' '
      || public.search_normalize(NEW.category_slug) || ' '
      || public.search_normalize(coalesce(NEW.subcategory, '')),
    to_tsvector('portuguese',
      public.search_normalize(
        NEW.name || ' ' || NEW.brand || ' '
        || coalesce(NEW.subcategory, ''))),
    now())
  ON CONFLICT (product_id) DO UPDATE SET
    name_norm = EXCLUDED.name_norm,
    brand_norm = EXCLUDED.brand_norm,
    sku_norm = EXCLUDED.sku_norm,
    ean_norm = EXCLUDED.ean_norm,
    category_norm = EXCLUDED.category_norm,
    subcategory_norm = EXCLUDED.subcategory_norm,
    haystack_norm = EXCLUDED.haystack_norm,
    search_tsv = EXCLUDED.search_tsv,
    updated_at = EXCLUDED.updated_at;
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION public.sync_product_search_index()
  FROM public, anon, authenticated;
DROP TRIGGER IF EXISTS products_search_index_sync ON public.products;
CREATE TRIGGER products_search_index_sync
  AFTER INSERT OR UPDATE OF
    name, brand, sku, ean, category_slug, subcategory
  ON public.products
  FOR EACH ROW EXECUTE FUNCTION public.sync_product_search_index();

-- Backfill (e refresh idempotente ao reaplicar a migration).
INSERT INTO public.product_search_index (
  product_id, name_norm, brand_norm, sku_norm, ean_norm,
  category_norm, subcategory_norm, haystack_norm, search_tsv, updated_at)
SELECT
  p.id,
  public.search_normalize(p.name),
  public.search_normalize(p.brand),
  public.search_normalize(coalesce(p.sku, '')),
  public.search_normalize(coalesce(p.ean, '')),
  public.search_normalize(p.category_slug),
  public.search_normalize(coalesce(p.subcategory, '')),
  public.search_normalize(p.name) || ' '
    || public.search_normalize(p.brand) || ' '
    || public.search_normalize(coalesce(p.sku, '')) || ' '
    || public.search_normalize(coalesce(p.ean, '')) || ' '
    || public.search_normalize(p.category_slug) || ' '
    || public.search_normalize(coalesce(p.subcategory, '')),
  to_tsvector('portuguese',
    public.search_normalize(
      p.name || ' ' || p.brand || ' ' || coalesce(p.subcategory, ''))),
  now()
FROM public.products p
ON CONFLICT (product_id) DO UPDATE SET
  name_norm = EXCLUDED.name_norm,
  brand_norm = EXCLUDED.brand_norm,
  sku_norm = EXCLUDED.sku_norm,
  ean_norm = EXCLUDED.ean_norm,
  category_norm = EXCLUDED.category_norm,
  subcategory_norm = EXCLUDED.subcategory_norm,
  haystack_norm = EXCLUDED.haystack_norm,
  search_tsv = EXCLUDED.search_tsv,
  updated_at = EXCLUDED.updated_at;

-- Índices sobre o materializado (mesmo padrão DO/search_path da 0010
-- para o opclass resolver com pg_trgm em public ou extensions).
DO $$
BEGIN
  PERFORM set_config('search_path', 'public, extensions', true);
  EXECUTE 'CREATE INDEX IF NOT EXISTS product_search_index_name_trgm_idx
    ON public.product_search_index USING gin (name_norm gin_trgm_ops)';
  EXECUTE 'CREATE INDEX IF NOT EXISTS product_search_index_brand_trgm_idx
    ON public.product_search_index USING gin (brand_norm gin_trgm_ops)';
  EXECUTE 'CREATE INDEX IF NOT EXISTS product_search_index_tsv_idx
    ON public.product_search_index USING gin (search_tsv)';
END $$;
CREATE INDEX IF NOT EXISTS product_search_index_name_idx
  ON public.product_search_index (name_norm, product_id);

DROP FUNCTION IF EXISTS public.search_products(
  text, text[], text[], text[], text[], numeric, numeric, boolean, boolean,
  text[], text, integer, integer);
CREATE OR REPLACE FUNCTION public.search_products(
  _q text DEFAULT '',
  _cats text[] DEFAULT '{}',
  _brands text[] DEFAULT '{}',
  _subcats text[] DEFAULT '{}',
  _units text[] DEFAULT '{}',
  _min numeric DEFAULT NULL,
  _max numeric DEFAULT NULL,
  _offers boolean DEFAULT false,
  _available boolean DEFAULT false,
  _diets text[] DEFAULT '{}',
  _sort text DEFAULT 'relevance',
  _limit integer DEFAULT 24,
  _offset integer DEFAULT 0
)
RETURNS TABLE (
  id text, name text, brand text, category_slug text, price numeric,
  old_price numeric, unit text, emoji text, image_url text,
  gluten_free boolean, lactose_free boolean, vegan boolean, organic boolean,
  high_protein boolean, stock integer, slug text, images text[],
  manufacturer text, subcategory text, short_description text,
  description text, net_content text, pack_qty integer, ingredients text,
  nutrition text, allergens text, origin text, storage_info text, notes text,
  related_ids text[], store_id uuid, category_name text, sku text, ean text,
  sale_mode text, price_per_kg numeric, min_increment_grams integer,
  default_grams integer, weight_tolerance_percent numeric,
  weight_value numeric, weight_unit text, volume_value numeric,
  volume_unit text, external_id text, popularity bigint, total_count bigint,
  available_qty numeric, stock_state text, updated_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, extensions
SET plan_cache_mode = 'force_custom_plan'
SET enable_nestloop = 'off'
AS $$
  WITH params AS (
    SELECT
      public.search_normalize(coalesce(_q, '')) AS q,
      least(greatest(coalesce(_limit, 24), 1), 60) AS page_limit,
      greatest(coalesce(_offset, 0), 0) AS page_offset,
      coalesce(nullif(_sort, ''), 'relevance') AS sort_key,
      coalesce(_available, false) AS only_available
  ),
  tokens AS (
    SELECT coalesce(array_agg(t), '{}'::text[]) AS token_list,
           coalesce(array_agg('%' || t || '%'), '{}'::text[])
             AS token_patterns
    FROM (
      SELECT unnest(string_to_array((SELECT q FROM params), ' ')) AS t
    ) s
    WHERE t <> ''
  ),
  expansions AS (
    SELECT coalesce(array_agg(DISTINCT e), '{}'::text[]) AS expansion_list
    FROM (
      SELECT public.search_normalize(s.expansion) AS e
      FROM public.search_synonyms s, params par, tokens tk
      WHERE s.active AND (s.term = par.q OR s.term = ANY (tk.token_list))
    ) x
    WHERE e <> ''
  ),
  expanded_tokens AS (
    SELECT coalesce(array_agg(DISTINCT t), '{}'::text[]) AS token_list,
           coalesce(array_agg(DISTINCT '%' || t || '%'), '{}'::text[])
             AS token_patterns
    FROM (
      SELECT unnest(string_to_array(e, ' ')) AS t
      FROM expansions ex, unnest(ex.expansion_list) AS e
    ) s
    WHERE t <> ''
  ),
  tsq AS (
    -- Tokens já normalizados ([a-z0-9]), seguros para montar o tsquery com OR.
    SELECT CASE
             WHEN cardinality(all_tokens) = 0 THEN NULL
             ELSE to_tsquery('portuguese', array_to_string(all_tokens, ' | '))
           END AS query
    FROM (
      SELECT tk.token_list || et.token_list AS all_tokens
      FROM tokens tk, expanded_tokens et
    ) s
  ),
  popularity AS (
    SELECT oi.product_id, sum(oi.quantity)::bigint AS qty
    FROM public.order_items oi
    JOIN public.orders o ON o.id = oi.order_id
    WHERE o.status <> 'cancelled'
      AND o.created_at >= now() - interval '30 days'
    GROUP BY oi.product_id
  ),
  matched AS MATERIALIZED (
    SELECT
      p.id,
      p.price,
      p.old_price,
      s.name_norm,
      coalesce(pop.qty, 0) AS popularity_value,
      CASE WHEN par.q = '' THEN 0 ELSE
          (CASE WHEN upper(coalesce(p.sku, '')) = upper(par.q)
                  OR coalesce(p.ean, '') = par.q THEN 100 ELSE 0 END)
        + (CASE WHEN s.name_norm = par.q THEN 50
                WHEN s.name_norm LIKE par.q || '%' THEN 20
                WHEN s.name_norm LIKE '%' || par.q || '%' THEN 10
                ELSE 0 END)
        + (CASE WHEN s.brand_norm LIKE '%' || par.q || '%'
                THEN 5 ELSE 0 END)
        + (CASE WHEN s.subcategory_norm LIKE '%' || par.q || '%'
                  OR s.category_norm LIKE '%' || par.q || '%'
                THEN 3 ELSE 0 END)
        + greatest(similarity(s.name_norm, par.q),
                   word_similarity(par.q, s.name_norm)) * 10
        + CASE WHEN tsq.query IS NULL THEN 0
               ELSE ts_rank(s.search_tsv, tsq.query) * 5
          END
      END
      -- Desempate suave por vendas reais (nunca passa um acerto de texto).
      + least(coalesce(pop.qty, 0), 100)::numeric / 100 AS score
    FROM public.products p
    JOIN public.product_search_index s ON s.product_id = p.id
    CROSS JOIN params par
    CROSS JOIN tokens tk
    CROSS JOIN expanded_tokens et
    CROSS JOIN tsq
    LEFT JOIN popularity pop ON pop.product_id = p.id
    WHERE p.active AND p.status = 'active'
      AND (cardinality(coalesce(_cats, '{}')) = 0 OR p.category_slug = ANY (_cats))
      AND (cardinality(coalesce(_brands, '{}')) = 0 OR p.brand = ANY (_brands))
      AND (cardinality(coalesce(_subcats, '{}')) = 0 OR p.subcategory = ANY (_subcats))
      AND (cardinality(coalesce(_units, '{}')) = 0 OR p.unit = ANY (_units))
      AND (_min IS NULL OR p.price >= _min)
      AND (_max IS NULL OR p.price <= _max)
      AND (NOT coalesce(_offers, false)
           OR (p.old_price IS NOT NULL AND p.old_price > p.price))
      -- Dietas aceitam o nome da UI e o da coluna; desconhecidas são ignoradas.
      AND (NOT (coalesce(_diets, '{}') && ARRAY['glutenFree', 'gluten_free'])
           OR p.gluten_free IS TRUE)
      AND (NOT (coalesce(_diets, '{}') && ARRAY['lactoseFree', 'lactose_free'])
           OR p.lactose_free IS TRUE)
      AND (NOT ('vegan' = ANY (coalesce(_diets, '{}'))) OR p.vegan IS TRUE)
      AND (NOT ('organic' = ANY (coalesce(_diets, '{}'))) OR p.organic IS TRUE)
      AND (NOT (coalesce(_diets, '{}') && ARRAY['highProtein', 'high_protein'])
           OR p.high_protein IS TRUE)
      AND (
        par.q = ''
        -- Todas as palavras digitadas aparecem em algum campo buscável
        -- (haystack materializado; ver cabeçalho da seção).
        OR s.haystack_norm LIKE ALL (tk.token_patterns)
        -- Ou todas as palavras da expansão de sinônimo (ex.: coca → refrigerante).
        OR (cardinality(et.token_list) > 0
            AND s.haystack_norm LIKE ALL (et.token_patterns))
        -- Ou FTS português (radical/plural: "refrigerantes" acha "refrigerante").
        OR (tsq.query IS NOT NULL AND s.search_tsv @@ tsq.query)
        -- Ou trigram (erro de digitação); os operadores usam o índice GIN.
        OR s.name_norm % par.q
        OR par.q <% s.name_norm
        OR s.brand_norm % par.q
      )
  ),
  -- Disponibilidade do conjunto casado SÓ com o filtro ligado
  -- (plano customizado: com o filtro desligado o WHERE é falso e a
  -- view não é varrida; a página busca a sua abaixo).
  avail_matched AS MATERIALIZED (
    SELECT a.product_id, a.available_qty, a.stock_state
    FROM public.product_commercial_availability a
    JOIN matched m ON m.id = a.product_id
    WHERE (SELECT only_available FROM params)
  ),
  filtered AS (
    SELECT m.id, m.price, m.old_price, m.name_norm, m.popularity_value,
           m.score, am.available_qty AS matched_available_qty,
           am.stock_state AS matched_stock_state
    FROM matched m
    LEFT JOIN avail_matched am ON am.product_id = m.id
    WHERE NOT (SELECT only_available FROM params)
       OR am.stock_state <> 'out_of_stock'
  ),
  page AS MATERIALIZED (
    SELECT f.*, count(*) OVER () AS total_count
    FROM filtered f
    CROSS JOIN params par
    ORDER BY
      CASE WHEN par.sort_key IN ('price-asc', 'price') THEN f.price END ASC,
      CASE WHEN par.sort_key = 'price-desc' THEN f.price END DESC,
      CASE WHEN par.sort_key = 'name' THEN f.name_norm END ASC,
      CASE WHEN par.sort_key = 'popularity' THEN f.popularity_value END DESC,
      CASE WHEN par.sort_key = 'discount'
           THEN (CASE WHEN f.old_price > f.price
                      THEN 1 - f.price / f.old_price ELSE 0 END)
      END DESC,
      CASE WHEN par.sort_key NOT IN
                ('price-asc', 'price', 'price-desc', 'name', 'popularity', 'discount')
           THEN f.score END DESC,
      f.popularity_value DESC,
      f.id ASC
    LIMIT (SELECT page_limit FROM params)
    OFFSET (SELECT page_offset FROM params)
  ),
  avail_page AS MATERIALIZED (
    SELECT a.product_id, a.available_qty, a.stock_state
    FROM public.product_commercial_availability a
    JOIN page pg ON pg.id = a.product_id
    WHERE NOT (SELECT only_available FROM params)
  )
  SELECT
    p.id, p.name, p.brand, p.category_slug, p.price, p.old_price, p.unit,
    p.emoji, p.image_url, p.gluten_free, p.lactose_free, p.vegan, p.organic,
    p.high_protein,
    CASE WHEN coalesce(pg.matched_stock_state, ap.stock_state) = 'unknown'
         THEN NULL
         ELSE floor(coalesce(pg.matched_available_qty,
                             ap.available_qty))::integer END AS stock,
    p.slug, p.images, p.manufacturer, p.subcategory,
    p.short_description, p.description, p.net_content, p.pack_qty,
    p.ingredients, p.nutrition, p.allergens, p.origin, p.storage_info,
    p.notes, p.related_ids, p.store_id, p.category_name, p.sku, p.ean,
    p.sale_mode, p.price_per_kg, p.min_increment_grams, p.default_grams,
    p.weight_tolerance_percent, p.weight_value, p.weight_unit, p.volume_value,
    p.volume_unit, p.external_id, pg.popularity_value AS popularity,
    pg.total_count,
    coalesce(pg.matched_available_qty, ap.available_qty) AS available_qty,
    coalesce(pg.matched_stock_state, ap.stock_state) AS stock_state,
    p.updated_at
  FROM page pg
  JOIN public.products p ON p.id = pg.id
  LEFT JOIN avail_page ap ON ap.product_id = pg.id
  CROSS JOIN params par
  ORDER BY
    CASE WHEN par.sort_key IN ('price-asc', 'price') THEN pg.price END ASC,
    CASE WHEN par.sort_key = 'price-desc' THEN pg.price END DESC,
    CASE WHEN par.sort_key = 'name' THEN pg.name_norm END ASC,
    CASE WHEN par.sort_key = 'popularity' THEN pg.popularity_value END DESC,
    CASE WHEN par.sort_key = 'discount'
         THEN (CASE WHEN pg.old_price > pg.price
                    THEN 1 - pg.price / pg.old_price ELSE 0 END)
    END DESC,
    CASE WHEN par.sort_key NOT IN
              ('price-asc', 'price', 'price-desc', 'name', 'popularity', 'discount')
         THEN pg.score END DESC,
    pg.popularity_value DESC,
    pg.id ASC
$$;

REVOKE ALL ON FUNCTION public.search_products(
  text, text[], text[], text[], text[], numeric, numeric, boolean, boolean,
  text[], text, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.search_products(
  text, text[], text[], text[], text[], numeric, numeric, boolean, boolean,
  text[], text, integer, integer) TO anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 3) Importação CSV transacional (modo integral) + histórico.
--    Um lote = uma chamada = uma transação: valida TODAS as linhas
--    antes de escrever; qualquer erro de validação ou de escrita
--    reverte o lote inteiro (subtransação) e só o registro do lote
--    falho permanece no histórico. Nada de insert+upsert separados.
--    Estoque de produto existente nunca é gravado (saldo único):
--    é descartado com aviso. Colunas ignoradas e avisos da prévia
--    do app são persistidos no lote.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.product_import_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid REFERENCES public.stores(id) ON DELETE SET NULL,
  actor_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  mode text NOT NULL DEFAULT 'integral' CHECK (mode IN ('integral')),
  status text NOT NULL CHECK (status IN ('completed', 'failed')),
  total_rows integer NOT NULL DEFAULT 0 CHECK (total_rows >= 0),
  created_count integer NOT NULL DEFAULT 0 CHECK (created_count >= 0),
  updated_count integer NOT NULL DEFAULT 0 CHECK (updated_count >= 0),
  ignored_columns text[] NOT NULL DEFAULT '{}',
  warnings jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(warnings) = 'array'),
  errors jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(errors) = 'array'),
  file_name text CHECK (file_name IS NULL OR char_length(file_name) <= 200),
  checksum text CHECK (checksum IS NULL OR char_length(checksum) <= 128),
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE INDEX IF NOT EXISTS product_import_batches_created_idx
  ON public.product_import_batches (created_at DESC);
REVOKE ALL ON public.product_import_batches FROM PUBLIC, anon;
GRANT SELECT ON public.product_import_batches TO authenticated;
GRANT ALL ON public.product_import_batches TO service_role;
ALTER TABLE public.product_import_batches ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Importações: quem vê produtos lê histórico"
  ON public.product_import_batches;
CREATE POLICY "Importações: quem vê produtos lê histórico"
  ON public.product_import_batches FOR SELECT TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin'))
         OR (select public.has_permission((select auth.uid()), 'products.view')));

CREATE OR REPLACE FUNCTION public.import_products_csv(
  _rows jsonb,
  _ignored_columns text[] DEFAULT '{}',
  _warnings jsonb DEFAULT '[]'::jsonb,
  _file_name text DEFAULT NULL,
  _checksum text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_batch_id uuid := gen_random_uuid();
  v_errors text[] := '{}';
  v_warnings text[] := '{}';
  v_created integer := 0;
  v_updated integer := 0;
  v_total integer := 0;
  v_store_id uuid;
  r jsonb;
  i integer;
  v_id text;
  v_existing public.products;
  v_price numeric;
  v_old_price numeric;
BEGIN
  PERFORM public.assert_fase24_permission('products.edit');
  IF _rows IS NULL OR jsonb_typeof(_rows) <> 'array' THEN
    RAISE EXCEPTION 'csv_import_invalid: linhas ausentes';
  END IF;
  v_total := jsonb_array_length(_rows);
  IF v_total < 1 OR v_total > 500 THEN
    RAISE EXCEPTION 'csv_import_invalid: importe de 1 a 500 produtos por arquivo';
  END IF;
  IF _warnings IS NOT NULL AND jsonb_typeof(_warnings) = 'array' THEN
    SELECT coalesce(array_agg(x), '{}') INTO v_warnings
    FROM jsonb_array_elements_text(_warnings) AS x;
  END IF;
  IF coalesce(array_length(_ignored_columns, 1), 0) > 0 THEN
    v_warnings := v_warnings || ('Colunas ignoradas na importação: '
      || array_to_string(_ignored_columns, ', ') || '.');
  END IF;

  BEGIN
    -- Validação total ANTES de qualquer escrita.
    FOR i IN 0 .. v_total - 1 LOOP
      r := _rows -> i;
      v_id := nullif(btrim(coalesce(r ->> 'id', '')), '');
      IF jsonb_typeof(r) <> 'object' OR v_id IS NULL
         OR v_id !~ '^[A-Za-z0-9_-]{1,80}$' THEN
        v_errors := v_errors || format('Linha %s: código (id) inválido.', i + 2);
        CONTINUE;
      END IF;
      IF (SELECT count(*) FROM jsonb_array_elements(_rows) e
          WHERE e ->> 'id' = v_id) > 1 THEN
        v_errors := v_errors || format('Linha %s: produto duplicado no arquivo (%s).', i + 2, v_id);
      END IF;
      IF nullif(btrim(coalesce(r ->> 'sku', '')), '') IS NOT NULL AND
         (SELECT count(*) FROM jsonb_array_elements(_rows) e
          WHERE nullif(btrim(coalesce(e ->> 'sku', '')), '') = btrim(r ->> 'sku')) > 1 THEN
        v_errors := v_errors || format('Linha %s: SKU duplicado no arquivo.', i + 2);
      END IF;
      IF char_length(btrim(coalesce(r ->> 'name', ''))) NOT BETWEEN 2 AND 160 THEN
        v_errors := v_errors || format('Linha %s: nome inválido.', i + 2);
      END IF;
      IF char_length(btrim(coalesce(r ->> 'brand', ''))) NOT BETWEEN 1 AND 80 THEN
        v_errors := v_errors || format('Linha %s: marca inválida.', i + 2);
      END IF;
      IF NOT EXISTS (SELECT 1 FROM public.categories c
                     WHERE c.slug = r ->> 'category_slug') THEN
        v_errors := v_errors || format('Linha %s: departamento inexistente (%s).',
                                       i + 2, coalesce(r ->> 'category_slug', ''));
      END IF;
      BEGIN
        v_price := (r ->> 'price')::numeric;
        v_old_price := nullif(r ->> 'old_price', '')::numeric;
      EXCEPTION WHEN others THEN
        v_price := NULL; v_old_price := NULL;
        v_errors := v_errors || format('Linha %s: preço inválido.', i + 2);
      END;
      IF v_price IS NOT NULL AND (v_price <= 0 OR v_price > 100000) THEN
        v_errors := v_errors || format('Linha %s: preço deve ser maior que zero.', i + 2);
      END IF;
      IF v_old_price IS NOT NULL AND v_price IS NOT NULL AND v_old_price <= v_price THEN
        v_errors := v_errors || format('Linha %s: preço "de" deve ser maior que o atual.', i + 2);
      END IF;
      IF coalesce(r ->> 'unit', '') NOT IN ('kg', 'un', 'pct') THEN
        v_errors := v_errors || format('Linha %s: unidade deve ser kg, un ou pct.', i + 2);
      END IF;
      IF coalesce(nullif(r ->> 'status', ''), 'inactive')
         NOT IN ('active', 'inactive', 'archived') THEN
        v_errors := v_errors || format('Linha %s: situação inválida.', i + 2);
      END IF;
      IF coalesce(nullif(r ->> 'sale_mode', ''), 'unit') NOT IN ('unit', 'weight') THEN
        v_errors := v_errors || format('Linha %s: modo de venda inválido.', i + 2);
      END IF;
      IF (r ? 'stock') AND nullif(r ->> 'stock', '') IS NOT NULL
         AND ((r ->> 'stock') !~ '^[0-9]+$'
              OR (r ->> 'stock')::bigint > 1000000) THEN
        v_errors := v_errors || format('Linha %s: estoque inicial inválido.', i + 2);
      END IF;
      IF nullif(r ->> 'ean', '') IS NOT NULL
         AND (r ->> 'ean') !~ '^([0-9]{8}|[0-9]{12}|[0-9]{13}|[0-9]{14})$' THEN
        v_errors := v_errors || format('Linha %s: EAN/GTIN inválido.', i + 2);
      END IF;
      IF nullif(r ->> 'slug', '') IS NOT NULL
         AND (r ->> 'slug') !~ '^[a-z0-9-]{1,120}$' THEN
        v_errors := v_errors || format('Linha %s: URL (slug) inválida.', i + 2);
      END IF;
      IF nullif(r ->> 'store_id', '') IS NOT NULL AND (
        (r ->> 'store_id') !~ '^[0-9a-fA-F-]{36}$' OR NOT EXISTS (
          SELECT 1 FROM public.stores s WHERE s.id = (r ->> 'store_id')::uuid)) THEN
        v_errors := v_errors || format('Linha %s: loja inexistente.', i + 2);
      END IF;
      IF char_length(coalesce(r ->> 'emoji', '')) > 16 THEN
        v_errors := v_errors || format('Linha %s: emoji muito longo.', i + 2);
      END IF;
      IF nullif(r ->> 'image_url', '') IS NOT NULL
         AND (r ->> 'image_url') !~ '^https://' THEN
        v_errors := v_errors || format('Linha %s: a imagem precisa ser um link https.', i + 2);
      END IF;
      -- Conflitos de identidade com OUTRO produto já cadastrado.
      IF nullif(btrim(coalesce(r ->> 'sku', '')), '') IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.products p
        WHERE p.sku = btrim(r ->> 'sku') AND p.id <> v_id
          AND coalesce(p.store_id, '00000000-0000-0000-0000-000000000000'::uuid)
            = coalesce(CASE WHEN (r ->> 'store_id') ~ '^[0-9a-fA-F-]{36}$'
                            THEN (r ->> 'store_id')::uuid END,
                       '00000000-0000-0000-0000-000000000000'::uuid)) THEN
        v_errors := v_errors || format('Linha %s: SKU já pertence a outro produto.', i + 2);
      END IF;
      IF nullif(r ->> 'ean', '') IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.products p
        WHERE p.ean = r ->> 'ean' AND p.id <> v_id
          AND coalesce(p.store_id, '00000000-0000-0000-0000-000000000000'::uuid)
            = coalesce(CASE WHEN (r ->> 'store_id') ~ '^[0-9a-fA-F-]{36}$'
                            THEN (r ->> 'store_id')::uuid END,
                       '00000000-0000-0000-0000-000000000000'::uuid)) THEN
        v_errors := v_errors || format('Linha %s: EAN já pertence a outro produto.', i + 2);
      END IF;
      IF nullif(r ->> 'slug', '') IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.products p
        WHERE p.slug = r ->> 'slug' AND p.id <> v_id) THEN
        v_errors := v_errors || format('Linha %s: URL (slug) já pertence a outro produto.', i + 2);
      END IF;
    END LOOP;
    IF array_length(v_errors, 1) > 0 THEN
      RAISE EXCEPTION 'csv_import_invalid: %', array_to_string(v_errors, ' ');
    END IF;

    SELECT nullif(r2 ->> 'store_id', '')::uuid INTO v_store_id
    FROM jsonb_array_elements(_rows) r2
    WHERE nullif(r2 ->> 'store_id', '') IS NOT NULL
    LIMIT 1;

    -- Escrita do lote inteiro (mesma subtransação da validação).
    FOR i IN 0 .. v_total - 1 LOOP
      r := _rows -> i;
      v_id := btrim(r ->> 'id');
      SELECT * INTO v_existing FROM public.products WHERE id = v_id;
      IF NOT FOUND THEN
        INSERT INTO public.products (
          id, name, brand, category_slug, category_name, price, old_price,
          unit, emoji, image_url, stock, active, featured, status, slug,
          sku, ean, manufacturer, subcategory, short_description,
          description, net_content, pack_qty, min_stock, ingredients,
          nutrition, allergens, origin, storage_info, notes, store_id,
          sale_mode, price_per_kg, min_increment_grams, default_grams,
          weight_tolerance_percent, weight_value, weight_unit,
          volume_value, volume_unit, external_id, external_source)
        VALUES (
          v_id, btrim(r ->> 'name'), btrim(r ->> 'brand'),
          r ->> 'category_slug', nullif(r ->> 'category_name', ''),
          (r ->> 'price')::numeric, nullif(r ->> 'old_price', '')::numeric,
          r ->> 'unit', coalesce(r ->> 'emoji', ''),
          nullif(r ->> 'image_url', ''),
          nullif(r ->> 'stock', '')::integer,
          coalesce(nullif(r ->> 'status', ''), 'inactive') = 'active',
          coalesce((r ->> 'featured')::boolean, false),
          coalesce(nullif(r ->> 'status', ''), 'inactive'),
          nullif(r ->> 'slug', ''), nullif(btrim(coalesce(r ->> 'sku', '')), ''),
          nullif(r ->> 'ean', ''), nullif(r ->> 'manufacturer', ''),
          nullif(r ->> 'subcategory', ''),
          nullif(r ->> 'short_description', ''),
          nullif(r ->> 'description', ''), nullif(r ->> 'net_content', ''),
          nullif(r ->> 'pack_qty', '')::integer,
          nullif(r ->> 'min_stock', '')::integer,
          nullif(r ->> 'ingredients', ''), nullif(r ->> 'nutrition', ''),
          nullif(r ->> 'allergens', ''), nullif(r ->> 'origin', ''),
          nullif(r ->> 'storage_info', ''), nullif(r ->> 'notes', ''),
          nullif(r ->> 'store_id', '')::uuid,
          coalesce(nullif(r ->> 'sale_mode', ''), 'unit'),
          nullif(r ->> 'price_per_kg', '')::numeric,
          nullif(r ->> 'min_increment_grams', '')::integer,
          nullif(r ->> 'default_grams', '')::integer,
          nullif(r ->> 'weight_tolerance_percent', '')::numeric,
          nullif(r ->> 'weight_value', '')::numeric,
          nullif(r ->> 'weight_unit', ''),
          nullif(r ->> 'volume_value', '')::numeric,
          nullif(r ->> 'volume_unit', ''),
          nullif(r ->> 'external_id', ''),
          nullif(r ->> 'external_source', ''));
        v_created := v_created + 1;
      ELSE
        -- Existente: cadastro atualiza, saldo NUNCA (estoque do CSV
        -- descartado com aviso quando difere do saldo atual).
        IF nullif(r ->> 'stock', '') IS NOT NULL
           AND (r ->> 'stock')::integer IS DISTINCT FROM v_existing.stock THEN
          v_warnings := v_warnings || format(
            'Linha %s: estoque de produto existente descartado no CSV de cadastro (saldo atual mantido; use contagem/ajuste na aba Estoque).',
            i + 2);
        END IF;
        UPDATE public.products p SET
          name = btrim(r ->> 'name'),
          brand = btrim(r ->> 'brand'),
          category_slug = r ->> 'category_slug',
          category_name = CASE WHEN r ? 'category_name'
            THEN nullif(r ->> 'category_name', '') ELSE p.category_name END,
          price = (r ->> 'price')::numeric,
          old_price = CASE WHEN r ? 'old_price'
            THEN nullif(r ->> 'old_price', '')::numeric ELSE p.old_price END,
          unit = r ->> 'unit',
          emoji = CASE WHEN r ? 'emoji' THEN coalesce(r ->> 'emoji', '') ELSE p.emoji END,
          image_url = CASE WHEN r ? 'image_url'
            THEN nullif(r ->> 'image_url', '') ELSE p.image_url END,
          status = coalesce(nullif(r ->> 'status', ''), p.status),
          active = coalesce(nullif(r ->> 'status', ''), p.status) = 'active',
          slug = CASE WHEN r ? 'slug' THEN nullif(r ->> 'slug', '') ELSE p.slug END,
          sku = CASE WHEN r ? 'sku'
            THEN nullif(btrim(coalesce(r ->> 'sku', '')), '') ELSE p.sku END,
          ean = CASE WHEN r ? 'ean' THEN nullif(r ->> 'ean', '') ELSE p.ean END,
          manufacturer = CASE WHEN r ? 'manufacturer'
            THEN nullif(r ->> 'manufacturer', '') ELSE p.manufacturer END,
          subcategory = CASE WHEN r ? 'subcategory'
            THEN nullif(r ->> 'subcategory', '') ELSE p.subcategory END,
          short_description = CASE WHEN r ? 'short_description'
            THEN nullif(r ->> 'short_description', '') ELSE p.short_description END,
          description = CASE WHEN r ? 'description'
            THEN nullif(r ->> 'description', '') ELSE p.description END,
          net_content = CASE WHEN r ? 'net_content'
            THEN nullif(r ->> 'net_content', '') ELSE p.net_content END,
          pack_qty = CASE WHEN r ? 'pack_qty'
            THEN nullif(r ->> 'pack_qty', '')::integer ELSE p.pack_qty END,
          min_stock = CASE WHEN r ? 'min_stock'
            THEN nullif(r ->> 'min_stock', '')::integer ELSE p.min_stock END,
          ingredients = CASE WHEN r ? 'ingredients'
            THEN nullif(r ->> 'ingredients', '') ELSE p.ingredients END,
          nutrition = CASE WHEN r ? 'nutrition'
            THEN nullif(r ->> 'nutrition', '') ELSE p.nutrition END,
          allergens = CASE WHEN r ? 'allergens'
            THEN nullif(r ->> 'allergens', '') ELSE p.allergens END,
          origin = CASE WHEN r ? 'origin'
            THEN nullif(r ->> 'origin', '') ELSE p.origin END,
          storage_info = CASE WHEN r ? 'storage_info'
            THEN nullif(r ->> 'storage_info', '') ELSE p.storage_info END,
          notes = CASE WHEN r ? 'notes'
            THEN nullif(r ->> 'notes', '') ELSE p.notes END,
          store_id = CASE WHEN r ? 'store_id'
            THEN nullif(r ->> 'store_id', '')::uuid ELSE p.store_id END,
          sale_mode = coalesce(nullif(r ->> 'sale_mode', ''), p.sale_mode),
          price_per_kg = CASE WHEN r ? 'price_per_kg'
            THEN nullif(r ->> 'price_per_kg', '')::numeric ELSE p.price_per_kg END,
          min_increment_grams = CASE WHEN r ? 'min_increment_grams'
            THEN nullif(r ->> 'min_increment_grams', '')::integer
            ELSE p.min_increment_grams END,
          default_grams = CASE WHEN r ? 'default_grams'
            THEN nullif(r ->> 'default_grams', '')::integer ELSE p.default_grams END,
          weight_tolerance_percent = CASE WHEN r ? 'weight_tolerance_percent'
            THEN nullif(r ->> 'weight_tolerance_percent', '')::numeric
            ELSE p.weight_tolerance_percent END,
          weight_value = CASE WHEN r ? 'weight_value'
            THEN nullif(r ->> 'weight_value', '')::numeric ELSE p.weight_value END,
          weight_unit = CASE WHEN r ? 'weight_unit'
            THEN nullif(r ->> 'weight_unit', '') ELSE p.weight_unit END,
          volume_value = CASE WHEN r ? 'volume_value'
            THEN nullif(r ->> 'volume_value', '')::numeric ELSE p.volume_value END,
          volume_unit = CASE WHEN r ? 'volume_unit'
            THEN nullif(r ->> 'volume_unit', '') ELSE p.volume_unit END,
          external_id = CASE WHEN r ? 'external_id'
            THEN nullif(r ->> 'external_id', '') ELSE p.external_id END,
          external_source = CASE WHEN r ? 'external_source'
            THEN nullif(r ->> 'external_source', '') ELSE p.external_source END
        WHERE p.id = v_id;
        v_updated := v_updated + 1;
      END IF;
    END LOOP;

    INSERT INTO public.product_import_batches (
      id, store_id, actor_id, mode, status, total_rows, created_count,
      updated_count, ignored_columns, warnings, errors, file_name,
      checksum, completed_at)
    VALUES (
      v_batch_id, v_store_id, auth.uid(), 'integral', 'completed',
      v_total, v_created, v_updated, coalesce(_ignored_columns, '{}'),
      to_jsonb(v_warnings), '[]'::jsonb, _file_name, _checksum, now());
    RETURN jsonb_build_object(
      'ok', true, 'batch_id', v_batch_id, 'mode', 'integral',
      'total', v_total, 'created', v_created, 'updated', v_updated,
      'ignored_columns', to_jsonb(coalesce(_ignored_columns, '{}'::text[])),
      'warnings', to_jsonb(v_warnings));
  EXCEPTION WHEN others THEN
    -- Subtransação revertida: nenhum produto do lote permanece.
    -- Só o histórico do lote falho é gravado (fora da subtransação).
    INSERT INTO public.product_import_batches (
      id, store_id, actor_id, mode, status, total_rows, created_count,
      updated_count, ignored_columns, warnings, errors, file_name,
      checksum, completed_at)
    VALUES (
      v_batch_id, v_store_id, auth.uid(), 'integral', 'failed',
      v_total, 0, 0, coalesce(_ignored_columns, '{}'),
      to_jsonb(v_warnings),
      CASE WHEN array_length(v_errors, 1) > 0 THEN to_jsonb(v_errors)
           ELSE jsonb_build_array(left(SQLERRM, 500)) END,
      _file_name, _checksum, now());
    RETURN jsonb_build_object(
      'ok', false, 'batch_id', v_batch_id, 'mode', 'integral',
      'total', v_total, 'created', 0, 'updated', 0,
      'ignored_columns', to_jsonb(coalesce(_ignored_columns, '{}'::text[])),
      'warnings', to_jsonb(v_warnings),
      'errors', CASE WHEN array_length(v_errors, 1) > 0
                     THEN to_jsonb(v_errors)
                     ELSE jsonb_build_array(left(SQLERRM, 500)) END);
  END;
END $$;
REVOKE ALL ON FUNCTION public.import_products_csv(jsonb, text[], jsonb, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.import_products_csv(jsonb, text[], jsonb, text, text)
  TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 4) Pausa da loja completa: estado, motivo, mensagem pública,
--    previsão de retorno, reabertura automática, responsável e
--    histórico. Estados: open (verde), restricted (amarela, aceita
--    pedidos com aviso), temporarily_closed (vermelha) e maintenance
--    (preta) — só os dois últimos bloqueiam pedidos novos.
--    orders_paused (0036) continua existindo como derivado p/
--    compatibilidade; quem manda é operation_state.
-- ---------------------------------------------------------------------------
ALTER TABLE public.stores
  ADD COLUMN IF NOT EXISTS operation_state text NOT NULL DEFAULT 'open'
    CHECK (operation_state IN
      ('open', 'restricted', 'temporarily_closed', 'maintenance')),
  ADD COLUMN IF NOT EXISTS pause_reason text
    CHECK (pause_reason IS NULL OR char_length(pause_reason) <= 300),
  ADD COLUMN IF NOT EXISTS pause_expected_return_at timestamptz,
  ADD COLUMN IF NOT EXISTS pause_auto_reopen_at timestamptz,
  ADD COLUMN IF NOT EXISTS pause_responsible_id uuid
    REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS pause_responsible_name text
    CHECK (pause_responsible_name IS NULL
           OR char_length(pause_responsible_name) <= 120),
  ADD COLUMN IF NOT EXISTS paused_at timestamptz;
COMMENT ON COLUMN public.stores.operation_state IS
  '0037: open|restricted aceitam pedidos; temporarily_closed|maintenance bloqueiam pedidos novos.';
COMMENT ON COLUMN public.stores.pause_auto_reopen_at IS
  '0037: a partir deste instante a loja volta a aceitar pedidos (efetivo no guard; materializado por reopen_expired_store_pauses).';

CREATE TABLE IF NOT EXISTS public.store_operation_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  previous_state text NOT NULL
    CHECK (previous_state IN
      ('open', 'restricted', 'temporarily_closed', 'maintenance')),
  new_state text NOT NULL
    CHECK (new_state IN
      ('open', 'restricted', 'temporarily_closed', 'maintenance')),
  reason text CHECK (reason IS NULL OR char_length(reason) <= 300),
  public_message text
    CHECK (public_message IS NULL OR char_length(public_message) <= 300),
  expected_return_at timestamptz,
  auto_reopen_at timestamptz,
  responsible_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  responsible_name text
    CHECK (responsible_name IS NULL OR char_length(responsible_name) <= 120),
  actor_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS store_operation_history_store_idx
  ON public.store_operation_history (store_id, created_at DESC);
REVOKE ALL ON public.store_operation_history FROM PUBLIC, anon;
GRANT SELECT ON public.store_operation_history TO authenticated;
GRANT ALL ON public.store_operation_history TO service_role;
ALTER TABLE public.store_operation_history ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Histórico da loja: quem vê configurações lê"
  ON public.store_operation_history;
CREATE POLICY "Histórico da loja: quem vê configurações lê"
  ON public.store_operation_history FOR SELECT TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin'))
         OR (select public.has_permission((select auth.uid()), 'settings.view')));

-- Pausa existente da 0036 vira estado fechado, uma única vez.
UPDATE public.stores
SET operation_state = 'temporarily_closed'
WHERE orders_paused AND operation_state = 'open';
INSERT INTO public.store_operation_history (
  store_id, previous_state, new_state, reason, public_message)
SELECT s.id, 'open', 'temporarily_closed',
       'Estado importado da pausa existente (0036)',
       s.orders_paused_message
FROM public.stores s
WHERE s.orders_paused
  AND NOT EXISTS (
    SELECT 1 FROM public.store_operation_history h
    WHERE h.store_id = s.id
      AND h.reason = 'Estado importado da pausa existente (0036)');

-- Sincroniza orders_paused <-> operation_state em qualquer escrita:
-- escrita antiga (só orders_paused) vira estado; escrita nova (estado)
-- deriva o booleano. Carrinho/compras anteriores nunca são tocados.
CREATE OR REPLACE FUNCTION public.sync_store_operation_state()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND NEW.operation_state IS NOT DISTINCT FROM OLD.operation_state
     AND NEW.orders_paused IS DISTINCT FROM OLD.orders_paused THEN
    NEW.operation_state := CASE WHEN NEW.orders_paused
      THEN 'temporarily_closed' ELSE 'open' END;
  END IF;
  NEW.orders_paused :=
    NEW.operation_state IN ('temporarily_closed', 'maintenance');
  IF NEW.operation_state = 'open' THEN
    NEW.paused_at := NULL;
  ELSIF TG_OP = 'INSERT' OR OLD.operation_state = 'open' THEN
    NEW.paused_at := coalesce(NEW.paused_at, now());
  END IF;
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION public.sync_store_operation_state()
  FROM public, anon, authenticated;
DROP TRIGGER IF EXISTS stores_operation_state_sync ON public.stores;
CREATE TRIGGER stores_operation_state_sync
  BEFORE INSERT OR UPDATE ON public.stores
  FOR EACH ROW EXECUTE FUNCTION public.sync_store_operation_state();

-- Estado efetivo: reabertura automática vencida já conta como aberta
-- mesmo antes de um cron materializar a mudança.
CREATE OR REPLACE FUNCTION public.store_operation_status(_store_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT jsonb_build_object(
    'store_id', s.id,
    'state', CASE WHEN s.operation_state <> 'open'
                   AND s.pause_auto_reopen_at IS NOT NULL
                   AND s.pause_auto_reopen_at <= now()
                  THEN 'open' ELSE s.operation_state END,
    'stored_state', s.operation_state,
    'accepts_orders', NOT (
      s.operation_state IN ('temporarily_closed', 'maintenance')
      AND (s.pause_auto_reopen_at IS NULL OR s.pause_auto_reopen_at > now())),
    'public_message', CASE WHEN s.operation_state <> 'open'
                   AND s.pause_auto_reopen_at IS NOT NULL
                   AND s.pause_auto_reopen_at <= now()
                  THEN NULL ELSE s.orders_paused_message END,
    'expected_return_at', s.pause_expected_return_at,
    'auto_reopen_at', s.pause_auto_reopen_at,
    'responsible_name', s.pause_responsible_name,
    'paused_at', s.paused_at)
  FROM public.stores s WHERE s.id = _store_id
$$;
REVOKE ALL ON FUNCTION public.store_operation_status(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.store_operation_status(uuid)
  TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.set_store_operation_state(
  _store_id uuid,
  _state text,
  _reason text DEFAULT NULL,
  _public_message text DEFAULT NULL,
  _expected_return_at timestamptz DEFAULT NULL,
  _auto_reopen_at timestamptz DEFAULT NULL,
  _responsible_id uuid DEFAULT NULL,
  _responsible_name text DEFAULT NULL
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_store public.stores;
  v_reason text := nullif(btrim(coalesce(_reason, '')), '');
  v_message text := nullif(btrim(coalesce(_public_message, '')), '');
  v_responsible_name text := nullif(btrim(coalesce(_responsible_name, '')), '');
BEGIN
  PERFORM public.assert_fase24_permission('settings.edit');
  IF _state NOT IN ('open', 'restricted', 'temporarily_closed', 'maintenance') THEN
    RAISE EXCEPTION 'store_operation_invalid: estado inválido';
  END IF;
  IF _state <> 'open' AND v_reason IS NULL THEN
    RAISE EXCEPTION 'store_operation_invalid: informe o motivo';
  END IF;
  IF _state IN ('temporarily_closed', 'maintenance') AND v_message IS NULL THEN
    RAISE EXCEPTION 'store_operation_invalid: informe a mensagem ao cliente';
  END IF;
  IF char_length(coalesce(v_reason, '')) > 300
     OR char_length(coalesce(v_message, '')) > 300
     OR char_length(coalesce(v_responsible_name, '')) > 120 THEN
    RAISE EXCEPTION 'store_operation_invalid: texto muito longo';
  END IF;
  IF _auto_reopen_at IS NOT NULL AND _auto_reopen_at <= now() THEN
    RAISE EXCEPTION 'store_operation_invalid: reabertura automática precisa ser no futuro';
  END IF;
  IF _expected_return_at IS NOT NULL AND _expected_return_at < now() - interval '1 day' THEN
    RAISE EXCEPTION 'store_operation_invalid: previsão de retorno no passado';
  END IF;
  SELECT * INTO v_store FROM public.stores WHERE id = _store_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'store_not_found'; END IF;
  -- Repetição idêntica: nada muda, nenhum histórico duplicado.
  IF v_store.operation_state = _state
     AND v_store.pause_reason IS NOT DISTINCT FROM
         (CASE WHEN _state = 'open' THEN NULL ELSE v_reason END)
     AND v_store.orders_paused_message IS NOT DISTINCT FROM
         (CASE WHEN _state = 'open' THEN NULL ELSE v_message END)
     AND v_store.pause_expected_return_at IS NOT DISTINCT FROM
         (CASE WHEN _state = 'open' THEN NULL ELSE _expected_return_at END)
     AND v_store.pause_auto_reopen_at IS NOT DISTINCT FROM
         (CASE WHEN _state = 'open' THEN NULL ELSE _auto_reopen_at END)
     AND v_store.pause_responsible_id IS NOT DISTINCT FROM
         (CASE WHEN _state = 'open' THEN NULL ELSE _responsible_id END)
     AND v_store.pause_responsible_name IS NOT DISTINCT FROM
         (CASE WHEN _state = 'open' THEN NULL ELSE v_responsible_name END) THEN
    RETURN public.store_operation_status(_store_id)
      || jsonb_build_object('changed', false);
  END IF;
  UPDATE public.stores SET
    operation_state = _state,
    pause_reason = CASE WHEN _state = 'open' THEN NULL ELSE v_reason END,
    orders_paused_message =
      CASE WHEN _state = 'open' THEN NULL ELSE v_message END,
    pause_expected_return_at =
      CASE WHEN _state = 'open' THEN NULL ELSE _expected_return_at END,
    pause_auto_reopen_at =
      CASE WHEN _state = 'open' THEN NULL ELSE _auto_reopen_at END,
    pause_responsible_id =
      CASE WHEN _state = 'open' THEN NULL ELSE _responsible_id END,
    pause_responsible_name =
      CASE WHEN _state = 'open' THEN NULL ELSE v_responsible_name END,
    paused_at = CASE WHEN _state = 'open' THEN NULL
                     WHEN v_store.operation_state = 'open' THEN now()
                     ELSE v_store.paused_at END
  WHERE id = _store_id;
  INSERT INTO public.store_operation_history (
    store_id, previous_state, new_state, reason, public_message,
    expected_return_at, auto_reopen_at, responsible_id,
    responsible_name, actor_id)
  VALUES (
    _store_id, v_store.operation_state, _state,
    CASE WHEN _state = 'open' THEN v_reason ELSE v_reason END,
    CASE WHEN _state = 'open' THEN NULL ELSE v_message END,
    CASE WHEN _state = 'open' THEN NULL ELSE _expected_return_at END,
    CASE WHEN _state = 'open' THEN NULL ELSE _auto_reopen_at END,
    CASE WHEN _state = 'open' THEN NULL ELSE _responsible_id END,
    CASE WHEN _state = 'open' THEN NULL ELSE v_responsible_name END,
    auth.uid());
  RETURN public.store_operation_status(_store_id)
    || jsonb_build_object('changed', true, 'reason', v_reason);
END $$;
REVOKE ALL ON FUNCTION public.set_store_operation_state(
  uuid, text, text, text, timestamptz, timestamptz, uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_store_operation_state(
  uuid, text, text, text, timestamptz, timestamptz, uuid, text)
  TO authenticated, service_role;

-- Materializa reaberturas vencidas (cron/servidor ou painel). O
-- guard abaixo já respeita o vencimento sem depender disto.
CREATE OR REPLACE FUNCTION public.reopen_expired_store_pauses()
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_count integer := 0; s public.stores;
BEGIN
  PERFORM public.assert_fase24_permission('settings.edit');
  FOR s IN
    SELECT * FROM public.stores
    WHERE operation_state <> 'open'
      AND pause_auto_reopen_at IS NOT NULL
      AND pause_auto_reopen_at <= now()
    FOR UPDATE
  LOOP
    UPDATE public.stores SET
      operation_state = 'open', pause_reason = NULL,
      orders_paused_message = NULL, pause_expected_return_at = NULL,
      pause_auto_reopen_at = NULL, pause_responsible_id = NULL,
      pause_responsible_name = NULL, paused_at = NULL
    WHERE id = s.id;
    INSERT INTO public.store_operation_history (
      store_id, previous_state, new_state, reason, actor_id)
    VALUES (s.id, s.operation_state, 'open',
            'Reabertura automática no horário programado', auth.uid());
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END $$;
REVOKE ALL ON FUNCTION public.reopen_expired_store_pauses() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reopen_expired_store_pauses()
  TO authenticated, service_role;

-- Guard de pedidos novos (substitui o da 0036): bloqueia só
-- temporarily_closed/maintenance ainda vigentes; restricted aceita;
-- reabertura vencida aceita. Existentes/retry seguem como na 0036.
CREATE OR REPLACE FUNCTION public.guard_orders_paused()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_store uuid := NEW.store_id;
  v_state text;
  v_message text;
  v_auto_reopen timestamptz;
BEGIN
  IF v_store IS NULL THEN
    SELECT id INTO v_store FROM public.stores WHERE active
    ORDER BY created_at LIMIT 1;
    IF (SELECT count(*) FROM public.stores WHERE active) <> 1 THEN
      RETURN NEW;
    END IF;
  END IF;
  SELECT operation_state, orders_paused_message, pause_auto_reopen_at
    INTO v_state, v_message, v_auto_reopen
  FROM public.stores WHERE id = v_store;
  IF v_state IN ('temporarily_closed', 'maintenance')
     AND (v_auto_reopen IS NULL OR v_auto_reopen > now()) THEN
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

-- ---------------------------------------------------------------------------
-- 5) Paginação administrativa no servidor (produtos/variações/pedidos):
--    busca em todo o conjunto, filtros, total real, ordenação
--    determinística (desempate por id) e exportação do filtrado
--    (mesma RPC com limit maior; truncated avisa se passar do teto).
--    Substitui os tetos 5.000/10.000/300 das listagens antigas, que
--    continuam existindo p/ compatibilidade da UI atual.
--
--    ESCALA (Fase 30): filtrar/paginar sobre colunas ESTREITAS
--    primeiro e só então buscar a linha larga + disponibilidade da
--    página. A versão anterior juntava products.* com a view de
--    disponibilidade sobre o catálogo inteiro antes do LIMIT e,
--    sob plano genérico (parâmetros de busca/status/estado), o
--    join podia reexecutar a view por produto — 5 mil produtos
--    passaram de 8 min no PGlite. Agora:
--      * CTEs MATERIALIZED (uma passagem; nunca reexecução/linha);
--      * disponibilidade do conjunto filtrado só quando o filtro
--        de estado ou a ordenação por estoque exige; nos demais
--        casos, só a da página devolvida;
--      * plan_cache_mode=force_custom_plan (seletividade depende
--        dos parâmetros; custo de planejar é desprezível aqui) e
--        enable_nestloop=off (consulta de conjunto: nested loop com
--        estimativa errada de ILIKE reexecuta a view/CTE por linha
--        e vira quadrático — medido 6,5 s/25,8 s em 5k/10k no
--        filtro de estoque antes desta trava);
--      * total real via count(*) OVER () no conjunto filtrado,
--        ordenação com desempate por id (páginas estáveis).
-- ---------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS orders_admin_page_idx
  ON public.orders (status, created_at DESC, id);
CREATE INDEX IF NOT EXISTS products_admin_page_idx
  ON public.products (status, category_slug, name, id);
CREATE INDEX IF NOT EXISTS products_admin_name_idx
  ON public.products (lower(name), id);
CREATE INDEX IF NOT EXISTS products_admin_price_idx
  ON public.products (price, id);

CREATE OR REPLACE FUNCTION public.admin_products_page(
  _q text DEFAULT '', _category_slug text DEFAULT NULL,
  _status text DEFAULT NULL, _stock_state text DEFAULT NULL,
  _sort text DEFAULT 'name', _limit integer DEFAULT 50,
  _offset integer DEFAULT 0
)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
SET plan_cache_mode = 'force_custom_plan'
SET enable_nestloop = 'off' AS $$
DECLARE v_limit integer := least(greatest(coalesce(_limit, 50), 1), 50000);
DECLARE v_offset integer := greatest(coalesce(_offset, 0), 0);
DECLARE v_q text := '%' || replace(replace(replace(
  coalesce(_q, ''), '\', '\\'), '%', '\%'), '_', '\_') || '%';
DECLARE v_need_avail boolean :=
  _stock_state IS NOT NULL OR _sort IN ('stock_asc', 'stock_desc');
DECLARE v_result jsonb;
BEGIN
  PERFORM public.assert_fase24_permission('products.view');
  WITH filtered AS MATERIALIZED (
    SELECT p.id, p.price, p.updated_at, p.created_at,
           lower(p.name) AS name_key
    FROM public.products p
    WHERE (coalesce(_q, '') = ''
           OR p.name ILIKE v_q OR p.brand ILIKE v_q OR p.id ILIKE v_q
           OR coalesce(p.sku, '') ILIKE v_q
           OR coalesce(p.ean, '') ILIKE v_q
           OR coalesce(p.subcategory, '') ILIKE v_q)
      AND (_category_slug IS NULL OR p.category_slug = _category_slug)
      AND (_status IS NULL OR p.status = _status)
  ), avail_filtered AS MATERIALIZED (
    SELECT a.product_id, a.physical_qty, a.reserved_qty, a.blocked_qty,
           a.expired_pending_qty, a.available_qty, a.stock_state,
           a.min_qty, a.has_variants
    FROM public.product_commercial_availability a
    JOIN filtered f ON f.id = a.product_id
    WHERE v_need_avail
  ), candidates AS (
    SELECT f.id, f.price, f.updated_at, f.created_at, f.name_key,
           af.physical_qty, af.reserved_qty, af.blocked_qty,
           af.expired_pending_qty, af.available_qty, af.stock_state,
           af.min_qty, af.has_variants
    FROM filtered f
    LEFT JOIN avail_filtered af ON af.product_id = f.id
    WHERE _stock_state IS NULL OR af.stock_state = _stock_state
  ), page AS MATERIALIZED (
    SELECT c.*, count(*) OVER () AS total_count
    FROM candidates c
    ORDER BY
      CASE WHEN _sort = 'price_asc' THEN c.price END ASC,
      CASE WHEN _sort = 'price_desc' THEN c.price END DESC,
      CASE WHEN _sort = 'stock_asc' THEN c.available_qty END ASC NULLS LAST,
      CASE WHEN _sort = 'stock_desc' THEN c.available_qty END DESC NULLS LAST,
      CASE WHEN _sort = 'updated_desc' THEN c.updated_at END DESC,
      CASE WHEN _sort = 'created_desc' THEN c.created_at END DESC,
      CASE WHEN _sort = 'name_desc' THEN c.name_key END DESC,
      c.name_key ASC, c.id ASC
    LIMIT v_limit OFFSET v_offset
  ), avail_page AS MATERIALIZED (
    SELECT a.product_id, a.physical_qty, a.reserved_qty, a.blocked_qty,
           a.expired_pending_qty, a.available_qty, a.stock_state,
           a.min_qty, a.has_variants
    FROM public.product_commercial_availability a
    JOIN page pg ON pg.id = a.product_id
    WHERE NOT v_need_avail
  )
  SELECT jsonb_build_object(
    'rows', coalesce((
      SELECT jsonb_agg(
        to_jsonb(p) || jsonb_build_object(
          'physical_qty', coalesce(pg.physical_qty, ap.physical_qty),
          'reserved_qty', coalesce(pg.reserved_qty, ap.reserved_qty),
          'blocked_qty', coalesce(pg.blocked_qty, ap.blocked_qty),
          'expired_pending_qty',
            coalesce(pg.expired_pending_qty, ap.expired_pending_qty),
          'available_qty', coalesce(pg.available_qty, ap.available_qty),
          'stock_state', coalesce(pg.stock_state, ap.stock_state),
          'availability_min_qty', coalesce(pg.min_qty, ap.min_qty),
          'has_variants', coalesce(pg.has_variants, ap.has_variants))
        ORDER BY CASE WHEN _sort = 'price_asc' THEN pg.price END ASC,
                 CASE WHEN _sort = 'price_desc' THEN pg.price END DESC,
                 CASE WHEN _sort = 'stock_asc'
                      THEN pg.available_qty END ASC NULLS LAST,
                 CASE WHEN _sort = 'stock_desc'
                      THEN pg.available_qty END DESC NULLS LAST,
                 CASE WHEN _sort = 'updated_desc' THEN pg.updated_at END DESC,
                 CASE WHEN _sort = 'created_desc' THEN pg.created_at END DESC,
                 CASE WHEN _sort = 'name_desc' THEN pg.name_key END DESC,
                 pg.name_key ASC, pg.id ASC)
      FROM page pg
      JOIN public.products p ON p.id = pg.id
      LEFT JOIN avail_page ap ON ap.product_id = pg.id), '[]'::jsonb),
    'total', coalesce((SELECT max(total_count) FROM page), 0),
    'limit', v_limit, 'offset', v_offset,
    'truncated', coalesce((SELECT max(total_count) FROM page), 0)
                   > v_offset + (SELECT count(*) FROM page))
  INTO v_result;
  RETURN v_result;
END $$;
REVOKE ALL ON FUNCTION public.admin_products_page(
  text, text, text, text, text, integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_products_page(
  text, text, text, text, text, integer, integer)
  TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.admin_variants_page(
  _q text DEFAULT '', _product_id text DEFAULT NULL,
  _status text DEFAULT NULL, _stock_state text DEFAULT NULL,
  _sort text DEFAULT 'name', _limit integer DEFAULT 50,
  _offset integer DEFAULT 0
)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
SET plan_cache_mode = 'force_custom_plan'
SET enable_nestloop = 'off' AS $$
DECLARE v_limit integer := least(greatest(coalesce(_limit, 50), 1), 50000);
DECLARE v_offset integer := greatest(coalesce(_offset, 0), 0);
DECLARE v_q text := '%' || replace(replace(replace(
  coalesce(_q, ''), '\', '\\'), '%', '\%'), '_', '\_') || '%';
DECLARE v_need_avail boolean :=
  _stock_state IS NOT NULL OR _sort IN ('stock_asc', 'stock_desc');
DECLARE v_result jsonb;
BEGIN
  PERFORM public.assert_fase24_permission('products.view');
  WITH filtered AS MATERIALIZED (
    SELECT v.id, v.price, v.updated_at,
           lower(p.name) AS product_name_key, lower(v.name) AS name_key,
           p.name AS product_name
    FROM public.product_variants v
    JOIN public.products p ON p.id = v.product_id
    WHERE (coalesce(_q, '') = ''
           OR v.name ILIKE v_q OR p.name ILIKE v_q OR v.id ILIKE v_q
           OR coalesce(v.sku, '') ILIKE v_q
           OR coalesce(v.ean, '') ILIKE v_q)
      AND (_product_id IS NULL OR v.product_id = _product_id)
      AND (_status IS NULL OR v.status = _status)
  ), avail_filtered AS MATERIALIZED (
    SELECT a.variant_id, a.physical_qty, a.reserved_qty, a.blocked_qty,
           a.expired_pending_qty, a.available_qty, a.stock_state, a.min_qty
    FROM public.variant_commercial_availability a
    JOIN filtered f ON f.id = a.variant_id
    WHERE v_need_avail
  ), candidates AS (
    SELECT f.id, f.price, f.updated_at, f.product_name_key, f.name_key,
           f.product_name,
           af.physical_qty, af.reserved_qty, af.blocked_qty,
           af.expired_pending_qty, af.available_qty, af.stock_state,
           af.min_qty
    FROM filtered f
    LEFT JOIN avail_filtered af ON af.variant_id = f.id
    WHERE _stock_state IS NULL OR af.stock_state = _stock_state
  ), page AS MATERIALIZED (
    SELECT c.*, count(*) OVER () AS total_count
    FROM candidates c
    ORDER BY
      CASE WHEN _sort = 'price_asc' THEN c.price END ASC,
      CASE WHEN _sort = 'price_desc' THEN c.price END DESC,
      CASE WHEN _sort = 'stock_asc' THEN c.available_qty END ASC NULLS LAST,
      CASE WHEN _sort = 'stock_desc' THEN c.available_qty END DESC NULLS LAST,
      CASE WHEN _sort = 'updated_desc' THEN c.updated_at END DESC,
      c.product_name_key ASC, c.name_key ASC, c.id ASC
    LIMIT v_limit OFFSET v_offset
  ), avail_page AS MATERIALIZED (
    SELECT a.variant_id, a.physical_qty, a.reserved_qty, a.blocked_qty,
           a.expired_pending_qty, a.available_qty, a.stock_state, a.min_qty
    FROM public.variant_commercial_availability a
    JOIN page pg ON pg.id = a.variant_id
    WHERE NOT v_need_avail
  )
  SELECT jsonb_build_object(
    'rows', coalesce((
      SELECT jsonb_agg(
        to_jsonb(v) || jsonb_build_object(
          'product_name', pg.product_name,
          'physical_qty', coalesce(pg.physical_qty, ap.physical_qty),
          'reserved_qty', coalesce(pg.reserved_qty, ap.reserved_qty),
          'blocked_qty', coalesce(pg.blocked_qty, ap.blocked_qty),
          'expired_pending_qty',
            coalesce(pg.expired_pending_qty, ap.expired_pending_qty),
          'available_qty', coalesce(pg.available_qty, ap.available_qty),
          'stock_state', coalesce(pg.stock_state, ap.stock_state),
          'availability_min_qty', coalesce(pg.min_qty, ap.min_qty))
        ORDER BY CASE WHEN _sort = 'price_asc' THEN pg.price END ASC,
                 CASE WHEN _sort = 'price_desc' THEN pg.price END DESC,
                 CASE WHEN _sort = 'stock_asc'
                      THEN pg.available_qty END ASC NULLS LAST,
                 CASE WHEN _sort = 'stock_desc'
                      THEN pg.available_qty END DESC NULLS LAST,
                 CASE WHEN _sort = 'updated_desc' THEN pg.updated_at END DESC,
                 pg.product_name_key ASC, pg.name_key ASC, pg.id ASC)
      FROM page pg
      JOIN public.product_variants v ON v.id = pg.id
      LEFT JOIN avail_page ap ON ap.variant_id = pg.id), '[]'::jsonb),
    'total', coalesce((SELECT max(total_count) FROM page), 0),
    'limit', v_limit, 'offset', v_offset,
    'truncated', coalesce((SELECT max(total_count) FROM page), 0)
                   > v_offset + (SELECT count(*) FROM page))
  INTO v_result;
  RETURN v_result;
END $$;
REVOKE ALL ON FUNCTION public.admin_variants_page(
  text, text, text, text, text, integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_variants_page(
  text, text, text, text, text, integer, integer)
  TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.admin_orders_page(
  _q text DEFAULT '', _status text DEFAULT NULL,
  _from date DEFAULT NULL, _to date DEFAULT NULL,
  _sort text DEFAULT 'created_desc', _limit integer DEFAULT 50,
  _offset integer DEFAULT 0
)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
SET plan_cache_mode = 'force_custom_plan' AS $$
DECLARE v_limit integer := least(greatest(coalesce(_limit, 50), 1), 50000);
DECLARE v_offset integer := greatest(coalesce(_offset, 0), 0);
DECLARE v_q text := '%' || replace(replace(replace(
  coalesce(_q, ''), '\', '\\'), '%', '\%'), '_', '\_') || '%';
DECLARE v_result jsonb;
BEGIN
  PERFORM public.assert_fase24_permission('orders.view');
  WITH filtered AS MATERIALIZED (
    SELECT o.id, o.created_at, o.total, o.delivery_date
    FROM public.orders o
    WHERE (coalesce(_q, '') = ''
           OR o.order_number ILIKE v_q OR o.customer_name ILIKE v_q
           OR coalesce(o.customer_phone, '') ILIKE v_q
           OR o.id::text ILIKE v_q)
      AND (_status IS NULL OR _status = '' OR o.status = _status)
      AND (_from IS NULL OR o.delivery_date >= _from)
      AND (_to IS NULL OR o.delivery_date <= _to)
  ), page AS MATERIALIZED (
    SELECT f.*, count(*) OVER () AS total_count
    FROM filtered f
    ORDER BY
      CASE WHEN _sort = 'created_asc' THEN f.created_at END ASC,
      CASE WHEN _sort = 'total_asc' THEN f.total END ASC,
      CASE WHEN _sort = 'total_desc' THEN f.total END DESC,
      CASE WHEN _sort = 'delivery_asc' THEN f.delivery_date END ASC,
      f.created_at DESC, f.id ASC
    LIMIT v_limit OFFSET v_offset
  )
  SELECT jsonb_build_object(
    'rows', coalesce((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', o.id, 'order_number', o.order_number,
          'store_id', o.store_id, 'customer_name', o.customer_name,
          'customer_phone', o.customer_phone,
          'delivery_date', o.delivery_date,
          'delivery_slot', o.delivery_slot, 'subtotal', o.subtotal,
          'delivery_fee', o.delivery_fee, 'discount', o.discount,
          'total', o.total, 'status', o.status,
          'operational_status', o.operational_status,
          'priority', o.priority, 'assigned_to', o.assigned_to,
          'payment_method', o.payment_method,
          'fulfillment_type', o.fulfillment_type,
          'created_at', o.created_at, 'updated_at', o.updated_at)
        ORDER BY CASE WHEN _sort = 'created_asc' THEN pg.created_at END ASC,
                 CASE WHEN _sort = 'total_asc' THEN pg.total END ASC,
                 CASE WHEN _sort = 'total_desc' THEN pg.total END DESC,
                 CASE WHEN _sort = 'delivery_asc' THEN pg.delivery_date END ASC,
                 pg.created_at DESC, pg.id ASC)
      FROM page pg
      JOIN public.orders o ON o.id = pg.id), '[]'::jsonb),
    'total', coalesce((SELECT max(total_count) FROM page), 0),
    'limit', v_limit, 'offset', v_offset,
    'truncated', coalesce((SELECT max(total_count) FROM page), 0)
                   > v_offset + (SELECT count(*) FROM page))
  INTO v_result;
  RETURN v_result;
END $$;
REVOKE ALL ON FUNCTION public.admin_orders_page(
  text, text, date, date, text, integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_orders_page(
  text, text, date, date, text, integer, integer)
  TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 6) Demanda de busca p/ BI (Fase 29): agregado diário sem PII.
--    search_terms (0010) só tinha termo+contagem acumulada, sem
--    resultado nem período — não dava p/ saber pesquisa sem
--    resultado. Aqui cada busca executada (página 1, sem outros
--    filtros) registra total e disponíveis conhecidos; o BI lê o
--    agregado e separa o legado sem período/resultado.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.search_demand_daily (
  day date NOT NULL,
  term text NOT NULL CHECK (char_length(term) BETWEEN 2 AND 80),
  searches bigint NOT NULL DEFAULT 0 CHECK (searches >= 0),
  zero_result_searches bigint NOT NULL DEFAULT 0
    CHECK (zero_result_searches >= 0),
  unavailable_searches bigint NOT NULL DEFAULT 0
    CHECK (unavailable_searches >= 0),
  result_known_searches bigint NOT NULL DEFAULT 0
    CHECK (result_known_searches >= 0),
  last_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (day, term)
);
CREATE INDEX IF NOT EXISTS search_demand_daily_day_idx
  ON public.search_demand_daily (day DESC, searches DESC);
REVOKE ALL ON public.search_demand_daily FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.search_demand_daily TO service_role;
ALTER TABLE public.search_demand_daily ENABLE ROW LEVEL SECURITY;
-- Sem policy: leitura só pela RPC de BI (SECURITY DEFINER).

CREATE OR REPLACE FUNCTION public.record_search_demand(
  _term text, _result_count integer DEFAULT NULL,
  _available_count integer DEFAULT NULL
)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, extensions AS $$
DECLARE v_term text := public.search_normalize(_term);
BEGIN
  IF _term IS NULL OR _term LIKE '%@%' OR _term ~ '[0-9]{8,}' THEN
    RETURN false;
  END IF;
  IF char_length(v_term) < 2 OR char_length(v_term) > 80 THEN
    RETURN false;
  END IF;
  INSERT INTO public.search_demand_daily (
    day, term, searches, zero_result_searches, unavailable_searches,
    result_known_searches, last_at)
  VALUES (
    (now() AT TIME ZONE 'America/Sao_Paulo')::date, v_term, 1,
    CASE WHEN _result_count = 0 THEN 1 ELSE 0 END,
    CASE WHEN coalesce(_result_count, 0) > 0 AND _available_count = 0
         THEN 1 ELSE 0 END,
    CASE WHEN _result_count IS NOT NULL THEN 1 ELSE 0 END,
    now())
  ON CONFLICT (day, term) DO UPDATE SET
    searches = search_demand_daily.searches + 1,
    zero_result_searches = search_demand_daily.zero_result_searches
      + CASE WHEN _result_count = 0 THEN 1 ELSE 0 END,
    unavailable_searches = search_demand_daily.unavailable_searches
      + CASE WHEN coalesce(_result_count, 0) > 0 AND _available_count = 0
             THEN 1 ELSE 0 END,
    result_known_searches = search_demand_daily.result_known_searches
      + CASE WHEN _result_count IS NOT NULL THEN 1 ELSE 0 END,
    last_at = now();
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.record_search_demand(text, integer, integer)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_search_demand(text, integer, integer)
  TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.bi_search_demand(
  _from date DEFAULT NULL, _to date DEFAULT NULL,
  _limit integer DEFAULT 20
)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, extensions AS $$
DECLARE
  v_limit integer := least(greatest(coalesce(_limit, 20), 1), 100);
  v_from date := coalesce(_from,
    (now() AT TIME ZONE 'America/Sao_Paulo')::date - 29);
  v_to date := coalesce(_to,
    (now() AT TIME ZONE 'America/Sao_Paulo')::date);
  v_result jsonb;
BEGIN
  PERFORM public.assert_fase24_permission('reports.view');
  WITH agg AS (
    SELECT term, sum(searches) AS searches,
           sum(zero_result_searches) AS zero_result_searches,
           sum(unavailable_searches) AS unavailable_searches,
           sum(result_known_searches) AS result_known_searches,
           max(last_at) AS last_at
    FROM public.search_demand_daily
    WHERE day BETWEEN v_from AND v_to
    GROUP BY term
  )
  SELECT jsonb_build_object(
    'from', v_from, 'to', v_to,
    'data_since', (SELECT min(day) FROM public.search_demand_daily),
    'totals', jsonb_build_object(
      'searches', coalesce((SELECT sum(searches) FROM agg), 0),
      'zero_result_searches',
        coalesce((SELECT sum(zero_result_searches) FROM agg), 0),
      'unavailable_searches',
        coalesce((SELECT sum(unavailable_searches) FROM agg), 0),
      'result_known_searches',
        coalesce((SELECT sum(result_known_searches) FROM agg), 0)),
    'top_terms', coalesce((
      SELECT jsonb_agg(row_to_json(t) ORDER BY t.searches DESC, t.term)
      FROM (SELECT * FROM agg ORDER BY searches DESC, term
            LIMIT v_limit) t), '[]'::jsonb),
    'zero_result_terms', coalesce((
      SELECT jsonb_agg(row_to_json(t)
               ORDER BY t.zero_result_searches DESC, t.term)
      FROM (SELECT * FROM agg WHERE zero_result_searches > 0
            ORDER BY zero_result_searches DESC, term LIMIT v_limit) t),
      '[]'::jsonb),
    'unavailable_terms', coalesce((
      SELECT jsonb_agg(row_to_json(t)
               ORDER BY t.unavailable_searches DESC, t.term)
      FROM (SELECT * FROM agg WHERE unavailable_searches > 0
            ORDER BY unavailable_searches DESC, term LIMIT v_limit) t),
      '[]'::jsonb),
    -- Produtos esgotados cujo nome/marca casa com termo pesquisado
    -- no período: demanda real sobre item indisponível (match por
    -- texto normalizado, rotulado — não é atribuição exata).
    'unavailable_products', coalesce((
      SELECT jsonb_agg(row_to_json(t) ORDER BY t.searches DESC, t.name)
      FROM (
        SELECT p.id AS product_id, p.name, p.brand,
               a.stock_state, sum(agg.searches) AS searches,
               jsonb_agg(DISTINCT agg.term) AS matched_terms
        FROM agg
        JOIN public.product_search_index si
          ON si.name_norm LIKE '%' || agg.term || '%'
          OR si.brand_norm LIKE '%' || agg.term || '%'
        JOIN public.products p
          ON p.id = si.product_id AND p.active AND p.status = 'active'
        JOIN public.product_commercial_availability a
          ON a.product_id = p.id AND a.stock_state = 'out_of_stock'
        GROUP BY p.id, p.name, p.brand, a.stock_state
        ORDER BY sum(agg.searches) DESC, p.name
        LIMIT v_limit) t), '[]'::jsonb),
    -- Legado da 0010: contagem acumulada sem período nem resultado.
    -- Separado p/ nunca ser lido como demanda do período.
    'legacy_popular_terms', coalesce((
      SELECT jsonb_agg(row_to_json(t) ORDER BY t."count" DESC, t.term)
      FROM (SELECT term, "count", last_at FROM public.search_terms
            ORDER BY "count" DESC, term LIMIT v_limit) t), '[]'::jsonb),
    'source_note',
      'search_demand_daily: buscas executadas na página 1 sem outros filtros, a partir da 0037; legacy_popular_terms é acumulado sem período/resultado.')
  INTO v_result;
  RETURN v_result;
END $$;
REVOKE ALL ON FUNCTION public.bi_search_demand(date, date, integer)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bi_search_demand(date, date, integer)
  TO authenticated, service_role;
