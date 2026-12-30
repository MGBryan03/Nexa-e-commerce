import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { Json } from "@/integrations/supabase/types";
import { parseOrThrow } from "@/lib/admin-schemas";
import {
  SAAS_LIMIT_KEYS,
  SAAS_ONBOARDING_STEPS,
  SAAS_PLANS,
  checkSaasLimit,
  effectiveSubscriptionStatus,
  getSaasPlan,
  isSaasPlanSlug,
  normalizeSaasLimits,
  onboardingProgress,
  resolveSaasFeatures,
  supportGrantStatus,
  tenantExportRow,
  validateSupportGrant,
  type SaasFeatureKey,
  type SaasLimitKey,
  type SaasLimits,
  type SaasPlan,
  type SaasPlanSlug,
  type SaasSubscriptionStatus,
  type SaasSupportScope,
} from "@/lib/saas-core";
import {
  SAAS_MIGRATION_MESSAGE,
  addTenantDomainSchema,
  createSupportGrantSchema,
  createTenantSchema,
  isMissingSaasMigrationError,
  revokeSupportGrantSchema,
  setFeatureFlagSchema,
  setOnboardingStepSchema,
  setTenantActiveSchema,
  updatePlanLimitsSchema,
  updateSubscriptionSchema,
  updateTenantPlanSchema,
} from "@/lib/saas-schemas";

/**
 * Fase 39 — SaaS / superadmin da plataforma (server functions).
 *
 * Autorização: `requireSupabaseAuth` + platform admin de verdade —
 * RPC `is_platform_admin(_user_id)` (0020/0031) e, se a RPC não
 * responder, leitura da própria linha ativa em `platform_admins`.
 * Admin de loja (`has_role(admin)`) NÃO basta aqui. Sem service role:
 * tudo roda sob RLS como o usuário (policies platform da 0031).
 *
 * Contrato de banco: migration `0031_fase39_saas.sql` —
 * `saas_plans` (price_cents NULL = sem preço definido),
 * `tenant_subscriptions` (status trialing/active/past_due/suspended/
 * cancelled/closed + billing_status), `tenant_domains`,
 * `tenant_feature_overrides`, `tenant_onboarding` (checklist jsonb),
 * `support_access_grants` e as RPCs `tenant_usage_counts`,
 * `platform_create_support_grant`, `platform_revoke_support_grant`,
 * `platform_set_tenant_status` e `export_tenant_metadata`.
 *
 * Sem a migration: leitura lista os tenants de `stores` com
 * `migrationApplied=false` e plano/assinatura vazios (nada inventado);
 * escrita SaaS falha com `SAAS_MIGRATION_MESSAGE`. Nenhuma leitura
 * traz PII de cliente final (contato/endereço de `stores` nem são
 * selecionados) e preço só aparece se um dia existir no banco.
 */

interface DbError {
  code?: string;
  message?: string;
}
interface LooseResult<T = unknown> {
  data: T | null;
  error: DbError | null;
  count?: number | null;
}
interface LooseQuery<T = unknown> extends PromiseLike<LooseResult<T>> {
  select(columns?: string, options?: { count?: "exact"; head?: boolean }): LooseQuery<T>;
  insert(rows: Record<string, Json> | Record<string, Json>[]): LooseQuery<T>;
  upsert(
    rows: Record<string, Json> | Record<string, Json>[],
    options?: { onConflict?: string },
  ): LooseQuery<T>;
  update(patch: Record<string, Json>): LooseQuery<T>;
  eq(column: string, value: unknown): LooseQuery<T>;
  gte(column: string, value: unknown): LooseQuery<T>;
  order(column: string, options?: { ascending?: boolean }): LooseQuery<T>;
  limit(count: number): LooseQuery<T>;
  maybeSingle(): PromiseLike<LooseResult<T>>;
  single(): PromiseLike<LooseResult<T>>;
}
interface LooseDb {
  from<T = unknown>(table: string): LooseQuery<T>;
  rpc(fn: string, args?: Record<string, Json>): PromiseLike<LooseResult>;
}
const loose = (db: unknown): LooseDb => db as LooseDb;

type Row = {
  [key: string]: unknown;
  id?: unknown;
  slug?: unknown;
  name?: unknown;
  limits?: unknown;
  features?: unknown;
  price_cents?: unknown;
  store_id?: unknown;
  status?: unknown;
  plan_id?: unknown;
  expires_at?: unknown;
  enabled?: unknown;
  feature?: unknown;
  domain?: unknown;
  kind?: unknown;
  verified_at?: unknown;
  checklist?: unknown;
  trial_ends_at?: unknown;
  current_period_end?: unknown;
  active?: unknown;
  created_at?: unknown;
  billing_status?: unknown;
  scope?: unknown;
  reason?: unknown;
  starts_at?: unknown;
  revoked_at?: unknown;
  started_at?: unknown;
  loja?: unknown;
  assinatura?: unknown;
  uso?: unknown;
  ativa?: unknown;
  nome?: unknown;
  preco_centavos?: unknown;
  suporte_ativo?: unknown;
  products?: unknown;
  categories?: unknown;
  orders_month?: unknown;
  members?: unknown;
  domains?: unknown;
  plano?: unknown;
};
const asRows = (data: unknown): Row[] =>
  Array.isArray(data) ? (data.filter((r) => r && typeof r === "object") as Row[]) : [];
const str = (value: unknown): string | null => (typeof value === "string" ? value : null);
const CURRENT_SUB_STATUSES = ["trialing", "active", "past_due", "suspended"];

function dbFail(where: string, error: DbError, userMessage: string): never {
  console.error(`[saas] ${where}`, error.code ?? "", error.message ?? "");
  if (isMissingSaasMigrationError(error)) throw new Error(SAAS_MIGRATION_MESSAGE);
  const message = error.message ?? "";
  if (message.includes("forbidden"))
    throw new Error("Acesso restrito ao superadmin da plataforma.");
  if (message.includes("tenant_without_subscription"))
    throw new Error("Tenant sem assinatura vigente não pode ser ativado.");
  if (message.includes("tenant_closed_is_terminal"))
    throw new Error("Tenant encerrado não pode ser reaberto por aqui.");
  if (message.includes("tenant_not_found")) throw new Error("Tenant não encontrado.");
  throw new Error(userMessage);
}

/** Platform admin via RPC `is_platform_admin`, com fallback na tabela. */
async function assertPlatformAdmin(db: unknown, userId: string): Promise<void> {
  const rpc = await loose(db).rpc("is_platform_admin", { _user_id: userId });
  if (!rpc.error && rpc.data === true) return;
  if (!rpc.error && rpc.data === false)
    throw new Error("Acesso restrito ao superadmin da plataforma.");
  const row = await loose(db)
    .from("platform_admins")
    .select("user_id, active")
    .eq("user_id", userId)
    .eq("active", true)
    .maybeSingle();
  if (!row.error && row.data) return;
  throw new Error("Acesso restrito ao superadmin da plataforma.");
}

// ---------------------------------------------------------------------------
// Tipos de saída (sem PII)
// ---------------------------------------------------------------------------

export interface SaasTenantView {
  storeId: string;
  slug: string;
  name: string;
  active: boolean;
  /** Status do tenant na 0031; `null` antes da migration. */
  tenantStatus: string | null;
  createdAt: string | null;
  planSlug: SaasPlanSlug | null;
  planName: string | null;
  /** Do banco (`saas_plans.price_cents`); null = preço não definido. */
  priceCents: number | null;
  limits: SaasLimits | null;
  features: Record<SaasFeatureKey, boolean> | null;
  flagOverrides: Partial<Record<SaasFeatureKey, boolean>>;
  subscriptionStatus: SaasSubscriptionStatus | "trial_expired" | "none";
  billingStatus: string | null;
  trialEndsAt: string | null;
  currentPeriodEnd: string | null;
  domains: { hostname: string; kind: string; status: string; verifiedAt: string | null }[];
  usage: Record<SaasLimitKey, number>;
  limitChecks: Record<SaasLimitKey, ReturnType<typeof checkSaasLimit>> | null;
  onboarding: ReturnType<typeof onboardingProgress>;
  supportGrants: {
    id: string;
    scope: SaasSupportScope;
    reason: string;
    startsAt: string;
    expiresAt: string;
    revokedAt: string | null;
    status: ReturnType<typeof supportGrantStatus>;
  }[];
}

export interface SaasOverview {
  migrationApplied: boolean;
  migrationMessage: string | null;
  plans: SaasPlan[];
  tenants: SaasTenantView[];
}

/** Planos do banco sobre o catálogo do core (preço/limites/features reais). */
function mergePlans(planRows: Row[]): { plans: SaasPlan[]; idBySlug: Map<string, string> } {
  const idBySlug = new Map<string, string>();
  const plans = SAAS_PLANS.map((corePlan) => {
    const row = planRows.find((r) => r.slug === corePlan.slug);
    if (!row) return corePlan;
    if (str(row.id)) idBySlug.set(corePlan.slug, str(row.id)!);
    return {
      ...corePlan,
      name: str(row.name) ?? corePlan.name,
      limits: normalizeSaasLimits(corePlan, row.limits),
      features: resolveSaasFeatures(
        corePlan,
        row.features && typeof row.features === "object"
          ? (row.features as Record<string, unknown>)
          : null,
      ),
      priceCents: typeof row.price_cents === "number" ? row.price_cents : null,
    };
  });
  return { plans, idBySlug };
}

async function usageCounts(
  db: unknown,
  storeId: string,
  domainsCount: number,
): Promise<Record<SaasLimitKey, number>> {
  const rpc = await loose(db).rpc("tenant_usage_counts", { _store_id: storeId });
  if (!rpc.error && rpc.data && typeof rpc.data === "object") {
    const counts = rpc.data as Row;
    const num = (key: string) => (typeof counts[key] === "number" ? counts[key] : 0);
    return {
      products: num("products"),
      categories: num("categories"),
      orders_month: num("orders_month"),
      members: num("members"),
      domains: num("domains"),
    };
  }
  // Antes da 0031 (ou RPC indisponível): contagens diretas, sem estimativa.
  const count = async (table: string) => {
    const res = await loose(db)
      .from(table)
      .select("id", { count: "exact", head: true })
      .eq("store_id", storeId);
    return res.error ? 0 : (res.count ?? 0);
  };
  const [products, categories, members] = await Promise.all([
    count("products"),
    count("categories"),
    count("store_members"),
  ]);
  return { products, categories, orders_month: 0, members, domains: domainsCount };
}

async function loadOverview(db: unknown): Promise<SaasOverview> {
  // Colunas status/onboarding_status só existem após a 0031: tenta o
  // select completo e cai para o legado sem quebrar a leitura.
  let storesRes = await loose(db)
    .from("stores")
    .select("id, slug, name, active, status, onboarding_status, created_at")
    .order("created_at", { ascending: true })
    .limit(500);
  if (storesRes.error && (storesRes.error.code === "42703" || storesRes.error.code === "PGRST204"))
    storesRes = await loose(db)
      .from("stores")
      .select("id, slug, name, active, created_at")
      .order("created_at", { ascending: true })
      .limit(500);
  if (storesRes.error) dbFail("stores", storesRes.error, "Não foi possível listar os tenants.");
  const stores = asRows(storesRes.data);

  const [planRes, subs, domains, flags, onboarding, grants] = await Promise.all([
    loose(db).from("saas_plans").select("*").order("sort_order", { ascending: true }).limit(50),
    loose(db)
      .from("tenant_subscriptions")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(1000),
    loose(db).from("tenant_domains").select("*").limit(2000),
    loose(db).from("tenant_feature_overrides").select("*").limit(5000),
    loose(db).from("tenant_onboarding").select("*").limit(1000),
    loose(db)
      .from("support_access_grants")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(500),
  ]);
  const parts = [planRes, subs, domains, flags, onboarding, grants];
  const migrationApplied = !parts.some((res) => isMissingSaasMigrationError(res.error));
  for (const res of parts) {
    if (res.error && !isMissingSaasMigrationError(res.error))
      dbFail("overview", res.error, "Não foi possível carregar os dados SaaS.");
  }

  const { plans } = mergePlans(asRows(planRes.data));
  const planSlugById = new Map(
    asRows(planRes.data)
      .filter((r) => str(r.id) && isSaasPlanSlug(r.slug))
      .map((r) => [str(r.id)!, r.slug as SaasPlanSlug]),
  );
  const now = new Date();

  const tenants: SaasTenantView[] = await Promise.all(
    stores.map(async (store) => {
      const storeId = str(store.id) ?? "";
      const storeSubs = asRows(subs.data).filter((r) => str(r.store_id) === storeId);
      const sub =
        storeSubs.find((r) => CURRENT_SUB_STATUSES.includes(str(r.status) ?? "")) ?? storeSubs[0];
      const planSlug = sub ? (planSlugById.get(str(sub.plan_id) ?? "") ?? null) : null;
      const plan = plans.find((p) => p.slug === planSlug) ?? getSaasPlan(planSlug);
      const flagOverrides: Partial<Record<SaasFeatureKey, boolean>> = {};
      for (const row of asRows(flags.data)) {
        const expires = str(row.expires_at);
        if (
          str(row.store_id) === storeId &&
          typeof row.enabled === "boolean" &&
          (!expires || Date.parse(expires) > now.getTime())
        )
          flagOverrides[row.feature as SaasFeatureKey] = row.enabled;
      }
      const tenantDomains = asRows(domains.data)
        .filter((r) => str(r.store_id) === storeId)
        .map((r) => ({
          hostname: str(r.domain) ?? "",
          kind: str(r.kind) ?? "custom",
          status: str(r.status) ?? "pending",
          verifiedAt: str(r.verified_at),
        }))
        .filter((d) => d.hostname);
      const usage = await usageCounts(db, storeId, tenantDomains.length);
      const checklistRow = asRows(onboarding.data).find((r) => str(r.store_id) === storeId);
      const checklist =
        checklistRow?.checklist && typeof checklistRow.checklist === "object"
          ? (checklistRow.checklist as Row)
          : {};
      const subscription = {
        planSlug,
        status: (str(sub?.status) as SaasSubscriptionStatus | null) ?? null,
        trialEndsAt: str(sub?.trial_ends_at),
        currentPeriodEnd: str(sub?.current_period_end),
      };
      return {
        storeId,
        slug: str(store.slug) ?? "",
        name: str(store.name) ?? "",
        active: store.active === true,
        tenantStatus: str(store.status),
        createdAt: str(store.created_at),
        planSlug,
        planName: plan?.name ?? null,
        priceCents: plan?.priceCents ?? null,
        limits: plan?.limits ?? null,
        features: plan ? resolveSaasFeatures(plan, flagOverrides) : null,
        flagOverrides,
        subscriptionStatus: effectiveSubscriptionStatus(subscription, now),
        billingStatus: str(sub?.billing_status),
        trialEndsAt: subscription.trialEndsAt,
        currentPeriodEnd: subscription.currentPeriodEnd,
        domains: tenantDomains,
        usage,
        limitChecks: plan
          ? (Object.fromEntries(
              SAAS_LIMIT_KEYS.map((key) => [key, checkSaasLimit(plan.limits, key, usage[key], 0)]),
            ) as SaasTenantView["limitChecks"])
          : null,
        onboarding: onboardingProgress(
          SAAS_ONBOARDING_STEPS.filter((step) => checklist[step.key] === true).map((s) => s.key),
        ),
        supportGrants: asRows(grants.data)
          .filter((r) => str(r.store_id) === storeId)
          .map((r) => {
            const grant = {
              id: str(r.id) ?? "",
              scope: (str(r.scope) as SaasSupportScope) ?? "read_only",
              reason: str(r.reason) ?? "",
              startsAt: str(r.starts_at) ?? "",
              expiresAt: str(r.expires_at) ?? "",
              revokedAt: str(r.revoked_at),
            };
            const derived = supportGrantStatus(grant, now);
            return {
              ...grant,
              status: str(r.status) === "revoked" ? ("revoked" as const) : derived,
            };
          }),
      };
    }),
  );

  return {
    migrationApplied,
    migrationMessage: migrationApplied ? null : SAAS_MIGRATION_MESSAGE,
    plans,
    tenants,
  };
}

/** Escrita SaaS exige a 0031; checa antes de criar qualquer linha. */
async function assertSaasMigration(db: unknown): Promise<void> {
  const probe = await loose(db).from("saas_plans").select("id").limit(1);
  if (probe.error) dbFail("probe", probe.error, "Dados SaaS indisponíveis no momento.");
}

async function planIdBySlug(db: unknown, slug: SaasPlanSlug): Promise<string> {
  const res = await loose(db).from("saas_plans").select("id").eq("slug", slug).maybeSingle();
  if (res.error) dbFail("plan-lookup", res.error, "Não foi possível localizar o plano.");
  const id = str((res.data as Row | null)?.id);
  if (!id) throw new Error(`Plano "${slug}" não cadastrado neste ambiente.`);
  return id;
}

/** Assinatura vigente do tenant (ou a mais recente), para atualizar no lugar. */
async function currentSubscription(db: unknown, storeId: string): Promise<Row | null> {
  const res = await loose(db)
    .from("tenant_subscriptions")
    .select("*")
    .eq("store_id", storeId)
    .order("created_at", { ascending: false })
    .limit(20);
  if (res.error) dbFail("subscription-lookup", res.error, "Não foi possível ler a assinatura.");
  const rows = asRows(res.data);
  return rows.find((r) => CURRENT_SUB_STATUSES.includes(str(r.status) ?? "")) ?? rows[0] ?? null;
}

async function saveSubscription(
  db: unknown,
  userId: string,
  storeId: string,
  patch: Record<string, Json>,
): Promise<void> {
  const current = await currentSubscription(db, storeId);
  const res = current?.id
    ? await loose(db)
        .from("tenant_subscriptions")
        .update(patch)
        .eq("id", current.id as string)
        .select("id")
    : await loose(db)
        .from("tenant_subscriptions")
        .insert({
          store_id: storeId,
          status: "trialing",
          billing_status: "not_configured",
          trial_starts_at: new Date().toISOString(),
          created_by: userId,
          ...patch,
        })
        .select("id");
  if (res.error) dbFail("subscription-save", res.error, "Não foi possível salvar a assinatura.");
}

// ---------------------------------------------------------------------------
// Leitura / exportação
// ---------------------------------------------------------------------------

export const getSaasOverview = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<SaasOverview> => {
    await assertPlatformAdmin(context.supabase, context.userId);
    return loadOverview(context.supabase);
  });

/**
 * Exportação do superadmin sem PII: usa a RPC
 * `export_tenant_metadata` (0031, auditada) por tenant e achata para
 * linhas de CSV; antes da migration, linhas do overview (idem sem PII).
 */
export const exportSaasTenants = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<{ rows: Record<string, string | number>[] }> => {
    await assertPlatformAdmin(context.supabase, context.userId);
    const overview = await loadOverview(context.supabase);
    const rows: Record<string, string | number>[] = [];
    for (const tenant of overview.tenants) {
      if (overview.migrationApplied) {
        const rpc = await loose(context.supabase).rpc("export_tenant_metadata", {
          _store_id: tenant.storeId,
        });
        if (!rpc.error && rpc.data && typeof rpc.data === "object") {
          const meta = rpc.data as Row;
          const loja = (meta.loja ?? {}) as Row;
          const assinatura = (meta.assinatura ?? {}) as Row;
          const uso = (meta.uso ?? {}) as Row;
          rows.push({
            slug: str(loja.slug) ?? tenant.slug,
            nome: str(loja.nome) ?? tenant.name,
            status: str(loja.status) ?? "",
            ativa: loja.ativa === true ? "sim" : "não",
            plano: str(assinatura.plano) ?? "sem plano",
            assinatura: str(assinatura.status) ?? "sem assinatura",
            billing_status: str(assinatura.billing_status) ?? "",
            preco_centavos:
              typeof assinatura.preco_centavos === "number" ? assinatura.preco_centavos : "",
            produtos: typeof uso.products === "number" ? uso.products : 0,
            categorias: typeof uso.categories === "number" ? uso.categories : 0,
            pedidos_mes: typeof uso.orders_month === "number" ? uso.orders_month : 0,
            equipe: typeof uso.members === "number" ? uso.members : 0,
            dominios: typeof uso.domains === "number" ? uso.domains : 0,
            suporte_ativo: typeof meta.suporte_ativo === "number" ? meta.suporte_ativo : 0,
          });
          continue;
        }
      }
      rows.push(
        tenantExportRow({
          slug: tenant.slug,
          name: tenant.name,
          active: tenant.active,
          planSlug: tenant.planSlug,
          subscriptionStatus: tenant.subscriptionStatus,
          domains: tenant.domains.map((d) => d.hostname),
          usage: tenant.usage,
          onboardingPercent: tenant.onboarding.percent,
        }),
      );
    }
    return { rows };
  });

// ---------------------------------------------------------------------------
// Onboarding: criar tenant + domínio
// ---------------------------------------------------------------------------

export const createSaasTenant = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(createTenantSchema, data ?? {}))
  .handler(async ({ context, data }): Promise<{ storeId: string; slug: string }> => {
    await assertPlatformAdmin(context.supabase, context.userId);
    await assertSaasMigration(context.supabase);
    const db = loose(context.supabase);
    const planId = await planIdBySlug(context.supabase, data.planSlug);

    const existing = await db.from("stores").select("id").eq("slug", data.slug).maybeSingle();
    if (existing.error) dbFail("slug-check", existing.error, "Não foi possível conferir o slug.");
    if (existing.data) throw new Error(`Já existe um tenant com o slug "${data.slug}".`);
    if (data.domain) {
      const taken = await db
        .from("tenant_domains")
        .select("id")
        .eq("domain", data.domain)
        .maybeSingle();
      if (taken.error) dbFail("domain-check", taken.error, "Não foi possível conferir o domínio.");
      if (taken.data) throw new Error(`O domínio ${data.domain} já está em uso.`);
    }

    // Tenant nasce em provisioning/inativo: publica só no go-live.
    const created = await db
      .from("stores")
      .insert({
        name: data.name,
        slug: data.slug,
        active: false,
        status: "provisioning",
        onboarding_status: "in_progress",
      })
      .select("id, slug")
      .single();
    if (created.error || !created.data)
      dbFail("tenant-create", created.error ?? {}, "Não foi possível criar o tenant.");
    const storeId = str((created.data as Row).id) ?? "";

    const subscription = await db
      .from("tenant_subscriptions")
      .insert({
        store_id: storeId,
        plan_id: planId,
        status: "trialing",
        billing_status: "not_configured",
        trial_starts_at: new Date().toISOString(),
        created_by: context.userId,
      })
      .select("id");
    if (subscription.error)
      dbFail("subscription-create", subscription.error, "Tenant criado, mas a assinatura falhou.");

    if (data.domain) {
      const domain = await db
        .from("tenant_domains")
        .insert({ store_id: storeId, domain: data.domain, kind: "custom", status: "pending" })
        .select("id");
      if (domain.error)
        dbFail("domain-create", domain.error, "Tenant criado, mas o domínio não foi registrado.");
    }

    const onboarding = await db
      .from("tenant_onboarding")
      .upsert(
        {
          store_id: storeId,
          status: "in_progress",
          current_step: "perfil_marca",
          checklist: { tenant_criado: true, ...(data.domain ? { dominio: true } : {}) },
          started_at: new Date().toISOString(),
        },
        { onConflict: "store_id" },
      )
      .select("id");
    if (onboarding.error)
      dbFail("onboarding-create", onboarding.error, "Tenant criado, mas o onboarding falhou.");

    return { storeId, slug: data.slug };
  });

export const addSaasTenantDomain = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(addTenantDomainSchema, data ?? {}))
  .handler(async ({ context, data }): Promise<{ ok: true }> => {
    await assertPlatformAdmin(context.supabase, context.userId);
    await assertSaasMigration(context.supabase);
    const res = await loose(context.supabase)
      .from("tenant_domains")
      .insert({ store_id: data.storeId, domain: data.hostname, kind: data.kind, status: "pending" })
      .select("id");
    if (res.error) {
      if (res.error.code === "23505") throw new Error(`O domínio ${data.hostname} já está em uso.`);
      dbFail("domain-add", res.error, "Não foi possível registrar o domínio.");
    }
    return { ok: true };
  });

// ---------------------------------------------------------------------------
// Plano/limites, flags, assinatura, onboarding, ativar/desativar
// ---------------------------------------------------------------------------

/** Troca o plano da assinatura vigente do tenant. */
export const updateSaasTenantPlan = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(updateTenantPlanSchema, data ?? {}))
  .handler(async ({ context, data }): Promise<{ ok: true }> => {
    await assertPlatformAdmin(context.supabase, context.userId);
    await assertSaasMigration(context.supabase);
    const planId = await planIdBySlug(context.supabase, data.planSlug);
    await saveSubscription(context.supabase, context.userId, data.storeId, { plan_id: planId });
    return { ok: true };
  });

/** Limites são do plano (`saas_plans.limits`): vale para todos os tenants dele. */
export const updateSaasPlanLimits = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(updatePlanLimitsSchema, data ?? {}))
  .handler(async ({ context, data }): Promise<{ ok: true }> => {
    await assertPlatformAdmin(context.supabase, context.userId);
    await assertSaasMigration(context.supabase);
    const plan = getSaasPlan(data.planSlug);
    const limits = plan ? normalizeSaasLimits(plan, data.limits) : data.limits;
    const res = await loose(context.supabase)
      .from("saas_plans")
      .update({ limits: limits as Record<string, Json> })
      .eq("slug", data.planSlug)
      .select("id");
    if (res.error) dbFail("plan-limits", res.error, "Não foi possível salvar os limites do plano.");
    if (!Array.isArray(res.data) || res.data.length === 0)
      throw new Error(`Plano "${data.planSlug}" não cadastrado neste ambiente.`);
    return { ok: true };
  });

export const setSaasFeatureFlag = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(setFeatureFlagSchema, data ?? {}))
  .handler(async ({ context, data }): Promise<{ ok: true }> => {
    await assertPlatformAdmin(context.supabase, context.userId);
    await assertSaasMigration(context.supabase);
    const res = await loose(context.supabase)
      .from("tenant_feature_overrides")
      .upsert(
        {
          store_id: data.storeId,
          feature: data.flagKey,
          enabled: data.enabled,
          created_by: context.userId,
        },
        { onConflict: "store_id,feature" },
      )
      .select("id");
    if (res.error) dbFail("flag-set", res.error, "Não foi possível salvar a feature flag.");
    return { ok: true };
  });

export const updateSaasSubscription = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(updateSubscriptionSchema, data ?? {}))
  .handler(async ({ context, data }): Promise<{ ok: true }> => {
    await assertPlatformAdmin(context.supabase, context.userId);
    await assertSaasMigration(context.supabase);
    const planId = await planIdBySlug(context.supabase, data.planSlug);
    const patch: Record<string, Json> = { plan_id: planId, status: data.status };
    if (data.trialEndsAt !== undefined) patch["trial_ends_at"] = data.trialEndsAt;
    if (data.currentPeriodEnd !== undefined) patch["current_period_end"] = data.currentPeriodEnd;
    if (data.status === "cancelled" || data.status === "closed")
      patch["cancelled_at"] = new Date().toISOString();
    await saveSubscription(context.supabase, context.userId, data.storeId, patch);
    return { ok: true };
  });

export const setSaasOnboardingStep = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(setOnboardingStepSchema, data ?? {}))
  .handler(async ({ context, data }): Promise<{ ok: true }> => {
    await assertPlatformAdmin(context.supabase, context.userId);
    await assertSaasMigration(context.supabase);
    const db = loose(context.supabase);
    const current = await db
      .from("tenant_onboarding")
      .select("*")
      .eq("store_id", data.storeId)
      .maybeSingle();
    if (current.error)
      dbFail("onboarding-read", current.error, "Não foi possível ler o onboarding.");
    const row = (current.data as Row | null) ?? null;
    const checklist: Record<string, Json> = {
      ...((row?.checklist as Record<string, Json> | undefined) ?? {}),
      [data.stepKey]: data.completed,
    };
    const progress = onboardingProgress(
      SAAS_ONBOARDING_STEPS.filter((step) => checklist[step.key] === true).map((s) => s.key),
    );
    const status = progress.complete ? "completed" : "in_progress";
    const res = await db
      .from("tenant_onboarding")
      .upsert(
        {
          store_id: data.storeId,
          status,
          current_step: progress.nextStep ?? "loja_operando",
          checklist,
          started_at: str(row?.started_at) ?? new Date().toISOString(),
          completed_at: progress.complete ? new Date().toISOString() : null,
        },
        { onConflict: "store_id" },
      )
      .select("id");
    if (res.error) dbFail("onboarding-set", res.error, "Não foi possível salvar o onboarding.");
    const storeRes = await db
      .from("stores")
      .update({ onboarding_status: status })
      .eq("id", data.storeId)
      .select("id");
    if (storeRes.error)
      dbFail("onboarding-store", storeRes.error, "Onboarding salvo, mas o status da loja falhou.");
    return { ok: true };
  });

/**
 * Ativar/desativar tenant pela RPC auditada da 0031
 * (`platform_set_tenant_status`); desativar não apaga dado nenhum.
 * Antes da migration, só alterna o gate legado `stores.active`.
 */
export const setSaasTenantActive = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(setTenantActiveSchema, data ?? {}))
  .handler(async ({ context, data }): Promise<{ ok: true }> => {
    await assertPlatformAdmin(context.supabase, context.userId);
    const rpc = await loose(context.supabase).rpc("platform_set_tenant_status", {
      _store_id: data.storeId,
      _status: data.active ? "active" : "deactivated",
      _reason: data.active ? null : "Desativado pelo superadmin no painel SaaS",
    });
    if (!rpc.error) return { ok: true };
    if (!isMissingSaasMigrationError(rpc.error))
      dbFail("tenant-status", rpc.error, "Não foi possível alterar o tenant.");
    const res = await loose(context.supabase)
      .from("stores")
      .update({ active: data.active })
      .eq("id", data.storeId)
      .select("id");
    if (res.error) dbFail("tenant-active", res.error, "Não foi possível alterar o tenant.");
    if (!Array.isArray(res.data) || res.data.length === 0)
      throw new Error("Tenant não encontrado.");
    return { ok: true };
  });

// ---------------------------------------------------------------------------
// Concessão de suporte com validade (RPCs auditadas da 0031)
// ---------------------------------------------------------------------------

export const createSaasSupportGrant = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(createSupportGrantSchema, data ?? {}))
  .handler(async ({ context, data }): Promise<{ ok: true; grantId: string }> => {
    await assertPlatformAdmin(context.supabase, context.userId);
    await assertSaasMigration(context.supabase);
    const now = new Date();
    const problems = validateSupportGrant(
      {
        scope: data.scope,
        reason: data.reason,
        startsAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + data.validHours * 60 * 60 * 1000).toISOString(),
      },
      now,
    );
    if (problems.length) throw new Error(problems.join(" "));
    const rpc = await loose(context.supabase).rpc("platform_create_support_grant", {
      _store_id: data.storeId,
      _granted_to: context.userId,
      _reason: data.reason,
      _hours: data.validHours,
      _scope: data.scope,
    });
    if (rpc.error) dbFail("grant-create", rpc.error, "Não foi possível criar a concessão.");
    return { ok: true, grantId: typeof rpc.data === "string" ? rpc.data : "" };
  });

export const revokeSaasSupportGrant = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(revokeSupportGrantSchema, data ?? {}))
  .handler(async ({ context, data }): Promise<{ ok: true }> => {
    await assertPlatformAdmin(context.supabase, context.userId);
    await assertSaasMigration(context.supabase);
    const rpc = await loose(context.supabase).rpc("platform_revoke_support_grant", {
      _grant_id: data.grantId,
      _reason: "Revogado pelo superadmin no painel SaaS",
    });
    if (rpc.error) dbFail("grant-revoke", rpc.error, "Não foi possível revogar a concessão.");
    if (rpc.data !== true) throw new Error("Concessão não encontrada ou já encerrada.");
    return { ok: true };
  });
