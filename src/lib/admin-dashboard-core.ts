import { LOW_STOCK_LIMIT } from "@/lib/admin";

/**
 * Fase 28 — núcleo puro do dashboard administrativo.
 *
 * Sem I/O e sem relógio implícito: o servidor busca as linhas (RLS +
 * assertAdmin, sem service role) e passa `now`; aqui só agregação,
 * comparação com o período anterior equivalente e alertas derivados.
 *
 * Definições (documentadas porque número de dashboard sem definição
 * vira discussão):
 * - VENDA CONFIRMADA / FATURAMENTO do período: pedido com status
 *   confirmed, preparing, ready_for_delivery, out_for_delivery ou
 *   delivered. `pending_confirmation` ainda não é venda (aguarda a
 *   loja confirmar) e `cancelled` nunca é venda. Os campos legados
 *   (salesToday/salesWeek/avgTicket) mantêm a definição antiga —
 *   tudo que não foi cancelado — só para compatibilidade da tela
 *   atual; os indicadores novos usam a definição confirmada.
 * - PERÍODO: `days` dias corridos terminando hoje (início às 00:00
 *   locais do servidor, mesma convenção do dashboard antigo). O
 *   período anterior é a janela equivalente imediatamente antes
 *   (ex.: 7 dias atuais × os 7 dias anteriores). O dia de hoje entra
 *   parcial (até agora) contra dias anteriores completos.
 * - RECEBIDO × PENDENTE: só existe com registro real em
 *   payment_transactions (migration 0015). Recebido = soma líquida
 *   (amount_cents − refunded_cents) das transações `paid`/
 *   `partially_refunded`, fora de sandbox, ligadas aos pedidos
 *   confirmados do período. Presencial só conta como recebido se
 *   houver esse registro (confirmação manual) — pedido entregue sem
 *   registro NÃO é presumido pago. Sem a 0015 (ou com erro de
 *   leitura), `financial.available=false` e os valores são null:
 *   nunca inventar recebido. Pendente = faturamento confirmado −
 *   recebido (nunca negativo).
 * - ESTOQUE CRÍTICO: produto ativo com estoque conhecido,
 *   0 < stock <= (min_stock ?? LOW_STOCK_LIMIT). ESGOTADO: stock = 0
 *   (contado à parte, não duplicado no crítico). Estoque null é
 *   desconhecido e fica fora dos dois.
 * - ENTREGAS DO DIA: orders.delivery_date = hoje (data local),
 *   excluindo cancelados. Atrasada: delivery_date < hoje e status
 *   ainda ativo (não entregue nem cancelado).
 */

export type DashboardDays = 1 | 7 | 30;

export const CONFIRMED_ORDER_STATUSES = [
  "confirmed",
  "preparing",
  "ready_for_delivery",
  "out_for_delivery",
  "delivered",
] as const;

export const ACTIVE_ORDER_STATUSES = [
  "pending_confirmation",
  "confirmed",
  "preparing",
  "ready_for_delivery",
  "out_for_delivery",
] as const;

const isConfirmed = (status: string) =>
  (CONFIRMED_ORDER_STATUSES as readonly string[]).includes(status);

export interface DashboardOrderRow {
  id: string;
  status: string;
  total: number;
  created_at: string;
}

export interface DashboardItemRow {
  order_id: string;
  product_id: string;
  product_name: string;
  quantity: number;
}

export interface DashboardProductRow {
  id: string;
  name: string;
  stock: number | null;
  min_stock?: number | null;
}

export interface DashboardPaymentRow {
  order_id: string;
  status: string;
  amount_cents: number;
  refunded_cents: number;
  sandbox?: boolean;
}

export interface DashboardDeliveryRow {
  id: string;
  status: string;
  delivery_date: string;
}

export interface DashboardStatusRow {
  status: string;
  created_at?: string;
}

export interface PeriodMetrics {
  /** Faturamento confirmado (sem pendentes de confirmação/cancelados). */
  revenue: number;
  orders: number;
  avgTicket: number;
  cancelledOrders: number;
  /** Recebido líquido real (bruto − reembolsos); null sem 0015. */
  received: number | null;
  /** Bruto das transações pagas, antes dos reembolsos. */
  receivedGross: number | null;
  /** Reembolsos já devolvidos nessas transações. */
  refunds: number | null;
}

export interface DashboardAlert {
  id: string;
  severity: "info" | "warning" | "critical";
  message: string;
  /** Módulo do painel para o drilldown (orders/stock/products/payments). */
  module: string;
}

export interface AdminDashboardData {
  days: DashboardDays;
  periodStart: string;
  previousStart: string;
  /** Campos legados — mesma definição de antes da Fase 28. */
  salesToday: number;
  ordersToday: number;
  salesWeek: number;
  ordersWeek: number;
  avgTicket: number;
  counts: Record<string, number>;
  topProducts: { id: string; name: string; qty: number }[];
  lowStock: { id: string; name: string; stock: number | null }[];
  /** Indicadores do período escolhido × anterior equivalente. */
  current: PeriodMetrics;
  previous: PeriodMetrics;
  comparison: {
    revenuePct: number | null;
    ordersPct: number | null;
    avgTicketPct: number | null;
    receivedPct: number | null;
  };
  pendingConfirmation: { count: number; oldestHours: number | null };
  deliveriesToday: {
    total: number;
    delivered: number;
    inProgress: number;
    pendingConfirmation: number;
  };
  overdueDeliveries: number;
  stock: {
    criticalCount: number;
    outOfStockCount: number;
    critical: { id: string; name: string; stock: number; minStock: number }[];
    outOfStock: { id: string; name: string }[];
  };
  financial: {
    available: boolean;
    /** Líquido = bruto − reembolsos (mesmo valor de `received`). */
    received: number | null;
    grossReceived: number | null;
    refunds: number | null;
    pendingAmount: number | null;
    ordersWithoutPaymentRecord: number | null;
    disputedCount: number | null;
  };
  alerts: DashboardAlert[];
  /** True se a busca de pedidos bateu no teto — números podem estar cortados. */
  ordersTruncated: boolean;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Variação percentual atual × anterior. Anterior zero com atual
 * positivo não tem percentual honesto → null (a tela mostra "novo");
 * os dois zero → 0.
 */
export function pctChange(current: number, previous: number): number | null {
  if (previous === 0) return current === 0 ? 0 : null;
  return round2(((current - previous) / Math.abs(previous)) * 100);
}

/** Erro de tabela/função ausente (migration 0015 não aplicada). */
export function isMissingPaymentTableError(
  error: { code?: string; message?: string } | null | undefined,
): boolean {
  if (!error) return false;
  if (["42P01", "42883", "PGRST202", "PGRST205"].includes(error.code ?? "")) return true;
  const message = (error.message ?? "").toLowerCase();
  return (
    message.includes("does not exist") ||
    message.includes("could not find the table") ||
    message.includes("schema cache")
  );
}

/** Inícios (00:00 local) do período atual e do anterior equivalente. */
export function dashboardWindows(days: DashboardDays, now: Date) {
  const dayStart = new Date(now);
  dayStart.setHours(0, 0, 0, 0);
  const periodStart = new Date(dayStart);
  periodStart.setDate(periodStart.getDate() - (days - 1));
  const previousStart = new Date(periodStart);
  previousStart.setDate(previousStart.getDate() - days);
  const weekStart = new Date(dayStart);
  weekStart.setDate(weekStart.getDate() - 6);
  return { dayStart, periodStart, previousStart, weekStart };
}

/** Data local YYYY-MM-DD (delivery_date é date, sem fuso). */
export function localDateString(now: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

const PAID_STATUSES = ["paid", "partially_refunded"];
const LIVE_PAYMENT_STATUSES = [
  "pending",
  "processing",
  "authorized",
  "paid",
  "partially_refunded",
  "disputed",
];

/** Bruto, reembolsos e líquido das transações pagas do período. */
function receivedFor(
  payments: DashboardPaymentRow[] | null,
  confirmedIds: Set<string>,
): { net: number; gross: number; refunds: number } | null {
  if (!payments) return null;
  let gross = 0;
  let refunds = 0;
  for (const p of payments) {
    if (p.sandbox) continue;
    if (!confirmedIds.has(p.order_id)) continue;
    if (!PAID_STATUSES.includes(p.status)) continue;
    gross += Number(p.amount_cents);
    refunds += Number(p.refunded_cents || 0);
  }
  return {
    gross: round2(gross / 100),
    refunds: round2(refunds / 100),
    net: round2((gross - refunds) / 100),
  };
}

/** Definições exibidas no dashboard do proprietário (sem jargão). */
export const DASHBOARD_DEFINITIONS: { term: string; definition: string }[] = [
  {
    term: "Faturamento confirmado",
    definition:
      "Total dos pedidos que a loja já confirmou no período. Pedido aguardando confirmação e cancelado ficam fora.",
  },
  {
    term: "Recebido bruto",
    definition:
      "Soma das transações marcadas como pagas (presencial confirmado ou provedor), antes de qualquer devolução.",
  },
  {
    term: "Reembolsos",
    definition: "Parte dessas transações já devolvida ao cliente.",
  },
  {
    term: "Recebido líquido",
    definition: "Bruto menos reembolsos: o que de fato ficou na loja dessas vendas.",
  },
  {
    term: "A receber",
    definition:
      "Faturamento confirmado menos o recebido líquido. Pedido entregue sem registro de pagamento entra aqui — nunca é presumido pago.",
  },
];

function periodMetrics(
  orders: DashboardOrderRow[],
  payments: DashboardPaymentRow[] | null,
): PeriodMetrics {
  const confirmed = orders.filter((o) => isConfirmed(o.status));
  const revenue = round2(confirmed.reduce((s, o) => s + Number(o.total), 0));
  const received = receivedFor(payments, new Set(confirmed.map((o) => o.id)));
  return {
    revenue,
    orders: confirmed.length,
    avgTicket: confirmed.length ? round2(revenue / confirmed.length) : 0,
    cancelledOrders: orders.filter((o) => o.status === "cancelled").length,
    received: received?.net ?? null,
    receivedGross: received?.gross ?? null,
    refunds: received?.refunds ?? null,
  };
}

export interface BuildDashboardInput {
  days: DashboardDays;
  now: Date;
  /** Pedidos desde min(weekStart, previousStart) até agora. */
  orders: DashboardOrderRow[];
  /** Itens dos pedidos da semana (legado topProducts). */
  items: DashboardItemRow[];
  /** Produtos ativos com estoque conhecido, ordenados por stock. */
  products: DashboardProductRow[];
  /** null = payment_transactions indisponível (0015 não aplicada/erro). */
  payments: DashboardPaymentRow[] | null;
  deliveriesToday: DashboardDeliveryRow[];
  overdueDeliveries: DashboardDeliveryRow[];
  statusRows: DashboardStatusRow[];
  ordersTruncated?: boolean;
}

export function buildAdminDashboard(input: BuildDashboardInput): AdminDashboardData {
  const { days, now, orders, items, products, payments } = input;
  const { dayStart, periodStart, previousStart, weekStart } = dashboardWindows(days, now);
  const at = (o: DashboardOrderRow) => new Date(o.created_at).getTime();

  const currentOrders = orders.filter((o) => at(o) >= periodStart.getTime());
  const previousOrders = orders.filter(
    (o) => at(o) >= previousStart.getTime() && at(o) < periodStart.getTime(),
  );
  const current = periodMetrics(currentOrders, payments);
  const previous = periodMetrics(previousOrders, payments);

  // --- Legado (definição antiga: não cancelado) ---
  const weekValid = orders.filter((o) => o.status !== "cancelled" && at(o) >= weekStart.getTime());
  const todayValid = weekValid.filter((o) => at(o) >= dayStart.getTime());
  const sum = (list: DashboardOrderRow[]) => round2(list.reduce((s, o) => s + Number(o.total), 0));

  const counts: Record<string, number> = {};
  let oldestPending: number | null = null;
  for (const r of input.statusRows) {
    counts[r.status] = (counts[r.status] ?? 0) + 1;
    if (r.status === "pending_confirmation" && r.created_at) {
      const t = new Date(r.created_at).getTime();
      if (oldestPending == null || t < oldestPending) oldestPending = t;
    }
  }
  const pendingCount = counts["pending_confirmation"] ?? 0;
  const oldestHours =
    oldestPending == null
      ? null
      : Math.max(0, Math.floor((now.getTime() - oldestPending) / 3_600_000));

  const weekIds = new Set(weekValid.map((o) => o.id));
  const top: Record<string, { name: string; qty: number }> = {};
  for (const i of items) {
    if (!weekIds.has(i.order_id)) continue;
    const t = (top[i.product_id] ??= { name: i.product_name, qty: 0 });
    t.qty += i.quantity;
  }

  // --- Estoque ---
  const known = products
    .filter((p): p is DashboardProductRow & { stock: number } => p.stock != null)
    .sort((a, b) => a.stock - b.stock);
  const criticalAll = known
    .filter((p) => p.stock > 0 && p.stock <= (p.min_stock ?? LOW_STOCK_LIMIT))
    .map((p) => ({
      id: p.id,
      name: p.name,
      stock: p.stock,
      minStock: p.min_stock ?? LOW_STOCK_LIMIT,
    }));
  const outAll = known.filter((p) => p.stock === 0).map((p) => ({ id: p.id, name: p.name }));
  const lowStock = known
    .filter((p) => p.stock <= LOW_STOCK_LIMIT)
    .slice(0, 20)
    .map((p) => ({ id: p.id, name: p.name, stock: p.stock }));

  // --- Entregas ---
  const deliveries = input.deliveriesToday.filter((d) => d.status !== "cancelled");
  const deliveriesToday = {
    total: deliveries.length,
    delivered: deliveries.filter((d) => d.status === "delivered").length,
    inProgress: deliveries.filter((d) =>
      ["confirmed", "preparing", "ready_for_delivery", "out_for_delivery"].includes(d.status),
    ).length,
    pendingConfirmation: deliveries.filter((d) => d.status === "pending_confirmation").length,
  };
  const overdueDeliveries = input.overdueDeliveries.filter((d) =>
    (ACTIVE_ORDER_STATUSES as readonly string[]).includes(d.status),
  ).length;

  // --- Financeiro (só com registro real) ---
  const financialAvailable = payments != null;
  let ordersWithoutPaymentRecord: number | null = null;
  let disputedCount: number | null = null;
  if (payments) {
    const withRecord = new Set(
      payments
        .filter((p) => !p.sandbox && LIVE_PAYMENT_STATUSES.includes(p.status))
        .map((p) => p.order_id),
    );
    ordersWithoutPaymentRecord = currentOrders.filter(
      (o) => isConfirmed(o.status) && !withRecord.has(o.id),
    ).length;
    disputedCount = payments.filter((p) => !p.sandbox && p.status === "disputed").length;
  }
  const pendingAmount =
    current.received == null ? null : Math.max(0, round2(current.revenue - current.received));

  const comparison = {
    revenuePct: pctChange(current.revenue, previous.revenue),
    ordersPct: pctChange(current.orders, previous.orders),
    avgTicketPct: pctChange(current.avgTicket, previous.avgTicket),
    receivedPct:
      current.received == null || previous.received == null
        ? null
        : pctChange(current.received, previous.received),
  };

  // --- Alertas derivados dos números reais ---
  const alerts: DashboardAlert[] = [];
  if (input.ordersTruncated)
    alerts.push({
      id: "orders_truncated",
      severity: "warning",
      message:
        "Volume de pedidos acima do teto de leitura: os números do período podem estar cortados.",
      module: "pedidos",
    });
  if (pendingCount > 0)
    alerts.push({
      id: "pending_confirmation",
      severity: oldestHours != null && oldestHours >= 24 ? "critical" : "warning",
      message:
        `${pendingCount} pedido(s) aguardando confirmação` +
        (oldestHours != null && oldestHours > 0 ? ` (o mais antigo há ${oldestHours}h).` : "."),
      module: "pedidos",
    });
  if (overdueDeliveries > 0)
    alerts.push({
      id: "overdue_deliveries",
      severity: "critical",
      message: `${overdueDeliveries} entrega(s) de dias anteriores ainda não concluída(s).`,
      module: "pedidos",
    });
  if (outAll.length > 0)
    alerts.push({
      id: "out_of_stock",
      severity: "critical",
      message: `${outAll.length} produto(s) ativo(s) esgotado(s) (estoque zero).`,
      module: "estoque",
    });
  if (criticalAll.length > 0)
    alerts.push({
      id: "critical_stock",
      severity: "warning",
      message: `${criticalAll.length} produto(s) em estoque crítico (no mínimo ou abaixo).`,
      module: "estoque",
    });
  if (!financialAvailable)
    alerts.push({
      id: "financial_unavailable",
      severity: "info",
      message:
        "Recebido × pendente indisponível: sem registros de pagamento (migration 0015 não aplicada neste ambiente).",
      module: "financeiro",
    });
  else {
    if (ordersWithoutPaymentRecord != null && ordersWithoutPaymentRecord > 0)
      alerts.push({
        id: "orders_without_payment_record",
        severity: "warning",
        message: `${ordersWithoutPaymentRecord} pedido(s) confirmado(s) do período sem registro de pagamento — presencial só conta como recebido após a confirmação manual.`,
        module: "financeiro",
      });
    if (disputedCount != null && disputedCount > 0)
      alerts.push({
        id: "disputed_payments",
        severity: "critical",
        message: `${disputedCount} pagamento(s) em disputa (chargeback) aguardando tratamento.`,
        module: "financeiro",
      });
  }
  if (comparison.revenuePct != null && comparison.revenuePct <= -20 && previous.revenue > 0)
    alerts.push({
      id: "revenue_drop",
      severity: "warning",
      message: `Faturamento confirmado ${Math.abs(comparison.revenuePct)}% abaixo do período anterior equivalente.`,
      module: "pedidos",
    });
  if (current.orders === 0 && previous.orders > 0)
    alerts.push({
      id: "no_sales",
      severity: "warning",
      message: "Nenhuma venda confirmada no período, embora o anterior tenha tido vendas.",
      module: "pedidos",
    });

  return {
    days,
    periodStart: periodStart.toISOString(),
    previousStart: previousStart.toISOString(),
    salesToday: sum(todayValid),
    ordersToday: todayValid.length,
    salesWeek: sum(weekValid),
    ordersWeek: weekValid.length,
    avgTicket: weekValid.length ? round2(sum(weekValid) / weekValid.length) : 0,
    counts,
    topProducts: Object.entries(top)
      .map(([id, v]) => ({ id, ...v }))
      .sort((a, b) => b.qty - a.qty)
      .slice(0, 10),
    lowStock,
    current,
    previous,
    comparison,
    pendingConfirmation: { count: pendingCount, oldestHours },
    deliveriesToday,
    overdueDeliveries,
    stock: {
      criticalCount: criticalAll.length,
      outOfStockCount: outAll.length,
      critical: criticalAll.slice(0, 20),
      outOfStock: outAll.slice(0, 20),
    },
    financial: {
      available: financialAvailable,
      received: current.received,
      grossReceived: current.receivedGross,
      refunds: current.refunds,
      pendingAmount,
      ordersWithoutPaymentRecord,
      disputedCount,
    },
    alerts,
    ordersTruncated: !!input.ordersTruncated,
  };
}

/** CSV simples (separador ; e decimal com vírgula, padrão de planilha pt-BR). */
export function dashboardCsv(data: AdminDashboardData): string {
  const num = (n: number | null) => (n == null ? "" : String(n).replace(".", ","));
  const pct = (n: number | null) => (n == null ? "" : `${String(n).replace(".", ",")}%`);
  const rows: [string, string, string, string][] = [
    ["indicador", `periodo_atual_${data.days}d`, "periodo_anterior", "variacao"],
    [
      "faturamento_confirmado",
      num(data.current.revenue),
      num(data.previous.revenue),
      pct(data.comparison.revenuePct),
    ],
    [
      "pedidos_confirmados",
      String(data.current.orders),
      String(data.previous.orders),
      pct(data.comparison.ordersPct),
    ],
    [
      "ticket_medio",
      num(data.current.avgTicket),
      num(data.previous.avgTicket),
      pct(data.comparison.avgTicketPct),
    ],
    [
      "pedidos_cancelados",
      String(data.current.cancelledOrders),
      String(data.previous.cancelledOrders),
      "",
    ],
    [
      "recebido",
      num(data.current.received),
      num(data.previous.received),
      pct(data.comparison.receivedPct),
    ],
    ["recebido_bruto", num(data.financial.grossReceived), num(data.previous.receivedGross), ""],
    ["reembolsos", num(data.financial.refunds), num(data.previous.refunds), ""],
    ["a_receber", num(data.financial.pendingAmount), "", ""],
    ["pendentes_confirmacao", String(data.pendingConfirmation.count), "", ""],
    ["entregas_hoje", String(data.deliveriesToday.total), "", ""],
    ["entregas_atrasadas", String(data.overdueDeliveries), "", ""],
    ["estoque_critico", String(data.stock.criticalCount), "", ""],
    ["esgotados", String(data.stock.outOfStockCount), "", ""],
  ];
  return rows.map((r) => r.join(";")).join("\n") + "\n";
}
