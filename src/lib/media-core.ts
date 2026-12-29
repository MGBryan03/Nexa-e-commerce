/**
 * Regras puras da biblioteca de mídia (Fase 18) — sem React, sem rede, sem DOM.
 * Validação por conteúdo (magic bytes), dimensões, associação em massa por
 * SKU/EAN, busca, uso/referências, reordenação e srcset. O processamento de
 * pixels (canvas) vive em `media-process.ts`; upload/storage ficam fora daqui.
 *
 * Princípio: extensão e MIME declarados não provam nada — quem manda é o
 * conteúdo. Arquivo renomeado (ex.: executável como `.png`, PNG como `.jpg`)
 * é rejeitado, e SVG nunca é aceito (é XML executável, não imagem raster).
 */

export type MediaFormat = "jpeg" | "png" | "webp" | "gif" | "avif";
export type MediaVariantKind = "thumb" | "main";

export type MediaVariantConfig = {
  kind: MediaVariantKind;
  /** Maior lado da variante, em pixels (proporção preservada, sem ampliar). */
  maxDimension: number;
  /** Qualidade WebP 0..1 usada na geração da variante. */
  quality: number;
};

export const MEDIA_VARIANTS: readonly MediaVariantConfig[] = [
  { kind: "thumb", maxDimension: 320, quality: 0.8 },
  { kind: "main", maxDimension: 1200, quality: 0.85 },
] as const;

export const MEDIA_CONFIG = {
  /** Tamanho máximo do arquivo original: 8 MB. */
  maxBytes: 8 * 1024 * 1024,
  /** Maior lado aceito do original, em pixels. */
  maxDimension: 6000,
  acceptedFormats: ["jpeg", "png", "webp", "gif", "avif"] as readonly MediaFormat[],
  acceptedTypes: [
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/gif",
    "image/avif",
  ] as readonly string[],
  extensions: ["jpg", "jpeg", "png", "webp", "gif", "avif"] as readonly string[],
  variants: MEDIA_VARIANTS,
} as const;

/** Alias de `MEDIA_CONFIG` (nome usado pela UI do centro de mídia). */
export const MEDIA_LIMITS = MEDIA_CONFIG;

export type MediaLimits = {
  maxBytes: number;
  maxDimension: number;
};

export const FORMAT_MIME: Record<MediaFormat, string> = {
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
};

export const FORMAT_EXTENSIONS: Record<MediaFormat, readonly string[]> = {
  jpeg: ["jpg", "jpeg"],
  png: ["png"],
  webp: ["webp"],
  gif: ["gif"],
  avif: ["avif"],
};

const EXTENSION_FORMAT: Record<string, MediaFormat> = {
  jpg: "jpeg",
  jpeg: "jpeg",
  png: "png",
  webp: "webp",
  gif: "gif",
  avif: "avif",
};

const MIME_FORMAT: Record<string, MediaFormat> = {
  "image/jpeg": "jpeg",
  "image/jpg": "jpeg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
};

export type ImageDimensions = { width: number; height: number };

// ---------------------------------------------------------------------------
// Detecção por magic bytes
// ---------------------------------------------------------------------------

const ascii = (bytes: Uint8Array, start: number, length: number): string => {
  let out = "";
  for (let i = start; i < start + length && i < bytes.length; i++) {
    out += String.fromCharCode(bytes[i] ?? 0);
  }
  return out;
};

const hasBytes = (bytes: Uint8Array, offset: number, expected: readonly number[]): boolean =>
  expected.every((b, i) => bytes[offset + i] === b);

/**
 * Detecta o formato real pelos magic bytes. Retorna null para qualquer outra
 * coisa — incluindo SVG (`<svg`/`<?xml`), executáveis (`MZ`, ELF) e texto —
 * mesmo que o arquivo tenha sido renomeado para uma extensão de imagem.
 */
export function detectImageFormat(bytes: Uint8Array): MediaFormat | null {
  if (bytes.length < 3) return null;
  if (hasBytes(bytes, 0, [0xff, 0xd8, 0xff])) return "jpeg";
  if (hasBytes(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png";
  const head6 = ascii(bytes, 0, 6);
  if (head6 === "GIF87a" || head6 === "GIF89a") return "gif";
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP")
    return "webp";
  // AVIF é um box ISOBMFF: tamanho(4) + "ftyp" + major brand avif/avis.
  if (bytes.length >= 12 && ascii(bytes, 4, 4) === "ftyp") {
    const brand = ascii(bytes, 8, 4);
    if (brand === "avif" || brand === "avis") return "avif";
  }
  return null;
}

// ---------------------------------------------------------------------------
// Dimensões a partir do cabeçalho
// ---------------------------------------------------------------------------

const u16be = (b: Uint8Array, o: number) => ((b[o] ?? 0) << 8) | (b[o + 1] ?? 0);
const u32be = (b: Uint8Array, o: number) =>
  ((b[o] ?? 0) * 0x1000000 + ((b[o + 1] ?? 0) << 16) + ((b[o + 2] ?? 0) << 8) + (b[o + 3] ?? 0)) >>>
  0;
const u16le = (b: Uint8Array, o: number) => (b[o] ?? 0) | ((b[o + 1] ?? 0) << 8);
const u24le = (b: Uint8Array, o: number) =>
  (b[o] ?? 0) | ((b[o + 1] ?? 0) << 8) | ((b[o + 2] ?? 0) << 16);

const validDims = (width: number, height: number): ImageDimensions | null =>
  width > 0 && height > 0 ? { width, height } : null;

function pngDimensions(bytes: Uint8Array): ImageDimensions | null {
  // Assinatura(8) + tamanho do chunk(4) + "IHDR"(4) + largura(4 BE) + altura(4 BE)
  if (bytes.length < 24 || ascii(bytes, 12, 4) !== "IHDR") return null;
  return validDims(u32be(bytes, 16), u32be(bytes, 20));
}

function gifDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 10) return null;
  return validDims(u16le(bytes, 6), u16le(bytes, 8));
}

function jpegDimensions(bytes: Uint8Array): ImageDimensions | null {
  let offset = 2; // pula o SOI (FF D8)
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    // Pula bytes de preenchimento 0xFF repetidos.
    let markerAt = offset + 1;
    while (markerAt < bytes.length && bytes[markerAt] === 0xff) markerAt++;
    const marker = bytes[markerAt];
    if (marker === undefined || marker === 0xd9) return null; // fim sem SOF
    // Marcadores sem payload: TEM(01), RST0-7(D0-D7), SOI(D8).
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      offset = markerAt + 1;
      continue;
    }
    if (markerAt + 3 >= bytes.length) return null;
    const segmentLength = u16be(bytes, markerAt + 1); // inclui os 2 bytes do tamanho
    if (segmentLength < 2) return null;
    // SOF0-SOF15, exceto DHT(C4), JPG(C8) e DAC(CC): precisão(1)+altura(2)+largura(2)
    const isSof =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (markerAt + 8 >= bytes.length) return null;
      return validDims(u16be(bytes, markerAt + 6), u16be(bytes, markerAt + 4));
    }
    offset = markerAt + 1 + segmentLength;
  }
  return null;
}

function webpDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 21) return null;
  const chunk = ascii(bytes, 12, 4);
  if (chunk === "VP8X") {
    // Flags(4) + largura-1(3 LE) + altura-1(3 LE), a partir do byte 24.
    if (bytes.length < 30) return null;
    return validDims(u24le(bytes, 24) + 1, u24le(bytes, 27) + 1);
  }
  if (chunk === "VP8L") {
    // Assinatura 0x2F(1) + largura-1(14 bits) + altura-1(14 bits) empacotados LE.
    if (bytes.length < 25 || bytes[20] !== 0x2f) return null;
    const packed =
      (bytes[21] ?? 0) |
      ((bytes[22] ?? 0) << 8) |
      ((bytes[23] ?? 0) << 16) |
      ((bytes[24] ?? 0) << 24);
    return validDims((packed & 0x3fff) + 1, ((packed >> 14) & 0x3fff) + 1);
  }
  if (chunk === "VP8 ") {
    // Frame tag(3) + magic 9D 01 2A(3) + escala/largura(2 LE) + escala/altura(2 LE)
    if (bytes.length < 30 || !hasBytes(bytes, 23, [0x9d, 0x01, 0x2a])) return null;
    return validDims(u16le(bytes, 26) & 0x3fff, u16le(bytes, 28) & 0x3fff);
  }
  return null;
}

/**
 * Lê largura/altura do cabeçalho (PNG, JPEG, WebP, GIF). Retorna null se o
 * cabeçalho estiver truncado/corrompido — e sempre para AVIF, cujas dimensões
 * ficam num box `ispe` que não vale parsear aqui (quem decodifica confirma).
 */
export function parseDimensions(
  bytes: Uint8Array,
  format: MediaFormat | null = detectImageFormat(bytes),
): ImageDimensions | null {
  switch (format) {
    case "png":
      return pngDimensions(bytes);
    case "jpeg":
      return jpegDimensions(bytes);
    case "webp":
      return webpDimensions(bytes);
    case "gif":
      return gifDimensions(bytes);
    default:
      return null;
  }
}

/** Reduz (nunca amplia) para caber em `maxDimension`, preservando a proporção. */
export function fitDimensions(
  width: number,
  height: number,
  maxDimension: number,
): ImageDimensions {
  if (width <= 0 || height <= 0 || maxDimension <= 0) return { width: 0, height: 0 };
  const scale = Math.min(1, maxDimension / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

// ---------------------------------------------------------------------------
// Validação do arquivo
// ---------------------------------------------------------------------------

export type ValidateImageInput = {
  /** Conteúdo do arquivo (ou ao menos o início dele, para os magic bytes). */
  bytes: Uint8Array;
  /** Tamanho total em bytes; padrão: `bytes.length`. */
  size?: number;
  /** Nome do arquivo, com extensão. */
  name: string;
  /** MIME declarado (ex.: `file.type`); vazio/ausente não rejeita sozinho. */
  mime?: string | null;
};

export type ValidateImageResult = {
  ok: boolean;
  /** Erros em pt-BR, prontos para exibir. Vazio quando `ok`. */
  errors: string[];
  /** Formato real pelo conteúdo, ou null se não for imagem suportada. */
  format: MediaFormat | null;
  /** Dimensões do cabeçalho; null para AVIF ou cabeçalho ilegível. */
  dimensions: ImageDimensions | null;
  size: number;
  /**
   * true quando os magic bytes foram conferidos. false só na pré-checagem
   * síncrona de um `File` sem bytes lidos — nesse caso `ok` NÃO prova o
   * conteúdo; a conferência completa é `validateImageBlob`/`processImage`.
   */
  contentChecked: boolean;
};

/** Arquivo ainda sem bytes lidos (pré-checagem síncrona na UI). */
export type ValidateImageFileLike = {
  name: string;
  size: number;
  type?: string | null;
  bytes?: undefined;
};

const formatMb = (bytes: number) =>
  `${(bytes / (1024 * 1024)).toLocaleString("pt-BR", { maximumFractionDigits: 1 })} MB`;

export function fileExtension(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

/**
 * Valida um arquivo de imagem pelo conteúdo: formato suportado, tamanho,
 * dimensões e coerência entre conteúdo × extensão × MIME. Qualquer divergência
 * (arquivo renomeado) rejeita — o chamador não deve "corrigir" e aceitar.
 *
 * Sem `bytes` (um `File` cru, pré-checagem síncrona da UI) só confere
 * tamanho e coerência extensão × MIME, com `contentChecked: false` — quem
 * envia precisa da conferência de conteúdo (`validateImageBlob` ou o
 * `processImage`, que valida os bytes antes de gerar as variantes).
 */
export function validateImageFile(
  input: ValidateImageInput | ValidateImageFileLike,
  limits: MediaLimits = MEDIA_CONFIG,
): ValidateImageResult {
  if (!input.bytes) {
    const errors: string[] = [];
    const ext = fileExtension(input.name);
    const extFormat = EXTENSION_FORMAT[ext] ?? null;
    const mime =
      ("type" in input ? (input.type ?? "") : "").split(";")[0]?.trim().toLowerCase() ?? "";
    const mimeFormat = mime ? (MIME_FORMAT[mime] ?? null) : null;
    if (input.size <= 0) errors.push("O arquivo está vazio.");
    else if (input.size > limits.maxBytes)
      errors.push(
        `Arquivo muito grande (${formatMb(input.size)}). O tamanho máximo é ${formatMb(limits.maxBytes)}.`,
      );
    if (!extFormat)
      errors.push(
        "Formato não suportado. Envie uma imagem JPEG, PNG, WebP, GIF ou AVIF (SVG não é aceito).",
      );
    else if (mime && mimeFormat !== extFormat)
      errors.push(`O tipo declarado (${mime}) não corresponde à extensão ".${ext}".`);
    return {
      ok: errors.length === 0,
      errors,
      format: extFormat,
      dimensions: null,
      size: input.size,
      contentChecked: false,
    };
  }
  const errors: string[] = [];
  const size = input.size ?? input.bytes.length;
  const format = detectImageFormat(input.bytes);
  const dimensions = format ? parseDimensions(input.bytes, format) : null;

  if (size <= 0 || input.bytes.length === 0) {
    errors.push("O arquivo está vazio.");
  } else if (size > limits.maxBytes) {
    errors.push(
      `Arquivo muito grande (${formatMb(size)}). O tamanho máximo é ${formatMb(limits.maxBytes)}.`,
    );
  }

  if (!format) {
    errors.push(
      "O conteúdo do arquivo não é uma imagem suportada (JPEG, PNG, WebP, GIF ou AVIF). SVG e arquivos executáveis não são aceitos.",
    );
  } else {
    const ext = fileExtension(input.name);
    if (!ext) {
      errors.push("O arquivo não tem extensão. Renomeie com a extensão da imagem e tente de novo.");
    } else if (EXTENSION_FORMAT[ext] !== format) {
      errors.push(
        `A extensão ".${ext}" não corresponde ao conteúdo do arquivo (${format.toUpperCase()}). Arquivo renomeado não é aceito.`,
      );
    }

    const mime = (input.mime ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    if (mime && MIME_FORMAT[mime] !== format) {
      errors.push(
        `O tipo declarado (${mime}) não corresponde ao conteúdo do arquivo (${FORMAT_MIME[format]}).`,
      );
    }

    if (format !== "avif" && !dimensions) {
      errors.push("Não foi possível ler as dimensões da imagem. O arquivo pode estar corrompido.");
    }
    if (
      dimensions &&
      (dimensions.width > limits.maxDimension || dimensions.height > limits.maxDimension)
    ) {
      errors.push(
        `Imagem muito grande (${dimensions.width}×${dimensions.height}px). O maior lado permitido é ${limits.maxDimension}px.`,
      );
    }
  }

  return { ok: errors.length === 0, errors, format, dimensions, size, contentChecked: true };
}

/**
 * Validação completa de um `File`/`Blob`: lê os bytes e confere o conteúdo
 * (magic bytes, dimensões, divergência extensão/MIME). É a que vale antes do
 * upload; a síncrona sem bytes é só pré-checagem.
 */
/** Lê os bytes de um Blob (`arrayBuffer`, com fallback para `FileReader`). */
export async function readBlobBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === "function") {
    return new Uint8Array(await blob.arrayBuffer());
  }
  if (typeof FileReader === "undefined") {
    throw new Error("Este ambiente não consegue ler o conteúdo do arquivo.");
  }
  const buffer = await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(new Error("Falha ao ler o arquivo."));
    reader.readAsArrayBuffer(blob);
  });
  return new Uint8Array(buffer);
}

export async function validateImageBlob(
  file: Blob & { name?: string },
  limits: MediaLimits = MEDIA_CONFIG,
): Promise<ValidateImageResult> {
  const bytes = await readBlobBytes(file);
  const detected = detectImageFormat(bytes);
  return validateImageFile(
    {
      bytes,
      size: file.size,
      name: file.name ?? `imagem.${detected ? FORMAT_EXTENSIONS[detected][0] : "bin"}`,
      mime: file.type || null,
    },
    limits,
  );
}

// ---------------------------------------------------------------------------
// Associação em massa por SKU/EAN no nome do arquivo
// ---------------------------------------------------------------------------

export type MediaProductRef = {
  id: string;
  name?: string | null;
  sku?: string | null;
  barcode?: string | null;
  /** Alias de `barcode` (nome usado no catálogo/admin). */
  ean?: string | null;
};

export type MediaMatch = {
  status: "unique" | "ambiguous" | "none";
  productIds: string[];
  matches: { productId: string; via: "sku" | "barcode"; value: string }[];
};

/** Maiúsculas e separadores (`- _ . espaço`) unificados em `-`. */
const normalizeCode = (value: string): string =>
  value
    .trim()
    .toUpperCase()
    .replace(/[\s_.\-/\\]+/g, "-")
    .replace(/^-+|-+$/g, "");

const alnumOnly = (value: string): string => value.toUpperCase().replace(/[^A-Z0-9]/g, "");

const isAlnum = (ch: string | undefined): boolean => ch !== undefined && /[A-Z0-9]/.test(ch);

/**
 * O código aparece como token exato no nome? Vale `BAN-500.jpg`,
 * `foto_BAN_500_1.jpg` e `BAN500.jpg` para o SKU `BAN-500`; não vale
 * `BAN-5000.jpg` nem `XBAN-500.jpg` (substring de token maior não conta).
 */
function filenameHasCode(filename: string, code: string): boolean {
  const stem = filename.replace(/\.[^.\\/]*$/, "");
  const normalizedStem = normalizeCode(stem);
  const normalizedCode = normalizeCode(code);
  if (!normalizedCode) return false;

  let from = 0;
  for (;;) {
    const at = normalizedStem.indexOf(normalizedCode, from);
    if (at === -1) break;
    const before = normalizedStem[at - 1];
    const after = normalizedStem[at + normalizedCode.length];
    if (!isAlnum(before) && !isAlnum(after)) return true;
    from = at + 1;
  }
  // Variante sem separadores: token "BAN500" para o SKU "BAN-500".
  const compact = alnumOnly(code);
  if (compact && compact !== normalizedCode) {
    return stem
      .toUpperCase()
      .split(/[^A-Z0-9]+/)
      .some((token) => token === compact);
  }
  return false;
}

/**
 * Casa um nome de arquivo com produtos por token exato de SKU ou código de
 * barras (EAN). Mais de um produto casando (SKU duplicado, dois códigos no
 * nome) é `ambiguous` — nunca escolhe um por conta própria.
 */
export function matchMediaToProducts(
  filename: string,
  products: readonly MediaProductRef[],
): MediaMatch {
  const matches: MediaMatch["matches"] = [];
  for (const product of products) {
    if (product.sku && filenameHasCode(filename, product.sku)) {
      matches.push({ productId: product.id, via: "sku", value: product.sku });
    } else {
      const barcode = product.barcode ?? product.ean;
      if (barcode && filenameHasCode(filename, barcode)) {
        matches.push({ productId: product.id, via: "barcode", value: barcode });
      }
    }
  }
  const productIds = [...new Set(matches.map((m) => m.productId))];
  return {
    status: productIds.length === 1 ? "unique" : productIds.length > 1 ? "ambiguous" : "none",
    productIds,
    matches,
  };
}

export type BulkAssociationFile =
  string | { name?: string; fileName?: string; mediaId?: string; id?: string };

export type BulkAssociationItem = {
  filename: string;
  /** Alias de `filename` (nome usado pela UI). */
  fileName: string;
  /** Id da mídia já registrada, quando informado na entrada; senão null. */
  mediaId: string | null;
  status: MediaMatch["status"];
  productIds: string[];
  /** Preenchido só quando `status === "unique"`; senão null (decisão manual). */
  productId: string | null;
  matches: MediaMatch["matches"];
  /** Candidatos para a revisão manual dos ambíguos. */
  candidates: { productId: string; name: string | null }[];
};

export type BulkAssociationPlan = {
  items: BulkAssociationItem[];
  /** Atalhos por status (mesmos objetos de `items`). */
  matched: BulkAssociationItem[];
  ambiguous: BulkAssociationItem[];
  unmatched: BulkAssociationItem[];
  summary: { total: number; unique: number; ambiguous: number; none: number };
  /** Arquivos que cairiam em cada produto (só associações únicas). */
  byProduct: Record<string, string[]>;
};

/**
 * Prévia da associação em massa: o que casaria, o que é ambíguo e o que não
 * casou — sem aplicar nada. A UI confirma antes de gravar.
 */
export function planBulkAssociation(
  files: readonly BulkAssociationFile[],
  products: readonly MediaProductRef[],
): BulkAssociationPlan {
  const productById = new Map(products.map((p) => [p.id, p]));
  const items: BulkAssociationItem[] = files.map((file) => {
    const filename = typeof file === "string" ? file : (file.name ?? file.fileName ?? "");
    const mediaId = typeof file === "string" ? null : (file.mediaId ?? file.id ?? null);
    const match = matchMediaToProducts(filename, products);
    return {
      filename,
      fileName: filename,
      mediaId,
      status: match.status,
      productIds: match.productIds,
      productId: match.status === "unique" ? (match.productIds[0] ?? null) : null,
      matches: match.matches,
      candidates: match.productIds.map((productId) => ({
        productId,
        name: productById.get(productId)?.name ?? null,
      })),
    };
  });
  const byProduct: Record<string, string[]> = {};
  for (const item of items) {
    if (item.productId) (byProduct[item.productId] ??= []).push(item.filename);
  }
  return {
    items,
    matched: items.filter((i) => i.status === "unique"),
    ambiguous: items.filter((i) => i.status === "ambiguous"),
    unmatched: items.filter((i) => i.status === "none"),
    summary: {
      total: items.length,
      unique: items.filter((i) => i.status === "unique").length,
      ambiguous: items.filter((i) => i.status === "ambiguous").length,
      none: items.filter((i) => i.status === "none").length,
    },
    byProduct,
  };
}

// ---------------------------------------------------------------------------
// Busca na biblioteca
// ---------------------------------------------------------------------------

export type MediaAssetRef = {
  id?: string;
  name?: string | null;
  filename?: string | null;
  url?: string | null;
  alt?: string | null;
  productId?: string | null;
  product_id?: string | null;
  productIds?: readonly string[] | null;
  /** Campos textuais já achatados pela UI (busca sem passar `products`). */
  productName?: string | null;
  productNames?: string | null;
  sku?: string | null;
  skus?: string | null;
  ean?: string | null;
  eans?: string | null;
  barcode?: string | null;
};

/** Minúsculas sem acentos, para busca tolerante ("acucar" acha "Açúcar"). */
export const normalizeSearchText = (value: string): string =>
  value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/**
 * Filtra a biblioteca por texto livre: nome do arquivo, alt, URL e — via
 * produto vinculado — nome, SKU e EAN do produto. Todos os termos da busca
 * precisam casar (E lógico). Busca vazia devolve tudo.
 */
export function filterMedia<T extends MediaAssetRef>(
  assets: readonly T[],
  query: string,
  products: readonly MediaProductRef[] = [],
): T[] {
  const terms = normalizeSearchText(query).split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [...assets];
  const productById = new Map(products.map((p) => [p.id, p]));

  return assets.filter((asset) => {
    const linkedIds = [
      ...(asset.productId ? [asset.productId] : []),
      ...(asset.product_id ? [asset.product_id] : []),
      ...(asset.productIds ?? []),
    ];
    const haystack = normalizeSearchText(
      [
        asset.name ?? "",
        asset.filename ?? "",
        asset.url ?? "",
        asset.alt ?? "",
        asset.productName ?? "",
        asset.productNames ?? "",
        asset.sku ?? "",
        asset.skus ?? "",
        asset.ean ?? "",
        asset.eans ?? "",
        asset.barcode ?? "",
        ...linkedIds.flatMap((id) => {
          const p = productById.get(id);
          return p ? [p.name ?? "", p.sku ?? "", p.barcode ?? "", p.ean ?? ""] : [];
        }),
      ].join(" "),
    );
    return terms.every((term) => haystack.includes(term));
  });
}

// ---------------------------------------------------------------------------
// Uso / referências (proteção contra excluir mídia em uso)
// ---------------------------------------------------------------------------

export type MediaUsageRefs = {
  products?: readonly unknown[];
  categories?: readonly unknown[];
  banners?: readonly unknown[];
  recipes?: readonly unknown[];
};

export type MediaUsage = {
  inUse: boolean;
  total: number;
  counts: { products: number; categories: number; banners: number; recipes: number };
  refs: { kind: keyof MediaUsageRefs; id: string | null; name: string | null }[];
};

/**
 * Chave de comparação de URL: caminho decodificado, sem query/hash — assim a
 * mesma imagem com `?token=...` ou host diferente ainda conta como em uso
 * (conservador de propósito: errar para "em uso" protege a exclusão).
 */
function urlKey(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return "";
  try {
    return decodeURIComponent(new URL(trimmed, "https://media.invalid").pathname);
  } catch {
    return trimmed.split(/[?#]/)[0] ?? trimmed;
  }
}

function collectStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > 4 || value == null) return;
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, depth + 1);
  } else if (typeof value === "object") {
    for (const item of Object.values(value)) collectStrings(item, out, depth + 1);
  }
}

/** Onde a mídia é referenciada (produto, categoria, banner, receita). */
export function findMediaUsage(url: string, refs: MediaUsageRefs): MediaUsage {
  const key = urlKey(url);
  const kinds = ["products", "categories", "banners", "recipes"] as const;
  const counts = { products: 0, categories: 0, banners: 0, recipes: 0 };
  const found: MediaUsage["refs"] = [];
  if (!key) return { inUse: false, total: 0, counts, refs: found };

  for (const kind of kinds) {
    for (const entry of refs[kind] ?? []) {
      const strings: string[] = [];
      collectStrings(entry, strings);
      if (!strings.some((s) => urlKey(s) === key)) continue;
      counts[kind]++;
      const record = (entry ?? {}) as Record<string, unknown>;
      found.push({
        kind,
        id: typeof record["id"] === "string" ? record["id"] : null,
        name:
          typeof record["name"] === "string"
            ? record["name"]
            : typeof record["title"] === "string"
              ? record["title"]
              : null,
      });
    }
  }
  const total = kinds.reduce((sum, kind) => sum + counts[kind], 0);
  return { inUse: total > 0, total, counts, refs: found };
}

/** A mídia está referenciada em algum lugar? (Bloqueia exclusão.) */
export function isMediaInUse(url: string, refs: MediaUsageRefs): boolean {
  return findMediaUsage(url, refs).inUse;
}

// ---------------------------------------------------------------------------
// Reordenação (galeria do produto)
// ---------------------------------------------------------------------------

/** Move um item de posição, sem mutar o array. Índices inválidos = cópia igual. */
export function moveItem<T>(items: readonly T[], fromIndex: number, toIndex: number): T[] {
  const next = [...items];
  if (
    !Number.isInteger(fromIndex) ||
    !Number.isInteger(toIndex) ||
    fromIndex < 0 ||
    fromIndex >= next.length ||
    toIndex < 0 ||
    toIndex >= next.length ||
    fromIndex === toIndex
  ) {
    return next;
  }
  const [moved] = next.splice(fromIndex, 1);
  if (moved !== undefined) next.splice(toIndex, 0, moved);
  return next;
}

/** Move o item com esse `id` uma casa para cima (-1) ou para baixo (+1). */
export function moveItemById<T extends { id: string }>(
  items: readonly T[],
  id: string,
  direction: -1 | 1,
): T[] {
  const index = items.findIndex((item) => item.id === id);
  if (index === -1) return [...items];
  return moveItem(items, index, index + direction);
}

/**
 * Reordena conforme `orderedIds` (ex.: ordem vinda do arrastar-e-soltar).
 * Ids desconhecidos/duplicados são ignorados; itens fora da lista mantêm a
 * ordem relativa no fim — nada some da galeria.
 */
export function reorderByIds<T extends { id: string }>(
  items: readonly T[],
  orderedIds: readonly string[],
): T[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  const seen = new Set<string>();
  const next: T[] = [];
  for (const id of orderedIds) {
    const item = byId.get(id);
    if (item && !seen.has(id)) {
      seen.add(id);
      next.push(item);
    }
  }
  for (const item of items) {
    if (!seen.has(item.id)) next.push(item);
  }
  return next;
}

// ---------------------------------------------------------------------------
// srcset
// ---------------------------------------------------------------------------

export type SrcSetVariant = {
  url: string;
  width?: number | null;
  kind?: MediaVariantKind | string | null;
  maxDimension?: number | null;
};

const variantWidth = (variant: SrcSetVariant): number | null => {
  if (variant.width && variant.width > 0) return Math.round(variant.width);
  if (variant.maxDimension && variant.maxDimension > 0) return Math.round(variant.maxDimension);
  const known = MEDIA_VARIANTS.find((v) => v.kind === variant.kind);
  return known ? known.maxDimension : null;
};

/**
 * Monta o `srcset` a partir das variantes. Aceita lista de `{url, width}` ou
 * mapa por variante (`{thumb: url, main: url}` / `{thumb: {url, width}}`),
 * usando 320/1200 como largura padrão de thumb/main. Ordena por largura,
 * remove duplicadas e ignora URLs vazias.
 */
export function buildSrcSet(
  variants:
    | readonly SrcSetVariant[]
    | Partial<Record<MediaVariantKind, string | SrcSetVariant | null | undefined>>,
): string {
  const list: SrcSetVariant[] = Array.isArray(variants)
    ? [...variants]
    : (Object.entries(variants) as [MediaVariantKind, string | SrcSetVariant | null | undefined][])
        .filter(([, v]) => v != null)
        .map(([kind, v]) => (typeof v === "string" ? { url: v, kind } : { kind, ...v }));

  const byWidth = new Map<number, string>();
  for (const variant of list) {
    const url = variant.url?.trim();
    const width = variantWidth(variant);
    if (!url || !width || byWidth.has(width)) continue;
    byWidth.set(width, `${url.replace(/ /g, "%20")} ${width}w`);
  }
  return [...byWidth.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, entry]) => entry)
    .join(", ");
}
