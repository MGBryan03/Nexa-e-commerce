import { useMemo, useState } from "react";
import { useQuery, keepPreviousData } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Download, Info, RefreshCw } from "lucide-react";
import { AdminCard, AdminEmpty, AdminError, AdminLoading } from "@/components/admin/admin-ui";
import {
  comparePercent,
  formatBrlCents,
  formatPercent,
  normalizeBiReport,
  type BiBreakdownRow,
  type BiProductRow,
  type BiReport,
} from "@/lib/bi-core";
import { getBiReport } from "@/lib/bi.functions";
import { BiCommercialPanel } from "@/components/admin/BiCommercialPanel";
import { exportBiReport } from "@/lib/bi-export";
import type {
  BiChannel,
  BiExportFormat,
  BiOrderStatus,
  BiReportFiltersInput,
} from "@/lib/bi-schemas";

/**
 * Fase 36 — Painel de BI (somente leitura).
 *
 * Consome `getBiReport({ data })` (bi.functions, filtros strict de
 * bi-schemas), normaliza defensivamente com `normalizeBiReport`
 * (bi-core) e exporta com `exportBiReport` (bi-export: CSV/XLS/PDF a
 * partir do relatório já autorizado). Dinheiro em centavos inteiros,
 * formatado com `formatBrlCents`; `null` é "sem base/indisponível",
 * nunca número inventado.
 *
 * Honestidade dos números:
 * - Financeiro mostra custo, margem bruta e cobertura de custo, mas
 *   NÃO lucro líquido (despesas operacionais não entram aqui); taxas
 *   de pagamento não têm fonte neste relatório e aparecem como
 *   indisponíveis.
 * - Clientes/canal é correlação observada no período, não atribuição
 *   causal de campanha/marketing.
 * - Comparação é contra o período anterior equivalente; sem base,
 *   mostra "sem base" em vez de percentual inventado.
 *
 * Drilldown: clicar numa barra (ou no botão acessível abaixo do
 * gráfico) de top produtos/categorias aplica `productId`/
 * `categorySlug` como filtro e recarrega o relatório.
 */

export type BiPeriodPreset = "today" | "7d" | "30d" | "90d" | "custom";

export interface BiPanelFilters {
  preset: BiPeriodPreset;
  /** yyyy-mm-dd (inclusivo). */
  from: string;
  /** yyyy-mm-dd (inclusivo). */
  to: string;
  /** Slug do departamento (categories). */
  departmentSlug: string;
  /** Slug da categoria. */
  categorySlug: string;
  /** UUID do produto (preenchido pelo drilldown ou colado). */
  productId: string;
  /** Rótulo do produto filtrado, só para exibição (não vai ao servidor). */
  productLabel: string;
  /** "" = todos. */
  status: BiOrderStatus | "";
  /** "" = todos. */
  channel: BiChannel | "";
  region: string;
}

const PRESETS: { value: BiPeriodPreset; label: string; days: number | null }[] = [
  { value: "today", label: "Hoje", days: 1 },
  { value: "7d", label: "7 dias", days: 7 },
  { value: "30d", label: "30 dias", days: 30 },
  { value: "90d", label: "90 dias", days: 90 },
  { value: "custom", label: "Personalizado", days: null },
];

const STATUS_OPTIONS: { value: BiOrderStatus | ""; label: string }[] = [
  { value: "", label: "Todos os status" },
  { value: "pending_confirmation", label: "Aguardando confirmação" },
  { value: "confirmed", label: "Confirmados" },
  { value: "preparing", label: "Em preparo" },
  { value: "out_for_delivery", label: "Saiu para entrega" },
  { value: "delivered", label: "Entregues" },
  { value: "cancelled", label: "Cancelados" },
];

const CHANNEL_OPTIONS: { value: BiChannel | ""; label: string }[] = [
  { value: "", label: "Entrega e retirada" },
  { value: "delivery", label: "Entrega" },
  { value: "pickup", label: "Retirada" },
];

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,79}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isoDay(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function presetRange(preset: BiPeriodPreset, now = new Date()): { from: string; to: string } {
  const days = PRESETS.find((p) => p.value === preset)?.days ?? 7;
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1));
  return { from: isoDay(start), to: isoDay(now) };
}

// eslint-disable-next-line react-refresh/only-export-components -- helper puro testado, co-localizado com o painel
export function defaultBiFilters(now = new Date()): BiPanelFilters {
  return {
    preset: "7d",
    ...presetRange("7d", now),
    departmentSlug: "",
    categorySlug: "",
    productId: "",
    productLabel: "",
    status: "",
    channel: "",
    region: "",
  };
}

/** Payload strict de `getBiReport({ data })`: vazios omitidos, sem preset. */
// eslint-disable-next-line react-refresh/only-export-components -- helper puro testado, co-localizado com o painel
export function buildBiRequest(filters: BiPanelFilters): BiReportFiltersInput {
  const request: BiReportFiltersInput = {
    from: filters.from,
    to: filters.to,
    comparePrevious: true,
    limit: 20,
  };
  const departmentSlug = filters.departmentSlug.trim().toLowerCase();
  if (departmentSlug) request.departmentSlug = departmentSlug;
  const categorySlug = filters.categorySlug.trim().toLowerCase();
  if (categorySlug) request.categorySlug = categorySlug;
  const productId = filters.productId.trim();
  if (productId) request.productId = productId;
  if (filters.status) request.statuses = [filters.status];
  if (filters.channel) request.channel = filters.channel;
  const region = filters.region.trim();
  if (region) request.region = region;
  return request;
}

/** Erro de validação local (antes de chamar o servidor strict) ou null. */
// eslint-disable-next-line react-refresh/only-export-components -- helper puro testado, co-localizado com o painel
export function validateBiFilters(filters: BiPanelFilters): string | null {
  if (!filters.from || !filters.to || filters.from > filters.to)
    return "Informe um período válido: a data inicial não pode ser depois da final.";
  for (const [value, label] of [
    [filters.departmentSlug, "departamento"],
    [filters.categorySlug, "categoria"],
  ] as const) {
    const slug = value.trim().toLowerCase();
    if (slug && !SLUG_RE.test(slug))
      return `O slug de ${label} deve usar só letras minúsculas, números e hífens (ex.: bebidas).`;
  }
  const productId = filters.productId.trim();
  return null;
}

function slugify(label: string): string {
  return label
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

// ---------------------------------------------------------------------------
// Apresentação
// ---------------------------------------------------------------------------

const btn =
  "inline-flex min-h-9 items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50";
const inputCls =
  "min-h-9 w-full rounded-md border border-input bg-background px-3 py-1.5 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const labelCls = "mb-1 block text-xs font-medium text-muted-foreground";

function Comparison({ pct, invert = false }: { pct: number | null; invert?: boolean | undefined }) {
  if (pct === null)
    return <span className="text-xs text-muted-foreground">sem base no período anterior</span>;
  const good = invert ? pct < 0 : pct > 0;
  const cls = pct === 0 ? "text-muted-foreground" : good ? "text-emerald-600" : "text-destructive";
  return (
    <span className={`text-xs font-semibold ${cls}`}>
      {pct > 0 ? "▲" : pct < 0 ? "▼" : "="} {formatPercent(Math.abs(pct))} vs. período anterior
    </span>
  );
}

const int = (value: number) => Math.round(value).toLocaleString("pt-BR");
const decimal = (value: number) => value.toLocaleString("pt-BR", { maximumFractionDigits: 2 });

function compactMoney(cents: number): string {
  const reais = cents / 100;
  if (Math.abs(reais) >= 1000)
    return `R$ ${(reais / 1000).toLocaleString("pt-BR", { maximumFractionDigits: 1 })} mil`;
  return `R$ ${reais.toLocaleString("pt-BR", { maximumFractionDigits: 0 })}`;
}

interface ChartPoint {
  key: string;
  label: string;
  valueCents: number;
}

const toPoints = (rows: BiBreakdownRow[]): ChartPoint[] =>
  rows.map((row) => ({ key: row.key, label: row.label, valueCents: row.netRevenueCents }));

function BarSeries({
  data,
  horizontal = false,
  onSelect,
  selectHint,
  ariaLabel,
}: {
  data: ChartPoint[];
  horizontal?: boolean;
  onSelect?: (point: ChartPoint) => void;
  selectHint?: string;
  ariaLabel: string;
}) {
  if (data.length === 0)
    return (
      <p className="py-6 text-center text-sm text-muted-foreground">Sem dados neste recorte.</p>
    );
  const handleClick = (entry: unknown) => {
    const payload = (entry as { payload?: ChartPoint } | null)?.payload;
    if (onSelect && payload) onSelect(payload);
  };
  return (
    <div>
      <div className="h-64 w-full" role="img" aria-label={ariaLabel}>
        <ResponsiveContainer width="100%" height="100%">
          <BarChart
            data={data}
            layout={horizontal ? "vertical" : "horizontal"}
            margin={{ top: 8, right: 12, bottom: 8, left: horizontal ? 8 : 0 }}
          >
            <CartesianGrid strokeDasharray="3 3" className="stroke-border" />
            {horizontal ? (
              <>
                <XAxis type="number" tickFormatter={compactMoney} fontSize={12} />
                <YAxis type="category" dataKey="label" width={120} fontSize={12} />
              </>
            ) : (
              <>
                <XAxis dataKey="label" fontSize={12} interval={0} />
                <YAxis tickFormatter={compactMoney} fontSize={12} width={72} />
              </>
            )}
            <Tooltip
              formatter={(value) => [
                formatBrlCents(typeof value === "number" ? value : Number(value)),
                "Receita líquida",
              ]}
              labelFormatter={(label) => String(label)}
            />
            <Bar
              dataKey="valueCents"
              name="Receita líquida"
              fill="hsl(var(--primary))"
              radius={horizontal ? [0, 4, 4, 0] : [4, 4, 0, 0]}
              onClick={handleClick}
            >
              {data.map((point) => (
                <Cell key={point.key} cursor={onSelect ? "pointer" : "default"} />
              ))}
            </Bar>
          </BarChart>
        </ResponsiveContainer>
      </div>
      {onSelect && selectHint && <p className="mt-1 text-xs text-muted-foreground">{selectHint}</p>}
    </div>
  );
}

function KvTable({
  rows,
  emptyText,
}: {
  rows: { label: string; value: string }[];
  emptyText: string;
}) {
  if (rows.length === 0) return <p className="py-4 text-sm text-muted-foreground">{emptyText}</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-64 text-sm">
        <tbody className="divide-y divide-border">
          {rows.map((row) => (
            <tr key={row.label}>
              <th scope="row" className="py-2 pr-4 text-left font-normal text-muted-foreground">
                {row.label}
              </th>
              <td className="py-2 text-right font-semibold">{row.value}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const EXPORT_BUTTONS: { format: BiExportFormat; label: string }[] = [
  { format: "csv", label: "Exportar CSV" },
  { format: "xls", label: "Exportar XLS" },
  { format: "pdf", label: "Exportar PDF" },
];

// ---------------------------------------------------------------------------
// Painel
// ---------------------------------------------------------------------------

export function BiPanel() {
  const [draft, setDraft] = useState<BiPanelFilters>(() => defaultBiFilters());
  const [applied, setApplied] = useState<BiPanelFilters>(() => defaultBiFilters());
  const [filterError, setFilterError] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);

  const reportFn = useServerFn(getBiReport) as (args: {
    data: BiReportFiltersInput;
  }) => Promise<BiReport>;
  const request = useMemo(() => buildBiRequest(applied), [applied]);
  const query = useQuery({
    queryKey: ["admin", "bi", request],
    queryFn: async () =>
      normalizeBiReport(await reportFn({ data: request }), {
        from: request.from,
        to: request.to,
      }),
    retry: false,
    placeholderData: keepPreviousData,
  });

  const applyFilters = (next: BiPanelFilters) => {
    const error = validateBiFilters(next);
    if (error) {
      setFilterError(error);
      return;
    }
    setFilterError(null);
    setDraft(next);
    setApplied(next);
  };

  const choosePreset = (preset: BiPeriodPreset) => {
    if (preset === "custom") {
      setDraft((d) => ({ ...d, preset }));
      return;
    }
    applyFilters({ ...draft, preset, ...presetRange(preset) });
  };

  const clearFilters = () => applyFilters(defaultBiFilters());

  const drilldownProduct = (row: BiProductRow) => {
    if (!row.productId) return;
    applyFilters({ ...applied, productId: row.productId, productLabel: row.label });
  };

  const drilldownCategory = (row: BiBreakdownRow) => {
    const slug = SLUG_RE.test(row.key) ? row.key : slugify(row.label);
    if (slug) applyFilters({ ...applied, categorySlug: slug });
  };

  const report = query.data ?? null;
  const canExport = Boolean(report) && !query.isLoading;

  const runExport = (format: BiExportFormat) => {
    if (!report) return;
    try {
      const filename = exportBiReport(report, format);
      setExportError(
        filename
          ? null
          : `Não foi possível gerar o arquivo ${format.toUpperCase()} neste navegador.`,
      );
    } catch {
      setExportError(
        `Não foi possível gerar o arquivo ${format.toUpperCase()} agora. Atualize o relatório e tente de novo.`,
      );
    }
  };

  const textField = (
    field: "departmentSlug" | "categorySlug" | "productId" | "region",
    label: string,
    placeholder: string,
  ) => (
    <div className="min-w-36 flex-1">
      <label className={labelCls} htmlFor={`bi-${field}`}>
        {label}
      </label>
      <input
        id={`bi-${field}`}
        className={inputCls}
        value={draft[field]}
        placeholder={placeholder}
        onChange={(e) =>
          setDraft((d) => ({
            ...d,
            [field]: e.target.value,
            ...(field === "productId" ? { productLabel: "" } : {}),
          }))
        }
      />
    </div>
  );

  const filtersCard = (
    <AdminCard
      title="Business Intelligence"
      description="Vendas, financeiro, estoque/logística e clientes do período. Somente leitura: nada aqui altera pedidos, preços ou estoque."
      actions={
        <>
          <button
            type="button"
            className={btn}
            disabled={query.isFetching}
            onClick={() => void query.refetch()}
          >
            <RefreshCw className="size-4" aria-hidden />
            {query.isFetching ? "Atualizando…" : "Atualizar"}
          </button>
          {EXPORT_BUTTONS.map(({ format, label }) => (
            <button
              key={format}
              type="button"
              className={btn}
              disabled={!canExport}
              onClick={() => runExport(format)}
            >
              <Download className="size-4" aria-hidden />
              {label}
            </button>
          ))}
        </>
      }
    >
      <div className="flex flex-wrap gap-2" role="group" aria-label="Período do relatório">
        {PRESETS.map((preset) => (
          <button
            key={preset.value}
            type="button"
            aria-pressed={draft.preset === preset.value}
            onClick={() => choosePreset(preset.value)}
            className={`min-h-9 rounded-full px-4 py-2 text-sm font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              draft.preset === preset.value ? "bg-primary text-primary-foreground" : "bg-muted"
            }`}
          >
            {preset.label}
          </button>
        ))}
      </div>

      {draft.preset === "custom" && (
        <div className="mt-3 flex flex-wrap gap-3">
          <div>
            <label className={labelCls} htmlFor="bi-from">
              De
            </label>
            <input
              id="bi-from"
              type="date"
              className={inputCls}
              value={draft.from}
              onChange={(e) => setDraft((d) => ({ ...d, from: e.target.value }))}
            />
          </div>
          <div>
            <label className={labelCls} htmlFor="bi-to">
              Até
            </label>
            <input
              id="bi-to"
              type="date"
              className={inputCls}
              value={draft.to}
              onChange={(e) => setDraft((d) => ({ ...d, to: e.target.value }))}
            />
          </div>
        </div>
      )}

      <div className="mt-3 flex flex-wrap items-end gap-3">
        {textField("departmentSlug", "Departamento (slug)", "Ex.: mercearia")}
        {textField("categorySlug", "Categoria (slug)", "Ex.: bebidas")}
        {textField("productId", "Produto (ID)", "ID ou clique no ranking")}
        <div className="min-w-36 flex-1">
          <label className={labelCls} htmlFor="bi-status">
            Status
          </label>
          <select
            id="bi-status"
            className={inputCls}
            value={draft.status}
            onChange={(e) =>
              setDraft((d) => ({ ...d, status: e.target.value as BiPanelFilters["status"] }))
            }
          >
            {STATUS_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
        <div className="min-w-36 flex-1">
          <label className={labelCls} htmlFor="bi-channel">
            Canal
          </label>
          <select
            id="bi-channel"
            className={inputCls}
            value={draft.channel}
            onChange={(e) =>
              setDraft((d) => ({ ...d, channel: e.target.value as BiPanelFilters["channel"] }))
            }
          >
            {CHANNEL_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
        {textField("region", "Região", "Zona, cidade ou UF")}
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          className="inline-flex min-h-9 items-center rounded-md bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => applyFilters(draft)}
        >
          Aplicar filtros
        </button>
        <button type="button" className={btn} onClick={clearFilters}>
          Limpar filtros
        </button>
        <p className="text-xs text-muted-foreground">
          Período aplicado: {applied.from} a {applied.to}
          {applied.productLabel ? ` · produto: ${applied.productLabel}` : ""} · comparação com o
          período anterior equivalente.
        </p>
      </div>
      {filterError && (
        <p role="alert" className="mt-2 text-sm font-medium text-destructive">
          {filterError}
        </p>
      )}
      {exportError && (
        <p role="alert" className="mt-2 text-sm font-medium text-destructive">
          {exportError}
        </p>
      )}
    </AdminCard>
  );

  if (query.isLoading)
    return (
      <div className="space-y-4">
        {filtersCard}
        <AdminCard title="Carregando relatório">
          <AdminLoading label="Carregando relatório de BI…" rows={4} />
        </AdminCard>
      </div>
    );

  if (query.isError || !report)
    return (
      <div className="space-y-4">
        {filtersCard}
        <AdminError
          title="Não foi possível carregar o relatório de BI"
          message="O serviço de relatórios não respondeu (a migration da Fase 36 pode ainda não estar aplicada neste ambiente). Nenhum número foi inventado; tente atualizar em instantes."
          onRetry={() => void query.refetch()}
        />
      </div>
    );

  const { summary, comparison, financial, stock, logistics, customers } = report;
  const isEmpty =
    summary.orders === 0 &&
    summary.cancelledOrders === 0 &&
    summary.grossRevenueCents === 0 &&
    report.byProduct.length === 0 &&
    report.byCategory.length === 0;

  const cards: { label: string; value: string; pct: number | null; invert?: boolean }[] = [
    {
      label: "Receita bruta",
      value: formatBrlCents(summary.grossRevenueCents),
      pct: comparison.grossRevenuePercent,
    },
    {
      label: "Descontos",
      value: formatBrlCents(summary.discountCents),
      pct: comparison.discountPercent,
      invert: true,
    },
    {
      label: "Receita líquida",
      value: formatBrlCents(summary.netRevenueCents),
      pct: comparison.netRevenuePercent,
    },
    { label: "Pedidos confirmados", value: int(summary.orders), pct: comparison.ordersPercent },
    {
      label: "Pedidos cancelados",
      value: int(summary.cancelledOrders),
      pct: comparison.cancelledOrdersPercent,
      invert: true,
    },
    {
      label: "Recebido",
      value:
        financial.receivedCents === null ? "Indisponível" : formatBrlCents(financial.receivedCents),
      // Sem financeiro do período anterior no relatório: sem comparação.
      pct: null,
    },
    {
      label: "Ticket médio",
      value: summary.avgTicketCents === null ? "Sem base" : formatBrlCents(summary.avgTicketCents),
      pct: comparison.avgTicketPercent,
    },
    {
      label: "Unidades vendidas",
      value: decimal(summary.quantity),
      pct: comparePercent(summary.quantity, report.previous?.quantity),
    },
  ];

  const financialRows = [
    {
      label: "Custo dos produtos vendidos",
      value:
        summary.costCents === null
          ? report.costsVisible
            ? "Incompleto/indisponível"
            : "Sem permissão de custos"
          : formatBrlCents(summary.costCents),
    },
    {
      label: "Margem bruta (líquida − custo)",
      value:
        summary.grossProfitCents === null
          ? report.costsVisible
            ? "Sem base"
            : "Sem permissão de custos"
          : formatBrlCents(summary.grossProfitCents),
    },
    {
      label: "Margem bruta %",
      value:
        summary.marginPercent === null
          ? report.costsVisible
            ? "Sem base"
            : "Sem permissão de custos"
          : formatPercent(summary.marginPercent, "sem base"),
    },
    {
      label: "Cobertura de custo",
      value:
        summary.costCents === null
          ? report.costsVisible
            ? "Incompleta — margem não calculada"
            : "Sem permissão de custos"
          : "Completa para os itens do recorte",
    },
    { label: "Taxas de pagamento", value: "Indisponível neste relatório" },
    { label: "Frete (taxa de entrega)", value: formatBrlCents(summary.deliveryFeeCents) },
    { label: "Reembolsos/estornos", value: formatBrlCents(summary.refundCents) },
    {
      label: "A receber",
      value:
        financial.pendingCents === null ? "Indisponível" : formatBrlCents(financial.pendingCents),
    },
    { label: "Valor cancelado", value: formatBrlCents(summary.cancelledRevenueCents) },
  ];

  const stockLogisticsRows = [
    ...(stock.available
      ? [
          { label: "Produtos cadastrados", value: int(stock.products) },
          { label: "Produtos esgotados", value: int(stock.outOfStock) },
          { label: "Produtos em estoque baixo", value: int(stock.lowStock) },
          { label: "Produtos com estoque desconhecido", value: int(stock.unknownStock) },
          {
            label: "Valor em estoque (preço de venda)",
            value:
              stock.inventoryValueCents === null
                ? "Indisponível"
                : formatBrlCents(stock.inventoryValueCents),
          },
          {
            label: "Valor em estoque (custo)",
            value:
              stock.costValueCents === null
                ? report.costsVisible
                  ? "Indisponível"
                  : "Sem permissão de custos"
                : formatBrlCents(stock.costValueCents),
          },
          { label: "Produtos parados (sem venda)", value: int(stock.deadStockCount) },
        ]
      : [{ label: "Estoque", value: "Indisponível neste recorte" }]),
    { label: "Entregas no período", value: int(logistics.deliveries) },
    { label: "Entregas concluídas", value: int(logistics.delivered) },
    { label: "Entregas com falha", value: int(logistics.failed) },
    { label: "Entregas canceladas", value: int(logistics.cancelled) },
    { label: "Pedidos de entrega", value: int(logistics.deliveryOrders) },
    { label: "Retiradas no local", value: int(logistics.pickupOrders) },
    {
      label: "Tempo médio de entrega",
      value:
        logistics.avgDeliveryMinutes === null
          ? "Sem base"
          : `${decimal(logistics.avgDeliveryMinutes)} min`,
    },
    {
      label: "Entregas no prazo",
      value: logistics.onTimePercent === null ? "Sem base" : formatPercent(logistics.onTimePercent),
    },
  ];

  const customerRows = [
    { label: "Clientes que compraram", value: int(customers.total) },
    { label: "Clientes novos", value: int(customers.newCustomers) },
    { label: "Clientes recorrentes", value: int(customers.returningCustomers) },
    {
      label: "Taxa de recompra",
      value:
        customers.repeatRatePercent === null
          ? "Sem base"
          : formatPercent(customers.repeatRatePercent),
    },
    {
      label: "Pedidos por cliente",
      value:
        customers.avgOrdersPerCustomer === null
          ? "Sem base"
          : decimal(customers.avgOrdersPerCustomer),
    },
    {
      label: "Ticket médio por cliente",
      value:
        customers.avgTicketCents === null ? "Sem base" : formatBrlCents(customers.avgTicketCents),
    },
  ];

  const productList = report.byProduct.length > 0 && (
    <ul className="mt-2 divide-y divide-border">
      {report.byProduct.map((row) => (
        <li
          key={row.key}
          className="flex flex-wrap items-center justify-between gap-2 py-1.5 text-sm"
        >
          <span className="min-w-0">
            <span className="font-medium">{row.label}</span>
            <span className="text-muted-foreground">
              {" "}
              · {formatBrlCents(row.netRevenueCents)} · {decimal(row.quantity)} un. ·{" "}
              {int(row.orders)} pedidos
              {row.categoryLabel ? ` · ${row.categoryLabel}` : ""}
            </span>
          </span>
          <button
            type="button"
            className="text-xs font-semibold text-primary underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
            aria-label={`Filtrar por produto ${row.label}`}
            disabled={!row.productId}
            title={row.productId ? undefined : "Produto sem ID no relatório"}
            onClick={() => drilldownProduct(row)}
          >
            Filtrar
          </button>
        </li>
      ))}
    </ul>
  );

  const categoryList = report.byCategory.length > 0 && (
    <ul className="mt-2 divide-y divide-border">
      {report.byCategory.map((row) => (
        <li
          key={row.key}
          className="flex flex-wrap items-center justify-between gap-2 py-1.5 text-sm"
        >
          <span className="min-w-0">
            <span className="font-medium">{row.label}</span>
            <span className="text-muted-foreground">
              {" "}
              · {formatBrlCents(row.netRevenueCents)} · {decimal(row.quantity)} un. ·{" "}
              {int(row.orders)} pedidos
            </span>
          </span>
          <button
            type="button"
            className="text-xs font-semibold text-primary underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            aria-label={`Filtrar por categoria ${row.label}`}
            onClick={() => drilldownCategory(row)}
          >
            Filtrar
          </button>
        </li>
      ))}
    </ul>
  );

  return (
    <div className="space-y-4">
      {filtersCard}

      {isEmpty ? (
        <AdminEmpty
          title="Sem dados no período"
          description="Nenhuma venda registrada para os filtros aplicados. Ajuste o período ou limpe os filtros — os números abaixo refletem os registros reais, nada é estimado."
          action={
            <button type="button" className={btn} onClick={clearFilters}>
              Limpar filtros e ver os últimos 7 dias
            </button>
          }
        />
      ) : null}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-4">
        {cards.map((card) => (
          <div key={card.label} className="rounded-xl border border-border bg-card p-4">
            <p className="text-xs text-muted-foreground">{card.label}</p>
            <p className="mt-0.5 text-xl font-bold">{card.value}</p>
            <div className="mt-1">
              <Comparison pct={card.pct} invert={card.invert} />
            </div>
          </div>
        ))}
      </div>

      <div className="grid gap-4 xl:grid-cols-2">
        <AdminCard
          title="Vendas por dia da semana"
          description="Receita líquida agrupada pelo dia da semana do pedido."
        >
          <BarSeries
            data={toPoints(report.byWeekday)}
            ariaLabel="Gráfico de barras de vendas por dia da semana"
          />
        </AdminCard>
        <AdminCard
          title="Vendas por hora"
          description="Receita líquida agrupada pela hora do pedido."
        >
          <BarSeries
            data={toPoints(report.byHour)}
            ariaLabel="Gráfico de barras de vendas por hora"
          />
        </AdminCard>
        <AdminCard
          title="Top produtos"
          description="Produtos com maior receita líquida no recorte."
        >
          <BarSeries
            data={toPoints(report.byProduct)}
            horizontal
            ariaLabel="Gráfico de barras dos produtos mais vendidos"
            onSelect={(point) => {
              const row = report.byProduct.find((r) => r.key === point.key);
              if (row) drilldownProduct(row);
            }}
            selectHint="Clique numa barra ou em Filtrar para ver só esse produto."
          />
          {productList}
        </AdminCard>
        <AdminCard
          title="Top categorias"
          description="Categorias com maior receita líquida no recorte."
        >
          <BarSeries
            data={toPoints(report.byCategory)}
            horizontal
            ariaLabel="Gráfico de barras das categorias mais vendidas"
            onSelect={(point) => {
              const row = report.byCategory.find((r) => r.key === point.key);
              if (row) drilldownCategory(row);
            }}
            selectHint="Clique numa barra ou em Filtrar para ver só essa categoria."
          />
          {categoryList}
        </AdminCard>
      </div>

      <div className="grid gap-4 xl:grid-cols-2">
        <AdminCard
          title="Financeiro"
          description="Custo, margem bruta e cobertura de custo. Não é lucro líquido: despesas operacionais (aluguel, folha, impostos) não entram neste relatório."
        >
          <KvTable rows={financialRows} emptyText="Sem dados financeiros neste recorte." />
          {financial.byPaymentMethod.length > 0 && (
            <div className="mt-3 overflow-x-auto">
              <h3 className="mb-1 text-sm font-semibold">Por método de pagamento</h3>
              <table className="w-full min-w-80 text-sm">
                <thead>
                  <tr className="text-left text-xs text-muted-foreground">
                    <th scope="col" className="py-1 pr-3 font-medium">
                      Método
                    </th>
                    <th scope="col" className="py-1 pr-3 text-right font-medium">
                      Pedidos
                    </th>
                    <th scope="col" className="py-1 pr-3 text-right font-medium">
                      Recebido
                    </th>
                    <th scope="col" className="py-1 text-right font-medium">
                      Líquido
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {financial.byPaymentMethod.map((row) => (
                    <tr key={row.method}>
                      <th scope="row" className="py-1.5 pr-3 text-left font-normal">
                        {row.label}
                      </th>
                      <td className="py-1.5 pr-3 text-right">{int(row.orders)}</td>
                      <td className="py-1.5 pr-3 text-right">{formatBrlCents(row.amountCents)}</td>
                      <td className="py-1.5 text-right font-semibold">
                        {formatBrlCents(row.netCents)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </AdminCard>

        <AdminCard
          title="Estoque e logística"
          description="Posição de estoque e entregas do recorte."
        >
          <KvTable
            rows={stockLogisticsRows}
            emptyText="Sem dados de estoque/logística neste recorte."
          />
          {stock.lowStockItems.length > 0 && (
            <div className="mt-3">
              <h3 className="mb-1 text-sm font-semibold">Estoque baixo</h3>
              <ul className="divide-y divide-border text-sm">
                {stock.lowStockItems.map((item) => (
                  <li
                    key={item.productId ?? item.label}
                    className="flex flex-wrap justify-between gap-2 py-1.5"
                  >
                    <span className="font-medium">{item.label}</span>
                    <span className="text-muted-foreground">
                      estoque: {item.stock === null ? "desconhecido" : decimal(item.stock)}
                      {item.minStock !== null ? ` (mínimo ${decimal(item.minStock)})` : ""}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {logistics.byRegion.length > 0 && (
            <div className="mt-3">
              <h3 className="mb-1 text-sm font-semibold">Receita líquida por região</h3>
              <BarSeries
                data={toPoints(logistics.byRegion)}
                horizontal
                ariaLabel="Gráfico de barras de vendas por região"
              />
            </div>
          )}
        </AdminCard>

        <AdminCard
          title="Clientes e marketing"
          description="Base de clientes e receita por canal do período."
        >
          <div
            role="note"
            className="mb-3 flex gap-3 rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 text-sm"
          >
            <Info className="mt-0.5 size-5 shrink-0" aria-hidden />
            <p>
              <strong>Correlação não é atribuição:</strong> estes números mostram o que aconteceu
              junto no período (ex.: canal com mais vendas), não provam que uma campanha de
              marketing causou as vendas. Use como hipótese para testar, não como resultado
              garantido.
            </p>
          </div>
          <KvTable rows={customerRows} emptyText="Sem dados de clientes neste recorte." />
          {report.byChannel.length > 0 && (
            <div className="mt-3">
              <h3 className="mb-1 text-sm font-semibold">Receita líquida por canal (correlação)</h3>
              <BarSeries
                data={toPoints(report.byChannel)}
                horizontal
                ariaLabel="Gráfico de barras de vendas por canal"
              />
            </div>
          )}
        </AdminCard>

        <BiCommercialPanel report={report} from={applied.from} to={applied.to} />

        <AdminCard
          title="Como os números são calculados"
          description="Fórmulas aplicadas a todos os cards e gráficos acima."
        >
          {report.formulas.length > 0 ? (
            <ul className="list-disc space-y-1.5 pl-5 text-sm">
              {report.formulas.map((formula) => (
                <li key={formula.key}>
                  <strong>{formula.label}</strong> = {formula.formula}
                  {formula.description ? (
                    <span className="text-muted-foreground"> — {formula.description}</span>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <ul className="list-disc space-y-1.5 pl-5 text-sm">
              <li>
                <strong>Receita líquida</strong> = receita bruta − descontos − estornos.
              </li>
              <li>
                <strong>Ticket médio</strong> = receita líquida ÷ pedidos confirmados.
              </li>
              <li>
                <strong>Margem bruta</strong> = (receita líquida − custo) ÷ receita líquida.
              </li>
            </ul>
          )}
          <ul className="mt-2 list-disc space-y-1.5 pl-5 text-sm">
            <li>
              <strong>Recebido</strong> = pagamentos efetivamente registrados (não é presunção de
              pagamento na entrega) e não tem comparação com o período anterior neste relatório.
            </li>
            <li>
              <strong>Cobertura de custo</strong>: sem custo completo cadastrado, custo e margem
              ficam sem base em vez de aparecerem como 0%.
            </li>
            <li>Pedidos cancelados não entram em receita, ticket nem unidades.</li>
          </ul>
        </AdminCard>
      </div>
    </div>
  );
}
