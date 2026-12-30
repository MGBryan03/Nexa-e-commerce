import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { formatBRL } from "@/data/products";
import type { AdminDashboardData } from "@/lib/admin-dashboard-core";
import {
  buildDaySummary,
  goalProgress,
  moveIndicator,
  normalizeDashboardPreferences,
  OWNER_INDICATORS,
  type DashboardPreferences,
  type OwnerIndicatorKey,
} from "@/lib/fase26-29-core";
import {
  getDashboardPreferences,
  getOwnerIndicatorCounts,
  saveDashboardPreferences,
} from "@/lib/fase26-29.functions";

/**
 * Fase 26 — painel do proprietário: cada indicador é atalho para o
 * conjunto de registros a resolver (módulo + foco), ordem/escolha
 * arrastável e persistida (servidor 0038; sem ela, cópia local
 * rotulada), metas dia/mês sobre faturamento confirmado real,
 * comparação com período anterior e abertura/fechamento do dia.
 */

const card = "rounded-xl border border-border bg-card p-4";
const btn2 =
  "inline-flex min-h-9 items-center gap-1 rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50";
const input = "w-full rounded-md border border-input bg-background px-3 py-2 text-sm";
const LOCAL_KEY = "mm-dashboard-preferences-v1";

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

const pctOf = (current: number | null, previous: number | null): number | null =>
  current == null || previous == null || previous === 0
    ? null
    : Math.round(((current - previous) / Math.abs(previous)) * 1000) / 10;

export function OwnerDashboard({
  data,
  days,
  onNavigate,
}: {
  data: AdminDashboardData;
  days: 1 | 7 | 30;
  onNavigate: (module: string, focus?: string) => void;
}) {
  const countsFn = useServerFn(getOwnerIndicatorCounts);
  const counts = useQuery({
    queryKey: ["admin", "owner-indicators"],
    queryFn: () => countsFn(),
    retry: false,
  });
  const prefsFn = useServerFn(getDashboardPreferences);
  const prefsQuery = useQuery({
    queryKey: ["admin", "dashboard-preferences"],
    queryFn: () => prefsFn(),
    retry: false,
  });
  const savePrefsFn = useServerFn(saveDashboardPreferences);

  const [prefs, setPrefs] = useState<DashboardPreferences>(() =>
    normalizeDashboardPreferences(null),
  );
  const [customizing, setCustomizing] = useState(false);
  const [dragKey, setDragKey] = useState<OwnerIndicatorKey | null>(null);
  const [saveNote, setSaveNote] = useState<string | null>(null);
  const [dailyGoal, setDailyGoal] = useState("");
  const [monthlyGoal, setMonthlyGoal] = useState("");

  useEffect(() => {
    if (!prefsQuery.data) return;
    if (prefsQuery.data.persisted) {
      setPrefs(prefsQuery.data.preferences);
    } else {
      try {
        const local = localStorage.getItem(LOCAL_KEY);
        if (local) setPrefs(normalizeDashboardPreferences(JSON.parse(local)));
      } catch {
        /* cópia local ilegível: padrão */
      }
    }
  }, [prefsQuery.data]);

  useEffect(() => {
    setDailyGoal(prefs.dailyGoalCents ? String(prefs.dailyGoalCents / 100).replace(".", ",") : "");
    setMonthlyGoal(
      prefs.monthlyGoalCents ? String(prefs.monthlyGoalCents / 100).replace(".", ",") : "",
    );
  }, [prefs.dailyGoalCents, prefs.monthlyGoalCents]);

  const saveMutation = useMutation({
    mutationFn: (next: DashboardPreferences) => savePrefsFn({ data: next }),
    onSuccess: () => setSaveNote("Preferências salvas no servidor."),
    onError: (e) =>
      setSaveNote(
        e instanceof Error
          ? e.message
          : "Não foi possível salvar no servidor; cópia local mantida.",
      ),
  });

  const persist = (next: DashboardPreferences) => {
    setPrefs(next);
    try {
      localStorage.setItem(LOCAL_KEY, JSON.stringify(next));
    } catch {
      /* sem storage local: servidor continua sendo a fonte */
    }
    saveMutation.mutate(next);
  };

  const c = counts.data;
  const unavailable = "Indisponível";
  const values: Record<
    OwnerIndicatorKey,
    { value: string; extra?: React.ReactNode; note?: string }
  > = {
    revenue: {
      value: formatBRL(data.current.revenue),
      extra: <Comparison pct={data.comparison.revenuePct} />,
      note: days === 1 ? "hoje" : `${days} dias`,
    },
    orders: {
      value: String(data.current.orders),
      extra: <Comparison pct={data.comparison.ordersPct} />,
    },
    avg_ticket: {
      value: formatBRL(data.current.avgTicket),
      extra: <Comparison pct={data.comparison.avgTicketPct} />,
    },
    received: {
      value:
        data.financial.available && data.financial.received != null
          ? formatBRL(data.financial.received)
          : unavailable,
      extra: data.financial.available ? (
        <Comparison pct={data.comparison.receivedPct} />
      ) : (
        <span className="text-xs text-muted-foreground">sem registros de pagamento</span>
      ),
    },
    overdue_orders: {
      value: String(data.overdueDeliveries),
      note: "entregas de dias anteriores abertas",
    },
    critical_stock: {
      value: `${data.stock.criticalCount} / ${data.stock.outOfStockCount}`,
      note: "críticos / esgotados (ativos)",
    },
    no_photo: {
      value: c?.noPhoto == null ? unavailable : String(c.noPhoto),
      note: "produtos ativos",
    },
    invalid_price: {
      value: c?.invalidPrice == null ? unavailable : String(c.invalidPrice),
      note: "preço ou preço/kg inválido",
    },
    pending_payments: {
      value: c?.pendingPayments == null ? unavailable : String(c.pendingPayments),
      note:
        c?.pendingPayments == null
          ? "sem registros de pagamento neste ambiente"
          : "aguardando conciliação",
    },
    inactive_customers: {
      value: c?.inactiveCustomers == null ? unavailable : String(c.inactiveCustomers),
      note: "já compraram e não voltam há 60+ dias",
    },
    abandoned_carts: {
      value: c?.abandonedCarts == null ? unavailable : String(c.abandonedCarts),
      note:
        c?.abandonedCartsConsented != null
          ? `${c.abandonedCartsConsented} com consentimento de contato`
          : "recuperação só com consentimento",
    },
    pending_deliveries: {
      value: c?.pendingDeliveries == null ? unavailable : String(c.pendingDeliveries),
      note: "entregas abertas até hoje",
    },
    stock_divergences: {
      value: c?.stockDivergences == null ? unavailable : String(c.stockDivergences),
      note: "itens de inventário divergentes",
    },
    integration_failures: {
      value: c?.integrationFailures == null ? unavailable : String(c.integrationFailures),
      note:
        c?.integrationConnected === false ? "integração não conectada" : "aguardando sincronização",
    },
  };

  const summary = useMemo(
    () =>
      buildDaySummary({
        revenueToday: data.salesToday,
        ordersToday: data.ordersToday,
        pendingConfirmation: data.pendingConfirmation.count,
        deliveriesTodayTotal: data.deliveriesToday.total,
        deliveriesTodayDone: data.deliveriesToday.delivered,
        overdueDeliveries: data.overdueDeliveries,
        criticalStock: data.stock.criticalCount,
        outOfStock: data.stock.outOfStockCount,
        pendingPayments: c?.pendingPayments ?? null,
        integrationFailures: c?.integrationFailures ?? null,
      }),
    [data, c],
  );

  const daily = goalProgress(Math.round(data.salesToday * 100), prefs.dailyGoalCents);
  const monthly = goalProgress(
    c?.monthRevenue == null ? 0 : Math.round(c.monthRevenue * 100),
    c?.monthRevenue == null ? null : prefs.monthlyGoalCents,
  );
  const monthComparison = pctOf(c?.monthRevenue ?? null, c?.previousMonthRevenue ?? null);

  const visibleDefs = prefs.order
    .map((key) => OWNER_INDICATORS.find((i) => i.key === key))
    .filter((d): d is (typeof OWNER_INDICATORS)[number] => !!d && !prefs.hidden.includes(d.key));

  const goalBar = (
    label: string,
    progress: ReturnType<typeof goalProgress>,
    achievedLabel: string,
  ) => (
    <div>
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
        <span className="font-semibold">{label}</span>
        {progress ? (
          <span>
            {achievedLabel} de {formatBRL(progress.goalCents / 100)} ·{" "}
            {progress.percent.toLocaleString("pt-BR")}%
            {progress.reached
              ? " · meta atingida"
              : ` · faltam ${formatBRL(progress.remainingCents / 100)}`}
          </span>
        ) : (
          <span className="text-muted-foreground">
            {achievedLabel} · sem meta definida (Personalizar indicadores)
          </span>
        )}
      </div>
      {progress && (
        <div
          className="mt-1 h-2 overflow-hidden rounded-full bg-muted"
          role="progressbar"
          aria-valuenow={Math.min(100, progress.percent)}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={label}
        >
          <div
            className={`h-full ${progress.reached ? "bg-emerald-600" : "bg-primary"}`}
            style={{ width: `${Math.min(100, progress.percent)}%` }}
          />
        </div>
      )}
    </div>
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-semibold">Indicadores do proprietário</h2>
        <span className="text-xs text-muted-foreground">
          Clique para abrir os registros a resolver.
          {prefsQuery.data && !prefsQuery.data.persisted
            ? " Ordem/metas nesta cópia local até a migration 0038 ser aplicada."
            : ""}
        </span>
        <button
          type="button"
          className={`${btn2} ml-auto`}
          aria-expanded={customizing}
          onClick={() => setCustomizing((v) => !v)}
        >
          {customizing ? "Fechar personalização" : "Personalizar indicadores"}
        </button>
      </div>
      {counts.isError && (
        <p role="alert" className="text-sm text-destructive">
          Parte dos indicadores não carregou; os valores marcados “Indisponível” não são zero.
        </p>
      )}

      {customizing && (
        <div className={card}>
          <h3 className="font-semibold">Escolher, arrastar e metas</h3>
          <p className="mt-1 text-sm text-muted-foreground">
            Arraste para reorganizar (ou use subir/descer), desmarque para ocultar. A escolha é
            salva para o seu usuário.
          </p>
          <ul className="mt-3 space-y-1">
            {prefs.order.map((key, index) => {
              const def = OWNER_INDICATORS.find((i) => i.key === key);
              if (!def) return null;
              const visible = !prefs.hidden.includes(key);
              return (
                <li
                  key={key}
                  draggable
                  onDragStart={() => setDragKey(key)}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={() => {
                    if (dragKey && dragKey !== key)
                      persist({ ...prefs, order: moveIndicator(prefs.order, dragKey, index) });
                    setDragKey(null);
                  }}
                  className="flex flex-wrap items-center gap-2 rounded-lg border border-border px-3 py-2 text-sm"
                >
                  <span aria-hidden className="cursor-grab text-muted-foreground">
                    ⠿
                  </span>
                  <label className="flex min-w-0 flex-1 items-center gap-2">
                    <input
                      type="checkbox"
                      checked={visible}
                      onChange={(e) =>
                        persist({
                          ...prefs,
                          hidden: e.target.checked
                            ? prefs.hidden.filter((h) => h !== key)
                            : [...prefs.hidden, key],
                        })
                      }
                    />
                    <span className={visible ? "" : "text-muted-foreground line-through"}>
                      {def.label}
                    </span>
                  </label>
                  <button
                    type="button"
                    className={btn2}
                    disabled={index === 0}
                    aria-label={`Subir ${def.label}`}
                    onClick={() =>
                      persist({ ...prefs, order: moveIndicator(prefs.order, key, index - 1) })
                    }
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className={btn2}
                    disabled={index === prefs.order.length - 1}
                    aria-label={`Descer ${def.label}`}
                    onClick={() =>
                      persist({ ...prefs, order: moveIndicator(prefs.order, key, index + 1) })
                    }
                  >
                    ↓
                  </button>
                </li>
              );
            })}
          </ul>
          <div className="mt-4 grid gap-3 sm:grid-cols-3">
            <label className="text-sm">
              Meta do dia (R$)
              <input
                className={input}
                inputMode="decimal"
                value={dailyGoal}
                onChange={(e) => setDailyGoal(e.target.value)}
                placeholder="Ex.: 1500,00"
              />
            </label>
            <label className="text-sm">
              Meta do mês (R$)
              <input
                className={input}
                inputMode="decimal"
                value={monthlyGoal}
                onChange={(e) => setMonthlyGoal(e.target.value)}
                placeholder="Ex.: 30000,00"
              />
            </label>
            <div className="flex items-end">
              <button
                type="button"
                className="rounded-md bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-50"
                disabled={saveMutation.isPending}
                onClick={() => {
                  const parse = (v: string) => {
                    const n = Number(v.replace(/\./g, "").replace(",", "."));
                    return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : null;
                  };
                  persist({
                    ...prefs,
                    dailyGoalCents: parse(dailyGoal),
                    monthlyGoalCents: parse(monthlyGoal),
                  });
                }}
              >
                Salvar metas
              </button>
            </div>
          </div>
          {saveNote && (
            <p role="status" className="mt-2 text-sm text-muted-foreground">
              {saveNote}
            </p>
          )}
        </div>
      )}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-4">
        {visibleDefs.map((def) => {
          const v = values[def.key];
          return (
            <button
              key={def.key}
              type="button"
              className={`${card} text-left hover:bg-muted`}
              onClick={() => onNavigate(def.module, def.focus)}
              aria-label={`${def.label}: ${v.value}. ${def.actionLabel}`}
            >
              <p className="text-xs text-muted-foreground">{def.label}</p>
              <p className="text-xl font-bold">{v.value}</p>
              {v.note && <p className="mt-1 text-xs text-muted-foreground">{v.note}</p>}
              {v.extra && <div className="mt-1">{v.extra}</div>}
              <span className="mt-2 block text-xs font-semibold text-primary underline">
                {def.actionLabel} →
              </span>
            </button>
          );
        })}
      </div>
      {visibleDefs.length === 0 && (
        <p className="text-sm text-muted-foreground">
          Todos os indicadores estão ocultos. Abra “Personalizar indicadores” para mostrar.
        </p>
      )}

      <div className={`${card} space-y-4`}>
        <h3 className="font-semibold">Metas e comparação</h3>
        {goalBar("Meta do dia (faturamento confirmado de hoje)", daily, formatBRL(data.salesToday))}
        {goalBar(
          "Meta do mês (faturamento confirmado do mês)",
          monthly,
          c?.monthRevenue == null ? "mês indisponível" : formatBRL(c.monthRevenue),
        )}
        <p className="text-sm text-muted-foreground">
          Mês atual × mês anterior:{" "}
          {c?.monthRevenue == null ? (
            "indisponível"
          ) : (
            <>
              {formatBRL(c.monthRevenue)} ×{" "}
              {c.previousMonthRevenue == null ? "—" : formatBRL(c.previousMonthRevenue)} ·{" "}
              <Comparison pct={monthComparison} />
            </>
          )}
        </p>
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <div className={card}>
          <h3 className="mb-2 font-semibold">Abertura da loja</h3>
          <ul className="list-disc space-y-1 pl-5 text-sm">
            {summary.opening.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>
        <div className={card}>
          <h3 className="mb-2 font-semibold">Fechamento do dia</h3>
          <ul className="list-disc space-y-1 pl-5 text-sm">
            {summary.closing.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>
      </div>

      {summary.alerts.length > 0 && (
        <div className={card}>
          <h3 className="mb-2 font-semibold">Alertas por prioridade</h3>
          <ul className="space-y-2 text-sm">
            {summary.alerts.map((a) => (
              <li key={a.id} className="flex flex-wrap items-center gap-2">
                <span
                  className={`rounded-full px-2 py-0.5 text-xs font-semibold ${
                    a.priority === "critical"
                      ? "bg-destructive text-destructive-foreground"
                      : a.priority === "warning"
                        ? "bg-amber-500/20 text-amber-700 dark:text-amber-400"
                        : "bg-muted text-muted-foreground"
                  }`}
                >
                  {a.priority === "critical"
                    ? "Crítico"
                    : a.priority === "warning"
                      ? "Atenção"
                      : "Info"}
                </span>
                <span className="min-w-0 flex-1">{a.message}</span>
                <button
                  type="button"
                  className="text-xs font-semibold text-primary underline"
                  onClick={() => onNavigate(a.module, a.focus)}
                >
                  Abrir
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
