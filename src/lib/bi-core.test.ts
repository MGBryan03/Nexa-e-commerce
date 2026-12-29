import { describe, expect, it } from "vitest";
import {
  avgTicketCents,
  comparePercent,
  emptyBiReport,
  formatBrlCents,
  formatPercent,
  marginPercent,
  normalizeBiReport,
  previousPeriod,
} from "./bi-core";
import {
  BI_EXPORT_PERMISSION,
  BI_VIEW_PERMISSION,
  biExportSchema,
  biReportFiltersSchema,
  isMissingBiMigrationError,
} from "./bi-schemas";

const rpcPayload = {
  period: { from: "2026-12-08", to: "2026-12-14" },
  summary: {
    orders: 10,
    items: 25,
    quantity: 30,
    gross_revenue_cents: "100000",
    discount_cents: 5000,
    refund_cents: 3000,
    delivery_fee_cents: 2000,
    cancelled_orders: 2,
    cancelled_revenue_cents: 8000,
    cost_cents: 46000,
  },
  previous: {
    orders: 8,
    grossRevenueCents: 80000,
    discountCents: 0,
    refundCents: 0,
    costCents: 40000,
  },
  by_product: [
    {
      product_id: "p1",
      name: "Arroz 5kg",
      sku: "ARR5",
      category: "Mercearia",
      department: "Alimentos",
      orders: 6,
      quantity: 12,
      gross_revenue_cents: 60000,
      discount_cents: 5000,
      refund_cents: 3000,
      stock: 40,
      // PII que nunca pode atravessar o normalize:
      customer_name: "Fulana de Tal",
      customer_email: "fulana@example.com",
      customer_phone: "11999999999",
    },
    { product_id: "p2", name: "Feijão 1kg", orders: 4, gross_revenue_cents: 40000 },
  ],
  by_category: [{ key: "mercearia", label: "Mercearia", orders: 10, net_revenue_cents: 92000 }],
  by_department: [{ key: "alimentos", label: "Alimentos", orders: 10, net_revenue_cents: 92000 }],
  by_hour: [{ hour: 19, orders: 4, net_revenue_cents: 40000 }],
  by_weekday: [{ weekday: 6, orders: 5, net_revenue_cents: 50000 }],
  financial: {
    available: true,
    received_cents: 90000,
    pending_cents: 2000,
    refunded_cents: 3000,
    by_payment_method: [
      { method: "pix", label: "Pix", orders: 7, amount_cents: 70000, refunded_cents: 3000 },
    ],
  },
  stock: {
    available: true,
    products: 100,
    out_of_stock: 3,
    low_stock: 5,
    cost_value_cents: 500000,
  },
  logistics: {
    deliveries: 8,
    delivered: 7,
    failed: 1,
    pickup_orders: 2,
    delivery_orders: 8,
    on_time_percent: 85.7,
  },
  customers: { total: 9, new_customers: 3, returning_customers: 6, repeat_rate_percent: 66.67 },
  generated_at: "2026-12-14T20:00:00-03:00",
};

describe("bi-core normalize (Fase 36)", () => {
  it("deriva líquida = bruta - desconto + frete (estorno à parte); cancelado fora", () => {
    const report = normalizeBiReport(rpcPayload);
    expect(report.summary.grossRevenueCents).toBe(100000);
    expect(report.summary.discountCents).toBe(5000);
    expect(report.summary.refundCents).toBe(3000);
    expect(report.summary.netRevenueCents).toBe(97000);
    expect(report.summary.cancelledOrders).toBe(2);
    expect(report.summary.cancelledRevenueCents).toBe(8000);
    // Entrega é campo próprio, não entra na líquida.
    expect(report.summary.deliveryFeeCents).toBe(2000);
    expect(report.summary.avgTicketCents).toBe(9700);
    expect(report.summary.grossProfitCents).toBe(51000);
    expect(report.summary.marginPercent).toBeCloseTo(52.58, 2);
  });

  it("comparação com anterior e janela anterior equivalente", () => {
    const report = normalizeBiReport(rpcPayload);
    expect(report.period.previousFrom).toBe("2026-12-01");
    expect(report.period.previousTo).toBe("2026-12-07");
    expect(report.previous?.netRevenueCents).toBe(80000);
    expect(report.comparison.netRevenuePercent).toBe(21.25);
    expect(report.comparison.ordersPercent).toBe(25);
    // Desconto anterior zero = sem base, nunca infinito.
    expect(report.comparison.discountPercent).toBeNull();
    expect(report.comparison.marginPercentPoints).toBeCloseTo(2.58, 2);
  });

  it("sem custo a margem é null (nunca 0%), no resumo e no produto", () => {
    const report = normalizeBiReport(rpcPayload);
    const feijao = report.byProduct.find((row) => row.label === "Feijão 1kg");
    expect(feijao?.costCents).toBeNull();
    expect(feijao?.marginPercent).toBeNull();
    expect(feijao?.grossProfitCents).toBeNull();
    expect(marginPercent(10000, null)).toBeNull();
    expect(marginPercent(0, 5000)).toBeNull();
    expect(marginPercent(10000, 6000)).toBe(40);
  });

  it("produto deriva líquida com desconto/estorno e participação", () => {
    const report = normalizeBiReport(rpcPayload);
    const arroz = report.byProduct[0];
    expect(arroz?.label).toBe("Arroz 5kg");
    expect(arroz?.netRevenueCents).toBe(52000);
    expect(arroz?.sharePercent).toBeCloseTo(53.61, 2);
    expect(report.byCategory[0]?.label).toBe("Mercearia");
    expect(report.byDepartment[0]?.label).toBe("Alimentos");
  });

  it("byHour sempre 24 e byWeekday sempre 7, zerados onde não houve venda", () => {
    const report = normalizeBiReport(rpcPayload);
    expect(report.byHour).toHaveLength(24);
    expect(report.byHour[19]?.orders).toBe(4);
    expect(report.byHour[3]?.netRevenueCents).toBe(0);
    expect(report.byHour[3]?.label).toBe("03h");
    expect(report.byWeekday).toHaveLength(7);
    expect(report.byWeekday[6]?.label).toBe("Sábado");
    expect(report.byWeekday[6]?.orders).toBe(5);
    expect(report.byWeekday[0]?.orders).toBe(0);
  });

  it("financeiro/estoque/logística/clientes só agregados, sem PII", () => {
    const report = normalizeBiReport(rpcPayload);
    expect(report.financial.byPaymentMethod[0]?.netCents).toBe(67000);
    expect(report.stock.outOfStock).toBe(3);
    expect(report.logistics.onTimePercent).toBe(85.7);
    expect(report.customers.total).toBe(9);
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain("Fulana");
    expect(serialized).not.toContain("fulana@example.com");
    expect(serialized).not.toContain("11999999999");
  });

  it("fórmulas da RPC mandam; ausentes caem no padrão documentado", () => {
    expect(normalizeBiReport(rpcPayload).formulas.length).toBeGreaterThan(0);
    const custom = normalizeBiReport({
      formulas: [{ key: "x", label: "X", formula: "a - b" }],
    });
    expect(custom.formulas).toEqual([
      { key: "x", label: "X", formula: "a - b", description: null },
    ]);
    const asMap = normalizeBiReport({ formulas: { margem: "(líquida - custo) / líquida" } });
    expect(asMap.formulas[0]?.formula).toContain("custo");
  });

  it("lixo/null vira relatório zerado honesto, sem lançar", () => {
    for (const raw of [null, undefined, "x", 42, [], {}]) {
      const report = normalizeBiReport(raw, { from: "2026-12-01", to: "2026-12-07" });
      expect(report.summary.netRevenueCents).toBe(0);
      expect(report.summary.avgTicketCents).toBeNull();
      expect(report.summary.marginPercent).toBeNull();
      expect(report.previous).toBeNull();
      expect(report.comparison.netRevenuePercent).toBeNull();
      expect(report.byHour).toHaveLength(24);
    }
    expect(emptyBiReport().financial.available).toBe(false);
  });
});

describe("bi-core shape real da RPC 0027", () => {
  it("mapeia meta/summary PT/comparison.previous/breakdowns/time/definitions", () => {
    const report = normalizeBiReport(
      {
        meta: {
          from: "2026-12-08T03:00:00Z",
          to: "2026-12-15T03:00:00Z",
          timezone: "America/Sao_Paulo",
          generated_at: "2026-12-14T23:00:00Z",
        },
        definitions: { margin: "receita com custo menos custo atual" },
        summary: {
          confirmados: 10,
          cancelados: 2,
          entregues: 7,
          bruto_cents: 100000,
          descontos_cents: 5000,
          frete_cents: 2000,
          vendas_liquidas_cents: 97000,
          cancelado_cents: 8000,
          recebidos_cents: 90000,
          ticket_medio_cents: 9700,
          unidades: 30,
        },
        comparison: {
          previous: {
            confirmados: 8,
            bruto_cents: 80000,
            descontos_cents: 0,
            frete_cents: 0,
            vendas_liquidas_cents: 80000,
            ticket_medio_cents: 10000,
            unidades: 20,
          },
        },
        breakdowns: {
          by_product: [
            {
              product_id: "p1",
              name: "Arroz",
              department: "alimentos",
              category: "mercearia",
              units: 12,
              orders: 6,
              revenue_cents: 60000,
              share_pct: 61.86,
            },
          ],
          by_status: [{ status: "delivered", orders: 7, total_cents: 70000 }],
          by_channel: [
            { channel: "delivery", orders: 8, confirmed: 7, net_sales_cents: 80000 },
            { channel: "pickup", orders: 2, confirmed: 2, net_sales_cents: 17000 },
          ],
          by_region: [{ zone: "Centro", orders: 8, net_sales_cents: 80000 }],
          by_payment_method: [{ method: "pix", confirmed_orders: 7, net_sales_cents: 70000 }],
        },
        time: {
          by_hour: [{ hour: 19, confirmed_orders: 4, net_sales_cents: 40000 }],
          by_weekday: [
            { weekday: 6, label: "sabado", confirmed_orders: 5, net_sales_cents: 50000 },
          ],
        },
        financial: {
          cost_coverage_revenue_pct: 80,
          cost_cents: 40000,
          gross_margin_cents: 10000,
          gross_margin_pct: 20,
          refunds_succeeded_cents: 3000,
          discounts_cents: 5000,
          freight_cents: 2000,
        },
        stock: {
          tracked_products: 100,
          tracked_without_balance: 4,
          rupture_products: 3,
          below_minimum_products: 5,
          no_movement_products: 9,
          below_minimum: [{ product_id: "p9", name: "Leite", physical_qty: 2, min_qty: 6 }],
        },
        operations: { delivered_late_pct: 10 },
        customers: {
          active_customers: 9,
          new_customers: 3,
          returning_customers: 6,
          repeat_rate_pct: 66.67,
          frequency: { avg_orders_per_customer: 1.11 },
        },
      },
      { from: "2026-12-08", to: "2026-12-14" },
    );
    expect(report.period.from).toBe("2026-12-08");
    expect(report.summary.orders).toBe(10);
    expect(report.summary.netRevenueCents).toBe(97000);
    expect(report.summary.refundCents).toBe(3000);
    // Cobertura de custo 80% < 100%: custo total null, margem do subconjunto.
    expect(report.summary.costCents).toBeNull();
    expect(report.summary.marginPercent).toBe(20);
    expect(report.previous?.orders).toBe(8);
    expect(report.byProduct[0]?.netRevenueCents).toBe(60000);
    expect(report.byStatus[0]?.label).toBe("delivered");
    expect(report.byHour[19]?.orders).toBe(4);
    expect(report.byWeekday[6]?.label).toBe("Sábado");
    expect(report.financial.receivedCents).toBe(90000);
    expect(report.financial.byPaymentMethod[0]?.netCents).toBe(70000);
    expect(report.stock.lowStockItems[0]?.stock).toBe(2);
    expect(report.logistics.deliveryOrders).toBe(8);
    expect(report.logistics.pickupOrders).toBe(2);
    expect(report.logistics.onTimePercent).toBe(90);
    expect(report.customers.avgOrdersPerCustomer).toBe(1.11);
    expect(report.formulas[0]?.formula).toContain("custo atual");
    expect(report.generatedAt).toBe("2026-12-14T23:00:00Z");
  });
});

describe("bi-core helpers", () => {
  it("formatBrlCents a partir de centavos inteiros", () => {
    expect(formatBrlCents(0)).toBe("R$ 0,00");
    expect(formatBrlCents(5)).toBe("R$ 0,05");
    expect(formatBrlCents(123456)).toBe("R$ 1.234,56");
    expect(formatBrlCents(-123456)).toBe("-R$ 1.234,56");
    expect(formatBrlCents(100000000)).toBe("R$ 1.000.000,00");
    expect(formatBrlCents(null)).toBe("—");
  });

  it("comparePercent sem base é null (inclusive 0 x 0)", () => {
    expect(comparePercent(100, 0)).toBeNull();
    expect(comparePercent(0, 0)).toBeNull();
    expect(comparePercent(100, null)).toBeNull();
    expect(comparePercent(null, 100)).toBeNull();
    expect(comparePercent(150, 100)).toBe(50);
    expect(comparePercent(50, 100)).toBe(-50);
    expect(formatPercent(null)).toBe("sem base");
    expect(formatPercent(12.5)).toBe("+12,50%");
    expect(avgTicketCents(10000, 0)).toBeNull();
  });

  it("previousPeriod atravessa mês/ano/bissexto e rejeita invertido", () => {
    expect(previousPeriod("2026-12-08", "2026-12-14")).toEqual({
      previousFrom: "2026-12-01",
      previousTo: "2026-12-07",
    });
    expect(previousPeriod("2027-01-01", "2027-01-07")).toEqual({
      previousFrom: "2026-12-25",
      previousTo: "2026-12-31",
    });
    // 2028 é bissexto: 28/fev–01/mar (3 dias) x 25–27/fev.
    expect(previousPeriod("2028-02-28", "2028-03-01")).toEqual({
      previousFrom: "2028-02-25",
      previousTo: "2028-02-27",
    });
    expect(previousPeriod("2026-12-14", "2026-12-08")).toBeNull();
    expect(previousPeriod("2026-02-30", "2026-03-01")).toBeNull();
    expect(previousPeriod("08/12/2026", "14/12/2026")).toBeNull();
  });
});

describe("bi-schemas (permissão/filtros strict)", () => {
  it("aceita filtros completos, aplica defaults e dedupe de status", () => {
    const parsed = biReportFiltersSchema.parse({
      from: "2026-12-01",
      to: "2026-12-07",
      departmentSlug: "Alimentos",
      categorySlug: "mercearia",
      productId: "11111111-1111-4111-8111-111111111111",
      statuses: ["delivered", "delivered", "cancelled"],
      channel: "delivery",
      region: "Centro",
    });
    expect(parsed.departmentSlug).toBe("alimentos");
    expect(parsed.statuses).toEqual(["delivered", "cancelled"]);
    expect(parsed.comparePrevious).toBe(true);
    expect(parsed.limit).toBe(20);
    expect(parsed.timezone).toBe("America/Sao_Paulo");
  });

  it("rejeita campo desconhecido — permissão/loja/usuário do cliente nunca entra", () => {
    const base = { from: "2026-12-01", to: "2026-12-07" };
    for (const extra of [
      { permission: "reports.view" },
      { storeId: "11111111-1111-4111-8111-111111111111" },
      { userId: "x" },
      { isAdmin: true },
      { role: "proprietario" },
    ]) {
      expect(biReportFiltersSchema.safeParse({ ...base, ...extra }).success).toBe(false);
    }
    expect(BI_VIEW_PERMISSION).toBe("reports.view");
    expect(BI_EXPORT_PERMISSION).toBe("reports.export");
  });

  it("rejeita data inválida, período invertido/longo, status/canal fora da lista", () => {
    const bad = [
      { from: "2026-02-30", to: "2026-03-01" },
      { from: "2026-12-07", to: "2026-12-01" },
      { from: "2025-01-01", to: "2026-12-31" },
      { from: "2026-12-01", to: "2026-12-07", statuses: ["voando"] },
      { from: "2026-12-01", to: "2026-12-07", channel: "telefone" },
      { from: "2026-12-01", to: "2026-12-07", productId: "x".repeat(121) },
      { from: "2026-12-01", to: "2026-12-07", region: "x".repeat(81) },
      { from: "2026-12-01", to: "2026-12-07", limit: 0 },
    ];
    for (const input of bad) {
      expect(biReportFiltersSchema.safeParse(input).success).toBe(false);
    }
  });

  it("export schema: formato fechado (xls, nunca xlsx) + filtros strict", () => {
    const filters = { from: "2026-12-01", to: "2026-12-07" };
    expect(biExportSchema.safeParse({ format: "xls", filters }).success).toBe(true);
    expect(biExportSchema.safeParse({ format: "xlsx", filters }).success).toBe(false);
    expect(biExportSchema.safeParse({ format: "csv", filters, permission: "x" }).success).toBe(
      false,
    );
  });

  it("isMissingBiMigrationError reconhece RPC ausente e ignora o resto", () => {
    expect(isMissingBiMigrationError({ code: "PGRST202", message: "x" })).toBe(true);
    expect(
      isMissingBiMigrationError({ code: "42883", message: "function bi_report does not exist" }),
    ).toBe(true);
    expect(isMissingBiMigrationError({ code: "42501", message: "permission denied" })).toBe(false);
    expect(isMissingBiMigrationError(null)).toBe(false);
  });
});
