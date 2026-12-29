/**
 * Fase 21 (unidade A) — núcleo puro de integração, vendor-independent.
 *
 * Contratos sem I/O e sem nenhum fornecedor/endpoint presumido:
 * domínios e autoridade por domínio, envelope de evento versionado com
 * idempotência e sequência, matching explícito de identidade
 * (external_id > SKU > EAN único; ambíguo vai para revisão manual),
 * retry com backoff exponencial + cap + jitter determinístico injetável,
 * decisão de fila, duplicado/fora de ordem, falha parcial de lote,
 * reconciliação (diff full/incremental) e parse seguro de CSV/XML para
 * registros canônicos (sem libs novas; XML rejeita DOCTYPE/entidades).
 *
 * Nada aqui conhece ERP/PDV concreto, URL, segredo ou regra de um
 * fornecedor específico: adaptadores vivem em integration-adapters.ts e
 * recebem transporte/segredo por injeção. Valores desconhecidos nunca
 * viram chute (ex.: identidade ausente não casa com nada).
 */

// ---------------------------------------------------------------------------
// Erros e resultados
// ---------------------------------------------------------------------------

export type IntegrationErrorCode =
  | "invalid_envelope"
  | "invalid_authority"
  | "authority_readonly"
  | "invalid_config"
  | "invalid_identity"
  | "parse_error"
  | "payload_too_large"
  | "http_error"
  | "network_error"
  | "timeout"
  | "signature_invalid"
  | "secret_unavailable"
  | "unknown";

export class IntegrationError extends Error {
  readonly code: IntegrationErrorCode;
  /** true = vale tentar de novo (fila retry); false = permanente/manual. */
  readonly retryable: boolean;
  readonly issues: ValidationIssue[];

  constructor(
    code: IntegrationErrorCode,
    message: string,
    options: { retryable?: boolean; issues?: ValidationIssue[] } = {},
  ) {
    super(message);
    this.name = "IntegrationError";
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.issues = options.issues ?? [];
  }
}

export interface ValidationIssue {
  path: string;
  code: string;
  message: string;
}

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; errors: ValidationIssue[] };

// ---------------------------------------------------------------------------
// Domínios e autoridade
// ---------------------------------------------------------------------------

export const INTEGRATION_DOMAINS = [
  "catalog",
  "product",
  "category",
  "brand",
  "price",
  "promotion",
  "stock",
  "order",
  "cancellation",
  "return",
  "ack",
] as const;
export type IntegrationDomain = (typeof INTEGRATION_DOMAINS)[number];

export function isIntegrationDomain(value: unknown): value is IntegrationDomain {
  return typeof value === "string" && (INTEGRATION_DOMAINS as readonly string[]).includes(value);
}

/**
 * Quem é a fonte da verdade de um domínio:
 * - "nexxa": a loja edita localmente e publica para fora;
 * - "erp" / "pdv": sistema externo manda; local é somente leitura;
 * - "manual": sem sincronização automática; edição humana local.
 */
export const INTEGRATION_AUTHORITIES = ["nexxa", "erp", "pdv", "manual"] as const;
export type IntegrationAuthority = (typeof INTEGRATION_AUTHORITIES)[number];
export type AuthorityMap = Partial<Record<IntegrationDomain, IntegrationAuthority>>;

/**
 * Defaults sugeridos AO ATIVAR (configuração da loja sobrescreve por
 * domínio; enquanto nada está conectado, a configuração da loja deve
 * manter tudo em "manual" — estes defaults não conectam nada sozinhos).
 * Não são regra de fornecedor: só um ponto inicial sensato — cadastro,
 * preço e estoque costumam nascer no ERP/PDV; pedido e cancelamento
 * nascem na loja; devolução exige conferência humana; ack vem do PDV/ERP
 * que recebeu o pedido.
 */
export const DEFAULT_AUTHORITY: Readonly<Record<IntegrationDomain, IntegrationAuthority>> = {
  catalog: "erp",
  product: "erp",
  category: "erp",
  brand: "erp",
  price: "erp",
  promotion: "nexxa",
  stock: "pdv",
  order: "nexxa",
  cancellation: "nexxa",
  return: "manual",
  ack: "pdv",
};

export function resolveAuthority(
  domain: IntegrationDomain,
  overrides?: AuthorityMap,
): IntegrationAuthority {
  const override = overrides?.[domain];
  if (override === undefined) return DEFAULT_AUTHORITY[domain];
  if (!(INTEGRATION_AUTHORITIES as readonly string[]).includes(override)) {
    throw new IntegrationError(
      "invalid_authority",
      `Autoridade inválida para ${domain}: ${String(override)}`,
    );
  }
  return override;
}

/** Direção esperada da sincronização dado quem manda no domínio. */
export type SyncDirection = "inbound" | "outbound" | "manual";
export function syncDirection(domain: IntegrationDomain, overrides?: AuthorityMap): SyncDirection {
  const authority = resolveAuthority(domain, overrides);
  if (authority === "nexxa") return "outbound";
  if (authority === "manual") return "manual";
  return "inbound";
}

/**
 * Um ator pode editar o domínio? Só quem é a autoridade — exceto
 * "manual", que significa edição humana local (ator "nexxa").
 */
export function canEditAs(
  domain: IntegrationDomain,
  actor: IntegrationAuthority,
  overrides?: AuthorityMap,
): boolean {
  const authority = resolveAuthority(domain, overrides);
  if (authority === "manual") return actor === "nexxa" || actor === "manual";
  return authority === actor;
}

/** Edição local (na loja/Nexxa) é permitida neste domínio? */
export function canLocalEdit(domain: IntegrationDomain, overrides?: AuthorityMap): boolean {
  return canEditAs(domain, "nexxa", overrides);
}

export function assertCanLocalEdit(domain: IntegrationDomain, overrides?: AuthorityMap): void {
  if (!canLocalEdit(domain, overrides)) {
    const authority = resolveAuthority(domain, overrides);
    throw new IntegrationError(
      "authority_readonly",
      `Domínio ${domain} é somente leitura local (autoridade: ${authority}).`,
    );
  }
}

// ---------------------------------------------------------------------------
// Payloads canônicos por domínio (campos extras mapeados são preservados)
// ---------------------------------------------------------------------------

export interface CatalogPayload {
  name?: string;
  active?: boolean;
  [key: string]: unknown;
}
export interface ProductPayload {
  sku?: string;
  ean?: string;
  name?: string;
  category_external_id?: string;
  brand_external_id?: string;
  active?: boolean;
  [key: string]: unknown;
}
export interface CategoryPayload {
  name?: string;
  parent_external_id?: string | null;
  active?: boolean;
  [key: string]: unknown;
}
export interface BrandPayload {
  name?: string;
  active?: boolean;
  [key: string]: unknown;
}
export interface PricePayload {
  sku?: string;
  ean?: string;
  price_cents?: number;
  compare_at_cents?: number | null;
  currency?: string;
  [key: string]: unknown;
}
export interface PromotionPayload {
  name?: string;
  starts_at?: string;
  ends_at?: string;
  active?: boolean;
  [key: string]: unknown;
}
export interface StockPayload {
  sku?: string;
  ean?: string;
  /** null = saldo desconhecido; nunca converter para zero. */
  quantity?: number | null;
  [key: string]: unknown;
}
export interface OrderPayload {
  status?: string;
  total_cents?: number;
  currency?: string;
  items?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}
export interface CancellationPayload {
  order_external_id?: string;
  reason?: string;
  [key: string]: unknown;
}
export interface ReturnPayload {
  order_external_id?: string;
  reason?: string;
  status?: string;
  [key: string]: unknown;
}
export interface AckPayload {
  /** event_id / idempotency_key do evento confirmado. */
  ack_event_id?: string;
  ack_idempotency_key?: string;
  status?: "applied" | "duplicate" | "rejected" | "failed";
  error_code?: string;
  message?: string;
  [key: string]: unknown;
}

export interface IntegrationPayloadByDomain {
  catalog: CatalogPayload;
  product: ProductPayload;
  category: CategoryPayload;
  brand: BrandPayload;
  price: PricePayload;
  promotion: PromotionPayload;
  stock: StockPayload;
  order: OrderPayload;
  cancellation: CancellationPayload;
  return: ReturnPayload;
  ack: AckPayload;
}

// ---------------------------------------------------------------------------
// Envelope de evento versionado
// ---------------------------------------------------------------------------

export const INTEGRATION_ENVELOPE_VERSION = 1;

export interface IntegrationEventEnvelope<
  D extends IntegrationDomain = IntegrationDomain,
  P = Record<string, unknown>,
> {
  version: typeof INTEGRATION_ENVELOPE_VERSION;
  event_id: string;
  /** Chave estável do efeito: reenvio com a mesma chave não reaplica. */
  idempotency_key: string;
  entity: D;
  external_id: string;
  /** Sequência monotônica por (entity, external_id), começando em ≥ 0. */
  sequence: number;
  occurred_at: string; // ISO 8601
  /** Origem lógica declarada pelo emissor (ex.: "erp", "pdv", "nexxa"). */
  source?: string;
  payload: P;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function validateEnvelope(input: unknown): ValidationResult<IntegrationEventEnvelope> {
  const errors: ValidationIssue[] = [];
  if (!isPlainRecord(input)) {
    return {
      ok: false,
      errors: [{ path: "", code: "not_object", message: "Envelope deve ser um objeto." }],
    };
  }
  if (input["version"] !== INTEGRATION_ENVELOPE_VERSION) {
    errors.push({
      path: "version",
      code: "unsupported_version",
      message: `version deve ser ${INTEGRATION_ENVELOPE_VERSION}.`,
    });
  }
  if (!nonEmptyString(input["event_id"])) {
    errors.push({ path: "event_id", code: "required", message: "event_id é obrigatório." });
  }
  if (!nonEmptyString(input["idempotency_key"])) {
    errors.push({
      path: "idempotency_key",
      code: "required",
      message: "idempotency_key é obrigatória.",
    });
  }
  if (!isIntegrationDomain(input["entity"])) {
    errors.push({
      path: "entity",
      code: "invalid_domain",
      message: `entity deve ser um de: ${INTEGRATION_DOMAINS.join(", ")}.`,
    });
  }
  if (!nonEmptyString(input["external_id"])) {
    errors.push({
      path: "external_id",
      code: "required",
      message: "external_id é obrigatório.",
    });
  }
  if (
    typeof input["sequence"] !== "number" ||
    !Number.isInteger(input["sequence"]) ||
    input["sequence"] < 0
  ) {
    errors.push({
      path: "sequence",
      code: "invalid_sequence",
      message: "sequence deve ser inteiro ≥ 0.",
    });
  }
  if (!nonEmptyString(input["occurred_at"]) || Number.isNaN(Date.parse(input["occurred_at"]))) {
    errors.push({
      path: "occurred_at",
      code: "invalid_timestamp",
      message: "occurred_at deve ser ISO 8601 válido.",
    });
  }
  if (input["source"] !== undefined && !nonEmptyString(input["source"])) {
    errors.push({
      path: "source",
      code: "invalid_source",
      message: "source, quando presente, deve ser texto não vazio.",
    });
  }
  if (!isPlainRecord(input["payload"])) {
    errors.push({
      path: "payload",
      code: "invalid_payload",
      message: "payload deve ser um objeto.",
    });
  }
  if (errors.length > 0) return { ok: false, errors };
  const envelope: IntegrationEventEnvelope = {
    version: INTEGRATION_ENVELOPE_VERSION,
    event_id: (input["event_id"] as string).trim(),
    idempotency_key: (input["idempotency_key"] as string).trim(),
    entity: input["entity"] as IntegrationDomain,
    external_id: (input["external_id"] as string).trim(),
    sequence: input["sequence"] as number,
    occurred_at: new Date(input["occurred_at"] as string).toISOString(),
    payload: input["payload"] as Record<string, unknown>,
  };
  if (input["source"] !== undefined) envelope.source = (input["source"] as string).trim();
  return { ok: true, value: envelope };
}

/**
 * Chave de idempotência determinística a partir da identidade do efeito.
 * Mesmo (source, entity, external_id, sequence) ⇒ mesma chave, então um
 * reenvio do mesmo passo é reconhecido como duplicado, não reaplicado.
 */
export function deriveIdempotencyKey(parts: {
  entity: IntegrationDomain;
  external_id: string;
  sequence: number;
  source?: string;
}): string {
  const enc = (value: string) => encodeURIComponent(value.trim());
  return [
    "v1",
    enc(parts.source ?? "nexxa"),
    enc(parts.entity),
    enc(parts.external_id),
    String(parts.sequence),
  ].join(":");
}

export interface BuildEnvelopeInput<
  D extends IntegrationDomain = IntegrationDomain,
  P = IntegrationPayloadByDomain[D],
> {
  entity: D;
  external_id: string;
  sequence: number;
  payload: P;
  event_id?: string;
  idempotency_key?: string;
  occurred_at?: string;
  source?: string;
}

export function buildEnvelope<D extends IntegrationDomain>(
  input: BuildEnvelopeInput<D>,
  deps: { idFactory?: () => string; now?: () => Date } = {},
): IntegrationEventEnvelope<D, IntegrationPayloadByDomain[D]> {
  let eventId = input["event_id"];
  if (!nonEmptyString(eventId)) {
    eventId = deps.idFactory?.() ?? globalThis.crypto?.randomUUID?.();
  }
  if (!nonEmptyString(eventId)) {
    throw new IntegrationError(
      "invalid_envelope",
      "event_id ausente e nenhum idFactory/crypto.randomUUID disponível.",
    );
  }
  const candidate: Record<string, unknown> = {
    version: INTEGRATION_ENVELOPE_VERSION,
    event_id: eventId,
    idempotency_key:
      input["idempotency_key"] ??
      deriveIdempotencyKey({
        entity: input["entity"],
        external_id: input["external_id"],
        sequence: input["sequence"],
        ...(input["source"] !== undefined ? { source: input["source"] } : {}),
      }),
    entity: input["entity"],
    external_id: input["external_id"],
    sequence: input["sequence"],
    occurred_at: input["occurred_at"] ?? (deps.now?.() ?? new Date()).toISOString(),
    payload: input["payload"],
  };
  if (input["source"] !== undefined) candidate["source"] = input["source"];
  const result = validateEnvelope(candidate);
  if (!result.ok) {
    throw new IntegrationError("invalid_envelope", "Envelope inválido.", {
      issues: result.errors,
    });
  }
  return result.value as IntegrationEventEnvelope<D, IntegrationPayloadByDomain[D]>;
}

// ---------------------------------------------------------------------------
// Identidade e matching explícito: external_id > SKU > EAN único
// ---------------------------------------------------------------------------

export interface EntityIdentity {
  external_id?: string | null;
  sku?: string | null;
  ean?: string | null;
}

export interface LocalEntityRef extends EntityIdentity {
  id: string;
}

export type MatchKey = "external_id" | "sku" | "ean";
export const MATCH_PRIORITY: readonly MatchKey[] = ["external_id", "sku", "ean"];

export function normalizeExternalId(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** SKU compara sem caixa nem espaços das pontas (código interno da loja). */
export function normalizeSku(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toUpperCase();
  return trimmed.length > 0 ? trimmed : null;
}

/** EAN/GTIN: só dígitos (espaços e hífens de digitação são removidos). */
export function normalizeEan(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const digits = value.replace(/[\s-]/g, "");
  return /^\d+$/.test(digits) ? digits : null;
}

export function normalizeIdentity(identity: EntityIdentity): Record<MatchKey, string | null> {
  return {
    external_id: normalizeExternalId(identity.external_id),
    sku: normalizeSku(identity.sku),
    ean: normalizeEan(identity.ean),
  };
}

export function hasAnyIdentity(identity: EntityIdentity): boolean {
  const normalized = normalizeIdentity(identity);
  return MATCH_PRIORITY.some((key) => normalized[key] !== null);
}

export type MatchResult =
  | { status: "matched"; by: MatchKey; local: LocalEntityRef }
  | {
      status: "ambiguous";
      by: MatchKey;
      candidates: LocalEntityRef[];
      requires_manual: true;
      reason: string;
    }
  | { status: "unmatched"; requires_manual: false; reason: string };

/**
 * Casa um registro que chegou com os registros locais, na prioridade
 * external_id > SKU > EAN:
 * - chave presente com exatamente 1 candidato ⇒ matched;
 * - chave presente com 2+ candidatos ⇒ ambiguous (revisão manual) e NÃO
 *   cai para a chave mais fraca: duplicidade na chave forte é problema
 *   de cadastro, não algo para resolver no chute;
 * - chave presente sem candidato ⇒ tenta a próxima chave (permite, por
 *   exemplo, vincular external_id novo a um SKU já conhecido);
 * - nenhuma chave presente/casada ⇒ unmatched.
 * Nunca casa por nome nem por semelhança.
 */
export function matchEntity(
  incoming: EntityIdentity,
  locals: readonly LocalEntityRef[],
): MatchResult {
  const wanted = normalizeIdentity(incoming);
  if (!MATCH_PRIORITY.some((key) => wanted[key] !== null)) {
    return {
      status: "unmatched",
      requires_manual: false,
      reason: "Registro sem external_id, SKU ou EAN válido.",
    };
  }
  for (const key of MATCH_PRIORITY) {
    const value = wanted[key];
    if (value === null) continue;
    const seenIds = new Set<string>();
    const candidates: LocalEntityRef[] = [];
    for (const local of locals) {
      if (seenIds.has(local.id)) continue;
      if (normalizeIdentity(local)[key] === value) {
        seenIds.add(local.id);
        candidates.push(local);
      }
    }
    if (candidates.length === 1) {
      return { status: "matched", by: key, local: candidates[0] as LocalEntityRef };
    }
    if (candidates.length > 1) {
      return {
        status: "ambiguous",
        by: key,
        candidates,
        requires_manual: true,
        reason: `${candidates.length} registros locais com o mesmo ${key}; revisão manual.`,
      };
    }
    // zero candidatos nesta chave: tenta a próxima, mais fraca.
  }
  return {
    status: "unmatched",
    requires_manual: false,
    reason: "Nenhum registro local com external_id, SKU ou EAN correspondente.",
  };
}

// ---------------------------------------------------------------------------
// Retry: backoff exponencial com cap e jitter determinístico injetável
// ---------------------------------------------------------------------------

export interface RetryPolicy {
  base_delay_ms: number;
  max_delay_ms: number; // cap duro do delay final, já com jitter
  multiplier: number;
  max_attempts: number; // total de tentativas (inclui a primeira)
  jitter_ratio: number; // 0..1 — fração do delay espalhada pelo jitter
}

export const DEFAULT_RETRY_POLICY: Readonly<RetryPolicy> = {
  base_delay_ms: 1_000,
  max_delay_ms: 300_000,
  multiplier: 2,
  max_attempts: 5,
  jitter_ratio: 0.2,
};

export function normalizeRetryPolicy(policy?: Partial<RetryPolicy>): RetryPolicy {
  const merged = { ...DEFAULT_RETRY_POLICY, ...policy };
  const clamp = (value: number, min: number, max: number, fallback: number) =>
    Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
  const base = clamp(merged.base_delay_ms, 0, 86_400_000, DEFAULT_RETRY_POLICY.base_delay_ms);
  return {
    base_delay_ms: base,
    max_delay_ms: Math.max(
      base,
      clamp(merged.max_delay_ms, 0, 86_400_000, DEFAULT_RETRY_POLICY.max_delay_ms),
    ),
    multiplier: clamp(merged.multiplier, 1, 10, DEFAULT_RETRY_POLICY.multiplier),
    max_attempts: Math.floor(clamp(merged.max_attempts, 1, 100, DEFAULT_RETRY_POLICY.max_attempts)),
    jitter_ratio: clamp(merged.jitter_ratio, 0, 1, DEFAULT_RETRY_POLICY.jitter_ratio),
  };
}

/**
 * Jitter pseudo-aleatório determinístico (hash FNV-1a de seed+attempt):
 * a mesma seed (ex.: idempotency_key) sempre produz o mesmo espalhamento,
 * sem Math.random — testável e reproduzível entre processos.
 * Retorna valor em [0, 1).
 */
export function deterministicJitter(seed: string, attempt: number): number {
  let hash = 0x811c9dc5;
  const text = `${seed}#${attempt}`;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) / 0x1_0000_0000;
}

/**
 * Delay antes da próxima tentativa, após a tentativa `attempt` (1-based)
 * ter falhado: base * multiplier^(attempt-1), limitado ao cap, com
 * jitter simétrico de ±jitter_ratio/2. O jitter pode ser injetado como
 * número em [0,1), função (attempt) => [0,1), ou seed determinística;
 * sem injeção usa seed vazia (ainda determinístico, nunca Math.random).
 */
export function computeRetryDelayMs(
  attempt: number,
  policy?: Partial<RetryPolicy>,
  jitter?: number | string | ((attempt: number) => number),
): number {
  const normalized = normalizeRetryPolicy(policy);
  const safeAttempt = Math.max(1, Math.floor(Number.isFinite(attempt) ? attempt : 1));
  const exponential = normalized.base_delay_ms * normalized.multiplier ** (safeAttempt - 1);
  const capped = Math.min(normalized.max_delay_ms, exponential);
  let sample: number;
  if (typeof jitter === "number") sample = jitter;
  else if (typeof jitter === "function") sample = jitter(safeAttempt);
  else sample = deterministicJitter(jitter ?? "", safeAttempt);
  if (!Number.isFinite(sample)) sample = 0.5;
  sample = Math.min(1, Math.max(0, sample));
  const spread = capped * normalized.jitter_ratio;
  const delayed = capped - spread / 2 + spread * sample;
  return Math.round(Math.min(normalized.max_delay_ms, Math.max(0, delayed)));
}

// ---------------------------------------------------------------------------
// Fila: decisão de transição, duplicado e fora de ordem
// ---------------------------------------------------------------------------

/** Estados de trabalho da fila; "completed" é o terminal de sucesso. */
export const QUEUE_STATUSES = [
  "pending",
  "processing",
  "retry",
  "dead_letter",
  "completed",
] as const;
export type QueueStatus = (typeof QUEUE_STATUSES)[number];

export type QueueOutcome =
  | "start"
  | "succeeded"
  | "failed_retryable"
  | "failed_permanent"
  | "duplicate"
  | "out_of_order"
  | "manual_requeue";

export interface QueueDecision {
  status: QueueStatus;
  previous_status: QueueStatus;
  /** Tentativas já consumidas após esta decisão. */
  attempt: number;
  delay_ms: number | null;
  next_attempt_at: string | null;
  reason: string;
  requires_manual: boolean;
}

function toDate(value: Date | string | number | undefined): Date {
  if (value === undefined) return new Date();
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? new Date() : date;
}

/**
 * Decide a próxima situação de um item da fila. `attempt` é o número da
 * tentativa que acabou de acontecer (1-based) nos desfechos de falha.
 * Transições inválidas não inventam estado: mantêm o atual e sinalizam
 * requires_manual quando só uma pessoa pode destravar (ex.: dead_letter).
 */
export function decideQueueTransition(input: {
  status: QueueStatus;
  outcome: QueueOutcome;
  attempt?: number;
  policy?: Partial<RetryPolicy>;
  now?: Date | string | number;
  jitter?: number | string | ((attempt: number) => number);
}): QueueDecision {
  const policy = normalizeRetryPolicy(input.policy);
  const now = toDate(input.now);
  const attempt = Math.max(0, Math.floor(input.attempt ?? 0));
  const base: QueueDecision = {
    status: input.status,
    previous_status: input.status,
    attempt,
    delay_ms: null,
    next_attempt_at: null,
    reason: "",
    requires_manual: false,
  };
  const scheduled = (delayAttempt: number, reason: string): QueueDecision => {
    const delay = computeRetryDelayMs(delayAttempt, policy, input.jitter);
    return {
      ...base,
      delay_ms: delay,
      next_attempt_at: new Date(now.getTime() + delay).toISOString(),
      reason,
    };
  };

  switch (input.outcome) {
    case "start": {
      if (input.status === "pending" || input.status === "retry") {
        return { ...base, status: "processing", reason: "Tentativa iniciada." };
      }
      return {
        ...base,
        reason: `Não é possível iniciar a partir de ${input.status}.`,
        requires_manual: input.status === "dead_letter",
      };
    }
    case "succeeded": {
      if (input.status === "processing") {
        return { ...base, status: "completed", reason: "Aplicado com sucesso." };
      }
      return { ...base, reason: `Sucesso inesperado em ${input.status}; mantido.` };
    }
    case "duplicate": {
      if (input.status === "dead_letter" || input.status === "completed") {
        return { ...base, reason: "Duplicado de item já terminal; ignorado." };
      }
      return {
        ...base,
        status: "completed",
        reason: "Duplicado (event_id/idempotency_key já aplicado); sem reaplicar.",
      };
    }
    case "out_of_order": {
      if (input.status === "dead_letter" || input.status === "completed") {
        return { ...base, reason: "Fora de ordem em item terminal; mantido." };
      }
      // Volta para pending aguardando a sequência que falta; o delay
      // evita busy-loop enquanto o evento anterior não chega.
      return {
        ...scheduled(Math.max(1, attempt), "Sequência com lacuna; aguardando evento anterior."),
        status: "pending",
      };
    }
    case "failed_permanent": {
      if (input.status === "processing") {
        return {
          ...base,
          status: "dead_letter",
          attempt: Math.max(1, attempt),
          reason: "Falha permanente; requer correção manual.",
          requires_manual: true,
        };
      }
      return { ...base, reason: `Falha permanente inesperada em ${input.status}; mantido.` };
    }
    case "failed_retryable": {
      if (input.status !== "processing") {
        return { ...base, reason: `Falha inesperada em ${input.status}; mantido.` };
      }
      const failedAttempt = Math.max(1, attempt);
      if (failedAttempt >= policy.max_attempts) {
        return {
          ...base,
          status: "dead_letter",
          attempt: failedAttempt,
          reason: `Tentativas esgotadas (${failedAttempt}/${policy.max_attempts}).`,
          requires_manual: true,
        };
      }
      return {
        ...scheduled(
          failedAttempt,
          `Falha transitória; retry ${failedAttempt + 1}/${policy.max_attempts}.`,
        ),
        status: "retry",
        attempt: failedAttempt,
      };
    }
    case "manual_requeue": {
      if (input.status === "dead_letter") {
        return {
          ...base,
          status: "pending",
          attempt: 0,
          reason: "Reenfileirado manualmente após correção.",
        };
      }
      return {
        ...base,
        reason: `Reenfileirar manualmente só vale para dead_letter (atual: ${input.status}).`,
        requires_manual: input.status === "completed",
      };
    }
  }
}

// --- Sequência / duplicidade -------------------------------------------------

export interface SequenceState {
  seen_event_ids: readonly string[];
  seen_idempotency_keys: readonly string[];
  /** Última sequência aplicada por `${entity}:${external_id}`. */
  last_sequence: Readonly<Record<string, number>>;
}

export const EMPTY_SEQUENCE_STATE: SequenceState = {
  seen_event_ids: [],
  seen_idempotency_keys: [],
  last_sequence: {},
};

export function sequenceKey(entity: IntegrationDomain, externalId: string): string {
  return `${entity}:${externalId.trim()}`;
}

export interface SequenceEvaluation {
  decision: "accept" | "duplicate" | "out_of_order" | "stale";
  reason: string;
  /** Próxima sequência esperada, quando já há baseline. */
  expected_sequence: number | null;
  /** Desfecho de fila correspondente (null quando deve processar). */
  queue_outcome: "duplicate" | "out_of_order" | null;
}

/**
 * Avalia um envelope contra o estado já aplicado:
 * - event_id ou idempotency_key já vistos ⇒ duplicate (não reaplica);
 * - sequence ≤ última aplicada ⇒ stale (chegou atrasado; trata como
 *   duplicado para a fila);
 * - sequence > última + 1 ⇒ out_of_order (lacuna; aguardar o anterior);
 * - sem baseline ⇒ accept (primeiro evento define o ponto de partida);
 * - sequence == última + 1 ⇒ accept.
 */
export function evaluateSequence(
  envelope: Pick<
    IntegrationEventEnvelope,
    "event_id" | "idempotency_key" | "entity" | "external_id" | "sequence"
  >,
  state: SequenceState,
): SequenceEvaluation {
  if (state.seen_event_ids.includes(envelope.event_id)) {
    return {
      decision: "duplicate",
      reason: "event_id já aplicado.",
      expected_sequence: null,
      queue_outcome: "duplicate",
    };
  }
  if (state.seen_idempotency_keys.includes(envelope.idempotency_key)) {
    return {
      decision: "duplicate",
      reason: "idempotency_key já aplicada.",
      expected_sequence: null,
      queue_outcome: "duplicate",
    };
  }
  const last = state.last_sequence[sequenceKey(envelope.entity, envelope.external_id)];
  if (last === undefined) {
    return {
      decision: "accept",
      reason: "Primeiro evento da entidade; baseline de sequência.",
      expected_sequence: null,
      queue_outcome: null,
    };
  }
  const expected = last + 1;
  if (envelope.sequence === expected) {
    return {
      decision: "accept",
      reason: "Sequência seguinte à última aplicada.",
      expected_sequence: expected,
      queue_outcome: null,
    };
  }
  if (envelope.sequence > expected) {
    return {
      decision: "out_of_order",
      reason: `Lacuna de sequência: esperado ${expected}, recebido ${envelope.sequence}.`,
      expected_sequence: expected,
      queue_outcome: "out_of_order",
    };
  }
  return {
    decision: "stale",
    reason: `Sequência ${envelope.sequence} já superada (última aplicada: ${last}).`,
    expected_sequence: expected,
    queue_outcome: "duplicate",
  };
}

/** Registra um envelope aceito/aplicado no estado (retorna estado novo). */
export function recordSequence(
  envelope: Pick<
    IntegrationEventEnvelope,
    "event_id" | "idempotency_key" | "entity" | "external_id" | "sequence"
  >,
  state: SequenceState,
): SequenceState {
  const key = sequenceKey(envelope.entity, envelope.external_id);
  const last = state.last_sequence[key];
  return {
    seen_event_ids: state.seen_event_ids.includes(envelope.event_id)
      ? state.seen_event_ids
      : [...state.seen_event_ids, envelope.event_id],
    seen_idempotency_keys: state.seen_idempotency_keys.includes(envelope.idempotency_key)
      ? state.seen_idempotency_keys
      : [...state.seen_idempotency_keys, envelope.idempotency_key],
    last_sequence: {
      ...state.last_sequence,
      [key]: last === undefined ? envelope.sequence : Math.max(last, envelope.sequence),
    },
  };
}

/** Tracker em memória (estado serializável via snapshot) sobre as funções puras. */
export function createSequenceTracker(initial: SequenceState = EMPTY_SEQUENCE_STATE) {
  let state: SequenceState = {
    seen_event_ids: [...initial.seen_event_ids],
    seen_idempotency_keys: [...initial.seen_idempotency_keys],
    last_sequence: { ...initial.last_sequence },
  };
  return {
    evaluate(envelope: Parameters<typeof evaluateSequence>[0]): SequenceEvaluation {
      return evaluateSequence(envelope, state);
    },
    /** Avalia e, se accept, já registra. Retorna a avaliação. */
    checkAndRecord(envelope: Parameters<typeof evaluateSequence>[0]): SequenceEvaluation {
      const evaluation = evaluateSequence(envelope, state);
      if (evaluation.decision === "accept") state = recordSequence(envelope, state);
      return evaluation;
    },
    record(envelope: Parameters<typeof evaluateSequence>[0]): void {
      state = recordSequence(envelope, state);
    },
    snapshot(): SequenceState {
      return {
        seen_event_ids: [...state.seen_event_ids],
        seen_idempotency_keys: [...state.seen_idempotency_keys],
        last_sequence: { ...state.last_sequence },
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Classificação de erro e falha parcial de lote
// ---------------------------------------------------------------------------

/** HTTP transitório (retry) vs permanente, sem presumir fornecedor. */
export function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
}

export function classifyIntegrationError(error: unknown): {
  code: IntegrationErrorCode;
  retryable: boolean;
  message: string;
} {
  if (error instanceof IntegrationError) {
    return { code: error.code, retryable: error.retryable, message: error.message };
  }
  if (error instanceof Error) {
    const name = error.name.toLowerCase();
    if (name.includes("abort") || name.includes("timeout")) {
      return { code: "timeout", retryable: true, message: error.message };
    }
    if (error instanceof TypeError) {
      // fetch lança TypeError em falha de rede/DNS.
      return { code: "network_error", retryable: true, message: error.message };
    }
    return { code: "unknown", retryable: false, message: error.message };
  }
  return { code: "unknown", retryable: false, message: String(error) };
}

export type BatchItemStatus = "succeeded" | "failed" | "duplicate" | "deferred" | "ambiguous";

export interface BatchItemResult {
  index: number;
  external_id: string | null;
  status: BatchItemStatus;
  retryable?: boolean;
  error_code?: string;
  message?: string;
}

export interface BatchSummary {
  total: number;
  succeeded: number;
  failed: number;
  duplicate: number;
  deferred: number;
  ambiguous: number;
  /** succeeded = tudo ok; partial_failure = parte ok, parte não; failed = nada ok. */
  overall: "empty" | "succeeded" | "partial_failure" | "failed";
  retryable_indexes: number[];
  manual_indexes: number[];
}

export function summarizeBatch(results: readonly BatchItemResult[]): BatchSummary {
  const count = (status: BatchItemStatus) =>
    results.filter((result) => result.status === status).length;
  const succeeded = count("succeeded");
  const duplicate = count("duplicate");
  const ok = succeeded + duplicate; // duplicado é efeito já aplicado: não é falha
  const notOk = results.length - ok;
  return {
    total: results.length,
    succeeded,
    failed: count("failed"),
    duplicate,
    deferred: count("deferred"),
    ambiguous: count("ambiguous"),
    overall:
      results.length === 0
        ? "empty"
        : notOk === 0
          ? "succeeded"
          : ok === 0
            ? "failed"
            : "partial_failure",
    retryable_indexes: results
      .filter((result) => result.status === "failed" && result.retryable === true)
      .map((result) => result.index),
    manual_indexes: results
      .filter(
        (result) =>
          result.status === "ambiguous" ||
          (result.status === "failed" && result.retryable !== true),
      )
      .map((result) => result.index),
  };
}

/**
 * Processa um lote item a item, em ordem (sequência importa), sem abortar
 * o lote inteiro por causa de um item: falha vira resultado do item e o
 * resumo distingue sucesso total, parcial e falha total.
 */
export async function runBatch<T>(
  items: readonly T[],
  handler: (
    item: T,
    index: number,
  ) => Promise<Partial<BatchItemResult> | void> | Partial<BatchItemResult> | void,
  identityOf?: (item: T) => string | null,
): Promise<{ results: BatchItemResult[]; summary: BatchSummary }> {
  const results: BatchItemResult[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index] as T;
    const externalId = identityOf?.(item) ?? null;
    try {
      const outcome = await handler(item, index);
      results.push({
        index,
        external_id: outcome?.external_id ?? externalId,
        status: outcome?.status ?? "succeeded",
        ...(outcome?.retryable !== undefined ? { retryable: outcome.retryable } : {}),
        ...(outcome?.error_code !== undefined ? { error_code: outcome.error_code } : {}),
        ...(outcome?.message !== undefined ? { message: outcome.message } : {}),
      });
    } catch (error) {
      const classified = classifyIntegrationError(error);
      results.push({
        index,
        external_id: externalId,
        status: "failed",
        retryable: classified.retryable,
        error_code: classified.code,
        message: classified.message,
      });
    }
  }
  return { results, summary: summarizeBatch(results) };
}

// ---------------------------------------------------------------------------
// Registro canônico e reconciliação (diff full / incremental)
// ---------------------------------------------------------------------------

export interface CanonicalRecord extends EntityIdentity {
  domain: IntegrationDomain;
  /** Tombstone explícito: exclusão declarada, válida até no incremental. */
  deleted?: boolean;
  updated_at?: string;
  /** Campos do registro, sem as chaves de identidade/domain/deleted. */
  data: Record<string, unknown>;
}

function stableStringify(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .map(([key, entryValue]) => `${JSON.stringify(key)}:${stableStringify(entryValue)}`)
    .join(",")}}`;
}

export function canonicalDataEqual(a: unknown, b: unknown): boolean {
  return stableStringify(a) === stableStringify(b);
}

/** Campos de `data` que diferem entre local e remoto (união das chaves). */
export function changedFields(
  local: CanonicalRecord,
  remote: CanonicalRecord,
  fields?: readonly string[],
): string[] {
  const keys = fields
    ? [...fields]
    : [...new Set([...Object.keys(local.data), ...Object.keys(remote.data)])];
  return keys.filter((key) => !canonicalDataEqual(local.data[key], remote.data[key])).sort();
}

export type ReconcileMode = "full" | "incremental";

export interface ReconcileUpdate {
  local: CanonicalRecord;
  remote: CanonicalRecord;
  matched_by: MatchKey;
  changed_fields: string[];
}

export interface ReconcileAmbiguous {
  remote: CanonicalRecord;
  by: MatchKey;
  candidates: CanonicalRecord[];
  reason: string;
}

export interface ReconcileResult {
  mode: ReconcileMode;
  creates: CanonicalRecord[];
  updates: ReconcileUpdate[];
  unchanged: CanonicalRecord[];
  /**
   * Full: locais ausentes no remoto (candidatos a exclusão) + tombstones.
   * Incremental: SOMENTE tombstones explícitos — ausência não é exclusão.
   */
  deletes: CanonicalRecord[];
  ambiguous: ReconcileAmbiguous[];
  /** Tombstones sem correspondente local: nada a excluir, sem erro. */
  ignored_tombstones: CanonicalRecord[];
  summary: {
    creates: number;
    updates: number;
    unchanged: number;
    deletes: number;
    ambiguous: number;
    ignored_tombstones: number;
  };
}

function recordSortKey(record: CanonicalRecord): string {
  const identity = normalizeIdentity(record);
  return identity.external_id ?? identity.sku ?? identity.ean ?? "";
}

function sortRecords<T extends CanonicalRecord>(records: T[]): T[] {
  return records.sort((a, b) => {
    const ka = recordSortKey(a);
    const kb = recordSortKey(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
}

/**
 * Diff entre o estado local e um conjunto remoto, casando pela prioridade
 * external_id > SKU > EAN. Ambíguo nunca vira create/update/delete: vai
 * para revisão manual e protege os candidatos de exclusão no full.
 * Dois remotos casando com o mesmo local: o segundo é ambíguo/manual.
 */
export function reconcile(input: {
  local: readonly CanonicalRecord[];
  remote: readonly CanonicalRecord[];
  mode: ReconcileMode;
  fields?: readonly string[];
}): ReconcileResult {
  const localRefs: LocalEntityRef[] = input.local.map((record, index) => ({
    id: String(index),
    external_id: record.external_id ?? null,
    sku: record.sku ?? null,
    ean: record.ean ?? null,
  }));
  const creates: CanonicalRecord[] = [];
  const updates: ReconcileUpdate[] = [];
  const unchanged: CanonicalRecord[] = [];
  const deletes: CanonicalRecord[] = [];
  const ambiguous: ReconcileAmbiguous[] = [];
  const ignoredTombstones: CanonicalRecord[] = [];
  const claimedLocal = new Set<number>();
  const protectedLocal = new Set<number>();

  for (const remote of input.remote) {
    const match = matchEntity(remote, localRefs);
    if (match.status === "ambiguous") {
      const candidates = match.candidates.map(
        (candidate) => input.local[Number(candidate.id)] as CanonicalRecord,
      );
      for (const candidate of match.candidates) protectedLocal.add(Number(candidate.id));
      ambiguous.push({ remote, by: match.by, candidates, reason: match.reason });
      continue;
    }
    if (match.status === "unmatched") {
      if (remote.deleted === true) ignoredTombstones.push(remote);
      else creates.push(remote);
      continue;
    }
    const localIndex = Number(match.local.id);
    const local = input.local[localIndex] as CanonicalRecord;
    if (claimedLocal.has(localIndex)) {
      protectedLocal.add(localIndex);
      ambiguous.push({
        remote,
        by: match.by,
        candidates: [local],
        reason: "Outro registro remoto já casou com este local; revisão manual.",
      });
      continue;
    }
    claimedLocal.add(localIndex);
    if (remote.deleted === true) {
      deletes.push(local);
      continue;
    }
    const changed = changedFields(local, remote, input.fields);
    if (changed.length === 0) unchanged.push(remote);
    else updates.push({ local, remote, matched_by: match.by, changed_fields: changed });
  }

  if (input.mode === "full") {
    input.local.forEach((record, index) => {
      if (!claimedLocal.has(index) && !protectedLocal.has(index)) deletes.push(record);
    });
  }

  sortRecords(creates);
  sortRecords(unchanged);
  sortRecords(deletes);
  sortRecords(ignoredTombstones);
  updates.sort((a, b) => {
    const ka = recordSortKey(a.remote);
    const kb = recordSortKey(b.remote);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });

  return {
    mode: input.mode,
    creates,
    updates,
    unchanged,
    deletes,
    ambiguous,
    ignored_tombstones: ignoredTombstones,
    summary: {
      creates: creates.length,
      updates: updates.length,
      unchanged: unchanged.length,
      deletes: deletes.length,
      ambiguous: ambiguous.length,
      ignored_tombstones: ignoredTombstones.length,
    },
  };
}

// ---------------------------------------------------------------------------
// Parse seguro CSV/XML → registros canônicos (sem libs novas)
// ---------------------------------------------------------------------------

export const MAX_INTEGRATION_FILE_BYTES = 1_000_000;
export const MAX_INTEGRATION_FILE_ROWS = 5_000;

export interface ParseIssue {
  /** Linha do CSV (1-based, contando o cabeçalho) ou índice do registro XML. */
  row: number | null;
  code: string;
  message: string;
}

export interface ParseCanonicalResult {
  records: CanonicalRecord[];
  errors: ParseIssue[];
  /** Erro que impede qualquer registro (arquivo ilegível/inseguro). */
  fatal: ParseIssue | null;
}

const IDENTITY_ALIASES: Record<string, MatchKey> = {
  external_id: "external_id",
  id_externo: "external_id",
  codigo_externo: "external_id",
  sku: "sku",
  codigo: "sku",
  ean: "ean",
  gtin: "ean",
  barcode: "ean",
  codigo_barras: "ean",
};

const NUMERIC_FIELDS = new Set([
  "price",
  "price_cents",
  "compare_at_cents",
  "old_price",
  "stock",
  "quantity",
  "qty",
  "total_cents",
  "weight",
  "weight_value",
  "volume_value",
]);

function normalizeFieldName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\s-]+/g, "_")
    .replace(/[^a-z0-9_]/g, "");
}

/** Coerção conservadora: número só em campo numérico conhecido. */
function coerceFieldValue(field: string, raw: string): unknown {
  const value = raw.trim();
  if (value === "") return null;
  if (field === "deleted" || field === "active") {
    if (/^(true|1|sim|yes)$/i.test(value)) return true;
    if (/^(false|0|nao|no)$/i.test(value)) return false;
    return value;
  }
  if (NUMERIC_FIELDS.has(field)) {
    const numeric = Number(value.replace(/\.(?=\d{3}(\D|$))/g, "").replace(",", "."));
    if (Number.isFinite(numeric)) return numeric;
  }
  return value;
}

function toCanonicalRecord(
  domain: IntegrationDomain,
  fields: Record<string, unknown>,
): { record: CanonicalRecord } | { error: string } {
  const identity: Record<MatchKey, string | null> = {
    external_id: null,
    sku: null,
    ean: null,
  };
  const data: Record<string, unknown> = {};
  let deleted = false;
  let updatedAt: string | undefined;
  for (const [rawKey, value] of Object.entries(fields)) {
    const key = normalizeFieldName(rawKey);
    if (key === "") continue;
    const identityKey = IDENTITY_ALIASES[key];
    if (identityKey) {
      if (value !== null && value !== undefined && String(value).trim() !== "") {
        identity[identityKey] = String(value).trim();
      }
      continue;
    }
    if (key === "domain" || key === "entity") continue;
    if (key === "deleted") {
      deleted = value === true;
      continue;
    }
    if (key === "updated_at") {
      if (typeof value === "string" && value.trim() !== "") updatedAt = value.trim();
      continue;
    }
    data[key] = value;
  }
  if (!hasAnyIdentity(identity)) {
    return { error: "Registro sem external_id, SKU ou EAN válido." };
  }
  const record: CanonicalRecord = {
    domain,
    external_id: identity.external_id,
    sku: identity.sku,
    ean: identity.ean,
    data,
  };
  if (deleted) record.deleted = true;
  if (updatedAt !== undefined) record.updated_at = updatedAt;
  return { record };
}

function domainFromFields(
  fields: Record<string, unknown>,
  fallback: IntegrationDomain,
): IntegrationDomain | null {
  const raw = fields["domain"] ?? fields["entity"];
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const value = String(raw).trim().toLowerCase();
  return isIntegrationDomain(value) ? value : null;
}

function fileTooLarge(text: string, maxBytes: number): boolean {
  return new TextEncoder().encode(text).length > maxBytes;
}

// --- CSV ---------------------------------------------------------------------

/** RFC 4180: aspas, aspas duplicadas e quebras dentro do campo. */
function readCsvRows(text: string, delimiter: string): { rows: string[][] } | { error: string } {
  const source = text.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i] as string;
    if (inQuotes) {
      if (char === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"' && field === "") {
      inQuotes = true;
    } else if (char === delimiter) {
      row.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && source[i + 1] === "\n") i += 1;
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
    } else {
      field += char;
    }
  }
  if (inQuotes) return { error: "Aspas não fechadas no CSV." };
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return { rows: rows.filter((r) => !(r.length === 1 && (r[0] ?? "").trim() === "")) };
}

function detectDelimiter(text: string): string {
  const firstLine = text.replace(/^\uFEFF/, "").split(/\r?\n/)[0] ?? "";
  const semicolons = firstLine.split(";").length - 1;
  const commas = firstLine.split(",").length - 1;
  return semicolons > commas ? ";" : ",";
}

export function parseIntegrationCsv(
  text: string,
  options: {
    domain: IntegrationDomain;
    delimiter?: string;
    maxBytes?: number;
    maxRows?: number;
  },
): ParseCanonicalResult {
  const maxBytes = options.maxBytes ?? MAX_INTEGRATION_FILE_BYTES;
  const maxRows = options.maxRows ?? MAX_INTEGRATION_FILE_ROWS;
  if (fileTooLarge(text, maxBytes)) {
    return {
      records: [],
      errors: [],
      fatal: { row: null, code: "payload_too_large", message: `CSV acima de ${maxBytes} bytes.` },
    };
  }
  const parsed = readCsvRows(text, options.delimiter ?? detectDelimiter(text));
  if ("error" in parsed) {
    return {
      records: [],
      errors: [],
      fatal: { row: null, code: "parse_error", message: parsed.error },
    };
  }
  const [headerRow, ...dataRows] = parsed.rows;
  if (!headerRow || headerRow.length === 0) {
    return {
      records: [],
      errors: [],
      fatal: { row: null, code: "parse_error", message: "CSV sem cabeçalho." },
    };
  }
  const headers = headerRow.map(normalizeFieldName);
  if (headers.some((header) => header === "")) {
    return {
      records: [],
      errors: [],
      fatal: { row: 1, code: "parse_error", message: "Cabeçalho com coluna sem nome." },
    };
  }
  if (new Set(headers).size !== headers.length) {
    return {
      records: [],
      errors: [],
      fatal: { row: 1, code: "parse_error", message: "Cabeçalho com coluna duplicada." },
    };
  }
  if (!headers.some((header) => IDENTITY_ALIASES[header] !== undefined)) {
    return {
      records: [],
      errors: [],
      fatal: {
        row: 1,
        code: "invalid_identity",
        message: "CSV precisa de coluna external_id, sku ou ean.",
      },
    };
  }
  if (dataRows.length > maxRows) {
    return {
      records: [],
      errors: [],
      fatal: {
        row: null,
        code: "payload_too_large",
        message: `CSV com ${dataRows.length} linhas (máximo ${maxRows}).`,
      },
    };
  }

  const records: CanonicalRecord[] = [];
  const errors: ParseIssue[] = [];
  dataRows.forEach((cells, index) => {
    const rowNumber = index + 2;
    if (cells.length !== headers.length) {
      errors.push({
        row: rowNumber,
        code: "parse_error",
        message: `Linha com ${cells.length} colunas; esperado ${headers.length}.`,
      });
      return;
    }
    const fields: Record<string, unknown> = {};
    headers.forEach((header, cellIndex) => {
      fields[header] = coerceFieldValue(header, cells[cellIndex] ?? "");
    });
    const domain = domainFromFields(fields, options.domain);
    if (domain === null) {
      errors.push({ row: rowNumber, code: "invalid_domain", message: "domain inválido." });
      return;
    }
    const result = toCanonicalRecord(domain, fields);
    if ("error" in result) {
      errors.push({ row: rowNumber, code: "invalid_identity", message: result.error });
      return;
    }
    records.push(result.record);
  });
  return { records, errors, fatal: null };
}

// --- XML seguro ---------------------------------------------------------------

interface XmlNode {
  tag: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

const XML_PREDEFINED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

/** Decodifica só entidades pré-definidas e referências numéricas. */
function decodeXmlEntities(raw: string): string | null {
  let output = "";
  let index = 0;
  while (index < raw.length) {
    const amp = raw.indexOf("&", index);
    if (amp === -1) {
      output += raw.slice(index);
      break;
    }
    output += raw.slice(index, amp);
    const semi = raw.indexOf(";", amp);
    if (semi === -1) return null;
    const entity = raw.slice(amp + 1, semi);
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const code = Number.parseInt(entity.slice(2), 16);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return null;
      output += String.fromCodePoint(code);
    } else if (entity.startsWith("#")) {
      const code = Number.parseInt(entity.slice(1), 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return null;
      output += String.fromCodePoint(code);
    } else if (XML_PREDEFINED_ENTITIES[entity] !== undefined) {
      output += XML_PREDEFINED_ENTITIES[entity];
    } else {
      return null; // entidade desconhecida/customizada: rejeitada
    }
    index = semi + 1;
  }
  return output;
}

const MAX_XML_DEPTH = 20;
const MAX_XML_NODES = 10_000;

/**
 * Parser XML mínimo e seguro: rejeita DOCTYPE, ENTITY e qualquer
 * declaração `<!...>` (exceto comentário e CDATA, que são texto),
 * instruções de processamento além da declaração `<?xml ...?>`,
 * entidades customizadas (XXE/billion laughs não têm por onde entrar),
 * e impõe limites de tamanho/profundidade/nós. Malformado ⇒ fatal,
 * sem registro parcial (XML é atômico).
 */
function parseXmlTree(text: string): { root: XmlNode } | { error: string } {
  if (/<!DOCTYPE/i.test(text) || /<!ENTITY/i.test(text)) {
    return { error: "XML com DOCTYPE/ENTITY é rejeitado." };
  }
  let index = 0;
  let nodeCount = 0;
  const stack: XmlNode[] = [];
  let root: XmlNode | null = null;

  const appendText = (raw: string): string | null => {
    const decoded = decodeXmlEntities(raw);
    if (decoded === null) return "Entidade XML desconhecida ou inválida.";
    const current = stack[stack.length - 1];
    if (!current) {
      if (decoded.trim() !== "") return "Texto fora do elemento raiz.";
      return null;
    }
    current.text += decoded;
    return null;
  };

  while (index < text.length) {
    const lt = text.indexOf("<", index);
    if (lt === -1) {
      const error = appendText(text.slice(index));
      if (error) return { error };
      break;
    }
    if (lt > index) {
      const error = appendText(text.slice(index, lt));
      if (error) return { error };
    }
    if (text.startsWith("<!--", lt)) {
      const end = text.indexOf("-->", lt + 4);
      if (end === -1) return { error: "Comentário XML não fechado." };
      index = end + 3;
      continue;
    }
    if (text.startsWith("<![CDATA[", lt)) {
      const end = text.indexOf("]]>", lt + 9);
      if (end === -1) return { error: "CDATA não fechado." };
      const current = stack[stack.length - 1];
      if (!current) return { error: "CDATA fora do elemento raiz." };
      current.text += text.slice(lt + 9, end);
      index = end + 3;
      continue;
    }
    if (text.startsWith("<!", lt)) {
      return { error: "Declaração XML <!...> não permitida." };
    }
    if (text.startsWith("<?", lt)) {
      const end = text.indexOf("?>", lt + 2);
      if (end === -1) return { error: "Instrução de processamento não fechada." };
      const instruction = text.slice(lt + 2, end).trim();
      if (!/^xml(\s|$)/i.test(instruction) || root !== null || stack.length > 0) {
        return { error: "Instrução de processamento não permitida." };
      }
      index = end + 2;
      continue;
    }
    const gt = text.indexOf(">", lt);
    if (gt === -1) return { error: "Tag XML não fechada." };
    const inside = text.slice(lt + 1, gt);
    index = gt + 1;

    if (inside.startsWith("/")) {
      const tag = inside.slice(1).trim();
      const current = stack.pop();
      if (!current || current.tag !== tag) {
        return { error: `Tag de fechamento inesperada: </${tag}>.` };
      }
      continue;
    }

    const selfClosing = inside.endsWith("/");
    const body = selfClosing ? inside.slice(0, -1) : inside;
    const tagMatch = /^([A-Za-z_][\w:.-]*)/.exec(body.trim());
    if (!tagMatch) return { error: "Tag XML inválida." };
    const tag = tagMatch[1] as string;
    const attrSource = body.trim().slice(tag.length);
    const attrs: Record<string, string> = {};
    let rest = attrSource.trim();
    while (rest.length > 0) {
      const attrMatch = /^([A-Za-z_][\w:.-]*)\s*=\s*("([^"]*)"|'([^']*)')/.exec(rest);
      if (!attrMatch) return { error: `Atributo inválido em <${tag}>.` };
      const name = attrMatch[1] as string;
      if (attrs[name] !== undefined) return { error: `Atributo duplicado: ${name}.` };
      const decoded = decodeXmlEntities(attrMatch[3] ?? attrMatch[4] ?? "");
      if (decoded === null) return { error: "Entidade XML desconhecida ou inválida." };
      attrs[name] = decoded;
      rest = rest.slice(attrMatch[0].length).trim();
    }

    nodeCount += 1;
    if (nodeCount > MAX_XML_NODES) return { error: "XML com nós demais." };
    if (stack.length >= MAX_XML_DEPTH) return { error: "XML profundo demais." };
    const node: XmlNode = { tag, attrs, children: [], text: "" };
    const parent = stack[stack.length - 1];
    if (parent) {
      parent.children.push(node);
    } else {
      if (root !== null) return { error: "XML com mais de um elemento raiz." };
      root = node;
    }
    if (!selfClosing) stack.push(node);
  }

  if (stack.length > 0) {
    return { error: `Tag não fechada: <${(stack[stack.length - 1] as XmlNode).tag}>.` };
  }
  if (root === null) return { error: "XML sem elemento raiz." };
  return { root };
}

function xmlNodeToValue(node: XmlNode): unknown {
  const field = normalizeFieldName(node.tag);
  if (node.children.length === 0 && Object.keys(node.attrs).length === 0) {
    return coerceFieldValue(field, node.text);
  }
  const object: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(node.attrs)) {
    object[`@${normalizeFieldName(name)}`] = value;
  }
  for (const child of node.children) {
    const key = normalizeFieldName(child.tag);
    const value = xmlNodeToValue(child);
    if (object[key] === undefined) object[key] = value;
    else if (Array.isArray(object[key])) (object[key] as unknown[]).push(value);
    else object[key] = [object[key], value];
  }
  const text = node.text.trim();
  if (text !== "") object["_text"] = coerceFieldValue(field, text);
  return object;
}

/**
 * XML esperado: raiz com um elemento por registro; campos são elementos
 * filhos (texto) e/ou atributos do registro. `recordTag` filtra qual
 * elemento filho é registro; sem ele, todos os filhos da raiz são.
 */
export function parseIntegrationXml(
  text: string,
  options: {
    domain: IntegrationDomain;
    recordTag?: string;
    maxBytes?: number;
    maxRows?: number;
  },
): ParseCanonicalResult {
  const maxBytes = options.maxBytes ?? MAX_INTEGRATION_FILE_BYTES;
  const maxRows = options.maxRows ?? MAX_INTEGRATION_FILE_ROWS;
  if (fileTooLarge(text, maxBytes)) {
    return {
      records: [],
      errors: [],
      fatal: { row: null, code: "payload_too_large", message: `XML acima de ${maxBytes} bytes.` },
    };
  }
  const parsed = parseXmlTree(text);
  if ("error" in parsed) {
    return {
      records: [],
      errors: [],
      fatal: { row: null, code: "parse_error", message: parsed.error },
    };
  }
  const recordNodes = options.recordTag
    ? parsed.root.children.filter(
        (child) => child.tag.toLowerCase() === options.recordTag?.toLowerCase(),
      )
    : parsed.root.children;
  if (recordNodes.length === 0) {
    return {
      records: [],
      errors: [],
      fatal: { row: null, code: "parse_error", message: "XML sem registros." },
    };
  }
  if (recordNodes.length > maxRows) {
    return {
      records: [],
      errors: [],
      fatal: {
        row: null,
        code: "payload_too_large",
        message: `XML com ${recordNodes.length} registros (máximo ${maxRows}).`,
      },
    };
  }
  const records: CanonicalRecord[] = [];
  const errors: ParseIssue[] = [];
  recordNodes.forEach((node, index) => {
    const fields: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(node.attrs)) {
      fields[normalizeFieldName(name)] = coerceFieldValue(normalizeFieldName(name), value);
    }
    for (const child of node.children) {
      const key = normalizeFieldName(child.tag);
      const value = xmlNodeToValue(child);
      if (fields[key] === undefined) fields[key] = value;
      else if (Array.isArray(fields[key])) (fields[key] as unknown[]).push(value);
      else fields[key] = [fields[key], value];
    }
    const domain = domainFromFields(fields, options.domain);
    if (domain === null) {
      errors.push({ row: index + 1, code: "invalid_domain", message: "domain inválido." });
      return;
    }
    const result = toCanonicalRecord(domain, fields);
    if ("error" in result) {
      errors.push({ row: index + 1, code: "invalid_identity", message: result.error });
      return;
    }
    records.push(result.record);
  });
  return { records, errors, fatal: null };
}

export type IntegrationFileFormat = "csv" | "xml";

export function parseCanonicalFile(
  text: string,
  format: IntegrationFileFormat,
  options: { domain: IntegrationDomain; recordTag?: string; maxBytes?: number; maxRows?: number },
): ParseCanonicalResult {
  return format === "csv" ? parseIntegrationCsv(text, options) : parseIntegrationXml(text, options);
}

/** Ponte p/ authority persistida (migration 0012): domínios finos do core
 * colapsam nos domínios do banco; pdv->erp (externo), manual->shared. */
export const DB_AUTHORITY_DOMAIN: Readonly<Record<IntegrationDomain, string>> = {
  catalog: "catalog",
  product: "catalog",
  category: "catalog",
  brand: "catalog",
  price: "price",
  promotion: "promo",
  stock: "stock",
  order: "orders",
  cancellation: "orders",
  return: "orders",
  ack: "orders",
};
export function toDbAuthority(a: IntegrationAuthority): "nexxa" | "erp" | "shared" {
  return a === "nexxa" ? "nexxa" : a === "manual" ? "shared" : "erp";
}
