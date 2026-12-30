import { describe, expect, it } from "vitest";
import {
  applySeasonalCampaign,
  averageMinutes,
  buildAbcCurve,
  buildDaySummary,
  buildProfitability,
  buildReplenishment,
  cancellationReasons,
  checkoutAbandonment,
  DEFAULT_STOREFRONT_CONFIG,
  effectiveStorefrontVersion,
  goalProgress,
  incompleteProductIssues,
  isValidGtin,
  lastPriceChangePercent,
  moveIndicator,
  normalizeDashboardPreferences,
  normalizeStorefrontConfig,
  orderDepartments,
  parsePriceToCents,
  validateQuickProduct,
  type BiProductEconomics,
  type StorefrontVersion,
} from "./fase26-29-core";

describe("Fase 26 — preferências, metas e resumo do dia", () => {
  it("normaliza ordem/ocultos/metas e indicador novo entra no fim", () => {
    const prefs = normalizeDashboardPreferences({
      order: ["no_photo", "revenue", "no_photo", "desconhecido"],
      hidden: ["orders", "orders", "x"],
      dailyGoalCents: 150000.4,
      monthlyGoalCents: -5,
    });
    expect(prefs.order.slice(0, 2)).toEqual(["no_photo", "revenue"]);
    expect(prefs.order).toHaveLength(14);
    expect(prefs.hidden).toEqual(["orders"]);
    expect(prefs.dailyGoalCents).toBe(150000);
    expect(prefs.monthlyGoalCents).toBeNull();
  });

  it("arrastar move sem perder itens", () => {
    expect(moveIndicator(["revenue", "orders", "no_photo"], "no_photo", 0)).toEqual([
      "no_photo",
      "revenue",
      "orders",
    ]);
    expect(moveIndicator(["revenue"], "orders", 0)).toEqual(["revenue"]);
  });

  it("meta: progresso real, sem meta = null", () => {
    expect(goalProgress(75000, 100000)).toMatchObject({
      percent: 75,
      remainingCents: 25000,
      reached: false,
    });
    expect(goalProgress(120000, 100000)?.reached).toBe(true);
    expect(goalProgress(100, null)).toBeNull();
  });

  it("abertura/fechamento e alertas por prioridade, fonte ausente não vira zero", () => {
    const s = buildDaySummary({
      revenueToday: 1234.56,
      ordersToday: 12,
      pendingConfirmation: 2,
      deliveriesTodayTotal: 5,
      deliveriesTodayDone: 3,
      overdueDeliveries: 1,
      criticalStock: 4,
      outOfStock: 1,
      pendingPayments: null,
      integrationFailures: null,
    });
    expect(s.opening[0]).toContain("2 pedido(s)");
    expect(s.closing[0]).toContain("12 pedido(s)");
    expect(s.alerts[0]?.priority).toBe("critical");
    expect(s.alerts.map((a) => a.id)).toContain("payments_unavailable");
    expect(s.alerts.map((a) => a.id)).toContain("integration_unavailable");
  });
});

describe("Fase 27 — editor visual", () => {
  it("padrão é o vermelho Matos e config inválida volta ao padrão seguro", () => {
    const cfg = normalizeStorefrontConfig({
      colors: { primary: "roxo", primaryDark: "#123456" },
      logoUrl: "http://inseguro.test/logo.png",
      menuLinks: [
        { label: "Ofertas", href: "/ofertas" },
        { label: "XSS", href: "javascript:alert(1)" },
      ],
      sections: [{ key: "offers", visible: false, title: "Promoções" }, { key: "x" }],
      campaign: "natal",
    });
    expect(cfg.colors.primary).toBe("#e00202");
    expect(cfg.colors.primaryDark).toBe("#123456");
    expect(cfg.logoUrl).toBeNull();
    expect(cfg.menuLinks).toEqual([{ label: "Ofertas", href: "/ofertas" }]);
    expect(cfg.sections[0]).toEqual({ key: "offers", visible: false, title: "Promoções" });
    expect(cfg.sections).toHaveLength(7);
    expect(cfg.campaign).toBe("natal");
    expect(DEFAULT_STOREFRONT_CONFIG.colors.primary).toBe("#e00202");
  });

  it("campanha sazonal preenche aviso sem apagar o resto", () => {
    const cfg = applySeasonalCampaign(
      { ...DEFAULT_STOREFRONT_CONFIG, footerText: "Rodapé" },
      "black-friday",
    );
    expect(cfg.announcement).toContain("Black Friday");
    expect(cfg.footerText).toBe("Rodapé");
  });

  it("vigente: agendada vencida vence publicada antiga; rascunho nunca", () => {
    const v = (partial: Partial<StorefrontVersion>): StorefrontVersion => ({
      id: "v",
      version: 1,
      status: "published",
      config: DEFAULT_STOREFRONT_CONFIG,
      publishAt: null,
      createdAt: "2026-12-01T00:00:00Z",
      publishedAt: "2026-12-01T00:00:00Z",
      note: "",
      ...partial,
    });
    const now = new Date("2026-12-30T12:00:00Z");
    expect(
      effectiveStorefrontVersion(
        [
          v({ id: "pub", version: 1 }),
          v({ id: "draft", version: 3, status: "draft", publishedAt: null }),
          v({
            id: "sched",
            version: 2,
            status: "scheduled",
            publishAt: "2026-12-30T10:00:00Z",
            publishedAt: null,
          }),
          v({
            id: "future",
            version: 4,
            status: "scheduled",
            publishAt: "2027-01-01T00:00:00Z",
            publishedAt: null,
          }),
        ],
        now,
      )?.id,
    ).toBe("sched");
    expect(effectiveStorefrontVersion([], now)).toBeNull();
  });

  it("departamentos: ordem do editor e ocultos fora", () => {
    const cfg = normalizeStorefrontConfig({
      departmentOrder: ["bebidas", "mercearia"],
      hiddenDepartments: ["pet"],
    });
    expect(
      orderDepartments(
        [{ slug: "mercearia" }, { slug: "pet" }, { slug: "bebidas" }, { slug: "padaria" }],
        cfg,
      ).map((d) => d.slug),
    ).toEqual(["bebidas", "mercearia", "padaria"]);
  });
});

describe("Fase 28 — cadastro rápido", () => {
  it("preço pt-BR e GTIN com dígito verificador", () => {
    expect(parsePriceToCents("12,90")).toBe(1290);
    expect(parsePriceToCents("R$ 1.234,56")).toBe(123456);
    expect(parsePriceToCents("0")).toBeNull();
    expect(parsePriceToCents("abc")).toBeNull();
    expect(isValidGtin("7891000315507")).toBe(true);
    expect(isValidGtin("7891000315508")).toBe(false);
    expect(isValidGtin("123")).toBe(false);
  });

  it("duplicidade por EAN/nome e essenciais", () => {
    const existing = [{ id: "a", name: "Arroz 5kg", ean: "7891000315507" }];
    const dup = validateQuickProduct(
      {
        name: "arroz 5kg",
        barcode: "7891000315507",
        price: "25,90",
        departmentSlug: "mercearia",
        unit: "pct",
        initialStock: "10",
        photoUrl: null,
        brand: "",
      },
      existing,
    );
    expect(dup.errors).toEqual([]);
    expect(dup.duplicates).toHaveLength(1);
    expect(dup.warnings.join(" ")).toContain("duplicidade");
    const bad = validateQuickProduct(
      {
        name: "",
        barcode: "7891000315508",
        price: "",
        departmentSlug: "",
        unit: "un",
        initialStock: "-1",
        photoUrl: null,
        brand: "",
      },
      [],
    );
    expect(bad.errors.length).toBeGreaterThanOrEqual(4);
  });

  it("incompletos e histórico de preços", () => {
    expect(incompleteProductIssues({ id: "x", name: "X", price: 0, stock: null })).toEqual(
      expect.arrayContaining(["sem foto", "preço inválido", "estoque desconhecido"]),
    );
    expect(
      lastPriceChangePercent([
        {
          productId: "x",
          variantId: null,
          oldPriceCents: 1000,
          newPriceCents: 1100,
          changedAt: "2026-12-01T00:00:00Z",
          source: "painel",
        },
      ]),
    ).toBe(10);
    expect(lastPriceChangePercent([])).toBeNull();
  });
});

const product = (partial: Partial<BiProductEconomics>): BiProductEconomics => ({
  productId: "p",
  label: "Produto",
  quantity: 0,
  netRevenueCents: 0,
  costCents: null,
  marginPercent: null,
  stock: null,
  minStock: null,
  daysWithoutSale: null,
  ...partial,
});

describe("Fase 29 — BI comercial", () => {
  const rows = [
    product({
      productId: "a",
      label: "A",
      quantity: 100,
      netRevenueCents: 80000,
      costCents: 40000,
      marginPercent: 50,
      stock: 10,
      minStock: 5,
    }),
    product({
      productId: "b",
      label: "B",
      quantity: 50,
      netRevenueCents: 15000,
      costCents: 14000,
      marginPercent: 6.7,
      stock: 2,
      minStock: 10,
    }),
    product({
      productId: "c",
      label: "C",
      quantity: 10,
      netRevenueCents: 5000,
      stock: 30,
      daysWithoutSale: 45,
    }),
    product({
      productId: "d",
      label: "D",
      quantity: 0,
      netRevenueCents: 0,
      stock: 20,
      daysWithoutSale: 60,
    }),
  ];

  it("rentabilidade, menor margem, parados e sem custo", () => {
    const r = buildProfitability(rows);
    expect(r.mostProfitable[0]).toMatchObject({ productId: "a", grossProfitCents: 40000 });
    expect(r.lowestMargin[0]?.productId).toBe("b");
    expect(r.stalled.map((p) => p.productId)).toEqual(["d", "c"]);
    expect(r.withoutCostCount).toBe(1);
  });

  it("ABC 80/95 por receita real", () => {
    expect(buildAbcCurve(rows).map((r) => [r.productId, r.abc])).toEqual([
      ["a", "A"],
      ["b", "B"],
      ["c", "C"],
    ]);
    expect(buildAbcCurve([])).toEqual([]);
  });

  it("reposição pela venda média; estoque desconhecido fora", () => {
    const r = buildReplenishment(
      [...rows, product({ productId: "e", label: "E", quantity: 999, stock: null })],
      10,
      7,
    );
    expect(r.map((x) => x.productId)).not.toContain("e");
    const b = r.find((x) => x.productId === "b");
    expect(b).toMatchObject({ avgDailySales: 5, suggestedQty: 33 });
  });

  it("abandono, tempos e motivos sem inventar", () => {
    expect(checkoutAbandonment({ activeCarts: 10, convertedCarts: 30, expiredCarts: 10 })).toEqual({
      total: 50,
      abandonmentPercent: 40,
      conversionPercent: 60,
    });
    expect(
      checkoutAbandonment({ activeCarts: 0, convertedCarts: 0, expiredCarts: 0 })
        .abandonmentPercent,
    ).toBeNull();
    expect(
      averageMinutes([
        { from: "2026-12-30T10:00:00Z", to: "2026-12-30T10:30:00Z" },
        { from: null, to: "2026-12-30T10:30:00Z" },
        { from: "2026-12-30T11:00:00Z", to: "2026-12-30T10:00:00Z" },
      ]),
    ).toEqual({ average: 30, samples: 1 });
    expect(cancellationReasons(["Cliente desistiu", null, "Cliente desistiu"])[0]).toMatchObject({
      reason: "Cliente desistiu",
      count: 2,
    });
  });
});
