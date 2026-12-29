import { describe, expect, it } from "vitest";
import type { Product } from "@/data/products";
import { applyFilters, searchProducts, suggestTerms, type CatalogFilters } from "./catalog-search";

const P = (o: Partial<Product> & { id: string; name: string }): Product =>
  ({
    brand: "Marca",
    category: "mercearia",
    price: 10,
    unit: "un",
    emoji: "🛒",
    stock: null,
    ...o,
  }) as Product;
const products = [
  P({ id: "1", name: "Arroz Branco Tipo 1", brand: "Camil", price: 25 }),
  P({ id: "2", name: "Feijão Carioca", brand: "Kicaldo", price: 8, oldPrice: 10 }),
  P({
    id: "3",
    name: "Leite Integral",
    brand: "Itambé",
    category: "laticinios",
    price: 5,
    stock: 0,
  }),
  P({
    id: "4",
    name: "Pão de Forma Sem Glúten",
    brand: "Wickbold",
    category: "padaria",
    price: 15,
    oldPrice: 30,
    glutenFree: true,
  }),
];
const cats = [
  { slug: "laticinios", name: "Laticínios", emoji: "🥛" },
  { slug: "padaria", name: "Padaria", emoji: "🥖" },
];
const base: CatalogFilters = {
  q: "",
  cats: [],
  brands: [],
  offers: false,
  available: false,
  diets: [],
  sort: "relevance",
};

describe("busca", () => {
  it("ignora maiúsculas e acentos", () =>
    expect(searchProducts(products, "FEIJAO")[0]?.id).toBe("2"));
  it("encontra por marca", () =>
    expect(searchProducts(products, "camil").map((p) => p.id)).toEqual(["1"]));
  it("encontra pelo nome do departamento", () =>
    expect(searchProducts(products, "laticinios", cats).map((p) => p.id)).toEqual(["3"]));
  it("aceita partes de palavras em qualquer ordem", () =>
    expect(searchProducts(products, "tipo arr").map((p) => p.id)).toEqual(["1"]));
  it("sem resultado quando uma palavra não bate", () =>
    expect(searchProducts(products, "arroz chocolate")).toEqual([]));
  it("sugere departamentos e marcas", () =>
    expect(suggestTerms(products, cats, "pad").map((s) => s.label)).toEqual(["Padaria"]));
});

describe("filtros e ordenação", () => {
  it("faixa de preço", () =>
    expect(applyFilters(products, { ...base, min: 8, max: 15 }).map((p) => p.id)).toEqual([
      "2",
      "4",
    ]));
  it("só ofertas", () =>
    expect(applyFilters(products, { ...base, offers: true }).map((p) => p.id)).toEqual(["2", "4"]));
  it("só disponíveis", () =>
    expect(applyFilters(products, { ...base, available: true }).map((p) => p.id)).not.toContain(
      "3",
    ));
  it("sem glúten", () =>
    expect(applyFilters(products, { ...base, diets: ["glutenFree"] }).map((p) => p.id)).toEqual([
      "4",
    ]));
  it("menor preço", () =>
    expect(applyFilters(products, { ...base, sort: "price-asc" })[0]?.id).toBe("3"));
  it("maior desconto", () =>
    expect(applyFilters(products, { ...base, sort: "discount" })[0]?.id).toBe("4"));
});
