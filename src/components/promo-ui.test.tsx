import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/cart", () => ({
  useCart: () => ({ items: [], couponCode: null, setCouponCode: vi.fn() }),
}));

import {
  conditionLabels,
  describePromotion,
  legacySavings,
  normalizeCouponResult,
  normalizePromotion,
  promotionAppliesTo,
  rejectedReasonLabel,
} from "./promo-ui";

describe("promo-ui (Fase 22)", () => {
  it("normaliza promoção do servidor (snake_case + targets)", () => {
    const p = normalizePromotion({
      id: "abc",
      name: "Leve 3 pague 2",
      type: "buy_x_pay_y",
      status: "active",
      buy_qty: 3,
      pay_qty: 2,
      starts_at: "2026-12-01T00:00:00Z",
      ends_at: "2026-12-31T23:59:59Z",
      targets: [{ target_type: "department", department_slug: "mercearia" }],
    });
    expect(p).not.toBeNull();
    expect(describePromotion(p!)).toContain("Leve 3, pague 2");
    expect(promotionAppliesTo(p!, { id: "1", category: "mercearia" })).toBe(true);
    expect(promotionAppliesTo(p!, { id: "1", category: "bebidas" })).toBe(false);
    expect(conditionLabels(p!).join(" ")).toContain("departamentos participantes");
  });

  it("percentBps do promo-core vira percentual legível", () => {
    const p = normalizePromotion({
      id: "x",
      name: "10% primeira compra",
      type: "first_purchase",
      percentBps: 1000,
      audience: "first_purchase",
      couponCode: "BEMVINDO10",
    });
    expect(describePromotion(p!)).toContain("10% de desconto");
    expect(describePromotion(p!)).toContain("primeira compra");
    expect(describePromotion(p!)).toContain("BEMVINDO10");
  });

  it("cupom rejeitado traduz o motivo; aceito soma desconto+frete", () => {
    const rejected = normalizeCouponResult({ ok: false, rejected: { reason: "expired" } });
    expect(rejected.ok).toBe(false);
    expect(rejectedReasonLabel(rejected.rejectedReason)).toContain("venceu");
    const ok = normalizeCouponResult({
      ok: true,
      discountCents: 1500,
      shippingDiscountCents: 990,
      applied: [{ promotionId: "p1", name: "Cupom 10%", discountCents: 1500 }],
    });
    expect(ok.ok).toBe(true);
    expect(ok.discountCents + ok.shippingDiscountCents).toBe(2490);
  });

  it("economia legada só conta oldPrice real maior que o preço", () => {
    expect(
      legacySavings([
        { qty: 2, unitPrice: 8, saleMode: "unit", product: { oldPrice: 10 } },
        { qty: 1, unitPrice: 5, saleMode: "unit", product: { oldPrice: 5 } },
        { qty: 3, unitPrice: 20, saleMode: "weight", product: { oldPrice: 30 } },
      ]),
    ).toBe(4);
  });
});
