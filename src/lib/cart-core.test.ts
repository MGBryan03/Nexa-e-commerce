import { describe, expect, it } from "vitest";
import type { Product } from "@/data/products";
import { mergeCarts, parseStoredCart, reconcile, serializeCart } from "./cart-core";

const p = (id: string, price: number, stock: number | null = null): Product => ({
  id,
  name: `P${id}`,
  brand: "B",
  price,
  unit: "un",
  category: "c",
  emoji: "x",
  stock,
});
const catalog = new Map([
  ["1", p("1", 10)],
  ["2", p("2", 5, 0)],
  ["3", p("3", 4, 2)],
]);
const byId = (id: string) => catalog.get(id);

describe("carrinho salvo", () => {
  it("JSON inválido vira carrinho vazio", () => {
    expect(parseStoredCart("{oops")).toEqual([]);
    expect(parseStoredCart('"texto"')).toEqual([]);
  });
  it("lê o formato antigo (produto inteiro)", () => {
    const old = JSON.stringify([{ product: { id: "1", price: 9 }, qty: 2 }]);
    expect(parseStoredCart(old)).toEqual([{ id: "1", qty: 2, seenPrice: 9 }]);
  });
  it("descarta quantidades inválidas e repete o formato novo", () => {
    const lines = parseStoredCart(
      JSON.stringify([
        { id: "1", qty: 0 },
        { id: "3", qty: 1 },
      ]),
    );
    expect(parseStoredCart(serializeCart(lines))).toEqual([{ id: "3", qty: 1 }]);
  });
});

describe("conferência com o catálogo", () => {
  it("usa o preço atual, não o salvo, e avisa a mudança", () => {
    const r = reconcile([{ id: "1", qty: 2, seenPrice: 8 }], byId);
    expect(r.subtotal).toBe(20);
    expect(r.notices).toContainEqual({ kind: "price", id: "1", name: "P1", from: 8, to: 10 });
  });
  it("esgotado fica fora do subtotal", () => {
    const r = reconcile(
      [
        { id: "2", qty: 1 },
        { id: "1", qty: 1 },
      ],
      byId,
    );
    expect(r.subtotal).toBe(10);
    expect(r.unavailable.map((i) => i.product.id)).toEqual(["2"]);
  });
  it("limita ao estoque e remove produto que saiu do catálogo", () => {
    const r = reconcile(
      [
        { id: "3", qty: 5 },
        { id: "99", qty: 1 },
      ],
      byId,
    );
    expect(r.items[0]?.qty).toBe(2);
    expect(r.kept.map((l) => l.id)).toEqual(["3"]);
  });
});

describe("mescla visitante + conta", () => {
  it("mesmo produto fica com a maior quantidade, sem duplicar", () => {
    const m = mergeCarts(
      [
        { id: "1", qty: 2 },
        { id: "3", qty: 1 },
      ],
      [{ id: "1", qty: 3 }],
    );
    expect(m).toHaveLength(2);
    expect(m.find((l) => l.id === "1")?.qty).toBe(3);
  });
});

describe("variações e venda por peso (Fase 17)", () => {
  const queijo: Product = {
    ...p("10", 40),
    unit: "kg",
    saleMode: "weight",
    pricePerKg: 40,
    weightStepGrams: 100,
    defaultGrams: 500,
    variants: [
      { id: "10-fatiado", name: "Fatiado", price: 44, stock: 3 },
      { id: "10-peca", name: "Peça", price: 38, stock: 0 },
    ],
  };
  const cafe: Product = {
    ...p("11", 20),
    variants: [
      { id: "11-250", name: "250 g", price: 14 },
      { id: "11-500", name: "500 g", price: 25, stock: 2 },
    ],
  };
  const byId17 = (id: string) => ({ "10": queijo, "11": cafe })[id];

  it("linha antiga (sem variação/modo) continua válida", () => {
    const lines = parseStoredCart(JSON.stringify({ v: 2, lines: [{ id: "11", qty: 2 }] }));
    expect(lines).toEqual([{ id: "11", qty: 2 }]);
    expect(reconcile(lines, byId17).subtotal).toBe(40);
  });

  it("lê e regrava variantId/saleMode; qty do peso é nº de incrementos", () => {
    const lines = parseStoredCart(
      JSON.stringify([{ id: "10", qty: 5, variantId: "10-fatiado", saleMode: "weight" }]),
    );
    expect(lines).toEqual([{ id: "10", qty: 5, variantId: "10-fatiado", saleMode: "weight" }]);
    expect(parseStoredCart(serializeCart(lines))).toEqual(lines);
  });

  it("peso: subtotal estimado por kg, gramas estimadas e count = 1 item", () => {
    const r = reconcile(
      [
        { id: "10", qty: 5, saleMode: "weight" }, // 5 × 100 g = 500 g a R$ 40/kg
        { id: "11", qty: 2, variantId: "11-250" },
      ],
      byId17,
    );
    expect(r.items[0]?.estimatedGrams).toBe(500);
    expect(r.items[0]?.lineTotal).toBe(20);
    expect(r.subtotal).toBe(20 + 28);
    expect(r.count).toBe(1 + 2);
  });

  it("variações do mesmo produto são linhas distintas com preço próprio", () => {
    const r = reconcile(
      [
        { id: "11", qty: 1, variantId: "11-250" },
        { id: "11", qty: 5, variantId: "11-500" },
      ],
      byId17,
    );
    expect(r.items).toHaveLength(2);
    expect(r.items[1]?.qty).toBe(2); // limitado ao estoque da variação
    expect(r.subtotal).toBe(14 + 50);
    expect(r.notices.some((n) => n.kind === "capped" && n.variantId === "11-500")).toBe(true);
  });

  it("variação esgotada ou removida fica fora do subtotal", () => {
    const r = reconcile(
      [
        { id: "10", qty: 2, variantId: "10-peca", saleMode: "weight" },
        { id: "11", qty: 1, variantId: "11-sumiu" },
      ],
      byId17,
    );
    expect(r.items).toHaveLength(0);
    expect(r.unavailable).toHaveLength(2);
    expect(r.subtotal).toBe(0);
  });

  it("mescla mantém linhas de variações diferentes", () => {
    const m = mergeCarts(
      [{ id: "11", qty: 1, variantId: "11-250" }],
      [
        { id: "11", qty: 3, variantId: "11-250" },
        { id: "11", qty: 1, variantId: "11-500" },
      ],
    );
    expect(m).toHaveLength(2);
    expect(m.find((l) => l.variantId === "11-250")?.qty).toBe(3);
  });
});
