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
