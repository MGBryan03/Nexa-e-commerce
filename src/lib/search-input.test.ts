import { describe, expect, it } from "vitest";
import { normalizeSearchTerm, validateSearchPageInput } from "./search-input";

describe("validateSearchPageInput (Fase 19)", () => {
  it("aplica padrões para entrada vazia/ausente", () => {
    const expected = {
      q: "",
      cats: [],
      brands: [],
      subcats: [],
      units: [],
      offers: false,
      available: false,
      diets: [],
      sort: "relevance",
      page: 1,
      pageSize: 24,
    };
    expect(validateSearchPageInput({})).toEqual(expected);
    expect(validateSearchPageInput(undefined)).toEqual(expected);
    expect(validateSearchPageInput(null)).toEqual(expected);
  });

  it("rejeita entrada que não é objeto", () => {
    expect(() => validateSearchPageInput("coca")).toThrow("Busca inválida.");
    expect(() => validateSearchPageInput([1, 2])).toThrow("Busca inválida.");
    expect(() => validateSearchPageInput(42)).toThrow("Busca inválida.");
  });

  it("prende page/pageSize aos limites e trunca q em 120", () => {
    const input = validateSearchPageInput({
      q: `  ${"a".repeat(200)}  `,
      page: 0,
      pageSize: 500,
    });
    expect(input.q).toHaveLength(120);
    expect(input.page).toBe(1);
    expect(input.pageSize).toBe(60);
    expect(validateSearchPageInput({ page: -3, pageSize: 0 }).pageSize).toBe(1);
    expect(validateSearchPageInput({ page: 2.9, pageSize: 12.7 })).toMatchObject({
      page: 2,
      pageSize: 12,
    });
    expect(validateSearchPageInput({ page: "x", pageSize: NaN })).toMatchObject({
      page: 1,
      pageSize: 24,
    });
  });

  it("limpa listas: apara, descarta vazios/não-strings e duplicados", () => {
    const input = validateSearchPageInput({
      cats: [" bebidas ", "bebidas", "", 7, null, "mercearia"],
      brands: "Coca-Cola",
      units: Array.from({ length: 80 }, (_, i) => `u${i}`),
    });
    expect(input.cats).toEqual(["bebidas", "mercearia"]);
    expect(input.brands).toEqual([]);
    expect(input.units).toHaveLength(50);
  });

  it("preço: descarta inválido/negativo e inverte min > max", () => {
    expect(validateSearchPageInput({ min: 50, max: 10 })).toMatchObject({ min: 10, max: 50 });
    const input = validateSearchPageInput({ min: -1, max: "abc" });
    expect(input.min).toBeUndefined();
    expect(input.max).toBeUndefined();
    expect(validateSearchPageInput({ min: 0 }).min).toBe(0);
  });

  it("sort desconhecido vira relevância; 'price' vira price-asc", () => {
    expect(validateSearchPageInput({ sort: "popularity" }).sort).toBe("popularity");
    expect(validateSearchPageInput({ sort: "price" }).sort).toBe("price-asc");
    expect(validateSearchPageInput({ sort: "DROP TABLE" }).sort).toBe("relevance");
    expect(validateSearchPageInput({}).sort).toBe("relevance");
  });

  it("dietas aceitam nome da UI e da coluna, descartam desconhecidas", () => {
    const input = validateSearchPageInput({
      diets: ["glutenFree", "lactose_free", "vegan", "vegan", "keto"],
    });
    expect(input.diets).toEqual(["glutenFree", "lactoseFree", "vegan"]);
  });

  it("offers/available só ligam com boolean true", () => {
    const input = validateSearchPageInput({ offers: true, available: "true" });
    expect(input.offers).toBe(true);
    expect(input.available).toBe(false);
  });
});

describe("normalizeSearchTerm (Fase 19)", () => {
  it("apara e colapsa espaços", () => {
    expect(normalizeSearchTerm("  coca   cola ")).toBe("coca cola");
  });

  it("recusa curto demais, longo demais e não-string", () => {
    expect(normalizeSearchTerm("a")).toBeNull();
    expect(normalizeSearchTerm("   ")).toBeNull();
    expect(normalizeSearchTerm("a".repeat(81))).toBeNull();
    expect(normalizeSearchTerm(42)).toBeNull();
    expect(normalizeSearchTerm(undefined)).toBeNull();
  });

  it("recusa PII: e-mail e sequência longa de dígitos", () => {
    expect(normalizeSearchTerm("maria@exemplo.com")).toBeNull();
    expect(normalizeSearchTerm("11999998888")).toBeNull();
    expect(normalizeSearchTerm("coca 2l")).toBe("coca 2l");
  });
});
