import { describe, expect, it } from "vitest";
import {
  couponErrorMessage,
  couponErrorReason,
  getActivePromotionsSchema,
  isMissingPromoMigrationError,
  normalizeCouponCode,
  savePromotionBannerSchema,
  savePromotionSchema,
  savePromotionShowcaseSchema,
  validateCouponSchema,
} from "@/lib/promo-schemas";

const base = { name: "Promo teste", type: "percent" as const, percent_bps: 1000 };

describe("Fase 22 — promo-schemas: promoção", () => {
  it("percentual em basis points, defaults draft/stackable/timezone", () => {
    const parsed = savePromotionSchema.parse(base);
    expect(parsed.status).toBe("draft");
    expect(parsed.stackable).toBe(true);
    expect(parsed.timezone).toBe("America/Sao_Paulo");
    expect(parsed.audience).toBe("all");
    expect(parsed.targets).toEqual([]);
    expect(savePromotionSchema.safeParse({ ...base, percent_bps: 10_001 }).success).toBe(false);
    expect(savePromotionSchema.safeParse({ ...base, percent_bps: 0 }).success).toBe(false);
    expect(savePromotionSchema.safeParse({ name: "X", type: "percent" }).success).toBe(false);
  });

  it("campo desconhecido é erro (strict), inclusive preço/custo", () => {
    expect(savePromotionSchema.safeParse({ ...base, price: 10 }).success).toBe(false);
    expect(savePromotionSchema.safeParse({ ...base, cost_cents: 10 }).success).toBe(false);
    // Aliases legados do painel normalizam p/ o contrato do promo-core.
    const legacy = savePromotionSchema.parse({
      name: "Legado",
      type: "percent",
      discount_percent: 12.5,
      exclusive: true,
      first_purchase_only: true,
    });
    expect(legacy.percent_bps).toBe(1250);
    expect(legacy.exclusive_group).toBe("__exclusive__");
    expect(legacy.stackable).toBe(false);
    expect(legacy.audience).toBe("first_purchase");
    const legacyTier = savePromotionSchema.parse({
      name: "Prog legado",
      type: "progressive_qty",
      rule: { tiers: [{ min_qty: 3, percent: 10 }] },
    });
    expect(legacyTier.rule.tiers).toEqual([{ min_qty: 3, percent_bps: 1000 }]);
    // Teto de desconto não existe no motor: recusa honesta, não ignora.
    expect(savePromotionSchema.safeParse({ ...base, max_discount_cents: 500 }).success).toBe(false);
  });

  it("cupom normaliza para maiúsculas e valida formato", () => {
    const parsed = savePromotionSchema.parse({ ...base, coupon_code: " bemvindo10 " });
    expect(parsed.coupon_code).toBe("BEMVINDO10");
    expect(savePromotionSchema.safeParse({ ...base, coupon_code: "ab" }).success).toBe(false);
    expect(savePromotionSchema.safeParse({ ...base, coupon_code: "TEM ESPAÇO" }).success).toBe(
      false,
    );
    expect(normalizeCouponCode("  abc ")).toBe("ABC");
    expect(normalizeCouponCode("   ")).toBeNull();
    expect(normalizeCouponCode(null)).toBeNull();
  });

  it("regras por tipo: fixed, promo_price, buy_x_pay_y, combo, min_order", () => {
    expect(savePromotionSchema.safeParse({ name: "Fixo", type: "fixed" }).success).toBe(false);
    expect(
      savePromotionSchema.safeParse({ name: "Fixo", type: "fixed", amount_cents: 500 }).success,
    ).toBe(true);
    expect(
      savePromotionSchema.safeParse({
        name: "Preço",
        type: "promo_price",
        promo_price_cents: 999,
      }).success,
    ).toBe(false); // sem alvo produto
    expect(
      savePromotionSchema.safeParse({
        name: "Preço",
        type: "promo_price",
        promo_price_cents: 999,
        targets: [{ target_type: "product", product_id: "1" }],
      }).success,
    ).toBe(true);
    expect(
      savePromotionSchema.safeParse({
        name: "Leve",
        type: "buy_x_pay_y",
        buy_qty: 3,
        pay_qty: 3,
      }).success,
    ).toBe(false);
    expect(
      savePromotionSchema.safeParse({
        name: "Leve",
        type: "buy_x_pay_y",
        buy_qty: 3,
        pay_qty: 2,
      }).success,
    ).toBe(true);
    expect(
      savePromotionSchema.safeParse({
        name: "Combo",
        type: "combo",
        combo_price_cents: 1990,
        targets: [{ target_type: "product", product_id: "1" }],
      }).success,
    ).toBe(false); // combo exige 2+ produtos
    expect(
      savePromotionSchema.safeParse({
        name: "Combo",
        type: "combo",
        combo_price_cents: 1990,
        targets: [
          { target_type: "product", product_id: "1" },
          { target_type: "product", product_id: "2" },
        ],
      }).success,
    ).toBe(true);
    expect(
      savePromotionSchema.safeParse({
        name: "Mínimo",
        type: "min_order",
        percent_bps: 500,
      }).success,
    ).toBe(false);
    expect(
      savePromotionSchema.safeParse({
        name: "Mínimo",
        type: "min_order",
        percent_bps: 500,
        min_subtotal_cents: 10_000,
      }).success,
    ).toBe(true);
  });

  it("progressivo exige tiers com percent_bps e min_qty único", () => {
    expect(savePromotionSchema.safeParse({ name: "Prog", type: "progressive_qty" }).success).toBe(
      false,
    );
    expect(
      savePromotionSchema.safeParse({
        name: "Prog",
        type: "progressive_qty",
        rule: {
          tiers: [
            { min_qty: 3, percent_bps: 1000 },
            { min_qty: 3, percent_bps: 2000 },
          ],
        },
      }).success,
    ).toBe(false);
    expect(
      savePromotionSchema.safeParse({
        name: "Prog",
        type: "progressive_qty",
        rule: {
          tiers: [
            { min_qty: 3, percent_bps: 1000 },
            { min_qty: 6, percent_bps: 2000 },
          ],
        },
      }).success,
    ).toBe(true);
  });

  it("department/brand exigem alvo único do tipo; alvo tem forma fechada", () => {
    expect(
      savePromotionSchema.safeParse({
        name: "Depto",
        type: "department",
        percent_bps: 1000,
      }).success,
    ).toBe(false);
    expect(
      savePromotionSchema.safeParse({
        name: "Depto",
        type: "department",
        percent_bps: 1000,
        targets: [
          { target_type: "department", department_slug: "bebidas" },
          { target_type: "department", department_slug: "padaria" },
        ],
      }).success,
    ).toBe(false);
    expect(
      savePromotionSchema.safeParse({
        name: "Marca",
        type: "brand",
        amount_cents: 300,
        targets: [{ target_type: "brand", brand: "Marca X", product_id: "1" }],
      }).success,
    ).toBe(false);
    expect(
      savePromotionSchema.safeParse({
        name: "Marca",
        type: "brand",
        amount_cents: 300,
        targets: [{ target_type: "brand", brand: "Marca X" }],
      }).success,
    ).toBe(true);
  });

  it("customer_coupon exige cupom+cliente; audiência específica exige cliente", () => {
    const customerId = "11111111-1111-4111-8111-111111111111";
    expect(
      savePromotionSchema.safeParse({
        name: "Cliente",
        type: "customer_coupon",
        percent_bps: 1000,
        coupon_code: "VIP10",
      }).success,
    ).toBe(false);
    expect(
      savePromotionSchema.safeParse({
        name: "Cliente",
        type: "customer_coupon",
        percent_bps: 1000,
        coupon_code: "VIP10",
        customer_id: customerId,
      }).success,
    ).toBe(true);
    expect(savePromotionSchema.safeParse({ ...base, audience: "specific_customer" }).success).toBe(
      false,
    );
    expect(savePromotionSchema.safeParse({ ...base, customer_id: customerId }).success).toBe(false);
  });

  it("free_shipping: percentual OU valor, nunca os dois; nenhum zera o frete", () => {
    expect(savePromotionSchema.safeParse({ name: "Frete", type: "free_shipping" }).success).toBe(
      true,
    );
    expect(
      savePromotionSchema.safeParse({
        name: "Frete",
        type: "free_shipping",
        percent_bps: 5000,
        amount_cents: 500,
      }).success,
    ).toBe(false);
  });

  it("janela: fim depois do início; timezone IANA; diária cruza meia-noite", () => {
    expect(
      savePromotionSchema.safeParse({
        ...base,
        starts_at: "2026-12-30T00:00:00.000Z",
        ends_at: "2026-12-29T00:00:00.000Z",
      }).success,
    ).toBe(false);
    expect(savePromotionSchema.safeParse({ ...base, timezone: "Marte/Olimpo" }).success).toBe(
      false,
    );
    expect(
      savePromotionSchema.safeParse({
        ...base,
        type: "flash",
        active_weekdays: [5],
        start_time: "22:00",
        end_time: "02:00",
      }).success,
    ).toBe(true);
    expect(savePromotionSchema.safeParse({ ...base, start_time: "22:00" }).success).toBe(false);
  });
});

describe("Fase 22 — promo-schemas: banner/vitrine e validateCoupon", () => {
  it("banner/vitrine exigem campanha/título e imagem https", () => {
    const banner = { campaign: "black-friday", title: "Até 30% off" };
    expect(savePromotionBannerSchema.safeParse(banner).success).toBe(true);
    expect(
      savePromotionBannerSchema.safeParse({ ...banner, image_url: "http://x.test/a.png" }).success,
    ).toBe(false);
    expect(savePromotionShowcaseSchema.safeParse({ ...banner, layout: "hero" }).success).toBe(true);
    expect(savePromotionShowcaseSchema.safeParse({ ...banner, layout: "masonry" }).success).toBe(
      false,
    );
  });

  it("validateCoupon nunca aceita preço do navegador", () => {
    const input = {
      couponCode: "bemvindo10",
      items: [{ productId: "1", quantity: 2 }],
    };
    const parsed = validateCouponSchema.parse(input);
    expect(parsed.couponCode).toBe("BEMVINDO10");
    expect(
      validateCouponSchema.safeParse({
        ...input,
        items: [{ productId: "1", quantity: 2, unitPriceCents: 1 }],
      }).success,
    ).toBe(false);
    expect(validateCouponSchema.safeParse({ ...input, discountCents: 9999 }).success).toBe(false);
    expect(validateCouponSchema.safeParse({ ...input, items: [] }).success).toBe(false);
  });

  it("getActivePromotions aceita vazio e rejeita campo desconhecido", () => {
    expect(getActivePromotionsSchema.parse(undefined)).toEqual({});
    expect(getActivePromotionsSchema.safeParse({ coupon_code: "X10" }).success).toBe(false);
  });
});

describe("Fase 22 — promo-schemas: erros", () => {
  it("detecta migration ausente sem confundir erro comum", () => {
    expect(isMissingPromoMigrationError({ code: "PGRST202" })).toBe(true);
    expect(isMissingPromoMigrationError({ code: "42P01" })).toBe(true);
    expect(
      isMissingPromoMigrationError({ message: "Could not find the function place_order_promo" }),
    ).toBe(true);
    expect(isMissingPromoMigrationError({ code: "23505", message: "duplicate key" })).toBe(false);
    expect(isMissingPromoMigrationError(null)).toBe(false);
  });

  it("extrai motivo invalid_coupon da RPC e traduz", () => {
    expect(couponErrorReason({ message: "invalid_coupon:usage_limit" })).toBe("usage_limit");
    expect(couponErrorReason({ message: "outro erro" })).toBeNull();
    expect(couponErrorMessage("usage_limit")).toContain("limite");
    expect(couponErrorMessage("desconhecido")).toBe("Cupom inválido.");
  });
});
