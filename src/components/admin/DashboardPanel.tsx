import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Loading } from "@/components/Loading";
import { formatBRL } from "@/data/products";
import { getAdminDashboard } from "@/lib/admin.functions";
import {
  DASHBOARD_DEFINITIONS,
  dashboardCsv,
  type DashboardDays,
} from "@/lib/admin-dashboard-core";

/**
 * Fase 28 — dashboard real do /admin.
 *
 * Período 1/7/30 dias × anterior equivalente, faturamento confirmado
 * (pendente de confirmação e cancelado fora), recebido × a receber
 * somente com registro em payment_transactions (sem a migration
 * 0015 mostra "indisponível", nunca número inventado), entregas do
 * dia/atrasadas, estoque crítico/esgotado, alertas derivados e
 * drilldown para os módulos. Definições em admin-dashboard-core.ts.
 */

const btn2 =
  "inline-flex items-center gap-1 rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50";
const card = "rounded-xl border border-border bg-card p-4";

const PERIODS: { days: DashboardDays; label: string }[] = [
  { days: 1, label: "Hoje" },
  { days: 7, label: "7 dias" },
  { days: 30, label: "30 dias" },
];

function Comparison({ pct, invert = false }: { pct: number | null; invert?: boolean }) {
  if (pct == null)
    return <span className="text-xs text-muted-foreground">sem base no período anterior</span>;
  const good = invert ? pct < 0 : pct > 0;
  const cls = pct === 0 ? "text-muted-foreground" : good ? "text-emerald-600" : "text-destructive";
  return (
    <span className={`text-xs font-semibold ${cls}`}>
      {pct > 0 ? "▲" : pct < 0 ? "▼" : "="} {Math.abs(pct).toLocaleString("pt-BR")}% vs. período
      anterior
    </span>
  );
}

export function DashboardPanel({ onNavigate }: { onNavigate: (module: string) => void }) {
  const [days, setDays] = useState<DashboardDays>(7);
  const fn = useServerFn(getAdminDashboard);
  const { data, isLoading, error, refetch, isFetching } = useQuery({
    queryKey: ["admin", "dashboard", days],
    queryFn: () => fn({ data: { days } }),
  });

  const exportCsv = () => {
    if (!data) return;
    const blob = new Blob(["\uFEFF" + dashboardCsv(data)], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `dashboard-${days}d.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const header = (
    <div className="flex flex-wrap items-center gap-2">
      <div className="flex flex-wrap gap-2" role="group" aria-label="Período do dashboard">
        {PERIODS.map((p) => (
          <button
            key={p.days}
            onClick={() => setDays(p.days)}
            aria-pressed={days === p.days}
            className={`rounded-full px-4 py-2 text-sm font-semibold ${
              days === p.days ? "bg-primary text-primary-foreground" : "bg-muted"
            }`}
          >
            {p.label}
          </button>
        ))}
      </div>
      <div className="ml-auto flex gap-2">
        <button className={btn2} onClick={() => void refetch()} disabled={isFetching}>
          {isFetching ? "Atualizando…" : "Atualizar"}
        </button>
        <button className={btn2} onClick={exportCsv} disabled={!data}>
          Exportar CSV
        </button>
      </div>
    </div>
  );

  if (isLoading)
    return (
      <div className="space-y-4">
        {header}
        <Loading label="Carregando números..." />
      </div>
    );
  if (error || !data)
    return (
      <div className="space-y-4">
        {header}
        <div className={card}>
          <p className="text-destructive">Não foi possível carregar o dashboard.</p>
          <button className={`${btn2} mt-3`} onClick={() => void refetch()}>
            Tentar de novo
          </button>
        </div>
      </div>
    );

  const empty =
    data.current.orders === 0 &&
    data.previous.orders === 0 &&
    data.pendingConfirmation.count === 0 &&
    data.deliveriesToday.total === 0;

  const stat = (label: string, value: string, extra?: React.ReactNode, module?: string) => {
    const body = (
      <>
        <p className="text-xs text-muted-foreground">{label}</p>
        <p className="text-xl font-bold">{value}</p>
        {extra ? <div className="mt-1">{extra}</div> : null}
        {module ? (
          <span className="mt-2 block text-xs font-semibold text-primary underline">
            Ver detalhes
          </span>
        ) : null}
      </>
    );
    // Pendência clicável no cartão inteiro (alvo grande no celular).
    return module ? (
      <button
        type="button"
        className={`${card} text-left hover:bg-muted`}
        onClick={() => onNavigate(module)}
        aria-label={`${label}: ${value}. Abrir detalhes`}
      >
        {body}
      </button>
    ) : (
      <div className={card}>{body}</div>
    );
  };
  const pendencies: { label: string; module: string }[] = [
    ...(data.pendingConfirmation.count > 0
      ? [
          {
            label: `${data.pendingConfirmation.count} pedido(s) aguardando confirmação`,
            module: "pedidos",
          },
        ]
      : []),
    ...(data.overdueDeliveries > 0
      ? [{ label: `${data.overdueDeliveries} entrega(s) atrasada(s)`, module: "pedidos" }]
      : []),
    ...((data.financial.ordersWithoutPaymentRecord ?? 0) > 0
      ? [
          {
            label: `${data.financial.ordersWithoutPaymentRecord} pedido(s) sem registro de pagamento`,
            module: "financeiro",
          },
        ]
      : []),
    ...((data.financial.disputedCount ?? 0) > 0
      ? [{ label: `${data.financial.disputedCount} pagamento(s) em disputa`, module: "financeiro" }]
      : []),
    ...(data.stock.outOfStockCount > 0
      ? [{ label: `${data.stock.outOfStockCount} produto(s) esgotado(s)`, module: "estoque" }]
      : []),
    ...(data.stock.criticalCount > 0
      ? [{ label: `${data.stock.criticalCount} produto(s) em estoque crítico`, module: "estoque" }]
      : []),
  ];

  return (
    <div className="space-y-6">
      {header}

      {empty ? (
        <div className={card}>
          <p className="font-semibold">Sem movimento no período.</p>
          <p className="mt-1 text-sm text-muted-foreground">
            Nenhuma venda confirmada, pedido pendente ou entrega para hoje. Os indicadores abaixo
            refletem os registros reais — nada é estimado.
          </p>
        </div>
      ) : null}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-4">
        {stat(
          `Faturamento confirmado (${days === 1 ? "hoje" : `${days} dias`})`,
          formatBRL(data.current.revenue),
          <Comparison pct={data.comparison.revenuePct} />,
          "pedidos",
        )}
        {stat(
          "Pedidos confirmados",
          String(data.current.orders),
          <Comparison pct={data.comparison.ordersPct} />,
          "pedidos",
        )}
        {stat(
          "Ticket médio",
          formatBRL(data.current.avgTicket),
          <Comparison pct={data.comparison.avgTicketPct} />,
        )}
        {stat(
          "Recebido bruto",
          data.financial.available && data.financial.grossReceived != null
            ? formatBRL(data.financial.grossReceived)
            : "Indisponível",
          <span className="text-xs text-muted-foreground">antes das devoluções</span>,
          "financeiro",
        )}
        {stat(
          "Reembolsos",
          data.financial.available && data.financial.refunds != null
            ? formatBRL(data.financial.refunds)
            : "Indisponível",
          <span className="text-xs text-muted-foreground">já devolvido ao cliente</span>,
          "financeiro",
        )}
        {stat(
          "Recebido líquido (bruto − reembolsos)",
          data.financial.available && data.financial.received != null
            ? formatBRL(data.financial.received)
            : "Indisponível",
          data.financial.available ? (
            <Comparison pct={data.comparison.receivedPct} />
          ) : (
            <span className="text-xs text-muted-foreground">
              sem registros de pagamento (migration 0015)
            </span>
          ),
          "financeiro",
        )}
        {stat(
          "A receber do período",
          data.financial.available && data.financial.pendingAmount != null
            ? formatBRL(data.financial.pendingAmount)
            : "Indisponível",
          data.financial.ordersWithoutPaymentRecord != null ? (
            <span className="text-xs text-muted-foreground">
              {data.financial.ordersWithoutPaymentRecord} pedido(s) sem registro de pagamento
            </span>
          ) : undefined,
          "financeiro",
        )}
        {stat(
          "Aguardando confirmação",
          String(data.pendingConfirmation.count),
          data.pendingConfirmation.oldestHours != null &&
            data.pendingConfirmation.oldestHours > 0 ? (
            <span className="text-xs text-muted-foreground">
              mais antigo há {data.pendingConfirmation.oldestHours}h
            </span>
          ) : undefined,
          "pedidos",
        )}
        {stat(
          "Entregas de hoje",
          `${data.deliveriesToday.delivered}/${data.deliveriesToday.total} entregues`,
          <span className="text-xs text-muted-foreground">
            {data.deliveriesToday.inProgress} em andamento
            {data.overdueDeliveries > 0 ? ` · ${data.overdueDeliveries} atrasada(s)` : ""}
          </span>,
          "pedidos",
        )}
        {stat(
          "Estoque crítico / esgotado",
          `${data.stock.criticalCount} / ${data.stock.outOfStockCount}`,
          <span className="text-xs text-muted-foreground">críticos / esgotados (ativos)</span>,
          "estoque",
        )}
      </div>

      <div className={card}>
        <h2 className="mb-2 font-semibold">Pendências do proprietário</h2>
        {pendencies.length ? (
          <ul className="space-y-2 text-sm">
            {pendencies.map((p) => (
              <li key={p.label}>
                <button
                  type="button"
                  className="w-full rounded-lg border border-border p-3 text-left font-medium hover:bg-muted"
                  onClick={() => onNavigate(p.module)}
                >
                  {p.label} →
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">
            Nenhuma pendência agora: sem confirmação esperando, entrega atrasada, pagamento sem
            registro ou estoque zerado nos registros lidos.
          </p>
        )}
        <details className="mt-3 text-sm">
          <summary className="cursor-pointer font-semibold">O que cada número significa</summary>
          <dl className="mt-2 space-y-2">
            {DASHBOARD_DEFINITIONS.map((d) => (
              <div key={d.term}>
                <dt className="font-medium">{d.term}</dt>
                <dd className="text-muted-foreground">{d.definition}</dd>
              </div>
            ))}
          </dl>
        </details>
      </div>

      {data.alerts.length ? (
        <div className={card}>
          <h2 className="mb-2 font-semibold">Alertas</h2>
          <ul className="space-y-2 text-sm">
            {data.alerts.map((a) => (
              <li key={a.id} className="flex flex-wrap items-center gap-2">
                <span
                  className={`rounded-full px-2 py-0.5 text-xs font-semibold ${
                    a.severity === "critical"
                      ? "bg-destructive text-destructive-foreground"
                      : a.severity === "warning"
                        ? "bg-amber-500/20 text-amber-700 dark:text-amber-400"
                        : "bg-muted text-muted-foreground"
                  }`}
                >
                  {a.severity === "critical"
                    ? "Crítico"
                    : a.severity === "warning"
                      ? "Atenção"
                      : "Info"}
                </span>
                <span className="flex-1">{a.message}</span>
                <button
                  className="text-xs font-semibold text-primary underline"
                  onClick={() => onNavigate(a.module)}
                >
                  Abrir
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="grid gap-4 md:grid-cols-2">
        <div className={card}>
          <div className="mb-2 flex items-center justify-between">
            <h2 className="font-semibold">Mais vendidos (7 dias)</h2>
            <button
              className="text-xs font-semibold text-primary underline"
              onClick={() => onNavigate("produtos")}
            >
              Produtos
            </button>
          </div>
          {data.topProducts.length ? (
            <ol className="space-y-1 text-sm">
              {data.topProducts.map((p) => (
                <li key={p.id}>
                  {p.name} — {p.qty} un.
                </li>
              ))}
            </ol>
          ) : (
            <p className="text-sm text-muted-foreground">Sem vendas no período.</p>
          )}
        </div>
        <div className={card}>
          <div className="mb-2 flex items-center justify-between">
            <h2 className="font-semibold">Estoque crítico e esgotados</h2>
            <button
              className="text-xs font-semibold text-primary underline"
              onClick={() => onNavigate("estoque")}
            >
              Estoque
            </button>
          </div>
          {data.stock.outOfStock.length || data.stock.critical.length ? (
            <ul className="space-y-1 text-sm">
              {data.stock.outOfStock.map((p) => (
                <li key={p.id}>
                  {p.name} — <span className="font-semibold text-destructive">esgotado</span>
                </li>
              ))}
              {data.stock.critical.map((p) => (
                <li key={p.id}>
                  {p.name} — {p.stock} (mínimo {p.minStock})
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground">
              Nenhum produto ativo em estoque crítico ou esgotado.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
