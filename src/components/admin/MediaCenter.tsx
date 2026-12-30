import { useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  Crop,
  ImageOff,
  Link2,
  RotateCw,
  Search,
  Trash2,
  Unlink,
  Upload,
  X,
} from "lucide-react";
import { Loading } from "@/components/Loading";
import { supabase } from "@/integrations/supabase/client";
import { listAdminProducts } from "@/lib/admin.functions";
import { MEDIA_CONFIG, filterMedia, validateImageFile } from "@/lib/media-core";
import { processImage } from "@/lib/media-process";
import {
  bulkAssociate,
  deleteMedia,
  linkMedia,
  listMedia,
  productsWithoutPhoto,
  registerMedia,
  reorderLinks,
  unlinkMedia,
  updateMediaAlt,
} from "@/lib/media.functions";

/**
 * Centro de mídia (Fase 18) — aba "Mídia" do /admin.
 *
 * Fluxo real, sem sucesso simulado:
 * 1. arquivo é validado (`validateImageFile`) antes de qualquer envio;
 * 2. é processado no navegador para WebP + miniatura (`processImage`),
 *    com rotação/recorte quadrado escolhidos antes do upload;
 * 3. os dois arquivos sobem para o bucket `product-images` do Supabase
 *    Storage pelo cliente do navegador (sessão do admin, RLS do bucket);
 * 4. só então a mídia é registrada via server function (`registerMedia`).
 * Se a tabela/bucket da Fase 18 ainda não existir (migration não aplicada),
 * a tela mostra o aviso de limitação e o erro real — nada é marcado como
 * enviado/registrado sem confirmação do servidor.
 *
 * Progresso honesto: estado por arquivo + "X de Y enviados". Nenhum
 * percentual é estimado (o upload do supabase-js não expõe bytes enviados).
 */

const BUCKET = "product-images";

const input = "w-full rounded-md border border-input bg-background px-3 py-2 text-sm";
const btn =
  "rounded-md bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-50";
const btn2 =
  "inline-flex items-center gap-1 rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50";
const card = "rounded-xl border border-border bg-card p-4";

// ---------------------------------------------------------------------------
// Tipos locais normalizados (a UI não depende do formato cru do servidor)
// ---------------------------------------------------------------------------

type TargetType = "product" | "category" | "banner" | "recipe";
type Role = "main" | "secondary";

type MediaLink = {
  id: string;
  mediaId: string;
  targetType: TargetType;
  targetId: string;
  role: Role;
  sortOrder: number;
  label: string | undefined;
  sku: string | undefined;
  ean: string | undefined;
};

type MediaItem = {
  id: string;
  fileName: string;
  path: string | undefined;
  url: string | undefined;
  thumbUrl: string | undefined;
  alt: string;
  width: number | undefined;
  height: number | undefined;
  sizeBytes: number | undefined;
  links: MediaLink[];
};

type ProductLite = {
  id: string;
  name: string;
  sku: string | undefined;
  ean: string | undefined;
  categorySlug: string | undefined;
  imageUrl: string | undefined;
};

type QueueStatus =
  "queued" | "invalid" | "processing" | "uploading" | "registering" | "done" | "error";

type QueueItem = {
  key: string;
  file: File;
  previewUrl: string;
  status: QueueStatus;
  error: string | undefined;
  rotateDeg: number;
  cropSquare: boolean;
  alt: string;
  mediaId: string | undefined;
};

type BulkCandidate = { mediaId: string; fileName: string };
type BulkMatch = { mediaId: string; fileName: string; productId: string; productName: string };
type BulkAmbiguous = {
  mediaId: string;
  fileName: string;
  options: { productId: string; productName: string }[];
  chosen: string; // "" = revisar depois / não associar
};
type BulkPlan = {
  matched: BulkMatch[];
  ambiguous: BulkAmbiguous[];
  unmatchedCount: number;
  alreadyLinkedCount: number;
};

// ---------------------------------------------------------------------------
// Normalização tolerante das respostas das outras frentes
// ---------------------------------------------------------------------------

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v && typeof v === "object" ? (v as Rec) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);
const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function pickList(raw: unknown, keys: string[]): unknown[] {
  if (Array.isArray(raw)) return raw;
  const r = rec(raw);
  for (const k of keys) if (Array.isArray(r[k])) return r[k] as unknown[];
  return [];
}

function normalizeLink(raw: unknown, mediaId: string): MediaLink | null {
  const r = rec(raw);
  const targetType =
    str(r["entity_type"]) ??
    str(r["targetType"]) ??
    str(r["entityType"]) ??
    str(r["kind"]) ??
    "product";
  const targetId =
    str(r["entity_id"]) ?? str(r["targetId"]) ?? str(r["entityId"]) ?? str(r["productId"]);
  if (!targetId) return null;
  const roleRaw =
    str(r["role"]) ?? (r["isPrimary"] === true || r["main"] === true ? "main" : "secondary");
  return {
    id: str(r["id"]) ?? str(r["linkId"]) ?? `${mediaId}:${targetType}:${targetId}`,
    mediaId: str(r["media_id"]) ?? str(r["mediaId"]) ?? mediaId,
    targetType: (["product", "category", "banner", "recipe"].includes(targetType)
      ? targetType
      : "product") as TargetType,
    targetId,
    role: roleRaw === "main" || roleRaw === "primary" ? "main" : "secondary",
    sortOrder: num(r["sort_order"]) ?? num(r["sortOrder"]) ?? num(r["position"]) ?? 0,
    label: str(r["label"]) ?? str(r["targetLabel"]) ?? str(r["productName"]) ?? str(r["name"]),
    sku: str(r["sku"]),
    ean: str(r["ean"]),
  };
}

function normalizeMedia(raw: unknown): MediaItem | null {
  const r = rec(raw);
  const id = str(r["id"]) ?? str(r["mediaId"]);
  if (!id) return null;
  const linksRaw = arr(r["links"]).length
    ? arr(r["links"])
    : arr(r["usages"]).length
      ? arr(r["usages"])
      : arr(r["associations"]);
  const path = str(r["path"]) ?? str(r["storagePath"]);
  const variants = rec(r["variants"]);
  const thumb = rec(variants["thumb"]);
  const mainVariant = rec(variants["main"]);
  const publicUrl = (pth: string | undefined) =>
    pth ? supabase.storage.from(BUCKET).getPublicUrl(pth).data.publicUrl : undefined;
  return {
    id,
    fileName:
      str(r["filename"]) ??
      str(r["fileName"]) ??
      str(r["originalName"]) ??
      str(r["name"]) ??
      path ??
      id,
    path,
    url:
      str(r["url"]) ??
      str(r["publicUrl"]) ??
      str(r["public_url"]) ??
      str(r["imageUrl"]) ??
      str(mainVariant["url"]) ??
      publicUrl(str(mainVariant["path"]) ?? path),
    thumbUrl:
      str(r["thumbUrl"]) ??
      str(r["thumbnailUrl"]) ??
      str(r["thumb_url"]) ??
      str(thumb["url"]) ??
      publicUrl(str(thumb["path"])),
    alt: str(r["alt"]) ?? str(r["altText"]) ?? str(r["alt_text"]) ?? "",
    width: num(r["width"]),
    height: num(r["height"]),
    sizeBytes: num(r["sizeBytes"]) ?? num(r["size_bytes"]) ?? num(r["size"]),
    links: linksRaw.map((l) => normalizeLink(l, id)).filter((l): l is MediaLink => l !== null),
  };
}

function normalizeProduct(raw: unknown): ProductLite | null {
  const r = rec(raw);
  const id = str(r["id"]) ?? str(r["productId"]);
  if (!id) return null;
  return {
    id,
    name: str(r["name"]) ?? str(r["productName"]) ?? id,
    sku: str(r["sku"]),
    ean: str(r["ean"]),
    categorySlug: str(r["categorySlug"]) ?? str(r["category_slug"]) ?? str(r["category"]),
    imageUrl: str(r["imageUrl"]) ?? str(r["image_url"]),
  };
}

/** Validação real da frente A: conteúdo (magic bytes), tamanho e dimensões. */
async function validate(file: File): Promise<string | null> {
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const out = validateImageFile({
      bytes,
      size: file.size,
      name: file.name,
      mime: file.type || null,
    });
    return out.ok ? null : out.errors.join(" ");
  } catch (e) {
    return errText(e);
  }
}

function limitsText(): string {
  const mb = (MEDIA_CONFIG.maxBytes / (1024 * 1024)).toFixed(0);
  const formats = MEDIA_CONFIG.acceptedFormats.map((f) => f.toUpperCase()).join(", ");
  return (
    `Limites: até ${mb} MB por arquivo, maior lado até ${MEDIA_CONFIG.maxDimension}px, ` +
    `formatos ${formats} (SVG não é aceito). A imagem é convertida para WebP ` +
    `(principal até 1200px + miniatura 320px) antes do envio.`
  );
}

const errText = (e: unknown): string =>
  e instanceof Error ? e.message : typeof e === "string" ? e : "Erro inesperado.";

const looksUnavailable = (msg: string) =>
  /bucket|relation|table|does not exist|schema cache|42P01|PGRST|not found|migration|centro de mídia|indispon/i.test(
    msg,
  );

const humanAlt = (fileName: string) =>
  fileName
    .replace(/\.[^.]+$/, "")
    .replace(/[-_]+/g, " ")
    .trim();

const TARGET_LABEL: Record<TargetType, string> = {
  product: "Produto",
  category: "Categoria",
  banner: "Banner",
  recipe: "Receita",
};

// ---------------------------------------------------------------------------
// Componente principal
// ---------------------------------------------------------------------------

type ServerCall = (arg?: { data: unknown }) => Promise<unknown>;
type LinkDraft = Omit<MediaLink, "id" | "mediaId" | "label" | "sku" | "ean">;

export function MediaCenter({ initialFocus }: { initialFocus?: string } = {}) {
  const qc = useQueryClient();
  // Chamadas via useServerFn (mesmo padrão do /admin). O cast desacopla a UI
  // do formato exato do validador de cada função; os payloads levam os campos
  // canônicos + aliases (schemas do admin descartam campos desconhecidos).
  const callList = useServerFn(listMedia) as unknown as ServerCall;
  const callRegister = useServerFn(registerMedia) as unknown as ServerCall;
  const callAlt = useServerFn(updateMediaAlt) as unknown as ServerCall;
  const callLink = useServerFn(linkMedia) as unknown as ServerCall;
  const callUnlink = useServerFn(unlinkMedia) as unknown as ServerCall;
  const callReorder = useServerFn(reorderLinks) as unknown as ServerCall;
  const callDelete = useServerFn(deleteMedia) as unknown as ServerCall;
  const callWithout = useServerFn(productsWithoutPhoto) as unknown as ServerCall;
  const callBulk = useServerFn(bulkAssociate) as unknown as ServerCall;
  const callProducts = useServerFn(listAdminProducts);

  const mediaQuery = useQuery({
    queryKey: ["admin", "media"],
    queryFn: async () => {
      const raw = await callList({ data: { limit: 200, offset: 0 } });
      return pickList(raw, ["media", "items", "data", "results"])
        .map(normalizeMedia)
        .filter((m): m is MediaItem => m !== null);
    },
    retry: false,
  });
  const productsQuery = useQuery({
    queryKey: ["admin", "products"],
    queryFn: () => callProducts(),
  });
  const withoutQuery = useQuery({
    queryKey: ["admin", "media", "without-photo"],
    queryFn: async () => {
      const raw = await callWithout({ data: { only_active: true, limit: 500 } });
      return pickList(raw, ["products", "items", "data"])
        .map(normalizeProduct)
        .filter((p): p is ProductLite => p !== null);
    },
    retry: false,
  });

  const media = useMemo(() => mediaQuery.data ?? [], [mediaQuery.data]);
  const products: ProductLite[] = useMemo(
    () =>
      (productsQuery.data?.products ?? [])
        .map((p) => normalizeProduct(p))
        .filter((p): p is ProductLite => p !== null),
    [productsQuery.data],
  );
  const categories = productsQuery.data?.categories ?? [];
  const withoutPhoto = withoutQuery.data ?? [];

  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [search, setSearch] = useState("");
  const [usageFilter, setUsageFilter] = useState<"all" | "used" | "unused">("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [bulkPlan, setBulkPlan] = useState<BulkPlan | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const selected = media.find((m) => m.id === selectedId) ?? null;
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["admin"] });
  };
  const fail = (text: string) => setMsg({ ok: false, text });
  const succeed = (text: string) => setMsg({ ok: true, text });

  // ------------------------------------------------------------- upload ----
  const addFiles = async (files: FileList | File[]) => {
    const list = Array.from(files);
    if (!list.length) return;
    const items: QueueItem[] = [];
    for (const file of list) {
      const invalid = await validate(file);
      items.push({
        key: `${file.name}:${file.size}:${file.lastModified}:${Math.random().toString(36).slice(2)}`,
        file,
        previewUrl: URL.createObjectURL(file),
        status: invalid ? "invalid" : "queued",
        error: invalid ?? undefined,
        rotateDeg: 0,
        cropSquare: false,
        alt: humanAlt(file.name),
        mediaId: undefined,
      });
    }
    setQueue((prev) => [...prev, ...items]);
  };

  const patchQueue = (key: string, patch: Partial<QueueItem>) =>
    setQueue((prev) => prev.map((q) => (q.key === key ? { ...q, ...patch } : q)));

  /**
   * Processa + sobe (principal e miniatura) + registra uma imagem.
   * Lança com a mensagem real em qualquer etapa; nunca finge sucesso.
   */
  const uploadAndRegister = async (
    file: File,
    opts: { rotateDeg: number; cropSquare: boolean; alt: string },
    onStage: (s: QueueStatus) => void,
  ): Promise<string> => {
    const invalid = await validate(file);
    if (invalid) throw new Error(invalid);
    onStage("processing");
    const processed = await processImage(file, {
      rotateDeg: opts.rotateDeg,
      cropSquare: opts.cropSquare,
    });
    const id = crypto.randomUUID();
    const path = `media/${id}.webp`;
    const thumbPath = `media/${id}-thumb.webp`;
    onStage("uploading");
    const bucket = supabase.storage.from(BUCKET);
    const upMain = await bucket.upload(path, processed.main.blob, {
      contentType: "image/webp",
      upsert: false,
    });
    if (upMain.error) throw new Error(`Upload falhou (${BUCKET}): ${upMain.error.message}`);
    const upThumb = await bucket.upload(thumbPath, processed.thumb.blob, {
      contentType: "image/webp",
      upsert: false,
    });
    if (upThumb.error) {
      await bucket.remove([path]).catch(() => undefined);
      throw new Error(`Upload da miniatura falhou (${BUCKET}): ${upThumb.error.message}`);
    }
    onStage("registering");
    let raw: unknown;
    try {
      raw = await callRegister({
        data: {
          path,
          filename: file.name,
          mime: "image/webp",
          size_bytes: processed.main.blob.size,
          width: processed.main.width,
          height: processed.main.height,
          alt_text: opts.alt.trim() ? opts.alt.trim().slice(0, 300) : null,
          variants: {
            main: {
              path,
              width: processed.main.width,
              height: processed.main.height,
              size_bytes: processed.main.blob.size,
            },
            thumb: {
              path: thumbPath,
              width: processed.thumb.width,
              height: processed.thumb.height,
              size_bytes: processed.thumb.blob.size,
            },
          },
        },
      });
    } catch (e) {
      throw new Error(
        `Arquivos enviados para ${path}, mas o registro da mídia falhou: ${errText(e)} ` +
          "A imagem NÃO está no centro de mídia até o registro funcionar.",
      );
    }
    const r = rec(raw);
    const mediaId =
      (typeof raw === "string" ? raw : undefined) ??
      str(r["id"]) ??
      str(r["mediaId"]) ??
      str(rec(r["media"])["id"]);
    if (!mediaId) throw new Error("Registro não retornou o id da mídia; confira a lista.");
    return mediaId;
  };

  const sendQueue = async () => {
    const pending = queue.filter((q) => q.status === "queued" || q.status === "error");
    if (!pending.length || uploading) return;
    setUploading(true);
    setMsg(null);
    let ok = 0;
    const failed: string[] = [];
    for (const item of pending) {
      try {
        const mediaId = await uploadAndRegister(item.file, item, (s) =>
          patchQueue(item.key, { status: s, error: undefined }),
        );
        patchQueue(item.key, { status: "done", mediaId, error: undefined });
        ok++;
      } catch (e) {
        patchQueue(item.key, { status: "error", error: errText(e) });
        failed.push(item.file.name);
      }
    }
    setUploading(false);
    refresh();
    if (failed.length)
      fail(
        `${ok} de ${pending.length} enviado(s). Falhou: ${failed.join(", ")} — veja o erro em cada arquivo.`,
      );
    else succeed(`${ok} de ${pending.length} arquivo(s) enviado(s) e registrado(s).`);
  };

  const queueDone = queue.filter((q) => q.status === "done").length;
  const queueTotal = queue.length;
  const queuePending = queue.filter((q) => q.status === "queued" || q.status === "error").length;

  // ---------------------------------------------------------- vínculos ----
  const linkPayload = (mediaId: string, link: LinkDraft) => ({
    media_id: mediaId,
    entity_type: link.targetType,
    entity_id: link.targetId,
    role: link.role,
    sort_order: link.sortOrder,
  });

  const doLink = async (mediaId: string, link: LinkDraft): Promise<string | undefined> => {
    const raw = await callLink({ data: linkPayload(mediaId, link) });
    refresh();
    return rec(raw)["gallery_full"] === true
      ? " Atenção: a galeria do produto já tem 5 imagens; o vínculo foi salvo, mas esta foto não entrou na vitrine."
      : undefined;
  };

  const doUnlink = async (link: MediaLink) => {
    await callUnlink({ data: { id: link.id } });
    refresh();
  };

  /** Sobe/desce um vínculo dentro do mesmo destino (galeria do produto etc.). */
  const moveLink = async (link: MediaLink, dir: -1 | 1) => {
    const siblings = media
      .flatMap((m) => m.links)
      .filter((l) => l.targetType === link.targetType && l.targetId === link.targetId)
      .sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id));
    const idx = siblings.findIndex((l) => l.id === link.id);
    const swap = siblings[idx + dir];
    if (idx < 0 || !swap) return;
    const ordered = [...siblings];
    ordered[idx] = swap;
    ordered[dir === 1 ? idx + 1 : idx - 1] = link;
    await callReorder({
      data: {
        entity_type: link.targetType,
        entity_id: link.targetId,
        link_ids: ordered.map((l) => l.id),
      },
    });
    refresh();
  };

  // ------------------------------------------------- associação em massa ----
  // O servidor recalcula os pares (bulkAssociate preview/confirm): o cliente
  // nunca manda os pares certos. Ambíguos escolhidos manualmente aqui viram
  // vínculo comum (linkMedia), um a um, com o placar real reportado.
  const planBulk = async () => {
    if (bulkBusy) return;
    setBulkBusy(true);
    setMsg(null);
    try {
      const raw = await callBulk({ data: { mode: "preview" } });
      const root = rec(rec(raw)["plan"] ?? raw);
      const productName = (id: string, fallback?: string) =>
        products.find((p) => p.id === id)?.name ?? fallback ?? id;
      const matched: BulkMatch[] = arr(root["matches"])
        .map((entry) => {
          const r = rec(entry);
          const mediaId = str(r["media_id"]) ?? str(r["mediaId"]);
          const productId = str(r["product_id"]) ?? str(r["productId"]);
          if (!mediaId || !productId) return null;
          return {
            mediaId,
            fileName: str(r["filename"]) ?? str(r["fileName"]) ?? mediaId,
            productId,
            productName: productName(productId, str(r["product_name"]) ?? str(r["productName"])),
          };
        })
        .filter((m): m is BulkMatch => m !== null);
      const ambiguous: BulkAmbiguous[] = arr(root["ambiguous"])
        .map((entry) => {
          const r = rec(entry);
          const mediaId = str(r["media_id"]) ?? str(r["mediaId"]);
          if (!mediaId) return null;
          const ids = arr(r["product_ids"]).filter((x): x is string => typeof x === "string");
          return {
            mediaId,
            fileName: str(r["filename"]) ?? str(r["fileName"]) ?? mediaId,
            options: ids.map((id) => ({ productId: id, productName: productName(id) })),
            chosen: "",
          };
        })
        .filter((a): a is BulkAmbiguous => a !== null);
      setBulkPlan({
        matched,
        ambiguous,
        unmatchedCount: num(root["unmatched_media_count"]) ?? num(root["unmatchedCount"]) ?? 0,
        alreadyLinkedCount:
          num(root["already_linked_count"]) ?? num(root["alreadyLinkedCount"]) ?? 0,
      });
    } catch (e) {
      fail(
        `Não foi possível gerar a prévia da associação em massa: ${errText(e)}` +
          (looksUnavailable(errText(e))
            ? " (provável migration da Fase 18 ainda não aplicada)."
            : ""),
      );
    } finally {
      setBulkBusy(false);
    }
  };

  const applyBulk = async () => {
    if (!bulkPlan || bulkBusy) return;
    const chosenAmbiguous = bulkPlan.ambiguous.filter((a) => a.chosen);
    if (!bulkPlan.matched.length && !chosenAmbiguous.length) {
      fail("Nada para associar: nenhum casamento confirmado na prévia.");
      return;
    }
    setBulkBusy(true);
    setMsg(null);
    const notes: string[] = [];
    let failed = false;
    if (bulkPlan.matched.length) {
      try {
        const raw = await callBulk({ data: { mode: "confirm" } });
        const r = rec(raw);
        const applied = arr(r["applied"]).length;
        const failedCount = arr(r["failed"]).length;
        notes.push(`${applied} associação(ões) automática(s) aplicada(s) pelo servidor.`);
        if (failedCount) {
          failed = true;
          notes.push(`${failedCount} associação(ões) automática(s) falhou(aram) no servidor.`);
        }
      } catch (e) {
        failed = true;
        notes.push(`Confirmação em massa falhou: ${errText(e)}`);
      }
    }
    if (chosenAmbiguous.length) {
      let ok = 0;
      const bad: string[] = [];
      for (const a of chosenAmbiguous) {
        try {
          await doLink(a.mediaId, {
            targetType: "product",
            targetId: a.chosen,
            role: "main",
            sortOrder: 0,
          });
          ok++;
        } catch {
          bad.push(a.fileName);
        }
      }
      notes.push(
        `${ok} de ${chosenAmbiguous.length} ambíguo(s) vinculado(s) manualmente` +
          (bad.length ? `; falhou: ${bad.join(", ")}` : "") +
          ".",
      );
      if (bad.length) failed = true;
    }
    refresh();
    setBulkBusy(false);
    if (failed) fail(notes.join(" "));
    else {
      succeed(notes.join(" "));
      setBulkPlan(null);
    }
  };

  // ------------------------------------------------------------ grade ----
  const visibleMedia = useMemo(() => {
    let list = media;
    const term = search.trim();
    if (term) {
      try {
        const out = filterMedia(
          media.map((m) => ({
            id: m.id,
            name: m.fileName,
            filename: m.fileName,
            url: m.url ?? null,
            alt: m.alt,
            productIds: m.links.filter((l) => l.targetType === "product").map((l) => l.targetId),
          })),
          term,
          products.map((p) => ({
            id: p.id,
            name: p.name,
            sku: p.sku ?? null,
            barcode: p.ean ?? null,
          })),
        );
        const ids = new Set(out.map((x) => x.id).filter(Boolean));
        list = media.filter((m) => ids.has(m.id));
      } catch {
        const t = term.toLowerCase();
        list = media.filter((m) =>
          `${m.fileName} ${m.alt} ${m.links.map((l) => `${l.label ?? ""} ${l.sku ?? ""} ${l.ean ?? ""} ${l.targetId}`).join(" ")}`
            .toLowerCase()
            .includes(t),
        );
      }
    }
    if (usageFilter === "used") list = list.filter((m) => m.links.length > 0);
    if (usageFilter === "unused") list = list.filter((m) => m.links.length === 0);
    return list;
  }, [media, products, search, usageFilter]);

  const listError = mediaQuery.error ? errText(mediaQuery.error) : null;

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold">Centro de mídia</h2>
        <p className="text-sm text-muted-foreground">
          Envie fotos, vincule a produtos, categorias, banners e receitas e defina a foto principal.
          Produto sem foto cadastrada mostra o fallback neutro da loja — nenhuma foto automática
          externa é usada.
        </p>
        {initialFocus === "sem-foto" && (
          <p className="mt-2 rounded-lg border border-border bg-muted px-3 py-2 text-sm">
            Foco do painel do proprietário: produtos sem foto estão na seção “Produtos sem foto”
            abaixo — envie a foto e vincule ao produto para resolver.
          </p>
        )}
      </div>

      {listError && (
        <div
          className="rounded-xl border border-destructive/50 bg-destructive/10 p-4 text-sm"
          role="alert"
        >
          <p className="flex items-center gap-2 font-semibold">
            <AlertTriangle className="size-4" aria-hidden /> Centro de mídia indisponível
          </p>
          <p className="mt-1">
            {looksUnavailable(listError)
              ? "A tabela de mídia e/ou o bucket “product-images” da Fase 18 ainda não estão disponíveis neste ambiente (migration não aplicada). Uploads e vínculos só funcionam depois da migration — nenhum sucesso é simulado aqui."
              : "Não foi possível carregar as mídias."}{" "}
            Erro retornado: <span className="font-mono text-xs">{listError}</span>
          </p>
          <button
            type="button"
            className={`${btn2} mt-2`}
            onClick={() => void mediaQuery.refetch()}
          >
            Tentar novamente
          </button>
        </div>
      )}

      {msg && (
        <p
          role={msg.ok ? "status" : "alert"}
          className={`rounded-md border p-3 text-sm ${msg.ok ? "border-border bg-muted" : "border-destructive/50 bg-destructive/10"}`}
        >
          {msg.text}
        </p>
      )}

      {/* ------------------------------------------------------ upload ---- */}
      <section className={card} aria-label="Enviar imagens">
        <h3 className="mb-1 font-semibold">Enviar imagens</h3>
        <p className="mb-3 text-sm text-muted-foreground">{limitsText()}</p>
        <div
          role="button"
          tabIndex={0}
          aria-label="Arraste imagens ou clique para selecionar"
          onClick={() => fileInputRef.current?.click()}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") fileInputRef.current?.click();
          }}
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            void addFiles(e.dataTransfer.files);
          }}
          className={`flex cursor-pointer flex-col items-center gap-2 rounded-xl border-2 border-dashed p-8 text-center text-sm ${
            dragOver ? "border-primary bg-primary/5" : "border-border"
          }`}
        >
          <Upload className="size-6" aria-hidden />
          <span>
            Arraste as imagens para cá ou <strong>clique para selecionar</strong> (várias de uma
            vez)
          </span>
          <span className="text-muted-foreground">
            Nomeie o arquivo com o SKU ou EAN do produto para associar em massa depois.
          </span>
        </div>
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          multiple
          className="hidden"
          aria-label="Selecionar imagens"
          onChange={(e) => {
            if (e.target.files) void addFiles(e.target.files);
            e.target.value = "";
          }}
        />

        {queue.length > 0 && (
          <div className="mt-4 space-y-2">
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <span aria-live="polite">
                {queueDone} de {queueTotal} enviado(s)
                {uploading ? " — enviando…" : ""}
              </span>
              <div
                className="h-2 min-w-32 flex-1 overflow-hidden rounded-full bg-muted"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={queueTotal}
                aria-valuenow={queueDone}
                aria-label="Arquivos enviados"
              >
                <div
                  className="h-full bg-primary transition-all"
                  style={{ width: `${queueTotal ? (queueDone / queueTotal) * 100 : 0}%` }}
                />
              </div>
              <button
                type="button"
                className={btn}
                disabled={!queuePending || uploading}
                onClick={() => void sendQueue()}
              >
                {uploading ? "Enviando…" : `Enviar fila (${queuePending})`}
              </button>
              <button
                type="button"
                className={btn2}
                disabled={uploading}
                onClick={() =>
                  setQueue((prev) => {
                    prev.forEach((q) => URL.revokeObjectURL(q.previewUrl));
                    return [];
                  })
                }
              >
                Limpar fila
              </button>
            </div>
            <ul className="space-y-2">
              {queue.map((q) => (
                <li
                  key={q.key}
                  className="flex flex-wrap items-center gap-3 rounded-lg border border-border p-2 text-sm"
                >
                  <img
                    src={q.previewUrl}
                    alt=""
                    className="size-14 rounded-md object-cover"
                    style={{ transform: `rotate(${q.rotateDeg}deg)` }}
                  />
                  <div className="min-w-40 flex-1">
                    <p className="font-medium break-all">{q.file.name}</p>
                    <p className="text-muted-foreground">
                      {(q.file.size / 1024).toFixed(0)} KB · {queueStatusLabel(q.status)}
                    </p>
                    {q.error && <p className="text-destructive">{q.error}</p>}
                    <label className="mt-1 block">
                      <span className="sr-only">Texto alternativo de {q.file.name}</span>
                      <input
                        className={input}
                        value={q.alt}
                        placeholder="Texto alternativo (alt)"
                        disabled={q.status === "done" || uploading}
                        onChange={(e) => patchQueue(q.key, { alt: e.target.value })}
                      />
                    </label>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      className={btn2}
                      disabled={q.status === "done" || q.status === "invalid" || uploading}
                      title="Girar 90° antes de enviar"
                      onClick={() => patchQueue(q.key, { rotateDeg: (q.rotateDeg + 90) % 360 })}
                    >
                      <RotateCw className="size-4" aria-hidden /> {q.rotateDeg}°
                    </button>
                    <button
                      type="button"
                      className={`${btn2} ${q.cropSquare ? "bg-primary text-primary-foreground" : ""}`}
                      aria-pressed={q.cropSquare}
                      disabled={q.status === "done" || q.status === "invalid" || uploading}
                      title="Recortar quadrado (centro) antes de enviar"
                      onClick={() => patchQueue(q.key, { cropSquare: !q.cropSquare })}
                    >
                      <Crop className="size-4" aria-hidden /> Quadrado
                    </button>
                    <button
                      type="button"
                      className={btn2}
                      aria-label={`Remover ${q.file.name} da fila`}
                      disabled={uploading}
                      onClick={() => {
                        URL.revokeObjectURL(q.previewUrl);
                        setQueue((prev) => prev.filter((x) => x.key !== q.key));
                      }}
                    >
                      <X className="size-4" aria-hidden />
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>

      {/* ------------------------------------------- associação em massa ---- */}
      <section className={card} aria-label="Associação em massa por SKU ou EAN">
        <h3 className="mb-1 font-semibold">Associação em massa por nome do arquivo</h3>
        <p className="mb-3 text-sm text-muted-foreground">
          Casa o nome do arquivo com o SKU/EAN do produto (ex.: <code>7891000100103.jpg</code> ou{" "}
          <code>SKU-123.webp</code>). Você revisa a prévia antes de aplicar; nomes ambíguos ficam
          para revisão manual e nada é associado sem confirmação.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            className={btn2}
            onClick={() => void planBulk()}
            disabled={bulkBusy}
          >
            {bulkBusy ? "Gerando prévia…" : "Gerar prévia no servidor"}
          </button>
          <span className="text-sm text-muted-foreground">
            A prévia é calculada pelo servidor sobre as mídias cadastradas; só pares inequívocos
            entram na confirmação automática.
          </span>
        </div>
        {bulkPlan && (
          <div className="mt-4 space-y-4 text-sm">
            <div>
              <h4 className="font-semibold">Casamentos certos ({bulkPlan.matched.length})</h4>
              {bulkPlan.matched.length ? (
                <ul className="mt-1 space-y-1">
                  {bulkPlan.matched.map((m) => (
                    <li key={m.mediaId} className="flex items-center gap-2">
                      <Check className="size-4 text-primary" aria-hidden />
                      <span className="break-all">{m.fileName}</span> → <span>{m.productName}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-muted-foreground">Nenhum casamento direto por SKU/EAN.</p>
              )}
            </div>
            {bulkPlan.ambiguous.length > 0 && (
              <div>
                <h4 className="font-semibold">
                  Ambíguos — revisão manual ({bulkPlan.ambiguous.length})
                </h4>
                <p className="text-muted-foreground">
                  O nome casa com mais de um produto. Escolha o produto certo ou deixe em branco
                  para não associar agora.
                </p>
                <ul className="mt-2 space-y-2">
                  {bulkPlan.ambiguous.map((a) => (
                    <li key={a.mediaId} className="flex flex-wrap items-center gap-2">
                      <span className="break-all font-medium">{a.fileName}</span>
                      <select
                        className="min-w-56 rounded-md border border-input bg-background px-2 py-1.5"
                        aria-label={`Produto para ${a.fileName}`}
                        value={a.chosen}
                        onChange={(e) =>
                          setBulkPlan((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  ambiguous: prev.ambiguous.map((x) =>
                                    x.mediaId === a.mediaId ? { ...x, chosen: e.target.value } : x,
                                  ),
                                }
                              : prev,
                          )
                        }
                      >
                        <option value="">Não associar (revisar depois)</option>
                        {a.options.map((o) => (
                          <option key={o.productId} value={o.productId}>
                            {o.productName}
                          </option>
                        ))}
                      </select>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {(bulkPlan.unmatchedCount > 0 || bulkPlan.alreadyLinkedCount > 0) && (
              <p className="text-muted-foreground">
                {bulkPlan.unmatchedCount > 0
                  ? `${bulkPlan.unmatchedCount} mídia(s) sem produto correspondente — vincule manualmente na grade abaixo. `
                  : ""}
                {bulkPlan.alreadyLinkedCount > 0
                  ? `${bulkPlan.alreadyLinkedCount} par(es) já estava(m) associado(s).`
                  : ""}
              </p>
            )}
            <div className="flex gap-2">
              <button
                type="button"
                className={btn}
                disabled={bulkBusy}
                onClick={() => void applyBulk()}
              >
                {bulkBusy ? "Associando…" : "Aplicar associações confirmadas"}
              </button>
              <button
                type="button"
                className={btn2}
                disabled={bulkBusy}
                onClick={() => setBulkPlan(null)}
              >
                Cancelar prévia
              </button>
            </div>
          </div>
        )}
      </section>

      {/* -------------------------------------------------------- grade ---- */}
      <section className={card} aria-label="Mídias cadastradas">
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <h3 className="mr-2 font-semibold">Mídias cadastradas ({media.length})</h3>
          <label className="relative min-w-56 flex-1">
            <Search
              className="pointer-events-none absolute top-1/2 left-2 size-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden
            />
            <input
              className={`${input} pl-8`}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Buscar por nome do arquivo, produto, SKU ou EAN"
              aria-label="Buscar mídia"
            />
          </label>
          {(
            [
              ["all", "Todas"],
              ["used", "Em uso"],
              ["unused", "Sem vínculo"],
            ] as const
          ).map(([k, label]) => (
            <button
              key={k}
              type="button"
              aria-pressed={usageFilter === k}
              onClick={() => setUsageFilter(k)}
              className={`rounded-full px-3 py-1.5 text-sm font-semibold ${usageFilter === k ? "bg-primary text-primary-foreground" : "bg-muted"}`}
            >
              {label}
            </button>
          ))}
        </div>
        {mediaQuery.isLoading ? (
          <Loading label="Carregando mídias..." />
        ) : visibleMedia.length === 0 ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <ImageOff className="size-4" aria-hidden />
            {media.length === 0
              ? "Nenhuma mídia cadastrada ainda. Envie imagens acima para começar."
              : "Nenhuma mídia corresponde à busca/filtro."}
          </p>
        ) : (
          <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
            {visibleMedia.map((m) => (
              <li key={m.id}>
                <button
                  type="button"
                  onClick={() => setSelectedId(m.id === selectedId ? null : m.id)}
                  aria-pressed={m.id === selectedId}
                  className={`w-full rounded-xl border p-2 text-left text-sm ${
                    m.id === selectedId
                      ? "border-primary ring-2 ring-primary/40"
                      : "border-border hover:bg-muted"
                  }`}
                >
                  {m.thumbUrl || m.url ? (
                    <img
                      src={m.thumbUrl ?? m.url}
                      alt={m.alt || m.fileName}
                      loading="lazy"
                      className="aspect-square w-full rounded-lg object-cover"
                    />
                  ) : (
                    <span className="flex aspect-square w-full items-center justify-center rounded-lg bg-muted">
                      <ImageOff className="size-6 text-muted-foreground" aria-hidden />
                    </span>
                  )}
                  <span className="mt-2 block font-medium break-all">{m.fileName}</span>
                  <span className="block text-xs text-muted-foreground">
                    {m.links.length
                      ? `Em uso: ${m.links
                          .map(
                            (l) =>
                              l.label ??
                              (l.targetType === "product"
                                ? (products.find((p) => p.id === l.targetId)?.name ?? l.targetId)
                                : l.targetType === "category"
                                  ? (categories.find((c) => c.slug === l.targetId)?.name ??
                                    l.targetId)
                                  : `${TARGET_LABEL[l.targetType]} ${l.targetId}`),
                          )
                          .join(", ")}`
                      : "Sem vínculo"}
                    {m.width && m.height ? ` · ${m.width}×${m.height}` : ""}
                    {m.sizeBytes ? ` · ${(m.sizeBytes / 1024).toFixed(0)} KB` : ""}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {selected && (
        <MediaDetail
          key={selected.id}
          item={selected}
          products={products}
          categories={categories.map((c) => ({ slug: c.slug, name: c.name }))}
          onClose={() => setSelectedId(null)}
          onError={fail}
          onSuccess={succeed}
          refresh={refresh}
          doLink={doLink}
          doUnlink={doUnlink}
          moveLink={moveLink}
          callAlt={callAlt}
          callDelete={callDelete}
          uploadAndRegister={uploadAndRegister}
          onReplaced={(newId) => setSelectedId(newId)}
        />
      )}

      {/* ------------------------------------------ produtos sem foto ---- */}
      <section className={card} aria-label="Produtos sem foto">
        <h3 className="mb-1 font-semibold">
          Produtos sem foto{withoutQuery.data ? ` (${withoutPhoto.length})` : ""}
        </h3>
        {withoutQuery.isLoading ? (
          <Loading label="Carregando produtos sem foto..." />
        ) : withoutQuery.error ? (
          <p className="text-sm text-muted-foreground">
            Lista indisponível: {errText(withoutQuery.error)}
            {looksUnavailable(errText(withoutQuery.error))
              ? " (provável migration da Fase 18 ainda não aplicada)."
              : ""}
          </p>
        ) : withoutPhoto.length === 0 ? (
          <p className="text-sm text-muted-foreground">Todos os produtos têm foto principal. 🎉</p>
        ) : (
          <>
            <p className="mb-3 text-sm text-muted-foreground">
              Estes produtos mostram o fallback neutro na loja.
              {selected
                ? ` Vincular usa a mídia selecionada (${selected.fileName}) como foto principal.`
                : " Selecione uma mídia na grade para vincular direto daqui."}
            </p>
            <ul className="divide-y divide-border text-sm">
              {withoutPhoto.map((p) => (
                <li key={p.id} className="flex flex-wrap items-center gap-2 py-2">
                  <span className="min-w-40 flex-1 font-medium">{p.name}</span>
                  <span className="text-muted-foreground">
                    {p.sku ? `SKU ${p.sku}` : ""}
                    {p.sku && p.ean ? " · " : ""}
                    {p.ean ? `EAN ${p.ean}` : ""}
                    {!p.sku && !p.ean ? p.id : ""}
                  </span>
                  <button
                    type="button"
                    className={btn2}
                    disabled={!selected}
                    onClick={() => {
                      if (!selected) return;
                      void doLink(selected.id, {
                        targetType: "product",
                        targetId: p.id,
                        role: "main",
                        sortOrder: 0,
                      })
                        .then(() =>
                          succeed(`${selected.fileName} virou a foto principal de ${p.name}.`),
                        )
                        .catch((e: unknown) => fail(`Não foi possível vincular: ${errText(e)}`));
                    }}
                  >
                    <Link2 className="size-4" aria-hidden /> Vincular selecionada
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
      </section>
    </div>
  );
}

function queueStatusLabel(s: QueueStatus): string {
  switch (s) {
    case "queued":
      return "aguardando envio";
    case "invalid":
      return "inválido — não será enviado";
    case "processing":
      return "processando (WebP + miniatura)…";
    case "uploading":
      return "enviando para o storage…";
    case "registering":
      return "registrando no centro de mídia…";
    case "done":
      return "enviado e registrado ✓";
    case "error":
      return "erro no envio";
  }
}

// ---------------------------------------------------------------------------
// Detalhe da mídia selecionada: alt, vínculos, substituir, excluir
// ---------------------------------------------------------------------------

function MediaDetail({
  item,
  products,
  categories,
  onClose,
  onError,
  onSuccess,
  refresh,
  doLink,
  doUnlink,
  moveLink,
  callAlt,
  callDelete,
  uploadAndRegister,
  onReplaced,
}: {
  item: MediaItem;
  products: ProductLite[];
  categories: { slug: string; name: string }[];
  onClose: () => void;
  onError: (t: string) => void;
  onSuccess: (t: string) => void;
  refresh: () => void;
  doLink: (mediaId: string, link: LinkDraft) => Promise<string | undefined>;
  doUnlink: (link: MediaLink) => Promise<void>;
  moveLink: (link: MediaLink, dir: -1 | 1) => Promise<void>;
  callAlt: ServerCall;
  callDelete: ServerCall;
  uploadAndRegister: (
    file: File,
    opts: { rotateDeg: number; cropSquare: boolean; alt: string },
    onStage: (s: QueueStatus) => void,
  ) => Promise<string>;
  onReplaced: (newMediaId: string) => void;
}) {
  const [alt, setAlt] = useState(item.alt);
  const [busy, setBusy] = useState<string | null>(null);
  const [targetType, setTargetType] = useState<TargetType>("product");
  const [productId, setProductId] = useState("");
  const [productFilter, setProductFilter] = useState("");
  const [categorySlug, setCategorySlug] = useState("");
  const [freeId, setFreeId] = useState("");
  const [role, setRole] = useState<Role>("main");
  const [sortOrder, setSortOrder] = useState(0);
  const [replaceRotate, setReplaceRotate] = useState(0);
  const [replaceCrop, setReplaceCrop] = useState(false);
  const replaceRef = useRef<HTMLInputElement>(null);

  const run = async (key: string, fn: () => Promise<void>, okText?: string) => {
    if (busy) return;
    setBusy(key);
    try {
      await fn();
      if (okText) onSuccess(okText);
    } catch (e) {
      onError(errText(e));
    } finally {
      setBusy(null);
    }
  };

  const filteredProducts = products.filter((p) => {
    const t = productFilter.trim().toLowerCase();
    return !t || `${p.name} ${p.sku ?? ""} ${p.ean ?? ""} ${p.id}`.toLowerCase().includes(t);
  });

  const submitLink = () => {
    const targetId =
      targetType === "product"
        ? productId
        : targetType === "category"
          ? categorySlug
          : freeId.trim();
    if (!targetId) {
      onError(
        targetType === "product"
          ? "Escolha o produto para vincular."
          : targetType === "category"
            ? "Escolha a categoria para vincular."
            : `Informe o id do ${TARGET_LABEL[targetType].toLowerCase()}.`,
      );
      return;
    }
    void run("link", async () => {
      const note = await doLink(item.id, { targetType, targetId, role, sortOrder });
      onSuccess(
        `${item.fileName} vinculada a ${TARGET_LABEL[targetType].toLowerCase()} ${targetId} como ${role === "main" ? "principal" : "secundária"}.${note ?? ""}`,
      );
    });
  };

  const replace = async (file: File) => {
    const invalid = await validate(file);
    if (invalid) {
      onError(invalid);
      return;
    }
    if (
      !window.confirm(
        `Substituir ${item.fileName} por ${file.name}? Os vínculos atuais (${item.links.length}) passam para a nova imagem.`,
      )
    )
      return;
    void run("replace", async () => {
      const newId = await uploadAndRegister(
        file,
        { rotateDeg: replaceRotate, cropSquare: replaceCrop, alt: alt || humanAlt(file.name) },
        () => undefined,
      );
      // Mesmo vínculo: recria cada vínculo na nova mídia e remove da antiga.
      for (const link of item.links) {
        await doLink(newId, {
          targetType: link.targetType,
          targetId: link.targetId,
          role: link.role,
          sortOrder: link.sortOrder,
        });
      }
      for (const link of item.links) await doUnlink(link);
      let oldNote = "";
      try {
        const del = rec(await callDelete({ data: { id: item.id } }));
        if (del["storage_deleted"] === false)
          oldNote =
            " O registro antigo foi apagado, mas o arquivo ficou órfão no storage (inofensivo).";
      } catch (e) {
        oldNote = ` A imagem antiga ficou sem vínculo e não pôde ser excluída (${errText(e)}); exclua manualmente se quiser.`;
      }
      refresh();
      onReplaced(newId);
      onSuccess(`Imagem substituída mantendo ${item.links.length} vínculo(s).${oldNote}`);
    });
  };

  const remove = () => {
    if (item.links.length) {
      onError(
        `“${item.fileName}” está em uso (${item.links.length} vínculo(s)) e não pode ser excluída. Desvincule primeiro.`,
      );
      return;
    }
    if (!window.confirm(`Excluir definitivamente “${item.fileName}”?`)) return;
    void run("delete", async () => {
      const del = rec(await callDelete({ data: { id: item.id } }));
      refresh();
      onClose();
      if (del["storage_deleted"] === false) {
        const paths = arr(del["paths"]).filter((x): x is string => typeof x === "string");
        const retry = paths.length ? await supabase.storage.from(BUCKET).remove(paths) : null;
        onSuccess(
          retry && !retry.error
            ? `“${item.fileName}” excluída (arquivo removido na segunda tentativa).`
            : `“${item.fileName}” excluída do centro de mídia, mas o arquivo ficou órfão no storage (inofensivo, não aparece na loja).`,
        );
        return;
      }
      onSuccess(`“${item.fileName}” excluída.`);
    });
  };

  return (
    <section className={card} aria-label={`Detalhe de ${item.fileName}`}>
      <div className="flex flex-wrap gap-4">
        <div className="w-40 shrink-0">
          {item.url || item.thumbUrl ? (
            <img
              src={item.url ?? item.thumbUrl}
              alt={item.alt || item.fileName}
              className="aspect-square w-full rounded-lg object-cover"
            />
          ) : (
            <span className="flex aspect-square w-full items-center justify-center rounded-lg bg-muted">
              <ImageOff className="size-8 text-muted-foreground" aria-hidden />
            </span>
          )}
          <p className="mt-2 text-xs break-all text-muted-foreground">
            {item.fileName}
            {item.width && item.height ? ` · ${item.width}×${item.height}` : ""}
            {item.sizeBytes ? ` · ${(item.sizeBytes / 1024).toFixed(0)} KB` : ""}
          </p>
        </div>

        <div className="min-w-64 flex-1 space-y-4">
          <div className="flex items-start justify-between gap-2">
            <h3 className="font-semibold">Mídia selecionada</h3>
            <button type="button" className={btn2} onClick={onClose} aria-label="Fechar detalhe">
              <X className="size-4" aria-hidden />
            </button>
          </div>

          <div className="flex flex-wrap items-end gap-2">
            <label className="min-w-56 flex-1 text-sm">
              Texto alternativo (alt)
              <input
                className={`${input} mt-1`}
                value={alt}
                onChange={(e) => setAlt(e.target.value)}
                placeholder="Ex.: Banana prata em cacho sobre fundo branco"
              />
            </label>
            <button
              type="button"
              className={btn2}
              disabled={busy !== null || alt === item.alt}
              onClick={() =>
                void run(
                  "alt",
                  async () => {
                    await callAlt({
                      data: { id: item.id, alt_text: alt.trim() ? alt.trim().slice(0, 300) : null },
                    });
                    refresh();
                  },
                  "Texto alternativo salvo.",
                )
              }
            >
              {busy === "alt" ? "Salvando…" : "Salvar alt"}
            </button>
          </div>

          <div>
            <h4 className="mb-2 text-sm font-semibold">Vínculos atuais ({item.links.length})</h4>
            {item.links.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                Sem vínculo — esta mídia não aparece na loja e pode ser excluída.
              </p>
            ) : (
              <ul className="space-y-2 text-sm">
                {[...item.links]
                  .sort((a, b) => a.sortOrder - b.sortOrder)
                  .map((link) => (
                    <li
                      key={link.id}
                      className="flex flex-wrap items-center gap-2 rounded-lg border border-border p-2"
                    >
                      <span className="min-w-40 flex-1">
                        <strong>{TARGET_LABEL[link.targetType]}:</strong>{" "}
                        {link.label ??
                          (link.targetType === "product"
                            ? (products.find((p) => p.id === link.targetId)?.name ?? link.targetId)
                            : link.targetType === "category"
                              ? (categories.find((c) => c.slug === link.targetId)?.name ??
                                link.targetId)
                              : link.targetId)}
                        {link.sku ? ` · SKU ${link.sku}` : ""}
                        {link.ean ? ` · EAN ${link.ean}` : ""}
                        <span className="block text-xs text-muted-foreground">
                          {link.role === "main" ? "Principal" : "Secundária"} · ordem{" "}
                          {link.sortOrder}
                        </span>
                      </span>
                      <button
                        type="button"
                        className={btn2}
                        disabled={busy !== null}
                        title="Alternar principal/secundária"
                        onClick={() =>
                          void run(
                            `role:${link.id}`,
                            async () => {
                              await doLink(item.id, {
                                targetType: link.targetType,
                                targetId: link.targetId,
                                role: link.role === "main" ? "secondary" : "main",
                                sortOrder: link.sortOrder,
                              });
                              await doUnlink(link);
                            },
                            "Papel do vínculo atualizado.",
                          )
                        }
                      >
                        {link.role === "main" ? "Tornar secundária" : "Tornar principal"}
                      </button>
                      <button
                        type="button"
                        className={btn2}
                        disabled={busy !== null}
                        aria-label="Subir na ordem"
                        title="Subir na ordem da galeria"
                        onClick={() =>
                          void run(`up:${link.id}`, () => moveLink(link, -1), "Ordem atualizada.")
                        }
                      >
                        <ArrowUp className="size-4" aria-hidden />
                      </button>
                      <button
                        type="button"
                        className={btn2}
                        disabled={busy !== null}
                        aria-label="Descer na ordem"
                        title="Descer na ordem da galeria"
                        onClick={() =>
                          void run(`down:${link.id}`, () => moveLink(link, 1), "Ordem atualizada.")
                        }
                      >
                        <ArrowDown className="size-4" aria-hidden />
                      </button>
                      <button
                        type="button"
                        className={btn2}
                        disabled={busy !== null}
                        onClick={() => {
                          if (
                            !window.confirm(
                              `Desvincular de ${TARGET_LABEL[link.targetType].toLowerCase()} ${link.label ?? link.targetId}?`,
                            )
                          )
                            return;
                          void run(`unlink:${link.id}`, () => doUnlink(link), "Vínculo removido.");
                        }}
                      >
                        <Unlink className="size-4" aria-hidden /> Desvincular
                      </button>
                    </li>
                  ))}
              </ul>
            )}
          </div>

          <div className="rounded-lg border border-border p-3">
            <h4 className="mb-2 text-sm font-semibold">Vincular a…</h4>
            <div className="flex flex-wrap gap-2 text-sm">
              <select
                className="rounded-md border border-input bg-background px-2 py-2"
                aria-label="Tipo de destino"
                value={targetType}
                onChange={(e) => setTargetType(e.target.value as TargetType)}
              >
                <option value="product">Produto</option>
                <option value="category">Categoria</option>
                <option value="banner">Banner (id)</option>
                <option value="recipe">Receita (id)</option>
              </select>
              {targetType === "product" && (
                <>
                  <input
                    className="min-w-40 flex-1 rounded-md border border-input bg-background px-2 py-2"
                    placeholder="Filtrar por nome, SKU ou EAN"
                    aria-label="Filtrar produtos"
                    value={productFilter}
                    onChange={(e) => setProductFilter(e.target.value)}
                  />
                  <select
                    className="min-w-56 flex-1 rounded-md border border-input bg-background px-2 py-2"
                    aria-label="Produto"
                    value={productId}
                    onChange={(e) => setProductId(e.target.value)}
                  >
                    <option value="">Escolha o produto…</option>
                    {filteredProducts.slice(0, 200).map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                        {p.sku ? ` (SKU ${p.sku})` : ""}
                        {p.ean ? ` (EAN ${p.ean})` : ""}
                      </option>
                    ))}
                  </select>
                </>
              )}
              {targetType === "category" && (
                <select
                  className="min-w-56 flex-1 rounded-md border border-input bg-background px-2 py-2"
                  aria-label="Categoria"
                  value={categorySlug}
                  onChange={(e) => setCategorySlug(e.target.value)}
                >
                  <option value="">Escolha a categoria…</option>
                  {categories.map((c) => (
                    <option key={c.slug} value={c.slug}>
                      {c.name} ({c.slug})
                    </option>
                  ))}
                </select>
              )}
              {(targetType === "banner" || targetType === "recipe") && (
                <input
                  className="min-w-56 flex-1 rounded-md border border-input bg-background px-2 py-2"
                  placeholder={`Id do ${TARGET_LABEL[targetType].toLowerCase()}`}
                  aria-label={`Id do ${TARGET_LABEL[targetType].toLowerCase()}`}
                  value={freeId}
                  onChange={(e) => setFreeId(e.target.value)}
                />
              )}
              <select
                className="rounded-md border border-input bg-background px-2 py-2"
                aria-label="Papel da imagem"
                value={role}
                onChange={(e) => setRole(e.target.value as Role)}
              >
                <option value="main">Principal</option>
                <option value="secondary">Secundária</option>
              </select>
              <label className="flex items-center gap-1">
                Ordem
                <input
                  type="number"
                  min={0}
                  className="w-20 rounded-md border border-input bg-background px-2 py-2"
                  value={sortOrder}
                  onChange={(e) => setSortOrder(Math.max(0, Number(e.target.value) || 0))}
                />
              </label>
              <button type="button" className={btn} disabled={busy !== null} onClick={submitLink}>
                {busy === "link" ? "Vinculando…" : "Vincular"}
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className={btn2}
              disabled={busy !== null}
              title="Girar a imagem substituta 90° antes de enviar"
              onClick={() => setReplaceRotate((d) => (d + 90) % 360)}
            >
              <RotateCw className="size-4" aria-hidden /> {replaceRotate}°
            </button>
            <button
              type="button"
              className={`${btn2} ${replaceCrop ? "bg-primary text-primary-foreground" : ""}`}
              aria-pressed={replaceCrop}
              disabled={busy !== null}
              title="Recortar a imagem substituta em quadrado antes de enviar"
              onClick={() => setReplaceCrop((v) => !v)}
            >
              <Crop className="size-4" aria-hidden /> Quadrado
            </button>
            <button
              type="button"
              className={btn2}
              disabled={busy !== null}
              onClick={() => replaceRef.current?.click()}
            >
              <Upload className="size-4" aria-hidden />
              {busy === "replace" ? "Substituindo…" : "Substituir imagem (mantém vínculos)"}
            </button>
            <input
              ref={replaceRef}
              type="file"
              accept="image/*"
              className="hidden"
              aria-label="Nova imagem substituta"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void replace(f);
                e.target.value = "";
              }}
            />
            <button
              type="button"
              className={`${btn2} ${item.links.length ? "opacity-50" : "text-destructive"}`}
              disabled={busy !== null}
              title={
                item.links.length
                  ? "Em uso: desvincule antes de excluir"
                  : "Excluir mídia sem vínculo"
              }
              onClick={remove}
            >
              <Trash2 className="size-4" aria-hidden />
              {busy === "delete" ? "Excluindo…" : "Excluir"}
              {item.links.length ? " (em uso)" : ""}
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
