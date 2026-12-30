-- Fase 37 — SEO, performance, escalabilidade e acessibilidade (backend).
-- Só índices de leitura pública + duas RPCs agregadas (facetas/contagens).
-- Nenhum dado novo, nenhuma escrita, nenhum custo/preço exposto além do
-- catálogo público já legível por anon (active + status='active').

-- Página do produto por slug (SSR) e sitemap por updated_at.
CREATE INDEX IF NOT EXISTS products_slug_active_idx
  ON public.products (slug)
  WHERE active AND status = 'active' AND slug IS NOT NULL;
CREATE INDEX IF NOT EXISTS products_updated_active_idx
  ON public.products (updated_at DESC)
  WHERE active AND status = 'active';

-- Categoria paginada (ordenação estável) e ofertas/destaques do root leve.
CREATE INDEX IF NOT EXISTS products_category_page_idx
  ON public.products (category_slug, id)
  WHERE active AND status = 'active';
CREATE INDEX IF NOT EXISTS products_offers_idx
  ON public.products (old_price DESC)
  WHERE active AND status = 'active' AND old_price IS NOT NULL;

-- Facetas de filtro (marca/subcategoria/unidade) sem varrer produtos no app.
CREATE INDEX IF NOT EXISTS products_brand_active_idx
  ON public.products (brand) WHERE active AND status = 'active';
CREATE INDEX IF NOT EXISTS products_subcategory_active_idx
  ON public.products (subcategory) WHERE active AND status = 'active' AND subcategory IS NOT NULL;

-- Contagem real de produtos ativos por categoria: {slug: total}.
CREATE OR REPLACE FUNCTION public.catalog_category_counts()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT coalesce(jsonb_object_agg(category_slug, total), '{}'::jsonb)
  FROM (
    SELECT category_slug, count(*)::int AS total
    FROM public.products
    WHERE active AND status = 'active'
    GROUP BY category_slug
  ) counts
$$;
REVOKE ALL ON FUNCTION public.catalog_category_counts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.catalog_category_counts() TO anon, authenticated, service_role;

-- Facetas distintas do catálogo ativo: {brands:[], subcats:[], units:[]}.
CREATE OR REPLACE FUNCTION public.catalog_facets()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT jsonb_build_object(
    'brands', coalesce((
      SELECT jsonb_agg(brand ORDER BY brand) FROM (
        SELECT DISTINCT brand FROM public.products
        WHERE active AND status = 'active' AND btrim(brand) <> ''
      ) b), '[]'::jsonb),
    'subcats', coalesce((
      SELECT jsonb_agg(subcategory ORDER BY subcategory) FROM (
        SELECT DISTINCT subcategory FROM public.products
        WHERE active AND status = 'active'
          AND subcategory IS NOT NULL AND btrim(subcategory) <> ''
      ) s), '[]'::jsonb),
    'units', coalesce((
      SELECT jsonb_agg(unit ORDER BY unit) FROM (
        SELECT DISTINCT unit FROM public.products
        WHERE active AND status = 'active' AND btrim(unit) <> ''
      ) u), '[]'::jsonb)
  )
$$;
REVOKE ALL ON FUNCTION public.catalog_facets() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.catalog_facets() TO anon, authenticated, service_role;
