import { describe, expect, it } from "vitest";
import { buildOrderMessage } from "./order-message";

const fmt = (v: number) => `R$ ${v.toFixed(2)}`;
const base = {
  orderNumber: "MM-1001",
  name: "Ana",
  phone: "11999999999",
  address: "Rua A, 1",
  date: "05/11/2026",
  slot: "08h às 10h",
  items: [{ name: "Banana", qty: 2, unitPrice: 5.49 }],
  subtotal: 10.98,
  deliveryFee: 9.9,
  discount: 0,
  total: 20.88,
  paymentMethod: "pix" as const,
};

describe("mensagem do pedido", () => {
  it("inclui número, unitário, frete, total e pagamento", () => {
    const m = buildOrderMessage(base, fmt);
    expect(m).toContain("MM-1001");
    expect(m).toContain("2x Banana — R$ 5.49 cada (R$ 10.98)");
    expect(m).toContain("Frete: R$ 9.90");
    expect(m).toContain("Total: R$ 20.88");
    expect(m).toContain("Pagamento: Pix");
  });
  it("não afirma que o pedido foi confirmado", () => {
    expect(buildOrderMessage(base, fmt)).not.toMatch(/confirmado/i);
  });
});
