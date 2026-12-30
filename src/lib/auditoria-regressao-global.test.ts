import { readFileSync } from "fs";
import { describe, expect, it } from "vitest";
import { normalizeBiReport, redactBiReportCosts } from "./bi-core";
import {
  isCacheEntryStale,
  isMissingExpired,
  mergeCatalogProducts,
  shouldReplaceCachedProduct,
} from "./catalog-cache";
import { formatCep, isCompleteCep } from "./cep-storage";
import {
  hasUnknownStock,
  unknownStockProblemMessage,
  unknownStockSignature,
} from "./checkout-stock";
import { loyaltyBaseBRL, loyaltyBaseCents } from "./loyalty-checkout";
import { buildOrderMessage } from "./order-message";
import { clampPage, pageOffset, totalPages } from "./pagination";
import {
  enabledPresencialPaymentMethods,
  validatePresencialPaymentMethod,
  type PaymentMethodConfigRow,
} from "./payment-checkout";
import { validateCouponSchema } from "./promo-schemas";

const read = (path: string) => readFileSync(path, "utf8");

describe("auditoria de regressão — checkout/estoque desconhecido", () => {
  const unknown = {
    product: { id: "p1", name: "Arroz", stock: null },
    qty: 2,
    saleMode: "unit",
  };
  const knownVariant = {
    product: { id: "p2", name: "Leite", stock: null },
    variantId: "v1",
    variant: { id: "v1", name: "Integral", stock: 4 },
    qty: 1,
  };

  it("variação conhecida manda sobre produto desconhecido", () => {
    expect(hasUnknownStock(unknown)).toBe(true);
    expect(hasUnknownStock(knownVariant)).toBe(false);
  });

  it("assinatura muda quando o conjunto confirmado muda", () => {
    expect(unknownStockSignature([unknown])).not.toBe(
      unknownStockSignature([{ ...unknown, qty: 3 }]),
    );
    expect(unknownStockSignature([knownVariant])).toBe("[]");
  });

  it("problema do banco vira mensagem explícita, não erro genérico", () => {
    expect(unknownStockProblemMessage([{ reason: "unknown_stock_confirmation_required" }])).toMatch(
      /estoque a confirmar/i,
    );
    expect(unknownStockProblemMessage([{ reason: "out_of_stock" }])).toBeNull();
  });

  it("UI confirma, servidor mapeia flag e fingerprint inclui confirmação", () => {
    const checkout = read("src/components/CheckoutScheduler.tsx");
    const orders = read("src/lib/orders.functions.ts");
    const checkoutServer = read("src/lib/checkout.functions.ts");
    expect(checkout).toContain("Estoque a confirmar");
    expect(checkout).toContain("unknownStockConfirmed: true");
    expect(orders).toContain("unknown_stock_confirmed: true");
    expect(checkoutServer).toContain("unknownStockConfirmed");
  });
});

describe("auditoria de regressão — pagamento presencial configurável", () => {
  const rows: PaymentMethodConfigRow[] = [
    {
      store_id: null,
      method: "cash",
      channel: "presencial",
      label: "Dinheiro",
      enabled: true,
      sort_order: 3,
    },
    {
      store_id: null,
      method: "pix",
      channel: "presencial",
      label: "Pix na entrega",
      enabled: false,
      sort_order: 1,
    },
    {
      store_id: null,
      method: "pix_online",
      channel: "online",
      label: "Pix online",
      enabled: true,
      sort_order: 0,
    },
  ];

  it("só oferece presencial habilitado, com label/ordem do banco", () => {
    expect(enabledPresencialPaymentMethods(rows)).toEqual([
      { id: "cash", label: "Dinheiro", sortOrder: 3 },
    ]);
  });

  it("servidor rejeita desativado e aceita combinar depois (null)", () => {
    expect(validatePresencialPaymentMethod("pix", rows)).toMatchObject({
      ok: false,
      error: "payment_method_unavailable",
    });
    expect(validatePresencialPaymentMethod(null, rows)).toMatchObject({ ok: true });
    expect(validatePresencialPaymentMethod("cash", rows)).toMatchObject({ ok: true });
  });

  it("checkout busca config e placeOrder relê no servidor", () => {
    expect(read("src/components/CheckoutScheduler.tsx")).toContain("getCheckoutPaymentMethods");
    expect(read("src/lib/orders.functions.ts")).toContain("validatePresencialPaymentMethod");
    expect(read("src/components/CheckoutScheduler.tsx")).not.toContain("PAYMENT_METHODS.map");
  });
});

describe("auditoria de regressão — promoção/fidelidade/WhatsApp", () => {
  it("estimativa aceita ausência de cupom", () => {
    const parsed = validateCouponSchema.parse({
      items: [{ productId: "p1", quantity: 1 }],
    });
    expect(parsed.couponCode).toBeUndefined();
  });

  it("base de fidelidade exclui desconto de mercadoria, não o de frete", () => {
    expect(loyaltyBaseCents(10_000, 1_500)).toBe(8_500);
    expect(loyaltyBaseBRL(100, 1_500)).toBe(85);
    expect(loyaltyBaseCents(1_000, 2_000)).toBe(0);
  });

  it("WhatsApp usa variação/peso/subtotal gravados", () => {
    const message = buildOrderMessage(
      {
        orderNumber: "MM-1",
        name: "Ana",
        phone: "11999999999",
        address: "Rua A",
        date: "30/12/2026",
        slot: "08h",
        items: [
          {
            name: "Queijo",
            qty: 1,
            unitPrice: 40,
            subtotal: 20,
            variantName: "Fatiado",
            saleMode: "weight",
            estimatedGrams: 500,
          },
        ],
        subtotal: 20,
        deliveryFee: 0,
        discount: 0,
        total: 20,
        paymentMethod: "cash",
        paymentLabel: "Dinheiro na entrega",
      },
      (v) => `R$ ${v.toFixed(2)}`,
    );
    expect(message).toContain("Fatiado");
    expect(message).toContain("500 g estimadas");
    expect(message).toContain("R$ 40.00/kg");
    expect(message).toContain("Pagamento: Dinheiro na entrega");
  });
});

describe("auditoria de regressão — cache, CEP e paginação", () => {
  it("resposta antiga não sobrescreve produto mais novo", () => {
    const newer = { id: "p1", updatedAt: "2026-12-29T12:00:00Z" };
    const older = { id: "p1", updatedAt: "2026-12-29T10:00:00Z" };
    expect(shouldReplaceCachedProduct(newer, older, 100, 200)).toBe(false);
    expect(mergeCatalogProducts([older], [newer])[0]).toBe(newer);
  });

  it("TTL e missing expiram", () => {
    expect(isCacheEntryStale(0, 60_000)).toBe(true);
    expect(isCacheEntryStale(1_000, 60_000)).toBe(false);
    expect(isMissingExpired(0, 60_000)).toBe(true);
  });

  it("CEP formata e rejeita repetido", () => {
    expect(formatCep("06506025")).toBe("06506-025");
    expect(isCompleteCep("06506-025")).toBe(true);
    expect(isCompleteCep("11111-111")).toBe(false);
  });

  it("página fora do intervalo cai na última válida", () => {
    expect(totalPages(0, 24)).toBe(1);
    expect(clampPage(999, 25, 24)).toBe(2);
    expect(pageOffset(2, 24)).toBe(24);
  });
});

describe("auditoria de regressão — BI sem costs.view", () => {
  it("redige custo/margem e marca costsVisible=false", () => {
    const report = normalizeBiReport({
      summary: { orders: 1, gross_revenue_cents: 10000, cost_cents: 6000 },
      by_product: [
        { product_id: "p1", name: "Arroz", gross_revenue_cents: 10000, cost_cents: 6000 },
      ],
      stock: { products: 1, cost_value_cents: 5000 },
    });
    const redacted = redactBiReportCosts(report);
    expect(redacted.costsVisible).toBe(false);
    expect(redacted.summary.costCents).toBeNull();
    expect(redacted.summary.marginPercent).toBeNull();
    expect(redacted.byProduct[0]?.costCents).toBeNull();
    expect(redacted.stock.costValueCents).toBeNull();
  });

  it("meta costs_visible=false já nasce redigido no normalize", () => {
    const report = normalizeBiReport({
      meta: { costs_visible: false },
      summary: { orders: 1, gross_revenue_cents: 10000, cost_cents: 6000 },
    });
    expect(report.costsVisible).toBe(false);
    expect(report.summary.costCents).toBeNull();
  });
});

describe("auditoria de regressão — migration 0033 e RBAC", () => {
  const sql = read("drizzle/migrations/0033_auditoria_regressao_grants_colunas_bi.sql");

  it("revoga grants amplos e reconcede por policy", () => {
    expect(sql).toContain(
      "REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM PUBLIC, anon, authenticated",
    );
    expect(sql).toContain("FROM pg_policies");
    expect(sql).toContain("ALTER DEFAULT PRIVILEGES FOR ROLE postgres");
  });

  it("protege colunas sensíveis nomeadas", () => {
    expect(sql).toContain("column_name <> 'customer_id'");
    expect(sql).toContain("column_name <> 'internal_notes'");
    expect(sql).not.toContain("'guest_token_hash',");
    expect(sql).toContain("GRANT UPDATE (read_at)");
  });

  it("BI direto passa por wrapper com redação", () => {
    expect(sql).toContain("RENAME TO bi_report_unredacted");
    expect(sql).toContain("has_permission(v_uid, 'costs.view')");
    expect(sql).toContain("bi_redact_costs(v_report)");
  });

  it("server functions principais usam permissão granular", () => {
    for (const file of [
      "admin",
      "stock",
      "media",
      "logistics",
      "order-ops",
      "payment",
      "integration",
      "loyalty-admin",
      "promo",
    ]) {
      const source = read(`src/lib/${file}.functions.ts`);
      expect(source, file).not.toContain("await assertAdmin(");
      expect(source, file).toContain("assertPermission");
    }
  });
});
