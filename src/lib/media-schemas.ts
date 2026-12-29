import { z } from "zod";

/**
 * Fase 18 (frente B) — media center: validação das entradas do painel e
 * regras puras de associação automática.
 *
 * Diferente de admin-schemas.ts (que descarta campos extras com .strip()),
 * aqui os esquemas são .strict(): campo desconhecido é erro, porque o
 * media center grava metadados que depois viram URL pública do produto.
 * Os limites espelham a migration 0009 (bucket, mime, 8 MB, extensão).
 */

export const MEDIA_BUCKET = "product-images";
export const MEDIA_MAX_BYTES = 8 * 1024 * 1024; // 8388608, igual ao bucket
export const MEDIA_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/avif",
] as const;
export type MediaMime = (typeof MEDIA_MIME_TYPES)[number];

/** Extensões aceitas por mime (sem svg de propósito). */
export const MEDIA_EXTENSIONS_BY_MIME: Record<MediaMime, readonly string[]> = {
  "image/jpeg": ["jpg", "jpeg"],
  "image/png": ["png"],
  "image/webp": ["webp"],
  "image/gif": ["gif"],
  "image/avif": ["avif"],
};
export const MEDIA_EXTENSIONS = Object.values(MEDIA_EXTENSIONS_BY_MIME).flat();

export const MEDIA_ENTITY_TYPES = ["product", "category", "banner", "recipe"] as const;
export type MediaEntityType = (typeof MEDIA_ENTITY_TYPES)[number];
export const MEDIA_ROLES = ["main", "secondary"] as const;
export type MediaRole = (typeof MEDIA_ROLES)[number];

/** Extensão (minúscula, sem ponto) de um path/nome, ou "" se não houver. */
export function mediaExtension(pathOrName: string): string {
  const base = pathOrName.split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

/** Path seguro dentro do bucket: sem "..", sem barra inicial, extensão ok. */
export function isAllowedMediaPath(path: string): boolean {
  return (
    path.length >= 1 &&
    path.length <= 500 &&
    /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(path) &&
    !path.includes("..") &&
    MEDIA_EXTENSIONS.includes(mediaExtension(path))
  );
}

/** Extensão do path concorda com o mime declarado? */
export function mediaMimeMatchesPath(mime: MediaMime, path: string): boolean {
  return MEDIA_EXTENSIONS_BY_MIME[mime].includes(mediaExtension(path));
}

/**
 * Chave de comparação da associação automática: minúsculas, sem acento,
 * tudo que não é letra/número vira hífen. "Arroz Tipo 1 5kg" e o arquivo
 * "arroz-tipo-1-5kg.jpg" geram a mesma chave.
 */
export function normalizeMediaKey(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Nome do arquivo sem pasta e sem extensão, normalizado. */
export function mediaFileStemKey(pathOrFilename: string): string {
  const base = pathOrFilename.split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  return normalizeMediaKey(dot > 0 ? base.slice(0, dot) : base);
}

// ---------------------------------------------------------------------------
// Esquemas (strict)
// ---------------------------------------------------------------------------

const uuid = z.string().uuid("Identificador inválido.");
const storeId = uuid.nullable().optional();
const altText = z.string().trim().max(300, "Texto alternativo muito longo.").nullable();

const mediaPath = z
  .string()
  .trim()
  .min(1, "Informe o caminho do arquivo.")
  .max(500)
  .refine(isAllowedMediaPath, "Caminho inválido: use JPG, PNG, WebP, GIF ou AVIF, sem '..'.");

const dimension = z.number().int().min(1).max(20000).nullable().optional();

const variantSchema = z
  .object({
    path: mediaPath,
    width: dimension,
    height: dimension,
    size_bytes: z.number().int().positive().max(MEDIA_MAX_BYTES).optional(),
  })
  .strict();

export const listMediaSchema = z
  .object({
    search: z.string().trim().max(120).optional(),
    store_id: storeId,
    limit: z.number().int().min(1).max(200).default(100),
    offset: z.number().int().min(0).max(100000).default(0),
  })
  .strict();

/** Metadados registrados DEPOIS do upload direto ao bucket (pelo cliente). */
export const registerMediaSchema = z
  .object({
    store_id: storeId,
    path: mediaPath,
    filename: z
      .string()
      .trim()
      .min(1, "Informe o nome original do arquivo.")
      .max(255)
      .refine(
        (name) => MEDIA_EXTENSIONS.includes(mediaExtension(name)),
        "Nome de arquivo precisa terminar em JPG, PNG, WebP, GIF ou AVIF.",
      ),
    mime: z.enum(MEDIA_MIME_TYPES, {
      errorMap: () => ({ message: "Formato não permitido: use JPG, PNG, WebP, GIF ou AVIF." }),
    }),
    size_bytes: z
      .number()
      .int()
      .positive("Tamanho inválido.")
      .max(MEDIA_MAX_BYTES, "A imagem precisa ter no máximo 8 MB."),
    width: dimension,
    height: dimension,
    alt_text: altText.optional(),
    variants: z
      .record(z.string().trim().min(1).max(40), variantSchema)
      .refine((v) => Object.keys(v).length <= 10, "Máximo de 10 variantes.")
      .optional(),
  })
  .strict()
  .refine((d) => mediaMimeMatchesPath(d.mime, d.path), {
    message: "A extensão do caminho não combina com o formato da imagem.",
    path: ["path"],
  });

export const updateMediaAltSchema = z.object({ id: uuid, alt_text: altText }).strict();

const entityId = z
  .string()
  .trim()
  .min(1, "Informe a entidade.")
  .max(120)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "Identificador da entidade inválido.");

/** Formato do entity_id por tipo (produto é id livre; resto é slug). */
function entityIdProblem(entityType: MediaEntityType, id: string): string | null {
  if (entityType === "product")
    return /^[A-Za-z0-9_-]{1,80}$/.test(id) ? null : "Código do produto inválido.";
  if (entityType === "category")
    return /^[a-z0-9-]{1,40}$/.test(id) ? null : "Código do departamento inválido.";
  return /^[a-z0-9-]{1,80}$/.test(id)
    ? null
    : "Slug inválido (letras minúsculas, números e hífen).";
}

export const linkMediaSchema = z
  .object({
    media_id: uuid,
    entity_type: z.enum(MEDIA_ENTITY_TYPES),
    entity_id: entityId,
    role: z.enum(MEDIA_ROLES).default("secondary"),
    sort_order: z.number().int().min(0).max(9999).default(0),
  })
  .strict()
  .superRefine((d, ctx) => {
    const problem = entityIdProblem(d.entity_type, d.entity_id);
    if (problem)
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem, path: ["entity_id"] });
  });

export const unlinkMediaSchema = z.object({ id: uuid }).strict();

export const reorderLinksSchema = z
  .object({
    entity_type: z.enum(MEDIA_ENTITY_TYPES),
    entity_id: entityId,
    link_ids: z.array(uuid).min(1).max(100),
  })
  .strict()
  .superRefine((d, ctx) => {
    const problem = entityIdProblem(d.entity_type, d.entity_id);
    if (problem)
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem, path: ["entity_id"] });
    if (new Set(d.link_ids).size !== d.link_ids.length)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Link duplicado na ordem.",
        path: ["link_ids"],
      });
  });

export const deleteMediaSchema = z.object({ id: uuid }).strict();

export const productsWithoutPhotoSchema = z
  .object({
    store_id: storeId,
    search: z.string().trim().max(120).optional(),
    only_active: z.boolean().default(true),
    limit: z.number().int().min(1).max(500).default(100),
  })
  .strict();

/**
 * Associação em lote: o cliente só pede preview ou confirm. Os pares NUNCA
 * vêm do cliente — o servidor recalcula no confirm e só aplica o inequívoco.
 */
export const bulkAssociateSchema = z
  .object({
    mode: z.enum(["preview", "confirm"]),
    store_id: storeId,
  })
  .strict();

// ---------------------------------------------------------------------------
// Associação automática (pura): só par inequívoco entra.
// ---------------------------------------------------------------------------

export interface BulkMediaCandidate {
  id: string;
  path: string;
  filename: string;
  /** Produto ao qual a mídia já está ligada como principal, se houver. */
  linked_main_product_id?: string | null;
  /** Produtos aos quais a mídia já está ligada (qualquer papel). */
  linked_product_ids?: readonly string[];
}

export interface BulkProductCandidate {
  id: string;
  name: string;
  sku?: string | null;
  ean?: string | null;
  slug?: string | null;
  /** Mídia já ligada como principal deste produto, se houver. */
  linked_main_media_id?: string | null;
}

export interface BulkMatch {
  media_id: string;
  path: string;
  filename: string;
  product_id: string;
  product_name: string;
  matched_by: "sku" | "ean" | "slug" | "id" | "name";
  key: string;
}

export interface BulkAmbiguous {
  media_id: string;
  filename: string;
  reason:
    | "multiple_products"
    | "multiple_media_for_product"
    | "media_linked_to_other_product"
    | "product_has_other_main_media";
  product_ids: string[];
}

export interface BulkAssociatePlan {
  matches: BulkMatch[];
  ambiguous: BulkAmbiguous[];
  /** Mídias sem nenhum produto correspondente (só a contagem). */
  unmatched_media_count: number;
  /** Pares que já estavam associados (nada a fazer). */
  already_linked_count: number;
}

/**
 * Casa o nome do arquivo (sem extensão, normalizado) com sku/ean/slug/id/nome do
 * produto, por igualdade exata da chave normalizada. Um par só é aplicado se:
 * a mídia casa com exatamente um produto, esse produto é casado por exatamente
 * uma mídia, e nenhum dos dois já tem outro vínculo principal. Qualquer
 * dúvida vira item em `ambiguous` para decisão manual — nunca chute.
 */
export function planBulkAssociate(
  media: readonly BulkMediaCandidate[],
  products: readonly BulkProductCandidate[],
): BulkAssociatePlan {
  const byKey = new Map<string, { product: BulkProductCandidate; by: BulkMatch["matched_by"] }[]>();
  const addKey = (key: string, product: BulkProductCandidate, by: BulkMatch["matched_by"]) => {
    if (!key) return;
    const list = byKey.get(key) ?? [];
    if (!list.some((e) => e.product.id === product.id)) list.push({ product, by });
    byKey.set(key, list);
  };
  for (const p of products) {
    if (p.sku) addKey(normalizeMediaKey(p.sku), p, "sku");
    if (p.ean) addKey(normalizeMediaKey(p.ean), p, "ean");
    if (p.slug) addKey(normalizeMediaKey(p.slug), p, "slug");
    addKey(normalizeMediaKey(p.id), p, "id");
    addKey(normalizeMediaKey(p.name), p, "name");
  }

  const matches: BulkMatch[] = [];
  const ambiguous: BulkAmbiguous[] = [];
  let unmatched = 0;
  let alreadyLinked = 0;
  // Primeiro passe: candidatos por mídia; segundo: produto disputado por
  // mais de uma mídia derruba todos os pares dele.
  const candidates: { media: BulkMediaCandidate; match: BulkMatch }[] = [];

  for (const m of media) {
    const key = mediaFileStemKey(m.filename || m.path);
    const found = key ? (byKey.get(key) ?? []) : [];
    if (!found.length) {
      unmatched++;
      continue;
    }
    if (found.length > 1) {
      ambiguous.push({
        media_id: m.id,
        filename: m.filename,
        reason: "multiple_products",
        product_ids: found.map((f) => f.product.id),
      });
      continue;
    }
    const first = found[0];
    if (!first) continue;
    const { product, by } = first;
    if (m.linked_product_ids?.includes(product.id)) {
      alreadyLinked++;
      continue;
    }
    if (m.linked_main_product_id && m.linked_main_product_id !== product.id) {
      ambiguous.push({
        media_id: m.id,
        filename: m.filename,
        reason: "media_linked_to_other_product",
        product_ids: [product.id, m.linked_main_product_id],
      });
      continue;
    }
    if (product.linked_main_media_id && product.linked_main_media_id !== m.id) {
      ambiguous.push({
        media_id: m.id,
        filename: m.filename,
        reason: "product_has_other_main_media",
        product_ids: [product.id],
      });
      continue;
    }
    candidates.push({
      media: m,
      match: {
        media_id: m.id,
        path: m.path,
        filename: m.filename,
        product_id: product.id,
        product_name: product.name,
        matched_by: by,
        key,
      },
    });
  }

  const perProduct = new Map<string, number>();
  for (const c of candidates)
    perProduct.set(c.match.product_id, (perProduct.get(c.match.product_id) ?? 0) + 1);
  for (const c of candidates) {
    if ((perProduct.get(c.match.product_id) ?? 0) > 1) {
      ambiguous.push({
        media_id: c.media.id,
        filename: c.media.filename,
        reason: "multiple_media_for_product",
        product_ids: [c.match.product_id],
      });
    } else {
      matches.push(c.match);
    }
  }

  return {
    matches,
    ambiguous,
    unmatched_media_count: unmatched,
    already_linked_count: alreadyLinked,
  };
}
