ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS slug text,
  ADD COLUMN IF NOT EXISTS sku text,
  ADD COLUMN IF NOT EXISTS ean text,
  ADD COLUMN IF NOT EXISTS manufacturer text,
  ADD COLUMN IF NOT EXISTS subcategory text,
  ADD COLUMN IF NOT EXISTS short_description text,
  ADD COLUMN IF NOT EXISTS description text,
  ADD COLUMN IF NOT EXISTS net_content text,
  ADD COLUMN IF NOT EXISTS pack_qty integer,
  ADD COLUMN IF NOT EXISTS min_stock integer,
  ADD COLUMN IF NOT EXISTS ingredients text,
  ADD COLUMN IF NOT EXISTS nutrition text,
  ADD COLUMN IF NOT EXISTS allergens text,
  ADD COLUMN IF NOT EXISTS origin text,
  ADD COLUMN IF NOT EXISTS storage_info text,
  ADD COLUMN IF NOT EXISTS notes text,
  ADD COLUMN IF NOT EXISTS images text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS related_ids text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active';

UPDATE public.products SET status = CASE WHEN active THEN 'active' ELSE 'inactive' END;
UPDATE public.products SET slug = trim(both '-' from regexp_replace(lower(translate(name,
  'áàâãäéèêëíìîïóòôõöúùûüçñÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ',
  'aaaaaeeeeiiiiooooouuuucnaaaaaeeeeiiiiooooouuuucn')), '[^a-z0-9]+', '-', 'g')) || '-' || id
WHERE slug IS NULL;
UPDATE public.products SET images = ARRAY[image_url] WHERE image_url IS NOT NULL AND cardinality(images) = 0;

ALTER TABLE public.products
  ADD CONSTRAINT products_status_check CHECK (status IN ('active','inactive','archived')),
  ADD CONSTRAINT products_images_max CHECK (cardinality(images) <= 5),
  ADD CONSTRAINT products_slug_format CHECK (slug IS NULL OR slug ~ '^[a-z0-9-]{1,120}$'),
  ADD CONSTRAINT products_ean_format CHECK (ean IS NULL OR ean ~ '^[0-9]{8,14}$'),
  ADD CONSTRAINT products_pack_qty_pos CHECK (pack_qty IS NULL OR pack_qty > 0),
  ADD CONSTRAINT products_min_stock_pos CHECK (min_stock IS NULL OR min_stock >= 0);
CREATE UNIQUE INDEX IF NOT EXISTS products_slug_key ON public.products (slug);
CREATE UNIQUE INDEX IF NOT EXISTS products_sku_key ON public.products (sku) WHERE sku IS NOT NULL;

CREATE OR REPLACE FUNCTION public.sync_product_status()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.status IS DISTINCT FROM OLD.status THEN
    NEW.active := NEW.status = 'active';
  ELSIF TG_OP = 'UPDATE' AND NEW.active IS DISTINCT FROM OLD.active THEN
    NEW.status := CASE WHEN NEW.active THEN 'active' ELSE 'inactive' END;
  ELSE
    NEW.active := NEW.status = 'active';
  END IF;
  -- foto principal acompanha a primeira da galeria
  IF cardinality(NEW.images) > 0 THEN NEW.image_url := NEW.images[1];
  ELSIF TG_OP = 'UPDATE' AND NEW.images IS DISTINCT FROM OLD.images THEN NEW.image_url := NULL;
  END IF;
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION public.sync_product_status() FROM public, anon, authenticated;
CREATE TRIGGER products_sync_status BEFORE INSERT OR UPDATE ON public.products
  FOR EACH ROW EXECUTE FUNCTION public.sync_product_status();

CREATE TABLE public.product_costs (
  product_id text PRIMARY KEY REFERENCES public.products(id) ON DELETE CASCADE,
  cost_price numeric NOT NULL CHECK (cost_price >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.product_costs TO authenticated;
GRANT ALL ON public.product_costs TO service_role;
ALTER TABLE public.product_costs ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Admins manage costs" ON public.product_costs FOR ALL TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')))
  WITH CHECK ((select public.has_role((select auth.uid()), 'admin')));