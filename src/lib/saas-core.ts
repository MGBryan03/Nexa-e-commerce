/**
 * Núcleo puro SaaS / superadmin da plataforma (Fase 39).
 *
 * Sem React, sem banco, sem sessão: planos, limites, features,
 * onboarding, resolução de tenant por host/slug, concessão de suporte
 * com validade e status de assinatura — só regras testáveis.
 *
 * Preço: NENHUM plano tem preço definido aqui (`priceCents: null`).
 * Preço de assinatura é decisão comercial do proprietário e, quando
 * existir, vem do banco/configuração — nunca inventado no código ou
 * na tela. `formatPlanPrice(null)` diz isso explicitamente.
 *
 * Tenant = linha de `stores` (estrutura interna já aplicada, Fases
 * 17/20). Este módulo não expõe PII de cliente final: exportação e
 * listagens usam só slug/nome/plano/status/contagens/domínios.
 */

// ---------------------------------------------------------------------------
// Planos, limites e features
// ---------------------------------------------------------------------------

export const SAAS_PLAN_SLUGS = ["essencial", "profissional", "empresarial"] as const;
export type SaasPlanSlug = (typeof SAAS_PLAN_SLUGS)[number];

/** Mesmas chaves de `saas_plans.limits`/`tenant_usage_counts` (0031). */
export const SAAS_LIMIT_KEYS = [
  "products",
  "categories",
  "orders_month",
  "members",
  "domains",
] as const;
export type SaasLimitKey = (typeof SAAS_LIMIT_KEYS)[number];

/** Limite `null` = sem teto definido para o plano (ilimitado). */
export type SaasLimits = Record<SaasLimitKey, number | null>;

/** Mesmas chaves de `saas_plans.features` (migration 0031). */
export const SAAS_FEATURE_KEYS = [
  "catalogo",
  "pedidos",
  "pwa",
  "entrega_local",
  "promocoes_cupons",
  "fidelidade",
  "crm",
  "bi_relatorios",
  "assistente_compras",
  "integracoes_erp",
  "dominio_personalizado",
  "suporte_prioritario",
] as const;
export type SaasFeatureKey = (typeof SAAS_FEATURE_KEYS)[number];
export type SaasFeatures = Record<SaasFeatureKey, boolean>;

export const SAAS_FEATURE_LABELS: Record<SaasFeatureKey, string> = {
  catalogo: "Catálogo",
  pedidos: "Pedidos e checkout",
  pwa: "PWA instalável",
  entrega_local: "Entrega local",
  promocoes_cupons: "Promoções e cupons",
  fidelidade: "Fidelidade e recorrências",
  crm: "CRM e atendimento",
  bi_relatorios: "BI e relatórios",
  assistente_compras: "Assistente de compras",
  integracoes_erp: "Integrações ERP/PDV",
  dominio_personalizado: "Domínio próprio",
  suporte_prioritario: "Suporte prioritário",
};

export const SAAS_LIMIT_LABELS: Record<SaasLimitKey, string> = {
  products: "Produtos",
  categories: "Categorias",
  members: "Membros da equipe",
  orders_month: "Pedidos/mês",
  domains: "Domínios",
};

export interface SaasPlan {
  slug: SaasPlanSlug;
  name: string;
  limits: SaasLimits;
  features: SaasFeatures;
  /** Sempre `null` no código: preço não definido, nunca inventado. */
  priceCents: number | null;
}

const features = (on: readonly SaasFeatureKey[]): SaasFeatures =>
  Object.fromEntries(SAAS_FEATURE_KEYS.map((key) => [key, on.includes(key)])) as SaasFeatures;

export const SAAS_PLANS: readonly SaasPlan[] = Object.freeze([
  {
    slug: "essencial",
    name: "Essencial",
    limits: { products: 1000, categories: 100, orders_month: 1000, members: 5, domains: 1 },
    features: features(["catalogo", "pedidos", "pwa", "entrega_local"]),
    priceCents: null,
  },
  {
    slug: "profissional",
    name: "Profissional",
    limits: { products: 5000, categories: 300, orders_month: 5000, members: 15, domains: 3 },
    features: features([
      "catalogo",
      "pedidos",
      "pwa",
      "entrega_local",
      "promocoes_cupons",
      "fidelidade",
      "bi_relatorios",
      "assistente_compras",
      "dominio_personalizado",
    ]),
    priceCents: null,
  },
  {
    slug: "empresarial",
    name: "Empresarial",
    limits: { products: null, categories: null, orders_month: null, members: null, domains: null },
    features: features(SAAS_FEATURE_KEYS),
    priceCents: null,
  },
]);

export function isSaasPlanSlug(value: unknown): value is SaasPlanSlug {
  return typeof value === "string" && (SAAS_PLAN_SLUGS as readonly string[]).includes(value);
}

export function getSaasPlan(slug: unknown): SaasPlan | null {
  return SAAS_PLANS.find((plan) => plan.slug === slug) ?? null;
}

/** Sem preço cadastrado, a tela diz isso — nunca um valor presumido. */
export function formatPlanPrice(priceCents: number | null | undefined): string {
  if (priceCents == null || !Number.isFinite(priceCents) || priceCents < 0)
    return "Preço não definido";
  // Centavos são inteiros por contrato; fração vinda de fora arredonda
  // para o centavo, nunca vira fração de centavo na tela.
  return (Math.round(priceCents) / 100).toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
  });
}

/**
 * Normaliza limites vindos do banco (jsonb) sobre os do plano:
 * só chaves conhecidas, inteiro ≥ 0 ou `null` (ilimitado); qualquer
 * outro valor é ignorado e vale o padrão do plano.
 */
export function normalizeSaasLimits(plan: SaasPlan, raw: unknown): SaasLimits {
  const out: SaasLimits = { ...plan.limits };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  const record = raw as Record<string, unknown>;
  for (const key of SAAS_LIMIT_KEYS) {
    const value = record[key];
    if (value === null) out[key] = null;
    else if (typeof value === "number" && Number.isInteger(value) && value >= 0) out[key] = value;
  }
  return out;
}

/**
 * Aplica um patch parcial de limites sobre os limites ATUAIS do plano
 * no banco (não sobre o catálogo do código): chave ausente no patch
 * preserva o valor gravado. Sem isto, salvar só `products` resetava
 * os demais limites customizados para o padrão do código.
 */
export function mergeSaasLimits(
  plan: SaasPlan,
  currentRaw: unknown,
  patch: Partial<Record<SaasLimitKey, number | null>> | null | undefined,
): SaasLimits {
  const out = normalizeSaasLimits(plan, currentRaw);
  if (!patch) return out;
  for (const key of SAAS_LIMIT_KEYS) {
    const value = patch[key];
    if (value === null) out[key] = null;
    else if (typeof value === "number" && Number.isInteger(value) && value >= 0) out[key] = value;
  }
  return out;
}

export interface SaasLimitCheck {
  allowed: boolean;
  limit: number | null;
  usage: number;
  /** Quanto ainda cabe após o incremento; `null` quando ilimitado. */
  remaining: number | null;
  /** Percentual de uso (0–100+); `null` quando ilimitado ou limite 0 sem uso. */
  percent: number | null;
  status: "ok" | "warning" | "full" | "unlimited";
}

/** O uso atual + incremento cabe no limite do plano? */
export function checkSaasLimit(
  limits: SaasLimits,
  key: SaasLimitKey,
  usage: number,
  increment = 1,
): SaasLimitCheck {
  const rawLimit = limits[key];
  const safeUsage = Number.isFinite(usage) && usage > 0 ? Math.floor(usage) : 0;
  // Incremento fracionário conta como 1 recurso inteiro (ceil), nunca 0:
  // com uso no teto, 0,5 recurso novo não pode passar como "cabe".
  const safeIncrement = Number.isFinite(increment) && increment > 0 ? Math.ceil(increment) : 0;
  if (rawLimit === null)
    return {
      allowed: true,
      limit: null,
      usage: safeUsage,
      remaining: null,
      percent: null,
      status: "unlimited",
    };
  // Limite inválido (NaN/negativo/fração) falha fechado como teto 0,
  // nunca libera por comparação com NaN nem devolve percent NaN.
  const limit =
    typeof rawLimit === "number" && Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.floor(rawLimit)
      : 0;
  const remaining = Math.max(0, limit - safeUsage - safeIncrement);
  const percent = limit === 0 ? (safeUsage > 0 ? 100 : 0) : Math.round((safeUsage / limit) * 100);
  const allowed = safeUsage + safeIncrement <= limit;
  const status = !allowed || safeUsage >= limit ? "full" : percent >= 80 ? "warning" : "ok";
  return { allowed, limit, usage: safeUsage, remaining, percent, status };
}

/**
 * Features efetivas = plano + overrides (flags por tenant).
 * Override só vale para chave conhecida e booleano; o resto é ignorado
 * (flag desconhecida no banco nunca liga nada por acidente).
 */
export function resolveSaasFeatures(
  plan: SaasPlan,
  overrides?: Partial<Record<string, unknown>> | null,
): SaasFeatures {
  const out: SaasFeatures = { ...plan.features };
  if (!overrides) return out;
  for (const key of SAAS_FEATURE_KEYS) {
    const value = overrides[key];
    if (typeof value === "boolean") out[key] = value;
  }
  return out;
}

export function isSaasFeatureEnabled(
  plan: SaasPlan,
  key: SaasFeatureKey,
  overrides?: Partial<Record<string, unknown>> | null,
): boolean {
  return resolveSaasFeatures(plan, overrides)[key];
}

// ---------------------------------------------------------------------------
// Assinatura (status, sem preço)
// ---------------------------------------------------------------------------

export const SAAS_SUBSCRIPTION_STATUSES = [
  "trialing",
  "active",
  "past_due",
  "suspended",
  "cancelled",
  "closed",
] as const;
export type SaasSubscriptionStatus = (typeof SAAS_SUBSCRIPTION_STATUSES)[number];

/**
 * Status que contam como assinatura vigente — mesmo conjunto do índice
 * único `tenant_subscriptions_one_current` (0031): no máximo uma por
 * tenant. `cancelled`/`closed` são histórico, nunca "a vigente".
 */
export const SAAS_CURRENT_SUBSCRIPTION_STATUSES = [
  "trialing",
  "active",
  "past_due",
  "suspended",
] as const;

export function isCurrentSubscriptionStatus(value: unknown): boolean {
  return (SAAS_CURRENT_SUBSCRIPTION_STATUSES as readonly unknown[]).includes(value);
}

/**
 * Como salvar uma assinatura sem ressuscitar histórico: com vigente,
 * atualiza no lugar; sem vigente, cria linha nova — exceto cancelar/
 * encerrar sem vigente, que é recusado (não se fabrica uma assinatura
 * já cancelada nem se reabre a encerrada).
 */
export function subscriptionSaveAction(
  hasCurrent: boolean,
  targetStatus: SaasSubscriptionStatus | null | undefined,
): "update" | "insert" | "reject" {
  if (hasCurrent) return "update";
  if (targetStatus === "cancelled" || targetStatus === "closed") return "reject";
  return "insert";
}

export const SAAS_SUBSCRIPTION_LABELS: Record<string, string> = {
  trialing: "Teste",
  active: "Ativa",
  past_due: "Pagamento pendente",
  suspended: "Suspensa",
  cancelled: "Cancelada",
  closed: "Encerrada",
  trial_expired: "Teste encerrado",
  none: "Sem assinatura",
};

export interface SaasSubscription {
  planSlug: SaasPlanSlug | null;
  status: SaasSubscriptionStatus | null;
  trialEndsAt: string | null;
  currentPeriodEnd: string | null;
}

/**
 * Status efetivo numa data: teste vencido vira `trial_expired` e
 * período ativo vencido vira `past_due` (derivado, sem escrever no
 * banco). Sem assinatura registrada → `none`, nunca presumida ativa.
 */
export function effectiveSubscriptionStatus(
  subscription: SaasSubscription | null | undefined,
  now: Date = new Date(),
): SaasSubscriptionStatus | "trial_expired" | "none" {
  // Status fora do conjunto conhecido (dado corrompido/cast errado)
  // nunca é presumido operante: vale como sem assinatura.
  if (
    !subscription?.status ||
    !(SAAS_SUBSCRIPTION_STATUSES as readonly string[]).includes(subscription.status)
  )
    return "none";
  const t = now.getTime();
  if (subscription.status === "trialing" && subscription.trialEndsAt) {
    const end = Date.parse(subscription.trialEndsAt);
    if (Number.isFinite(end) && end < t) return "trial_expired";
  }
  if (subscription.status === "active" && subscription.currentPeriodEnd) {
    const end = Date.parse(subscription.currentPeriodEnd);
    if (Number.isFinite(end) && end < t) return "past_due";
  }
  return subscription.status;
}

/** Tenant pode operar a loja? Pendente tem carência; suspenso/cancelado não. */
export function canTenantOperate(
  subscription: SaasSubscription | null | undefined,
  now: Date = new Date(),
): boolean {
  const status = effectiveSubscriptionStatus(subscription, now);
  return status === "trialing" || status === "active" || status === "past_due";
}

// ---------------------------------------------------------------------------
// Onboarding
// ---------------------------------------------------------------------------

export const SAAS_ONBOARDING_STEPS = [
  { key: "tenant_criado", label: "Tenant criado" },
  { key: "perfil_marca", label: "Perfil e marca da loja" },
  { key: "dominio", label: "Domínio/subdomínio configurado" },
  { key: "catalogo", label: "Catálogo importado" },
  { key: "entrega", label: "Entrega e regiões configuradas" },
  { key: "pagamento", label: "Formas de pagamento configuradas" },
  { key: "equipe", label: "Equipe convidada" },
  { key: "loja_operando", label: "Loja publicada (go-live)" },
] as const;
export type SaasOnboardingStepKey = (typeof SAAS_ONBOARDING_STEPS)[number]["key"];

export function isSaasOnboardingStepKey(value: unknown): value is SaasOnboardingStepKey {
  return typeof value === "string" && SAAS_ONBOARDING_STEPS.some((step) => step.key === value);
}

export interface SaasOnboardingProgress {
  done: number;
  total: number;
  percent: number;
  complete: boolean;
  /** Próxima etapa pendente na ordem combinada; `null` quando completo. */
  nextStep: SaasOnboardingStepKey | null;
  completed: SaasOnboardingStepKey[];
}

/**
 * Progresso a partir do checklist gravado + status do onboarding.
 * Tenant migrado/backfill (Mercado Matos, 0031) tem status
 * `completed` mas checklist só com `loja_operando`: sem isto a UI
 * mostrava 13% para uma loja já operando. Status concluído = 100%.
 */
export function resolveOnboardingProgress(
  checklist: Record<string, unknown> | null | undefined,
  status: unknown,
): SaasOnboardingProgress {
  if (status === "completed")
    return onboardingProgress(SAAS_ONBOARDING_STEPS.map((step) => step.key));
  return onboardingProgress(
    SAAS_ONBOARDING_STEPS.filter((step) => checklist?.[step.key] === true).map((s) => s.key),
  );
}

/** Progresso a partir das etapas concluídas (desconhecidas/duplicadas ignoradas). */
export function onboardingProgress(
  completedKeys: readonly unknown[] | null | undefined,
): SaasOnboardingProgress {
  const completed = SAAS_ONBOARDING_STEPS.map((s) => s.key).filter((key) =>
    (completedKeys ?? []).includes(key),
  );
  const total = SAAS_ONBOARDING_STEPS.length;
  const nextStep = SAAS_ONBOARDING_STEPS.find((s) => !completed.includes(s.key))?.key ?? null;
  return {
    done: completed.length,
    total,
    percent: Math.round((completed.length / total) * 100),
    complete: nextStep === null,
    nextStep,
    completed,
  };
}

// ---------------------------------------------------------------------------
// Slug e resolução de tenant por host/slug
// ---------------------------------------------------------------------------

/** Slugs que nunca podem ser de tenant (rotas/áreas da plataforma). */
export const RESERVED_TENANT_SLUGS: ReadonlySet<string> = new Set([
  "admin",
  "api",
  "app",
  "www",
  "loja",
  "conta",
  "checkout",
  "carrinho",
  "suporte",
  "platform",
  "plataforma",
  "saas",
  "superadmin",
  "login",
  "cadastro",
  "static",
  "assets",
]);

const TENANT_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])?$/;

export function isValidTenantSlug(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 3 &&
    value.length <= 63 &&
    TENANT_SLUG_RE.test(value) &&
    !RESERVED_TENANT_SLUGS.has(value)
  );
}

/** Nome da loja → slug sugerido (sem acento, hífens, teto de 63). */
export function slugifyTenantName(name: string): string {
  return name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63)
    .replace(/-+$/g, "");
}

/**
 * Normaliza um host vindo de header/URL: tira esquema, porta, caminho,
 * ponto final e caixa. Retorna `null` para host inválido (rótulo
 * vazio, caractere fora de `[a-z0-9-]`, hífen nas pontas).
 */
export function normalizeHostname(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let host = raw.trim().toLowerCase();
  if (!host) return null;
  host = host.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  host = host.split(/[/?#]/)[0] ?? "";
  host = host.split("@").pop() ?? "";
  host = host.replace(/:\d+$/, "").replace(/\.$/, "");
  if (!host || host.length > 253) return null;
  const labels = host.split(".");
  for (const label of labels) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) return null;
  }
  return host;
}

/**
 * Domínio registrável para um tenant: hostname normalizado com pelo
 * menos dois rótulos e TLD alfabético (ou punycode) — recusa
 * `localhost`, IP (`127.0.0.1`) e rótulo único, que a constraint de
 * `tenant_domains` (0031) também recusa. É mais estrito que
 * `normalizeHostname`, que serve para ler host de requisição.
 */
export function isValidTenantDomain(value: unknown): value is string {
  const host = normalizeHostname(value);
  // Só caixa/espaço nas pontas são tolerados: esquema, porta, caminho
  // ou userinfo mudariam o host em silêncio e são recusados aqui.
  if (!host || typeof value !== "string" || host !== value.trim().toLowerCase()) return false;
  const labels = host.split(".");
  if (labels.length < 2) return false;
  const tld = labels[labels.length - 1] ?? "";
  return /^[a-z]{2,}$/.test(tld) || /^xn--[a-z0-9-]+$/.test(tld);
}

/**
 * Início do mês corrente em America/Sao_Paulo (fuso da loja, mesmo
 * do RPC `tenant_usage_counts`), como instante UTC. Sem horário de
 * verão desde 2019, o deslocamento é fixo em UTC-3.
 */
export function startOfMonthSaoPaulo(now: Date = new Date()): Date {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(now);
  const year = Number(parts.find((p) => p.type === "year")?.value);
  const month = Number(parts.find((p) => p.type === "month")?.value);
  return new Date(Date.UTC(year, month - 1, 1, 3, 0, 0, 0));
}

export interface SaasTenantRef {
  slug: string;
  /** Hostnames próprios do tenant (domínio customizado), já normalizados ou não. */
  domains?: readonly string[];
  active?: boolean;
}

export type TenantResolution =
  | { kind: "tenant"; slug: string; source: "custom-domain" | "subdomain" | "path-slug" }
  | { kind: "platform" }
  | { kind: "conflict"; hostSlug: string; pathSlug: string }
  | { kind: "unknown" };

/**
 * Resolve o tenant de uma requisição. Precedência: domínio próprio
 * exato > subdomínio `<slug>.<domínio-da-plataforma>` > slug no
 * caminho (`/loja/<slug>/...`). Host da plataforma (apex/`www`) sem
 * slug no caminho é a própria plataforma, não um tenant. Host e
 * caminho apontando para tenants diferentes é conflito explícito —
 * nunca escolhe um em silêncio (cache/isolamento entre tenants).
 * Tenant inativo não resolve.
 */
export function resolveTenant(input: {
  host?: unknown;
  path?: unknown;
  platformDomain?: unknown;
  tenants: readonly SaasTenantRef[];
}): TenantResolution {
  const host = normalizeHostname(input.host);
  const platformDomain = normalizeHostname(input.platformDomain);
  const active = input.tenants.filter((t) => t.active !== false);

  let hostSlug: string | null = null;
  let hostSource: "custom-domain" | "subdomain" | null = null;
  let ambiguous = false;
  if (host) {
    const byDomain = active.filter((t) =>
      (t.domains ?? []).some((domain) => normalizeHostname(domain) === host),
    );
    if (byDomain.length > 1) {
      // Mesmo domínio em dois tenants ativos é dado conflitante:
      // falha fechado, nunca "o primeiro da lista vence".
      ambiguous = true;
    } else if (byDomain.length === 1) {
      hostSlug = byDomain[0]!.slug;
      hostSource = "custom-domain";
    } else if (platformDomain && host.endsWith(`.${platformDomain}`)) {
      const label = host.slice(0, -(platformDomain.length + 1));
      // Só um rótulo vira slug (a.b.plataforma não é tenant "a.b") e
      // slug reservado não resolve nem se existir tenant legado com ele.
      if (!label.includes(".") && isValidTenantSlug(label)) {
        const matches = active.filter((t) => t.slug === label);
        if (matches.length > 1) ambiguous = true;
        else if (matches.length === 1) {
          hostSlug = label;
          hostSource = "subdomain";
        }
      }
    }
  }
  if (ambiguous) return { kind: "unknown" };

  const pathSlug = parseTenantSlugFromPath(input.path);
  const pathMatches = pathSlug ? active.filter((t) => t.slug === pathSlug) : [];
  if (pathMatches.length > 1) return { kind: "unknown" };
  const pathTenant = pathMatches.length === 1 ? pathSlug : null;

  if (hostSlug && pathTenant && hostSlug !== pathTenant)
    return { kind: "conflict", hostSlug, pathSlug: pathTenant };
  if (hostSlug && hostSource) return { kind: "tenant", slug: hostSlug, source: hostSource };
  if (pathTenant) return { kind: "tenant", slug: pathTenant, source: "path-slug" };
  if (host && platformDomain && (host === platformDomain || host === `www.${platformDomain}`))
    return { kind: "platform" };
  return { kind: "unknown" };
}

/** `/loja/<slug>/...` → slug válido; qualquer outro caminho → `null`. */
export function parseTenantSlugFromPath(path: unknown): string | null {
  if (typeof path !== "string") return null;
  const match = /^\/loja\/([a-z0-9-]{3,63})(?:\/|$)/.exec(path);
  const slug = match?.[1];
  return slug && isValidTenantSlug(slug) ? slug : null;
}

// ---------------------------------------------------------------------------
// Concessão de suporte (support grant) com validade
// ---------------------------------------------------------------------------

export const SAAS_SUPPORT_SCOPES = ["read_only", "support"] as const;
export type SaasSupportScope = (typeof SAAS_SUPPORT_SCOPES)[number];

/** Teto de validade de uma concessão de suporte: 168 horas (7 dias, como a 0031). */
export const SAAS_SUPPORT_GRANT_MAX_HOURS = 168;

export interface SaasSupportGrant {
  scope: SaasSupportScope;
  reason: string;
  startsAt: string;
  expiresAt: string;
  revokedAt?: string | null;
}

export type SaasSupportGrantStatus = "scheduled" | "active" | "expired" | "revoked" | "invalid";

export function supportGrantStatus(
  grant: SaasSupportGrant,
  now: Date = new Date(),
): SaasSupportGrantStatus {
  if (grant.revokedAt) return "revoked";
  const start = Date.parse(grant.startsAt);
  const end = Date.parse(grant.expiresAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return "invalid";
  const t = now.getTime();
  if (t < start) return "scheduled";
  if (t >= end) return "expired";
  return "active";
}

export function isSupportGrantActive(grant: SaasSupportGrant, now: Date = new Date()): boolean {
  return supportGrantStatus(grant, now) === "active";
}

/**
 * Valida uma nova concessão: motivo registrado (auditoria), escopo
 * conhecido, janela futura/presente e validade ≤ 168h. Retorna a lista
 * de problemas (vazia = válida) para a UI/servidor mostrarem todos.
 */
export function validateSupportGrant(
  input: { scope: unknown; reason: unknown; startsAt: unknown; expiresAt: unknown },
  now: Date = new Date(),
): string[] {
  const problems: string[] = [];
  if (!(SAAS_SUPPORT_SCOPES as readonly unknown[]).includes(input.scope))
    problems.push("Escopo de suporte inválido (read_only ou support).");
  if (typeof input.reason !== "string" || input.reason.trim().length < 10)
    problems.push("Informe o motivo do acesso de suporte (mínimo 10 caracteres).");
  else if (input.reason.trim().length > 500)
    problems.push("Motivo do acesso de suporte com no máximo 500 caracteres.");
  const start = typeof input.startsAt === "string" ? Date.parse(input.startsAt) : NaN;
  const end = typeof input.expiresAt === "string" ? Date.parse(input.expiresAt) : NaN;
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    problems.push("Informe início e validade da concessão.");
  } else {
    if (end <= start) problems.push("A validade precisa ser depois do início.");
    if (end <= now.getTime()) problems.push("A concessão já nasceria vencida.");
    if (end - start > SAAS_SUPPORT_GRANT_MAX_HOURS * 60 * 60 * 1000)
      problems.push(`Validade máxima de ${SAAS_SUPPORT_GRANT_MAX_HOURS} horas por concessão.`);
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Exportação sem PII
// ---------------------------------------------------------------------------

export interface SaasTenantSummary {
  slug: string;
  name: string;
  active: boolean;
  planSlug: SaasPlanSlug | null;
  subscriptionStatus: string;
  domains: readonly string[];
  usage: Partial<Record<SaasLimitKey, number>>;
  onboardingPercent: number;
}

/**
 * Linha de exportação do superadmin: só dados do tenant/assinatura e
 * contagens. Contato, endereço e qualquer PII de cliente final ficam
 * fora por construção (a função nem recebe esses campos).
 */
export function tenantExportRow(tenant: SaasTenantSummary): Record<string, string | number> {
  return {
    slug: tenant.slug,
    nome: tenant.name,
    ativo: tenant.active ? "sim" : "não",
    plano: tenant.planSlug ?? "sem plano",
    assinatura: SAAS_SUBSCRIPTION_LABELS[tenant.subscriptionStatus] ?? tenant.subscriptionStatus,
    dominios: tenant.domains.join(" "),
    produtos: tenant.usage.products ?? 0,
    categorias: tenant.usage.categories ?? 0,
    equipe: tenant.usage.members ?? 0,
    pedidos_mes: tenant.usage.orders_month ?? 0,
    onboarding_percent: tenant.onboardingPercent,
  };
}
