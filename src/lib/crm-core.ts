/**
 * Fase 33 — CRM, campanhas e suporte: núcleo puro (sem banco, sem rede,
 * sem React). Regras determinísticas usadas pela UI, pelos schemas e
 * pelas server functions (`crm.functions.ts`), alinhadas ao contrato da
 * migration 0024 (crm_segments/crm_campaigns/crm_deliveries/
 * notification_provider_settings/support_*):
 *
 * - Segmentos por `kind` (new/recurrent/inactive/abandoned_cart/loyalty/
 *   category/birthday) com parâmetros tipados, validação e descrição
 *   TRANSPARENTE em pt-BR — a descrição explicita inclusive os padrões
 *   do banco, para quem aprova ler exatamente quem entra. A seleção real
 *   é do banco (crm_segment_preview/crm_enqueue_campaign).
 * - Campanhas: tipos/canais/status do banco. Toda campanha é marketing
 *   (exige opt-in por canal); transacional é aviso de serviço (pedido,
 *   suporte) e não carrega oferta. Canal externo sem adapter nunca é
 *   simulado: entrega fica `disabled` (provedor desligado) ou falha
 *   `provider_not_configured` no outbox.
 * - Consentimento: marketing só com opt-in explícito do canal;
 *   transacional não depende de opt-in de marketing, mas exige destino
 *   e, em canal externo, provedor pronto. Desconhecido = não consentiu.
 * - Frequency cap (máx. por janela de dias, como no banco) e backoff de
 *   retry (5min ×3^n, teto 12h, como `crm_backoff_interval`).
 * - Template `{{nome}}`: allowlist fechada (nome, primeiro_nome, loja),
 *   sem outro dado pessoal. ATENÇÃO: o envio atual (outbox) NÃO renderiza
 *   variáveis — por isso `validateCampaignDraft` recusa `{{...}}` em
 *   campanha até existir renderização por destinatário; ninguém recebe
 *   placeholder cru.
 * - Entregas: status do banco, rótulos e resumo honesto (taxa sem
 *   denominador é `null`, nunca 0% inventado).
 * - Suporte: status/prioridade/categoria e transições por ator.
 */

// ---------------------------------------------------------------------------
// Canais, finalidade e consentimento
// ---------------------------------------------------------------------------

export const CRM_CHANNELS = ["in_app", "email", "whatsapp", "push"] as const;
export type CrmChannel = (typeof CRM_CHANNELS)[number];

export const CRM_CHANNEL_LABELS: Record<CrmChannel, string> = {
  in_app: "Notificação no app",
  email: "E-mail",
  whatsapp: "WhatsApp",
  push: "Push",
};

/** Canais que dependem de provedor externo (adapter). `in_app` é interno. */
export const EXTERNAL_CHANNELS: readonly CrmChannel[] = ["email", "whatsapp", "push"];

export function isCrmChannel(value: unknown): value is CrmChannel {
  return typeof value === "string" && (CRM_CHANNELS as readonly string[]).includes(value);
}

export function isExternalChannel(channel: CrmChannel): boolean {
  return channel !== "in_app";
}

/**
 * Finalidade da mensagem. `marketing` = campanha (exige opt-in).
 * `transactional` = aviso ligado a uma relação existente (pedido,
 * entrega, suporte) — não pode carregar oferta disfarçada.
 */
export const CAMPAIGN_PURPOSES = ["marketing", "transactional"] as const;
export type CampaignPurpose = (typeof CAMPAIGN_PURPOSES)[number];

export const CAMPAIGN_PURPOSE_LABELS: Record<CampaignPurpose, string> = {
  marketing: "Marketing (exige consentimento)",
  transactional: "Transacional (aviso de serviço)",
};

/** Estado do consentimento de marketing de um canal. */
export const CONSENT_STATES = ["granted", "denied", "unknown"] as const;
export type ConsentState = (typeof CONSENT_STATES)[number];

export const CONSENT_STATE_LABELS: Record<ConsentState, string> = {
  granted: "Consentiu",
  denied: "Recusou",
  unknown: "Sem registro",
};

export type ConsentBlockReason =
  "no_marketing_consent" | "consent_denied" | "missing_destination" | "provider_not_configured";

export interface ConsentDecision {
  allowed: boolean;
  /** `null` quando permitido. */
  reason: ConsentBlockReason | null;
  message: string;
}

export interface ConsentDecisionInput {
  purpose: CampaignPurpose;
  channel: CrmChannel;
  /** Consentimento de marketing do canal; ausente/`null` = sem registro. */
  consent?: ConsentState | null;
  /** Existe destino utilizável no canal? Quem chama resolve. */
  hasDestination: boolean;
  /**
   * Provedor externo habilitado E com adapter real operando. Configurar
   * provedor/secret_ref sem adapter continua `false` — nada é simulado.
   */
  providerReady?: boolean;
}

/**
 * Decide se uma mensagem pode sair para um cliente num canal.
 * Marketing só com `granted` explícito (fail-closed); transacional não
 * depende do opt-in de marketing; canal externo sem provedor pronto
 * bloqueia sempre, com motivo próprio.
 */
export function decideConsent(input: ConsentDecisionInput): ConsentDecision {
  const { purpose, channel } = input;
  if (!input.hasDestination) {
    return {
      allowed: false,
      reason: "missing_destination",
      message: `Cliente sem destino utilizável para ${CRM_CHANNEL_LABELS[channel]}.`,
    };
  }
  if (purpose === "marketing") {
    if (input.consent === "denied") {
      return {
        allowed: false,
        reason: "consent_denied",
        message: `Cliente recusou marketing por ${CRM_CHANNEL_LABELS[channel]}.`,
      };
    }
    if (input.consent !== "granted") {
      return {
        allowed: false,
        reason: "no_marketing_consent",
        message: `Sem consentimento de marketing registrado para ${CRM_CHANNEL_LABELS[channel]}.`,
      };
    }
  }
  if (isExternalChannel(channel) && !input.providerReady) {
    return {
      allowed: false,
      reason: "provider_not_configured",
      message: `Canal externo (${CRM_CHANNEL_LABELS[channel]}) sem provedor/adapter configurado; nada foi enviado.`,
    };
  }
  return {
    allowed: true,
    reason: null,
    message:
      purpose === "marketing"
        ? "Consentimento de marketing registrado para o canal."
        : "Mensagem transacional de serviço; não depende de opt-in de marketing.",
  };
}

// ---------------------------------------------------------------------------
// Segmentos: kind + parâmetros, validação e descrição transparente
// ---------------------------------------------------------------------------

export const SEGMENT_KINDS = [
  "new",
  "recurrent",
  "inactive",
  "abandoned_cart",
  "loyalty",
  "category",
  "birthday",
] as const;
export type SegmentKind = (typeof SEGMENT_KINDS)[number];

export const SEGMENT_KIND_LABELS: Record<SegmentKind, string> = {
  new: "Clientes novos",
  recurrent: "Clientes recorrentes",
  inactive: "Clientes inativos",
  abandoned_cart: "Carrinho abandonado",
  loyalty: "Fidelidade (pontos)",
  category: "Compradores de categoria",
  birthday: "Aniversariantes",
};

export function isSegmentKind(value: unknown): value is SegmentKind {
  return typeof value === "string" && (SEGMENT_KINDS as readonly string[]).includes(value);
}

/**
 * Critérios de segmento (espelha o jsonb `criteria` da 0024, em
 * camelCase). Parâmetro ausente/`null` usa o padrão do banco, que a
 * descrição transparente explicita. Parâmetro irrelevante para o `kind`
 * é rejeitado na validação — o banco ignoraria, e o operador acharia
 * que ele recorta o público.
 */
export interface SegmentCriteria {
  kind: SegmentKind;
  /** Janela em dias (significado depende do kind; ver descrição). */
  days?: number | null;
  /** Pedidos mínimos (não cancelados). */
  minOrders?: number | null;
  /** Pontos de fidelidade disponíveis mínimos (kind=loyalty). */
  minPoints?: number | null;
  /** Slug da categoria comprada (kind=category, obrigatório). */
  categorySlug?: string | null;
  /** Mês do aniversário 1–12 (kind=birthday; alternativa a `days`). */
  month?: number | null;
}

/** Parâmetros aceitos por kind (os demais são rejeitados). */
export const SEGMENT_KIND_PARAMS: Record<SegmentKind, readonly (keyof SegmentCriteria)[]> = {
  new: ["days", "minOrders"],
  recurrent: ["days", "minOrders"],
  inactive: ["days", "minOrders"],
  abandoned_cart: ["days"],
  loyalty: ["minPoints"],
  category: ["categorySlug", "days", "minOrders"],
  birthday: ["month", "days"],
};

/** Padrões do banco quando o parâmetro é omitido. */
export const SEGMENT_CRITERIA_DEFAULTS = {
  new: { days: 30, minOrders: 0 },
  recurrent: { minOrders: 2 },
  inactive: { days: 60, minOrders: 1 },
  abandoned_cart: { days: 30 },
  loyalty: { minPoints: 1 },
  category: { minOrders: 1 },
} as const;

const isIntIn = (v: unknown, min: number, max: number): boolean =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;

export const CATEGORY_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,79}$/;

/**
 * Valida critérios (forma + coerência com o kind). Retorna mensagens
 * pt-BR; lista vazia = válido. Existência da categoria é do banco.
 */
export function validateSegmentCriteria(criteria: SegmentCriteria): string[] {
  const errors: string[] = [];
  if (!criteria || typeof criteria !== "object") return ["Critérios do segmento inválidos."];
  if (!isSegmentKind(criteria.kind)) {
    errors.push("Tipo de segmento inválido.");
    return errors;
  }
  const allowed = new Set<string>(SEGMENT_KIND_PARAMS[criteria.kind]);
  const numeric: [keyof SegmentCriteria, string, number, number][] = [
    ["days", "Dias", 1, 3650],
    ["minOrders", "Pedidos mínimos", 0, 10_000],
    ["minPoints", "Pontos mínimos", 0, 100_000_000],
    ["month", "Mês", 1, 12],
  ];
  for (const [key, label, min, max] of numeric) {
    const value = criteria[key];
    if (value == null) continue;
    if (!allowed.has(key))
      errors.push(`${label} não se aplica ao segmento “${SEGMENT_KIND_LABELS[criteria.kind]}”.`);
    else if (!isIntIn(value, min, max))
      errors.push(`${label}: informe um inteiro entre ${min} e ${max}.`);
  }
  if (criteria.categorySlug != null) {
    if (!allowed.has("categorySlug"))
      errors.push(`Categoria não se aplica ao segmento “${SEGMENT_KIND_LABELS[criteria.kind]}”.`);
    else if (
      typeof criteria.categorySlug !== "string" ||
      !CATEGORY_SLUG_RE.test(criteria.categorySlug.trim().toLowerCase())
    )
      errors.push("Categoria inválida (use o slug: letras minúsculas, números e hífen).");
  }
  if (criteria.kind === "category" && !criteria.categorySlug?.trim())
    errors.push("Informe a categoria comprada (slug).");
  if (criteria.kind === "birthday" && criteria.month != null && criteria.days != null)
    errors.push("Aniversário: use o mês ou os próximos dias, não os dois.");
  return errors;
}

/** Remove parâmetros vazios/irrelevantes e normaliza o slug. */
export function normalizeSegmentCriteria(criteria: SegmentCriteria): SegmentCriteria {
  const out: SegmentCriteria = { kind: criteria.kind };
  const allowed = new Set<string>(SEGMENT_KIND_PARAMS[criteria.kind] ?? []);
  for (const key of ["days", "minOrders", "minPoints", "month"] as const) {
    const value = criteria[key];
    if (value != null && allowed.has(key)) out[key] = value;
  }
  if (criteria.categorySlug?.trim() && allowed.has("categorySlug"))
    out.categorySlug = criteria.categorySlug.trim().toLowerCase();
  return out;
}

/** Critérios TS → jsonb do banco (`kind/days/min_orders/...`). */
export function segmentCriteriaToDb(criteria: SegmentCriteria): Record<string, string | number> {
  const normalized = normalizeSegmentCriteria(criteria);
  const out: Record<string, string | number> = { kind: normalized.kind };
  if (normalized.days != null) out["days"] = normalized.days;
  if (normalized.minOrders != null) out["min_orders"] = normalized.minOrders;
  if (normalized.minPoints != null) out["min_points"] = normalized.minPoints;
  if (normalized.categorySlug) out["category_slug"] = normalized.categorySlug;
  if (normalized.month != null) out["month"] = normalized.month;
  return out;
}

/** jsonb do banco → critérios TS (tolera chaves desconhecidas). */
export function segmentCriteriaFromDb(value: unknown): SegmentCriteria {
  const row =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const numOrNull = (v: unknown): number | null =>
    typeof v === "number" && Number.isFinite(v) ? v : null;
  return normalizeSegmentCriteria({
    kind: isSegmentKind(row["kind"]) ? row["kind"] : "new",
    days: numOrNull(row["days"]),
    minOrders: numOrNull(row["min_orders"]),
    minPoints: numOrNull(row["min_points"]),
    categorySlug: typeof row["category_slug"] === "string" ? row["category_slug"] : null,
    month: numOrNull(row["month"]),
  });
}

const MONTH_NAMES = [
  "janeiro",
  "fevereiro",
  "março",
  "abril",
  "maio",
  "junho",
  "julho",
  "agosto",
  "setembro",
  "outubro",
  "novembro",
  "dezembro",
];

/**
 * Descrição transparente do segmento: diz o kind, cada parâmetro e o
 * padrão aplicado quando omitido — exatamente a seleção do banco
 * (pedidos contam só os não cancelados).
 */
export function describeSegmentCriteria(criteria: SegmentCriteria): string {
  const c = normalizeSegmentCriteria(criteria);
  switch (c.kind) {
    case "new": {
      const days = c.days ?? SEGMENT_CRITERIA_DEFAULTS.new.days;
      const minOrders = c.minOrders ?? SEGMENT_CRITERIA_DEFAULTS.new.minOrders;
      return minOrders > 0
        ? `Clientes cadastrados nos últimos ${days} dia(s) com pelo menos ${minOrders} pedido(s) não cancelado(s).`
        : `Clientes cadastrados nos últimos ${days} dia(s).`;
    }
    case "recurrent": {
      const minOrders = Math.max(c.minOrders ?? SEGMENT_CRITERIA_DEFAULTS.recurrent.minOrders, 1);
      return c.days != null
        ? `Clientes com pelo menos ${minOrders} pedido(s) não cancelado(s) nos últimos ${c.days} dia(s).`
        : `Clientes com pelo menos ${minOrders} pedido(s) não cancelado(s) no histórico.`;
    }
    case "inactive": {
      const days = c.days ?? SEGMENT_CRITERIA_DEFAULTS.inactive.days;
      const minOrders = Math.max(c.minOrders ?? SEGMENT_CRITERIA_DEFAULTS.inactive.minOrders, 1);
      return `Clientes que já compraram (pelo menos ${minOrders} pedido(s) não cancelado(s)) e estão sem pedido há mais de ${days} dia(s). Quem nunca comprou não entra.`;
    }
    case "abandoned_cart": {
      const days = c.days ?? SEGMENT_CRITERIA_DEFAULTS.abandoned_cart.days;
      return `Clientes com carrinho abandonado ativo (com itens) visto nos últimos ${days} dia(s).`;
    }
    case "loyalty": {
      const minPoints = c.minPoints ?? SEGMENT_CRITERIA_DEFAULTS.loyalty.minPoints;
      return `Clientes com pelo menos ${minPoints} ponto(s) de fidelidade disponíveis.`;
    }
    case "category": {
      const minOrders = Math.max(c.minOrders ?? SEGMENT_CRITERIA_DEFAULTS.category.minOrders, 1);
      const window = c.days != null ? ` nos últimos ${c.days} dia(s)` : " no histórico";
      return `Clientes com pelo menos ${minOrders} pedido(s) não cancelado(s)${window} contendo produto da categoria “${c.categorySlug ?? "?"}”.`;
    }
    case "birthday": {
      if (c.month != null)
        return `Clientes que informaram aniversário em ${MONTH_NAMES[c.month - 1] ?? c.month} (data de nascimento voluntária; quem não informou não entra).`;
      if (c.days != null)
        return `Clientes que informaram aniversário nos próximos ${c.days} dia(s) (data de nascimento voluntária; quem não informou não entra).`;
      return "Clientes que informaram aniversário neste mês (data de nascimento voluntária; quem não informou não entra).";
    }
  }
}

// ---------------------------------------------------------------------------
// Campanhas: tipos, status e transições (contrato da 0024)
// ---------------------------------------------------------------------------

export const CAMPAIGN_TYPES = [
  "offer",
  "coupon",
  "replenishment",
  "birthday",
  "reminder",
  "loyalty",
] as const;
export type CampaignType = (typeof CAMPAIGN_TYPES)[number];

export const CAMPAIGN_TYPE_LABELS: Record<CampaignType, string> = {
  offer: "Oferta",
  coupon: "Cupom",
  replenishment: "Reposição",
  birthday: "Aniversário",
  reminder: "Lembrete",
  loyalty: "Fidelidade",
};

export function isCampaignType(value: unknown): value is CampaignType {
  return typeof value === "string" && (CAMPAIGN_TYPES as readonly string[]).includes(value);
}

/** Toda campanha é marketing; transacional não é campanha. */
export const CAMPAIGN_PURPOSE: CampaignPurpose = "marketing";

export const CAMPAIGN_STATUSES = [
  "draft",
  "scheduled",
  "queued",
  "processing",
  "completed",
  "failed",
  "cancelled",
] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

export const CAMPAIGN_STATUS_LABELS: Record<CampaignStatus, string> = {
  draft: "Rascunho",
  scheduled: "Agendada",
  queued: "Na fila",
  processing: "Processando",
  completed: "Concluída",
  failed: "Falhou",
  cancelled: "Cancelada",
};

export function isCampaignStatus(value: unknown): value is CampaignStatus {
  return typeof value === "string" && (CAMPAIGN_STATUSES as readonly string[]).includes(value);
}

const CAMPAIGN_TRANSITIONS: Record<CampaignStatus, readonly CampaignStatus[]> = {
  draft: ["scheduled", "queued", "cancelled"],
  scheduled: ["draft", "queued", "cancelled"],
  queued: ["processing", "cancelled"],
  processing: ["queued", "completed", "failed", "cancelled"],
  completed: [],
  failed: [],
  cancelled: [],
};

export function canTransitionCampaign(from: CampaignStatus, to: CampaignStatus): boolean {
  return CAMPAIGN_TRANSITIONS[from].includes(to);
}

/** Editável só antes de entrar na fila (agendada volta a rascunho p/ editar). */
export function isCampaignEditable(status: CampaignStatus): boolean {
  return status === "draft" || status === "scheduled";
}

export interface CampaignDraftInput {
  type: CampaignType;
  channel: CrmChannel;
  subject?: string | null | undefined;
  body: string;
  couponCode?: string | null | undefined;
  scheduledAt?: string | null | undefined;
}

/** Tetos do banco: subject vira título in_app (120), body vira corpo (500). */
export const CAMPAIGN_SUBJECT_LIMIT = 120;
export const CAMPAIGN_BODY_LIMIT = 500;
export const COUPON_CODE_RE = /^[A-Z0-9][A-Z0-9_-]{2,39}$/;

/**
 * Valida o rascunho (conteúdo × canal × cupom × agendamento). Não valida
 * consentimento/provedor — isso é por cliente no enqueue e configuração
 * do canal. Variável `{{...}}` é recusada: o envio atual não renderiza
 * personalização, e placeholder cru nunca chega ao cliente.
 */
export function validateCampaignDraft(input: CampaignDraftInput, now: Date = new Date()): string[] {
  const errors: string[] = [];
  const body = (input.body ?? "").trim();
  if (!body) errors.push("Informe o texto da mensagem.");
  else if (body.length > CAMPAIGN_BODY_LIMIT)
    errors.push(`Texto passa do limite de ${CAMPAIGN_BODY_LIMIT} caracteres.`);
  const subject = (input.subject ?? "").trim();
  if (input.channel === "email" && !subject) errors.push("E-mail exige assunto.");
  if (subject.length > CAMPAIGN_SUBJECT_LIMIT)
    errors.push(`Assunto passa de ${CAMPAIGN_SUBJECT_LIMIT} caracteres.`);
  if (body.includes("{{") || body.includes("}}") || subject.includes("{{"))
    errors.push(
      "Personalização {{nome}} ainda não é renderizada no envio; remova as variáveis do texto.",
    );
  const coupon = (input.couponCode ?? "").trim().toUpperCase();
  if (input.type === "coupon" && !coupon) errors.push("Campanha de cupom exige o código do cupom.");
  if (coupon && !COUPON_CODE_RE.test(coupon))
    errors.push("Código de cupom inválido (maiúsculas, números, _ e -, 3 a 40 caracteres).");
  if (input.scheduledAt != null) {
    const when = Date.parse(input.scheduledAt);
    if (Number.isNaN(when)) errors.push("Data de agendamento inválida.");
    else if (when <= now.getTime())
      errors.push("Agendamento deve ser no futuro (ou enfileire agora).");
  }
  return errors;
}

// ---------------------------------------------------------------------------
// Template {{nome}} — allowlist fechada, sem PII extra
// ---------------------------------------------------------------------------

/**
 * Únicas variáveis aceitas quando houver renderização por destinatário.
 * Nome do próprio cliente e nome da loja; nenhum outro dado pessoal.
 */
export const TEMPLATE_VARIABLES = ["nome", "primeiro_nome", "loja"] as const;
export type TemplateVariable = (typeof TEMPLATE_VARIABLES)[number];

export interface TemplateValues {
  nome?: string | null;
  primeiro_nome?: string | null;
  loja?: string | null;
}

const TEMPLATE_RE = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/g;

/** Variáveis citadas no template, sem duplicatas, na ordem de aparição. */
export function extractTemplateVariables(template: string): string[] {
  const found: string[] = [];
  for (const match of template.matchAll(TEMPLATE_RE)) {
    const name = match[1]!.toLowerCase();
    if (!found.includes(name)) found.push(name);
  }
  return found;
}

/** Erros do template: variável fora da allowlist ou chave malformada. */
export function validateTemplate(template: string): string[] {
  const errors: string[] = [];
  const unknown = extractTemplateVariables(template).filter(
    (name) => !(TEMPLATE_VARIABLES as readonly string[]).includes(name),
  );
  if (unknown.length)
    errors.push(
      `variável(is) não permitida(s): ${unknown.map((n) => `{{${n}}}`).join(", ")}. Permitidas: {{nome}}, {{primeiro_nome}}, {{loja}}.`,
    );
  const withoutValid = template.replace(TEMPLATE_RE, "");
  if (withoutValid.includes("{{") || withoutValid.includes("}}"))
    errors.push("chaves de variável malformadas (use {{nome}}).");
  return errors;
}

const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

/** Limpa valor substituído: sem controles/quebras, tamanho limitado. */
function cleanTemplateValue(value: string | null | undefined, maxLength: number): string {
  return [...(value ?? "")]
    .map((ch) => (ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 ? " " : ch))
    .join("")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

/**
 * Renderiza o template substituindo só a allowlist. Variável desconhecida
 * ou malformada é erro. Valores escapados para HTML. Sem nome conhecido,
 * `{{nome}}`/`{{primeiro_nome}}` viram `fallbackName` (padrão "cliente")
 * — nunca e-mail/telefone como substituto.
 */
export function renderTemplate(
  template: string,
  values: TemplateValues,
  options: { fallbackName?: string } = {},
): string {
  const errors = validateTemplate(template);
  if (errors.length) throw new Error(`Template inválido: ${errors.join(" ")}`);
  const fullName = cleanTemplateValue(values.nome, 120);
  const firstName = cleanTemplateValue(values.primeiro_nome, 60) || fullName.split(" ")[0] || "";
  const fallback = cleanTemplateValue(options.fallbackName ?? "cliente", 60) || "cliente";
  const resolved: Record<TemplateVariable, string> = {
    nome: fullName || fallback,
    primeiro_nome: firstName || fallback,
    loja: cleanTemplateValue(values.loja, 120),
  };
  return template.replace(TEMPLATE_RE, (_whole, rawName: string) => {
    const name = rawName.toLowerCase() as TemplateVariable;
    return escapeHtml(resolved[name] ?? "");
  });
}

// ---------------------------------------------------------------------------
// Frequency cap (marketing) e retry com backoff — espelho do banco
// ---------------------------------------------------------------------------

export interface FrequencyCap {
  /** Máximo de entregas de marketing por cliente na janela. */
  maxMessages: number;
  /** Janela em dias; `0` = sem teto (como frequency_cap_days da 0024). */
  windowDays: number;
}

export const DEFAULT_FREQUENCY_CAP: FrequencyCap = { maxMessages: 2, windowDays: 7 };

export interface FrequencyCapDecision {
  allowed: boolean;
  sentInWindow: number;
  remaining: number;
  /** Quando volta a poder receber marketing; `null` se já pode/sem teto. */
  nextAllowedAt: string | null;
  message: string;
}

/**
 * Avalia o teto de frequência a partir dos envios registrados
 * (timestamps ISO). Transacional é isento. Timestamp inválido é
 * ignorado; futuro conta como enviado (fail-closed).
 */
export function evaluateFrequencyCap(input: {
  purpose: CampaignPurpose;
  sentAt: readonly (string | Date)[];
  cap?: Partial<FrequencyCap>;
  now?: Date;
}): FrequencyCapDecision {
  const cap: FrequencyCap = { ...DEFAULT_FREQUENCY_CAP, ...(input.cap ?? {}) };
  const now = input.now ?? new Date();
  if (input.purpose === "transactional") {
    return {
      allowed: true,
      sentInWindow: 0,
      remaining: cap.maxMessages,
      nextAllowedAt: null,
      message: "Mensagem transacional é isenta do teto de frequência de marketing.",
    };
  }
  if (cap.windowDays <= 0) {
    return {
      allowed: true,
      sentInWindow: 0,
      remaining: cap.maxMessages,
      nextAllowedAt: null,
      message: "Teto de frequência desligado (janela de 0 dias).",
    };
  }
  const windowMs = cap.windowDays * 86_400_000;
  const times = input.sentAt
    .map((v) => (v instanceof Date ? v.getTime() : Date.parse(v)))
    .filter((t) => !Number.isNaN(t))
    .sort((a, b) => a - b);
  const inWindow = times.filter((t) => t > now.getTime() - windowMs);
  const sentInWindow = inWindow.length;
  const remaining = Math.max(0, cap.maxMessages - sentInWindow);
  let nextAllowedMs: number | null = null;
  if (sentInWindow >= cap.maxMessages && inWindow.length > 0) {
    const pivot = inWindow[sentInWindow - cap.maxMessages]!;
    nextAllowedMs = pivot + windowMs;
  }
  const allowed = nextAllowedMs == null || nextAllowedMs <= now.getTime();
  return {
    allowed,
    sentInWindow,
    remaining: allowed ? remaining : 0,
    nextAllowedAt: allowed || nextAllowedMs == null ? null : new Date(nextAllowedMs).toISOString(),
    message: allowed
      ? "Dentro do teto de frequência de marketing."
      : "Teto de frequência de marketing atingido para este cliente.",
  };
}

/** Tentativas totais padrão da outbox (max_attempts da 0024). */
export const MAX_DELIVERY_ATTEMPTS = 3;

/**
 * Backoff do banco (`crm_backoff_interval`): 5min, 15min, 45min, …
 * teto 12h. `attempt` é a tentativa que falhou (1-based). Determinístico.
 */
export function retryDelaySeconds(attempt: number): number {
  const safeAttempt = Math.max(1, Math.floor(attempt) || 1);
  return Math.min(12 * 3600, 5 * 60 * 3 ** (safeAttempt - 1));
}

export function nextRetryAt(failedAt: Date, attempt: number): string {
  return new Date(failedAt.getTime() + retryDelaySeconds(attempt) * 1000).toISOString();
}

// ---------------------------------------------------------------------------
// Entregas: status, rótulos e resumo (contrato da 0024)
// ---------------------------------------------------------------------------

export const DELIVERY_STATUSES = [
  "queued",
  "disabled",
  "blocked_consent",
  "suppressed_frequency",
  "sent",
  "failed",
  "delivered",
  "bounced",
  "cancelled",
] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

export const DELIVERY_STATUS_LABELS: Record<DeliveryStatus, string> = {
  queued: "Na fila",
  disabled: "Aguardando provedor (canal desligado)",
  blocked_consent: "Bloqueada (sem consentimento)",
  suppressed_frequency: "Suprimida (teto de frequência)",
  sent: "Enviada",
  failed: "Falhou",
  delivered: "Entregue",
  bounced: "Devolvida (endereço inválido)",
  cancelled: "Cancelada",
};

export function isDeliveryStatus(value: unknown): value is DeliveryStatus {
  return typeof value === "string" && (DELIVERY_STATUSES as readonly string[]).includes(value);
}

export function deliveryStatusLabel(status: string): string {
  return isDeliveryStatus(status) ? DELIVERY_STATUS_LABELS[status] : status;
}

/** Estados finais (`disabled` volta à fila quando o provedor liga). */
export const TERMINAL_DELIVERY_STATUSES: readonly DeliveryStatus[] = [
  "delivered",
  "bounced",
  "blocked_consent",
  "suppressed_frequency",
  "cancelled",
];

export function isTerminalDeliveryStatus(status: DeliveryStatus): boolean {
  return TERMINAL_DELIVERY_STATUSES.includes(status);
}

/**
 * Retry só para falha transitória (`failed`) dentro do teto de
 * tentativas da entrega. Bloqueio/supressão/devolução são permanentes.
 */
export function shouldRetryDelivery(
  status: DeliveryStatus,
  attempts: number,
  maxAttempts: number = MAX_DELIVERY_ATTEMPTS,
): boolean {
  return status === "failed" && attempts < maxAttempts;
}

export interface DeliverySummary {
  total: number;
  byStatus: Record<DeliveryStatus, number>;
  /** sent+delivered sobre tentadas; `null` sem denominador. */
  deliveryRate: number | null;
  /** failed+bounced sobre tentadas; `null` sem denominador. */
  failureRate: number | null;
}

/** Resumo honesto: taxa sem base é `null` ("sem base"), nunca 0 inventado. */
export function summarizeDeliveries(statuses: readonly string[]): DeliverySummary {
  const byStatus = Object.fromEntries(DELIVERY_STATUSES.map((s) => [s, 0])) as Record<
    DeliveryStatus,
    number
  >;
  let total = 0;
  for (const status of statuses) {
    if (!isDeliveryStatus(status)) continue;
    byStatus[status] += 1;
    total += 1;
  }
  const attempted = byStatus.sent + byStatus.delivered + byStatus.failed + byStatus.bounced;
  const delivered = byStatus.sent + byStatus.delivered;
  return {
    total,
    byStatus,
    deliveryRate: attempted > 0 ? delivered / attempted : null,
    failureRate: attempted > 0 ? (byStatus.failed + byStatus.bounced) / attempted : null,
  };
}

// ---------------------------------------------------------------------------
// Suporte: status, prioridade, categoria e transições
// ---------------------------------------------------------------------------

export const TICKET_STATUSES = [
  "open",
  "in_progress",
  "waiting_customer",
  "resolved",
  "closed",
] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];

export const TICKET_STATUS_LABELS: Record<TicketStatus, string> = {
  open: "Aberto",
  in_progress: "Em atendimento",
  waiting_customer: "Aguardando cliente",
  resolved: "Resolvido",
  closed: "Fechado",
};

export function isTicketStatus(value: unknown): value is TicketStatus {
  return typeof value === "string" && (TICKET_STATUSES as readonly string[]).includes(value);
}

export const TICKET_PRIORITIES = ["low", "normal", "high", "urgent"] as const;
export type TicketPriority = (typeof TICKET_PRIORITIES)[number];

export const TICKET_PRIORITY_LABELS: Record<TicketPriority, string> = {
  low: "Baixa",
  normal: "Normal",
  high: "Alta",
  urgent: "Urgente",
};

export const TICKET_CATEGORIES = [
  "order",
  "delivery",
  "payment",
  "product",
  "account",
  "loyalty",
  "other",
] as const;
export type TicketCategory = (typeof TICKET_CATEGORIES)[number];

export const TICKET_CATEGORY_LABELS: Record<TicketCategory, string> = {
  order: "Pedido",
  delivery: "Entrega",
  payment: "Pagamento",
  product: "Produto",
  account: "Conta",
  loyalty: "Fidelidade",
  other: "Outro",
};

export type TicketActor = "customer" | "staff";

const TICKET_TRANSITIONS_STAFF: Record<TicketStatus, readonly TicketStatus[]> = {
  open: ["in_progress", "waiting_customer", "resolved", "closed"],
  in_progress: ["open", "waiting_customer", "resolved", "closed"],
  waiting_customer: ["in_progress", "resolved", "closed"],
  resolved: ["open", "closed"],
  closed: ["open"],
};

/**
 * Transição de chamado por ator. Equipe: mapa completo. Cliente: só
 * reabrir (`resolved` → `open`, também respondendo) e confirmar o
 * fechamento de um resolvido. Chamado `closed` não aceita resposta
 * (RPC recusa) — reabrir é ato da equipe.
 */
export function canTransitionTicket(
  from: TicketStatus,
  to: TicketStatus,
  actor: TicketActor,
): boolean {
  if (from === to) return false;
  if (actor === "staff") return TICKET_TRANSITIONS_STAFF[from].includes(to);
  if (to === "open") return from === "resolved";
  if (to === "closed") return from === "resolved";
  return false;
}

export function allowedTicketTransitions(from: TicketStatus, actor: TicketActor): TicketStatus[] {
  return TICKET_STATUSES.filter((to) => canTransitionTicket(from, to, actor));
}

/** Chamado que ainda pede ação da equipe. */
export function isTicketOpen(status: TicketStatus): boolean {
  return status === "open" || status === "in_progress" || status === "waiting_customer";
}
