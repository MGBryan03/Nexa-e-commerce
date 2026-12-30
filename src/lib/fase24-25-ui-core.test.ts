import { describe, expect, it } from "vitest";
import type { Product } from "@/data/products";
import {
  compareBySavings,
  compareByUnitPrice,
  compareCartWithLastOrder,
  freeShippingSuggestions,
  historyModeForChange,
  nextRecentIds,
  parseRecentIds,
  productSavings,
  rowsToCsv,
  storeOperationView,
  unitPriceOf,
} from "./fase24-25-ui-core";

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

describe("Fase 25 — economia e preço unitário sem inventar dado", () => {
  it("economia só com preço de válido e ordena pelo valor economizado", () => {
    const a = P({ id: "a", name: "A", price: 8, oldPrice: 10 });
    const b = P({ id: "b", name: "B", price: 20, oldPrice: 30 });
    const c = P({ id: "c", name: "C", price: 10, oldPrice: 9 });
    expect(productSavings(a)).toBe(2);
    expect(productSavings(c)).toBe(0);
    expect([a, b, c].sort(compareBySavings).map((p) => p.id)).toEqual(["b", "a", "c"]);
  });

  it("preço/kg e /L só com peso/volume cadastrados; sem dado vai ao fim", () => {
    const rice = P({ id: "r", name: "Arroz", price: 10, weightGrams: 1000 });
    const beans = P({ id: "f", name: "Feijão", price: 6, weightGrams: 500 });
    const milk = P({ id: "l", name: "Leite", price: 5, volumeMl: 1000 });
    const unknown = P({ id: "u", name: "Sem peso", price: 1 });
    expect(unitPriceOf(rice)?.label).toContain("/kg");
    expect(unitPriceOf(milk)?.label).toContain("/L");
    expect(unitPriceOf(unknown)).toBeNull();
    expect([unknown, beans, rice].sort(compareByUnitPrice).map((p) => p.id)).toEqual([
      "r",
      "f",
      "u",
    ]);
  });
});

describe("Fase 24 — histórico, recentes e pausa", () => {
  it("digitação replace, página push (voltar 5→1 tem entradas)", () => {
    expect(historyModeForChange({ q: "", page: 1 }, { q: "a", page: 1 })).toBe("replace");
    for (let page = 2; page <= 5; page++)
      expect(historyModeForChange({ q: "a", page: page - 1 }, { q: "a", page })).toBe("push");
    expect(historyModeForChange({ q: "a", page: 5 }, { q: "a", page: 5 }, "replace")).toBe(
      "replace",
    );
  });

  it("recentes deduplicam, mais novo primeiro e toleram lixo", () => {
    expect(parseRecentIds("lixo")).toEqual([]);
    expect(nextRecentIds(["a", "b"], "b")).toEqual(["b", "a"]);
  });

  it("banner preserva carrinho/compras e distingue restrição de fechamento", () => {
    const restricted = storeOperationView({
      id: "s",
      slug: "mercado-matos",
      name: "Mercado Matos",
      operationState: "restricted",
      ordersPausedMessage: "Entregas demorando hoje.",
    });
    expect(restricted?.acceptsOrders).toBe(true);
    expect(restricted?.message).toContain("continuar montando seu carrinho");
    const closed = storeOperationView({
      id: "s",
      slug: "mercado-matos",
      name: "Mercado Matos",
      operationState: "maintenance",
    });
    expect(closed?.acceptsOrders).toBe(false);
    expect(closed?.label).toBe("Em manutenção");
  });
});

describe("exportação, comparação e frete", () => {
  it("CSV neutraliza fórmula", () => {
    expect(rowsToCsv([{ nome: "=2+2", total: 3 }])).toContain(`"'=2+2"`);
  });

  it("compara cesta atual com última compra autorizada", () => {
    expect(
      compareCartWithLastOrder(
        [
          { productId: "a", total: 10 },
          { productId: "b", total: 5 },
        ],
        { total: 12, items: [{ productId: "a" }, { productId: "c" }] },
      ),
    ).toEqual({
      currentTotal: 15,
      lastTotal: 12,
      difference: 3,
      common: 1,
      onlyCurrent: 1,
      onlyLast: 1,
    });
  });

  it("sugere só disponível real que cobre o restante", () => {
    const out = P({ id: "out", name: "Esgotado", price: 20, stock: 0, stockState: "out_of_stock" });
    const cheap = P({ id: "cheap", name: "Barato", price: 3 });
    const cover = P({ id: "cover", name: "Cobre", price: 12 });
    expect(freeShippingSuggestions([out, cheap, cover], 10, new Set()).map((p) => p.id)).toEqual([
      "cover",
    ]);
  });
});
