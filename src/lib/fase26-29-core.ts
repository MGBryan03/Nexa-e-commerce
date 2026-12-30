/**
 * Fases 26–29 (auditoria comercial) — núcleo puro.
 *
 * 26 painel do proprietário: indicadores clicáveis, ordem/escolha
 *    persistida, metas dia/mês, abertura/fechamento e alertas por
 *    prioridade — só sobre números reais vindos do servidor.
 * 27 editor visual: configuração versionável da vitrine (seções,
 *    departamentos, destaques, banners, cores/logo, menus, avisos,
 *    rodapé, campanhas sazonais), com o padrão Mercado Matos vermelho
 *    intacto quando nada foi publicado.
 * 28 cadastro rápido: validação essencial, duplicidade, incompletos,
 *    código de barras (câmera/USB digitam no mesmo campo) e rascunho.
 * 29 BI comercial: rentabilidade/margem/parados, ABC, reposição a
 *    partir da venda média real, abandono e tempos — sem correlação
 *    causal e sem inventar canal físico sem integração real.
 *
 * Sem I/O e sem relógio implícito: `now` sempre entra por parâmetro.
 */

// ---------------------------------------------------------------------------
// Fase 26 — indicadores do proprietário
// ---------------------------------------------------------------------------

export type OwnerIndicatorKey =
  | "revenue"
  | "orders"
  | "avg_ticket"
  | "received"
  | "overdue_orders"
  | "critical_stock"
  | "no_photo"
  | "invalid_price"
  | "pending_payments"
  | "inactive_customers"
  | "abandoned_carts"
  | "pending_deliveries"
  | "stock_divergences"
  | "integration_failures";

export interface OwnerIndicatorDef {
  key: OwnerIndicatorKey;
  label: string;
  /** Módulo do /admin que resolve a pendência. */
  module: string;
  /** Foco aplicado no módulo de destino (deep-link `foco=`). */
  focus: string;
  actionLabel: string;
  /** true = número maior é pior (alerta invertido). */
  invert?: boolean;
}

export const OWNER_INDICATORS: readonly OwnerIndicatorDef[] = [
  {
    key: "revenue",
    label: "Faturamento confirmado",
    module: "pedidos",
    focus: "confirmados",
    actionLabel: "Abrir pedidos",
  },
  {
    key: "orders",
    label: "Pedidos confirmados",
    module: "pedidos",
    focus: "confirmados",
    actionLabel: "Abrir pedidos",
  },
  {
    key: "avg_ticket",
    label: "Ticket médio",
    module: "relatorios",
    focus: "vendas",
    actionLabel: "Abrir relatórios",
  },
  {
    key: "received",
    label: "Recebido líquido",
    module: "financeiro",
    focus: "conciliacao",
    actionLabel: "Abrir conciliação",
  },
  {
    key: "overdue_orders",
    label: "Pedidos atrasados",
    module: "pedidos",
    focus: "atrasados",
    actionLabel: "Abrir pedidos atrasados",
    invert: true,
  },
  {
    key: "critical_stock",
    label: "Estoque crítico",
    module: "estoque",
    focus: "reposicao",
    actionLabel: "Abrir lista de reposição",
    invert: true,
  },
  {
    key: "no_photo",
    label: "Produtos sem foto",
    module: "midia",
    focus: "sem-foto",
    actionLabel: "Abrir editor de mídia",
    invert: true,
  },
  {
    key: "invalid_price",
    label: "Produtos sem preço válido",
    module: "produtos",
    focus: "preco-invalido",
    actionLabel: "Abrir correção de cadastro",
    invert: true,
  },
  {
    key: "pending_payments",
    label: "Pagamentos pendentes",
    module: "financeiro",
    focus: "conciliacao",
    actionLabel: "Abrir conciliação",
    invert: true,
  },
  {
    key: "inactive_customers",
    label: "Clientes inativos (60+ dias)",
    module: "clientes",
    focus: "inativos",
    actionLabel: "Abrir CRM",
    invert: true,
  },
  {
    key: "abandoned_carts",
    label: "Carrinhos abandonados",
    module: "clientes",
    focus: "carrinhos-abandonados",
    actionLabel: "Abrir recuperação autorizada",
    invert: true,
  },
  {
    key: "pending_deliveries",
    label: "Entregas pendentes",
    module: "entregas",
    focus: "pendentes",
    actionLabel: "Abrir logística",
    invert: true,
  },
  {
    key: "stock_divergences",
    label: "Divergências de estoque",
    module: "estoque",
    focus: "inventario",
    actionLabel: "Abrir inventário",
    invert: true,
  },
  {
    key: "integration_failures",
    label: "Falhas de integração",
    module: "integracoes",
    focus: "sincronizacao",
    actionLabel: "Abrir sincronização",
    invert: true,
  },
] as const;

export const OWNER_INDICATOR_KEYS = OWNER_INDICATORS.map((i) => i.key);

export interface DashboardPreferences {
  /** Ordem escolhida (arrastar); chaves desconhecidas são descartadas. */
  order: OwnerIndicatorKey[];
  /** Indicadores ocultos pelo proprietário. */
  hidden: OwnerIndicatorKey[];
  /** Metas em centavos inteiros; null = sem meta definida. */
  dailyGoalCents: number | null;
  monthlyGoalCents: number | null;
}

export const DEFAULT_DASHBOARD_PREFERENCES: DashboardPreferences = {
  order: [...OWNER_INDICATOR_KEYS],
  hidden: [],
  dailyGoalCents: null,
  monthlyGoalCents: null,
};

const isIndicatorKey = (v: unknown): v is OwnerIndicatorKey =>
  typeof v === "string" && (OWNER_INDICATOR_KEYS as string[]).includes(v);

const goalCents = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : null;

/** Normaliza preferências vindas do servidor/localStorage sem confiar nelas. */
export function normalizeDashboardPreferences(raw: unknown): DashboardPreferences {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const seen = new Set<OwnerIndicatorKey>();
  const order: OwnerIndicatorKey[] = [];
  for (const k of Array.isArray(r["order"]) ? r["order"] : []) {
    if (isIndicatorKey(k) && !seen.has(k)) {
      seen.add(k);
      order.push(k);
    }
  }
  // Indicador novo entra no fim, nunca some por preferência antiga.
  for (const k of OWNER_INDICATOR_KEYS) if (!seen.has(k)) order.push(k);
  const hidden = (Array.isArray(r["hidden"]) ? r["hidden"] : []).filter(isIndicatorKey);
  return {
    order,
    hidden: [...new Set(hidden)],
    dailyGoalCents: goalCents(r["dailyGoalCents"] ?? r["daily_goal_cents"]),
    monthlyGoalCents: goalCents(r["monthlyGoalCents"] ?? r["monthly_goal_cents"]),
  };
}

/** Move um indicador (arrastar ou botões subir/descer — acessível). */
export function moveIndicator(
  order: readonly OwnerIndicatorKey[],
  key: OwnerIndicatorKey,
  toIndex: number,
): OwnerIndicatorKey[] {
  const list = [...order];
  const from = list.indexOf(key);
  if (from < 0) return list;
  const [item] = list.splice(from, 1);
  const target = Math.max(0, Math.min(list.length, Math.trunc(toIndex)));
  list.splice(target, 0, item as OwnerIndicatorKey);
  return list;
}

export interface GoalProgress {
  goalCents: number;
  achievedCents: number;
  /** 0–100+ (pode passar de 100); null nunca: meta é > 0 por construção. */
  percent: number;
  remainingCents: number;
  reached: boolean;
}

/** Progresso da meta sobre faturamento confirmado real (centavos). */
export function goalProgress(achievedCents: number, goal: number | null): GoalProgress | null {
  if (goal == null || goal <= 0 || !Number.isFinite(achievedCents)) return null;
  const achieved = Math.max(0, Math.round(achievedCents));
  return {
    goalCents: goal,
    achievedCents: achieved,
    percent: Math.round((achieved / goal) * 1000) / 10,
    remainingCents: Math.max(0, goal - achieved),
    reached: achieved >= goal,
  };
}

export type AlertPriority = "critical" | "warning" | "info";
export interface OwnerAlert {
  id: string;
  priority: AlertPriority;
  message: string;
  module: string;
  focus: string;
}

const PRIORITY_RANK: Record<AlertPriority, number> = { critical: 0, warning: 1, info: 2 };

/** Alertas ordenados por prioridade (crítico primeiro), estáveis no empate. */
export function sortOwnerAlerts(alerts: readonly OwnerAlert[]): OwnerAlert[] {
  return alerts
    .map((a, i) => ({ a, i }))
    .sort((x, y) => PRIORITY_RANK[x.a.priority] - PRIORITY_RANK[y.a.priority] || x.i - y.i)
    .map(({ a }) => a);
}

export interface DaySummaryInput {
  /** Faturamento confirmado de hoje (reais) e pedidos confirmados hoje. */
  revenueToday: number;
  ordersToday: number;
  pendingConfirmation: number;
  deliveriesTodayTotal: number;
  deliveriesTodayDone: number;
  overdueDeliveries: number;
  criticalStock: number;
  outOfStock: number;
  /** null = fonte indisponível (migration/integração), nunca zero inventado. */
  pendingPayments: number | null;
  integrationFailures: number | null;
}

export interface DaySummary {
  opening: string[];
  closing: string[];
  alerts: OwnerAlert[];
}

/**
 * Resumos de abertura/fechamento derivados só dos números reais.
 * Fonte indisponível vira frase explícita, não zero.
 */
export function buildDaySummary(input: DaySummaryInput): DaySummary {
  const opening: string[] = [];
  const closing: string[] = [];
  const alerts: OwnerAlert[] = [];
  opening.push(
    input.pendingConfirmation > 0
      ? `${input.pendingConfirmation} pedido(s) aguardando confirmação para começar o dia.`
      : "Nenhum pedido aguardando confirmação.",
  );
  opening.push(
    input.deliveriesTodayTotal > 0
      ? `${input.deliveriesTodayTotal} entrega(s) programada(s) para hoje (${input.deliveriesTodayDone} concluída(s)).`
      : "Nenhuma entrega programada para hoje.",
  );
  if (input.overdueDeliveries > 0) {
    opening.push(`${input.overdueDeliveries} entrega(s) de dias anteriores ainda aberta(s).`);
    alerts.push({
      id: "overdue_deliveries",
      priority: "critical",
      message: `${input.overdueDeliveries} entrega(s) atrasada(s) aguardando conclusão.`,
      module: "pedidos",
      focus: "atrasados",
    });
  }
  if (input.outOfStock > 0)
    alerts.push({
      id: "out_of_stock",
      priority: "critical",
      message: `${input.outOfStock} produto(s) ativo(s) esgotado(s).`,
      module: "estoque",
      focus: "reposicao",
    });
  if (input.criticalStock > 0)
    alerts.push({
      id: "critical_stock",
      priority: "warning",
      message: `${input.criticalStock} produto(s) em estoque crítico para repor.`,
      module: "estoque",
      focus: "reposicao",
    });
  if (input.pendingPayments == null)
    alerts.push({
      id: "payments_unavailable",
      priority: "info",
      message: "Pagamentos pendentes indisponíveis: sem registros de pagamento neste ambiente.",
      module: "financeiro",
      focus: "conciliacao",
    });
  else if (input.pendingPayments > 0)
    alerts.push({
      id: "pending_payments",
      priority: "warning",
      message: `${input.pendingPayments} pagamento(s) pendente(s) de conciliação.`,
      module: "financeiro",
      focus: "conciliacao",
    });
  if (input.integrationFailures == null)
    alerts.push({
      id: "integration_unavailable",
      priority: "info",
      message: "Integração não conectada: nenhuma falha é contada sem fonte real.",
      module: "integracoes",
      focus: "sincronizacao",
    });
  else if (input.integrationFailures > 0)
    alerts.push({
      id: "integration_failures",
      priority: "critical",
      message: `${input.integrationFailures} falha(s) de integração aguardando sincronização.`,
      module: "integracoes",
      focus: "sincronizacao",
    });
  closing.push(
    input.ordersToday > 0
      ? `Hoje: ${input.ordersToday} pedido(s) confirmado(s), faturamento confirmado de ${input.revenueToday.toLocaleString("pt-BR", { style: "currency", currency: "BRL" })}.`
      : "Hoje ainda sem venda confirmada.",
  );
  closing.push(
    input.pendingConfirmation > 0
      ? `Fechamento com ${input.pendingConfirmation} pedido(s) ainda aguardando confirmação.`
      : "Fechamento sem pedido aguardando confirmação.",
  );
  return { opening, closing, alerts: sortOwnerAlerts(alerts) };
}

// ---------------------------------------------------------------------------
// Fase 27 — editor visual da loja (configuração versionável)
// ---------------------------------------------------------------------------

export type StorefrontSectionKey =
  "hero" | "benefits" | "departments" | "offers" | "highlights" | "news" | "shortcuts";

export const STOREFRONT_SECTION_LABELS: Record<StorefrontSectionKey, string> = {
  hero: "Banner principal",
  benefits: "Benefícios (entrega/pagamento)",
  departments: "Departamentos",
  offers: "Ofertas do dia",
  highlights: "Destaques",
  news: "Novidades",
  shortcuts: "Atalhos (receitas/despensa)",
};

export interface StorefrontSection {
  key: StorefrontSectionKey;
  visible: boolean;
  /** Título alternativo da seção (vazio = título padrão). */
  title: string;
}

export interface StorefrontBanner {
  id: string;
  title: string;
  subtitle: string;
  imageUrl: string | null;
  href: string;
  active: boolean;
}

export interface StorefrontLink {
  label: string;
  href: string;
}

export type SeasonalCampaign =
  | ""
  | "natal"
  | "ano-novo"
  | "pascoa"
  | "festa-junina"
  | "black-friday"
  | "dia-das-maes"
  | "fim-de-semana";

export const SEASONAL_CAMPAIGNS: { key: SeasonalCampaign; label: string; announcement: string }[] =
  [
    { key: "", label: "Sem campanha sazonal", announcement: "" },
    {
      key: "natal",
      label: "Natal",
      announcement: "Natal no Mercado Matos: antecipe suas compras da ceia.",
    },
    {
      key: "ano-novo",
      label: "Ano-Novo",
      announcement: "Ano-Novo no Mercado Matos: bebidas e petiscos para a virada.",
    },
    {
      key: "pascoa",
      label: "Páscoa",
      announcement: "Páscoa no Mercado Matos: chocolates e itens da semana santa.",
    },
    {
      key: "festa-junina",
      label: "Festa Junina",
      announcement: "Festa Junina no Mercado Matos: milho, amendoim e quitutes.",
    },
    {
      key: "black-friday",
      label: "Black Friday",
      announcement: "Black Friday no Mercado Matos: ofertas enquanto durar o estoque.",
    },
    {
      key: "dia-das-maes",
      label: "Dia das Mães",
      announcement: "Dia das Mães no Mercado Matos: monte o almoço em família.",
    },
    {
      key: "fim-de-semana",
      label: "Fim de semana",
      announcement: "Fim de semana no Mercado Matos: churrasco e feira fresquinha.",
    },
  ];

export interface StorefrontConfig {
  sections: StorefrontSection[];
  /** Ordem dos departamentos (slugs); vazio = ordem do cadastro. */
  departmentOrder: string[];
  hiddenDepartments: string[];
  /** Produtos em destaque escolhidos (IDs reais do catálogo). */
  featuredProductIds: string[];
  banners: StorefrontBanner[];
  colors: { primary: string; primaryDark: string; ink: string };
  /** null = logo oficial Mercado Matos. */
  logoUrl: string | null;
  menuLinks: StorefrontLink[];
  announcement: string;
  footerText: string;
  footerLinks: StorefrontLink[];
  campaign: SeasonalCampaign;
}

/** Padrão oficial: identidade vermelha do Mercado Matos, nada publicado. */
export const DEFAULT_STOREFRONT_CONFIG: StorefrontConfig = {
  sections: (Object.keys(STOREFRONT_SECTION_LABELS) as StorefrontSectionKey[]).map((key) => ({
    key,
    visible: true,
    title: "",
  })),
  departmentOrder: [],
  hiddenDepartments: [],
  featuredProductIds: [],
  banners: [],
  colors: { primary: "#e00202", primaryDark: "#b30002", ink: "#171717" },
  logoUrl: null,
  menuLinks: [],
  announcement: "",
  footerText: "",
  footerLinks: [],
  campaign: "",
};

const HEX_RE = /^#[0-9a-fA-F]{6}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,79}$/;
const str = (v: unknown, max: number): string =>
  typeof v === "string" ? v.trim().slice(0, max) : "";
/** Link interno (/...) ou https; qualquer outra coisa é descartada. */
export const safeStorefrontHref = (v: unknown): string => {
  const href = str(v, 500);
  if (/^\/(?!\/)[^\s]*$/.test(href)) return href;
  if (/^https:\/\/[^\s]+$/.test(href)) return href;
  return "";
};
const httpsOrNull = (v: unknown): string | null => {
  const url = str(v, 1000);
  return /^https:\/\/[^\s]+$/.test(url) ? url : null;
};
const slugList = (v: unknown, max: number): string[] =>
  [
    ...new Set((Array.isArray(v) ? v : []).map((s) => str(s, 80)).filter((s) => SLUG_RE.test(s))),
  ].slice(0, max);
const linkList = (v: unknown, max: number): StorefrontLink[] =>
  (Array.isArray(v) ? v : [])
    .map((l) => {
      const r = (l && typeof l === "object" ? l : {}) as Record<string, unknown>;
      return { label: str(r["label"], 60), href: safeStorefrontHref(r["href"]) };
    })
    .filter((l) => l.label && l.href)
    .slice(0, max);

/**
 * Normaliza qualquer config (rascunho, versão antiga, jsonb do banco)
 * para a forma completa e segura. Seção desconhecida some; seção nova
 * entra visível no fim; cor inválida volta ao vermelho Matos.
 */
export function normalizeStorefrontConfig(raw: unknown): StorefrontConfig {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const seen = new Set<StorefrontSectionKey>();
  const sections: StorefrontSection[] = [];
  for (const s of Array.isArray(r["sections"]) ? r["sections"] : []) {
    const row = (s && typeof s === "object" ? s : {}) as Record<string, unknown>;
    const key = row["key"] as StorefrontSectionKey;
    if (!(key in STOREFRONT_SECTION_LABELS) || seen.has(key)) continue;
    seen.add(key);
    sections.push({ key, visible: row["visible"] !== false, title: str(row["title"], 80) });
  }
  for (const key of Object.keys(STOREFRONT_SECTION_LABELS) as StorefrontSectionKey[])
    if (!seen.has(key)) sections.push({ key, visible: true, title: "" });
  const colors = (r["colors"] && typeof r["colors"] === "object" ? r["colors"] : {}) as Record<
    string,
    unknown
  >;
  const color = (v: unknown, fallback: string) =>
    typeof v === "string" && HEX_RE.test(v.trim()) ? v.trim().toLowerCase() : fallback;
  const campaign = SEASONAL_CAMPAIGNS.some((c) => c.key === r["campaign"])
    ? (r["campaign"] as SeasonalCampaign)
    : "";
  return {
    sections,
    departmentOrder: slugList(r["departmentOrder"] ?? r["department_order"], 100),
    hiddenDepartments: slugList(r["hiddenDepartments"] ?? r["hidden_departments"], 100),
    featuredProductIds: [
      ...new Set(
        (Array.isArray(r["featuredProductIds"] ?? r["featured_product_ids"])
          ? ((r["featuredProductIds"] ?? r["featured_product_ids"]) as unknown[])
          : []
        )
          .map((id) => str(id, 80))
          .filter(Boolean),
      ),
    ].slice(0, 48),
    banners: (Array.isArray(r["banners"]) ? r["banners"] : [])
      .map((b, i) => {
        const row = (b && typeof b === "object" ? b : {}) as Record<string, unknown>;
        return {
          id: str(row["id"], 80) || `banner-${i + 1}`,
          title: str(row["title"], 120),
          subtitle: str(row["subtitle"], 200),
          imageUrl: httpsOrNull(row["imageUrl"] ?? row["image_url"]),
          href: safeStorefrontHref(row["href"]),
          active: row["active"] !== false,
        };
      })
      .filter((b) => b.title)
      .slice(0, 10),
    colors: {
      primary: color(colors["primary"], DEFAULT_STOREFRONT_CONFIG.colors.primary),
      primaryDark: color(
        colors["primaryDark"] ?? colors["primary_dark"],
        DEFAULT_STOREFRONT_CONFIG.colors.primaryDark,
      ),
      ink: color(colors["ink"], DEFAULT_STOREFRONT_CONFIG.colors.ink),
    },
    logoUrl: httpsOrNull(r["logoUrl"] ?? r["logo_url"]),
    menuLinks: linkList(r["menuLinks"] ?? r["menu_links"], 12),
    announcement: str(r["announcement"], 200),
    footerText: str(r["footerText"] ?? r["footer_text"], 300),
    footerLinks: linkList(r["footerLinks"] ?? r["footer_links"], 12),
    campaign,
  };
}

/** Aplica um modelo sazonal sem apagar o resto da configuração. */
export function applySeasonalCampaign(
  config: StorefrontConfig,
  campaign: SeasonalCampaign,
): StorefrontConfig {
  const preset = SEASONAL_CAMPAIGNS.find((c) => c.key === campaign);
  return {
    ...config,
    campaign,
    announcement: preset?.announcement ?? config.announcement,
  };
}

export type StorefrontVersionStatus = "draft" | "scheduled" | "published" | "archived";
export interface StorefrontVersion {
  id: string;
  version: number;
  status: StorefrontVersionStatus;
  config: StorefrontConfig;
  publishAt: string | null;
  createdAt: string;
  publishedAt: string | null;
  note: string;
}

/**
 * Versão vigente na vitrine: publicada mais recente ou agendada cujo
 * horário já chegou (a de publicação mais recente vence). Rascunho e
 * arquivada nunca aparecem para o cliente.
 */
export function effectiveStorefrontVersion(
  versions: readonly StorefrontVersion[],
  now: Date,
): StorefrontVersion | null {
  const candidates = versions
    .filter(
      (v) =>
        v.status === "published" ||
        (v.status === "scheduled" && v.publishAt != null && new Date(v.publishAt) <= now),
    )
    .map((v) => ({
      v,
      at: new Date(
        v.status === "scheduled" ? (v.publishAt as string) : (v.publishedAt ?? v.createdAt),
      ).getTime(),
    }))
    .filter(({ at }) => Number.isFinite(at))
    .sort((a, b) => b.at - a.at || b.v.version - a.v.version);
  return candidates[0]?.v ?? null;
}

/** Departamentos na ordem do editor, sem os ocultos; resto mantém cadastro. */
export function orderDepartments<T extends { slug: string }>(
  departments: readonly T[],
  config: StorefrontConfig,
): T[] {
  const hidden = new Set(config.hiddenDepartments);
  const rank = new Map(config.departmentOrder.map((slug, i) => [slug, i]));
  return departments
    .filter((d) => !hidden.has(d.slug))
    .map((d, i) => ({ d, i }))
    .sort((a, b) => (rank.get(a.d.slug) ?? 1000 + a.i) - (rank.get(b.d.slug) ?? 1000 + b.i))
    .map(({ d }) => d);
}

// ---------------------------------------------------------------------------
// Fase 28 — cadastro rápido
// ---------------------------------------------------------------------------

export interface QuickProductDraft {
  name: string;
  barcode: string;
  price: string;
  departmentSlug: string;
  unit: string;
  initialStock: string;
  photoUrl: string | null;
  brand: string;
}

export const EMPTY_QUICK_DRAFT: QuickProductDraft = {
  name: "",
  barcode: "",
  price: "",
  departmentSlug: "",
  unit: "un",
  initialStock: "",
  photoUrl: null,
  brand: "",
};

/** Preço digitado pt-BR ("12,90" / "12.90") → centavos; inválido → null. */
export function parsePriceToCents(raw: string): number | null {
  const clean = raw
    .trim()
    .replace(/^R\$\s*/i, "")
    .replace(/\s/g, "");
  if (!clean) return null;
  const normalized = clean.includes(",") ? clean.replace(/\./g, "").replace(",", ".") : clean;
  const value = Number(normalized);
  if (!Number.isFinite(value) || value <= 0 || value > 100000) return null;
  return Math.round(value * 100);
}

/** GTIN 8/12/13/14 com dígito verificador válido (leitor USB/câmera). */
export function isValidGtin(raw: string): boolean {
  const code = raw.replace(/\D/g, "");
  if (![8, 12, 13, 14].includes(code.length)) return false;
  const digits = code.split("").map(Number);
  const check = digits.pop() as number;
  let sum = 0;
  digits.reverse().forEach((d, i) => {
    sum += d * (i % 2 === 0 ? 3 : 1);
  });
  return (10 - (sum % 10)) % 10 === check;
}

export interface ExistingProductRef {
  id: string;
  name: string;
  sku?: string | null;
  ean?: string | null;
  price?: number | null;
  imageUrl?: string | null;
  brand?: string | null;
  categorySlug?: string | null;
  unit?: string | null;
  stock?: number | null;
}

const normalizeName = (name: string) =>
  name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

export interface QuickValidation {
  errors: string[];
  warnings: string[];
  duplicates: ExistingProductRef[];
}

/**
 * Valida o cadastro rápido contra o catálogo real: essencial presente,
 * preço válido, GTIN íntegro e duplicidade por código de barras/SKU ou
 * nome idêntico (aviso, não bloqueio — pode ser variação legítima).
 */
export function validateQuickProduct(
  draft: QuickProductDraft,
  existing: readonly ExistingProductRef[],
): QuickValidation {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (draft.name.trim().length < 2) errors.push("Informe o nome do produto.");
  if (!draft.departmentSlug) errors.push("Escolha o departamento.");
  if (parsePriceToCents(draft.price) == null)
    errors.push("Informe um preço válido maior que zero.");
  const barcode = draft.barcode.replace(/\D/g, "");
  if (barcode && !isValidGtin(barcode))
    errors.push("Código de barras inválido: confira o dígito verificador (GTIN 8/12/13/14).");
  if (draft.initialStock.trim()) {
    const stock = Number(draft.initialStock.replace(",", "."));
    if (!Number.isFinite(stock) || stock < 0 || !Number.isInteger(stock))
      errors.push("Estoque inicial deve ser um número inteiro maior ou igual a zero.");
  }
  if (!draft.photoUrl) warnings.push("Sem foto: o produto entra na fila de mídia do painel.");
  if (!barcode) warnings.push("Sem código de barras: leitura na separação fica manual.");
  const name = normalizeName(draft.name);
  const duplicates = existing.filter(
    (p) =>
      (barcode && (p.ean?.replace(/\D/g, "") === barcode || p.sku === barcode)) ||
      (name.length >= 2 && normalizeName(p.name) === name),
  );
  if (duplicates.length)
    warnings.push(
      `Possível duplicidade: já existe ${duplicates.map((d) => `“${d.name}”`).join(", ")}.`,
    );
  return { errors, warnings, duplicates };
}

/** Campos que faltam para o cadastro ficar completo (fila de correção). */
export function incompleteProductIssues(p: ExistingProductRef): string[] {
  const issues: string[] = [];
  if (!p.imageUrl) issues.push("sem foto");
  if (p.price == null || !(p.price > 0)) issues.push("preço inválido");
  if (!p.ean && !p.sku) issues.push("sem código de barras/SKU");
  if (!p.brand?.trim()) issues.push("sem marca");
  if (!p.categorySlug) issues.push("sem departamento");
  if (!p.unit?.trim()) issues.push("sem unidade");
  if (p.stock == null) issues.push("estoque desconhecido");
  return issues;
}

export interface PriceHistoryEntry {
  productId: string;
  variantId: string | null;
  oldPriceCents: number | null;
  newPriceCents: number;
  changedAt: string;
  source: string;
}

/** Variação do último reajuste registrado; sem histórico → null. */
export function lastPriceChangePercent(history: readonly PriceHistoryEntry[]): number | null {
  const last = [...history].sort((a, b) => b.changedAt.localeCompare(a.changedAt))[0];
  if (!last || last.oldPriceCents == null || last.oldPriceCents <= 0) return null;
  return Math.round(((last.newPriceCents - last.oldPriceCents) / last.oldPriceCents) * 1000) / 10;
}

// ---------------------------------------------------------------------------
// Fase 29 — inteligência comercial
// ---------------------------------------------------------------------------

export interface BiProductEconomics {
  productId: string;
  label: string;
  quantity: number;
  netRevenueCents: number;
  /** null = sem custo cadastrado (margem desconhecida, nunca 0). */
  costCents: number | null;
  marginPercent: number | null;
  stock: number | null;
  minStock: number | null;
  daysWithoutSale: number | null;
}

export interface ProfitabilityReport {
  mostProfitable: (BiProductEconomics & { grossProfitCents: number })[];
  lowestMargin: BiProductEconomics[];
  /** Com estoque conhecido > 0 e sem venda no período (ou 30+ dias). */
  stalled: BiProductEconomics[];
  /** Produtos vendidos sem custo: margem não calculável. */
  withoutCostCount: number;
}

export function buildProfitability(
  products: readonly BiProductEconomics[],
  limit = 10,
): ProfitabilityReport {
  const withCost = products.filter(
    (p): p is BiProductEconomics & { costCents: number } => p.costCents != null,
  );
  const mostProfitable = withCost
    .map((p) => ({ ...p, grossProfitCents: p.netRevenueCents - p.costCents }))
    .sort((a, b) => b.grossProfitCents - a.grossProfitCents)
    .slice(0, limit);
  const lowestMargin = withCost
    .filter((p) => p.marginPercent != null && p.quantity > 0)
    .sort((a, b) => (a.marginPercent as number) - (b.marginPercent as number))
    .slice(0, limit);
  const stalled = products
    .filter(
      (p) =>
        p.stock != null &&
        p.stock > 0 &&
        (p.quantity === 0 || (p.daysWithoutSale != null && p.daysWithoutSale >= 30)),
    )
    .sort((a, b) => (b.daysWithoutSale ?? 9999) - (a.daysWithoutSale ?? 9999))
    .slice(0, limit);
  return {
    mostProfitable,
    lowestMargin,
    stalled,
    withoutCostCount: products.filter((p) => p.quantity > 0 && p.costCents == null).length,
  };
}

export type AbcClass = "A" | "B" | "C";
export interface AbcRow extends BiProductEconomics {
  sharePercent: number;
  cumulativePercent: number;
  abc: AbcClass;
}

/** Curva ABC por receita líquida real: A até 80%, B até 95%, resto C. */
export function buildAbcCurve(products: readonly BiProductEconomics[]): AbcRow[] {
  const sold = products.filter((p) => p.netRevenueCents > 0);
  const total = sold.reduce((s, p) => s + p.netRevenueCents, 0);
  if (total <= 0) return [];
  let cumulative = 0;
  return [...sold]
    .sort((a, b) => b.netRevenueCents - a.netRevenueCents)
    .map((p) => {
      const share = (p.netRevenueCents / total) * 100;
      cumulative += share;
      return {
        ...p,
        sharePercent: Math.round(share * 10) / 10,
        cumulativePercent: Math.round(cumulative * 10) / 10,
        abc: (cumulative - share < 80 ? "A" : cumulative - share < 95 ? "B" : "C") as AbcClass,
      };
    });
}

export interface ReplenishmentSuggestion {
  productId: string;
  label: string;
  stock: number;
  avgDailySales: number;
  /** Dias de cobertura com o estoque atual; null sem venda no período. */
  coverageDays: number | null;
  suggestedQty: number;
  reason: string;
}

/**
 * Sugestão de reposição só com venda média real do período e estoque
 * conhecido: cobre `coverDays` dias; sem venda, só sugere até o mínimo
 * cadastrado (e diz isso). Estoque desconhecido nunca entra.
 */
export function buildReplenishment(
  products: readonly BiProductEconomics[],
  periodDays: number,
  coverDays = 7,
): ReplenishmentSuggestion[] {
  const days = Math.max(1, Math.trunc(periodDays) || 1);
  const out: ReplenishmentSuggestion[] = [];
  for (const p of products) {
    if (p.stock == null) continue;
    const avgDaily = p.quantity / days;
    const target =
      avgDaily > 0 ? Math.ceil(avgDaily * coverDays) : Math.max(0, Math.ceil(p.minStock ?? 0));
    const suggested = Math.max(0, target - Math.floor(p.stock));
    const belowMin = p.minStock != null && p.stock <= p.minStock;
    if (suggested <= 0 && !belowMin) continue;
    out.push({
      productId: p.productId,
      label: p.label,
      stock: p.stock,
      avgDailySales: Math.round(avgDaily * 100) / 100,
      coverageDays: avgDaily > 0 ? Math.round((p.stock / avgDaily) * 10) / 10 : null,
      suggestedQty: suggested,
      reason:
        avgDaily > 0
          ? `Venda média de ${avgDaily.toLocaleString("pt-BR", { maximumFractionDigits: 2 })}/dia no período; meta de ${coverDays} dias de cobertura.`
          : "Sem venda no período: sugestão limitada ao estoque mínimo cadastrado.",
    });
  }
  return out.sort(
    (a, b) =>
      (a.coverageDays ?? 9999) - (b.coverageDays ?? 9999) || b.suggestedQty - a.suggestedQty,
  );
}

/** Abandono de checkout: carrinhos ativos expirados × convertidos reais. */
export function checkoutAbandonment(input: {
  activeCarts: number;
  convertedCarts: number;
  expiredCarts: number;
}): { total: number; abandonmentPercent: number | null; conversionPercent: number | null } {
  const total = input.activeCarts + input.convertedCarts + input.expiredCarts;
  if (total <= 0) return { total: 0, abandonmentPercent: null, conversionPercent: null };
  const pct = (n: number) => Math.round((n / total) * 1000) / 10;
  return {
    total,
    abandonmentPercent: pct(input.expiredCarts + input.activeCarts),
    conversionPercent: pct(input.convertedCarts),
  };
}

/** Média em minutos entre dois carimbos reais; pares inválidos fora. */
export function averageMinutes(pairs: readonly { from: string | null; to: string | null }[]): {
  average: number | null;
  samples: number;
} {
  const diffs: number[] = [];
  for (const { from, to } of pairs) {
    if (!from || !to) continue;
    const ms = new Date(to).getTime() - new Date(from).getTime();
    if (Number.isFinite(ms) && ms >= 0) diffs.push(ms / 60000);
  }
  if (!diffs.length) return { average: null, samples: 0 };
  return {
    average: Math.round((diffs.reduce((s, d) => s + d, 0) / diffs.length) * 10) / 10,
    samples: diffs.length,
  };
}

/** Cancelamentos agrupados pelo motivo registrado (sem motivo = explícito). */
export function cancellationReasons(
  reasons: readonly (string | null | undefined)[],
): { reason: string; count: number; sharePercent: number }[] {
  if (!reasons.length) return [];
  const counts = new Map<string, number>();
  for (const r of reasons) {
    const key = r?.trim() ? r.trim().slice(0, 120) : "Motivo não registrado";
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([reason, count]) => ({
      reason,
      count,
      sharePercent: Math.round((count / reasons.length) * 1000) / 10,
    }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
}
