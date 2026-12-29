/**
 * Fase 24 — núcleo puro de pagamentos, vendor-independent.
 *
 * Sem React, sem rede, sem relógio implícito (quem chama passa `now`
 * quando importa) e sem NENHUM provedor comercial selecionado: este
 * módulo só define métodos, estados financeiros, máquina de transições,
 * idempotência/ordenação de eventos, assinatura de webhook (HMAC-SHA256
 * via WebCrypto, ambiente Workers), troco, conciliação e as guardas de
 * ambiente sandbox/production. Adaptadores vivem em payment-adapters.ts.
 *
 * Regras que não podem afrouxar:
 * - Estado FINANCEIRO é separado do estado OPERACIONAL do pedido:
 *   `approved` diz que o dinheiro foi confirmado, não que o pedido foi
 *   separado/enviado/entregue; nenhum status daqui move o pedido.
 * - Valores são sempre centavos inteiros; divergência de 1 centavo é
 *   divergência (sem tolerância silenciosa).
 * - Pagamento aprovado DEPOIS de expirado nunca é automático: fica
 *   retido com a flag `late_payment_review` até revisão manual explícita.
 * - Cobrança real (production) é bloqueada sem provedor autorizado +
 *   credenciais presentes + ambiente production explícito dos dois lados.
 * - Sem PAN/CVV: dados de cartão nunca entram aqui (cartão é hosted
 *   checkout no provedor); campos de cartão são rejeitados, sem ecoar
 *   o valor rejeitado em erro/log.
 */

// ---------------------------------------------------------------------------
// Erros e resultados de validação
// ---------------------------------------------------------------------------

export type PaymentErrorCode =
  | "invalid_amount"
  | "amount_mismatch"
  | "currency_mismatch"
  | "invalid_transition"
  | "manual_review_required"
  | "duplicate_event"
  | "stale_event"
  | "invalid_event"
  | "signature_missing"
  | "signature_malformed"
  | "signature_invalid"
  | "signature_stale"
  | "secret_unavailable"
  | "card_data_not_allowed"
  | "insufficient_cash"
  | "refund_exceeds_amount"
  | "provider_not_configured"
  | "provider_not_authorized"
  | "credentials_missing"
  | "environment_not_production"
  | "environment_mismatch"
  | "sandbox_only"
  | "fake_provider_cannot_be_default"
  | "idempotency_conflict"
  | "manual_refund_required"
  | "invalid_config"
  | "unknown";

export class PaymentError extends Error {
  readonly code: PaymentErrorCode;
  readonly issues: PaymentValidationIssue[];

  constructor(
    code: PaymentErrorCode,
    message: string,
    options: { issues?: PaymentValidationIssue[] } = {},
  ) {
    super(message);
    this.name = "PaymentError";
    this.code = code;
    this.issues = options.issues ?? [];
  }
}

export interface PaymentValidationIssue {
  path: string;
  code: string;
  message: string;
}

export type PaymentValidationResult<T> =
  { ok: true; value: T } | { ok: false; errors: PaymentValidationIssue[] };

const issue = (path: string, code: string, message: string): PaymentValidationIssue => ({
  path,
  code,
  message,
});

// ---------------------------------------------------------------------------
// Métodos de pagamento
// ---------------------------------------------------------------------------

export const PAYMENT_METHODS = [
  "pix",
  "credit_card",
  "debit_card",
  "cash_on_delivery",
  "cash_change",
  "pickup",
] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export function isPaymentMethod(value: unknown): value is PaymentMethod {
  return typeof value === "string" && (PAYMENT_METHODS as readonly string[]).includes(value);
}

export interface PaymentMethodInfo {
  method: PaymentMethod;
  /** Precisa de provedor externo para cobrar (Pix/cartão). */
  requiresProvider: boolean;
  /** Cartão: cobrança sempre via hosted checkout do provedor, nunca PAN aqui. */
  hostedCheckout: boolean;
  /** Dinheiro físico (entrega/troco/retirada): sem provedor, conferência manual. */
  offline: boolean;
  /** Exige informar quanto o cliente vai entregar, para calcular o troco. */
  requiresTenderedAmount: boolean;
}

export const PAYMENT_METHOD_INFO: Record<PaymentMethod, PaymentMethodInfo> = {
  pix: {
    method: "pix",
    requiresProvider: true,
    hostedCheckout: false,
    offline: false,
    requiresTenderedAmount: false,
  },
  credit_card: {
    method: "credit_card",
    requiresProvider: true,
    hostedCheckout: true,
    offline: false,
    requiresTenderedAmount: false,
  },
  debit_card: {
    method: "debit_card",
    requiresProvider: true,
    hostedCheckout: true,
    offline: false,
    requiresTenderedAmount: false,
  },
  // Dinheiro na entrega (valor exato esperado; troco é o método abaixo).
  cash_on_delivery: {
    method: "cash_on_delivery",
    requiresProvider: false,
    hostedCheckout: false,
    offline: true,
    requiresTenderedAmount: false,
  },
  // Dinheiro com troco: o cliente informa quanto vai entregar.
  cash_change: {
    method: "cash_change",
    requiresProvider: false,
    hostedCheckout: false,
    offline: true,
    requiresTenderedAmount: true,
  },
  // Pagar na retirada (meio definido no balcão; aqui só o compromisso).
  pickup: {
    method: "pickup",
    requiresProvider: false,
    hostedCheckout: false,
    offline: true,
    requiresTenderedAmount: false,
  },
};

export const requiresProvider = (method: PaymentMethod): boolean =>
  PAYMENT_METHOD_INFO[method].requiresProvider;

// ---------------------------------------------------------------------------
// Estados financeiros (separados do operacional)
// ---------------------------------------------------------------------------

export const PAYMENT_FINANCIAL_STATUSES = [
  "awaiting_payment",
  "processing",
  "approved",
  "declined",
  "expired",
  "cancelled",
  "refunded",
  "partially_refunded",
] as const;
export type PaymentFinancialStatus = (typeof PAYMENT_FINANCIAL_STATUSES)[number];

export function isPaymentFinancialStatus(value: unknown): value is PaymentFinancialStatus {
  return (
    typeof value === "string" && (PAYMENT_FINANCIAL_STATUSES as readonly string[]).includes(value)
  );
}

/**
 * Terminais para ESTA cobrança/tentativa: declined/expired/cancelled não
 * voltam (nova tentativa = nova cobrança); refunded encerra o ciclo.
 * Única exceção tratada à parte: approved após expired, só via revisão
 * manual (ver decidePaymentTransition) — nunca por evento automático.
 */
export const TERMINAL_PAYMENT_STATUSES: readonly PaymentFinancialStatus[] = [
  "declined",
  "expired",
  "cancelled",
  "refunded",
];

export const isTerminalPaymentStatus = (status: PaymentFinancialStatus): boolean =>
  TERMINAL_PAYMENT_STATUSES.includes(status);

export interface PaymentFinancialFlags {
  /** Dinheiro confirmado e (ainda) retido, total ou parcialmente. */
  paid: boolean;
  terminal: boolean;
  /** Pode ser reembolsado (total ou mais um parcial). */
  refundable: boolean;
  /** Financeiro libera a operação a prosseguir — não move o pedido sozinho. */
  financiallyCleared: boolean;
}

export function deriveFinancialFlags(status: PaymentFinancialStatus): PaymentFinancialFlags {
  switch (status) {
    case "approved":
      return { paid: true, terminal: false, refundable: true, financiallyCleared: true };
    case "partially_refunded":
      return { paid: true, terminal: false, refundable: true, financiallyCleared: true };
    case "refunded":
      return { paid: false, terminal: true, refundable: false, financiallyCleared: false };
    case "declined":
    case "expired":
    case "cancelled":
      return { paid: false, terminal: true, refundable: false, financiallyCleared: false };
    case "awaiting_payment":
    case "processing":
      return { paid: false, terminal: false, refundable: false, financiallyCleared: false };
  }
}

export type PaymentFlag =
  | "late_payment_review"
  | "late_payment_review_resolved"
  | "amount_divergence"
  | "currency_divergence";

// ---------------------------------------------------------------------------
// Valores em centavos
// ---------------------------------------------------------------------------

/** Centavos válidos: inteiro seguro. `allowZero` só onde zero faz sentido. */
export function isValidCents(value: unknown, options: { allowZero?: boolean } = {}): boolean {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    (options.allowZero ? value >= 0 : value > 0)
  );
}

export function validateAmountCents(
  value: unknown,
  path = "amountCents",
): PaymentValidationResult<number> {
  if (!isValidCents(value)) {
    return {
      ok: false,
      errors: [issue(path, "invalid_amount", "Valor deve ser centavos inteiros maiores que zero.")],
    };
  }
  return { ok: true, value: value as number };
}

export interface AmountCheck {
  ok: boolean;
  code: "ok" | "invalid_amount" | "amount_mismatch" | "currency_mismatch";
  expectedCents: number;
  reportedCents: number | null;
  /** reported - expected; null quando o reportado nem é um valor válido. */
  diffCents: number | null;
  message: string;
}

/**
 * Confere o valor reportado (provedor/webhook) contra o esperado.
 * Igualdade exata em centavos e mesma moeda — sem tolerância: 1 centavo
 * a menos não aprova pagamento, vira divergência para revisão.
 */
export function checkChargeAmount(input: {
  expectedCents: number;
  reportedCents: unknown;
  expectedCurrency?: string;
  reportedCurrency?: unknown;
}): AmountCheck {
  const expectedCurrency = (input.expectedCurrency ?? "BRL").toUpperCase();
  if (
    input.reportedCurrency !== undefined &&
    (typeof input.reportedCurrency !== "string" ||
      input.reportedCurrency.toUpperCase() !== expectedCurrency)
  ) {
    return {
      ok: false,
      code: "currency_mismatch",
      expectedCents: input.expectedCents,
      reportedCents: isValidCents(input.reportedCents, { allowZero: true })
        ? (input.reportedCents as number)
        : null,
      diffCents: null,
      message: `Moeda reportada diverge da esperada (${expectedCurrency}).`,
    };
  }
  if (!isValidCents(input.reportedCents)) {
    return {
      ok: false,
      code: "invalid_amount",
      expectedCents: input.expectedCents,
      reportedCents: null,
      diffCents: null,
      message: "Valor reportado não é centavos inteiros maiores que zero.",
    };
  }
  const reported = input.reportedCents as number;
  const diff = reported - input.expectedCents;
  if (diff !== 0) {
    return {
      ok: false,
      code: "amount_mismatch",
      expectedCents: input.expectedCents,
      reportedCents: reported,
      diffCents: diff,
      message: `Valor reportado diverge do esperado em ${diff} centavos.`,
    };
  }
  return {
    ok: true,
    code: "ok",
    expectedCents: input.expectedCents,
    reportedCents: reported,
    diffCents: 0,
    message: "Valor confere.",
  };
}

// ---------------------------------------------------------------------------
// Máquina de transições
// ---------------------------------------------------------------------------

const ALLOWED_TRANSITIONS: Record<PaymentFinancialStatus, readonly PaymentFinancialStatus[]> = {
  awaiting_payment: ["processing", "approved", "declined", "expired", "cancelled"],
  processing: ["approved", "declined", "expired", "cancelled"],
  approved: ["partially_refunded", "refunded"],
  partially_refunded: ["partially_refunded", "refunded"],
  declined: [],
  expired: [], // approved tardio só via revisão manual, abaixo
  cancelled: [],
  refunded: [],
};

export interface PaymentTransitionContext {
  /**
   * Revisão manual do pagamento tardio JÁ concluída por uma pessoa
   * identificada. Sem isto (e sem reviewerId), expired -> approved é
   * retido para revisão, nunca aplicado automaticamente.
   */
  latePaymentReviewApproved?: boolean;
  reviewerId?: string;
}

export interface PaymentTransitionDecision {
  allowed: boolean;
  kind: "applied" | "noop" | "rejected" | "manual_review";
  from: PaymentFinancialStatus;
  to: PaymentFinancialStatus;
  code: "ok" | "same_status" | "invalid_transition" | "manual_review_required";
  requiresManualReview: boolean;
  flagsToAdd: PaymentFlag[];
  message: string;
}

export function decidePaymentTransition(
  from: PaymentFinancialStatus,
  to: PaymentFinancialStatus,
  context: PaymentTransitionContext = {},
): PaymentTransitionDecision {
  if (from === to) {
    // Mesmo estado de novo (webhook repetido de status): no-op seguro,
    // exceto partially_refunded -> partially_refunded, que é um novo
    // reembolso parcial e precisa passar pela validação de valores.
    if (from !== "partially_refunded") {
      return {
        allowed: true,
        kind: "noop",
        from,
        to,
        code: "same_status",
        requiresManualReview: false,
        flagsToAdd: [],
        message: "Estado já é o atual; nada a aplicar.",
      };
    }
  }

  if (from === "expired" && to === "approved") {
    const reviewed =
      context.latePaymentReviewApproved === true &&
      typeof context.reviewerId === "string" &&
      context.reviewerId.trim().length > 0;
    if (!reviewed) {
      return {
        allowed: false,
        kind: "manual_review",
        from,
        to,
        code: "manual_review_required",
        requiresManualReview: true,
        flagsToAdd: ["late_payment_review"],
        message:
          "Pagamento aprovado após a expiração exige revisão manual; não aprovar automaticamente.",
      };
    }
    return {
      allowed: true,
      kind: "applied",
      from,
      to,
      code: "ok",
      requiresManualReview: false,
      flagsToAdd: ["late_payment_review_resolved"],
      message: "Pagamento tardio aprovado após revisão manual identificada.",
    };
  }

  if (ALLOWED_TRANSITIONS[from].includes(to)) {
    return {
      allowed: true,
      kind: "applied",
      from,
      to,
      code: "ok",
      requiresManualReview: false,
      flagsToAdd: [],
      message: "Transição permitida.",
    };
  }

  return {
    allowed: false,
    kind: "rejected",
    from,
    to,
    code: "invalid_transition",
    requiresManualReview: false,
    flagsToAdd: [],
    message: `Transição ${from} -> ${to} não é permitida.`,
  };
}

// ---------------------------------------------------------------------------
// Reembolso parcial -> total
// ---------------------------------------------------------------------------

export interface RefundDecision {
  ok: boolean;
  code: "ok" | "invalid_amount" | "refund_exceeds_amount" | "invalid_transition";
  /** Status resultante quando ok; o atual quando não. */
  status: PaymentFinancialStatus;
  refundedTotalCents: number;
  remainingRefundableCents: number;
  message: string;
}

/**
 * Aplica um reembolso INCREMENTAL sobre o já reembolsado. Parcial mantém
 * partially_refunded (aceita novos parciais); ao atingir o total vira
 * refunded (terminal). Reembolsar além do valor cobrado é rejeitado.
 */
export function applyRefund(input: {
  status: PaymentFinancialStatus;
  amountCents: number;
  alreadyRefundedCents: number;
  refundCents: unknown;
}): RefundDecision {
  const base = {
    status: input.status,
    refundedTotalCents: input.alreadyRefundedCents,
    remainingRefundableCents: Math.max(0, input.amountCents - input.alreadyRefundedCents),
  };
  if (input.status !== "approved" && input.status !== "partially_refunded") {
    return {
      ...base,
      ok: false,
      code: "invalid_transition",
      message: `Pagamento em ${input.status} não pode ser reembolsado.`,
    };
  }
  if (!isValidCents(input.refundCents)) {
    return {
      ...base,
      ok: false,
      code: "invalid_amount",
      message: "Reembolso deve ser centavos inteiros maiores que zero.",
    };
  }
  const refund = input.refundCents as number;
  const total = input.alreadyRefundedCents + refund;
  if (total > input.amountCents) {
    return {
      ...base,
      ok: false,
      code: "refund_exceeds_amount",
      message: "Reembolso acumulado excede o valor cobrado.",
    };
  }
  return {
    ok: true,
    code: "ok",
    status: total === input.amountCents ? "refunded" : "partially_refunded",
    refundedTotalCents: total,
    remainingRefundableCents: input.amountCents - total,
    message: total === input.amountCents ? "Reembolso total." : "Reembolso parcial.",
  };
}

// ---------------------------------------------------------------------------
// Eventos: idempotência (dedupe) e fora de ordem
// ---------------------------------------------------------------------------

export const PAYMENT_EVENT_TYPES = [
  "payment.processing",
  "payment.approved",
  "payment.declined",
  "payment.expired",
  "payment.cancelled",
  "payment.partially_refunded",
  "payment.refunded",
] as const;
export type PaymentEventType = (typeof PAYMENT_EVENT_TYPES)[number];

const EVENT_TARGET_STATUS: Record<PaymentEventType, PaymentFinancialStatus> = {
  "payment.processing": "processing",
  "payment.approved": "approved",
  "payment.declined": "declined",
  "payment.expired": "expired",
  "payment.cancelled": "cancelled",
  "payment.partially_refunded": "partially_refunded",
  "payment.refunded": "refunded",
};

export const paymentEventTargetStatus = (type: PaymentEventType): PaymentFinancialStatus =>
  EVENT_TARGET_STATUS[type];

export interface PaymentEvent {
  /** Id do provedor que emitiu (ex.: "disabled", um futuro adaptador). */
  providerId: string;
  /** Id único do evento NO provedor — base da deduplicação. */
  providerEventId: string;
  paymentId: string;
  providerChargeId?: string;
  type: PaymentEventType;
  /** Valor da cobrança reportado; conferido contra o esperado. */
  amountCents?: number;
  currency?: string;
  /**
   * Total reembolsado ACUMULADO reportado pelo provedor (autoritativo),
   * nos eventos de reembolso. Nunca diminui; parcial -> total por ele.
   */
  refundedTotalCents?: number;
  /** Quando o fato ocorreu no provedor (ISO 8601). */
  occurredAt: string;
  /** Sequência monotônica do provedor para esta cobrança, quando existe. */
  sequence?: number;
}

/**
 * Chave de deduplicação do evento. Quem persiste deve ter UNIQUE nesta
 * chave: webhook repetido (retry do provedor) colide e não reaplica.
 */
export function paymentEventDedupeKey(
  event: Pick<PaymentEvent, "providerId" | "providerEventId">,
): string {
  return `${event.providerId.trim()}:${event.providerEventId.trim()}`;
}

export interface PaymentState {
  paymentId: string;
  method: PaymentMethod;
  status: PaymentFinancialStatus;
  amountCents: number;
  currency: string;
  refundedCents: number;
  lastSequence: number | null;
  lastOccurredAt: string | null;
  flags: PaymentFlag[];
}

export function initialPaymentState(input: {
  paymentId: string;
  method: PaymentMethod;
  amountCents: number;
  currency?: string;
}): PaymentState {
  return {
    paymentId: input.paymentId,
    method: input.method,
    status: "awaiting_payment",
    amountCents: input.amountCents,
    currency: (input.currency ?? "BRL").toUpperCase(),
    refundedCents: 0,
    lastSequence: null,
    lastOccurredAt: null,
    flags: [],
  };
}

export type PaymentEventOutcome =
  "applied" | "noop" | "duplicate" | "stale_out_of_order" | "manual_review" | "rejected";

export interface ApplyPaymentEventResult {
  outcome: PaymentEventOutcome;
  code:
    | "ok"
    | "same_status"
    | "duplicate_event"
    | "stale_event"
    | "manual_review_required"
    | "invalid_transition"
    | "amount_mismatch"
    | "currency_mismatch"
    | "invalid_amount"
    | "invalid_event";
  dedupeKey: string;
  /** Estado resultante (o mesmo objeto lógico quando nada muda). */
  state: PaymentState;
  /**
   * Chaves já vistas incluindo a deste evento quando ele foi processado
   * (aplicado, retido ou rejeitado por divergência): retry do mesmo
   * evento vira duplicate em vez de reprocessar. Quem chama persiste.
   */
  seenEventKeys: string[];
  requiresManualReview: boolean;
  message: string;
}

function isValidIsoDate(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !Number.isNaN(Date.parse(value));
}

function addFlags(flags: PaymentFlag[], toAdd: PaymentFlag[]): PaymentFlag[] {
  const next = [...flags];
  for (const flag of toAdd) if (!next.includes(flag)) next.push(flag);
  return next;
}

/**
 * Redutor puro de evento financeiro. Ordem das guardas:
 * 1) duplicado (dedupe key já vista) -> não reaplica;
 * 2) fora de ordem: `sequence` manda quando os dois lados têm (sequence
 *    menor/igual à última aplicada é stale, mesmo com occurredAt maior);
 *    sem sequence, occurredAt anterior ao último aplicado é stale.
 *    Evento stale NUNCA regride estado (ex.: processing atrasado depois
 *    de approved);
 * 3) divergência de valor/moeda -> rejeita sem mudar o status, marca
 *    flag e pede revisão (nunca aprova com valor diferente);
 * 4) máquina de transições (incl. tardio retido p/ revisão manual);
 * 5) reembolso pelo total acumulado reportado (não diminui, não passa
 *    do valor cobrado; parcial -> total quando atinge o valor).
 */
export function applyPaymentEvent(
  state: PaymentState,
  event: PaymentEvent,
  seenEventKeys: readonly string[] = [],
): ApplyPaymentEventResult {
  const dedupeKey = paymentEventDedupeKey(event);
  const seen = [...seenEventKeys];
  const reject = (
    outcome: PaymentEventOutcome,
    code: ApplyPaymentEventResult["code"],
    message: string,
    options: { markSeen?: boolean; flagsToAdd?: PaymentFlag[]; manual?: boolean } = {},
  ): ApplyPaymentEventResult => ({
    outcome,
    code,
    dedupeKey,
    state:
      options.flagsToAdd && options.flagsToAdd.length > 0
        ? { ...state, flags: addFlags(state.flags, options.flagsToAdd) }
        : state,
    seenEventKeys:
      options.markSeen === false || seen.includes(dedupeKey) ? seen : [...seen, dedupeKey],
    requiresManualReview: options.manual ?? false,
    message,
  });

  if (
    !event.providerId?.trim() ||
    !event.providerEventId?.trim() ||
    event.paymentId !== state.paymentId ||
    !(PAYMENT_EVENT_TYPES as readonly string[]).includes(event.type) ||
    !isValidIsoDate(event.occurredAt) ||
    (event.sequence !== undefined && !Number.isSafeInteger(event.sequence))
  ) {
    // Evento malformado não é marcado como visto: se o provedor corrigir
    // e reenviar com o mesmo id, ele ainda pode ser processado.
    return reject("rejected", "invalid_event", "Evento malformado ou de outro pagamento.", {
      markSeen: false,
    });
  }

  if (seen.includes(dedupeKey)) {
    return reject(
      "duplicate",
      "duplicate_event",
      "Evento já processado; ignorado por idempotência.",
      {
        markSeen: false,
      },
    );
  }

  // Fora de ordem.
  if (event.sequence !== undefined && state.lastSequence !== null) {
    if (event.sequence <= state.lastSequence) {
      return reject(
        "stale_out_of_order",
        "stale_event",
        "Evento com sequence anterior/igual à última aplicada; ignorado sem regredir o estado.",
      );
    }
  } else if (
    state.lastOccurredAt !== null &&
    Date.parse(event.occurredAt) < Date.parse(state.lastOccurredAt)
  ) {
    return reject(
      "stale_out_of_order",
      "stale_event",
      "Evento ocorrido antes do último aplicado; ignorado sem regredir o estado.",
    );
  }

  // Divergência de valor/moeda.
  if (event.amountCents !== undefined || event.currency !== undefined) {
    const check = checkChargeAmount({
      expectedCents: state.amountCents,
      reportedCents: event.amountCents ?? state.amountCents,
      expectedCurrency: state.currency,
      ...(event.currency !== undefined ? { reportedCurrency: event.currency } : {}),
    });
    if (!check.ok) {
      return reject(
        "rejected",
        check.code === "ok" ? "invalid_amount" : check.code,
        check.message,
        {
          flagsToAdd: [
            check.code === "currency_mismatch" ? "currency_divergence" : "amount_divergence",
          ],
          manual: true,
        },
      );
    }
  }

  const target = EVENT_TARGET_STATUS[event.type];

  // Reembolso: o total acumulado reportado decide parcial vs. total.
  if (target === "partially_refunded" || target === "refunded") {
    if (!isValidCents(event.refundedTotalCents)) {
      return reject(
        "rejected",
        "invalid_event",
        "Evento de reembolso sem refundedTotalCents válido.",
        { manual: true },
      );
    }
    const reportedTotal = event.refundedTotalCents as number;
    if (reportedTotal < state.refundedCents) {
      return reject(
        "stale_out_of_order",
        "stale_event",
        "Total reembolsado reportado menor que o já aplicado; ignorado.",
      );
    }
    if (reportedTotal > state.amountCents) {
      return reject(
        "rejected",
        "amount_mismatch",
        "Total reembolsado excede o valor cobrado; revisão manual.",
        { flagsToAdd: ["amount_divergence"], manual: true },
      );
    }
    const resulting: PaymentFinancialStatus =
      reportedTotal === state.amountCents ? "refunded" : "partially_refunded";
    if (target === "refunded" && resulting !== "refunded") {
      return reject(
        "rejected",
        "amount_mismatch",
        "Evento diz reembolso total, mas o acumulado é parcial; revisão manual.",
        { flagsToAdd: ["amount_divergence"], manual: true },
      );
    }
    const decision = decidePaymentTransition(state.status, resulting);
    if (!decision.allowed) {
      return reject("rejected", "invalid_transition", decision.message);
    }
    return {
      outcome: reportedTotal === state.refundedCents ? "noop" : "applied",
      code: "ok",
      dedupeKey,
      state: {
        ...state,
        status: resulting,
        refundedCents: reportedTotal,
        lastSequence: event.sequence ?? state.lastSequence,
        lastOccurredAt: event.occurredAt,
      },
      seenEventKeys: [...seen, dedupeKey],
      requiresManualReview: false,
      message: decision.message,
    };
  }

  const decision = decidePaymentTransition(state.status, target);
  if (decision.kind === "manual_review") {
    // Pagamento tardio: estado NÃO muda; flag + revisão manual. O evento
    // é marcado como visto e a sequence avança (foi processado/retido).
    return {
      outcome: "manual_review",
      code: "manual_review_required",
      dedupeKey,
      state: {
        ...state,
        flags: addFlags(state.flags, decision.flagsToAdd),
        lastSequence: event.sequence ?? state.lastSequence,
        lastOccurredAt: event.occurredAt,
      },
      seenEventKeys: [...seen, dedupeKey],
      requiresManualReview: true,
      message: decision.message,
    };
  }
  if (!decision.allowed) {
    return reject("rejected", "invalid_transition", decision.message);
  }
  return {
    outcome: decision.kind === "noop" ? "noop" : "applied",
    code: decision.code === "same_status" ? "same_status" : "ok",
    dedupeKey,
    state: {
      ...state,
      status: target,
      lastSequence: event.sequence ?? state.lastSequence,
      lastOccurredAt: event.occurredAt,
    },
    seenEventKeys: [...seen, dedupeKey],
    requiresManualReview: false,
    message: decision.message,
  };
}

/**
 * Aprovação manual do pagamento tardio (expired + flag de revisão).
 * Exige revisor identificado e valor conferido igual ao cobrado.
 * É a ÚNICA porta de expired -> approved.
 */
export function approveLatePayment(
  state: PaymentState,
  input: { reviewerId: string; confirmedAmountCents: unknown },
): PaymentValidationResult<PaymentState> {
  if (state.status !== "expired" || !state.flags.includes("late_payment_review")) {
    return {
      ok: false,
      errors: [
        issue(
          "status",
          "invalid_transition",
          "Só pagamento expirado retido para revisão pode ser aprovado tardiamente.",
        ),
      ],
    };
  }
  if (!input.reviewerId?.trim()) {
    return {
      ok: false,
      errors: [
        issue("reviewerId", "manual_review_required", "Revisor identificado é obrigatório."),
      ],
    };
  }
  const check = checkChargeAmount({
    expectedCents: state.amountCents,
    reportedCents: input.confirmedAmountCents,
    expectedCurrency: state.currency,
  });
  if (!check.ok) {
    return { ok: false, errors: [issue("confirmedAmountCents", check.code, check.message)] };
  }
  return {
    ok: true,
    value: {
      ...state,
      status: "approved",
      flags: addFlags(
        state.flags.filter((flag) => flag !== "late_payment_review"),
        ["late_payment_review_resolved"],
      ),
    },
  };
}

// ---------------------------------------------------------------------------
// Webhook: assinatura HMAC-SHA256 (WebCrypto) + anti-replay
// ---------------------------------------------------------------------------

/**
 * Formato canônico interno `t=<unix>,v1=<hex>` sobre `${t}.${rawBody}`,
 * mesmo padrão da Fase 21. Provedor real com formato próprio traduz no
 * adaptador dele — e a verificação é sempre sobre o corpo CRU recebido,
 * nunca sobre JSON reserializado.
 */
export const PAYMENT_WEBHOOK_TOLERANCE_SECONDS = 300;

function toHex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new PaymentError(
      "invalid_config",
      "WebCrypto (crypto.subtle) indisponível neste ambiente.",
    );
  }
  const encoder = new TextEncoder();
  const key = await subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return toHex(await subtle.sign("HMAC", key, encoder.encode(message)));
}

/** Comparação em tempo constante (comprimentos diferentes falham direto). */
export function timingSafeEqualPaymentHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Assina o corpo cru; o segredo é parâmetro de servidor, nunca config. */
export async function signPaymentWebhook(input: {
  rawBody: string;
  secret: string;
  timestampSeconds?: number;
  now?: () => Date;
}): Promise<{ header: string; timestamp: number }> {
  if (typeof input.secret !== "string" || input.secret.length === 0) {
    throw new PaymentError("secret_unavailable", "Segredo de webhook ausente.");
  }
  const timestamp =
    input.timestampSeconds ?? Math.floor((input.now?.() ?? new Date()).getTime() / 1000);
  const signature = await hmacSha256Hex(input.secret, `${timestamp}.${input.rawBody}`);
  return { header: `t=${timestamp},v1=${signature}`, timestamp };
}

export type PaymentWebhookVerifyResult =
  | { ok: true; timestamp: number }
  | {
      ok: false;
      code:
        | "secret_unavailable"
        | "signature_missing"
        | "signature_malformed"
        | "signature_stale"
        | "signature_invalid";
      message: string;
    };

/**
 * Verifica assinatura + janela anti-replay: timestamp fora da tolerância
 * (passado OU futuro) é rejeitado mesmo com HMAC válido, para um webhook
 * capturado não poder ser reenviado depois. Sem segredo, falha fechada.
 */
export async function verifyPaymentWebhookSignature(input: {
  rawBody: string;
  signatureHeader: string | null | undefined;
  secret: string;
  toleranceSeconds?: number;
  now?: () => Date;
}): Promise<PaymentWebhookVerifyResult> {
  if (typeof input.secret !== "string" || input.secret.length === 0) {
    return { ok: false, code: "secret_unavailable", message: "Segredo de webhook ausente." };
  }
  if (!input.signatureHeader) {
    return { ok: false, code: "signature_missing", message: "Header de assinatura ausente." };
  }
  const parts = new Map<string, string>();
  for (const piece of input.signatureHeader.split(",")) {
    const eq = piece.indexOf("=");
    if (eq > 0) parts.set(piece.slice(0, eq).trim(), piece.slice(eq + 1).trim());
  }
  const timestampRaw = parts.get("t");
  const signature = parts.get("v1");
  const timestamp = timestampRaw === undefined ? NaN : Number(timestampRaw);
  if (!Number.isSafeInteger(timestamp) || !signature || !/^[0-9a-f]{64}$/i.test(signature)) {
    return { ok: false, code: "signature_malformed", message: "Assinatura malformada." };
  }
  const tolerance = input.toleranceSeconds ?? PAYMENT_WEBHOOK_TOLERANCE_SECONDS;
  const nowSeconds = Math.floor((input.now?.() ?? new Date()).getTime() / 1000);
  if (Math.abs(nowSeconds - timestamp) > tolerance) {
    return {
      ok: false,
      code: "signature_stale",
      message: "Assinatura fora da janela de tolerância (possível replay).",
    };
  }
  const expected = await hmacSha256Hex(input.secret, `${timestamp}.${input.rawBody}`);
  if (!timingSafeEqualPaymentHex(expected, signature.toLowerCase())) {
    return { ok: false, code: "signature_invalid", message: "Assinatura não confere." };
  }
  return { ok: true, timestamp };
}

// ---------------------------------------------------------------------------
// Dinheiro físico: troco
// ---------------------------------------------------------------------------

/** Cédulas/moedas BRL em circulação, em centavos (sem a moeda de 1¢). */
export const BRL_DENOMINATIONS_CENTS: readonly number[] = [
  20000, 10000, 5000, 2000, 1000, 500, 200, 100, 50, 25, 10, 5,
];

export interface CashChangeResult {
  ok: boolean;
  code: "ok" | "exact" | "insufficient_cash" | "invalid_amount";
  totalCents: number;
  tenderedCents: number | null;
  changeCents: number | null;
  /** Quanto falta quando o entregue é menor que o total. */
  missingCents: number;
  /** Sugestão gulosa de cédulas/moedas para o troco. */
  breakdown: { denominationCents: number; count: number }[];
  /** Resto que nenhuma denominação em circulação fecha (1–4¢). */
  unbreakableCents: number;
  message: string;
}

export function calculateCashChange(input: {
  totalCents: number;
  tenderedCents: unknown;
}): CashChangeResult {
  const base = {
    totalCents: input.totalCents,
    tenderedCents: null,
    changeCents: null,
    missingCents: 0,
    breakdown: [],
    unbreakableCents: 0,
  };
  if (!isValidCents(input.totalCents) || !isValidCents(input.tenderedCents)) {
    return {
      ...base,
      ok: false,
      code: "invalid_amount",
      message: "Total e valor entregue devem ser centavos inteiros maiores que zero.",
    };
  }
  const tendered = input.tenderedCents as number;
  if (tendered < input.totalCents) {
    return {
      ...base,
      ok: false,
      code: "insufficient_cash",
      tenderedCents: tendered,
      missingCents: input.totalCents - tendered,
      message: "Valor entregue é menor que o total.",
    };
  }
  const change = tendered - input.totalCents;
  let rest = change;
  const breakdown: { denominationCents: number; count: number }[] = [];
  for (const denomination of BRL_DENOMINATIONS_CENTS) {
    const count = Math.floor(rest / denomination);
    if (count > 0) {
      breakdown.push({ denominationCents: denomination, count });
      rest -= count * denomination;
    }
  }
  return {
    ok: true,
    code: change === 0 ? "exact" : "ok",
    totalCents: input.totalCents,
    tenderedCents: tendered,
    changeCents: change,
    missingCents: 0,
    breakdown,
    unbreakableCents: rest,
    message: change === 0 ? "Valor exato, sem troco." : "Troco calculado.",
  };
}

/**
 * Valida a parte em dinheiro conforme o método: `cash_change` exige o
 * valor entregue (e ele precisa cobrir o total); nos demais métodos
 * offline o troco é opcional, mas se informado também precisa cobrir.
 */
export function validateCashPayment(input: {
  method: PaymentMethod;
  totalCents: number;
  tenderedCents?: unknown;
}): PaymentValidationResult<CashChangeResult | null> {
  if (!PAYMENT_METHOD_INFO[input.method].offline) {
    return {
      ok: false,
      errors: [issue("method", "invalid_config", "Método não é dinheiro físico/offline.")],
    };
  }
  if (input.tenderedCents === undefined || input.tenderedCents === null) {
    if (PAYMENT_METHOD_INFO[input.method].requiresTenderedAmount) {
      return {
        ok: false,
        errors: [
          issue(
            "tenderedCents",
            "invalid_amount",
            "Informe quanto o cliente vai entregar para calcular o troco.",
          ),
        ],
      };
    }
    return { ok: true, value: null };
  }
  const change = calculateCashChange({
    totalCents: input.totalCents,
    tenderedCents: input.tenderedCents,
  });
  if (!change.ok) {
    return { ok: false, errors: [issue("tenderedCents", change.code, change.message)] };
  }
  return { ok: true, value: change };
}

// ---------------------------------------------------------------------------
// Conciliação: bruto - taxa - reembolsado = líquido
// ---------------------------------------------------------------------------

export interface ReconciliationDivergence {
  code: "gross_mismatch" | "fee_mismatch" | "net_mismatch" | "invalid_amount" | "fee_exceeds_gross";
  /** reportado - esperado, em centavos (null quando nem é valor válido). */
  diffCents: number | null;
  message: string;
}

export interface ReconciliationResult {
  balanced: boolean;
  expectedNetCents: number | null;
  divergences: ReconciliationDivergence[];
}

/**
 * Concilia um lançamento: líquido esperado = bruto - taxa - reembolsado.
 * Divergência de 1 centavo já aparece (sem tolerância). Esperados de
 * bruto/taxa são opcionais: sem eles, só a aritmética é conferida.
 */
export function reconcilePayment(input: {
  grossCents: unknown;
  feeCents: unknown;
  reportedNetCents: unknown;
  refundedCents?: unknown;
  expectedGrossCents?: number;
  expectedFeeCents?: number;
}): ReconciliationResult {
  const divergences: ReconciliationDivergence[] = [];
  const fields: [string, unknown][] = [
    ["grossCents", input.grossCents],
    ["feeCents", input.feeCents],
    ["reportedNetCents", input.reportedNetCents],
    ["refundedCents", input.refundedCents ?? 0],
  ];
  for (const [path, value] of fields) {
    if (!isValidCents(value, { allowZero: true })) {
      divergences.push({
        code: "invalid_amount",
        diffCents: null,
        message: `${path} deve ser centavos inteiros >= 0.`,
      });
    }
  }
  if (divergences.length > 0) return { balanced: false, expectedNetCents: null, divergences };

  const gross = input.grossCents as number;
  const fee = input.feeCents as number;
  const net = input.reportedNetCents as number;
  const refunded = (input.refundedCents ?? 0) as number;

  if (fee > gross) {
    divergences.push({
      code: "fee_exceeds_gross",
      diffCents: fee - gross,
      message: "Taxa maior que o valor bruto.",
    });
  }
  if (input.expectedGrossCents !== undefined && gross !== input.expectedGrossCents) {
    divergences.push({
      code: "gross_mismatch",
      diffCents: gross - input.expectedGrossCents,
      message: "Bruto reportado diverge do valor cobrado.",
    });
  }
  if (input.expectedFeeCents !== undefined && fee !== input.expectedFeeCents) {
    divergences.push({
      code: "fee_mismatch",
      diffCents: fee - input.expectedFeeCents,
      message: "Taxa reportada diverge da taxa esperada/contratada.",
    });
  }
  const expectedNet = gross - fee - refunded;
  if (net !== expectedNet) {
    divergences.push({
      code: "net_mismatch",
      diffCents: net - expectedNet,
      message: "Líquido reportado diverge de bruto - taxa - reembolsado.",
    });
  }
  return { balanced: divergences.length === 0, expectedNetCents: expectedNet, divergences };
}

export interface ReconciliationEntry {
  paymentId: string;
  grossCents: number;
  feeCents: number;
  reportedNetCents: number;
  refundedCents?: number;
  expectedGrossCents?: number;
  expectedFeeCents?: number;
}

export function reconcileBatch(entries: readonly ReconciliationEntry[]): {
  balanced: boolean;
  totals: {
    grossCents: number;
    feeCents: number;
    refundedCents: number;
    reportedNetCents: number;
    expectedNetCents: number;
  };
  divergentPaymentIds: string[];
  results: { paymentId: string; result: ReconciliationResult }[];
} {
  const results = entries.map((entry) => ({
    paymentId: entry.paymentId,
    result: reconcilePayment(entry),
  }));
  const totals = entries.reduce(
    (acc, entry) => ({
      grossCents: acc.grossCents + entry.grossCents,
      feeCents: acc.feeCents + entry.feeCents,
      refundedCents: acc.refundedCents + (entry.refundedCents ?? 0),
      reportedNetCents: acc.reportedNetCents + entry.reportedNetCents,
      expectedNetCents:
        acc.expectedNetCents + entry.grossCents - entry.feeCents - (entry.refundedCents ?? 0),
    }),
    { grossCents: 0, feeCents: 0, refundedCents: 0, reportedNetCents: 0, expectedNetCents: 0 },
  );
  const divergentPaymentIds = results.filter((r) => !r.result.balanced).map((r) => r.paymentId);
  return { balanced: divergentPaymentIds.length === 0, totals, divergentPaymentIds, results };
}

// ---------------------------------------------------------------------------
// Sandbox vs. production: guarda de cobrança real
// ---------------------------------------------------------------------------

export const PAYMENT_ENVIRONMENTS = ["sandbox", "production"] as const;
export type PaymentEnvironment = (typeof PAYMENT_ENVIRONMENTS)[number];

export interface PaymentProviderAuthorization {
  providerId: string;
  /** Ambiente para o qual o provedor está configurado/autorizado. */
  environment: PaymentEnvironment;
  /** Autorização comercial explícita (contrato/homologação), não inferida. */
  authorized: boolean;
  /** Só o FATO de haver credenciais no cofre — nunca o valor delas. */
  credentialsPresent: boolean;
  /** Provedor fake de teste: jamais cobra de verdade nem vira default. */
  isFakeTestProvider?: boolean;
  /** Provedor desligado (default): não cobra nada via provedor. */
  isDisabledProvider?: boolean;
}

export interface ChargeGuardDecision {
  allowed: boolean;
  /** true quando a cobrança movimenta dinheiro real (production+provedor). */
  realCharge: boolean;
  code:
    | "ok"
    | "provider_not_configured"
    | "provider_not_authorized"
    | "credentials_missing"
    | "environment_not_production"
    | "environment_mismatch"
    | "sandbox_only";
  reasons: string[];
}

/**
 * Decide se uma cobrança pode ser criada. Fail-closed:
 * - método offline (dinheiro/retirada) não precisa de provedor;
 * - Pix/cartão sem provedor configurado -> provider_not_configured;
 * - sandbox só com provedor de sandbox (credencial de production em
 *   sandbox é bloqueada para não cobrar de verdade testando);
 * - production (dinheiro real) exige TODOS: ambiente production
 *   explícito no pedido E no provedor, provedor autorizado, credenciais
 *   presentes, e provedor que não seja fake nem disabled. Ambiente
 *   ausente/desconhecido nunca vira production por omissão.
 */
export function decideChargeGuard(input: {
  method: PaymentMethod;
  environment: unknown;
  provider: PaymentProviderAuthorization | null | undefined;
}): ChargeGuardDecision {
  const blocked = (code: ChargeGuardDecision["code"], reasons: string[]): ChargeGuardDecision => ({
    allowed: false,
    realCharge: false,
    code,
    reasons,
  });

  if (!requiresProvider(input.method)) {
    return {
      allowed: true,
      realCharge: false,
      code: "ok",
      reasons: ["Método offline, sem provedor."],
    };
  }
  if (input.environment !== "sandbox" && input.environment !== "production") {
    return blocked("environment_not_production", [
      "Ambiente de pagamento ausente ou desconhecido; cobrança bloqueada (nunca presumir production).",
    ]);
  }
  const environment = input.environment as PaymentEnvironment;
  const provider = input.provider;
  if (!provider || provider.isDisabledProvider) {
    return blocked("provider_not_configured", [
      "Nenhum provedor de pagamento configurado/autorizado para Pix/cartão.",
    ]);
  }
  if (provider.isFakeTestProvider) {
    if (environment !== "sandbox") {
      return blocked("sandbox_only", ["Provedor fake de teste só opera em sandbox."]);
    }
    return { allowed: true, realCharge: false, code: "ok", reasons: ["Fake de teste em sandbox."] };
  }
  if (provider.environment !== environment) {
    return blocked("environment_mismatch", [
      `Provedor configurado para ${provider.environment}, cobrança pedida em ${environment}.`,
    ]);
  }
  if (!provider.credentialsPresent) {
    return blocked("credentials_missing", [
      "Credenciais do provedor ausentes no cofre do servidor.",
    ]);
  }
  if (environment === "production" && !provider.authorized) {
    return blocked("provider_not_authorized", [
      "Cobrança real bloqueada: provedor sem autorização comercial explícita.",
    ]);
  }
  return {
    allowed: true,
    realCharge: environment === "production",
    code: "ok",
    reasons: [
      environment === "production"
        ? "Provedor autorizado com credenciais em production explícito."
        : "Provedor de sandbox com credenciais; sem dinheiro real.",
    ],
  };
}

// ---------------------------------------------------------------------------
// Sem PAN/CVV: rejeitar dados de cartão
// ---------------------------------------------------------------------------

const CARD_FIELD_KEYS = new Set([
  "pan",
  "cardnumber",
  "card_number",
  "numero_cartao",
  "numerocartao",
  "cvv",
  "cvv2",
  "cvc",
  "cvc2",
  "securitycode",
  "security_code",
  "codigo_seguranca",
  "cardexpiry",
  "card_expiry",
  "expirymonth",
  "expiry_month",
  "expiryyear",
  "expiry_year",
  "expmonth",
  "expyear",
  "cardholder",
  "card_holder",
  "holdername",
  "nome_cartao",
  "track1",
  "track2",
  "pinblock",
]);

/** Chaves cujos valores longos são legítimos e não passam pelo scan de PAN. */
const PAN_SCAN_EXEMPT_KEYS = new Set([
  "id",
  "paymentid",
  "payment_id",
  "orderid",
  "order_id",
  "providerchargeid",
  "provider_charge_id",
  "providereventid",
  "provider_event_id",
  "idempotencykey",
  "idempotency_key",
  "pixcopypaste",
  "pix_copy_paste",
  "qrcodepayload",
  "qr_code_payload",
  "brcode",
  "url",
  "hostedcheckouturl",
]);

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9_]/g, "");
}

function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return digits.length >= 13 && sum % 10 === 0;
}

function looksLikePan(value: string): boolean {
  const compact = value.replace(/[\s-]/g, "");
  return /^\d{13,19}$/.test(compact) && luhnValid(compact);
}

/**
 * Varre um payload (objeto/array aninhado) atrás de dados de cartão:
 * campos conhecidos (pan, card_number, cvv, validade, titular...) e
 * valores com cara de PAN (13–19 dígitos passando no Luhn) fora das
 * chaves isentas (ids, copia-e-cola Pix, URL). Cartão aqui é só hosted
 * checkout: o número nunca passa por este sistema. As issues citam só
 * o caminho do campo — nunca o valor rejeitado.
 */
export function findCardDataIssues(input: unknown, path = "$"): PaymentValidationIssue[] {
  const issues: PaymentValidationIssue[] = [];
  const visit = (value: unknown, currentPath: string, key: string | null): void => {
    if (key !== null && CARD_FIELD_KEYS.has(normalizeKey(key))) {
      issues.push(
        issue(
          currentPath,
          "card_data_not_allowed",
          "Dados de cartão não são aceitos aqui; cartão é via hosted checkout do provedor.",
        ),
      );
      return;
    }
    if (typeof value === "string") {
      if ((key === null || !PAN_SCAN_EXEMPT_KEYS.has(normalizeKey(key))) && looksLikePan(value)) {
        issues.push(
          issue(
            currentPath,
            "card_data_not_allowed",
            "Valor com formato de número de cartão (PAN) não é aceito aqui.",
          ),
        );
      }
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, `${currentPath}[${index}]`, null));
      return;
    }
    if (value !== null && typeof value === "object") {
      for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) {
        visit(childValue, `${currentPath}.${childKey}`, childKey);
      }
    }
  };
  visit(input, path, null);
  return issues;
}

export function assertNoCardData(input: unknown): PaymentValidationResult<true> {
  const issues = findCardDataIssues(input);
  return issues.length > 0 ? { ok: false, errors: issues } : { ok: true, value: true };
}
