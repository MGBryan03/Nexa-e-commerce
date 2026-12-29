import { describe, expect, it } from "vitest";
import { calcDelivery, freeShippingProgress } from "./shipping";

describe("frete Mercado Matos", () => {
  it("cobra R$ 9,90 abaixo de R$ 150,00", () => {
    expect(calcDelivery(149.99)).toBe(9.9);
  });
  it("é grátis a partir de R$ 150,00", () => {
    expect(calcDelivery(150)).toBe(0);
  });
  it("calcula quanto falta para o frete grátis", () => {
    expect(freeShippingProgress(100).remaining).toBe(50);
  });
});
