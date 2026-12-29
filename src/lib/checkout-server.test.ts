import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  checkoutFingerprint,
  checkoutItemSchema,
  computeQuoteTotals,
  currentUnitPriceCents,
  generateOpaqueToken,
  hashOpaqueToken,
  isMissingCheckoutMigrationError,
  normalizeCep,
  parseViaCepResponse,
  priceChangeProblems,
  quoteCheckoutSchema,
  saveAbandonedCartSchema,
  type PricedCheckoutLine,
} from "./checkout.functions";

/**
 * Fase 23 unidade B — puros do checkout profissional (schema, preço
 * atual, price_changed, token/hash, fingerprint, ViaCEP, quote sem
 * desconto inventado) + contrato da migration 0014 como texto, mesmo
 * padrão dos fase*-contract.test.ts. A migration NÃO foi aplicada: o
 * que só o banco aplicado prova (RLS, locks, delegação do wrapper,
 * capacidade da faixa na retirada) fica para a homologação.
 */

const sql = readFileSync("drizzle/migrations/0014_fase23_checkout_profissional.sql", "utf8");
const orders = readFileSync("src/lib/orders.functions.ts", "utf8");

const line = (over: Partial<PricedCheckoutLine> = {}): PricedCheckoutLine => ({
  productId: "arroz-5kg",
  name: "Arroz 5kg",
  quantity: 2,
  saleMode: "unit",
  unitPriceCents: 2490,
  lineTotalCents: 4980,
  storeId: null,
  ...over,
});

describe("schema do checkout", () => {
  it("item aceita expectedUnitPriceCents e descarta campo estranho", () => {
    const parsed = checkoutItemSchema.parse({
      productId: "arroz-5kg",
      quantity: 1,
      expectedUnitPriceCents: 2490,
      price: 1,
    });
    expect(parsed.expectedUnitPriceCents).toBe(2490);
    expect(parsed).not.toHaveProperty("price");
  });

  it("quote: retirada sem CEP é válida; padrões são delivery/contacto", () => {
    const pickup = quoteCheckoutSchema.parse({
      items: [{ productId: "arroz-5kg", quantity: 1 }],
      fulfillmentType: "pickup",
    });
    expect(pickup.fulfillmentType).toBe("pickup");
    expect(pickup.cep).toBeUndefined();
    const legacy = quoteCheckoutSchema.parse({
      items: [{ productId: "arroz-5kg", quantity: 1 }],
    });
    expect(legacy.fulfillmentType).toBe("delivery");
  });

  it("carrinho abandonado: consentimento nasce false", () => {
    const parsed = saveAbandonedCartSchema.parse({
      sessionId: "sessao-do-navegador-123",
      items: [{ productId: "arroz-5kg", quantity: 1 }],
    });
    expect(parsed.consent).toBe(false);
  });
});

describe("preço atual e price_changed", () => {
  it("unitário, variação e peso seguem a fórmula do place_order", () => {
    const unit = {
      price: 24.9,
      sale_mode: "unit",
      price_per_kg: null,
      default_grams: null,
    };
    expect(currentUnitPriceCents(unit, null, undefined)).toBe(2490);
    expect(currentUnitPriceCents(unit, 19.9, undefined)).toBe(1990);
    const weight = {
      price: 0,
      sale_mode: "weight",
      price_per_kg: 39.9,
      default_grams: 500,
      min_increment_grams: 100,
    };
    // round(39,90 * 500/1000, 2) = 19,95
    expect(currentUnitPriceCents(weight, null, undefined)).toBe(1995);
    expect(currentUnitPriceCents(weight, null, 250)).toBeNull(); // fora do incremento
    expect(currentUnitPriceCents({ ...weight, price_per_kg: null }, null, 500)).toBeNull();
  });

  it("só linha com esperado diferente vira problem price_changed", () => {
    const items = [
      { productId: "arroz-5kg", quantity: 2, expectedUnitPriceCents: 2290 },
      { productId: "feijao-1kg", quantity: 1, expectedUnitPriceCents: 890 },
      { productId: "cafe-500g", quantity: 1 },
    ];
    const lines = [
      line(),
      line({ productId: "feijao-1kg", unitPriceCents: 890, lineTotalCents: 890 }),
      line({ productId: "cafe-500g", unitPriceCents: 1590, lineTotalCents: 1590 }),
    ];
    expect(priceChangeProblems(items, lines)).toEqual([
      {
        product_id: "arroz-5kg",
        reason: "price_changed",
        expected_unit_price_cents: 2290,
        current_unit_price_cents: 2490,
      },
    ]);
  });

  it("quote não inventa desconto", () => {
    expect(computeQuoteTotals([line()], 990)).toEqual({
      subtotalCents: 4980,
      deliveryFeeCents: 990,
      discountCents: null,
      totalBeforeDiscountCents: 5970,
    });
    expect(computeQuoteTotals([line()], null).totalBeforeDiscountCents).toBeNull();
    expect(computeQuoteTotals([line()], 0).totalBeforeDiscountCents).toBe(4980);
  });
});

describe("token do visitante e fingerprint", () => {
  it("token é opaco/aleatório e só o hash hex64 vai ao banco", async () => {
    const a = generateOpaqueToken();
    const b = generateOpaqueToken();
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    const hash = await hashOpaqueToken(a);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(a);
    expect(await hashOpaqueToken(a)).toBe(hash);
    expect(await hashOpaqueToken(b)).not.toBe(hash);
  });

  it("fingerprint ignora ordem das linhas e muda com o carrinho", async () => {
    const base = {
      customerPhone: "(11) 99999-0000",
      fulfillmentType: "pickup" as const,
      deliveryDate: "2026-12-30",
      deliverySlot: "10-12",
      items: [
        { productId: "arroz-5kg", quantity: 1 },
        { productId: "feijao-1kg", quantity: 2, variantId: "v1" },
      ],
    };
    const same = await checkoutFingerprint({
      ...base,
      customerPhone: "11999990000",
      items: [...base.items].reverse(),
    });
    expect(same).toBe(await checkoutFingerprint(base));
    expect(same).toMatch(/^[0-9a-f]{64}$/);
    const changed = await checkoutFingerprint({
      ...base,
      items: [{ productId: "arroz-5kg", quantity: 2 }],
    });
    expect(changed).not.toBe(same);
  });
});

describe("CEP / ViaCEP", () => {
  it("normaliza e recusa CEP repetido/inválido", () => {
    expect(normalizeCep("01310-100")).toBe("01310100");
    expect(normalizeCep("11111111")).toBeNull();
    expect(normalizeCep("123")).toBeNull();
    expect(normalizeCep(null)).toBeNull();
  });

  it("parseia sucesso, erro e lixo do ViaCEP", () => {
    expect(
      parseViaCepResponse("01310100", {
        logradouro: "Avenida Paulista",
        bairro: "Bela Vista",
        localidade: "São Paulo",
        uf: "SP",
      }),
    ).toEqual({
      cep: "01310100",
      street: "Avenida Paulista",
      district: "Bela Vista",
      city: "São Paulo",
      state: "SP",
    });
    expect(parseViaCepResponse("99999999", { erro: true })).toBeNull();
    expect(parseViaCepResponse("01310100", null)).toBeNull();
    expect(parseViaCepResponse("01310100", { localidade: "X" })).toBeNull();
  });
});

describe("migration ausente", () => {
  it("reconhece função/tabela/coluna inexistente", () => {
    expect(isMissingCheckoutMigrationError({ code: "42883" })).toBe(true);
    expect(isMissingCheckoutMigrationError({ code: "PGRST202" })).toBe(true);
    expect(
      isMissingCheckoutMigrationError({
        message: "Could not find the function public.place_order_checkout",
      }),
    ).toBe(true);
    expect(isMissingCheckoutMigrationError({ code: "23505" })).toBe(false);
    expect(isMissingCheckoutMigrationError(null)).toBe(false);
  });
});

describe("contrato da migration 0014", () => {
  it("cart_items ganha identidade de linha sem apagar dados", () => {
    expect(sql).toContain("ADD COLUMN IF NOT EXISTS variant_id");
    expect(sql).toContain("sale_mode");
    expect(sql).toContain("estimated_grams");
    expect(sql).toContain("cart_items_line_identity_key");
    expect(sql).toContain("coalesce(variant_id, '')");
    expect(sql).not.toMatch(/DROP TABLE|DELETE FROM public\.cart_items/);
  });

  it("orders: fulfillment/instruções/substituição/hash/fingerprint", () => {
    for (const column of [
      "fulfillment_type",
      "delivery_instructions",
      "substitution_preference",
      "delivery_cep",
      "guest_token_hash",
      "checkout_fingerprint",
    ]) {
      expect(sql).toContain(column);
    }
    expect(sql).toContain("orders_fulfillment_shape_check");
    expect(sql).toContain("delivery_fee = 0");
    expect(sql).toContain("orders_guest_token_hash_key");
  });

  it("abandonado exige consentimento p/ contato; attempts só hash", () => {
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS public.abandoned_carts");
    expect(sql).toContain("abandoned_carts_consent_contact_check");
    expect(sql).toContain("recovery_token_hash");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS public.checkout_attempts");
    expect(sql).toContain("attempt_key_hash");
    expect(sql).toContain("ENABLE ROW LEVEL SECURITY");
  });

  it("RPCs são service_role e o wrapper delega sem dupla criação", () => {
    for (const fn of [
      "place_order_checkout",
      "guest_order_lookup",
      "abandoned_cart_upsert",
      "abandoned_cart_recover",
      "checkout_rate_limit",
    ]) {
      expect(sql).toContain(`FUNCTION public.${fn}`);
      expect(sql).toMatch(new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${fn}\\(`));
    }
    expect(sql).toContain("public.place_order_promo(");
    expect(sql).toContain("public.place_order(");
    expect(sql).toContain("idempotency_conflict");
    expect(sql).toContain("pickup_unavailable");
    expect(sql).not.toMatch(/GRANT EXECUTE[^;]*TO (anon|authenticated)/);
  });

  it("servidor: price_changed, token uma vez e fallback honesto", () => {
    expect(orders).toContain('"price_changed"');
    expect(orders).toContain("confirmChanges");
    expect(orders).toContain("place_order_checkout");
    expect(orders).toContain("pickup_unavailable");
    expect(orders).toContain("guest_token_set");
    expect(orders).toContain("checkoutMigrationApplied");
  });
});
