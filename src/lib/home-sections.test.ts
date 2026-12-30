import { describe, expect, it } from "vitest";
import type { Product } from "@/data/products";
import { buildHomeSections, hasValidOffer, validOldPrice } from "./home-sections";

const P = (partial: Partial<Product> & { id: string }): Product => ({
  name: `Produto ${partial.id}`,
  brand: "Marca",
  price: 10,
  unit: "un",
  category: "mercearia",
  emoji: "🛒",
  ...partial,
});
const ids = (list: Product[]) => list.map((p) => p.id);

describe("home curta (Etapa 05)", () => {
  it("oferta válida exige oldPrice finito maior que o preço", () => {
    expect(validOldPrice(10, 12)).toBe(12);
    expect(validOldPrice(10, 10)).toBeNull();
    expect(validOldPrice(10, 9)).toBeNull();
    expect(validOldPrice(10, Number.NaN)).toBeNull();
    expect(validOldPrice(0, 10)).toBeNull();
    expect(hasValidOffer(P({ id: "a", oldPrice: 10 }))).toBe(false);
  });

  it("sem ofertas, seção de ofertas fica vazia (home não renderiza título)", () => {
    const sections = buildHomeSections([P({ id: "a" }), P({ id: "b" })]);
    expect(sections.offers).toEqual([]);
    expect(ids(sections.highlights)).toEqual(["a", "b"]);
    expect(sections.news).toEqual([]);
  });

  it("no máximo 3 seções de até 8, sem repetir SKU entre elas", () => {
    const products = Array.from({ length: 40 }, (_, i) =>
      P({
        id: `p${i}`,
        sku: `SKU-${i}`,
        ...(i < 12 ? { oldPrice: 20 } : {}),
        popularity: 40 - i,
        updatedAt: new Date(2026, 0, i + 1).toISOString(),
      }),
    );
    // Mesmo SKU em outro ID não pode reaparecer em outra seção.
    products.push(P({ id: "dup", sku: "SKU-0", popularity: 999 }));
    const sections = buildHomeSections(products);
    expect(sections.offers).toHaveLength(8);
    expect(sections.highlights).toHaveLength(8);
    expect(sections.news).toHaveLength(8);
    const all = [...sections.offers, ...sections.highlights, ...sections.news];
    expect(new Set(all.map((p) => p.sku)).size).toBe(all.length);
    expect(ids(all)).not.toContain("dup");
  });

  it("destaques por popularidade real e novidades pelo restante mais recente", () => {
    const sections = buildHomeSections([
      P({ id: "oferta", oldPrice: 20, popularity: 100 }),
      P({ id: "popular", popularity: 50, updatedAt: "2026-01-01T00:00:00Z" }),
      P({ id: "novo", popularity: 1, updatedAt: "2026-12-01T00:00:00Z" }),
      P({ id: "inativo", status: "inactive", popularity: 999, oldPrice: 99 }),
    ]);
    expect(ids(sections.offers)).toEqual(["oferta"]);
    expect(ids(sections.highlights)).toEqual(["popular", "novo"]);
    expect(sections.news).toEqual([]);
  });
});
