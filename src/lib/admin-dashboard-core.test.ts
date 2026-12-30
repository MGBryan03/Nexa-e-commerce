import { describe, expect, it } from "vitest";
import {
  buildAdminDashboard,
  dashboardCsv,
  pctChange,
  type BuildDashboardInput,
  type DashboardOrderRow,
} from "./admin-dashboard-core";
import { adminDashboardSchema, parseOrThrow } from "./admin-schemas";

// 29/12/2026 15:00 local — período de 7 dias começa 23/12 00:00,
// anterior equivalente 16/12–22/12.
const NOW = new Date(2026, 11, 29, 15, 0, 0);
const at = (day: number, hour = 10) => new Date(2026, 11, day, hour).toISOString();
const order = (id: string, status: string, total: number, day: number): DashboardOrderRow => ({
  id,
  status,
  total,
  created_at: at(day),
});

function base(over: Partial<BuildDashboardInput> = {}): BuildDashboardInput {
  return {
    days: 7,
    now: NOW,
    orders: [],
    items: [],
    products: [],
    payments: [],
    deliveriesToday: [],
    overdueDeliveries: [],
    statusRows: [],
    ...over,
  };
}

describe("adminDashboardSchema — período estrito", () => {
  it("aceita 1/7/30 e ausente vira 7 (compatibilidade)", () => {
    expect(parseOrThrow(adminDashboardSchema, { days: 1 }).days).toBe(1);
    expect(parseOrThrow(adminDashboardSchema, { days: 30 }).days).toBe(30);
    expect(parseOrThrow(adminDashboardSchema, {}).days).toBe(7);
  });
  it("rejeita outro período e campo extra", () => {
    expect(() => parseOrThrow(adminDashboardSchema, { days: 2 })).toThrow();
    expect(() => parseOrThrow(adminDashboardSchema, { days: "7" })).toThrow();
    expect(() => parseOrThrow(adminDashboardSchema, { days: 7, store_id: "x" })).toThrow();
  });
});

describe("pctChange", () => {
  it("anterior zero não inventa percentual", () => {
    expect(pctChange(100, 0)).toBeNull();
    expect(pctChange(0, 0)).toBe(0);
    expect(pctChange(150, 100)).toBe(50);
    expect(pctChange(50, 100)).toBe(-50);
  });
});

describe("buildAdminDashboard — comparação e definição de venda", () => {
  const orders = [
    order("c1", "delivered", 200, 29),
    order("c2", "confirmed", 100, 25),
    order("p1", "pending_confirmation", 999, 29), // ainda não é venda
    order("x1", "cancelled", 500, 28), // nunca é venda
    order("a1", "delivered", 200, 20), // período anterior
    order("a2", "cancelled", 50, 18),
  ];
  const d = buildAdminDashboard(base({ orders }));

  it("faturamento confirmado exclui pendente e cancelado", () => {
    expect(d.current.revenue).toBe(300);
    expect(d.current.orders).toBe(2);
    expect(d.current.avgTicket).toBe(150);
    expect(d.current.cancelledOrders).toBe(1);
    expect(d.previous.revenue).toBe(200);
    expect(d.comparison.revenuePct).toBe(50);
    expect(d.comparison.ordersPct).toBe(100);
  });

  it("campos legados mantêm a definição antiga (não cancelado)", () => {
    expect(d.salesToday).toBe(1199); // entregue + pendente de hoje
    expect(d.ordersToday).toBe(2);
    expect(d.salesWeek).toBe(1299);
    expect(d.ordersWeek).toBe(3);
  });

  it("alerta de queda só com base real", () => {
    const drop = buildAdminDashboard(
      base({ orders: [order("c", "delivered", 100, 29), order("a", "delivered", 200, 20)] }),
    );
    expect(drop.alerts.some((a) => a.id === "revenue_drop")).toBe(true);
    expect(d.alerts.some((a) => a.id === "revenue_drop")).toBe(false);
  });
});

describe("buildAdminDashboard — recebido × pendente", () => {
  const orders = [order("c1", "delivered", 200, 29), order("c2", "confirmed", 100, 28)];

  it("recebido só de registro pago real, líquido de estorno, sem sandbox", () => {
    const d = buildAdminDashboard(
      base({
        orders,
        payments: [
          {
            order_id: "c1",
            status: "partially_refunded",
            amount_cents: 20000,
            refunded_cents: 5000,
          },
          { order_id: "c2", status: "authorized", amount_cents: 10000, refunded_cents: 0 },
          { order_id: "c2", status: "paid", amount_cents: 10000, refunded_cents: 0, sandbox: true },
        ],
      }),
    );
    expect(d.financial.available).toBe(true);
    expect(d.financial.received).toBe(150);
    expect(d.financial.grossReceived).toBe(200); // bruto antes da devolução
    expect(d.financial.refunds).toBe(50);
    expect(d.financial.pendingAmount).toBe(150); // 300 confirmados − 150 recebidos
    // c2 tem registro vivo (authorized): não é "sem registro", mas não é recebido.
    expect(d.financial.ordersWithoutPaymentRecord).toBe(0);
  });

  it("presencial entregue sem registro não é presumido pago", () => {
    const d = buildAdminDashboard(base({ orders, payments: [] }));
    expect(d.financial.received).toBe(0);
    expect(d.financial.pendingAmount).toBe(300);
    expect(d.financial.ordersWithoutPaymentRecord).toBe(2);
    expect(d.alerts.some((a) => a.id === "orders_without_payment_record")).toBe(true);
  });

  it("sem payment_transactions (0015): null + flag, nunca inventado", () => {
    const d = buildAdminDashboard(base({ orders, payments: null }));
    expect(d.financial.available).toBe(false);
    expect(d.financial.received).toBeNull();
    expect(d.financial.pendingAmount).toBeNull();
    expect(d.current.received).toBeNull();
    expect(d.comparison.receivedPct).toBeNull();
    expect(d.alerts.some((a) => a.id === "financial_unavailable")).toBe(true);
  });
});

describe("buildAdminDashboard — estoque, entregas e vazio", () => {
  it("crítico usa min_stock ou limite padrão; esgotado à parte; null fora", () => {
    const d = buildAdminDashboard(
      base({
        products: [
          { id: "a", name: "A", stock: 3, min_stock: 10 },
          { id: "b", name: "B", stock: 5, min_stock: null }, // limite padrão 5
          { id: "c", name: "C", stock: 6, min_stock: null },
          { id: "e", name: "E", stock: 0, min_stock: 10 },
          { id: "f", name: "F", stock: null, min_stock: 10 },
        ],
      }),
    );
    expect(d.stock.criticalCount).toBe(2);
    expect(d.stock.outOfStockCount).toBe(1);
    expect(d.stock.critical.map((p) => p.id)).toEqual(["a", "b"]);
    expect(d.lowStock.map((p) => p.id)).toEqual(["e", "a", "b"]); // legado: stock <= 5
    expect(d.alerts.some((x) => x.id === "out_of_stock")).toBe(true);
  });

  it("entregas do dia e atrasadas geram alerta com drilldown", () => {
    const d = buildAdminDashboard(
      base({
        deliveriesToday: [
          { id: "1", status: "delivered", delivery_date: "2026-12-29" },
          { id: "2", status: "out_for_delivery", delivery_date: "2026-12-29" },
          { id: "3", status: "cancelled", delivery_date: "2026-12-29" },
        ],
        overdueDeliveries: [{ id: "4", status: "confirmed", delivery_date: "2026-12-27" }],
        statusRows: [{ status: "pending_confirmation", created_at: at(27) }],
      }),
    );
    expect(d.deliveriesToday).toEqual({
      total: 2,
      delivered: 1,
      inProgress: 1,
      pendingConfirmation: 0,
    });
    expect(d.overdueDeliveries).toBe(1);
    expect(d.pendingConfirmation.count).toBe(1);
    expect(d.pendingConfirmation.oldestHours).toBeGreaterThanOrEqual(48);
    const alert = d.alerts.find((a) => a.id === "pending_confirmation");
    expect(alert?.severity).toBe("critical");
    expect(alert?.module).toBe("pedidos");
  });

  it("vazio: zeros honestos, sem alerta inventado, CSV gerado", () => {
    const d = buildAdminDashboard(base());
    expect(d.current).toEqual({
      revenue: 0,
      orders: 0,
      avgTicket: 0,
      cancelledOrders: 0,
      received: 0,
      receivedGross: 0,
      refunds: 0,
    });
    expect(d.comparison.revenuePct).toBe(0);
    expect(d.alerts).toEqual([]);
    expect(d.topProducts).toEqual([]);
    const csv = dashboardCsv(d);
    expect(csv).toContain("indicador;periodo_atual_7d;periodo_anterior;variacao");
    expect(csv).toContain("faturamento_confirmado;0;0;0%");
  });
});
