import { describe, expect, it } from "vitest";
import { clampQty, mergePantry, runningOut, type PantryOrder } from "./pantry-core";

const order = (id: string, date: string, productId = "p1"): PantryOrder => ({
  id,
  label: id,
  createdAt: date,
  total: 10,
  items: [{ productId, name: "Arroz", price: 10, qty: 1 }],
});

describe("despensa", () => {
  it("juntar despensa do visitante com a da conta mantém a maior quantidade", () => {
    const r = mergePantry(
      [{ productId: "a", qty: 2, source: "catalog" }],
      [
        { productId: "a", qty: 5, source: "order" },
        { productId: "b", qty: 1, source: "recipe" },
      ],
    );
    expect(r.find((e) => e.productId === "a")?.qty).toBe(5);
    expect(r).toHaveLength(2);
  });
  it("quantidade fica entre 1 e 99", () => {
    expect(clampQty(0)).toBe(1);
    expect(clampQty(150)).toBe(99);
  });
  it("uma única compra nunca gera alerta de 'pode estar acabando'", () => {
    expect(runningOut([order("1", "2026-01-01")], new Date("2026-12-01"))).toEqual([]);
  });
  it("compras a cada 10 dias: alerta quando passam 10 dias da última", () => {
    const orders = [order("1", "2026-01-01"), order("2", "2026-01-11")];
    expect(runningOut(orders, new Date("2026-01-20"))).toEqual([]);
    expect(runningOut(orders, new Date("2026-01-21"))[0]?.avgDays).toBe(10);
  });
});
