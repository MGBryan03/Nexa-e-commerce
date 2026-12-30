import { redactForLog } from "@/lib/security-core";
import { assertAal2 } from "@/lib/mfa-server";
import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { Json } from "@/integrations/supabase/types";
import { parseOrThrow } from "@/lib/admin-schemas";
import {
  SAAS_CURRENT_SUBSCRIPTION_STATUSES,
  SAAS_FEATURE_KEYS,
  SAAS_LIMIT_KEYS,
  SAAS_ONBOARDING_STEPS,
  SAAS_PLANS,
  checkSaasLimit,
  effectiveSubscriptionStatus,
  getSaasPlan,
  isSaasPlanSlug,
  mergeSaasLimits,
  normalizeSaasLimits,
  onboardingProgress,
  resolveOnboardingProgress,
  resolveSaasFeatures,
  startOfMonthSaoPaulo,
  subscriptionSaveAction,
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
  updateTenantBrandingSchema,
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
 * escrita SaaS falha com `SAAS_MIGRATION_MESSAGE` (a própria query da
 * escrita detecta a tabela/RPC ausente — sem probe extra por chamada).
 * PII de cliente final nunca entra: o overview traz só a marca/contato
 * comercial do próprio tenant (para o superadmin editar) e a
 * exportação não traz contato/endereço. Preço só aparece se um dia
 * existir no banco.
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
  in(column: string, values: unknown[]): LooseQuery<T>;
  gte(column: string, value: unknown): LooseQuery<T>;
  order(column: string, options?: { ascending?: boolean }): LooseQuery<T>;
  limit(count: number): LooseQuery<T>;
  range(from: number, to: number): LooseQuery<T>;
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
  logo_url?: unknown;
  primary_color?: unknown;
  contact_whatsapp?: unknown;
  contact_email?: unknown;
  address?: unknown;
  onboarding_status?: unknown;
  currency?: unknown;
};
const asRows = (data: unknown): Row[] =>
  Array.isArray(data) ? (data.filter((r) => r && typeof r === "object") as Row[]) : [];
const str = (value: unknown): string | null => (typeof value === "string" ? value : null);
const CURRENT_SUB_STATUSES: readonly string[] = SAAS_CURRENT_SUBSCRIPTION_STATUSES;

/** Mapa com concorrência limitada (uso/export por tenant sem rajada). */
async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await fn(items[index]!);
    }
  });
  await Promise.all(workers);
  return out;
}

/** Agrupa linhas por `store_id` uma vez (overview não refiltra por tenant). */
function groupByStore(rows: Row[]): Map<string, Row[]> {
  const map = new Map<string, Row[]>();
  for (const row of rows) {
    const key = str(row.store_id);
    if (!key) continue;
    const list = map.get(key);
    if (list) list.push(row);
    else map.set(key, [row]);
  }
  return map;
}

interface PagedRows {
  rows: Row[];
  error: DbError | null;
  truncated: boolean;
}

/**
 * Lê todas as páginas até um teto explícito. `truncated=true` quando o
 * teto corta a leitura — truncamento nunca é silencioso (o overview
 * expõe e a exportação recusa gerar CSV parcial).
 */
async function fetchPaged(build: () => LooseQuery, maxRows: number): Promise<PagedRows> {
  const pageSize = 1000;
  const rows: Row[] = [];
  while (rows.length < maxRows) {
    const from = rows.length;
    const to = Math.min(from + pageSize, maxRows) - 1;
    const res = await build().range(from, to);
    if (res.error) return { rows, error: res.error, truncated: false };
    const page = asRows(res.data);
    rows.push(...page);
    if (page.length < to - from + 1) return { rows, error: null, truncated: false };
  }
  return { rows, error: null, truncated: true };
}

function dbFail(where: string, error: DbError, userMessage: string): never {
  console.error(`[saas] ${where}`, error.code ?? "", redactForLog(error.message ?? ""));
  if (isMissingSaasMigrationError(error)) throw new Error(SAAS_MIGRATION_MESSAGE);
  const message = error.message ?? "";
  if (message.includes("forbidden"))
    throw new Error("Acesso restrito ao superadmin da plataforma.");
  if (message.includes("tenant_without_subscription"))
    throw new Error("Tenant sem assinatura vigente não pode ser ativado.");
  if (message.includes("tenant_closed_is_terminal"))
    throw new Error("Tenant encerrado não pode ser reaberto por aqui.");
  if (message.includes("tenant_not_found")) throw new Error("Tenant não encontrado.");
  if (message.includes("tenant_limit_exceeded"))
    throw new Error("Limite do plano atingido para este recurso.");
  if (message.includes("reason_required"))
    throw new Error("Informe o motivo desta alteração de status.");
  if (error.code === "23503")
    throw new Error("Registro relacionado não encontrado (tenant ou plano).");
  if (error.code === "23514") throw new Error("Dados recusados pelas regras do banco.");
  throw new Error(userMessage);
}

/**
 * Platform admin via RPC `is_platform_admin` (o `_user_id` é o `sub`
 * do token validado no middleware, nunca dado do browser). Fallback
 * na própria linha de `platform_admins` só quando a RPC não existe
 * (ambiente pré-0020); qualquer outro erro falha fechado.
 */
async function assertPlatformAdmin(db: unknown, userId: string): Promise<void> {
  const rpc = await loose(db).rpc("is_platform_admin", { _user_id: userId });
  if (!rpc.error && rpc.data === true) {
    await assertAal2(userId, "assertPlatformAdmin");
    return;
  }
  if (!rpc.error && rpc.data === false)
    throw new Error("Acesso restrito ao superadmin da plataforma.");
  if (rpc.error && rpc.error.code !== "PGRST202" && rpc.error.code !== "42883") {
    console.error(
      "[saas] is_platform_admin",
      rpc.error.code ?? "",
      redactForLog(rpc.error.message ?? ""),
    );
    throw new Error("Acesso restrito ao superadmin da plataforma.");
  }
  const row = await loose(db)
    .from("platform_admins")
    .select("user_id, active")
    .eq("user_id", userId)
    .eq("active", true)
    .maybeSingle();
  if (!row.error && row.data) {
    await assertAal2(userId, "assertPlatformAdmin");
    return;
  }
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
  /** Status gravado do onboarding (`completed` no backfill do Matos). */
  onboardingStatus: string | null;
  /** Personalização gravada em `stores` (marca/contato do tenant). */
  branding: {
    logoUrl: string | null;
    primaryColor: string | null;
    contactWhatsapp: string | null;
    contactEmail: string | null;
    address: string | null;
  };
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
  /** Leitura cortada no teto de segurança: a lista pode estar parcial. */
  truncated?: boolean;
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
      priceCents:
        typeof row.price_cents === "number" &&
        Number.isInteger(row.price_cents) &&
        row.price_cents >= 0
          ? row.price_cents
          : null,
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
    const num = (key: string) =>
      typeof counts[key] === "number" && Number.isFinite(counts[key]) && counts[key] > 0
        ? Math.floor(counts[key])
        : 0;
    return {
      products: num("products"),
      categories: num("categories"),
      orders_month: num("orders_month"),
      members: num("members"),
      domains: num("domains"),
    };
  }
  // Fallback só antes da 0031 (RPC inexistente). Erro real da RPC
  // (forbidden, tenant_not_found, falha) aparece — nunca vira uso 0.
  if (rpc.error && !isMissingSaasMigrationError(rpc.error))
    dbFail("usage-counts", rpc.error, "Não foi possível contar o uso do tenant.");
  // Contagens diretas sob RLS do chamador (pré-0031): coluna de
  // contagem precisa existir — categories é PK slug e store_members
  // não tem id. Erro de contagem também aparece, nunca vira 0.
  const count = async (table: string, column: string) => {
    const res = await loose(db)
      .from(table)
      .select(column, { count: "exact", head: true })
      .eq("store_id", storeId);
    if (res.error) dbFail(`usage-${table}`, res.error, "Não foi possível contar o uso do tenant.");
    return res.count ?? 0;
  };
  const ordersMonth = async () => {
    const res = await loose(db)
      .from("orders")
      .select("id", { count: "exact", head: true })
      .eq("store_id", storeId)
      .gte("created_at", startOfMonthSaoPaulo().toISOString());
    if (res.error) dbFail("usage-orders", res.error, "Não foi possível contar o uso do tenant.");
    return res.count ?? 0;
  };
  const [products, categories, members, orders_month] = await Promise.all([
    count("products", "id"),
    count("categories", "slug"),
    count("store_members", "user_id"),
    ordersMonth(),
  ]);
  return { products, categories, orders_month, members, domains: domainsCount };
}

const STORE_COLUMNS =
  "id, slug, name, active, status, onboarding_status, logo_url, primary_color, contact_whatsapp, contact_email, address, created_at";
const STORE_COLUMNS_LEGACY =
  "id, slug, name, active, logo_url, primary_color, contact_whatsapp, contact_email, address, created_at";

/** Tenants paginados; sem as colunas da 0031, cai para o select legado. */
async function fetchStores(db: unknown): Promise<PagedRows> {
  const build = (columns: string) => () =>
    loose(db)
      .from("stores")
      .select(columns)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true });
  const full = await fetchPaged(build(STORE_COLUMNS), 5000);
  if (full.error && (full.error.code === "42703" || full.error.code === "PGRST204"))
    return fetchPaged(build(STORE_COLUMNS_LEGACY), 5000);
  return full;
}

async function loadOverview(db: unknown): Promise<SaasOverview> {
  const storesRes = await fetchStores(db);
  if (storesRes.error) dbFail("stores", storesRes.error, "Não foi possível listar os tenants.");
  const stores = storesRes.rows;

  // Colunas explícitas: nada de select("*") trazendo hash de
  // verificação, refs de provedor ou ids de usuário para a memória.
  const [planRes, subs, domains, flags, onboarding, grants] = await Promise.all([
    fetchPaged(
      () =>
        loose(db)
          .from("saas_plans")
          .select("id, slug, name, limits, features, price_cents, active, sort_order")
          .order("sort_order", { ascending: true })
          .order("id", { ascending: true }),
      50,
    ),
    fetchPaged(
      () =>
        loose(db)
          .from("tenant_subscriptions")
          .select(
            "id, store_id, plan_id, status, billing_status, trial_ends_at, current_period_end, created_at",
          )
          .order("created_at", { ascending: false })
          .order("id", { ascending: false }),
      10000,
    ),
    fetchPaged(
      () =>
        loose(db)
          .from("tenant_domains")
          .select("id, store_id, domain, kind, status, verified_at")
          .order("store_id", { ascending: true })
          .order("id", { ascending: true }),
      10000,
    ),
    fetchPaged(
      () =>
        loose(db)
          .from("tenant_feature_overrides")
          .select("id, store_id, feature, enabled, expires_at")
          .order("store_id", { ascending: true })
          .order("id", { ascending: true }),
      20000,
    ),
    fetchPaged(
      () =>
        loose(db)
          .from("tenant_onboarding")
          .select("id, store_id, status, checklist")
          .order("store_id", { ascending: true })
          .order("id", { ascending: true }),
      5000,
    ),
    fetchPaged(
      () =>
        loose(db)
          .from("support_access_grants")
          .select(
            "id, store_id, scope, reason, starts_at, expires_at, revoked_at, status, created_at",
          )
          .order("created_at", { ascending: false })
          .order("id", { ascending: false }),
      5000,
    ),
  ]);
  const parts = [planRes, subs, domains, flags, onboarding, grants];
  const migrationApplied = !parts.some((res) => isMissingSaasMigrationError(res.error));
  for (const res of parts) {
    if (res.error && !isMissingSaasMigrationError(res.error))
      dbFail("overview", res.error, "Não foi possível carregar os dados SaaS.");
  }
  const truncated = storesRes.truncated || parts.some((res) => res.truncated);
  if (truncated) console.error("[saas] overview truncado no teto de leitura");

  const { plans } = mergePlans(planRes.rows);
  const planSlugById = new Map(
    planRes.rows
      .filter((r) => str(r.id) && isSaasPlanSlug(r.slug))
      .map((r) => [str(r.id)!, r.slug as SaasPlanSlug]),
  );
  const subsByStore = groupByStore(subs.rows);
  const domainsByStore = groupByStore(domains.rows);
  const flagsByStore = groupByStore(flags.rows);
  const onboardingByStore = groupByStore(onboarding.rows);
  const grantsByStore = groupByStore(grants.rows);
  const now = new Date();

  const tenants: SaasTenantView[] = await mapLimit(stores, 10, async (store) => {
    const storeId = str(store.id) ?? "";
    const storeSubs = subsByStore.get(storeId) ?? [];
    const sub =
      storeSubs.find((r) => CURRENT_SUB_STATUSES.includes(str(r.status) ?? "")) ?? storeSubs[0];
    const planSlug = sub ? (planSlugById.get(str(sub.plan_id) ?? "") ?? null) : null;
    const plan = plans.find((p) => p.slug === planSlug) ?? getSaasPlan(planSlug);
    const flagOverrides: Partial<Record<SaasFeatureKey, boolean>> = {};
    for (const row of flagsByStore.get(storeId) ?? []) {
      const expires = str(row.expires_at);
      const feature = str(row.feature);
      if (
        feature &&
        (SAAS_FEATURE_KEYS as readonly string[]).includes(feature) &&
        typeof row.enabled === "boolean" &&
        (!expires || Date.parse(expires) > now.getTime())
      )
        flagOverrides[feature as SaasFeatureKey] = row.enabled;
    }
    const tenantDomains = (domainsByStore.get(storeId) ?? [])
      .map((r) => ({
        hostname: str(r.domain) ?? "",
        kind: str(r.kind) ?? "custom",
        status: str(r.status) ?? "pending",
        verifiedAt: str(r.verified_at),
      }))
      .filter((d) => d.hostname);
    // Mesmo critério do RPC: domínio desativado não conta no limite.
    const activeDomains = tenantDomains.filter((d) => d.status !== "disabled").length;
    const usage = await usageCounts(db, storeId, activeDomains);
    const checklistRow = (onboardingByStore.get(storeId) ?? [])[0];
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
      onboarding: resolveOnboardingProgress(
        checklist,
        str(checklistRow?.status) ?? str(store.onboarding_status),
      ),
      onboardingStatus: str(checklistRow?.status) ?? str(store.onboarding_status),
      branding: {
        logoUrl: str(store.logo_url),
        primaryColor: str(store.primary_color),
        contactWhatsapp: str(store.contact_whatsapp),
        contactEmail: str(store.contact_email),
        address: str(store.address),
      },
      supportGrants: (grantsByStore.get(storeId) ?? []).map((r) => {
        const grant = {
          id: str(r.id) ?? "",
          scope: (str(r.scope) === "support" ? "support" : "read_only") as SaasSupportScope,
          reason: str(r.reason) ?? "",
          startsAt: str(r.starts_at) ?? "",
          expiresAt: str(r.expires_at) ?? "",
          revokedAt: str(r.revoked_at),
        };
        const dbStatus = str(r.status);
        return {
          ...grant,
          // Status gravado terminal vence o derivado por relógio.
          status:
            dbStatus === "revoked"
              ? ("revoked" as const)
              : dbStatus === "expired"
                ? ("expired" as const)
                : supportGrantStatus(grant, now),
        };
      }),
    };
  });

  return {
    migrationApplied,
    migrationMessage: migrationApplied ? null : SAAS_MIGRATION_MESSAGE,
    truncated,
    plans,
    tenants,
  };
}

interface SaasPlanRow {
  id: string;
  priceCents: number | null;
  currency: string;
  limits: SaasLimits;
}

/** Plano cadastrado e ativo; a leitura já prova a 0031 (sem probe extra). */
async function planBySlug(db: unknown, slug: SaasPlanSlug): Promise<SaasPlanRow> {
  const res = await loose(db)
    .from("saas_plans")
    .select("id, price_cents, currency, limits, active")
    .eq("slug", slug)
    .maybeSingle();
  if (res.error) dbFail("plan-lookup", res.error, "Não foi possível localizar o plano.");
  const row = res.data as Row | null;
  const id = str(row?.id);
  if (!id) throw new Error(`Plano "${slug}" não cadastrado neste ambiente.`);
  if (row?.active === false) throw new Error(`Plano "${slug}" está inativo neste ambiente.`);
  const corePlan = getSaasPlan(slug);
  return {
    id,
    priceCents:
      typeof row?.price_cents === "number" &&
      Number.isInteger(row.price_cents) &&
      row.price_cents >= 0
        ? row.price_cents
        : null,
    currency: str(row?.currency) ?? "BRL",
    limits: corePlan ? normalizeSaasLimits(corePlan, row?.limits) : ({} as SaasLimits),
  };
}

/**
 * Tenant encerrado é terminal também para escrita SaaS. A checagem é
 * "se visível": a RLS de `stores` hoje só mostra loja ativa para quem
 * não é admin global, então linha invisível não bloqueia (quem barra
 * de verdade é a policy/RPC) — mas encerrado visível nunca recebe
 * assinatura/flag/grant novo por cima.
 */
async function assertTenantNotClosed(db: unknown, storeId: string): Promise<void> {
  const res = await loose(db).from("stores").select("id, status").eq("id", storeId).maybeSingle();
  if (res.error) {
    if (res.error.code === "42703" || res.error.code === "PGRST204") return;
    dbFail("tenant-status-check", res.error, "Não foi possível conferir o tenant.");
  }
  if (str((res.data as Row | null)?.status) === "closed")
    throw new Error("Tenant encerrado não pode ser alterado por aqui.");
}

/** Assinatura vigente do tenant (histórico cancelado/encerrado não conta). */
async function currentSubscription(db: unknown, storeId: string): Promise<Row | null> {
  const res = await loose(db)
    .from("tenant_subscriptions")
    .select("id, store_id, plan_id, status, created_at")
    .eq("store_id", storeId)
    .in("status", [...CURRENT_SUB_STATUSES])
    .order("created_at", { ascending: false })
    .limit(1);
  if (res.error) dbFail("subscription-lookup", res.error, "Não foi possível ler a assinatura.");
  return asRows(res.data)[0] ?? null;
}

async function saveSubscription(
  db: unknown,
  userId: string,
  storeId: string,
  patch: Record<string, Json>,
  plan: SaasPlanRow,
): Promise<void> {
  await assertTenantNotClosed(db, storeId);
  const targetStatus = str(patch["status"]) as SaasSubscriptionStatus | null;
  // Snapshot de preço/moeda só quando o plano muda (ou na criação):
  // trocar só o status não reprifica quem já assinou.
  const withSnapshot = (current: Row | null): Record<string, Json> =>
    !current || str(current.plan_id) !== plan.id
      ? { ...patch, price_cents_snapshot: plan.priceCents, currency: plan.currency }
      : patch;

  const attempt = async (): Promise<LooseResult> => {
    const current = await currentSubscription(db, storeId);
    const action = subscriptionSaveAction(Boolean(current?.id), targetStatus);
    if (action === "reject")
      throw new Error("Tenant sem assinatura vigente para cancelar ou encerrar.");
    if (action === "update" && current?.id) {
      const res = await loose(db)
        .from("tenant_subscriptions")
        .update(withSnapshot(current))
        .eq("id", current.id as string)
        .select("id");
      if (!res.error && (!Array.isArray(res.data) || res.data.length === 0))
        throw new Error("Assinatura não encontrada ou alterada por outra operação. Recarregue.");
      return res;
    }
    return loose(db)
      .from("tenant_subscriptions")
      .insert({
        store_id: storeId,
        status: "trialing",
        billing_status: "not_configured",
        trial_starts_at: new Date().toISOString(),
        created_by: userId,
        ...withSnapshot(null),
      })
      .select("id");
  };

  let res = await attempt();
  // Corrida: outra operação criou a vigente entre a leitura e o
  // insert (índice único barra a segunda). Relê e atualiza a vigente.
  if (res.error?.code === "23505") res = await attempt();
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
 * Exportação do superadmin sem PII: RPC `export_tenant_metadata`
 * (0031, auditada) por tenant, achatada para linhas de CSV. Não
 * carrega o overview inteiro (que contaria o uso de todos os tenants
 * para depois a RPC contar de novo). Com a migration aplicada, erro
 * da RPC aparece — nunca cai para linha não auditada em silêncio.
 * Antes da migration, linhas do overview (idem sem PII).
 */
export const exportSaasTenants = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<{ rows: Record<string, string | number>[] }> => {
    await assertPlatformAdmin(context.supabase, context.userId);
    const probe = await loose(context.supabase).from("saas_plans").select("id").limit(1);
    if (probe.error && !isMissingSaasMigrationError(probe.error))
      dbFail("export-probe", probe.error, "Não foi possível exportar os tenants.");
    if (probe.error) {
      const overview = await loadOverview(context.supabase);
      return {
        rows: overview.tenants.map((tenant) =>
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
        ),
      };
    }
    const storesRes = await fetchStores(context.supabase);
    if (storesRes.error)
      dbFail("export-stores", storesRes.error, "Não foi possível exportar os tenants.");
    if (storesRes.truncated)
      throw new Error("Exportação excede o limite de leitura; nenhum CSV parcial foi gerado.");
    const rows = await mapLimit(storesRes.rows, 10, async (store) => {
      const rpc = await loose(context.supabase).rpc("export_tenant_metadata", {
        _store_id: str(store.id) ?? "",
      });
      if (rpc.error || !rpc.data || typeof rpc.data !== "object")
        dbFail(
          "export-tenant",
          rpc.error ?? {},
          "Não foi possível exportar um dos tenants; nenhum CSV parcial foi gerado.",
        );
      const meta = rpc.data as Row;
      const loja = (meta.loja ?? {}) as Row;
      const assinatura = (meta.assinatura ?? {}) as Row;
      const uso = (meta.uso ?? {}) as Row;
      const num = (value: unknown) => (typeof value === "number" ? value : 0);
      return {
        slug: str(loja.slug) ?? str(store.slug) ?? "",
        nome: str(loja.nome) ?? str(store.name) ?? "",
        status: str(loja.status) ?? "",
        ativa: loja.ativa === true ? "sim" : "não",
        plano: str(assinatura.plano) ?? "sem plano",
        assinatura: str(assinatura.status) ?? "sem assinatura",
        billing_status: str(assinatura.billing_status) ?? "",
        preco_centavos:
          typeof assinatura.preco_centavos === "number" ? assinatura.preco_centavos : "",
        produtos: num(uso.products),
        categorias: num(uso.categories),
        pedidos_mes: num(uso.orders_month),
        equipe: num(uso.members),
        dominios: num(uso.domains),
        suporte_ativo: num(meta.suporte_ativo),
      } satisfies Record<string, string | number>;
    });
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
    // Loja única: criação de tenant barrada salvo opt-in explícito do
    // servidor (SAAS_TENANT_CREATION_ENABLED=true). Padrão: barrado.
    if (process.env["SAAS_TENANT_CREATION_ENABLED"] !== "true")
      throw new Error(
        "Criação de novos tenants está desativada (loja única). Nenhum tenant foi criado.",
      );
    const db = loose(context.supabase);
    const plan = await planBySlug(context.supabase, data.planSlug);
    if (data.domain && plan.limits.domains === 0)
      throw new Error(
        "O plano escolhido não permite domínios; crie sem domínio ou troque o plano.",
      );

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
    if (created.error?.code === "23505")
      throw new Error(`Já existe um tenant com o slug "${data.slug}".`);
    if (created.error || !created.data)
      dbFail("tenant-create", created.error ?? {}, "Não foi possível criar o tenant.");
    const storeId = str((created.data as Row).id) ?? "";

    const subscription = await db
      .from("tenant_subscriptions")
      .insert({
        store_id: storeId,
        plan_id: plan.id,
        status: "trialing",
        billing_status: "not_configured",
        price_cents_snapshot: plan.priceCents,
        currency: plan.currency,
        trial_starts_at: new Date().toISOString(),
        created_by: context.userId,
      })
      .select("id");
    if (subscription.error)
      dbFail(
        "subscription-create",
        subscription.error,
        `Tenant "${data.slug}" criado, mas a assinatura falhou; complete pelo painel.`,
      );

    if (data.domain) {
      const domain = await db
        .from("tenant_domains")
        .insert({ store_id: storeId, domain: data.domain, kind: "custom", status: "pending" })
        .select("id");
      if (domain.error?.code === "23505")
        throw new Error(
          `Tenant "${data.slug}" criado, mas o domínio ${data.domain} já está em uso.`,
        );
      if (domain.error)
        dbFail(
          "domain-create",
          domain.error,
          `Tenant "${data.slug}" criado, mas o domínio não foi registrado; adicione pelo painel.`,
        );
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
      dbFail(
        "onboarding-create",
        onboarding.error,
        `Tenant "${data.slug}" criado, mas o onboarding falhou; complete pelo painel.`,
      );

    return { storeId, slug: data.slug };
  });

export const addSaasTenantDomain = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(addTenantDomainSchema, data ?? {}))
  .handler(async ({ context, data }): Promise<{ ok: true }> => {
    await assertPlatformAdmin(context.supabase, context.userId);
    // Sem assinatura vigente não há plano/limite: não registra domínio
    // por cima de tenant cancelado/encerrado/sem assinatura.
    const current = await currentSubscription(context.supabase, data.storeId);
    if (!current) throw new Error("Tenant sem assinatura vigente não recebe domínio novo.");
    const limit = await loose(context.supabase).rpc("assert_tenant_limit", {
      _store_id: data.storeId,
      _resource: "domains",
      _additional: 1,
    });
    if (limit.error)
      dbFail("domain-limit", limit.error, "Não foi possível conferir o limite de domínios.");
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
    const plan = await planBySlug(context.supabase, data.planSlug);
    await saveSubscription(
      context.supabase,
      context.userId,
      data.storeId,
      { plan_id: plan.id },
      plan,
    );
    return { ok: true };
  });

/** Limites são do plano (`saas_plans.limits`): vale para todos os tenants dele. */
export const updateSaasPlanLimits = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(updatePlanLimitsSchema, data ?? {}))
  .handler(async ({ context, data }): Promise<{ ok: true }> => {
    await assertPlatformAdmin(context.supabase, context.userId);
    const corePlan = getSaasPlan(data.planSlug);
    if (!corePlan) throw new Error(`Plano "${data.planSlug}" desconhecido.`);
    const currentRes = await loose(context.supabase)
      .from("saas_plans")
      .select("id, limits")
      .eq("slug", data.planSlug)
      .maybeSingle();
    if (currentRes.error)
      dbFail("plan-limits-read", currentRes.error, "Não foi possível ler os limites do plano.");
    const currentRow = currentRes.data as Row | null;
    if (!str(currentRow?.id))
      throw new Error(`Plano "${data.planSlug}" não cadastrado neste ambiente.`);
    // Patch parcial preserva os demais limites gravados; patch
    // ausente/vazio não grava nada (nunca reseta para o padrão).
    if (!data.limits || Object.keys(data.limits).length === 0) return { ok: true };
    const limits = mergeSaasLimits(corePlan, currentRow?.limits, data.limits);
    const res = await loose(context.supabase)
      .from("saas_plans")
      .update({ limits: limits as Record<string, Json> })
      .eq("id", str(currentRow?.id)!)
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
    await assertTenantNotClosed(context.supabase, data.storeId);
    const res = await loose(context.supabase)
      .from("tenant_feature_overrides")
      .upsert(
        {
          store_id: data.storeId,
          feature: data.flagKey,
          enabled: data.enabled,
          // Override novo sem expiração: sem limpar, um expires_at
          // antigo já vencido fazia a flag nascer expirada.
          expires_at: null,
          reason: null,
          created_by: context.userId,
        },
        { onConflict: "store_id,feature" },
      )
      .select("id");
    if (res.error) dbFail("flag-set", res.error, "Não foi possível salvar a feature flag.");
    if (!Array.isArray(res.data) || res.data.length === 0)
      throw new Error("Feature flag não gravada; recarregue e tente de novo.");
    return { ok: true };
  });

export const updateSaasSubscription = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(updateSubscriptionSchema, data ?? {}))
  .handler(async ({ context, data }): Promise<{ ok: true }> => {
    await assertPlatformAdmin(context.supabase, context.userId);
    const plan = await planBySlug(context.supabase, data.planSlug);
    const patch: Record<string, Json> = { plan_id: plan.id, status: data.status };
    if (data.trialEndsAt !== undefined) patch["trial_ends_at"] = data.trialEndsAt;
    if (data.currentPeriodEnd !== undefined) patch["current_period_end"] = data.currentPeriodEnd;
    // cancelled_at acompanha o status: voltar a vigente limpa a marca.
    patch["cancelled_at"] =
      data.status === "cancelled" || data.status === "closed" ? new Date().toISOString() : null;
    await saveSubscription(context.supabase, context.userId, data.storeId, patch, plan);
    return { ok: true };
  });

export const setSaasOnboardingStep = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(setOnboardingStepSchema, data ?? {}))
  .handler(async ({ context, data }): Promise<{ ok: true }> => {
    await assertPlatformAdmin(context.supabase, context.userId);
    const db = loose(context.supabase);
    const current = await db
      .from("tenant_onboarding")
      .select("id, store_id, status, checklist, started_at")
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
    if (!Array.isArray(storeRes.data) || storeRes.data.length === 0)
      throw new Error(
        "Onboarding salvo, mas o status da loja não sincronizou (sem permissão de escrita em stores).",
      );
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

/**
 * Personalização do tenant (marca/contato em `stores`). Platform
 * admin; a escrita ainda passa pela RLS de `stores` (hoje só
 * `has_role(admin)` grava — platform-only recebe recusa honesta
 * abaixo em vez de sucesso falso, até a policy da plataforma existir).
 * Não exige a 0031: as colunas são da 0008.
 */
export const updateSaasTenantBranding = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(updateTenantBrandingSchema, data ?? {}))
  .handler(async ({ context, data }): Promise<{ ok: true }> => {
    await assertPlatformAdmin(context.supabase, context.userId);
    // Campo ausente preserva o gravado; campo vazio (null do schema)
    // limpa de propósito. Ausente nunca apaga em silêncio.
    const patch: Record<string, Json> = { name: data.name };
    if (data.logoUrl !== undefined) patch["logo_url"] = data.logoUrl;
    if (data.primaryColor !== undefined) patch["primary_color"] = data.primaryColor;
    if (data.contactWhatsapp !== undefined) patch["contact_whatsapp"] = data.contactWhatsapp;
    if (data.contactEmail !== undefined) patch["contact_email"] = data.contactEmail;
    if (data.address !== undefined) patch["address"] = data.address;
    const res = await loose(context.supabase)
      .from("stores")
      .update(patch)
      .eq("id", data.storeId)
      .select("id");
    if (res.error)
      dbFail("tenant-branding", res.error, "Não foi possível salvar a marca do tenant.");
    if (!Array.isArray(res.data) || res.data.length === 0)
      throw new Error(
        "Marca não gravada: tenant não encontrado ou sem permissão de escrita em stores (RLS).",
      );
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
    await assertTenantNotClosed(context.supabase, data.storeId);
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
    const rpc = await loose(context.supabase).rpc("platform_revoke_support_grant", {
      _grant_id: data.grantId,
      _reason: "Revogado pelo superadmin no painel SaaS",
    });
    if (rpc.error) dbFail("grant-revoke", rpc.error, "Não foi possível revogar a concessão.");
    if (rpc.data !== true) throw new Error("Concessão não encontrada ou já encerrada.");
    return { ok: true };
  });
