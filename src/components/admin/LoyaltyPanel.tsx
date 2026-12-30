import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { formatBRL } from "@/data/products";
import {
  deleteLoyaltyCampaign,
  deleteLoyaltyReward,
  deleteLoyaltyTier,
  getLoyaltyAdminData,
  getLoyaltyReportsAdmin,
  listLoyaltyRedemptionsAdmin,
  listRecurrencesAdmin,
  runSubscriptionScheduler,
  saveLoyaltyCampaign,
  saveLoyaltyReward,
  saveLoyaltySettings,
  saveLoyaltyTier,
  type LoyaltyCampaignRow,
  type LoyaltyRewardRow,
  type LoyaltyTierRow,
} from "@/lib/loyalty-admin.functions";
import { AdminCard, AdminEmpty, AdminError, AdminLoading, ConfirmDialog } from "./admin-ui";

/**
 * Painel Fidelidade e recorrências (Fase 32) — módulo
 * `fidelidade-recorrencias` do /admin.
 *
 * Tudo vem das server functions de `@/lib/loyalty-admin.functions`
 * (requireSupabaseAuth + has_role(admin), RLS reforça): regras de
 * acúmulo/resgate/validade, níveis Bronze–Diamante (sem benefício
 * fictício: benefício só existe se a loja cadastrar um real), recompensas,
 * campanhas de pontos, recorrências/propostas e resgates (leitura),
 * relatórios reais das RPCs e execução manual do scheduler.
 *
 * Recorrência gera PROPOSTA para o cliente confirmar — nunca pedido nem
 * cobrança automática. O status do pg_cron nunca é presumido: sem campo
 * no relatório, a tela diz "não confirmado" e oferece a execução manual.
 * Sem a migration da Fase 32, o servidor devolve o erro real e nada é
 * simulado.
 */

const input = "w-full rounded-md border border-input bg-background px-3 py-2 text-sm";
const btn =
  "rounded-md bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-50";
const btn2 =
  "inline-flex min-h-9 items-center gap-1 rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50";
const label = "block text-sm font-medium";
const hint = "mt-1 text-xs text-muted-foreground";

const errText = (e: unknown) =>
  e instanceof Error ? e.message : "Algo deu errado. Tente de novo.";

const fmtDate = (v: string | null | undefined) => {
  if (!v) return "—";
  const d = new Date(v.length === 10 ? `${v}T12:00:00` : v);
  return Number.isNaN(d.getTime()) ? v : d.toLocaleString("pt-BR");
};
const toLocalInput = (v: string | null | undefined) => {
  if (!v) return "";
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const fromLocalInput = (v: string) => (v ? new Date(v).toISOString() : null);
const parseNum = (v: string) => Number(v.replace(",", "."));
const centsToInput = (cents: number | null | undefined) =>
  cents == null ? "" : (cents / 100).toFixed(2).replace(".", ",");
const inputToCents = (v: string) => (v.trim() === "" ? null : Math.round(parseNum(v) * 100));

const SUB_STATUS: Record<string, string> = {
  active: "Ativa",
  paused: "Pausada",
  cancelled: "Cancelada",
};
const OCC_STATUS: Record<string, string> = {
  proposed: "Proposta aguardando cliente",
  accepted: "Aceita pelo cliente",
  skipped: "Pulada pelo cliente",
  cancelled: "Cancelada",
  expired: "Expirada sem resposta",
  converted: "Virou pedido",
};
const REDEMPTION_STATUS: Record<string, string> = {
  reserved: "Reservado",
  confirmed: "Confirmado",
  released: "Liberado (cancelamento)",
  cancelled: "Cancelado",
};
const REWARD_TYPE: Record<string, string> = {
  discount: "Desconto em reais",
  free_shipping: "Entrega grátis",
};
const CAMPAIGN_TYPE: Record<string, string> = {
  points_multiplier: "Pontos multiplicados",
  bonus_points: "Pontos extras por pedido",
};

type Section =
  "relatorios" | "regras" | "niveis" | "recompensas" | "campanhas" | "recorrencias" | "resgates";
const SECTIONS: [Section, string][] = [
  ["relatorios", "Relatórios"],
  ["regras", "Regras"],
  ["niveis", "Níveis"],
  ["recompensas", "Recompensas"],
  ["campanhas", "Campanhas"],
  ["recorrencias", "Recorrências e propostas"],
  ["resgates", "Resgates"],
];

export function LoyaltyPanel() {
  const [section, setSection] = useState<Section>("relatorios");
  const [notice, setNotice] = useState<string | null>(null);
  const getData = useServerFn(getLoyaltyAdminData);
  const data = useQuery({
    queryKey: ["admin", "loyalty", "data"],
    queryFn: () => getData({ data: {} }),
  });

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold">Fidelidade e recorrências</h2>
        <p className="text-sm text-muted-foreground">
          Pontos só nascem de pedido confirmado e resgate só vale dentro das regras abaixo.
          Recorrência gera proposta para o cliente confirmar — nunca pedido nem cobrança automática.
        </p>
      </div>

      <div className="flex flex-wrap gap-2" role="tablist" aria-label="Seções de fidelidade">
        {SECTIONS.map(([key, text]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={section === key}
            className={section === key ? btn : btn2}
            onClick={() => setSection(key)}
          >
            {text}
          </button>
        ))}
      </div>

      {notice && (
        <p role="status" className="rounded-md border border-border bg-muted px-3 py-2 text-sm">
          {notice}
        </p>
      )}

      {data.isLoading ? (
        <AdminLoading label="Carregando fidelidade…" />
      ) : data.isError ? (
        <AdminError message={errText(data.error)} onRetry={() => void data.refetch()} />
      ) : data.data ? (
        <>
          {section === "relatorios" && <ReportsSection onNotice={setNotice} />}
          {section === "regras" && (
            <SettingsSection settings={data.data.settings} onNotice={setNotice} />
          )}
          {section === "niveis" && <TiersSection tiers={data.data.tiers} onNotice={setNotice} />}
          {section === "recompensas" && (
            <RewardsSection rewards={data.data.rewards} onNotice={setNotice} />
          )}
          {section === "campanhas" && (
            <CampaignsSection campaigns={data.data.campaigns} onNotice={setNotice} />
          )}
          {section === "recorrencias" && <RecurrencesSection onNotice={setNotice} />}
          {section === "resgates" && <RedemptionsSection />}
        </>
      ) : null}
    </div>
  );
}

function useInvalidate() {
  const qc = useQueryClient();
  return () => void qc.invalidateQueries({ queryKey: ["admin", "loyalty"] });
}

// ---------------------------------------------------------------------------
// Relatórios reais + status honesto do scheduler
// ---------------------------------------------------------------------------

const REPORT_LABELS: Record<string, string> = {
  total_points_issued: "Pontos emitidos",
  points_issued: "Pontos emitidos",
  points_confirmed: "Pontos confirmados",
  points_pending: "Pontos pendentes",
  points_redeemed: "Pontos resgatados",
  points_expired: "Pontos expirados",
  outstanding_points: "Pontos em aberto (saldo dos clientes)",
  outstanding_balance: "Pontos em aberto (saldo dos clientes)",
  active_customers: "Clientes com pontos",
  customers_with_balance: "Clientes com saldo",
  redemptions_count: "Resgates",
  redemptions_total_cents: "Desconto concedido em resgates",
  discount_cents: "Desconto concedido",
  active_subscriptions: "Recorrências ativas",
  paused_subscriptions: "Recorrências pausadas",
  cancelled_subscriptions: "Recorrências canceladas",
  subscriptions_active: "Recorrências ativas",
  subscriptions_paused: "Recorrências pausadas",
  subscriptions_cancelled: "Recorrências canceladas",
  proposals_pending: "Propostas aguardando cliente",
  proposals_accepted: "Propostas aceitas",
  proposals_expired: "Propostas expiradas",
  due_next_7_days: "Vencendo nos próximos 7 dias",
  due_today: "Vencendo hoje",
  overdue: "Vencidas sem proposta",
};

function reportEntries(report: Record<string, unknown> | null) {
  if (!report) return [];
  return Object.entries(report).filter(
    ([, v]) => v == null || ["number", "string", "boolean"].includes(typeof v),
  );
}

function formatReportValue(key: string, value: unknown): string {
  if (value == null) return "—";
  if (typeof value === "boolean") return value ? "Sim" : "Não";
  if (typeof value === "number") {
    if (key.endsWith("_cents")) return formatBRL(value / 100);
    return value.toLocaleString("pt-BR");
  }
  return String(value);
}

/** Status do pg_cron só se o relatório informar; senão, não confirmado. */
function schedulerStatusText(report: Record<string, unknown> | null): string {
  if (report) {
    const enabled =
      report["scheduler_enabled"] ?? report["pg_cron_active"] ?? report["cron_active"];
    const status = report["scheduler_status"] ?? report["cron_status"];
    if (typeof enabled === "boolean") {
      return enabled
        ? "Agendamento automático (pg_cron) ativo, segundo o relatório do banco."
        : "Agendamento automático (pg_cron) desativado neste ambiente, segundo o relatório do banco. Use a execução manual.";
    }
    if (typeof status === "string" && status.trim() !== "") {
      return `Status do agendamento informado pelo banco: ${status}.`;
    }
  }
  return "Status do agendamento automático (pg_cron) não confirmado neste ambiente — ele pode estar desativado. As propostas vencidas podem ser geradas agora pela execução manual.";
}

function ReportCard({ title, report }: { title: string; report: Record<string, unknown> | null }) {
  const entries = reportEntries(report);
  return (
    <AdminCard title={title}>
      {!report ? (
        <p className="text-sm text-muted-foreground">
          Relatório indisponível neste ambiente (RPC da Fase 32 ainda não aplicada). Nenhum número é
          estimado aqui.
        </p>
      ) : entries.length === 0 ? (
        <p className="text-sm text-muted-foreground">O relatório não retornou indicadores.</p>
      ) : (
        <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {entries.map(([key, value]) => (
            <div key={key} className="rounded-md border border-border p-3">
              <dt className="text-xs text-muted-foreground">
                {REPORT_LABELS[key] ?? key.replaceAll("_", " ")}
              </dt>
              <dd className="mt-1 text-lg font-semibold">{formatReportValue(key, value)}</dd>
            </div>
          ))}
        </dl>
      )}
    </AdminCard>
  );
}

function ReportsSection({ onNotice }: { onNotice: (m: string) => void }) {
  const getReports = useServerFn(getLoyaltyReportsAdmin);
  const reports = useQuery({
    queryKey: ["admin", "loyalty", "reports"],
    queryFn: () => getReports({ data: {} }),
  });
  if (reports.isLoading) return <AdminLoading label="Gerando relatórios…" />;
  if (reports.isError)
    return <AdminError message={errText(reports.error)} onRetry={() => void reports.refetch()} />;
  return (
    <div className="space-y-4">
      <ReportCard title="Fidelidade" report={reports.data?.loyalty_report ?? null} />
      <ReportCard title="Recorrências" report={reports.data?.recurrence_report ?? null} />
      <SchedulerCard
        statusText={schedulerStatusText(reports.data?.recurrence_report ?? null)}
        onNotice={onNotice}
      />
    </div>
  );
}

function SchedulerCard({
  statusText,
  onNotice,
}: {
  statusText: string;
  onNotice: (m: string) => void;
}) {
  const run = useServerFn(runSubscriptionScheduler);
  const invalidate = useInvalidate();
  const [last, setLast] = useState<{ ranAt: string; result: unknown } | null>(null);
  const mutation = useMutation({
    mutationFn: () => run({ data: {} }),
    onSuccess: (res) => {
      setLast({ ranAt: res.ran_at, result: res.result });
      invalidate();
      onNotice("Processamento de recorrências vencidas executado. Confira o resultado abaixo.");
    },
  });
  return (
    <AdminCard
      title="Processamento de recorrências vencidas"
      description="Gera as propostas vencidas para os clientes confirmarem. Não cria pedido e não cobra ninguém; repetir é seguro (o banco não duplica proposta)."
    >
      <p className="text-sm text-muted-foreground">{statusText}</p>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button
          type="button"
          className={btn}
          disabled={mutation.isPending}
          onClick={() => mutation.mutate()}
        >
          {mutation.isPending ? "Executando…" : "Executar agora"}
        </button>
        {mutation.isError && (
          <p role="alert" className="text-sm text-destructive">
            {errText(mutation.error)}
          </p>
        )}
      </div>
      {last && (
        <div className="mt-3 rounded-md border border-border p-3 text-sm">
          <p className="font-medium">Última execução manual: {fmtDate(last.ranAt)}</p>
          {last.result && typeof last.result === "object" ? (
            <dl className="mt-2 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {reportEntries(last.result as Record<string, unknown>).map(([key, value]) => (
                <div key={key}>
                  <dt className="text-xs text-muted-foreground">
                    {REPORT_LABELS[key] ?? key.replaceAll("_", " ")}
                  </dt>
                  <dd className="font-semibold">{formatReportValue(key, value)}</dd>
                </div>
              ))}
            </dl>
          ) : (
            <p className="mt-1 text-muted-foreground">
              O banco executou sem retornar contadores ({String(last.result ?? "sem retorno")}).
            </p>
          )}
        </div>
      )}
    </AdminCard>
  );
}

// ---------------------------------------------------------------------------
// Regras de acúmulo / resgate / validade (loyalty_settings singleton)
// ---------------------------------------------------------------------------

type Settings = {
  enabled: boolean;
  points_per_real: number;
  points_per_real_redeemed: number;
  min_redeem_points: number;
  max_redeem_share_of_order: number;
  expiration_months: number;
  redemption_enabled: boolean;
} | null;

function SettingsSection({
  settings,
  onNotice,
}: {
  settings: Settings;
  onNotice: (m: string) => void;
}) {
  const save = useServerFn(saveLoyaltySettings);
  const invalidate = useInvalidate();
  const [form, setForm] = useState({
    enabled: true,
    pointsPerReal: "1",
    pointsPerRealRedeemed: "20",
    minRedeemPoints: "500",
    maxRedeemPercent: "20",
    expirationMonths: "12",
    redemptionEnabled: false,
  });
  useEffect(() => {
    if (!settings) return;
    setForm({
      enabled: settings.enabled,
      pointsPerReal: String(settings.points_per_real).replace(".", ","),
      pointsPerRealRedeemed: String(settings.points_per_real_redeemed),
      minRedeemPoints: String(settings.min_redeem_points),
      maxRedeemPercent: String(Math.round(settings.max_redeem_share_of_order * 100)),
      expirationMonths: String(settings.expiration_months),
      redemptionEnabled: settings.redemption_enabled,
    });
  }, [settings]);

  const mutation = useMutation({
    mutationFn: () =>
      save({
        data: {
          enabled: form.enabled,
          points_per_real: parseNum(form.pointsPerReal),
          points_per_real_redeemed: Math.trunc(parseNum(form.pointsPerRealRedeemed)),
          min_redeem_points: Math.trunc(parseNum(form.minRedeemPoints)),
          max_redeem_share_of_order: parseNum(form.maxRedeemPercent) / 100,
          expiration_months: Math.trunc(parseNum(form.expirationMonths)),
          redemption_enabled: form.redemptionEnabled,
        },
      }),
    onSuccess: () => {
      invalidate();
      onNotice("Regras de fidelidade salvas.");
    },
  });

  const field = (
    key: keyof typeof form,
    text: string,
    help: string,
    inputMode: "decimal" | "numeric" = "numeric",
  ) => (
    <div>
      <label className={label} htmlFor={`loyalty-${key}`}>
        {text}
      </label>
      <input
        id={`loyalty-${key}`}
        className={input}
        inputMode={inputMode}
        value={String(form[key])}
        onChange={(e) => setForm((f) => ({ ...f, [key]: e.target.value }))}
      />
      <p className={hint}>{help}</p>
    </div>
  );

  return (
    <AdminCard
      title="Regras do programa"
      description={
        settings
          ? "Estas regras valem para acúmulo, resgate e validade em toda a loja."
          : "Ainda não há linha de regras no banco; salvar cria a configuração única (singleton) com os valores abaixo."
      }
    >
      <form
        className="grid gap-4 sm:grid-cols-2"
        onSubmit={(e) => {
          e.preventDefault();
          mutation.mutate();
        }}
      >
        {field(
          "pointsPerReal",
          "Pontos por R$ 1,00 (acúmulo)",
          "Sobre o subtotal do pedido confirmado; frete não conta.",
          "decimal",
        )}
        {field(
          "pointsPerRealRedeemed",
          "Pontos que valem R$ 1,00 (resgate)",
          "Ex.: 20 pontos = R$ 1,00 de desconto.",
        )}
        {field(
          "minRedeemPoints",
          "Saldo mínimo para resgatar (pontos)",
          "Abaixo disso o cliente acumula, mas não resgata.",
        )}
        {field(
          "maxRedeemPercent",
          "Teto do resgate (% do subtotal)",
          "Ex.: 20 = pontos pagam no máximo 20% do subtotal.",
        )}
        {field(
          "expirationMonths",
          "Validade dos pontos (meses)",
          "Pontos confirmados expiram após esse prazo; resgate consome os mais antigos.",
        )}
        <div className="space-y-3">
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={form.enabled}
              onChange={(e) => setForm((f) => ({ ...f, enabled: e.target.checked }))}
            />
            Programa de fidelidade ativo (acúmulo)
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={form.redemptionEnabled}
              onChange={(e) => setForm((f) => ({ ...f, redemptionEnabled: e.target.checked }))}
            />
            Resgate como desconto no pedido liberado
          </label>
          <p className={hint}>
            Com o resgate desligado, o cliente vê saldo e simulação, mas nenhum desconto é aplicado
            no fechamento.
          </p>
        </div>
        <div className="sm:col-span-2">
          <button type="submit" className={btn} disabled={mutation.isPending}>
            {mutation.isPending ? "Salvando…" : "Salvar regras"}
          </button>
          {mutation.isError && (
            <p role="alert" className="mt-2 text-sm text-destructive">
              {errText(mutation.error)}
            </p>
          )}
        </div>
      </form>
    </AdminCard>
  );
}

// ---------------------------------------------------------------------------
// Níveis / recompensas / campanhas (CRUD com confirmação de exclusão)
// ---------------------------------------------------------------------------

function DeleteButton({ name, onDelete }: { name: string; onDelete: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <button type="button" className={btn2} onClick={() => setOpen(true)}>
        Excluir
      </button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={`Excluir “${name}”?`}
        description={
          error ??
          "Se já houver uso registrado, o banco bloqueia a exclusão — nesse caso, desative em vez de excluir."
        }
        confirmLabel="Excluir"
        onConfirm={async () => {
          try {
            await onDelete();
          } catch (e) {
            setError(errText(e));
            throw e;
          }
        }}
      />
    </>
  );
}

function TiersSection({
  tiers,
  onNotice,
}: {
  tiers: LoyaltyTierRow[];
  onNotice: (m: string) => void;
}) {
  const save = useServerFn(saveLoyaltyTier);
  const remove = useServerFn(deleteLoyaltyTier);
  const invalidate = useInvalidate();
  const empty = {
    id: undefined as string | undefined,
    name: "",
    minPoints: "0",
    sortOrder: "0",
    active: true,
    benefit: "",
  };
  const [form, setForm] = useState(empty);
  const mutation = useMutation({
    mutationFn: () =>
      save({
        data: {
          ...(form.id ? { id: form.id } : {}),
          name: form.name,
          min_points: Math.trunc(parseNum(form.minPoints)),
          sort_order: Math.trunc(parseNum(form.sortOrder)),
          active: form.active,
          benefit_description: form.benefit.trim() ? form.benefit.trim() : null,
        },
      }),
    onSuccess: () => {
      invalidate();
      setForm(empty);
      onNotice("Nível salvo.");
    },
  });
  const ordered = useMemo(() => [...tiers].sort((a, b) => a.min_points - b.min_points), [tiers]);
  return (
    <div className="space-y-4">
      <AdminCard
        title="Níveis (Bronze, Prata, Ouro, Diamante)"
        description="O nível é o limiar de pontos acumulados. Ele não cria desconto sozinho: benefício só existe se a loja cadastrar um que realmente cumpre — nada de benefício fictício."
      >
        {ordered.length === 0 ? (
          <AdminEmpty
            title="Nenhum nível cadastrado"
            description="Cadastre Bronze, Prata, Ouro e Diamante com os limiares da loja."
          />
        ) : (
          <ul className="divide-y divide-border">
            {ordered.map((tier) => (
              <li key={tier.id} className="flex flex-wrap items-center gap-3 py-3">
                <div className="min-w-0 flex-1">
                  <p className="font-medium">
                    {tier.name}{" "}
                    <span className="text-sm text-muted-foreground">
                      a partir de {tier.min_points.toLocaleString("pt-BR")} pontos
                      {tier.active ? "" : " · inativo"}
                    </span>
                  </p>
                  <p className="text-sm text-muted-foreground">
                    {tier.benefit_description ?? "Sem benefício cadastrado."}
                  </p>
                </div>
                <button
                  type="button"
                  className={btn2}
                  onClick={() =>
                    setForm({
                      id: tier.id,
                      name: tier.name,
                      minPoints: String(tier.min_points),
                      sortOrder: String(tier.sort_order),
                      active: tier.active,
                      benefit: tier.benefit_description ?? "",
                    })
                  }
                >
                  Editar
                </button>
                <DeleteButton
                  name={tier.name}
                  onDelete={async () => {
                    await remove({ data: { id: tier.id } });
                    invalidate();
                    onNotice("Nível excluído.");
                  }}
                />
              </li>
            ))}
          </ul>
        )}
      </AdminCard>
      <AdminCard title={form.id ? "Editar nível" : "Novo nível"}>
        <form
          className="grid gap-4 sm:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            mutation.mutate();
          }}
        >
          <div>
            <label className={label} htmlFor="tier-name">
              Nome
            </label>
            <input
              id="tier-name"
              className={input}
              value={form.name}
              placeholder="Bronze, Prata, Ouro ou Diamante"
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
          </div>
          <div>
            <label className={label} htmlFor="tier-min">
              Pontos acumulados mínimos
            </label>
            <input
              id="tier-min"
              className={input}
              inputMode="numeric"
              value={form.minPoints}
              onChange={(e) => setForm({ ...form, minPoints: e.target.value })}
            />
          </div>
          <div>
            <label className={label} htmlFor="tier-sort">
              Ordem
            </label>
            <input
              id="tier-sort"
              className={input}
              inputMode="numeric"
              value={form.sortOrder}
              onChange={(e) => setForm({ ...form, sortOrder: e.target.value })}
            />
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={form.active}
              onChange={(e) => setForm({ ...form, active: e.target.checked })}
            />
            Nível ativo
          </label>
          <div className="sm:col-span-2">
            <label className={label} htmlFor="tier-benefit">
              Benefício real (opcional)
            </label>
            <input
              id="tier-benefit"
              className={input}
              value={form.benefit}
              placeholder="Só preencha com benefício que a loja cumpre de verdade"
              onChange={(e) => setForm({ ...form, benefit: e.target.value })}
            />
            <p className={hint}>Vazio = nível apenas classifica o cliente, sem promessa.</p>
          </div>
          <div className="flex gap-2 sm:col-span-2">
            <button type="submit" className={btn} disabled={mutation.isPending}>
              {mutation.isPending ? "Salvando…" : "Salvar nível"}
            </button>
            {form.id && (
              <button type="button" className={btn2} onClick={() => setForm(empty)}>
                Cancelar edição
              </button>
            )}
          </div>
          {mutation.isError && (
            <p role="alert" className="text-sm text-destructive sm:col-span-2">
              {errText(mutation.error)}
            </p>
          )}
        </form>
      </AdminCard>
    </div>
  );
}

function RewardsSection({
  rewards,
  onNotice,
}: {
  rewards: LoyaltyRewardRow[];
  onNotice: (m: string) => void;
}) {
  const save = useServerFn(saveLoyaltyReward);
  const remove = useServerFn(deleteLoyaltyReward);
  const invalidate = useInvalidate();
  const empty = {
    id: undefined as string | undefined,
    name: "",
    description: "",
    pointsCost: "500",
    rewardType: "discount",
    discount: "",
    productId: "",
    usageLimit: "",
    sortOrder: "0",
    active: true,
    startsAt: "",
    endsAt: "",
  };
  const [form, setForm] = useState(empty);
  const mutation = useMutation({
    mutationFn: () =>
      save({
        data: {
          ...(form.id ? { id: form.id } : {}),
          name: form.name,
          description: form.description.trim() ? form.description.trim() : null,
          points_cost: Math.trunc(parseNum(form.pointsCost)),
          reward_type: form.rewardType as "discount" | "free_shipping",
          discount_cents: form.rewardType === "discount" ? inputToCents(form.discount) : null,
          product_id: form.rewardType === "product" ? form.productId.trim() || null : null,
          usage_limit_total: form.usageLimit.trim() ? Math.trunc(parseNum(form.usageLimit)) : null,
          sort_order: Math.trunc(parseNum(form.sortOrder)),
          active: form.active,
          starts_at: fromLocalInput(form.startsAt),
          ends_at: fromLocalInput(form.endsAt),
        },
      }),
    onSuccess: () => {
      invalidate();
      setForm(empty);
      onNotice("Recompensa salva.");
    },
  });
  return (
    <div className="space-y-4">
      <AdminCard
        title="Recompensas resgatáveis"
        description="O cliente troca pontos por estas recompensas dentro das regras do programa."
      >
        {rewards.length === 0 ? (
          <AdminEmpty title="Nenhuma recompensa cadastrada" />
        ) : (
          <ul className="divide-y divide-border">
            {rewards.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center gap-3 py-3">
                <div className="min-w-0 flex-1">
                  <p className="font-medium">
                    {r.name}{" "}
                    <span className="text-sm text-muted-foreground">
                      {r.points_cost.toLocaleString("pt-BR")} pontos ·{" "}
                      {REWARD_TYPE[r.reward_type] ?? r.reward_type}
                      {r.discount_cents != null ? ` · ${formatBRL(r.discount_cents / 100)}` : ""}
                      {r.active ? "" : " · inativa"}
                    </span>
                  </p>
                  {r.description && (
                    <p className="text-sm text-muted-foreground">{r.description}</p>
                  )}
                  {(r.starts_at || r.ends_at) && (
                    <p className="text-xs text-muted-foreground">
                      {fmtDate(r.starts_at)} até {fmtDate(r.ends_at)}
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  className={btn2}
                  onClick={() =>
                    setForm({
                      id: r.id,
                      name: r.name,
                      description: r.description ?? "",
                      pointsCost: String(r.points_cost),
                      rewardType: r.reward_type,
                      discount: centsToInput(r.discount_cents),
                      productId: r.product_id ?? "",
                      usageLimit: r.usage_limit_total == null ? "" : String(r.usage_limit_total),
                      sortOrder: String(r.sort_order),
                      active: r.active,
                      startsAt: toLocalInput(r.starts_at),
                      endsAt: toLocalInput(r.ends_at),
                    })
                  }
                >
                  Editar
                </button>
                <DeleteButton
                  name={r.name}
                  onDelete={async () => {
                    await remove({ data: { id: r.id } });
                    invalidate();
                    onNotice("Recompensa excluída.");
                  }}
                />
              </li>
            ))}
          </ul>
        )}
      </AdminCard>
      <AdminCard title={form.id ? "Editar recompensa" : "Nova recompensa"}>
        <form
          className="grid gap-4 sm:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            mutation.mutate();
          }}
        >
          <div>
            <label className={label} htmlFor="reward-name">
              Nome
            </label>
            <input
              id="reward-name"
              className={input}
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
          </div>
          <div>
            <label className={label} htmlFor="reward-type">
              Tipo
            </label>
            <select
              id="reward-type"
              className={input}
              value={form.rewardType}
              onChange={(e) => setForm({ ...form, rewardType: e.target.value })}
            >
              {Object.entries(REWARD_TYPE).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className={label} htmlFor="reward-cost">
              Custo em pontos
            </label>
            <input
              id="reward-cost"
              className={input}
              inputMode="numeric"
              value={form.pointsCost}
              onChange={(e) => setForm({ ...form, pointsCost: e.target.value })}
            />
          </div>
          {form.rewardType === "discount" && (
            <div>
              <label className={label} htmlFor="reward-discount">
                Desconto (R$)
              </label>
              <input
                id="reward-discount"
                className={input}
                inputMode="decimal"
                value={form.discount}
                placeholder="10,00"
                onChange={(e) => setForm({ ...form, discount: e.target.value })}
              />
            </div>
          )}
          {form.rewardType === "product" && (
            <div>
              <label className={label} htmlFor="reward-product">
                ID do produto
              </label>
              <input
                id="reward-product"
                className={input}
                value={form.productId}
                onChange={(e) => setForm({ ...form, productId: e.target.value })}
              />
            </div>
          )}
          <div>
            <label className={label} htmlFor="reward-limit">
              Limite total de resgates (opcional)
            </label>
            <input
              id="reward-limit"
              className={input}
              inputMode="numeric"
              value={form.usageLimit}
              onChange={(e) => setForm({ ...form, usageLimit: e.target.value })}
            />
          </div>
          <div>
            <label className={label} htmlFor="reward-sort">
              Ordem
            </label>
            <input
              id="reward-sort"
              className={input}
              inputMode="numeric"
              value={form.sortOrder}
              onChange={(e) => setForm({ ...form, sortOrder: e.target.value })}
            />
          </div>
          <div>
            <label className={label} htmlFor="reward-starts">
              Início (opcional)
            </label>
            <input
              id="reward-starts"
              type="datetime-local"
              className={input}
              value={form.startsAt}
              onChange={(e) => setForm({ ...form, startsAt: e.target.value })}
            />
          </div>
          <div>
            <label className={label} htmlFor="reward-ends">
              Fim (opcional)
            </label>
            <input
              id="reward-ends"
              type="datetime-local"
              className={input}
              value={form.endsAt}
              onChange={(e) => setForm({ ...form, endsAt: e.target.value })}
            />
          </div>
          <div className="sm:col-span-2">
            <label className={label} htmlFor="reward-desc">
              Descrição (opcional)
            </label>
            <input
              id="reward-desc"
              className={input}
              value={form.description}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
            />
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={form.active}
              onChange={(e) => setForm({ ...form, active: e.target.checked })}
            />
            Recompensa ativa
          </label>
          <div className="flex gap-2 sm:col-span-2">
            <button type="submit" className={btn} disabled={mutation.isPending}>
              {mutation.isPending ? "Salvando…" : "Salvar recompensa"}
            </button>
            {form.id && (
              <button type="button" className={btn2} onClick={() => setForm(empty)}>
                Cancelar edição
              </button>
            )}
          </div>
          {mutation.isError && (
            <p role="alert" className="text-sm text-destructive sm:col-span-2">
              {errText(mutation.error)}
            </p>
          )}
        </form>
      </AdminCard>
    </div>
  );
}

function CampaignsSection({
  campaigns,
  onNotice,
}: {
  campaigns: LoyaltyCampaignRow[];
  onNotice: (m: string) => void;
}) {
  const save = useServerFn(saveLoyaltyCampaign);
  const remove = useServerFn(deleteLoyaltyCampaign);
  const invalidate = useInvalidate();
  const empty = {
    id: undefined as string | undefined,
    name: "",
    description: "",
    campaignType: "points_multiplier",
    multiplier: "2",
    bonusPoints: "",
    minSubtotal: "",
    active: true,
    startsAt: "",
    endsAt: "",
  };
  const [form, setForm] = useState(empty);
  const mutation = useMutation({
    mutationFn: () =>
      save({
        data: {
          ...(form.id ? { id: form.id } : {}),
          name: form.name,
          description: form.description.trim() ? form.description.trim() : null,
          campaign_type: form.campaignType as "points_multiplier" | "bonus_points",
          multiplier: form.campaignType === "points_multiplier" ? parseNum(form.multiplier) : null,
          bonus_points:
            form.campaignType === "bonus_points" ? Math.trunc(parseNum(form.bonusPoints)) : null,
          min_subtotal_cents: inputToCents(form.minSubtotal),
          active: form.active,
          starts_at: fromLocalInput(form.startsAt),
          ends_at: fromLocalInput(form.endsAt),
        },
      }),
    onSuccess: () => {
      invalidate();
      setForm(empty);
      onNotice("Campanha salva.");
    },
  });
  return (
    <div className="space-y-4">
      <AdminCard
        title="Campanhas de pontos"
        description="Campanha ativa dentro da janela altera o acúmulo de pedidos confirmados. Fora da janela, não vale."
      >
        {campaigns.length === 0 ? (
          <AdminEmpty title="Nenhuma campanha cadastrada" />
        ) : (
          <ul className="divide-y divide-border">
            {campaigns.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center gap-3 py-3">
                <div className="min-w-0 flex-1">
                  <p className="font-medium">
                    {c.name}{" "}
                    <span className="text-sm text-muted-foreground">
                      {CAMPAIGN_TYPE[c.campaign_type] ?? c.campaign_type}
                      {c.multiplier != null ? ` · ${c.multiplier}×` : ""}
                      {c.bonus_points != null ? ` · +${c.bonus_points} pontos` : ""}
                      {c.active ? "" : " · inativa"}
                    </span>
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {fmtDate(c.starts_at)} até {fmtDate(c.ends_at)}
                    {c.min_subtotal_cents != null
                      ? ` · subtotal mínimo ${formatBRL(c.min_subtotal_cents / 100)}`
                      : ""}
                  </p>
                </div>
                <button
                  type="button"
                  className={btn2}
                  onClick={() =>
                    setForm({
                      id: c.id,
                      name: c.name,
                      description: c.description ?? "",
                      campaignType: c.campaign_type,
                      multiplier:
                        c.multiplier == null ? "2" : String(c.multiplier).replace(".", ","),
                      bonusPoints: c.bonus_points == null ? "" : String(c.bonus_points),
                      minSubtotal: centsToInput(c.min_subtotal_cents),
                      active: c.active,
                      startsAt: toLocalInput(c.starts_at),
                      endsAt: toLocalInput(c.ends_at),
                    })
                  }
                >
                  Editar
                </button>
                <DeleteButton
                  name={c.name}
                  onDelete={async () => {
                    await remove({ data: { id: c.id } });
                    invalidate();
                    onNotice("Campanha excluída.");
                  }}
                />
              </li>
            ))}
          </ul>
        )}
      </AdminCard>
      <AdminCard title={form.id ? "Editar campanha" : "Nova campanha"}>
        <form
          className="grid gap-4 sm:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            mutation.mutate();
          }}
        >
          <div>
            <label className={label} htmlFor="campaign-name">
              Nome
            </label>
            <input
              id="campaign-name"
              className={input}
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
          </div>
          <div>
            <label className={label} htmlFor="campaign-type">
              Tipo
            </label>
            <select
              id="campaign-type"
              className={input}
              value={form.campaignType}
              onChange={(e) => setForm({ ...form, campaignType: e.target.value })}
            >
              {Object.entries(CAMPAIGN_TYPE).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </div>
          {form.campaignType === "points_multiplier" ? (
            <div>
              <label className={label} htmlFor="campaign-multiplier">
                Multiplicador (ex.: 2 = dobro)
              </label>
              <input
                id="campaign-multiplier"
                className={input}
                inputMode="decimal"
                value={form.multiplier}
                onChange={(e) => setForm({ ...form, multiplier: e.target.value })}
              />
            </div>
          ) : (
            <div>
              <label className={label} htmlFor="campaign-bonus">
                Pontos extras por pedido confirmado
              </label>
              <input
                id="campaign-bonus"
                className={input}
                inputMode="numeric"
                value={form.bonusPoints}
                onChange={(e) => setForm({ ...form, bonusPoints: e.target.value })}
              />
            </div>
          )}
          <div>
            <label className={label} htmlFor="campaign-min">
              Subtotal mínimo (R$, opcional)
            </label>
            <input
              id="campaign-min"
              className={input}
              inputMode="decimal"
              value={form.minSubtotal}
              placeholder="50,00"
              onChange={(e) => setForm({ ...form, minSubtotal: e.target.value })}
            />
          </div>
          <div>
            <label className={label} htmlFor="campaign-starts">
              Início (opcional)
            </label>
            <input
              id="campaign-starts"
              type="datetime-local"
              className={input}
              value={form.startsAt}
              onChange={(e) => setForm({ ...form, startsAt: e.target.value })}
            />
          </div>
          <div>
            <label className={label} htmlFor="campaign-ends">
              Fim (opcional)
            </label>
            <input
              id="campaign-ends"
              type="datetime-local"
              className={input}
              value={form.endsAt}
              onChange={(e) => setForm({ ...form, endsAt: e.target.value })}
            />
          </div>
          <div className="sm:col-span-2">
            <label className={label} htmlFor="campaign-desc">
              Descrição (opcional)
            </label>
            <input
              id="campaign-desc"
              className={input}
              value={form.description}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
            />
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={form.active}
              onChange={(e) => setForm({ ...form, active: e.target.checked })}
            />
            Campanha ativa
          </label>
          <div className="flex gap-2 sm:col-span-2">
            <button type="submit" className={btn} disabled={mutation.isPending}>
              {mutation.isPending ? "Salvando…" : "Salvar campanha"}
            </button>
            {form.id && (
              <button type="button" className={btn2} onClick={() => setForm(empty)}>
                Cancelar edição
              </button>
            )}
          </div>
          {mutation.isError && (
            <p role="alert" className="text-sm text-destructive sm:col-span-2">
              {errText(mutation.error)}
            </p>
          )}
        </form>
      </AdminCard>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Recorrências/propostas e resgates (leitura admin)
// ---------------------------------------------------------------------------

function RecurrencesSection({ onNotice }: { onNotice: (m: string) => void }) {
  const list = useServerFn(listRecurrencesAdmin);
  const [status, setStatus] = useState("");
  const query = useQuery({
    queryKey: ["admin", "loyalty", "recurrences", status],
    queryFn: () =>
      list({
        data: status
          ? { status: status as "active" | "paused" | "cancelled", limit: 200 }
          : { limit: 200 },
      }),
  });
  const getReports = useServerFn(getLoyaltyReportsAdmin);
  const reports = useQuery({
    queryKey: ["admin", "loyalty", "reports"],
    queryFn: () => getReports({ data: {} }),
  });
  return (
    <div className="space-y-4">
      <SchedulerCard
        statusText={schedulerStatusText(reports.data?.recurrence_report ?? null)}
        onNotice={onNotice}
      />
      <AdminCard
        title="Recorrências dos clientes"
        description="Leitura da operação: quem pausa, retoma ou cancela é o cliente na conta dele. Cancelada é definitivo."
        actions={
          <select
            aria-label="Filtrar por status"
            className={input}
            value={status}
            onChange={(e) => setStatus(e.target.value)}
          >
            <option value="">Todas</option>
            {Object.entries(SUB_STATUS).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        }
      >
        {query.isLoading ? (
          <AdminLoading label="Carregando recorrências…" />
        ) : query.isError ? (
          <AdminError message={errText(query.error)} onRetry={() => void query.refetch()} />
        ) : !query.data || query.data.subscriptions.length === 0 ? (
          <AdminEmpty
            title="Nenhuma recorrência"
            description="Quando um cliente criar uma compra recorrente, ela aparece aqui."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-border text-muted-foreground">
                  <th scope="col" className="py-2 pr-3 font-medium">
                    Produto
                  </th>
                  <th scope="col" className="py-2 pr-3 font-medium">
                    Qtd.
                  </th>
                  <th scope="col" className="py-2 pr-3 font-medium">
                    Frequência
                  </th>
                  <th scope="col" className="py-2 pr-3 font-medium">
                    Próxima data
                  </th>
                  <th scope="col" className="py-2 font-medium">
                    Status
                  </th>
                </tr>
              </thead>
              <tbody>
                {query.data.subscriptions.map((s) => (
                  <tr key={s.id} className="border-b border-border/60">
                    <td className="py-2 pr-3">{s.product_id}</td>
                    <td className="py-2 pr-3">{s.quantity}</td>
                    <td className="py-2 pr-3">a cada {s.frequency_days} dias</td>
                    <td className="py-2 pr-3">{fmtDate(s.next_date)}</td>
                    <td className="py-2">{SUB_STATUS[s.status] ?? s.status}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </AdminCard>
      <AdminCard
        title="Propostas geradas"
        description="Cada vencimento vira uma proposta; só vira pedido se o cliente confirmar. Sem confirmação, nada é cobrado."
      >
        {query.isLoading ? (
          <AdminLoading label="Carregando propostas…" />
        ) : query.isError ? (
          <AdminError message={errText(query.error)} onRetry={() => void query.refetch()} />
        ) : !query.data || query.data.occurrences.length === 0 ? (
          <AdminEmpty
            title="Nenhuma proposta gerada"
            description="Execute o processamento acima quando houver recorrências vencidas."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-border text-muted-foreground">
                  <th scope="col" className="py-2 pr-3 font-medium">
                    Data prevista
                  </th>
                  <th scope="col" className="py-2 pr-3 font-medium">
                    Status
                  </th>
                  <th scope="col" className="py-2 pr-3 font-medium">
                    Pedido
                  </th>
                  <th scope="col" className="py-2 font-medium">
                    Gerada em
                  </th>
                </tr>
              </thead>
              <tbody>
                {query.data.occurrences.map((o) => (
                  <tr key={o.id} className="border-b border-border/60">
                    <td className="py-2 pr-3">{fmtDate(o.scheduled_for)}</td>
                    <td className="py-2 pr-3">{OCC_STATUS[o.status] ?? o.status}</td>
                    <td className="py-2 pr-3">{o.order_id ?? "—"}</td>
                    <td className="py-2">{fmtDate(o.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </AdminCard>
    </div>
  );
}

function RedemptionsSection() {
  const list = useServerFn(listLoyaltyRedemptionsAdmin);
  const [status, setStatus] = useState("");
  const query = useQuery({
    queryKey: ["admin", "loyalty", "redemptions", status],
    queryFn: () =>
      list({
        data: status
          ? {
              status: status as "reserved" | "confirmed" | "released" | "cancelled",
              limit: 200,
            }
          : { limit: 200 },
      }),
  });
  return (
    <AdminCard
      title="Resgates em pedidos"
      description="Trilha de leitura: o resgate nasce e se resolve no motor do pedido (reserva, confirmação e liberação única no cancelamento). Nada aqui edita saldo."
      actions={
        <select
          aria-label="Filtrar resgates por status"
          className={input}
          value={status}
          onChange={(e) => setStatus(e.target.value)}
        >
          <option value="">Todos</option>
          {Object.entries(REDEMPTION_STATUS).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
      }
    >
      {query.isLoading ? (
        <AdminLoading label="Carregando resgates…" />
      ) : query.isError ? (
        <AdminError message={errText(query.error)} onRetry={() => void query.refetch()} />
      ) : !query.data || query.data.redemptions.length === 0 ? (
        <AdminEmpty title="Nenhum resgate registrado" />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-border text-muted-foreground">
                <th scope="col" className="py-2 pr-3 font-medium">
                  Pedido
                </th>
                <th scope="col" className="py-2 pr-3 font-medium">
                  Pontos
                </th>
                <th scope="col" className="py-2 pr-3 font-medium">
                  Desconto
                </th>
                <th scope="col" className="py-2 pr-3 font-medium">
                  Status
                </th>
                <th scope="col" className="py-2 font-medium">
                  Data
                </th>
              </tr>
            </thead>
            <tbody>
              {query.data.redemptions.map((r) => (
                <tr key={r.id} className="border-b border-border/60">
                  <td className="py-2 pr-3">{r.order_id ?? "—"}</td>
                  <td className="py-2 pr-3">{r.points_redeemed?.toLocaleString("pt-BR") ?? "—"}</td>
                  <td className="py-2 pr-3">
                    {r.discount_cents == null ? "—" : formatBRL(r.discount_cents / 100)}
                  </td>
                  <td className="py-2 pr-3">{REDEMPTION_STATUS[r.status] ?? r.status}</td>
                  <td className="py-2">{fmtDate(r.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </AdminCard>
  );
}
