-- Fase 18 (frente B) — Media center: biblioteca de imagens do painel.
--
-- Incremental e não destrutiva: cria media_assets (metadados dos arquivos do
-- bucket 'product-images') e media_links (associação genérica mídia ↔
-- produto/departamento/banner/receita), endurece o bucket e as policies de
-- storage e impede apagar mídia em uso.
--
-- Colunas reais de imagem hoje (verificadas nas migrations 0000–0008):
--   * products.image_url + products.images (text[], máx. 5; trigger da 0007
--     mantém image_url = images[1]);
--   * product_variants.image_url (0008);
--   * stores.logo_url (0008).
-- categories NÃO tem coluna de imagem e não existem tabelas de banners nem
-- de receitas: para esses três, media_links é o único registro da associação
-- (entity_id é o slug/id que a frente de UI usa; sem FK de propósito).
--
-- O upload atual do painel grava URL assinada (signed URL) em
-- products.images/image_url, não o path puro. Por isso o guard de uso casa o
-- trecho '/product-images/<path>' dentro da URL (serve para URL pública e
-- assinada), além do path exato.
--
-- Metadados (media_assets) são SÓ do admin: o arquivo em si é público pelo
-- bucket, mas filename/alt/dimensões/quem enviou não vazam para anon.
-- media_links tem leitura pública (só media_id ↔ entidade; sem path/alt, que
-- continuam admin-only) e escrita só admin.
--
-- ATENÇÃO AO DEPLOY: aplicar somente em ambiente explicitamente identificado,
-- após backup lógico com restore provado e homologação (mesma regra da 0008).
-- Esta migration NÃO foi aplicada em nenhum ambiente pela frente B.

-- ---------------------------------------------------------------------------
-- media_assets: metadados de um arquivo do bucket
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.media_assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid REFERENCES public.stores(id) ON DELETE SET NULL,
  bucket text NOT NULL DEFAULT 'product-images'
    CHECK (bucket = 'product-images'),
  path text NOT NULL
    CHECK (char_length(path) BETWEEN 1 AND 500)
    CHECK (path ~ '^[A-Za-z0-9][A-Za-z0-9._/-]*$')
    CHECK (path !~ '\.\.')
    CHECK (path ~* '\.(jpe?g|png|webp|gif|avif)$'),
  filename text NOT NULL CHECK (char_length(filename) BETWEEN 1 AND 255),
  mime text NOT NULL
    CHECK (mime IN ('image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif')),
  size_bytes bigint NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 8388608),
  width integer CHECK (width IS NULL OR width BETWEEN 1 AND 20000),
  height integer CHECK (height IS NULL OR height BETWEEN 1 AND 20000),
  alt_text text CHECK (alt_text IS NULL OR char_length(alt_text) <= 300),
  -- Variantes derivadas (ex.: {"thumb": {"path": "...", "width": 320}}).
  variants jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(variants) = 'object'),
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL DEFAULT auth.uid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- Extensão do path e mime precisam concordar (sem svg, sem disfarce).
  CONSTRAINT media_assets_mime_ext_check CHECK (
    (mime = 'image/jpeg' AND path ~* '\.jpe?g$')
    OR (mime = 'image/png' AND path ~* '\.png$')
    OR (mime = 'image/webp' AND path ~* '\.webp$')
    OR (mime = 'image/gif' AND path ~* '\.gif$')
    OR (mime = 'image/avif' AND path ~* '\.avif$')
  ),
  CONSTRAINT media_assets_bucket_path_key UNIQUE (bucket, path)
);
CREATE INDEX IF NOT EXISTS media_assets_store_created_idx
  ON public.media_assets (store_id, created_at DESC);
CREATE INDEX IF NOT EXISTS media_assets_created_idx
  ON public.media_assets (created_at DESC);

-- Grants mínimos: anon não tem acesso nenhum aos metadados.
REVOKE ALL ON public.media_assets FROM anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.media_assets TO authenticated;
GRANT ALL ON public.media_assets TO service_role;
ALTER TABLE public.media_assets ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Mídias: admin lê" ON public.media_assets;
CREATE POLICY "Mídias: admin lê" ON public.media_assets
  FOR SELECT TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')));
DROP POLICY IF EXISTS "Mídias: admin cria" ON public.media_assets;
CREATE POLICY "Mídias: admin cria" ON public.media_assets
  FOR INSERT TO authenticated
  WITH CHECK ((select public.has_role((select auth.uid()), 'admin')));
DROP POLICY IF EXISTS "Mídias: admin edita" ON public.media_assets;
CREATE POLICY "Mídias: admin edita" ON public.media_assets
  FOR UPDATE TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')))
  WITH CHECK ((select public.has_role((select auth.uid()), 'admin')));
DROP POLICY IF EXISTS "Mídias: admin apaga" ON public.media_assets;
CREATE POLICY "Mídias: admin apaga" ON public.media_assets
  FOR DELETE TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')));

-- bucket/path são a identidade do arquivo: imutáveis após o registro (trocar
-- o path quebraria links e o guard de uso). updated_at acompanha a edição.
CREATE OR REPLACE FUNCTION public.guard_media_asset_update()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF NEW.bucket IS DISTINCT FROM OLD.bucket OR NEW.path IS DISTINCT FROM OLD.path THEN
    RAISE EXCEPTION 'media_path_immutable';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION public.guard_media_asset_update() FROM public, anon, authenticated;
DROP TRIGGER IF EXISTS media_assets_guard_update ON public.media_assets;
CREATE TRIGGER media_assets_guard_update BEFORE UPDATE ON public.media_assets
  FOR EACH ROW EXECUTE FUNCTION public.guard_media_asset_update();

-- ---------------------------------------------------------------------------
-- media_links: associação genérica mídia ↔ entidade
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.media_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- RESTRICT: mídia associada não some por baixo do link (o guard abaixo dá
  -- o erro claro antes; a FK é a rede de segurança).
  media_id uuid NOT NULL REFERENCES public.media_assets(id) ON DELETE RESTRICT,
  entity_type text NOT NULL
    CHECK (entity_type IN ('product', 'category', 'banner', 'recipe')),
  entity_id text NOT NULL
    CHECK (entity_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$'),
  role text NOT NULL DEFAULT 'secondary' CHECK (role IN ('main', 'secondary')),
  sort_order integer NOT NULL DEFAULT 0 CHECK (sort_order BETWEEN 0 AND 9999),
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL DEFAULT auth.uid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT media_links_unique_role UNIQUE (media_id, entity_type, entity_id, role)
);
-- Uma foto principal por entidade.
CREATE UNIQUE INDEX IF NOT EXISTS media_links_one_main_idx
  ON public.media_links (entity_type, entity_id) WHERE role = 'main';
CREATE INDEX IF NOT EXISTS media_links_entity_idx
  ON public.media_links (entity_type, entity_id, sort_order, created_at);
CREATE INDEX IF NOT EXISTS media_links_media_idx
  ON public.media_links (media_id);

GRANT SELECT ON public.media_links TO anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.media_links TO authenticated;
GRANT ALL ON public.media_links TO service_role;
ALTER TABLE public.media_links ENABLE ROW LEVEL SECURITY;
-- Público lê os links (media_id ↔ entidade); path/alt seguem admin-only em
-- media_assets, então a vitrine continua usando products.image_url/images.
DROP POLICY IF EXISTS "Links de mídia: leitura pública" ON public.media_links;
CREATE POLICY "Links de mídia: leitura pública" ON public.media_links
  FOR SELECT TO anon, authenticated USING (true);
DROP POLICY IF EXISTS "Links de mídia: admin cria" ON public.media_links;
CREATE POLICY "Links de mídia: admin cria" ON public.media_links
  FOR INSERT TO authenticated
  WITH CHECK ((select public.has_role((select auth.uid()), 'admin')));
DROP POLICY IF EXISTS "Links de mídia: admin edita" ON public.media_links;
CREATE POLICY "Links de mídia: admin edita" ON public.media_links
  FOR UPDATE TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')))
  WITH CHECK ((select public.has_role((select auth.uid()), 'admin')));
DROP POLICY IF EXISTS "Links de mídia: admin apaga" ON public.media_links;
CREATE POLICY "Links de mídia: admin apaga" ON public.media_links
  FOR DELETE TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')));
DROP TRIGGER IF EXISTS media_links_updated_at ON public.media_links;
CREATE TRIGGER media_links_updated_at BEFORE UPDATE ON public.media_links
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ---------------------------------------------------------------------------
-- Uso da mídia: onde o arquivo está referenciado hoje.
-- Casa '/<bucket>/<path>' dentro de URLs públicas/assinadas e o path exato.
-- SECURITY DEFINER para enxergar também produto inativo/loja inativa (RLS de
-- leitura pública esconderia); a RPC exige admin, o trigger não é chamável.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.media_usage(_media_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  asset public.media_assets;
  needle text;
BEGIN
  IF NOT public.has_role(auth.uid(), 'admin') THEN RAISE EXCEPTION 'forbidden'; END IF;
  SELECT * INTO asset FROM public.media_assets WHERE id = _media_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'media_not_found'; END IF;
  needle := '/' || asset.bucket || '/' || asset.path;
  RETURN jsonb_build_object(
    'media_id', asset.id,
    'bucket', asset.bucket,
    'path', asset.path,
    'links', (SELECT coalesce(jsonb_agg(jsonb_build_object(
                'id', l.id, 'entity_type', l.entity_type,
                'entity_id', l.entity_id, 'role', l.role)
                ORDER BY l.entity_type, l.entity_id), '[]'::jsonb)
              FROM public.media_links l WHERE l.media_id = asset.id),
    'products', (SELECT coalesce(jsonb_agg(p.id ORDER BY p.id), '[]'::jsonb)
                 FROM public.products p
                 WHERE p.image_url = asset.path
                    OR position(needle in coalesce(p.image_url, '')) > 0
                    OR EXISTS (SELECT 1 FROM unnest(p.images) AS u
                               WHERE u = asset.path OR position(needle in u) > 0)),
    'variants', (SELECT coalesce(jsonb_agg(v.id ORDER BY v.id), '[]'::jsonb)
                 FROM public.product_variants v
                 WHERE v.image_url = asset.path
                    OR position(needle in coalesce(v.image_url, '')) > 0),
    'stores', (SELECT coalesce(jsonb_agg(s.id ORDER BY s.id), '[]'::jsonb)
               FROM public.stores s
               WHERE s.logo_url = asset.path
                  OR position(needle in coalesce(s.logo_url, '')) > 0)
  );
END $$;
REVOKE EXECUTE ON FUNCTION public.media_usage(uuid) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.media_usage(uuid) TO authenticated, service_role;

-- Guard de exclusão: mídia em uso (link ou URL em produto/variação/loja) não
-- pode ser apagada — primeiro desassocia/remove a foto, depois apaga.
CREATE OR REPLACE FUNCTION public.guard_media_asset_delete()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  needle text;
BEGIN
  needle := '/' || OLD.bucket || '/' || OLD.path;
  IF EXISTS (SELECT 1 FROM public.media_links WHERE media_id = OLD.id)
     OR EXISTS (SELECT 1 FROM public.products p
                WHERE p.image_url = OLD.path
                   OR position(needle in coalesce(p.image_url, '')) > 0
                   OR EXISTS (SELECT 1 FROM unnest(p.images) AS u
                              WHERE u = OLD.path OR position(needle in u) > 0))
     OR EXISTS (SELECT 1 FROM public.product_variants v
                WHERE v.image_url = OLD.path
                   OR position(needle in coalesce(v.image_url, '')) > 0)
     OR EXISTS (SELECT 1 FROM public.stores s
                WHERE s.logo_url = OLD.path
                   OR position(needle in coalesce(s.logo_url, '')) > 0)
  THEN
    RAISE EXCEPTION 'media_in_use';
  END IF;
  RETURN OLD;
END $$;
REVOKE EXECUTE ON FUNCTION public.guard_media_asset_delete() FROM public, anon, authenticated;
DROP TRIGGER IF EXISTS media_assets_guard_delete ON public.media_assets;
CREATE TRIGGER media_assets_guard_delete BEFORE DELETE ON public.media_assets
  FOR EACH ROW EXECUTE FUNCTION public.guard_media_asset_delete();

-- ---------------------------------------------------------------------------
-- Bucket product-images: público, teto de 8 MB, só imagem raster (sem svg).
-- O mime é imposto pelo próprio storage via allowed_mime_types; a policy
-- abaixo impõe a extensão do nome — os dois precisam concordar na prática
-- porque registerMedia (servidor) valida extensão × mime antes de registrar.
-- ---------------------------------------------------------------------------
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'product-images', 'product-images', true, 8388608,
  ARRAY['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif']
)
ON CONFLICT (id) DO UPDATE SET
  public = true,
  file_size_limit = 8388608,
  allowed_mime_types = ARRAY['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif'];

-- Policies antigas (0002/0005/0006) são permissivas e combinam com OR:
-- sem removê-las, a restrição de extensão abaixo seria contornável.
DROP POLICY IF EXISTS "Fotos produtos: leitura pública" ON storage.objects;
DROP POLICY IF EXISTS "Fotos produtos: admin envia" ON storage.objects;
DROP POLICY IF EXISTS "Fotos produtos: admin edita" ON storage.objects;
DROP POLICY IF EXISTS "Fotos produtos: admin apaga" ON storage.objects;
DROP POLICY IF EXISTS "Admins upload product images" ON storage.objects;
DROP POLICY IF EXISTS "Admins update product images" ON storage.objects;
DROP POLICY IF EXISTS "Admins delete product images" ON storage.objects;
DROP POLICY IF EXISTS "Admins read product images" ON storage.objects;

-- Leitura pública do bucket (arquivo de vitrine). Nota: SELECT também permite
-- listar nomes via API; é o comportamento que já existia desde a 0002.
DROP POLICY IF EXISTS "Mídias: leitura pública do bucket" ON storage.objects;
CREATE POLICY "Mídias: leitura pública do bucket" ON storage.objects
  FOR SELECT TO anon, authenticated
  USING (bucket_id = 'product-images');

-- Escrita só admin e só com extensão de imagem permitida (sem svg).
DROP POLICY IF EXISTS "Mídias: admin envia" ON storage.objects;
CREATE POLICY "Mídias: admin envia" ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'product-images'
    AND (select public.has_role((select auth.uid()), 'admin'))
    AND name ~* '\.(jpe?g|png|webp|gif|avif)$'
    AND name !~ '\.\.'
  );
DROP POLICY IF EXISTS "Mídias: admin edita" ON storage.objects;
CREATE POLICY "Mídias: admin edita" ON storage.objects
  FOR UPDATE TO authenticated
  USING (
    bucket_id = 'product-images'
    AND (select public.has_role((select auth.uid()), 'admin'))
  )
  WITH CHECK (
    bucket_id = 'product-images'
    AND (select public.has_role((select auth.uid()), 'admin'))
    AND name ~* '\.(jpe?g|png|webp|gif|avif)$'
    AND name !~ '\.\.'
  );
-- Apagar não exige extensão permitida: o admin precisa conseguir limpar
-- arquivo legado fora do padrão (ex.: svg antigo) do próprio bucket.
DROP POLICY IF EXISTS "Mídias: admin apaga" ON storage.objects;
CREATE POLICY "Mídias: admin apaga" ON storage.objects
  FOR DELETE TO authenticated
  USING (
    bucket_id = 'product-images'
    AND (select public.has_role((select auth.uid()), 'admin'))
  );

COMMENT ON TABLE public.media_assets IS 'Fase 18 media center: metadados (só admin) dos arquivos do bucket product-images. bucket/path imutáveis; exclusão bloqueada se em uso.';
COMMENT ON TABLE public.media_links IS 'Fase 18 media center: associação mídia ↔ product/category/banner/recipe (entity_id sem FK; banners/receitas/departamento não têm coluna/tabela de imagem). Leitura pública, escrita admin.';
COMMENT ON FUNCTION public.media_usage(uuid) IS 'Fase 18: onde a mídia está em uso (links, products.image_url/images, product_variants.image_url, stores.logo_url). Só admin.';
