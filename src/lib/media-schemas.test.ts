import { describe, expect, it } from "vitest";
import {
  MEDIA_MAX_BYTES,
  bulkAssociateSchema,
  isAllowedMediaPath,
  linkMediaSchema,
  listMediaSchema,
  mediaFileStemKey,
  mediaMimeMatchesPath,
  normalizeMediaKey,
  planBulkAssociate,
  registerMediaSchema,
  reorderLinksSchema,
  updateMediaAltSchema,
  type BulkMediaCandidate,
  type BulkProductCandidate,
} from "./media-schemas";

const mediaId = "00000000-0000-4000-8000-000000000001";
const validRegister = {
  path: "produtos/arroz-5kg.webp",
  filename: "Arroz 5kg.webp",
  mime: "image/webp",
  size_bytes: 123456,
  width: 1200,
  height: 1200,
  alt_text: "Pacote de arroz de 5 kg",
};

describe("media center — registro de metadados (strict)", () => {
  it("aceita metadados válidos e aplica padrões de listagem", () => {
    expect(registerMediaSchema.parse(validRegister).path).toBe("produtos/arroz-5kg.webp");
    expect(listMediaSchema.parse({})).toEqual({ limit: 100, offset: 0 });
    expect(listMediaSchema.parse({ search: "arroz" }).search).toBe("arroz");
  });

  it("recusa campo desconhecido (strict, não descarta em silêncio)", () => {
    expect(() => registerMediaSchema.parse({ ...validRegister, created_by: mediaId })).toThrow();
    expect(() => listMediaSchema.parse({ bucket: "outro" })).toThrow();
    expect(() =>
      updateMediaAltSchema.parse({ id: mediaId, alt_text: "x", path: "a.jpg" }),
    ).toThrow();
    expect(() => bulkAssociateSchema.parse({ mode: "preview", pairs: [] })).toThrow();
  });

  it("recusa svg, mime fora da lista e arquivo acima de 8 MB", () => {
    expect(() =>
      registerMediaSchema.parse({
        ...validRegister,
        path: "logo.svg",
        filename: "logo.svg",
        mime: "image/svg+xml",
      }),
    ).toThrow(/Formato não permitido/);
    expect(() =>
      registerMediaSchema.parse({ ...validRegister, size_bytes: MEDIA_MAX_BYTES + 1 }),
    ).toThrow(/8 MB/);
    expect(
      registerMediaSchema.parse({ ...validRegister, size_bytes: MEDIA_MAX_BYTES }).size_bytes,
    ).toBe(MEDIA_MAX_BYTES);
  });

  it("extensão do path precisa combinar com o mime", () => {
    expect(mediaMimeMatchesPath("image/jpeg", "a/b.JPG")).toBe(true);
    expect(mediaMimeMatchesPath("image/jpeg", "a/b.jpeg")).toBe(true);
    expect(mediaMimeMatchesPath("image/png", "a/b.jpg")).toBe(false);
    expect(() =>
      registerMediaSchema.parse({ ...validRegister, path: "produtos/arroz.png" }),
    ).toThrow(/não combina/);
  });

  it("path não pode escapar do bucket nem usar caracteres estranhos", () => {
    expect(isAllowedMediaPath("produtos/arroz-5kg.webp")).toBe(true);
    expect(isAllowedMediaPath("../segredo.jpg")).toBe(false);
    expect(isAllowedMediaPath("produtos/../segredo.jpg")).toBe(false);
    expect(isAllowedMediaPath("/absoluto.jpg")).toBe(false);
    expect(isAllowedMediaPath("com espaço.jpg")).toBe(false);
    expect(isAllowedMediaPath("sem-extensao")).toBe(false);
    expect(isAllowedMediaPath("animacao.gif")).toBe(true);
    expect(isAllowedMediaPath("foto.avif")).toBe(true);
  });

  it("variantes são validadas e limitadas", () => {
    const parsed = registerMediaSchema.parse({
      ...validRegister,
      variants: { thumb: { path: "produtos/arroz-5kg-thumb.webp", width: 320, height: 320 } },
    });
    expect(parsed.variants?.["thumb"]?.width).toBe(320);
    expect(() =>
      registerMediaSchema.parse({
        ...validRegister,
        variants: { thumb: { path: "x.svg" } },
      }),
    ).toThrow();
  });
});

describe("media center — associação e ordem", () => {
  it("entity_id segue o formato de cada tipo", () => {
    expect(
      linkMediaSchema.parse({ media_id: mediaId, entity_type: "product", entity_id: "arroz-5kg" }),
    ).toMatchObject({ role: "secondary", sort_order: 0 });
    expect(
      linkMediaSchema.parse({
        media_id: mediaId,
        entity_type: "category",
        entity_id: "mercearia",
        role: "main",
      }).role,
    ).toBe("main");
    expect(
      linkMediaSchema.parse({ media_id: mediaId, entity_type: "banner", entity_id: "promo-natal" })
        .entity_type,
    ).toBe("banner");
    expect(() =>
      linkMediaSchema.parse({
        media_id: mediaId,
        entity_type: "category",
        entity_id: "Mercearia!",
      }),
    ).toThrow(/departamento/);
    expect(() =>
      linkMediaSchema.parse({
        media_id: mediaId,
        entity_type: "recipe",
        entity_id: "Bolo de Cenoura",
      }),
    ).toThrow(/Slug/);
  });

  it("reordenar recusa link duplicado", () => {
    const other = "00000000-0000-4000-8000-000000000002";
    expect(
      reorderLinksSchema.parse({
        entity_type: "product",
        entity_id: "1",
        link_ids: [mediaId, other],
      }).link_ids,
    ).toHaveLength(2);
    expect(() =>
      reorderLinksSchema.parse({
        entity_type: "product",
        entity_id: "1",
        link_ids: [mediaId, mediaId],
      }),
    ).toThrow(/duplicado/);
  });

  it("bulk só aceita preview/confirm (pares nunca vêm do cliente)", () => {
    expect(bulkAssociateSchema.parse({ mode: "preview" }).mode).toBe("preview");
    expect(() => bulkAssociateSchema.parse({ mode: "apply" })).toThrow();
  });
});

describe("media center — associação automática só inequívoca", () => {
  const media = (
    id: string,
    filename: string,
    extra: Partial<BulkMediaCandidate> = {},
  ): BulkMediaCandidate => ({
    id,
    path: filename,
    filename,
    ...extra,
  });
  const product = (
    id: string,
    name: string,
    extra: Partial<BulkProductCandidate> = {},
  ): BulkProductCandidate => ({
    id,
    name,
    ...extra,
  });

  it("normaliza acento, caixa e separadores", () => {
    expect(normalizeMediaKey("Feijão Carioca 1kg")).toBe("feijao-carioca-1kg");
    expect(mediaFileStemKey("produtos/Feijão_Carioca-1kg.JPG")).toBe("feijao-carioca-1kg");
  });

  it("casa por sku, ean, slug, id e nome quando o par é único", () => {
    const plan = planBulkAssociate(
      [
        media("m1", "SKU-ARROZ.jpg"),
        media("m2", "feijao-carioca-1kg.webp"),
        media("m3", "cafe-500g.png"),
        media("m4", "Banana Prata.jpg"),
        media("m5", "sem-produto.jpg"),
        media("m6", "7891234567890.jpg"),
      ],
      [
        product("1", "Arroz Tipo 1 5kg", { sku: "SKU-ARROZ" }),
        product("2", "Feijão Carioca 1kg", { slug: "feijao-carioca-1kg" }),
        product("cafe-500g", "Café Torrado 500g"),
        product("4", "Banana Prata"),
        product("6", "Açúcar Refinado", { ean: "7891234567890" }),
      ],
    );
    expect(plan.matches.map((m) => [m.media_id, m.product_id, m.matched_by])).toEqual([
      ["m1", "1", "sku"],
      ["m2", "2", "slug"],
      ["m3", "cafe-500g", "id"],
      ["m4", "4", "name"],
      ["m6", "6", "ean"],
    ]);
    expect(plan.ambiguous).toEqual([]);
    expect(plan.unmatched_media_count).toBe(1);
  });

  it("mídia que casa com dois produtos é ambígua e não entra", () => {
    const plan = planBulkAssociate(
      [media("m1", "leite.jpg")],
      [product("1", "Leite", { sku: "leite" }), product("2", "Leite Integral", { slug: "leite" })],
    );
    expect(plan.matches).toEqual([]);
    expect(plan.ambiguous[0]).toMatchObject({
      reason: "multiple_products",
      product_ids: ["1", "2"],
    });
  });

  it("duas mídias disputando o mesmo produto: nenhuma entra", () => {
    const plan = planBulkAssociate(
      [media("m1", "arroz.jpg"), media("m2", "arroz.webp")],
      [product("1", "Arroz")],
    );
    expect(plan.matches).toEqual([]);
    expect(plan.ambiguous.map((a) => a.reason)).toEqual([
      "multiple_media_for_product",
      "multiple_media_for_product",
    ]);
  });

  it("vínculo principal existente em outro lado bloqueia; já associado é ignorado", () => {
    const plan = planBulkAssociate(
      [
        media("m1", "arroz.jpg", { linked_main_product_id: "9" }),
        media("m2", "feijao.jpg"),
        media("m3", "cafe.jpg", { linked_product_ids: ["3"] }),
      ],
      [
        product("1", "Arroz"),
        product("2", "Feijão", { linked_main_media_id: "outra" }),
        product("3", "Café"),
      ],
    );
    expect(plan.matches).toEqual([]);
    expect(plan.ambiguous.map((a) => a.reason)).toEqual([
      "media_linked_to_other_product",
      "product_has_other_main_media",
    ]);
    expect(plan.already_linked_count).toBe(1);
  });
});
