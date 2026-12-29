-- Fase 19 — busca inteligente paginada no banco.
--
-- Incremental e idempotente onde dá (IF NOT EXISTS / CREATE OR REPLACE /
-- ON CONFLICT DO NOTHING): rodar de novo não duplica tabela, índice nem seed.
-- Nenhuma tabela/coluna existente é alterada ou apagada.
--
-- ATENÇÃO AO DEPLOY: aplicar só em ambiente explicitamente identificado, após
-- backup lógico com restore provado e homologação (regra do projeto para
-- migrations de tenant/busca). O código da Fase 19 NÃO exige esta migration
-- para abrir a loja: sem ela, `searchCatalogPage` cai para o fallback
-- PostgREST paginado e `getPopularSearches` retorna vazio.
--
-- Privacidade: `search_terms` guarda só o termo normalizado + contagem
-- agregada (sem usuário, IP ou qualquer PII; e-mail/telefone/CPF são
-- recusados na RPC e no servidor). `search_synonyms`/`search_terms` não têm
-- leitura direta para anon/authenticated (RLS ligada, sem policy, grants
-- revogados): o acesso público é só pelas RPCs SECURITY DEFINER abaixo.

-- ---------------------------------------------------------------------------
-- Extensão trigram (similaridade / erro de digitação)
-- ---------------------------------------------------------------------------
-- No Supabase a extensão pode já existir no schema `extensions`; nesse caso o
-- IF NOT EXISTS é no-op e as RPCs/índices abaixo incluem `extensions` no
-- search_path. Em Postgres puro ela é criada em `public`.
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;

-- ---------------------------------------------------------------------------
-- Normalização de texto: minúsculas, sem acento, só [a-z0-9 ] colapsado.
-- É o `lower(...)` dos índices + remoção de acento (translate, como no slug
-- da 0007): índice e consulta usam a MESMA expressão para o GIN ser usado e
-- "acucar" encontrar "Açúcar". IMMUTABLE para poder entrar em índice.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.search_normalize(_value text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT trim(regexp_replace(
    lower(translate(coalesce(_value, ''),
      'áàâãäéèêëíìîïóòôõöúùûüçñÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ',
      'aaaaaeeeeiiiiooooouuuucnaaaaaeeeeiiiiooooouuuucn')),
    '[^a-z0-9]+', ' ', 'g'))
$$;
-- Função pura de texto, sem acesso a dados. EXECUTE liberado porque ela entra
-- em expressão de índice: quem insere/edita produto (admin) precisa executá-la
-- para o índice ser mantido.
REVOKE ALL ON FUNCTION public.search_normalize(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.search_normalize(text)
  TO anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Sinônimos e termos buscados (sem leitura direta; só via RPC)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.search_synonyms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  term text NOT NULL CHECK (char_length(term) BETWEEN 2 AND 80),
  expansion text NOT NULL CHECK (char_length(expansion) BETWEEN 2 AND 80),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS search_synonyms_term_expansion_key
  ON public.search_synonyms (term, expansion);

CREATE TABLE IF NOT EXISTS public.search_terms (
  term text PRIMARY KEY CHECK (char_length(term) BETWEEN 2 AND 80),
  "count" bigint NOT NULL DEFAULT 1 CHECK ("count" >= 0),
  last_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS search_terms_popular_idx
  ON public.search_terms ("count" DESC, last_at DESC);

ALTER TABLE public.search_synonyms ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.search_terms ENABLE ROW LEVEL SECURITY;
-- Sem policy de propósito: RLS ligada + grant revogado = nenhuma leitura/
-- escrita direta via PostgREST. Gestão de sinônimos é por migration/SQL do
-- operador (service_role), leitura pública só pelas RPCs SECURITY DEFINER.
REVOKE ALL ON TABLE public.search_synonyms, public.search_terms
  FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.search_synonyms, public.search_terms TO service_role;

-- Seeds genéricos (termo e expansão já normalizados: minúsculo, sem acento).
INSERT INTO public.search_synonyms (term, expansion) VALUES
  ('coca', 'refrigerante'),
  ('refri', 'refrigerante'),
  ('refrigerante', 'refri'),
  ('bolacha', 'biscoito'),
  ('biscoito', 'bolacha'),
  ('aipim', 'mandioca'),
  ('mandioca', 'aipim')
ON CONFLICT (term, expansion) DO NOTHING;

-- ---------------------------------------------------------------------------
-- Índices de busca em products (só ativos: é o que a vitrine enxerga)
-- ---------------------------------------------------------------------------
-- DO block para o opclass gin_trgm_ops resolver mesmo se o pg_trgm estiver
-- no schema `extensions` (search_path local da transação).
DO $$
BEGIN
  PERFORM set_config('search_path', 'public, extensions', true);
  EXECUTE 'CREATE INDEX IF NOT EXISTS products_search_name_trgm_idx
    ON public.products USING gin (public.search_normalize(name) gin_trgm_ops)
    WHERE active AND status = ''active''';
  EXECUTE 'CREATE INDEX IF NOT EXISTS products_search_brand_trgm_idx
    ON public.products USING gin (public.search_normalize(brand) gin_trgm_ops)
    WHERE active AND status = ''active''';
  EXECUTE 'CREATE INDEX IF NOT EXISTS products_search_sku_trgm_idx
    ON public.products USING gin (public.search_normalize(coalesce(sku, '''')) gin_trgm_ops)
    WHERE active AND status = ''active''';
  EXECUTE 'CREATE INDEX IF NOT EXISTS products_search_ean_trgm_idx
    ON public.products USING gin (public.search_normalize(coalesce(ean, '''')) gin_trgm_ops)
    WHERE active AND status = ''active''';
  EXECUTE 'CREATE INDEX IF NOT EXISTS products_search_category_trgm_idx
    ON public.products USING gin (public.search_normalize(category_slug) gin_trgm_ops)
    WHERE active AND status = ''active''';
  EXECUTE 'CREATE INDEX IF NOT EXISTS products_search_subcategory_trgm_idx
    ON public.products USING gin (public.search_normalize(coalesce(subcategory, '''')) gin_trgm_ops)
    WHERE active AND status = ''active''';
  -- FTS português (radical/plural) sobre nome + marca + subcategoria,
  -- normalizado para casar com a consulta sem acento.
  EXECUTE 'CREATE INDEX IF NOT EXISTS products_search_fts_idx
    ON public.products USING gin (
      to_tsvector(''portuguese'',
        public.search_normalize(name || '' '' || brand || '' '' || coalesce(subcategory, '''')))
    )
    WHERE active AND status = ''active''';
END $$;

-- ---------------------------------------------------------------------------
-- search_products: página de produtos (colunas do select Fase 17 do catálogo)
-- + popularity (unidades vendidas em 30 dias, pedidos não cancelados)
-- + total_count (janela, para paginar sem segunda consulta).
-- Só produtos active + status='active'. Ordenações: relevance (padrão),
-- price-asc/price, price-desc, name, popularity, discount.
-- ---------------------------------------------------------------------------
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
  volume_unit text, external_id text, popularity bigint, total_count bigint
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, extensions
AS $$
  WITH params AS (
    SELECT
      public.search_normalize(coalesce(_q, '')) AS q,
      least(greatest(coalesce(_limit, 24), 1), 60) AS page_limit,
      greatest(coalesce(_offset, 0), 0) AS page_offset,
      coalesce(nullif(_sort, ''), 'relevance') AS sort_key
  ),
  tokens AS (
    SELECT coalesce(array_agg(t), '{}'::text[]) AS token_list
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
    SELECT coalesce(array_agg(DISTINCT t), '{}'::text[]) AS token_list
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
  filtered AS (
    SELECT
      p.*,
      coalesce(pop.qty, 0) AS popularity_value,
      CASE WHEN par.q = '' THEN 0 ELSE
          (CASE WHEN upper(coalesce(p.sku, '')) = upper(par.q)
                  OR coalesce(p.ean, '') = par.q THEN 100 ELSE 0 END)
        + (CASE WHEN public.search_normalize(p.name) = par.q THEN 50
                WHEN public.search_normalize(p.name) LIKE par.q || '%' THEN 20
                WHEN public.search_normalize(p.name) LIKE '%' || par.q || '%' THEN 10
                ELSE 0 END)
        + (CASE WHEN public.search_normalize(p.brand) LIKE '%' || par.q || '%'
                THEN 5 ELSE 0 END)
        + (CASE WHEN public.search_normalize(coalesce(p.subcategory, ''))
                       LIKE '%' || par.q || '%'
                  OR public.search_normalize(p.category_slug) LIKE '%' || par.q || '%'
                THEN 3 ELSE 0 END)
        + greatest(similarity(public.search_normalize(p.name), par.q),
                   word_similarity(par.q, public.search_normalize(p.name))) * 10
        + CASE WHEN tsq.query IS NULL THEN 0
               ELSE ts_rank(
                      to_tsvector('portuguese',
                        public.search_normalize(
                          p.name || ' ' || p.brand || ' ' || coalesce(p.subcategory, ''))),
                      tsq.query) * 5
          END
      END
      -- Desempate suave por vendas reais (nunca passa um acerto de texto).
      + least(coalesce(pop.qty, 0), 100)::numeric / 100 AS score
    FROM public.products p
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
      AND (NOT coalesce(_available, false) OR p.stock IS NULL OR p.stock > 0)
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
        -- Todas as palavras digitadas aparecem em algum campo buscável.
        OR (SELECT bool_and(
              public.search_normalize(p.name) LIKE '%' || t || '%'
              OR public.search_normalize(p.brand) LIKE '%' || t || '%'
              OR public.search_normalize(coalesce(p.sku, '')) LIKE '%' || t || '%'
              OR public.search_normalize(coalesce(p.ean, '')) LIKE '%' || t || '%'
              OR public.search_normalize(p.category_slug) LIKE '%' || t || '%'
              OR public.search_normalize(coalesce(p.subcategory, '')) LIKE '%' || t || '%'
            ) FROM unnest(tk.token_list) AS t)
        -- Ou todas as palavras da expansão de sinônimo (ex.: coca → refrigerante).
        OR (cardinality(et.token_list) > 0 AND (SELECT bool_and(
              public.search_normalize(p.name) LIKE '%' || t || '%'
              OR public.search_normalize(p.brand) LIKE '%' || t || '%'
              OR public.search_normalize(coalesce(p.sku, '')) LIKE '%' || t || '%'
              OR public.search_normalize(coalesce(p.ean, '')) LIKE '%' || t || '%'
              OR public.search_normalize(p.category_slug) LIKE '%' || t || '%'
              OR public.search_normalize(coalesce(p.subcategory, '')) LIKE '%' || t || '%'
            ) FROM unnest(et.token_list) AS t))
        -- Ou FTS português (radical/plural: "refrigerantes" acha "refrigerante").
        OR (tsq.query IS NOT NULL
            AND to_tsvector('portuguese',
                  public.search_normalize(
                    p.name || ' ' || p.brand || ' ' || coalesce(p.subcategory, '')))
                @@ tsq.query)
        -- Ou trigram (erro de digitação); os operadores usam o índice GIN.
        OR public.search_normalize(p.name) % par.q
        OR par.q <% public.search_normalize(p.name)
        OR public.search_normalize(p.brand) % par.q
      )
  )
  SELECT
    f.id, f.name, f.brand, f.category_slug, f.price, f.old_price, f.unit,
    f.emoji, f.image_url, f.gluten_free, f.lactose_free, f.vegan, f.organic,
    f.high_protein, f.stock, f.slug, f.images, f.manufacturer, f.subcategory,
    f.short_description, f.description, f.net_content, f.pack_qty,
    f.ingredients, f.nutrition, f.allergens, f.origin, f.storage_info,
    f.notes, f.related_ids, f.store_id, f.category_name, f.sku, f.ean,
    f.sale_mode, f.price_per_kg, f.min_increment_grams, f.default_grams,
    f.weight_tolerance_percent, f.weight_value, f.weight_unit, f.volume_value,
    f.volume_unit, f.external_id, f.popularity_value AS popularity,
    count(*) OVER () AS total_count
  FROM filtered f
  CROSS JOIN params par
  ORDER BY
    CASE WHEN par.sort_key IN ('price-asc', 'price') THEN f.price END ASC,
    CASE WHEN par.sort_key = 'price-desc' THEN f.price END DESC,
    CASE WHEN par.sort_key = 'name' THEN public.search_normalize(f.name) END ASC,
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
$$;

-- ---------------------------------------------------------------------------
-- record_search_term: conta o termo normalizado (2–80, sem PII).
-- Retorna false (sem erro) para termo inválido/recusado.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.record_search_term(_term text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  _normalized text := public.search_normalize(_term);
BEGIN
  IF _term IS NULL OR _term LIKE '%@%' OR _term ~ '[0-9]{8,}' THEN
    RETURN false;
  END IF;
  IF char_length(_normalized) < 2 OR char_length(_normalized) > 80 THEN
    RETURN false;
  END IF;
  INSERT INTO public.search_terms (term, "count", last_at)
  VALUES (_normalized, 1, now())
  ON CONFLICT (term) DO UPDATE
    SET "count" = search_terms."count" + 1,
        last_at = now();
  RETURN true;
END
$$;

-- ---------------------------------------------------------------------------
-- popular_search_terms: mais buscados recentes (90 dias), só o agregado.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.popular_search_terms(_limit integer DEFAULT 8)
RETURNS TABLE (term text, count bigint)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, extensions
AS $$
  SELECT st.term, st."count"
  FROM public.search_terms st
  WHERE st.last_at >= now() - interval '90 days'
  ORDER BY st."count" DESC, st.last_at DESC, st.term ASC
  LIMIT least(greatest(coalesce(_limit, 8), 1), 24)
$$;

-- ---------------------------------------------------------------------------
-- Grants: só EXECUTE nas 3 RPCs (tabelas seguem sem acesso direto).
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.search_products(
  text, text[], text[], text[], text[], numeric, numeric, boolean, boolean,
  text[], text, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.search_products(
  text, text[], text[], text[], text[], numeric, numeric, boolean, boolean,
  text[], text, integer, integer) TO anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.record_search_term(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_search_term(text)
  TO anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.popular_search_terms(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.popular_search_terms(integer)
  TO anon, authenticated, service_role;
