import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Loading } from "@/components/Loading";
import { AdminCard, AdminEmpty, ConfirmDialog } from "@/components/admin/admin-ui";
import { exportCsv } from "@/lib/admin-export";
import {
  SAAS_FEATURE_KEYS,
  SAAS_FEATURE_LABELS,
  SAAS_LIMIT_KEYS,
  SAAS_LIMIT_LABELS,
  SAAS_ONBOARDING_STEPS,
  SAAS_SUBSCRIPTION_LABELS,
  SAAS_SUBSCRIPTION_STATUSES,
  formatPlanPrice,
  slugifyTenantName,
  type SaasPlan,
  type SaasPlanSlug,
} from "@/lib/saas-core";
import {
  addSaasTenantDomain,
  createSaasSupportGrant,
  createSaasTenant,
  exportSaasTenants,
  getSaasOverview,
  revokeSaasSupportGrant,
  setSaasFeatureFlag,
  setSaasOnboardingStep,
  setSaasTenantActive,
  updateSaasPlanLimits,
  updateSaasSubscription,
  updateSaasTenantBranding,
  updateSaasTenantPlan,
  type SaasTenantView,
} from "@/lib/saas.functions";

/**
 * Painel SaaS / superadmin da plataforma (Fase 39).
 *
 * Só platform admin enxerga dados aqui: o servidor
 * (`saas.functions.ts`) exige `is_platform_admin` em toda chamada —
 * admin de loja recebe a recusa real, sem tela simulada. Preço de
 * plano não é exibido como valor porque não há preço cadastrado
 * ("Preço não definido"); assinatura é só status/período. Nenhuma
 * PII de cliente final aparece: tenant, plano, contagens e domínios.
 * Sem a migration da fase, tenants listam em leitura e as escritas
 * mostram o erro honesto do servidor.
 */

const input = "w-full rounded-md border border-input bg-background px-3 py-2 text-sm";
const btn =
  "rounded-md bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-50";
const btn2 =
  "inline-flex items-center gap-1 rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50";
const label = "mb-1 block text-xs font-semibold text-muted-foreground";

const fmtDate = (value: string | null) => (value ? new Date(value).toLocaleString("pt-BR") : "—");
const toDateInput = (value: string | null) => (value ? value.slice(0, 10) : "");

export function SaasPanel() {
  const queryClient = useQueryClient();
  const overviewFn = useServerFn(getSaasOverview);
  const overview = useQuery({ queryKey: ["saas", "overview"], queryFn: () => overviewFn() });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["saas", "overview"] });
  /** Executa uma escrita; retorna sucesso para limpar/selecionar no form. */
  const run = async (action: () => Promise<unknown>, ok: string): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await action();
      setMessage(ok);
      await invalidate();
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Não foi possível concluir a ação.");
      return false;
    } finally {
      setBusy(false);
    }
  };

  const createFn = useServerFn(createSaasTenant);
  const exportFn = useServerFn(exportSaasTenants);
  const [newName, setNewName] = useState("");
  const [newSlug, setNewSlug] = useState("");
  const [newPlan, setNewPlan] = useState<SaasPlanSlug>("essencial");
  const [newDomain, setNewDomain] = useState("");

  const tenants = useMemo(() => overview.data?.tenants ?? [], [overview.data]);
  const selected = useMemo(
    () => tenants.find((t) => t.storeId === selectedId) ?? tenants[0] ?? null,
    [tenants, selectedId],
  );

  if (overview.isLoading) return <Loading label="Carregando tenants…" />;
  if (overview.isError)
    return (
      <AdminCard title="SaaS — superadmin da plataforma">
        <p role="alert" className="text-sm text-destructive">
          {overview.error instanceof Error
            ? overview.error.message
            : "Não foi possível carregar o painel SaaS."}
        </p>
        <p className="mt-2 text-sm text-muted-foreground">
          Este módulo é do superadmin da plataforma (platform admin). Acesso de administrador da
          loja não abre tenants, planos ou concessões de suporte.
        </p>
      </AdminCard>
    );

  const data = overview.data!;

  return (
    <div className="space-y-6">
      <AdminCard
        title="SaaS — superadmin da plataforma"
        description="Tenants, planos e limites, feature flags, assinatura (só status, sem preço inventado), onboarding, domínios e concessão de suporte com validade."
        actions={
          <button
            type="button"
            className={btn2}
            disabled={busy}
            onClick={() =>
              void run(async () => {
                const { rows } = await exportFn();
                exportCsv("tenants-saas", rows);
              }, "Exportação gerada (sem dados pessoais de clientes).")
            }
          >
            Exportar tenants (CSV)
          </button>
        }
      >
        {!data.migrationApplied && (
          <p role="alert" className="mb-3 rounded-md border border-border bg-muted p-3 text-sm">
            {data.migrationMessage}
          </p>
        )}
        {message && (
          <p role="status" className="mb-3 text-sm font-medium">
            {message}
          </p>
        )}
        {error && (
          <p role="alert" className="mb-3 text-sm text-destructive">
            {error}
          </p>
        )}

        <div className="grid gap-3 md:grid-cols-3">
          {data.plans.map((plan) => (
            <PlanCard
              key={`${plan.slug}-${JSON.stringify(plan.limits)}`}
              plan={plan}
              run={run}
              busy={busy}
              migrationApplied={data.migrationApplied}
            />
          ))}
        </div>
      </AdminCard>

      <AdminCard
        title="Onboarding — novo tenant"
        description="Cria o tenant inativo, em teste, com plano e domínio opcional. Publicação só no go-live do checklist."
      >
        <form
          className="grid gap-3 md:grid-cols-5"
          onSubmit={(event) => {
            event.preventDefault();
            void (async () => {
              let createdId: string | null = null;
              const ok = await run(async () => {
                const created = await createFn({
                  data: {
                    name: newName,
                    slug: newSlug || slugifyTenantName(newName),
                    planSlug: newPlan,
                    ...(newDomain.trim() ? { domain: newDomain.trim() } : {}),
                  },
                });
                createdId = created.storeId;
              }, "Tenant criado (inativo, em teste). Complete o onboarding para publicar.");
              if (ok) {
                setNewName("");
                setNewSlug("");
                setNewDomain("");
                if (createdId) setSelectedId(createdId);
              }
            })();
          }}
        >
          <div>
            <label className={label} htmlFor="saas-new-name">
              Nome do tenant
            </label>
            <input
              id="saas-new-name"
              className={input}
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              required
            />
          </div>
          <div>
            <label className={label} htmlFor="saas-new-slug">
              Slug (subdomínio)
            </label>
            <input
              id="saas-new-slug"
              className={input}
              value={newSlug}
              placeholder={slugifyTenantName(newName) || "mercado-azul"}
              onChange={(e) => setNewSlug(e.target.value)}
            />
          </div>
          <div>
            <label className={label} htmlFor="saas-new-plan">
              Plano
            </label>
            <select
              id="saas-new-plan"
              className={input}
              value={newPlan}
              onChange={(e) => setNewPlan(e.target.value as SaasPlanSlug)}
            >
              {data.plans.map((plan) => (
                <option key={plan.slug} value={plan.slug}>
                  {plan.name}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className={label} htmlFor="saas-new-domain">
              Domínio próprio (opcional)
            </label>
            <input
              id="saas-new-domain"
              className={input}
              value={newDomain}
              placeholder="loja.exemplo.com.br"
              onChange={(e) => setNewDomain(e.target.value)}
            />
          </div>
          <div className="flex items-end">
            <button type="submit" className={btn} disabled={busy || !data.migrationApplied}>
              Criar tenant
            </button>
          </div>
        </form>
      </AdminCard>

      <AdminCard title={`Tenants (${tenants.length})`}>
        {tenants.length === 0 ? (
          <AdminEmpty
            title="Nenhum tenant"
            description="Crie o primeiro tenant no onboarding acima."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-border">
                  <th scope="col" className="p-2">
                    Tenant
                  </th>
                  <th scope="col" className="p-2">
                    Plano
                  </th>
                  <th scope="col" className="p-2">
                    Assinatura
                  </th>
                  <th scope="col" className="p-2">
                    Uso (produtos/pedidos mês)
                  </th>
                  <th scope="col" className="p-2">
                    Onboarding
                  </th>
                  <th scope="col" className="p-2">
                    Estado
                  </th>
                  <th scope="col" className="p-2">
                    Ação
                  </th>
                </tr>
              </thead>
              <tbody>
                {tenants.map((tenant) => (
                  <tr key={tenant.storeId} className="border-b border-border">
                    <td className="p-2">
                      <span className="font-semibold">{tenant.name}</span>
                      <span className="block text-xs text-muted-foreground">{tenant.slug}</span>
                    </td>
                    <td className="p-2">{tenant.planName ?? "Sem plano"}</td>
                    <td className="p-2">
                      {SAAS_SUBSCRIPTION_LABELS[tenant.subscriptionStatus] ??
                        tenant.subscriptionStatus}
                    </td>
                    <td className="p-2">
                      {tenant.usage.products} / {tenant.usage.orders_month}
                    </td>
                    <td className="p-2">{tenant.onboarding.percent}%</td>
                    <td className="p-2">{tenant.active ? "Ativo" : "Inativo"}</td>
                    <td className="p-2">
                      <button
                        type="button"
                        className={btn2}
                        aria-current={selected?.storeId === tenant.storeId}
                        onClick={() => setSelectedId(tenant.storeId)}
                      >
                        Gerenciar
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </AdminCard>

      {selected && (
        <TenantDetail
          key={selected.storeId}
          tenant={selected}
          plans={data.plans}
          run={run}
          busy={busy}
          migrationApplied={data.migrationApplied}
        />
      )}
    </div>
  );
}

function TenantDetail({
  tenant,
  plans,
  run,
  busy,
  migrationApplied,
}: {
  tenant: SaasTenantView;
  plans: readonly SaasPlan[];
  run: (action: () => Promise<unknown>, ok: string) => Promise<boolean>;
  busy: boolean;
  migrationApplied: boolean;
}) {
  const planFn = useServerFn(updateSaasTenantPlan);
  const flagFn = useServerFn(setSaasFeatureFlag);
  const subscriptionFn = useServerFn(updateSaasSubscription);
  const domainFn = useServerFn(addSaasTenantDomain);
  const onboardingFn = useServerFn(setSaasOnboardingStep);
  const grantFn = useServerFn(createSaasSupportGrant);
  const revokeFn = useServerFn(revokeSaasSupportGrant);
  const activeFn = useServerFn(setSaasTenantActive);
  const brandingFn = useServerFn(updateSaasTenantBranding);

  const [planSlug, setPlanSlug] = useState<SaasPlanSlug>(tenant.planSlug ?? "essencial");
  const [status, setStatus] = useState<string>(
    SAAS_SUBSCRIPTION_STATUSES.includes(tenant.subscriptionStatus as never)
      ? tenant.subscriptionStatus
      : "trialing",
  );
  const [trialEndsAt, setTrialEndsAt] = useState(toDateInput(tenant.trialEndsAt));
  const [periodEnd, setPeriodEnd] = useState(toDateInput(tenant.currentPeriodEnd));
  const [domain, setDomain] = useState("");
  const [grantScope, setGrantScope] = useState<"read_only" | "support">("read_only");
  const [grantReason, setGrantReason] = useState("");
  const [grantHours, setGrantHours] = useState(4);
  const [confirmDeactivate, setConfirmDeactivate] = useState(false);
  const [brandName, setBrandName] = useState(tenant.name);
  const [brandLogo, setBrandLogo] = useState(tenant.branding.logoUrl ?? "");
  const [brandColor, setBrandColor] = useState(tenant.branding.primaryColor ?? "");
  const [brandWhatsapp, setBrandWhatsapp] = useState(tenant.branding.contactWhatsapp ?? "");
  const [brandEmail, setBrandEmail] = useState(tenant.branding.contactEmail ?? "");
  const [brandAddress, setBrandAddress] = useState(tenant.branding.address ?? "");

  return (
    <AdminCard
      title={`Tenant: ${tenant.name} (${tenant.slug})`}
      description={`Assinatura: ${SAAS_SUBSCRIPTION_LABELS[tenant.subscriptionStatus] ?? tenant.subscriptionStatus} · ${formatPlanPrice(tenant.priceCents)} · teste até ${fmtDate(tenant.trialEndsAt)} · período até ${fmtDate(tenant.currentPeriodEnd)}`}
      actions={
        tenant.active ? (
          <button
            type="button"
            className={btn2}
            disabled={busy}
            onClick={() => setConfirmDeactivate(true)}
          >
            Desativar tenant
          </button>
        ) : (
          <button
            type="button"
            className={btn2}
            disabled={busy || !tenant.onboarding.complete}
            title={
              tenant.onboarding.complete
                ? undefined
                : "Complete o onboarding (go-live) antes de publicar o tenant."
            }
            onClick={() =>
              void run(
                () => activeFn({ data: { storeId: tenant.storeId, active: true } }),
                "Tenant ativado.",
              )
            }
          >
            Ativar tenant
          </button>
        )
      }
    >
      <ConfirmDialog
        open={confirmDeactivate}
        title={`Desativar ${tenant.name}?`}
        description="A loja sai do ar para clientes. Nenhum dado é apagado e o tenant pode ser reativado."
        confirmLabel="Desativar"
        onOpenChange={setConfirmDeactivate}
        onConfirm={async () => {
          setConfirmDeactivate(false);
          await run(
            () => activeFn({ data: { storeId: tenant.storeId, active: false } }),
            "Tenant desativado (dados preservados).",
          );
        }}
      />

      <div className="grid gap-6 lg:grid-cols-2">
        <section aria-label="Marca e contato do tenant">
          <h3 className="mb-2 font-semibold">Marca e contato (personalização)</h3>
          <p className="mb-3 text-sm text-muted-foreground">
            Gravado no registro do tenant (stores). A vitrine atual é a do Mercado Matos: marca de
            outro tenant só aparece quando a operação multi-empresa for ativada.
          </p>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className={label} htmlFor="saas-brand-name">
                Nome
              </label>
              <input
                id="saas-brand-name"
                className={input}
                value={brandName}
                onChange={(e) => setBrandName(e.target.value)}
                required
              />
            </div>
            <div>
              <label className={label} htmlFor="saas-brand-color">
                Cor principal (#RRGGBB)
              </label>
              <input
                id="saas-brand-color"
                className={input}
                value={brandColor}
                placeholder="#e00202"
                onChange={(e) => setBrandColor(e.target.value)}
              />
            </div>
            <div className="sm:col-span-2">
              <label className={label} htmlFor="saas-brand-logo">
                Logo (URL https)
              </label>
              <input
                id="saas-brand-logo"
                className={input}
                value={brandLogo}
                placeholder="https://…"
                onChange={(e) => setBrandLogo(e.target.value)}
              />
            </div>
            <div>
              <label className={label} htmlFor="saas-brand-whatsapp">
                WhatsApp (só dígitos)
              </label>
              <input
                id="saas-brand-whatsapp"
                className={input}
                value={brandWhatsapp}
                onChange={(e) => setBrandWhatsapp(e.target.value)}
              />
            </div>
            <div>
              <label className={label} htmlFor="saas-brand-email">
                E-mail de contato
              </label>
              <input
                id="saas-brand-email"
                className={input}
                value={brandEmail}
                onChange={(e) => setBrandEmail(e.target.value)}
              />
            </div>
            <div className="sm:col-span-2">
              <label className={label} htmlFor="saas-brand-address">
                Endereço
              </label>
              <input
                id="saas-brand-address"
                className={input}
                value={brandAddress}
                onChange={(e) => setBrandAddress(e.target.value)}
              />
            </div>
          </div>
          <button
            type="button"
            className={`${btn} mt-3`}
            disabled={busy}
            onClick={() =>
              void run(
                () =>
                  brandingFn({
                    data: {
                      storeId: tenant.storeId,
                      name: brandName,
                      logoUrl: brandLogo.trim(),
                      primaryColor: brandColor.trim(),
                      contactWhatsapp: brandWhatsapp.replace(/\D/g, ""),
                      contactEmail: brandEmail.trim(),
                      address: brandAddress.trim(),
                    },
                  }),
                "Marca do tenant salva.",
              )
            }
          >
            Salvar marca
          </button>
        </section>

        <section aria-label="Uso e limites">
          <h3 className="mb-2 font-semibold">Uso × limites do plano</h3>
          <ul className="space-y-2 text-sm">
            {SAAS_LIMIT_KEYS.map((key) => {
              const check = tenant.limitChecks?.[key];
              return (
                <li key={key}>
                  <span className="flex justify-between">
                    <span>{SAAS_LIMIT_LABELS[key]}</span>
                    <span>
                      {tenant.usage[key]}
                      {check ? ` / ${check.limit === null ? "ilimitado" : check.limit}` : ""}
                      {check?.status === "full" ? " — no limite" : ""}
                      {check?.status === "warning" ? " — perto do limite" : ""}
                    </span>
                  </span>
                  {check?.percent != null && (
                    <span
                      className="mt-1 block h-2 rounded bg-muted"
                      role="progressbar"
                      aria-valuenow={Math.min(100, check.percent)}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-label={SAAS_LIMIT_LABELS[key]}
                    >
                      <span
                        className="block h-2 rounded bg-primary"
                        style={{ width: `${Math.min(100, check.percent)}%` }}
                      />
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
          {!tenant.planSlug && (
            <p className="mt-2 text-sm text-muted-foreground">
              Sem plano/assinatura registrada: limites não se aplicam até atribuir um plano.
            </p>
          )}
        </section>

        <section aria-label="Plano do tenant">
          <h3 className="mb-2 font-semibold">Plano do tenant</h3>
          <p className="mb-3 text-sm text-muted-foreground">
            Limites e features vêm do plano (editáveis nos cartões de planos acima); overrides por
            tenant ficam nas feature flags.
          </p>
          <div>
            <label className={label} htmlFor="saas-plan">
              Plano
            </label>
            <select
              id="saas-plan"
              className={input}
              value={planSlug}
              onChange={(e) => setPlanSlug(e.target.value as SaasPlanSlug)}
            >
              {plans.map((plan) => (
                <option key={plan.slug} value={plan.slug}>
                  {plan.name}
                </option>
              ))}
            </select>
          </div>
          <button
            type="button"
            className={`${btn} mt-3`}
            disabled={busy || !migrationApplied}
            onClick={() =>
              void run(
                () => planFn({ data: { storeId: tenant.storeId, planSlug } }),
                "Plano do tenant salvo.",
              )
            }
          >
            Salvar plano
          </button>
        </section>

        <section aria-label="Feature flags">
          <h3 className="mb-2 font-semibold">Feature flags (override do plano)</h3>
          {!tenant.planSlug && (
            <p className="mb-2 text-sm text-muted-foreground">
              Sem plano atribuído, flag não tem efeito: atribua um plano antes de ligar/desligar.
            </p>
          )}
          <ul className="space-y-2 text-sm">
            {SAAS_FEATURE_KEYS.map((key) => {
              const enabled = tenant.features?.[key] ?? false;
              const overridden = key in tenant.flagOverrides;
              return (
                <li key={key} className="flex items-center justify-between gap-3">
                  <span>
                    {SAAS_FEATURE_LABELS[key]}
                    {overridden && (
                      <span className="ml-2 text-xs text-muted-foreground">(override)</span>
                    )}
                  </span>
                  <button
                    type="button"
                    className={btn2}
                    disabled={busy || !migrationApplied || !tenant.planSlug}
                    aria-pressed={enabled}
                    onClick={() =>
                      void run(
                        () =>
                          flagFn({
                            data: { storeId: tenant.storeId, flagKey: key, enabled: !enabled },
                          }),
                        `Flag ${SAAS_FEATURE_LABELS[key]} ${enabled ? "desligada" : "ligada"}.`,
                      )
                    }
                  >
                    {enabled ? "Ligada" : "Desligada"}
                  </button>
                </li>
              );
            })}
          </ul>
        </section>

        <section aria-label="Assinatura">
          <h3 className="mb-2 font-semibold">Assinatura (status, sem preço)</h3>
          <div className="grid gap-3 sm:grid-cols-3">
            <div>
              <label className={label} htmlFor="saas-status">
                Status
              </label>
              <select
                id="saas-status"
                className={input}
                value={status}
                onChange={(e) => setStatus(e.target.value)}
              >
                {SAAS_SUBSCRIPTION_STATUSES.map((value) => (
                  <option key={value} value={value}>
                    {SAAS_SUBSCRIPTION_LABELS[value]}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className={label} htmlFor="saas-trial-end">
                Fim do teste
              </label>
              <input
                id="saas-trial-end"
                type="date"
                className={input}
                value={trialEndsAt}
                onChange={(e) => setTrialEndsAt(e.target.value)}
              />
            </div>
            <div>
              <label className={label} htmlFor="saas-period-end">
                Fim do período
              </label>
              <input
                id="saas-period-end"
                type="date"
                className={input}
                value={periodEnd}
                onChange={(e) => setPeriodEnd(e.target.value)}
              />
            </div>
          </div>
          {tenant.planSlug && planSlug !== tenant.planSlug && (
            <p className="mt-2 text-sm text-muted-foreground">
              Plano selecionado acima ainda não foi salvo; salvar a assinatura mantém o plano atual
              do tenant.
            </p>
          )}
          <button
            type="button"
            className={`${btn} mt-3`}
            disabled={busy || !migrationApplied}
            onClick={() =>
              void run(
                () =>
                  subscriptionFn({
                    data: {
                      storeId: tenant.storeId,
                      planSlug: tenant.planSlug ?? planSlug,
                      status: status as (typeof SAAS_SUBSCRIPTION_STATUSES)[number],
                      trialEndsAt: trialEndsAt ? `${trialEndsAt}T23:59:59-03:00` : null,
                      currentPeriodEnd: periodEnd ? `${periodEnd}T23:59:59-03:00` : null,
                    },
                  }),
                "Assinatura salva.",
              )
            }
          >
            Salvar assinatura
          </button>
        </section>

        <section aria-label="Onboarding e domínios">
          <h3 className="mb-2 font-semibold">Onboarding ({tenant.onboarding.percent}%)</h3>
          <ul className="space-y-1 text-sm">
            {SAAS_ONBOARDING_STEPS.map((step) => {
              const done = tenant.onboarding.completed.includes(step.key);
              return (
                <li key={step.key}>
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={done}
                      disabled={busy || !migrationApplied}
                      onChange={(e) =>
                        void run(
                          () =>
                            onboardingFn({
                              data: {
                                storeId: tenant.storeId,
                                stepKey: step.key,
                                completed: e.target.checked,
                              },
                            }),
                          "Onboarding atualizado.",
                        )
                      }
                    />
                    {step.label}
                  </label>
                </li>
              );
            })}
          </ul>
          <h3 className="mb-2 mt-4 font-semibold">Domínios</h3>
          {tenant.domains.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              Nenhum domínio próprio; o tenant resolve pelo slug/subdomínio.
            </p>
          ) : (
            <ul className="space-y-1 text-sm">
              {tenant.domains.map((d) => (
                <li key={d.hostname}>
                  {d.hostname} ({d.kind}, {d.status}) —{" "}
                  {d.verifiedAt ? `verificado em ${fmtDate(d.verifiedAt)}` : "não verificado"}
                </li>
              ))}
            </ul>
          )}
          <form
            className="mt-3 flex gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void run(
                () =>
                  domainFn({
                    data: { storeId: tenant.storeId, hostname: domain, kind: "custom" },
                  }),
                "Domínio registrado (verificação DNS é etapa separada).",
              ).then((ok) => {
                if (ok) setDomain("");
              });
            }}
          >
            <input
              className={input}
              value={domain}
              placeholder="loja.exemplo.com.br"
              aria-label="Novo domínio do tenant"
              onChange={(e) => setDomain(e.target.value)}
              required
            />
            <button type="submit" className={btn2} disabled={busy || !migrationApplied}>
              Adicionar
            </button>
          </form>
        </section>

        <section aria-label="Concessão de suporte">
          <h3 className="mb-2 font-semibold">Acesso de suporte (com validade)</h3>
          <p className="mb-3 text-sm text-muted-foreground">
            Concessão registrada com motivo e validade máxima de 168 horas (7 dias); revogável a
            qualquer momento. Não é acesso permanente ao tenant.
          </p>
          <div className="grid gap-3 sm:grid-cols-3">
            <div>
              <label className={label} htmlFor="saas-grant-scope">
                Escopo
              </label>
              <select
                id="saas-grant-scope"
                className={input}
                value={grantScope}
                onChange={(e) => setGrantScope(e.target.value as "read_only" | "support")}
              >
                <option value="read_only">Somente leitura</option>
                <option value="support">Suporte</option>
              </select>
            </div>
            <div>
              <label className={label} htmlFor="saas-grant-hours">
                Validade (horas, máx. 168)
              </label>
              <input
                id="saas-grant-hours"
                type="number"
                min={1}
                max={168}
                className={input}
                value={grantHours}
                onChange={(e) => setGrantHours(Number(e.target.value))}
              />
            </div>
            <div>
              <label className={label} htmlFor="saas-grant-reason">
                Motivo (auditoria)
              </label>
              <input
                id="saas-grant-reason"
                className={input}
                value={grantReason}
                onChange={(e) => setGrantReason(e.target.value)}
                required
              />
            </div>
          </div>
          <button
            type="button"
            className={`${btn} mt-3`}
            disabled={busy || !migrationApplied}
            onClick={() =>
              void run(async () => {
                if (grantReason.trim().length < 10)
                  throw new Error("Informe o motivo do acesso de suporte (mínimo 10 caracteres).");
                if (!Number.isInteger(grantHours) || grantHours < 1 || grantHours > 168)
                  throw new Error("Validade do suporte: inteiro de 1 a 168 horas.");
                await grantFn({
                  data: {
                    storeId: tenant.storeId,
                    scope: grantScope,
                    reason: grantReason.trim(),
                    validHours: grantHours,
                  },
                });
              }, "Concessão de suporte criada com validade registrada.").then((ok) => {
                if (ok) setGrantReason("");
              })
            }
          >
            Conceder acesso de suporte
          </button>
          {tenant.supportGrants.length > 0 && (
            <ul className="mt-4 space-y-2 text-sm">
              {tenant.supportGrants.map((grant) => (
                <li key={grant.id} className="flex flex-wrap items-center justify-between gap-2">
                  <span>
                    {grant.scope === "read_only" ? "Leitura" : "Suporte"} · {grant.status} · até{" "}
                    {fmtDate(grant.expiresAt)} — {grant.reason}
                  </span>
                  {grant.status === "active" && (
                    <button
                      type="button"
                      className={btn2}
                      disabled={busy || !migrationApplied}
                      onClick={() =>
                        void run(
                          () => revokeFn({ data: { grantId: grant.id } }),
                          "Concessão revogada.",
                        )
                      }
                    >
                      Revogar
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </AdminCard>
  );
}

function PlanCard({
  plan,
  run,
  busy,
  migrationApplied,
}: {
  plan: SaasPlan;
  run: (action: () => Promise<unknown>, ok: string) => Promise<boolean>;
  busy: boolean;
  migrationApplied: boolean;
}) {
  const limitsFn = useServerFn(updateSaasPlanLimits);
  const [draft, setDraft] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      SAAS_LIMIT_KEYS.map((key) => [
        key,
        plan.limits[key] === null ? "" : String(plan.limits[key]),
      ]),
    ),
  );
  return (
    <article className="rounded-xl border border-border p-4">
      <h3 className="font-semibold">{plan.name}</h3>
      <p className="text-sm text-muted-foreground">{formatPlanPrice(plan.priceCents)}</p>
      <div className="mt-3 grid gap-2">
        {SAAS_LIMIT_KEYS.map((key) => (
          <div key={key} className="flex items-center justify-between gap-2">
            <label className="text-sm" htmlFor={`plan-${plan.slug}-${key}`}>
              {SAAS_LIMIT_LABELS[key]}
            </label>
            <input
              id={`plan-${plan.slug}-${key}`}
              className="w-28 rounded-md border border-input bg-background px-2 py-1 text-sm"
              inputMode="numeric"
              placeholder="ilimitado"
              value={draft[key] ?? ""}
              onChange={(e) => setDraft((d) => ({ ...d, [key]: e.target.value }))}
            />
          </div>
        ))}
      </div>
      <p className="mt-2 text-xs text-muted-foreground">
        {SAAS_FEATURE_KEYS.filter((key) => plan.features[key])
          .map((key) => SAAS_FEATURE_LABELS[key])
          .join(" · ")}
      </p>
      <button
        type="button"
        className={`${btn2} mt-3`}
        disabled={busy || !migrationApplied}
        onClick={() =>
          void run(async () => {
            // Vazio = ilimitado (explícito); texto inválido NUNCA vira
            // ilimitado em silêncio (Number("abc") é NaN -> null no JSON).
            const limits = Object.fromEntries(
              SAAS_LIMIT_KEYS.map((key) => {
                const raw = draft[key]?.trim() ?? "";
                if (!raw) return [key, null];
                if (!/^\d+$/.test(raw))
                  throw new Error(
                    `Limite "${SAAS_LIMIT_LABELS[key]}" inválido: inteiro ≥ 0 ou vazio (ilimitado).`,
                  );
                return [key, Number(raw)];
              }),
            );
            await limitsFn({ data: { planSlug: plan.slug, limits } });
          }, `Limites do plano ${plan.name} salvos (valem para todos os tenants do plano).`)
        }
      >
        Salvar limites do plano
      </button>
    </article>
  );
}
