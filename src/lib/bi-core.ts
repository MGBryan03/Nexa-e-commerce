/**
 * Fase 36 — BI/relatórios: núcleo puro (sem React, sem rede, sem relógio).
 *
 * Espelha o jsonb da RPC `bi_report` (migration da Fase 36) e normaliza
 * de forma defensiva: aceita camelCase e snake_case, número como string
 * (numeric do Postgres), campo ausente/null e seção faltando — nunca
 * lança e nunca inventa número. O que não veio vira 0 (contagem/soma),
 * `null` (média/margem/sem base) ou lista vazia, conforme o campo.
 *
 * Definições (as fórmulas exibidas vêm da RPC quando ela as manda;
 * `BI_DEFAULT_FORMULAS` é o fallback documentado):
 * - Dinheiro é sempre inteiro em centavos (`*Cents`); formatar é
 *   `formatBrlCents`, nunca dividir por 100 na UI.
 * - Receita líquida é o `total` gravado dos pedidos confirmados
 *   (bruta − descontos + frete; a RPC expõe a diferença de
 *   reconciliação). Estorno é campo próprio e NÃO subtrai de novo
 *   (recebidos já são líquidos de estorno). Pedido cancelado
 *   não é venda: fica em `cancelledOrders`/`cancelledRevenueCents`.
 * - Margem = (líquida − custo) / líquida. Sem custo completo
 *   (`costCents: null`) ou líquida ≤ 0, margem é `null` — nunca 0%.
 * - Ticket médio = líquida / pedidos; sem pedidos, `null`.
 * - Comparação % sem base (anterior ausente ou zero) é `null`
 *   ("sem base" na tela), nunca ∞ nem 0% inventado.
 * - Só agregados: nenhum campo de cliente (nome/e-mail/telefone/
 *   endereço) existe nestes tipos, e o normalize descarta qualquer
 *   campo desconhecido que a RPC mande — PII não atravessa.
 */

// ---------------------------------------------------------------------------
// Tipos (saída normalizada para a UI)
// ---------------------------------------------------------------------------

export interface BiPeriod {
  /** Data inicial inclusiva `YYYY-MM-DD`. */
  from: string;
  /** Data final inclusiva `YYYY-MM-DD`. */
  to: string;
  /** Janela anterior equivalente (mesma duração, termina na véspera). */
  previousFrom: string | null;
  previousTo: string | null;
  timezone: string;
}

export interface BiSummary {
  orders: number;
  items: number;
  /** Quantidade total vendida (unidades/kg conforme o item). */
  quantity: number;
  grossRevenueCents: number;
  discountCents: number;
  /** Estornos/reembolsos do período (subtraem da líquida). */
  refundCents: number;
  netRevenueCents: number;
  deliveryFeeCents: number;
  /** Pedidos cancelados: fora da receita, contados à parte. */
  cancelledOrders: number;
  cancelledRevenueCents: number;
  /** Custo total; `null` = custo incompleto/ausente (margem nula). */
  costCents: number | null;
  grossProfitCents: number | null;
  marginPercent: number | null;
  avgTicketCents: number | null;
}

/** Variação % atual × anterior por indicador; `null` = sem base. */
export interface BiComparison {
  ordersPercent: number | null;
  grossRevenuePercent: number | null;
  discountPercent: number | null;
  refundPercent: number | null;
  netRevenuePercent: number | null;
  avgTicketPercent: number | null;
  marginPercentPoints: number | null;
  cancelledOrdersPercent: number | null;
}

export interface BiBreakdownRow {
  key: string;
  label: string;
  orders: number;
  items: number;
  quantity: number;
  grossRevenueCents: number;
  discountCents: number;
  refundCents: number;
  netRevenueCents: number;
  costCents: number | null;
  grossProfitCents: number | null;
  marginPercent: number | null;
  /** Participação na receita líquida do período; `null` sem líquida. */
  sharePercent: number | null;
}

export interface BiProductRow extends BiBreakdownRow {
  productId: string | null;
  sku: string | null;
  categoryLabel: string | null;
  departmentLabel: string | null;
  /** Estoque atual conhecido; `null` = desconhecido (nunca 0 inventado). */
  stock: number | null;
}

export interface BiHourRow extends BiBreakdownRow {
  /** 0–23 (horário da loja). */
  hour: number;
}

export interface BiWeekdayRow extends BiBreakdownRow {
  /** 0 = domingo … 6 = sábado (convenção JS/Postgres `dow`). */
  weekday: number;
}

export interface BiPaymentMethodRow {
  method: string;
  label: string;
  orders: number;
  amountCents: number;
  refundedCents: number;
  netCents: number;
}

export interface BiFinancial {
  /** `false` = sem base financeira (ex.: migration de pagamentos ausente). */
  available: boolean;
  receivedCents: number | null;
  pendingCents: number | null;
  refundedCents: number;
  discountCents: number;
  deliveryFeeCents: number;
  cancelledCents: number;
  byPaymentMethod: BiPaymentMethodRow[];
}

export interface BiStockItemRow {
  productId: string | null;
  label: string;
  stock: number | null;
  minStock: number | null;
  /** Valor em estoque a custo; `null` sem custo cadastrado. */
  costValueCents: number | null;
  soldQuantity: number;
  daysWithoutSale: number | null;
}

export interface BiStock {
  available: boolean;
  products: number;
  outOfStock: number;
  lowStock: number;
  unknownStock: number;
  /** Valor do estoque a preço de venda; `null` se indisponível. */
  inventoryValueCents: number | null;
  /** Valor do estoque a custo; `null` sem custo completo. */
  costValueCents: number | null;
  deadStockCount: number;
  lowStockItems: BiStockItemRow[];
  deadStockItems: BiStockItemRow[];
}

export interface BiLogistics {
  deliveries: number;
  delivered: number;
  failed: number;
  cancelled: number;
  pickupOrders: number;
  deliveryOrders: number;
  avgDeliveryMinutes: number | null;
  onTimePercent: number | null;
  deliveryFeeCents: number;
  byRegion: BiBreakdownRow[];
}

export interface BiCustomers {
  /** Clientes distintos com pedido no período (só contagem, sem PII). */
  total: number;
  newCustomers: number;
  returningCustomers: number;
  repeatRatePercent: number | null;
  avgOrdersPerCustomer: number | null;
  avgTicketCents: number | null;
}

export interface BiFormula {
  key: string;
  label: string;
  formula: string;
  description: string | null;
}

export interface BiReport {
  /** False = reports.view sem costs.view: custo/margem redigidos no servidor. */
  costsVisible: boolean;
  period: BiPeriod;
  summary: BiSummary;
  previous: BiSummary | null;
  comparison: BiComparison;
  byProduct: BiProductRow[];
  byCategory: BiBreakdownRow[];
  byDepartment: BiBreakdownRow[];
  /** Sempre 24 linhas (0–23), zeradas onde não houve venda. */
  byHour: BiHourRow[];
  /** Sempre 7 linhas (0=domingo … 6=sábado). */
  byWeekday: BiWeekdayRow[];
  byStatus: BiBreakdownRow[];
  byChannel: BiBreakdownRow[];
  byRegion: BiBreakdownRow[];
  financial: BiFinancial;
  stock: BiStock;
  logistics: BiLogistics;
  customers: BiCustomers;
  formulas: BiFormula[];
  generatedAt: string | null;
}

export const BI_TIMEZONE = "America/Sao_Paulo";

export const BI_WEEKDAY_LABELS = [
  "Domingo",
  "Segunda-feira",
  "Terça-feira",
  "Quarta-feira",
  "Quinta-feira",
  "Sexta-feira",
  "Sábado",
] as const;

export const BI_DEFAULT_FORMULAS: readonly BiFormula[] = Object.freeze([
  {
    key: "gross_revenue",
    label: "Receita bruta",
    formula: "soma dos itens dos pedidos confirmados (cancelados fora)",
    description: "Antes de descontos e estornos; taxa de entrega não entra.",
  },
  {
    key: "net_revenue",
    label: "Receita líquida",
    formula: "total gravado dos pedidos confirmados (bruta - descontos + frete)",
    description: "Estornos não subtraem de novo: recebidos já são líquidos de estorno.",
  },
  {
    key: "avg_ticket",
    label: "Ticket médio",
    formula: "receita líquida / pedidos",
    description: "Sem pedidos no período, o ticket é sem base (null).",
  },
  {
    key: "margin",
    label: "Margem bruta",
    formula: "(receita líquida - custo) / receita líquida",
    description: "Sem custo completo cadastrado, a margem é null (nunca 0%).",
  },
  {
    key: "comparison",
    label: "Comparação com período anterior",
    formula: "(atual - anterior) / |anterior| x 100",
    description: "Anterior zero ou ausente = sem base (null), nunca infinito.",
  },
  {
    key: "cancelled",
    label: "Cancelamentos",
    formula: "pedidos cancelados contados à parte, fora da receita",
    description: null,
  },
]);

// ---------------------------------------------------------------------------
// Helpers puros
// ---------------------------------------------------------------------------

const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Centavos inteiros → `R$ 1.234,56` (negativo: `-R$ 1.234,56`). */
export function formatBrlCents(cents: number | null | undefined): string {
  if (cents == null || !Number.isFinite(cents)) return "—";
  const rounded = Math.round(cents);
  const sign = rounded < 0 ? "-" : "";
  const abs = Math.abs(rounded);
  const reais = Math.floor(abs / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  const centavos = String(abs % 100).padStart(2, "0");
  return `${sign}R$ ${reais},${centavos}`;
}

/** Percentual já em pontos (12.5 → `12,5%`); `null` → `sem base`. */
export function formatPercent(percent: number | null | undefined, fallback = "sem base"): string {
  if (percent == null || !Number.isFinite(percent)) return fallback;
  const sign = percent > 0 ? "+" : "";
  return `${sign}${round2(percent).toFixed(2).replace(".", ",")}%`;
}

/**
 * Variação percentual atual × anterior. Sem base (anterior `null`,
 * não-finito ou zero — inclusive 0 × 0) → `null`, nunca ∞/0% inventado.
 */
export function comparePercent(
  current: number | null | undefined,
  previous: number | null | undefined,
): number | null {
  if (current == null || previous == null) return null;
  if (!Number.isFinite(current) || !Number.isFinite(previous) || previous === 0) return null;
  return round2(((current - previous) / Math.abs(previous)) * 100);
}

/** Margem % sobre a líquida; sem custo ou líquida ≤ 0 → `null`. */
export function marginPercent(
  netRevenueCents: number,
  costCents: number | null | undefined,
): number | null {
  if (costCents == null || !Number.isFinite(costCents)) return null;
  if (!Number.isFinite(netRevenueCents) || netRevenueCents <= 0) return null;
  return round2(((netRevenueCents - costCents) / netRevenueCents) * 100);
}

/** Ticket médio em centavos; sem pedidos → `null`. */
export function avgTicketCents(netRevenueCents: number, orders: number): number | null {
  if (!Number.isFinite(netRevenueCents) || !Number.isFinite(orders) || orders <= 0) return null;
  return Math.round(netRevenueCents / orders);
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** `YYYY-MM-DD` real (rejeita 2026-02-30). */
export function isBiDate(value: unknown): value is string {
  if (typeof value !== "string" || !DATE_RE.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

function addDays(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const shifted = new Date(Date.UTC(y, m - 1, d + days));
  return shifted.toISOString().slice(0, 10);
}

/** Dias inclusivos entre duas datas; inválido/invertido → `null`. */
export function biPeriodDays(from: string, to: string): number | null {
  if (!isBiDate(from) || !isBiDate(to) || to < from) return null;
  const ms = Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`);
  return Math.round(ms / 86_400_000) + 1;
}

/**
 * Janela anterior equivalente: mesma duração inclusiva, terminando na
 * véspera de `from` (ex.: 08–14/jan × 01–07/jan). Datas inválidas ou
 * invertidas → `null`.
 */
export function previousPeriod(
  from: string,
  to: string,
): { previousFrom: string; previousTo: string } | null {
  const days = biPeriodDays(from, to);
  if (days == null) return null;
  return { previousFrom: addDays(from, -days), previousTo: addDays(from, -1) };
}

// ---------------------------------------------------------------------------
// Normalize defensivo do jsonb da RPC
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;

const asRow = (v: unknown): Row =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Row) : {};
const asRows = (v: unknown): Row[] =>
  Array.isArray(v)
    ? v.filter((r): r is Row => !!r && typeof r === "object" && !Array.isArray(r))
    : [];

/** Primeiro alias presente (camelCase ou snake_case). */
function pick(row: Row, ...keys: string[]): unknown {
  for (const key of keys) if (row[key] !== undefined) return row[key];
  return undefined;
}

function numOrNull(value: unknown): number | null {
  if (value == null || value === "" || typeof value === "boolean") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}
const num = (value: unknown): number => numOrNull(value) ?? 0;
const int = (value: unknown): number => Math.trunc(num(value));
const cents = (value: unknown): number => Math.round(num(value));
const centsOrNull = (value: unknown): number | null => {
  const n = numOrNull(value);
  return n == null ? null : Math.round(n);
};
const strOrNull = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim() : null;
const bool = (value: unknown, fallback: boolean): boolean =>
  typeof value === "boolean" ? value : fallback;

function normalizeSummary(raw: unknown): BiSummary {
  const r = asRow(raw);
  const orders = int(
    pick(
      r,
      "orders",
      "ordersCount",
      "orders_count",
      "orderCount",
      "confirmados",
      "confirmedOrders",
      "confirmed_orders",
    ),
  );
  const gross = cents(
    pick(r, "grossRevenueCents", "gross_revenue_cents", "grossCents", "gross_cents"),
  );
  const discount = cents(
    pick(
      r,
      "discountCents",
      "discount_cents",
      "discountsCents",
      "descontos_cents",
      "discounts_cents",
    ),
  );
  const refund = cents(
    pick(
      r,
      "refundCents",
      "refund_cents",
      "refundedCents",
      "refunded_cents",
      "refundsCents",
      "refunds_succeeded_cents",
    ),
  );
  // Líquida da RPC manda; ausente, deriva da fórmula documentada.
  const net =
    centsOrNull(
      pick(
        r,
        "netRevenueCents",
        "net_revenue_cents",
        "netCents",
        "net_cents",
        "vendas_liquidas_cents",
        "net_sales_cents",
      ),
    ) ??
    gross -
      discount +
      cents(pick(r, "deliveryFeeCents", "delivery_fee_cents", "frete_cents", "freight_cents"));
  const cost = centsOrNull(pick(r, "costCents", "cost_cents", "totalCostCents"));
  return {
    orders,
    items: int(pick(r, "items", "itemsCount", "items_count")),
    quantity: num(pick(r, "quantity", "totalQuantity", "total_quantity", "unidades", "units")),
    grossRevenueCents: gross,
    discountCents: discount,
    refundCents: refund,
    netRevenueCents: net,
    deliveryFeeCents: cents(
      pick(
        r,
        "deliveryFeeCents",
        "delivery_fee_cents",
        "deliveryCents",
        "frete_cents",
        "freight_cents",
      ),
    ),
    cancelledOrders: int(
      pick(
        r,
        "cancelledOrders",
        "cancelled_orders",
        "canceledOrders",
        "canceled_orders",
        "cancelados",
      ),
    ),
    cancelledRevenueCents: cents(
      pick(
        r,
        "cancelledRevenueCents",
        "cancelled_revenue_cents",
        "cancelledCents",
        "cancelado_cents",
      ),
    ),
    costCents: cost,
    grossProfitCents:
      centsOrNull(
        pick(r, "grossProfitCents", "gross_profit_cents", "profitCents", "gross_margin_cents"),
      ) ?? (cost == null ? null : net - cost),
    marginPercent:
      numOrNull(pick(r, "marginPercent", "margin_percent", "marginPct", "gross_margin_pct")) ??
      marginPercent(net, cost),
    avgTicketCents:
      centsOrNull(
        pick(r, "avgTicketCents", "avg_ticket_cents", "averageTicketCents", "ticket_medio_cents"),
      ) ?? avgTicketCents(net, orders),
  };
}

function normalizeBreakdown(raw: unknown, totalNetCents: number): BiBreakdownRow[] {
  return asRows(raw).map((r, index) => {
    const label =
      strOrNull(
        pick(r, "label", "name", "title", "department", "category", "status", "channel", "zone"),
      ) ?? `Sem identificação ${index + 1}`;
    const gross = cents(
      pick(
        r,
        "grossRevenueCents",
        "gross_revenue_cents",
        "grossCents",
        "revenue_cents",
        "total_cents",
        "net_sales_cents",
      ),
    );
    const discount = cents(pick(r, "discountCents", "discount_cents"));
    const refund = cents(pick(r, "refundCents", "refund_cents", "refundedCents"));
    const net =
      centsOrNull(
        pick(
          r,
          "netRevenueCents",
          "net_revenue_cents",
          "netCents",
          "revenueCents",
          "revenue_cents",
          "net_sales_cents",
          "total_cents",
        ),
      ) ?? gross - discount - refund;
    const cost = centsOrNull(pick(r, "costCents", "cost_cents"));
    return {
      key:
        strOrNull(
          pick(
            r,
            "key",
            "id",
            "slug",
            "code",
            "product_id",
            "department",
            "category",
            "status",
            "channel",
            "zone",
          ),
        ) ?? label,
      label,
      orders: int(
        pick(r, "orders", "ordersCount", "orders_count", "confirmed_orders", "confirmados"),
      ),
      items: int(pick(r, "items", "itemsCount", "items_count")),
      quantity: num(pick(r, "quantity", "totalQuantity", "qty", "units", "unidades")),
      grossRevenueCents: gross,
      discountCents: discount,
      refundCents: refund,
      netRevenueCents: net,
      costCents: cost,
      grossProfitCents:
        centsOrNull(pick(r, "grossProfitCents", "gross_profit_cents")) ??
        (cost == null ? null : net - cost),
      marginPercent:
        numOrNull(pick(r, "marginPercent", "margin_percent")) ?? marginPercent(net, cost),
      sharePercent:
        numOrNull(pick(r, "sharePercent", "share_percent", "share_pct")) ??
        (totalNetCents > 0 ? round2((net / totalNetCents) * 100) : null),
    };
  });
}

const byNetDesc = <T extends BiBreakdownRow>(rows: T[]): T[] =>
  [...rows].sort((a, b) => b.netRevenueCents - a.netRevenueCents);

function emptyBreakdown(key: string, label: string): BiBreakdownRow {
  return {
    key,
    label,
    orders: 0,
    items: 0,
    quantity: 0,
    grossRevenueCents: 0,
    discountCents: 0,
    refundCents: 0,
    netRevenueCents: 0,
    costCents: null,
    grossProfitCents: null,
    marginPercent: null,
    sharePercent: null,
  };
}

function normalizeFormulas(raw: unknown): BiFormula[] {
  // Aceita lista [{key,label,formula}] ou mapa {chave: "fórmula"}.
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const entries = Object.entries(raw as Row)
      .map(([key, value]) => {
        if (typeof value === "string" && value.trim())
          return { key, label: key, formula: value.trim(), description: null };
        const r = asRow(value);
        const formula = strOrNull(pick(r, "formula", "expression", "definition"));
        if (!formula) return null;
        return {
          key,
          label: strOrNull(pick(r, "label", "name")) ?? key,
          formula,
          description: strOrNull(pick(r, "description", "note")),
        };
      })
      .filter((f): f is BiFormula => f != null);
    if (entries.length) return entries;
  }
  const rows = asRows(raw)
    .map((r) => {
      const formula = strOrNull(pick(r, "formula", "expression", "definition"));
      if (!formula) return null;
      const key = strOrNull(pick(r, "key", "id")) ?? formula;
      return {
        key,
        label: strOrNull(pick(r, "label", "name")) ?? key,
        formula,
        description: strOrNull(pick(r, "description", "note")),
      };
    })
    .filter((f): f is BiFormula => f != null);
  return rows.length ? rows : [...BI_DEFAULT_FORMULAS];
}

function normalizeStockItems(raw: unknown): BiStockItemRow[] {
  return asRows(raw).map((r, index) => ({
    productId: strOrNull(pick(r, "productId", "product_id", "id")),
    label: strOrNull(pick(r, "label", "name", "productName")) ?? `Produto ${index + 1}`,
    stock: numOrNull(pick(r, "stock", "onHand", "on_hand", "physical_qty", "available_qty")),
    minStock: numOrNull(pick(r, "minStock", "min_stock", "min_qty")),
    costValueCents: centsOrNull(pick(r, "costValueCents", "cost_value_cents")),
    soldQuantity: num(pick(r, "soldQuantity", "sold_quantity", "quantity")),
    daysWithoutSale: numOrNull(pick(r, "daysWithoutSale", "days_without_sale")),
  }));
}

export interface BiReportFallbackPeriod {
  from: string;
  to: string;
  timezone?: string;
}

/**
 * Normaliza o jsonb da RPC `bi_report` (ou qualquer lixo) num
 * `BiReport` completo e seguro para a UI. `fallbackPeriod` (os filtros
 * pedidos) preenche o período quando a RPC não o ecoa.
 */
export function normalizeBiReport(raw: unknown, fallbackPeriod?: BiReportFallbackPeriod): BiReport {
  const r = asRow(raw);
  // Shape real da RPC 0027: meta/definitions/breakdowns/time/comparison.
  const metaRaw = asRow(pick(r, "meta"));
  const breakdownsRaw = asRow(pick(r, "breakdowns"));
  const timeRaw = asRow(pick(r, "time"));
  const comparisonRaw = asRow(pick(r, "comparison"));
  const periodRaw = asRow(pick(r, "period", "range"));
  const datePart = (value: unknown): string | null => {
    const text = strOrNull(value);
    return text && isBiDate(text.slice(0, 10)) ? text.slice(0, 10) : text;
  };
  // Datas pedidas mandam (meta traz timestamptz semiaberto [_from,_to)).
  const from =
    fallbackPeriod?.from ??
    datePart(pick(periodRaw, "from", "start", "dateFrom")) ??
    datePart(pick(metaRaw, "from")) ??
    datePart(pick(r, "from", "dateFrom")) ??
    "";
  const to =
    fallbackPeriod?.to ??
    datePart(pick(periodRaw, "to", "end", "dateTo")) ??
    datePart(pick(metaRaw, "to")) ??
    datePart(pick(r, "to", "dateTo")) ??
    "";
  const derivedPrevious = isBiDate(from) && isBiDate(to) ? previousPeriod(from, to) : null;
  const period: BiPeriod = {
    from,
    to,
    previousFrom:
      strOrNull(pick(periodRaw, "previousFrom", "previous_from")) ??
      derivedPrevious?.previousFrom ??
      null,
    previousTo:
      strOrNull(pick(periodRaw, "previousTo", "previous_to")) ??
      derivedPrevious?.previousTo ??
      null,
    timezone:
      strOrNull(pick(periodRaw, "timezone", "timeZone")) ??
      strOrNull(pick(metaRaw, "timezone")) ??
      fallbackPeriod?.timezone ??
      BI_TIMEZONE,
  };

  const summaryRaw = asRow(pick(r, "summary", "current", "totals"));
  const financialSection = asRow(pick(r, "financial", "finance"));
  const summary = normalizeSummary(summaryRaw);
  if (!summary.refundCents) {
    summary.refundCents = cents(
      pick(financialSection, "refunds_succeeded_cents", "refundedCents", "refunded_cents"),
    );
  }
  // Custo/margem da RPC são do subconjunto com custo (cobertura
  // rotulada em definitions): custo total só com cobertura de 100%;
  // incompleto = null ("incompleto/indisponível" na UI), margem é a
  // do subconjunto, nunca lucro líquido.
  const costCoverage = numOrNull(
    pick(financialSection, "cost_coverage_revenue_pct", "costCoverageRevenuePct"),
  );
  if (summary.costCents == null && costCoverage != null && costCoverage >= 100) {
    summary.costCents = centsOrNull(pick(financialSection, "cost_cents", "costCents"));
  }
  if (summary.grossProfitCents == null) {
    summary.grossProfitCents = centsOrNull(
      pick(financialSection, "gross_margin_cents", "grossProfitCents"),
    );
  }
  if (summary.marginPercent == null) {
    summary.marginPercent = numOrNull(pick(financialSection, "gross_margin_pct", "marginPercent"));
  }
  const previousRaw =
    pick(r, "previous", "previousSummary", "previous_summary") ?? pick(comparisonRaw, "previous");
  const previous = previousRaw == null ? null : normalizeSummary(previousRaw);
  const totalNet = summary.netRevenueCents;

  const byProduct: BiProductRow[] = byNetDesc(
    asRows(
      pick(r, "byProduct", "by_product", "products", "topProducts") ??
        pick(breakdownsRaw, "by_product", "byProduct"),
    ).map((row, index) => {
      const [base] = normalizeBreakdown([row], totalNet);
      return {
        ...(base ?? emptyBreakdown(String(index), `Produto ${index + 1}`)),
        productId: strOrNull(pick(row, "productId", "product_id", "id")),
        sku: strOrNull(pick(row, "sku", "code")),
        categoryLabel: strOrNull(pick(row, "categoryLabel", "category_label", "category")),
        departmentLabel: strOrNull(pick(row, "departmentLabel", "department_label", "department")),
        stock: numOrNull(pick(row, "stock", "onHand", "on_hand")),
      };
    }),
  );

  const hourRaw = asRows(
    pick(r, "byHour", "by_hour", "hours") ?? pick(timeRaw, "by_hour", "byHour"),
  );
  const hourRows = normalizeBreakdown(hourRaw, totalNet);
  const byHour: BiHourRow[] = Array.from({ length: 24 }, (_, hour) => {
    const idx = hourRaw.findIndex(
      (row) => int(pick(row, "hour", "key")) === hour && pick(row, "hour", "key") !== undefined,
    );
    const base =
      (idx >= 0 ? hourRows[idx] : undefined) ??
      emptyBreakdown(String(hour), `${String(hour).padStart(2, "0")}h`);
    return { ...base, key: String(hour), label: `${String(hour).padStart(2, "0")}h`, hour };
  });

  const weekdayRaw = asRows(
    pick(r, "byWeekday", "by_weekday", "weekdays", "byDayOfWeek") ??
      pick(timeRaw, "by_weekday", "byWeekday"),
  );
  const weekdayRows = normalizeBreakdown(weekdayRaw, totalNet);
  const byWeekday: BiWeekdayRow[] = Array.from({ length: 7 }, (_, weekday) => {
    const idx = weekdayRaw.findIndex((row) => {
      const value = pick(row, "weekday", "dow", "dayOfWeek", "day_of_week", "key");
      return value !== undefined && int(value) === weekday;
    });
    const base =
      (idx >= 0 ? weekdayRows[idx] : undefined) ??
      emptyBreakdown(String(weekday), BI_WEEKDAY_LABELS[weekday] ?? String(weekday));
    return {
      ...base,
      key: String(weekday),
      label: BI_WEEKDAY_LABELS[weekday] ?? base.label,
      weekday,
    };
  });

  const financialRaw = asRow(pick(r, "financial", "finance"));
  const stockRaw = asRow(pick(r, "stock", "inventory"));
  const logisticsRaw = asRow(pick(r, "logistics", "delivery"));
  const customersRaw = asRow(pick(r, "customers", "customer"));
  const byRegion = byNetDesc(
    normalizeBreakdown(
      pick(r, "byRegion", "by_region", "regions") ?? pick(breakdownsRaw, "by_region"),
      totalNet,
    ),
  );

  const operationsRaw = asRow(pick(r, "operations"));
  const channelRows = normalizeBreakdown(
    pick(r, "byChannel", "by_channel") ?? pick(breakdownsRaw, "by_channel"),
    totalNet,
  );
  const channelOrders = (key: string): number =>
    channelRows.find((row) => row.key === key)?.orders ?? 0;
  const deliveredLatePct = numOrNull(pick(operationsRaw, "delivered_late_pct"));
  const logisticsByRegion = byNetDesc(
    normalizeBreakdown(pick(logisticsRaw, "byRegion", "by_region"), totalNet),
  );

  const costsVisible =
    bool(pick(r, "costsVisible", "costs_visible"), true) &&
    bool(pick(metaRaw, "costsVisible", "costs_visible"), true);
  const report: BiReport = {
    costsVisible,
    period,
    summary,
    previous,
    comparison: {
      ordersPercent: comparePercent(summary.orders, previous?.orders),
      grossRevenuePercent: comparePercent(summary.grossRevenueCents, previous?.grossRevenueCents),
      discountPercent: comparePercent(summary.discountCents, previous?.discountCents),
      refundPercent: comparePercent(summary.refundCents, previous?.refundCents),
      netRevenuePercent: comparePercent(summary.netRevenueCents, previous?.netRevenueCents),
      avgTicketPercent: comparePercent(summary.avgTicketCents, previous?.avgTicketCents),
      marginPercentPoints:
        summary.marginPercent == null || previous?.marginPercent == null
          ? null
          : round2(summary.marginPercent - previous.marginPercent),
      cancelledOrdersPercent: comparePercent(summary.cancelledOrders, previous?.cancelledOrders),
    },
    byProduct,
    byCategory: byNetDesc(
      normalizeBreakdown(
        pick(r, "byCategory", "by_category", "categories") ?? pick(breakdownsRaw, "by_category"),
        totalNet,
      ),
    ),
    byDepartment: byNetDesc(
      normalizeBreakdown(
        pick(r, "byDepartment", "by_department", "departments") ??
          pick(breakdownsRaw, "by_department"),
        totalNet,
      ),
    ),
    byHour,
    byWeekday,
    byStatus: byNetDesc(
      normalizeBreakdown(
        pick(r, "byStatus", "by_status") ?? pick(breakdownsRaw, "by_status"),
        totalNet,
      ),
    ),
    byChannel: byNetDesc(
      normalizeBreakdown(
        pick(r, "byChannel", "by_channel") ?? pick(breakdownsRaw, "by_channel"),
        totalNet,
      ),
    ),
    byRegion,
    financial: {
      available: bool(pick(financialRaw, "available"), Object.keys(financialRaw).length > 0),
      receivedCents:
        centsOrNull(pick(financialRaw, "receivedCents", "received_cents")) ??
        centsOrNull(pick(summaryRaw, "recebidos_cents", "receivedCents")),
      pendingCents: centsOrNull(pick(financialRaw, "pendingCents", "pending_cents")),
      refundedCents: cents(
        pick(
          financialRaw,
          "refundedCents",
          "refunded_cents",
          "refundCents",
          "refunds_succeeded_cents",
        ),
      ),
      discountCents: cents(
        pick(financialRaw, "discountCents", "discount_cents", "discounts_cents"),
      ),
      deliveryFeeCents: cents(
        pick(
          financialRaw,
          "deliveryFeeCents",
          "delivery_fee_cents",
          "freight_cents",
          "frete_cents",
        ),
      ),
      cancelledCents: cents(pick(financialRaw, "cancelledCents", "cancelled_cents")),
      byPaymentMethod: asRows(
        pick(financialRaw, "byPaymentMethod", "by_payment_method", "paymentMethods") ??
          pick(breakdownsRaw, "by_payment_method"),
      ).map((row) => {
        const method = strOrNull(pick(row, "method", "key", "code")) ?? "outro";
        const amount = cents(
          pick(row, "amountCents", "amount_cents", "receivedCents", "net_sales_cents"),
        );
        const refunded = cents(pick(row, "refundedCents", "refunded_cents", "refundCents"));
        return {
          method,
          label: strOrNull(pick(row, "label", "name")) ?? method,
          orders: int(pick(row, "orders", "ordersCount", "confirmed_orders")),
          amountCents: amount,
          refundedCents: refunded,
          netCents:
            centsOrNull(pick(row, "netCents", "net_cents", "net_sales_cents")) ?? amount - refunded,
        };
      }),
    },
    stock: {
      available: bool(pick(stockRaw, "available"), Object.keys(stockRaw).length > 0),
      products: int(
        pick(stockRaw, "products", "productsCount", "totalProducts", "tracked_products"),
      ),
      outOfStock: int(pick(stockRaw, "outOfStock", "out_of_stock", "rupture_products")),
      lowStock: int(pick(stockRaw, "lowStock", "low_stock", "below_minimum_products")),
      unknownStock: int(pick(stockRaw, "unknownStock", "unknown_stock", "tracked_without_balance")),
      inventoryValueCents: centsOrNull(
        pick(stockRaw, "inventoryValueCents", "inventory_value_cents"),
      ),
      costValueCents: centsOrNull(pick(stockRaw, "costValueCents", "cost_value_cents")),
      deadStockCount: int(
        pick(stockRaw, "deadStockCount", "dead_stock_count", "deadStock", "no_movement_products"),
      ),
      lowStockItems: normalizeStockItems(
        pick(stockRaw, "lowStockItems", "low_stock_items", "below_minimum", "rupture"),
      ),
      deadStockItems: normalizeStockItems(
        pick(stockRaw, "deadStockItems", "dead_stock_items", "no_movement"),
      ),
    },
    logistics: {
      deliveries:
        int(pick(logisticsRaw, "deliveries", "totalDeliveries")) || channelOrders("delivery"),
      delivered: int(pick(logisticsRaw, "delivered")) || int(pick(summaryRaw, "entregues")),
      failed: int(pick(logisticsRaw, "failed", "failedDeliveries")),
      cancelled: int(pick(logisticsRaw, "cancelled", "cancelledDeliveries")),
      pickupOrders:
        int(pick(logisticsRaw, "pickupOrders", "pickup_orders", "pickup")) ||
        channelOrders("pickup"),
      deliveryOrders:
        int(pick(logisticsRaw, "deliveryOrders", "delivery_orders", "delivery")) ||
        channelOrders("delivery"),
      avgDeliveryMinutes: numOrNull(
        pick(logisticsRaw, "avgDeliveryMinutes", "avg_delivery_minutes"),
      ),
      onTimePercent:
        numOrNull(pick(logisticsRaw, "onTimePercent", "on_time_percent")) ??
        (deliveredLatePct == null ? null : round2(100 - deliveredLatePct)),
      deliveryFeeCents:
        cents(pick(logisticsRaw, "deliveryFeeCents", "delivery_fee_cents")) ||
        summary.deliveryFeeCents,
      byRegion: logisticsByRegion.length ? logisticsByRegion : byRegion,
    },
    customers: {
      total: int(
        pick(
          customersRaw,
          "total",
          "customers",
          "totalCustomers",
          "distinctCustomers",
          "active_customers",
        ),
      ),
      newCustomers: int(pick(customersRaw, "newCustomers", "new_customers", "new")),
      returningCustomers: int(
        pick(customersRaw, "returningCustomers", "returning_customers", "returning"),
      ),
      repeatRatePercent: numOrNull(
        pick(customersRaw, "repeatRatePercent", "repeat_rate_percent", "repeat_rate_pct"),
      ),
      avgOrdersPerCustomer:
        numOrNull(pick(customersRaw, "avgOrdersPerCustomer", "avg_orders_per_customer")) ??
        numOrNull(pick(asRow(pick(customersRaw, "frequency")), "avg_orders_per_customer")),
      avgTicketCents: centsOrNull(pick(customersRaw, "avgTicketCents", "avg_ticket_cents")),
    },
    formulas: normalizeFormulas(pick(r, "formulas", "definitions")),
    generatedAt:
      strOrNull(pick(r, "generatedAt", "generated_at")) ??
      strOrNull(pick(metaRaw, "generated_at", "generatedAt")),
  };
  return costsVisible ? report : redactBiReportCosts(report);
}

/**
 * Remove custo/margem de um relatório já normalizado. Defesa no servidor
 * além do wrapper da RPC (0033): reports.view sozinho não vê margem.
 */
export function redactBiReportCosts(report: BiReport): BiReport {
  const redactSummary = (summary: BiSummary): BiSummary => ({
    ...summary,
    costCents: null,
    grossProfitCents: null,
    marginPercent: null,
  });
  const redactRows = <T extends BiBreakdownRow>(rows: T[]): T[] =>
    rows.map((row) => ({
      ...row,
      costCents: null,
      grossProfitCents: null,
      marginPercent: null,
    }));
  return {
    ...report,
    costsVisible: false,
    summary: redactSummary(report.summary),
    previous: report.previous ? redactSummary(report.previous) : null,
    comparison: { ...report.comparison, marginPercentPoints: null },
    byProduct: redactRows(report.byProduct),
    byCategory: redactRows(report.byCategory),
    byDepartment: redactRows(report.byDepartment),
    byHour: redactRows(report.byHour),
    byWeekday: redactRows(report.byWeekday),
    byStatus: redactRows(report.byStatus),
    byChannel: redactRows(report.byChannel),
    byRegion: redactRows(report.byRegion),
    stock: {
      ...report.stock,
      costValueCents: null,
      lowStockItems: report.stock.lowStockItems.map((item) => ({
        ...item,
        costValueCents: null,
      })),
      deadStockItems: report.stock.deadStockItems.map((item) => ({
        ...item,
        costValueCents: null,
      })),
    },
    logistics: { ...report.logistics, byRegion: redactRows(report.logistics.byRegion) },
    formulas: report.formulas.filter((formula) => formula.key !== "margin"),
  };
}

/** Relatório zerado (estado vazio honesto, sem inventar venda). */
export function emptyBiReport(fallbackPeriod?: BiReportFallbackPeriod): BiReport {
  return normalizeBiReport(null, fallbackPeriod);
}
