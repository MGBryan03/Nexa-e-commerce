import { redactForLog } from "@/lib/security-core";
import { createServerFn } from "@tanstack/react-start";
import { assertPermission } from "@/lib/rbac-server";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, Json, Tables, TablesInsert } from "@/integrations/supabase/types";
import { parseOrThrow } from "@/lib/admin-schemas";
import {
  MEDIA_BUCKET,
  bulkAssociateSchema,
  deleteMediaSchema,
  linkMediaSchema,
  listMediaSchema,
  planBulkAssociate,
  productsWithoutPhotoSchema,
  registerMediaSchema,
  reorderLinksSchema,
  unlinkMediaSchema,
  updateMediaAltSchema,
  type MediaEntityType,
  type MediaRole,
} from "@/lib/media-schemas";

/**
 * Fase 18 (frente B) — media center (somente admin).
 *
 * Fluxo de upload: o cliente (painel) envia o arquivo direto ao bucket
 * 'product-images' com a sessão do admin (policy de storage exige admin +
 * extensão permitida; o bucket impõe mime e teto de 8 MB) e depois chama
 * registerMedia com os metadados. registerMedia confere que o objeto existe
 * no storage antes de registrar — nada de metadado órfão.
 *
 * Fluxo de exclusão: deleteMedia apaga PRIMEIRO o registro (media_assets),
 * depois o arquivo no storage, no servidor, com a sessão do admin. Se a
 * remoção no storage falhar, sobra arquivo órfão (inofensivo, registrável de
 * novo) e a resposta traz storage_deleted=false + bucket/path para o cliente
 * tentar remover de novo. Nunca o contrário: arquivo apagado com registro/
 * link vivo quebraria a vitrine. Mídia em uso não apaga: a RPC media_usage
 * dá o detalhe para a mensagem e o trigger da migration 0009 é a trava
 * final contra corrida.
 *
 * Associação com produto sincroniza a galeria real da vitrine
 * (products.images, máx. 5; o trigger da 0007 mantém image_url=images[1]).
 * Departamento/banner/receita não têm coluna/tabela de imagem: para eles o
 * media_link é o registro, e a frente de UI lê os links quando exibir.
 */

type Db = SupabaseClient<Database>;
type MediaRow = Tables<"media_assets">;
type LinkRow = Tables<"media_links">;

/** Toda função valida o papel no servidor; o banco reforça via RLS. */
/** Registra só código e mensagem do banco e devolve um texto seguro. */
function dbFail(
  where: string,
  error: { code?: string; message?: string },
  userMessage: string,
): never {
  console.error(`[media] ${where}`, error.code ?? "", redactForLog(error.message ?? ""));
  throw new Error(userMessage);
}

function publicUrl(db: Db, path: string): string {
  return db.storage.from(MEDIA_BUCKET).getPublicUrl(path).data.publicUrl;
}

function withUrl(db: Db, media: MediaRow) {
  return { ...media, public_url: publicUrl(db, media.path) };
}

/** Termo de busca seguro para ilike/or do PostgREST (sem curingas nem sintaxe). */
function searchTerm(raw: string): string {
  return raw.replace(/[%_\\,()*"']/g, " ").trim();
}

interface MediaUsage {
  links: { id: string; entity_type: string; entity_id: string; role: string }[];
  products: string[];
  variants: string[];
  stores: string[];
}

async function getMedia(db: Db, id: string): Promise<MediaRow> {
  const { data, error } = await db.from("media_assets").select("*").eq("id", id).maybeSingle();
  if (error) dbFail("getMedia", error, "Não foi possível carregar a imagem.");
  if (!data) throw new Error("Imagem não encontrada.");
  return data;
}

/**
 * Sincroniza products.images ao associar: main vai para a frente, secondary
 * entra no fim se houver vaga (máx. 5). Entradas antigas da mesma mídia
 * (URL assinada/pública com o mesmo path) são substituídas, não duplicadas.
 */
async function syncProductGalleryOnLink(
  db: Db,
  productId: string,
  media: MediaRow,
  role: MediaRole,
): Promise<{ gallery_updated: boolean; gallery_full: boolean }> {
  const { data: product, error } = await db
    .from("products")
    .select("id, images")
    .eq("id", productId)
    .maybeSingle();
  if (error) dbFail("galleryRead", error, "Associação salva, mas a galeria não foi atualizada.");
  if (!product) return { gallery_updated: false, gallery_full: false };
  const needle = `/${MEDIA_BUCKET}/${media.path}`;
  const current = (product.images ?? []).filter(Boolean);
  const present = current.some((u) => u.includes(needle) || u === media.path);
  let next: string[];
  let galleryFull = false;
  if (role === "main") {
    next = [publicUrl(db, media.path), ...current.filter((u) => !u.includes(needle))].slice(0, 5);
  } else if (present) {
    next = current;
  } else if (current.length >= 5) {
    next = current;
    galleryFull = true;
  } else {
    next = [...current, publicUrl(db, media.path)];
  }
  if (JSON.stringify(next) === JSON.stringify(current))
    return { gallery_updated: false, gallery_full: galleryFull };
  const { error: updateError } = await db
    .from("products")
    .update({ images: next })
    .eq("id", productId);
  if (updateError)
    dbFail("galleryWrite", updateError, "Associação salva, mas a galeria não foi atualizada.");
  return { gallery_updated: true, gallery_full: galleryFull };
}

/** Remove da galeria do produto qualquer URL desta mídia (pública/assinada). */
async function removeFromProductGallery(db: Db, productId: string, mediaPath: string) {
  const { data: product, error } = await db
    .from("products")
    .select("id, images")
    .eq("id", productId)
    .maybeSingle();
  if (error || !product) return;
  const needle = `/${MEDIA_BUCKET}/${mediaPath}`;
  const next = (product.images ?? []).filter((u) => u && !u.includes(needle) && u !== mediaPath);
  if (next.length === (product.images ?? []).length) return;
  const { error: updateError } = await db
    .from("products")
    .update({ images: next })
    .eq("id", productId);
  if (updateError)
    dbFail("galleryRemove", updateError, "Associação removida, mas a galeria não foi atualizada.");
}

interface ApplyLinkInput {
  media: MediaRow;
  entity_type: MediaEntityType;
  entity_id: string;
  role: MediaRole;
  sort_order: number;
}

/**
 * Cria a associação (idempotente no mesmo media+entidade+papel). Papel main
 * rebaixa o main anterior da entidade para secondary, sem apagar o link.
 * Produto/departamento precisam existir e ser da mesma loja da mídia (quando
 * ambos têm loja); banner/receita são slug livre (sem tabela).
 */
async function applyLink(db: Db, userId: string, input: ApplyLinkInput) {
  const { media, entity_type, entity_id, role, sort_order } = input;
  if (entity_type === "product" || entity_type === "category") {
    const { data: entity, error } =
      entity_type === "product"
        ? await db.from("products").select("store_id").eq("id", entity_id).maybeSingle()
        : await db.from("categories").select("store_id").eq("slug", entity_id).maybeSingle();
    if (error) dbFail("linkEntity", error, "Não foi possível associar a imagem.");
    if (!entity)
      throw new Error(
        entity_type === "product" ? "Produto inexistente." : "Departamento inexistente.",
      );
    if (media.store_id && entity.store_id && media.store_id !== entity.store_id)
      throw new Error("A imagem pertence a outra loja.");
  }
  if (role === "main") {
    const { error } = await db
      .from("media_links")
      .update({ role: "secondary" })
      .eq("entity_type", entity_type)
      .eq("entity_id", entity_id)
      .eq("role", "main")
      .neq("media_id", media.id);
    if (error) dbFail("linkDemote", error, "Não foi possível associar a imagem.");
    // Promover a principal remove o vínculo secundário da mesma mídia:
    // uma mídia, um papel por entidade.
    const { error: promoteError } = await db
      .from("media_links")
      .delete()
      .eq("media_id", media.id)
      .eq("entity_type", entity_type)
      .eq("entity_id", entity_id)
      .eq("role", "secondary");
    if (promoteError) dbFail("linkPromote", promoteError, "Não foi possível associar a imagem.");
  }
  const row: TablesInsert<"media_links"> = {
    media_id: media.id,
    entity_type,
    entity_id,
    role,
    sort_order,
    created_by: userId,
  };
  const inserted = await db.from("media_links").insert(row).select("*").single();
  let link: LinkRow;
  let alreadyLinked = false;
  if (inserted.error) {
    if (inserted.error.code !== "23505")
      dbFail("linkInsert", inserted.error, "Não foi possível associar a imagem.");
    const { data: existing, error } = await db
      .from("media_links")
      .select("*")
      .eq("media_id", media.id)
      .eq("entity_type", entity_type)
      .eq("entity_id", entity_id)
      .eq("role", role)
      .maybeSingle();
    if (error || !existing)
      dbFail("linkExisting", error ?? {}, "Não foi possível associar a imagem.");
    link = existing;
    alreadyLinked = true;
  } else {
    link = inserted.data;
  }
  const gallery =
    entity_type === "product"
      ? await syncProductGalleryOnLink(db, entity_id, media, role)
      : { gallery_updated: false, gallery_full: false };
  return { link, already_linked: alreadyLinked, ...gallery };
}

export const listMedia = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    (d: { search?: string; store_id?: string | null; limit?: number; offset?: number }) =>
      parseOrThrow(listMediaSchema, d ?? {}),
  )
  .handler(async ({ context, data }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "media.view");
    let q = db.from("media_assets").select("*", { count: "exact" });
    if (data.store_id !== undefined)
      q = data.store_id === null ? q.is("store_id", null) : q.eq("store_id", data.store_id);
    const term = data.search ? searchTerm(data.search) : "";
    if (term) q = q.or(`filename.ilike.%${term}%,alt_text.ilike.%${term}%,path.ilike.%${term}%`);
    const {
      data: rows,
      error,
      count,
    } = await q
      .order("created_at", { ascending: false })
      .range(data.offset, data.offset + data.limit - 1);
    if (error) dbFail("listMedia", error, "Não foi possível carregar as imagens.");
    const items = rows ?? [];
    const linksByMedia = new Map<string, LinkRow[]>();
    if (items.length) {
      const { data: links, error: linksError } = await db
        .from("media_links")
        .select("*")
        .in(
          "media_id",
          items.map((m) => m.id),
        )
        .order("sort_order");
      if (linksError) dbFail("listMediaLinks", linksError, "Não foi possível carregar as imagens.");
      for (const link of links ?? []) {
        const list = linksByMedia.get(link.media_id) ?? [];
        list.push(link);
        linksByMedia.set(link.media_id, list);
      }
    }
    return {
      items: items.map((m) => ({ ...withUrl(db, m), links: linksByMedia.get(m.id) ?? [] })),
      total: count ?? items.length,
      limit: data.limit,
      offset: data.offset,
    };
  });

export const registerMedia = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    (d: {
      store_id?: string | null;
      path: string;
      filename: string;
      mime: string;
      size_bytes: number;
      width?: number | null;
      height?: number | null;
      alt_text?: string | null;
      variants?: Record<
        string,
        { path: string; width?: number | null; height?: number | null; size_bytes?: number }
      >;
    }) => parseOrThrow(registerMediaSchema, d),
  )
  .handler(async ({ context, data }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "media.create");
    // Idempotente por bucket+path: registrar de novo devolve o existente.
    const { data: existing, error: existingError } = await db
      .from("media_assets")
      .select("*")
      .eq("bucket", MEDIA_BUCKET)
      .eq("path", data.path)
      .maybeSingle();
    if (existingError)
      dbFail("registerRead", existingError, "Não foi possível registrar a imagem.");
    if (existing) return { media: withUrl(db, existing), already_registered: true };

    // O arquivo precisa já estar no bucket (upload é do cliente, antes).
    const slash = data.path.lastIndexOf("/");
    const dir = slash >= 0 ? data.path.slice(0, slash) : "";
    const name = slash >= 0 ? data.path.slice(slash + 1) : data.path;
    const { data: objects, error: listError } = await db.storage
      .from(MEDIA_BUCKET)
      .list(dir, { search: name, limit: 100 });
    if (listError)
      dbFail("registerStorage", listError, "Não foi possível confirmar o arquivo enviado.");
    if (!(objects ?? []).some((o) => o.name === name))
      throw new Error(
        "Arquivo não encontrado no armazenamento. Envie a imagem antes de registrar.",
      );

    const row: TablesInsert<"media_assets"> = {
      store_id: data.store_id ?? null,
      bucket: MEDIA_BUCKET,
      path: data.path,
      filename: data.filename,
      mime: data.mime,
      size_bytes: data.size_bytes,
      width: data.width ?? null,
      height: data.height ?? null,
      alt_text: data.alt_text ?? null,
      variants: (data.variants ?? {}) as Json,
      created_by: context.userId,
    };
    const { data: saved, error } = await db.from("media_assets").insert(row).select("*").single();
    if (error) {
      if (error.code === "23505") {
        const { data: raced } = await db
          .from("media_assets")
          .select("*")
          .eq("bucket", MEDIA_BUCKET)
          .eq("path", data.path)
          .maybeSingle();
        if (raced) return { media: withUrl(db, raced), already_registered: true };
      }
      dbFail(
        "registerInsert",
        error,
        error.code === "23503" ? "Loja inexistente." : "Não foi possível registrar a imagem.",
      );
    }
    return { media: withUrl(db, saved), already_registered: false };
  });

export const updateMediaAlt = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { id: string; alt_text: string | null }) =>
    parseOrThrow(updateMediaAltSchema, d),
  )
  .handler(async ({ context, data }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "media.edit");
    const { data: saved, error } = await db
      .from("media_assets")
      .update({ alt_text: data.alt_text })
      .eq("id", data.id)
      .select("*")
      .maybeSingle();
    if (error) dbFail("updateAlt", error, "Não foi possível salvar o texto alternativo.");
    if (!saved) throw new Error("Imagem não encontrada.");
    return { media: withUrl(db, saved) };
  });

export const linkMedia = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    (d: {
      media_id: string;
      entity_type: MediaEntityType;
      entity_id: string;
      role?: MediaRole;
      sort_order?: number;
    }) => parseOrThrow(linkMediaSchema, d),
  )
  .handler(async ({ context, data }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "media.edit");
    const media = await getMedia(db, data.media_id);
    return applyLink(db, context.userId, {
      media,
      entity_type: data.entity_type,
      entity_id: data.entity_id,
      role: data.role,
      sort_order: data.sort_order,
    });
  });

export const unlinkMedia = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { id: string }) => parseOrThrow(unlinkMediaSchema, d))
  .handler(async ({ context, data }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "media.edit");
    const { data: link, error } = await db
      .from("media_links")
      .select("*")
      .eq("id", data.id)
      .maybeSingle();
    if (error) dbFail("unlinkRead", error, "Não foi possível desassociar a imagem.");
    if (!link) throw new Error("Associação não encontrada.");
    const { data: media } = await db
      .from("media_assets")
      .select("path")
      .eq("id", link.media_id)
      .maybeSingle();
    const { error: deleteError } = await db.from("media_links").delete().eq("id", link.id);
    if (deleteError) dbFail("unlinkDelete", deleteError, "Não foi possível desassociar a imagem.");
    if (link.entity_type === "product" && media)
      await removeFromProductGallery(db, link.entity_id, media.path);
    return { ok: true };
  });

export const reorderLinks = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { entity_type: MediaEntityType; entity_id: string; link_ids: string[] }) =>
    parseOrThrow(reorderLinksSchema, d),
  )
  .handler(async ({ context, data }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "media.edit");
    const { data: links, error } = await db
      .from("media_links")
      .select("*")
      .eq("entity_type", data.entity_type)
      .eq("entity_id", data.entity_id);
    if (error) dbFail("reorderRead", error, "Não foi possível reordenar as imagens.");
    const current = links ?? [];
    const currentIds = new Set(current.map((l) => l.id));
    if (current.length !== data.link_ids.length || data.link_ids.some((id) => !currentIds.has(id)))
      throw new Error("A lista de imagens mudou. Recarregue e tente de novo.");
    for (const [index, id] of data.link_ids.entries()) {
      const { error: updateError } = await db
        .from("media_links")
        .update({ sort_order: index })
        .eq("id", id);
      if (updateError)
        dbFail("reorderWrite", updateError, "Não foi possível reordenar as imagens.");
    }
    // Produto: a galeria da vitrine acompanha a nova ordem (links primeiro,
    // fotos sem link depois, teto de 5).
    if (data.entity_type === "product" && current.length) {
      const byId = new Map(current.map((l) => [l.id, l]));
      const { data: mediaRows, error: mediaError } = await db
        .from("media_assets")
        .select("id, path")
        .in(
          "id",
          current.map((l) => l.media_id),
        );
      if (mediaError)
        dbFail("reorderMedia", mediaError, "Ordem salva, mas a galeria não foi atualizada.");
      const pathByMedia = new Map((mediaRows ?? []).map((m) => [m.id, m.path]));
      const orderedUrls = data.link_ids
        .map((id) => pathByMedia.get(byId.get(id)!.media_id))
        .filter((p): p is string => !!p)
        .map((p) => publicUrl(db, p));
      const needles = [...pathByMedia.values()].map((p) => `/${MEDIA_BUCKET}/${p}`);
      const { data: product } = await db
        .from("products")
        .select("images")
        .eq("id", data.entity_id)
        .maybeSingle();
      const unlinked = (product?.images ?? []).filter(
        (u) => u && !needles.some((n) => u.includes(n)),
      );
      const { error: galleryError } = await db
        .from("products")
        .update({ images: [...orderedUrls, ...unlinked].slice(0, 5) })
        .eq("id", data.entity_id);
      if (galleryError)
        dbFail("reorderGallery", galleryError, "Ordem salva, mas a galeria não foi atualizada.");
    }
    return { ok: true, link_ids: data.link_ids };
  });

export const deleteMedia = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { id: string }) => parseOrThrow(deleteMediaSchema, d))
  .handler(async ({ context, data }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "media.delete");
    const media = await getMedia(db, data.id);
    const { data: usageJson, error: usageError } = await db.rpc("media_usage", {
      _media_id: media.id,
    });
    if (usageError)
      dbFail("deleteUsage", usageError, "Não foi possível verificar o uso da imagem.");
    const usage = usageJson as unknown as MediaUsage;
    const inUse =
      usage.links.length + usage.products.length + usage.variants.length + usage.stores.length;
    if (inUse > 0) {
      const parts = [
        usage.products.length ? `${usage.products.length} produto(s)` : "",
        usage.variants.length ? `${usage.variants.length} variação(ões)` : "",
        usage.stores.length ? `${usage.stores.length} loja(s) (logo)` : "",
        usage.links.length ? `${usage.links.length} associação(ões)` : "",
      ].filter(Boolean);
      throw new Error(
        `Imagem em uso em ${parts.join(", ")}. Desassocie e remova a foto de onde ela aparece antes de apagar.`,
      );
    }
    const { error } = await db.from("media_assets").delete().eq("id", media.id);
    if (error)
      dbFail(
        "deleteMedia",
        error,
        error.message?.includes("media_in_use")
          ? "Imagem em uso. Desassocie e remova a foto de onde ela aparece antes de apagar."
          : "Não foi possível apagar a imagem.",
      );
    // Registro apagado; agora o arquivo (e variantes) no storage, no servidor.
    const variantPaths =
      media.variants && typeof media.variants === "object" && !Array.isArray(media.variants)
        ? Object.values(media.variants)
            .map((v) =>
              v && typeof v === "object" && !Array.isArray(v) && typeof v["path"] === "string"
                ? (v["path"] as string)
                : null,
            )
            .filter((p): p is string => !!p)
        : [];
    const paths = [media.path, ...variantPaths];
    const { error: storageError } = await db.storage.from(MEDIA_BUCKET).remove(paths);
    if (storageError)
      console.error(
        "[media] deleteStorage",
        storageError.name ?? "",
        redactForLog(storageError.message ?? ""),
      );
    return {
      ok: true,
      bucket: MEDIA_BUCKET,
      path: media.path,
      paths,
      storage_deleted: !storageError,
    };
  });

export const productsWithoutPhoto = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    (d: { store_id?: string | null; search?: string; only_active?: boolean; limit?: number }) =>
      parseOrThrow(productsWithoutPhotoSchema, d ?? {}),
  )
  .handler(async ({ context, data }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "media.view");
    let q = db
      .from("products")
      .select(
        "id, name, brand, sku, ean, slug, category_slug, store_id, active, status, image_url, images",
      );
    if (data.only_active) q = q.eq("active", true);
    if (data.store_id !== undefined)
      q = data.store_id === null ? q.is("store_id", null) : q.eq("store_id", data.store_id);
    const term = data.search ? searchTerm(data.search) : "";
    if (term) q = q.or(`name.ilike.%${term}%,sku.ilike.%${term}%,ean.ilike.%${term}%`);
    // Varre até 5000 produtos e filtra sem foto em memória: image_url vazio
    // E galeria vazia (a trigger da 0007 mantém os dois em sincronia).
    const { data: rows, error } = await q.order("name").limit(5000);
    if (error) dbFail("withoutPhoto", error, "Não foi possível listar os produtos sem foto.");
    const all = rows ?? [];
    const without = all.filter(
      (p) => !p.image_url?.trim() && !(p.images ?? []).some((u) => u?.trim()),
    );
    return {
      items: without.slice(0, data.limit),
      total: without.length,
      scanned: all.length,
      truncated: all.length >= 5000,
    };
  });

export const bulkAssociate = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { mode: "preview" | "confirm"; store_id?: string | null }) =>
    parseOrThrow(bulkAssociateSchema, d),
  )
  .handler(async ({ context, data }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "media.edit");
    let mediaQuery = db.from("media_assets").select("*").order("created_at").limit(1000);
    let productQuery = db
      .from("products")
      .select("id, name, sku, ean, slug, store_id, images, image_url, active, status")
      .neq("status", "archived")
      .order("name")
      .limit(5000);
    if (data.store_id !== undefined) {
      mediaQuery =
        data.store_id === null
          ? mediaQuery.is("store_id", null)
          : mediaQuery.eq("store_id", data.store_id);
      productQuery =
        data.store_id === null
          ? productQuery.is("store_id", null)
          : productQuery.eq("store_id", data.store_id);
    }
    const [mediaRes, productRes, linksRes] = await Promise.all([
      mediaQuery,
      productQuery,
      db.from("media_links").select("*").eq("entity_type", "product").limit(10000),
    ]);
    if (mediaRes.error)
      dbFail("bulkMedia", mediaRes.error, "Não foi possível preparar a associação.");
    if (productRes.error)
      dbFail("bulkProducts", productRes.error, "Não foi possível preparar a associação.");
    if (linksRes.error)
      dbFail("bulkLinks", linksRes.error, "Não foi possível preparar a associação.");

    const mediaRows = mediaRes.data ?? [];
    const productRows = productRes.data ?? [];
    const links = linksRes.data ?? [];
    const linkedMainProductByMedia = new Map<string, string>();
    const linkedProductsByMedia = new Map<string, string[]>();
    const linkedMainMediaByProduct = new Map<string, string>();
    for (const link of links) {
      const list = linkedProductsByMedia.get(link.media_id) ?? [];
      list.push(link.entity_id);
      linkedProductsByMedia.set(link.media_id, list);
      if (link.role === "main") {
        linkedMainProductByMedia.set(link.media_id, link.entity_id);
        linkedMainMediaByProduct.set(link.entity_id, link.media_id);
      }
    }
    const plan = planBulkAssociate(
      mediaRows.map((m) => ({
        id: m.id,
        path: m.path,
        filename: m.filename,
        linked_main_product_id: linkedMainProductByMedia.get(m.id) ?? null,
        linked_product_ids: linkedProductsByMedia.get(m.id) ?? [],
      })),
      productRows.map((p) => ({
        id: p.id,
        name: p.name,
        sku: p.sku,
        ean: p.ean,
        slug: p.slug,
        linked_main_media_id: linkedMainMediaByProduct.get(p.id) ?? null,
      })),
    );
    const truncated =
      mediaRows.length >= 1000 || productRows.length >= 5000 || links.length >= 10000;
    if (data.mode === "preview") return { mode: data.mode, ...plan, truncated };

    // Confirm: recalcula (acima) e aplica só o inequívoco. Produto sem foto
    // recebe como principal; produto que já tem foto recebe como secundária,
    // sem mexer na foto atual.
    const mediaById = new Map(mediaRows.map((m) => [m.id, m]));
    const productById = new Map(productRows.map((p) => [p.id, p]));
    const applied: { media_id: string; product_id: string; role: MediaRole }[] = [];
    const failed: { media_id: string; product_id: string; error: string }[] = [];
    for (const match of plan.matches) {
      const media = mediaById.get(match.media_id)!;
      const product = productById.get(match.product_id)!;
      const hasPhoto = !!product.image_url?.trim() || (product.images ?? []).some((u) => u?.trim());
      const role: MediaRole = hasPhoto ? "secondary" : "main";
      try {
        await applyLink(db, context.userId, {
          media,
          entity_type: "product",
          entity_id: product.id,
          role,
          sort_order: role === "main" ? 0 : 1,
        });
        applied.push({ media_id: media.id, product_id: product.id, role });
      } catch (e) {
        failed.push({
          media_id: media.id,
          product_id: product.id,
          error: e instanceof Error ? e.message : "Não foi possível associar.",
        });
      }
    }
    return {
      mode: data.mode,
      applied,
      failed,
      ambiguous: plan.ambiguous,
      unmatched_media_count: plan.unmatched_media_count,
      already_linked_count: plan.already_linked_count,
      truncated,
    };
  });
