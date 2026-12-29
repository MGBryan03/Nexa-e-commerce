import { describe, expect, it } from "vitest";
import {
  MEDIA_CONFIG,
  MEDIA_LIMITS,
  buildSrcSet,
  detectImageFormat,
  filterMedia,
  findMediaUsage,
  fitDimensions,
  isMediaInUse,
  matchMediaToProducts,
  moveItem,
  moveItemById,
  parseDimensions,
  planBulkAssociation,
  reorderByIds,
  validateImageBlob,
  validateImageFile,
  type MediaProductRef,
} from "./media-core";

const bytes = (...values: number[]) => new Uint8Array(values);
const text = (value: string) => new TextEncoder().encode(value);
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};
const u32be = (n: number) =>
  bytes((n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
const u16be = (n: number) => bytes((n >> 8) & 0xff, n & 0xff);
const u16le = (n: number) => bytes(n & 0xff, (n >> 8) & 0xff);

const pngBytes = (width: number, height: number) =>
  concat(
    bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    u32be(13),
    text("IHDR"),
    u32be(width),
    u32be(height),
    bytes(8, 6, 0, 0, 0, 0, 0, 0, 0),
  );

const jpegBytes = (width: number, height: number) =>
  concat(
    bytes(0xff, 0xd8), // SOI
    bytes(0xff, 0xe0),
    u16be(16),
    text("JFIF\0"),
    bytes(1, 1, 0, 0, 1, 0, 1, 0, 0), // APP0
    bytes(0xff, 0xc0),
    u16be(17),
    bytes(8),
    u16be(height),
    u16be(width),
    bytes(3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1), // SOF0
    bytes(0xff, 0xd9),
  );

const gifBytes = (width: number, height: number) =>
  concat(text("GIF89a"), u16le(width), u16le(height), bytes(0x70, 0, 0));

const webpVp8xBytes = (width: number, height: number) =>
  concat(
    text("RIFF"),
    u32be(22),
    text("WEBP"),
    text("VP8X"),
    u32be(10),
    bytes(0, 0, 0, 0),
    bytes((width - 1) & 0xff, ((width - 1) >> 8) & 0xff, ((width - 1) >> 16) & 0xff),
    bytes((height - 1) & 0xff, ((height - 1) >> 8) & 0xff, ((height - 1) >> 16) & 0xff),
  );

const webpVp8lBytes = (width: number, height: number) => {
  const packed = (width - 1) | ((height - 1) << 14);
  return concat(
    text("RIFF"),
    u32be(17),
    text("WEBP"),
    text("VP8L"),
    u32be(5),
    bytes(0x2f, packed & 0xff, (packed >> 8) & 0xff, (packed >> 16) & 0xff, (packed >> 24) & 0xff),
  );
};

const webpVp8Bytes = (width: number, height: number) =>
  concat(
    text("RIFF"),
    u32be(22),
    text("WEBP"),
    text("VP8 "),
    u32be(10),
    bytes(0, 0, 0),
    bytes(0x9d, 0x01, 0x2a),
    u16le(width),
    u16le(height),
  );

const avifBytes = () =>
  concat(u32be(24), text("ftyp"), text("avif"), u32be(0), text("avif"), text("mif1"));

describe("detectImageFormat", () => {
  it("detecta os formatos aceitos pelos magic bytes", () => {
    expect(detectImageFormat(jpegBytes(10, 10))).toBe("jpeg");
    expect(detectImageFormat(pngBytes(10, 10))).toBe("png");
    expect(detectImageFormat(gifBytes(10, 10))).toBe("gif");
    expect(detectImageFormat(webpVp8xBytes(10, 10))).toBe("webp");
    expect(detectImageFormat(avifBytes())).toBe("avif");
  });

  it("rejeita SVG, executável e conteúdo falso/renomeado", () => {
    expect(detectImageFormat(text('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBeNull();
    expect(detectImageFormat(text('<?xml version="1.0"?><svg></svg>'))).toBeNull();
    expect(detectImageFormat(concat(text("MZ"), bytes(0x90, 0, 3, 0, 0, 0)))).toBeNull(); // .exe
    expect(detectImageFormat(bytes(0x7f, 0x45, 0x4c, 0x46))).toBeNull(); // ELF
    expect(detectImageFormat(text("isto não é uma imagem"))).toBeNull();
    expect(detectImageFormat(bytes(0xff, 0xd8))).toBeNull(); // truncado
    expect(detectImageFormat(new Uint8Array())).toBeNull();
  });
});

describe("parseDimensions", () => {
  it("lê dimensões de PNG, JPEG, GIF e WebP (VP8X/VP8L/VP8)", () => {
    expect(parseDimensions(pngBytes(800, 600), "png")).toEqual({ width: 800, height: 600 });
    expect(parseDimensions(jpegBytes(1024, 768), "jpeg")).toEqual({ width: 1024, height: 768 });
    expect(parseDimensions(gifBytes(320, 240), "gif")).toEqual({ width: 320, height: 240 });
    expect(parseDimensions(webpVp8xBytes(1200, 900), "webp")).toEqual({ width: 1200, height: 900 });
    expect(parseDimensions(webpVp8lBytes(640, 480), "webp")).toEqual({ width: 640, height: 480 });
    expect(parseDimensions(webpVp8Bytes(500, 375), "webp")).toEqual({ width: 500, height: 375 });
  });

  it("detecta o formato sozinho e retorna null para truncado/AVIF", () => {
    expect(parseDimensions(pngBytes(10, 20))).toEqual({ width: 10, height: 20 });
    expect(parseDimensions(pngBytes(10, 20).slice(0, 16), "png")).toBeNull();
    expect(parseDimensions(avifBytes(), "avif")).toBeNull();
    expect(parseDimensions(text("nada"), null)).toBeNull();
  });
});

describe("validateImageFile", () => {
  it("aceita imagem coerente e expõe formato/dimensões", () => {
    const result = validateImageFile({
      bytes: pngBytes(800, 600),
      name: "banana.png",
      mime: "image/png",
    });
    expect(result).toMatchObject({
      ok: true,
      errors: [],
      format: "png",
      dimensions: { width: 800, height: 600 },
    });
  });

  it("rejeita executável e SVG renomeados para .png", () => {
    const exe = validateImageFile({
      bytes: concat(text("MZ"), bytes(0x90, 0, 3, 0)),
      name: "foto.png",
      mime: "image/png",
    });
    expect(exe.ok).toBe(false);
    expect(exe.format).toBeNull();

    const svg = validateImageFile({
      bytes: text("<svg></svg>"),
      name: "logo.png",
      mime: "image/png",
    });
    expect(svg.ok).toBe(false);
  });

  it("rejeita extensão divergente do conteúdo", () => {
    const result = validateImageFile({
      bytes: pngBytes(10, 10),
      name: "foto.jpg",
      mime: "image/png",
    });
    expect(result.ok).toBe(false);
    expect(result.errors.join(" ")).toContain('".jpg"');
  });

  it("rejeita MIME divergente do conteúdo", () => {
    const result = validateImageFile({
      bytes: jpegBytes(10, 10),
      name: "foto.jpg",
      mime: "image/png",
    });
    expect(result.ok).toBe(false);
    expect(result.errors.join(" ")).toContain("image/png");
  });

  it("rejeita acima de 8 MB e acima de 6000px, e arquivo vazio", () => {
    expect(
      validateImageFile({
        bytes: pngBytes(10, 10),
        size: MEDIA_CONFIG.maxBytes + 1,
        name: "foto.png",
        mime: "image/png",
      }).ok,
    ).toBe(false);
    expect(
      validateImageFile({ bytes: pngBytes(6001, 10), name: "foto.png", mime: "image/png" }).ok,
    ).toBe(false);
    expect(validateImageFile({ bytes: new Uint8Array(), name: "foto.png" }).ok).toBe(false);
  });

  it("aceita AVIF sem dimensões de cabeçalho e MIME ausente", () => {
    const result = validateImageFile({ bytes: avifBytes(), name: "foto.avif", mime: "" });
    expect(result.ok).toBe(true);
    expect(result.dimensions).toBeNull();
  });
});

const products: MediaProductRef[] = [
  { id: "p1", name: "Banana Prata 500g", sku: "BAN-500", barcode: "7891234567890" },
  { id: "p2", name: "Maçã Fuji 1kg", sku: "MAC-1000", barcode: "7891234567891" },
  { id: "p3", name: "Banana Prata (outra loja)", sku: "BAN-500", barcode: null },
];

describe("matchMediaToProducts", () => {
  it("casa único por SKU e por EAN, com variações de separador", () => {
    expect(matchMediaToProducts("MAC-1000.jpg", products)).toMatchObject({
      status: "unique",
      productIds: ["p2"],
    });
    expect(matchMediaToProducts("foto_7891234567891_1.png", products)).toMatchObject({
      status: "unique",
      productIds: ["p2"],
    });
    expect(matchMediaToProducts("mac_1000-frente.webp", [products[1]!]).status).toBe("unique");
    expect(matchMediaToProducts("MAC1000.webp", [products[1]!]).status).toBe("unique");
  });

  it("ambíguo quando o SKU existe em dois produtos ou há dois códigos no nome", () => {
    const dup = matchMediaToProducts("BAN-500.jpg", products);
    expect(dup.status).toBe("ambiguous");
    expect(dup.productIds).toEqual(["p1", "p3"]);

    const twoCodes = matchMediaToProducts("MAC-1000-e-7891234567890.jpg", products);
    expect(twoCodes.status).toBe("ambiguous");
  });

  it("nenhum quando é substring de token maior ou código inexistente", () => {
    expect(matchMediaToProducts("MAC-10000.jpg", products).status).toBe("none");
    expect(matchMediaToProducts("XMAC-1000.jpg", products).status).toBe("none");
    expect(matchMediaToProducts("foto-generica.jpg", products)).toMatchObject({
      status: "none",
      productIds: [],
    });
  });
});

describe("planBulkAssociation", () => {
  it("monta a prévia com resumo e agrupamento por produto", () => {
    const plan = planBulkAssociation(
      ["MAC-1000.jpg", "MAC-1000-2.jpg", "BAN-500.jpg", "sem-codigo.jpg"],
      products,
    );
    expect(plan.summary).toEqual({ total: 4, unique: 2, ambiguous: 1, none: 1 });
    expect(plan.byProduct).toEqual({ p2: ["MAC-1000.jpg", "MAC-1000-2.jpg"] });
    expect(plan.items[2]).toMatchObject({ status: "ambiguous", productId: null });
    expect(plan.items[0]).toMatchObject({ status: "unique", productId: "p2" });
  });
});

describe("filterMedia", () => {
  const assets = [
    {
      id: "a1",
      filename: "banana-frente.webp",
      url: "https://cdn.exemplo/a1.webp",
      productId: "p1",
    },
    { id: "a2", filename: "maca.webp", url: "https://cdn.exemplo/a2.webp", product_id: "p2" },
    { id: "a3", filename: "banner-natal.webp", url: "https://cdn.exemplo/a3.webp" },
  ];

  it("busca por nome do arquivo, produto, SKU e EAN (sem acento/caixa)", () => {
    expect(filterMedia(assets, "banana", products).map((a) => a.id)).toEqual(["a1"]);
    expect(filterMedia(assets, "maçã fuji", products).map((a) => a.id)).toEqual(["a2"]);
    expect(filterMedia(assets, "MAC-1000", products).map((a) => a.id)).toEqual(["a2"]);
    expect(filterMedia(assets, "7891234567890", products).map((a) => a.id)).toEqual(["a1"]);
    expect(filterMedia(assets, "natal", products).map((a) => a.id)).toEqual(["a3"]);
    expect(filterMedia(assets, "inexistente", products)).toEqual([]);
    expect(filterMedia(assets, "  ", products)).toHaveLength(3);
  });
});

describe("isMediaInUse / findMediaUsage", () => {
  const url = "https://cdn.exemplo.com/media/banana.webp";
  const refs = {
    products: [
      { id: "p1", name: "Banana", image_url: url },
      { id: "p2", name: "Maçã", images: [{ url: "https://cdn.exemplo.com/media/maca.webp" }] },
    ],
    categories: [{ id: "c1", name: "Frutas", image_url: "/media/banana.webp" }],
    banners: [{ id: "b1", title: "Natal", image_url: `${url}?token=abc` }],
    recipes: [
      { id: "r1", name: "Vitamina", photo_url: "https://cdn.exemplo.com/media/outra.webp" },
    ],
  };

  it("detecta uso em produto/categoria/banner, ignorando query e host", () => {
    expect(isMediaInUse(url, refs)).toBe(true);
    const usage = findMediaUsage(url, refs);
    expect(usage.counts).toEqual({ products: 1, categories: 1, banners: 1, recipes: 0 });
    expect(usage.total).toBe(3);
    expect(usage.refs.map((r) => r.id)).toEqual(["p1", "c1", "b1"]);
  });

  it("mídia sem referência não está em uso", () => {
    expect(isMediaInUse("https://cdn.exemplo.com/media/livre.webp", refs)).toBe(false);
    expect(isMediaInUse("", refs)).toBe(false);
  });
});

describe("reorder/move", () => {
  const items = [{ id: "a" }, { id: "b" }, { id: "c" }];

  it("moveItem move sem mutar e ignora índices inválidos", () => {
    expect(moveItem(items, 0, 2).map((i) => i.id)).toEqual(["b", "c", "a"]);
    expect(moveItem(items, 2, 0).map((i) => i.id)).toEqual(["c", "a", "b"]);
    expect(moveItem(items, -1, 1).map((i) => i.id)).toEqual(["a", "b", "c"]);
    expect(items.map((i) => i.id)).toEqual(["a", "b", "c"]);
  });

  it("moveItemById sobe/desce e para nas pontas", () => {
    expect(moveItemById(items, "b", -1).map((i) => i.id)).toEqual(["b", "a", "c"]);
    expect(moveItemById(items, "b", 1).map((i) => i.id)).toEqual(["a", "c", "b"]);
    expect(moveItemById(items, "a", -1).map((i) => i.id)).toEqual(["a", "b", "c"]);
    expect(moveItemById(items, "zzz", 1).map((i) => i.id)).toEqual(["a", "b", "c"]);
  });

  it("reorderByIds aplica a ordem e mantém o resto no fim", () => {
    expect(reorderByIds(items, ["c", "a"]).map((i) => i.id)).toEqual(["c", "a", "b"]);
    expect(reorderByIds(items, ["c", "c", "zzz", "b", "a"]).map((i) => i.id)).toEqual([
      "c",
      "b",
      "a",
    ]);
  });
});

describe("buildSrcSet / fitDimensions", () => {
  it("monta srcset ordenado, sem duplicar largura", () => {
    expect(
      buildSrcSet([
        { url: "https://cdn.exemplo/main.webp", width: 1200 },
        { url: "https://cdn.exemplo/thumb.webp", width: 320 },
        { url: "https://cdn.exemplo/outra.webp", width: 320 },
        { url: "", width: 640 },
      ]),
    ).toBe("https://cdn.exemplo/thumb.webp 320w, https://cdn.exemplo/main.webp 1200w");
  });

  it("aceita mapa por variante com larguras padrão 320/1200", () => {
    expect(buildSrcSet({ thumb: "/t.webp", main: "/m.webp" })).toBe("/t.webp 320w, /m.webp 1200w");
    expect(buildSrcSet({ main: { url: "/m.webp", width: 900 } })).toBe("/m.webp 900w");
    expect(buildSrcSet([])).toBe("");
  });

  it("fitDimensions reduz preservando proporção e nunca amplia", () => {
    expect(fitDimensions(2400, 1200, 1200)).toEqual({ width: 1200, height: 600 });
    expect(fitDimensions(800, 600, 1200)).toEqual({ width: 800, height: 600 });
    expect(fitDimensions(600, 2400, 320)).toEqual({ width: 80, height: 320 });
  });
});

describe("MEDIA_CONFIG", () => {
  it("limites da fase: 8 MB, 6000px, thumb 320, main 1200", () => {
    expect(MEDIA_CONFIG.maxBytes).toBe(8 * 1024 * 1024);
    expect(MEDIA_CONFIG.maxDimension).toBe(6000);
    expect(MEDIA_CONFIG.variants).toEqual([
      { kind: "thumb", maxDimension: 320, quality: 0.8 },
      { kind: "main", maxDimension: 1200, quality: 0.85 },
    ]);
  });
});

describe("compatibilidade com a UI do centro de mídia", () => {
  it("MEDIA_LIMITS expõe maxBytes/tipos aceitos", () => {
    expect(MEDIA_LIMITS.maxBytes).toBe(MEDIA_CONFIG.maxBytes);
    expect(MEDIA_LIMITS.acceptedTypes).toContain("image/webp");
    expect(MEDIA_LIMITS.extensions).toContain("avif");
  });

  it("casa por ean (alias de barcode) e plano traz mediaId/matched/ambiguous/unmatched", () => {
    const plan = planBulkAssociation(
      [
        { mediaId: "m1", fileName: "7891234567891.jpg" },
        { mediaId: "m2", fileName: "BAN-500.jpg" },
        { mediaId: "m3", fileName: "nada.jpg" },
      ],
      [
        { id: "p2", name: "Maçã", sku: "MAC-1000", ean: "7891234567891" },
        { id: "p1", name: "Banana", sku: "BAN-500" },
        { id: "p3", name: "Banana 2", sku: "BAN-500" },
      ],
    );
    expect(plan.matched.map((i) => i.mediaId)).toEqual(["m1"]);
    expect(plan.ambiguous[0]?.candidates.map((c) => c.productId)).toEqual(["p1", "p3"]);
    expect(plan.unmatched.map((i) => i.mediaId)).toEqual(["m3"]);
  });

  it("pré-checagem síncrona sem bytes marca contentChecked=false", () => {
    const pre = validateImageFile({ name: "foto.png", size: 100, type: "image/png" });
    expect(pre.ok).toBe(true);
    expect(pre.contentChecked).toBe(false);
    expect(validateImageFile({ name: "foto.svg", size: 100, type: "image/svg+xml" }).ok).toBe(
      false,
    );
  });

  it("validateImageBlob confere o conteúdo e rejeita executável renomeado", async () => {
    const exe = new File([concat(text("MZ"), bytes(0x90, 0, 3, 0))], "foto.png", {
      type: "image/png",
    });
    const result = await validateImageBlob(exe);
    expect(result.ok).toBe(false);
    expect(result.contentChecked).toBe(true);

    const png = new File([pngBytes(10, 10) as BlobPart], "foto.png", { type: "image/png" });
    expect((await validateImageBlob(png)).ok).toBe(true);
  });
});
