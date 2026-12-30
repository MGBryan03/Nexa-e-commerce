import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MEDIA_MAX_BYTES, MEDIA_MIME_TYPES } from "./media-schemas";

/**
 * Fase 18 (frente B) — contrato da migration 0009 e das server functions do
 * media center, sem backend: lê o SQL e o código como texto (mesmo padrão de
 * loyalty-rules.test.ts). O que só o banco aplicado prova (RLS de verdade,
 * trigger disparando, policy de storage) fica para a homologação.
 */

const sql = readFileSync("drizzle/migrations/0009_fase18_media_center.sql", "utf8");
const functions = readFileSync("src/lib/media.functions.ts", "utf8");
const types = readFileSync("src/integrations/supabase/types.ts", "utf8");

describe("Fase 18 — migration 0009: tabelas e RLS", () => {
  it("media_assets com bucket padrão, path único e mime/extensão coerentes", () => {
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS public.media_assets");
    expect(sql).toContain("store_id uuid REFERENCES public.stores(id) ON DELETE SET NULL");
    expect(sql).toContain("bucket text NOT NULL DEFAULT 'product-images'");
    expect(sql).toContain("CONSTRAINT media_assets_bucket_path_key UNIQUE (bucket, path)");
    expect(sql).toContain("media_assets_mime_ext_check");
    expect(sql).toContain(`size_bytes <= ${MEDIA_MAX_BYTES}`);
    for (const mime of MEDIA_MIME_TYPES) expect(sql).toContain(`'${mime}'`);
    expect(sql).not.toContain("image/svg");
  });

  it("metadados só admin: sem grant para anon, policies por operação", () => {
    expect(sql).toContain("REVOKE ALL ON public.media_assets FROM anon");
    expect(sql).not.toMatch(/GRANT[^;]*ON public\.media_assets TO anon/);
    for (const op of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
      expect(sql).toMatch(
        new RegExp(
          `CREATE POLICY "Mídias: admin [^"]+" ON public\\.media_assets\\s+FOR ${op} TO authenticated`,
        ),
      );
    }
    expect(sql).toContain("ALTER TABLE public.media_assets ENABLE ROW LEVEL SECURITY");
  });

  it("media_links genérica, um main por entidade, leitura pública e escrita admin", () => {
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS public.media_links");
    expect(sql).toContain("entity_type IN ('product', 'category', 'banner', 'recipe')");
    expect(sql).toContain("role IN ('main', 'secondary')");
    expect(sql).toContain("REFERENCES public.media_assets(id) ON DELETE RESTRICT");
    expect(sql).toContain("media_links_one_main_idx");
    expect(sql).toContain("WHERE role = 'main'");
    expect(sql).toContain("UNIQUE (media_id, entity_type, entity_id, role)");
    expect(sql).toContain("GRANT SELECT ON public.media_links TO anon");
    expect(sql).toMatch(
      /CREATE POLICY "Links de mídia: leitura pública"[^;]*FOR SELECT TO anon, authenticated/,
    );
    expect(sql).not.toMatch(/GRANT (INSERT|UPDATE|DELETE)[^;]*ON public\.media_links TO anon/);
  });

  it("bucket/path imutáveis após o registro", () => {
    expect(sql).toContain("media_path_immutable");
    expect(sql).toContain("CREATE TRIGGER media_assets_guard_update BEFORE UPDATE");
  });
});

describe("Fase 18 — mídia em uso não apaga", () => {
  it("guard cobre links e as colunas reais de imagem (produto, variação, logo)", () => {
    expect(sql).toContain("CREATE TRIGGER media_assets_guard_delete BEFORE DELETE");
    expect(sql).toContain("RAISE EXCEPTION 'media_in_use'");
    // products.image_url + products.images (0002/0007), variantes (0008), logo (0008)
    expect(sql).toContain("unnest(p.images)");
    expect(sql).toContain("public.product_variants");
    expect(sql).toContain("s.logo_url");
    expect(sql).toContain("public.media_links WHERE media_id = OLD.id");
    // URL assinada/pública: casa '/<bucket>/<path>' dentro da URL
    expect(sql).toContain("'/' || OLD.bucket || '/' || OLD.path");
    // categories não tem coluna de imagem: nada de categories.image_url
    expect(sql).not.toContain("categories.image_url");
    expect(sql).not.toMatch(/FROM public\.categories/);
  });

  it("RPC media_usage é só admin e detalha onde está em uso", () => {
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.media_usage(_media_id uuid)");
    expect(sql).toContain(
      "IF NOT public.has_role(auth.uid(), 'admin') THEN RAISE EXCEPTION 'forbidden'",
    );
    expect(sql).toContain("REVOKE EXECUTE ON FUNCTION public.media_usage(uuid) FROM public, anon");
    expect(sql).toContain(
      "GRANT EXECUTE ON FUNCTION public.media_usage(uuid) TO authenticated, service_role",
    );
  });
});

describe("Fase 18 — bucket e policies de storage", () => {
  it("bucket público com teto de 8 MB e só mime raster (sem svg)", () => {
    expect(sql).toContain("INSERT INTO storage.buckets");
    expect(sql).toContain("ON CONFLICT (id) DO UPDATE SET");
    expect(sql).toContain(`file_size_limit = ${MEDIA_MAX_BYTES}`);
    for (const mime of MEDIA_MIME_TYPES) expect(sql).toContain(`'${mime}'`);
    expect(sql).not.toContain("'image/svg");
    expect(sql).not.toMatch(/allowed_mime_types = ARRAY\[[^\]]*svg/);
  });

  it("remove as policies permissivas antigas (0002/0005/0006) antes das novas", () => {
    for (const old of [
      "Fotos produtos: leitura pública",
      "Fotos produtos: admin envia",
      "Fotos produtos: admin edita",
      "Fotos produtos: admin apaga",
      "Admins upload product images",
      "Admins update product images",
      "Admins delete product images",
      "Admins read product images",
    ]) {
      expect(sql).toContain(`DROP POLICY IF EXISTS "${old}" ON storage.objects`);
    }
  });

  it("leitura pública; escrita só admin com extensão permitida", () => {
    expect(sql).toMatch(
      /CREATE POLICY "Mídias: leitura pública do bucket" ON storage\.objects\s+FOR SELECT TO anon, authenticated/,
    );
    expect(sql).toMatch(
      /CREATE POLICY "Mídias: admin envia" ON storage\.objects\s+FOR INSERT TO authenticated/,
    );
    expect(sql).toMatch(
      /CREATE POLICY "Mídias: admin edita" ON storage\.objects\s+FOR UPDATE TO authenticated/,
    );
    expect(sql).toMatch(
      /CREATE POLICY "Mídias: admin apaga" ON storage\.objects\s+FOR DELETE TO authenticated/,
    );
    const insertPolicy =
      (sql.split('CREATE POLICY "Mídias: admin envia"')[1] ?? "").split("CREATE POLICY")[0] ?? "";
    expect(insertPolicy).toContain("has_role");
    expect(insertPolicy).toContain(String.raw`\.(jpe?g|png|webp|gif|avif)$`);
  });
});

describe("Fase 18 — server functions e tipos", () => {
  it("toda função exige autenticação e permissão granular de mídia, com erro genérico", () => {
    const exported = functions.match(/export const \w+ = createServerFn/g) ?? [];
    const guarded =
      functions.match(/await assertPermission\(db, context\.userId, "media\.\w+"\)/g) ?? [];
    expect(exported.length).toBe(9);
    expect(guarded.length).toBe(exported.length);
    expect(functions.match(/\.middleware\(\[requireSupabaseAuth\]\)/g)).toHaveLength(
      exported.length,
    );
    expect(functions).not.toContain("await assertAdmin(");
    for (const name of [
      "listMedia",
      "registerMedia",
      "updateMediaAlt",
      "linkMedia",
      "unlinkMedia",
      "reorderLinks",
      "deleteMedia",
      "productsWithoutPhoto",
      "bulkAssociate",
    ]) {
      expect(functions).toContain(`export const ${name} = createServerFn`);
    }
  });

  it("deleteMedia bloqueia em uso com mensagem clara e apaga storage depois do registro", () => {
    expect(functions).toContain('db.rpc("media_usage"');
    expect(functions).toContain("Imagem em uso em");
    expect(functions).toContain("storage_deleted");
    const deleteRowAt = functions.indexOf('from("media_assets").delete()');
    const removeFileAt = functions.indexOf(".remove(paths)");
    expect(deleteRowAt).toBeGreaterThan(-1);
    expect(removeFileAt).toBeGreaterThan(deleteRowAt);
  });

  it("types.ts conhece as tabelas novas e a RPC", () => {
    expect(types).toContain("media_assets: {");
    expect(types).toContain("media_links: {");
    expect(types).toContain('foreignKeyName: "media_links_media_id_fkey"');
    expect(types).toContain('foreignKeyName: "media_assets_store_id_fkey"');
    expect(types).toMatch(/media_usage: \{\s+Args: \{ _media_id: string \};/);
  });
});
