/**
 * Fase 24 — adaptadores de pagamento sobre o núcleo (payment-core.ts).
 *
 * NENHUM provedor comercial está selecionado, contratado ou presumido
 * aqui: não há endpoint, credencial, formato de webhook ou regra de
 * nenhum gateway concreto. O que existe:
 * - a interface `PaymentProvider` que um futuro provedor autorizado
 *   implementa (Pix QR/copia-e-cola, cartão via hosted checkout,
 *   reembolso, parse de webhook com assinatura verificada);
 * - `DisabledPaymentProvider`, o DEFAULT: Pix/cartão retornam o erro
 *   honesto `provider_not_configured` (nunca sucesso simulado);
 *   dinheiro físico/retirada funciona sem provedor;
 * - `FakeTestPaymentProvider`, exportado SÓ para testes, rotulado fake,
 *   sandbox-only, com URLs `.invalid` e payload Pix de teste — nunca é
 *   default e o registry recusa promovê-lo;
 * - `PaymentProviderRegistry`, que resolve o provedor de uma cobrança
 *   passando pela guarda sandbox/production do núcleo.
 *
 * Segredo nunca mora em configuração: webhook usa `secretRef` (nome) +
 * resolver injetado no servidor, como na Fase 21. Dados de cartão
 * (PAN/CVV) são rejeitados em qualquer entrada — cartão é hosted
 * checkout, o número nunca passa por aqui.
 */

import {
  applyRefund,
  assertNoCardData,
  calculateCashChange,
  decideChargeGuard,
  isPaymentMethod,
  isValidCents,
  verifyPaymentWebhookSignature,
  PAYMENT_EVENT_TYPES,
  PAYMENT_METHOD_INFO,
  type ChargeGuardDecision,
  type PaymentEnvironment,
  type PaymentErrorCode,
  type PaymentEvent,
  type PaymentEventType,
  type PaymentFinancialStatus,
  type PaymentMethod,
  type PaymentProviderAuthorization,
} from "./payment-core";

// ---------------------------------------------------------------------------
// Resultado comum de provedor (erro honesto, sem throw p/ falha esperada)
// ---------------------------------------------------------------------------

export interface PaymentProviderError {
  code: PaymentErrorCode;
  message: string;
  retryable: boolean;
}

export type PaymentProviderResult<T> =
  { ok: true; data: T } | { ok: false; error: PaymentProviderError };

const ok = <T>(data: T): PaymentProviderResult<T> => ({ ok: true, data });
const err = <T>(
  code: PaymentErrorCode,
  message: string,
  retryable = false,
): PaymentProviderResult<T> => ({
  ok: false,
  error: { code, message, retryable },
});

// ---------------------------------------------------------------------------
// Contratos de cobrança / reembolso / webhook
// ---------------------------------------------------------------------------

export interface CreateChargeInput {
  paymentId: string;
  orderId: string;
  method: PaymentMethod;
  amountCents: number;
  currency?: string;
  /** Chave de idempotência da criação (retry não cria cobrança dupla). */
  idempotencyKey: string;
  environment: PaymentEnvironment;
  description?: string;
  expiresAt?: string;
  /** Hosted checkout (cartão): para onde o provedor devolve o cliente. */
  returnUrl?: string;
  cancelUrl?: string;
  /** Dinheiro com troco: quanto o cliente vai entregar. */
  tenderedCents?: number;
  // Sem campos de cartão de propósito: PAN/CVV são rejeitados em runtime.
}

export interface PixChargeData {
  /** Copia-e-cola (payload EMV) gerado pelo provedor. */
  copyPaste: string;
  qrCodeImageUrl?: string;
  expiresAt?: string;
}

export interface HostedCheckoutData {
  /** URL do checkout hospedado no provedor (https). */
  url: string;
  expiresAt?: string;
}

export interface CreateChargeResult {
  providerId: string;
  /** Null em método offline (sem provedor envolvido). */
  providerChargeId: string | null;
  paymentId: string;
  method: PaymentMethod;
  status: PaymentFinancialStatus;
  amountCents: number;
  currency: string;
  environment: PaymentEnvironment;
  /** true = cobrança de teste (fake/sandbox); nunca dinheiro real. */
  isTest: boolean;
  pix?: PixChargeData;
  hostedCheckout?: HostedCheckoutData;
  cash?: { tenderedCents: number; changeCents: number };
}

export interface RefundChargeInput {
  paymentId: string;
  providerChargeId: string | null;
  /** Valor total da cobrança e já reembolsado, p/ parcial vs. total. */
  amountCents: number;
  alreadyRefundedCents: number;
  refundCents: number;
  idempotencyKey: string;
  environment: PaymentEnvironment;
  reason?: string;
}

export interface RefundChargeResult {
  providerId: string;
  providerRefundId: string | null;
  paymentId: string;
  status: PaymentFinancialStatus;
  refundCents: number;
  refundedTotalCents: number;
  isTest: boolean;
}

export interface ParseWebhookInput {
  /** Corpo CRU recebido (assinatura é sobre ele, nunca reserializado). */
  rawBody: string;
  signatureHeader: string | null | undefined;
  now?: () => Date;
}

export interface ParsedPaymentWebhook {
  providerId: string;
  event: PaymentEvent;
}

export type PaymentProviderKind = "disabled" | "fake_test" | "external";

export interface PaymentProviderCapabilities {
  pix: boolean;
  hostedCardCheckout: boolean;
  refund: boolean;
  webhook: boolean;
}

export interface PaymentProvider {
  readonly id: string;
  readonly kind: PaymentProviderKind;
  readonly environment: PaymentEnvironment | "none";
  readonly capabilities: PaymentProviderCapabilities;
  createCharge(input: CreateChargeInput): Promise<PaymentProviderResult<CreateChargeResult>>;
  refund(input: RefundChargeInput): Promise<PaymentProviderResult<RefundChargeResult>>;
  parseWebhook(input: ParseWebhookInput): Promise<PaymentProviderResult<ParsedPaymentWebhook>>;
}

/** Nome da referência do segredo no cofre; nunca o valor. */
export type PaymentSecretRef = string;
export type PaymentSecretResolver = (secretRef: PaymentSecretRef) => Promise<string | null>;

// ---------------------------------------------------------------------------
// Validação comum de entrada (antes de qualquer provedor)
// ---------------------------------------------------------------------------

function validateCreateChargeInput(input: CreateChargeInput): PaymentProviderResult<true> {
  const cardCheck = assertNoCardData(input);
  if (!cardCheck.ok) {
    return err(
      "card_data_not_allowed",
      "Dados de cartão não são aceitos; cartão é via hosted checkout do provedor.",
    );
  }
  if (!input.paymentId?.trim() || !input.orderId?.trim() || !input.idempotencyKey?.trim()) {
    return err("invalid_config", "paymentId, orderId e idempotencyKey são obrigatórios.");
  }
  if (!isPaymentMethod(input.method)) {
    return err("invalid_config", "Método de pagamento desconhecido.");
  }
  if (!isValidCents(input.amountCents)) {
    return err("invalid_amount", "Valor deve ser centavos inteiros maiores que zero.");
  }
  const info = PAYMENT_METHOD_INFO[input.method];
  if (info.hostedCheckout && input.returnUrl !== undefined && !isHttpsUrl(input.returnUrl)) {
    return err("invalid_config", "returnUrl do hosted checkout deve ser https.");
  }
  if (info.requiresTenderedAmount) {
    const change = calculateCashChange({
      totalCents: input.amountCents,
      tenderedCents: input.tenderedCents,
    });
    if (!change.ok)
      return err(
        change.code === "insufficient_cash" ? "insufficient_cash" : "invalid_amount",
        change.message,
      );
  } else if (input.tenderedCents !== undefined && info.offline) {
    const change = calculateCashChange({
      totalCents: input.amountCents,
      tenderedCents: input.tenderedCents,
    });
    if (!change.ok)
      return err(
        change.code === "insufficient_cash" ? "insufficient_cash" : "invalid_amount",
        change.message,
      );
  }
  return ok(true);
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

function offlineChargeResult(
  providerId: string,
  input: CreateChargeInput,
  isTest: boolean,
): CreateChargeResult {
  const result: CreateChargeResult = {
    providerId,
    providerChargeId: null,
    paymentId: input.paymentId,
    method: input.method,
    // Dinheiro físico só confirma na entrega/retirada (conferência manual).
    status: "awaiting_payment",
    amountCents: input.amountCents,
    currency: (input.currency ?? "BRL").toUpperCase(),
    environment: input.environment,
    isTest,
  };
  if (input.tenderedCents !== undefined) {
    const change = calculateCashChange({
      totalCents: input.amountCents,
      tenderedCents: input.tenderedCents,
    });
    if (change.ok && change.changeCents !== null && change.tenderedCents !== null) {
      result.cash = { tenderedCents: change.tenderedCents, changeCents: change.changeCents };
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Disabled: o default honesto (nenhum provedor selecionado)
// ---------------------------------------------------------------------------

export const DISABLED_PROVIDER_ID = "disabled";

export class DisabledPaymentProvider implements PaymentProvider {
  readonly id = DISABLED_PROVIDER_ID;
  readonly kind = "disabled" as const;
  readonly environment = "none" as const;
  readonly capabilities: PaymentProviderCapabilities = {
    pix: false,
    hostedCardCheckout: false,
    refund: false,
    webhook: false,
  };

  async createCharge(input: CreateChargeInput): Promise<PaymentProviderResult<CreateChargeResult>> {
    const valid = validateCreateChargeInput(input);
    if (!valid.ok) return valid;
    if (!PAYMENT_METHOD_INFO[input.method].requiresProvider) {
      // Dinheiro na entrega/troco/retirada não precisa de provedor.
      return ok(offlineChargeResult(this.id, input, false));
    }
    return err(
      "provider_not_configured",
      "Nenhum provedor de pagamento configurado/autorizado; Pix/cartão indisponíveis (sem sucesso simulado).",
    );
  }

  async refund(input: RefundChargeInput): Promise<PaymentProviderResult<RefundChargeResult>> {
    const cardCheck = assertNoCardData(input);
    if (!cardCheck.ok) return err("card_data_not_allowed", "Dados de cartão não são aceitos.");
    if (input.providerChargeId === null) {
      return err(
        "manual_refund_required",
        "Reembolso de dinheiro físico é manual/operacional; nenhum provedor envolvido.",
      );
    }
    return err(
      "provider_not_configured",
      "Nenhum provedor de pagamento configurado/autorizado; reembolso via provedor indisponível.",
    );
  }

  async parseWebhook(
    _input: ParseWebhookInput,
  ): Promise<PaymentProviderResult<ParsedPaymentWebhook>> {
    return err(
      "provider_not_configured",
      "Nenhum provedor configurado; webhook de pagamento não pode ser verificado nem aceito.",
    );
  }
}

/** Default global enquanto nenhum provedor comercial for autorizado. */
export const defaultPaymentProvider: PaymentProvider = new DisabledPaymentProvider();

// ---------------------------------------------------------------------------
// Fake de teste — SÓ para testes, nunca default, nunca production
// ---------------------------------------------------------------------------

export const FAKE_TEST_PROVIDER_ID = "fake_test";

export interface FakeTestPaymentProviderOptions {
  /**
   * Status que a cobrança fake já nasce (simula a resposta do provedor
   * nos testes: aprovado/recusado/expirado). Default: pix/cartão
   * awaiting_payment (aguardando o cliente), como um provedor real.
   */
  chargeOutcome?: Extract<
    PaymentFinancialStatus,
    "awaiting_payment" | "processing" | "approved" | "declined" | "expired"
  >;
  /** Webhook fake: segredo resolvido por referência, como no servidor. */
  webhookSecretRef?: PaymentSecretRef;
  resolveSecret?: PaymentSecretResolver;
}

/**
 * FAKE DE TESTE. Não cobra nada, não fala com rede, gera payload Pix e
 * URL de checkout claramente fictícios (`.invalid`, prefixo FAKE-TEST).
 * Sandbox-only: pedido em production é recusado. Nunca deve ser o
 * provedor default (o registry recusa) nem ir para produção.
 */
export class FakeTestPaymentProvider implements PaymentProvider {
  readonly id = FAKE_TEST_PROVIDER_ID;
  readonly kind = "fake_test" as const;
  readonly environment = "sandbox" as const;
  readonly capabilities: PaymentProviderCapabilities = {
    pix: true,
    hostedCardCheckout: true,
    refund: true,
    webhook: true,
  };

  private readonly options: FakeTestPaymentProviderOptions;
  private readonly chargesByIdempotencyKey = new Map<
    string,
    { fingerprint: string; result: CreateChargeResult }
  >();
  private readonly refundsByIdempotencyKey = new Map<
    string,
    { fingerprint: string; result: RefundChargeResult }
  >();
  private counter = 0;

  constructor(options: FakeTestPaymentProviderOptions = {}) {
    this.options = options;
  }

  private nextId(prefix: string): string {
    this.counter += 1;
    return `${prefix}-fake-test-${this.counter}`;
  }

  async createCharge(input: CreateChargeInput): Promise<PaymentProviderResult<CreateChargeResult>> {
    const valid = validateCreateChargeInput(input);
    if (!valid.ok) return valid;
    if (input.environment !== "sandbox") {
      return err(
        "sandbox_only",
        "FakeTestPaymentProvider só opera em sandbox; production recusado.",
      );
    }

    const fingerprint = JSON.stringify([
      input.paymentId,
      input.orderId,
      input.method,
      input.amountCents,
      (input.currency ?? "BRL").toUpperCase(),
    ]);
    const previous = this.chargesByIdempotencyKey.get(input.idempotencyKey);
    if (previous) {
      if (previous.fingerprint !== fingerprint) {
        return err(
          "idempotency_conflict",
          "idempotencyKey já usada com outra cobrança; recusado sem criar nova.",
        );
      }
      return ok(previous.result);
    }

    const info = PAYMENT_METHOD_INFO[input.method];
    let result: CreateChargeResult;
    if (!info.requiresProvider) {
      result = offlineChargeResult(this.id, input, true);
    } else {
      result = {
        providerId: this.id,
        providerChargeId: this.nextId("charge"),
        paymentId: input.paymentId,
        method: input.method,
        status: this.options.chargeOutcome ?? "awaiting_payment",
        amountCents: input.amountCents,
        currency: (input.currency ?? "BRL").toUpperCase(),
        environment: "sandbox",
        isTest: true,
      };
      if (input.method === "pix") {
        result.pix = {
          // Payload fictício e rotulado: não é um BR Code pagável.
          copyPaste: `FAKE-TEST-PIX-COPIA-E-COLA-${result.providerChargeId}-${input.amountCents}`,
          ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
        };
      }
      if (info.hostedCheckout) {
        result.hostedCheckout = {
          url: `https://checkout.invalid/fake-test/${result.providerChargeId}`,
          ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
        };
      }
    }
    this.chargesByIdempotencyKey.set(input.idempotencyKey, { fingerprint, result });
    return ok(result);
  }

  async refund(input: RefundChargeInput): Promise<PaymentProviderResult<RefundChargeResult>> {
    const cardCheck = assertNoCardData(input);
    if (!cardCheck.ok) return err("card_data_not_allowed", "Dados de cartão não são aceitos.");
    if (input.environment !== "sandbox") {
      return err(
        "sandbox_only",
        "FakeTestPaymentProvider só opera em sandbox; production recusado.",
      );
    }
    if (input.providerChargeId === null) {
      return err(
        "manual_refund_required",
        "Reembolso de dinheiro físico é manual/operacional; nenhum provedor envolvido.",
      );
    }
    const fingerprint = JSON.stringify([
      input.paymentId,
      input.providerChargeId,
      input.amountCents,
      input.alreadyRefundedCents,
      input.refundCents,
    ]);
    const previous = this.refundsByIdempotencyKey.get(input.idempotencyKey);
    if (previous) {
      if (previous.fingerprint !== fingerprint) {
        return err("idempotency_conflict", "idempotencyKey já usada com outro reembolso.");
      }
      return ok(previous.result);
    }
    // Status corrente inferido do acumulado: sem reembolso anterior a
    // cobrança estava approved; com parcial anterior, partially_refunded.
    const decision = applyRefund({
      status: input.alreadyRefundedCents > 0 ? "partially_refunded" : "approved",
      amountCents: input.amountCents,
      alreadyRefundedCents: input.alreadyRefundedCents,
      refundCents: input.refundCents,
    });
    if (!decision.ok) {
      return err(decision.code === "ok" ? "unknown" : decision.code, decision.message);
    }
    const result: RefundChargeResult = {
      providerId: this.id,
      providerRefundId: this.nextId("refund"),
      paymentId: input.paymentId,
      status: decision.status,
      refundCents: input.refundCents,
      refundedTotalCents: decision.refundedTotalCents,
      isTest: true,
    };
    this.refundsByIdempotencyKey.set(input.idempotencyKey, { fingerprint, result });
    return ok(result);
  }

  /**
   * Webhook fake no formato canônico interno (t=,v1= HMAC-SHA256):
   * verifica assinatura + anti-replay ANTES de parsear, rejeita dados
   * de cartão no payload e traduz para PaymentEvent do núcleo.
   * Formato esperado do corpo (só do fake):
   * { id, type, payment_id, provider_charge_id?, amount_cents?,
   *   currency?, refunded_total_cents?, occurred_at, sequence? }
   */
  async parseWebhook(
    input: ParseWebhookInput,
  ): Promise<PaymentProviderResult<ParsedPaymentWebhook>> {
    const secretRef = this.options.webhookSecretRef;
    const resolver = this.options.resolveSecret;
    if (!secretRef || !resolver) {
      return err(
        "secret_unavailable",
        "Webhook fake sem secretRef/resolver configurados; verificação recusada (fail-closed).",
      );
    }
    const secret = await resolver(secretRef);
    if (typeof secret !== "string" || secret.length === 0) {
      return err("secret_unavailable", `Segredo não encontrado para a referência ${secretRef}.`);
    }
    const verified = await verifyPaymentWebhookSignature({
      rawBody: input.rawBody,
      signatureHeader: input.signatureHeader,
      secret,
      ...(input.now ? { now: input.now } : {}),
    });
    if (!verified.ok) return err(verified.code, verified.message);

    let payload: unknown;
    try {
      payload = JSON.parse(input.rawBody);
    } catch {
      return err("invalid_event", "Corpo do webhook não é JSON válido.");
    }
    const cardCheck = assertNoCardData(payload);
    if (!cardCheck.ok) {
      return err("card_data_not_allowed", "Webhook com dados de cartão rejeitado.");
    }
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
      return err("invalid_event", "Payload do webhook deve ser um objeto.");
    }
    const body = payload as Record<string, unknown>;
    const type = body["type"];
    if (
      typeof body["id"] !== "string" ||
      !body["id"].trim() ||
      typeof body["payment_id"] !== "string" ||
      !body["payment_id"].trim() ||
      typeof type !== "string" ||
      !(PAYMENT_EVENT_TYPES as readonly string[]).includes(type) ||
      typeof body["occurred_at"] !== "string" ||
      Number.isNaN(Date.parse(body["occurred_at"]))
    ) {
      return err("invalid_event", "Webhook sem id/payment_id/type/occurred_at válidos.");
    }
    const event: PaymentEvent = {
      providerId: this.id,
      providerEventId: body["id"],
      paymentId: body["payment_id"],
      type: type as PaymentEventType,
      occurredAt: body["occurred_at"],
    };
    if (typeof body["provider_charge_id"] === "string") {
      event.providerChargeId = body["provider_charge_id"];
    }
    if (body["amount_cents"] !== undefined) {
      if (!isValidCents(body["amount_cents"])) {
        return err("invalid_amount", "amount_cents do webhook inválido.");
      }
      event.amountCents = body["amount_cents"] as number;
    }
    if (typeof body["currency"] === "string") event.currency = body["currency"];
    if (body["refunded_total_cents"] !== undefined) {
      if (!isValidCents(body["refunded_total_cents"])) {
        return err("invalid_amount", "refunded_total_cents do webhook inválido.");
      }
      event.refundedTotalCents = body["refunded_total_cents"] as number;
    }
    if (body["sequence"] !== undefined) {
      if (!Number.isSafeInteger(body["sequence"])) {
        return err("invalid_event", "sequence do webhook inválida.");
      }
      event.sequence = body["sequence"] as number;
    }
    return ok({ providerId: this.id, event });
  }
}

// ---------------------------------------------------------------------------
// Registry: default disabled, fake nunca default, guarda de ambiente
// ---------------------------------------------------------------------------

export interface RegisteredPaymentProvider {
  provider: PaymentProvider;
  authorization: PaymentProviderAuthorization;
}

function authorizationOf(
  provider: PaymentProvider,
  overrides: Partial<PaymentProviderAuthorization> = {},
): PaymentProviderAuthorization {
  return {
    providerId: provider.id,
    environment: provider.environment === "none" ? "sandbox" : provider.environment,
    authorized: false,
    credentialsPresent: false,
    isFakeTestProvider: provider.kind === "fake_test",
    isDisabledProvider: provider.kind === "disabled",
    ...overrides,
  };
}

export class PaymentProviderRegistry {
  private readonly providers = new Map<string, RegisteredPaymentProvider>();
  private defaultProviderId: string = DISABLED_PROVIDER_ID;

  constructor() {
    const disabled = new DisabledPaymentProvider();
    this.providers.set(disabled.id, {
      provider: disabled,
      authorization: authorizationOf(disabled),
    });
  }

  /**
   * Registra um provedor (não vira default sozinho). Autorização e
   * credenciais são fatos declarados por quem configura no servidor —
   * registrar não autoriza cobrança real.
   */
  register(
    provider: PaymentProvider,
    authorization: Partial<PaymentProviderAuthorization> = {},
  ): PaymentProviderResult<RegisteredPaymentProvider> {
    if (this.providers.has(provider.id)) {
      return err("invalid_config", `Provedor ${provider.id} já registrado.`);
    }
    const registered: RegisteredPaymentProvider = {
      provider,
      // kind/environment vêm do provedor, não de quem registra: fake não
      // pode se declarar external/production para furar a guarda.
      authorization: authorizationOf(provider, {
        ...(authorization.authorized !== undefined ? { authorized: authorization.authorized } : {}),
        ...(authorization.credentialsPresent !== undefined
          ? { credentialsPresent: authorization.credentialsPresent }
          : {}),
      }),
    };
    this.providers.set(provider.id, registered);
    return ok(registered);
  }

  get(providerId: string): RegisteredPaymentProvider | null {
    return this.providers.get(providerId) ?? null;
  }

  list(): RegisteredPaymentProvider[] {
    return [...this.providers.values()];
  }

  /** Default atual; nasce (e fica) disabled até seleção explícita válida. */
  defaultProvider(): PaymentProvider {
    return this.providers.get(this.defaultProviderId)?.provider ?? defaultPaymentProvider;
  }

  /**
   * Promove um provedor registrado a default. Fake NUNCA vira default
   * (nem em sandbox); external só com autorização + credenciais +
   * ambiente coerentes com a guarda do núcleo.
   */
  setDefault(
    providerId: string,
    environment: PaymentEnvironment,
  ): PaymentProviderResult<PaymentProvider> {
    const registered = this.providers.get(providerId);
    if (!registered) {
      return err("provider_not_configured", `Provedor ${providerId} não registrado.`);
    }
    if (registered.provider.kind === "fake_test") {
      return err(
        "fake_provider_cannot_be_default",
        "FakeTestPaymentProvider é só para testes e nunca pode ser o provedor default.",
      );
    }
    if (registered.provider.kind === "external") {
      if (!registered.authorization.authorized) {
        return err(
          "provider_not_authorized",
          "Provedor externo sem autorização comercial explícita não vira default.",
        );
      }
      const guard = decideChargeGuard({
        method: "pix",
        environment,
        provider: registered.authorization,
      });
      if (!guard.allowed) {
        return err(
          guard.code === "ok" ? "provider_not_authorized" : guard.code,
          guard.reasons.join(" "),
        );
      }
    }
    this.defaultProviderId = providerId;
    return ok(registered.provider);
  }

  /**
   * Resolve quem cobra este método/ambiente, já passando pela guarda:
   * offline resolve para o default (disabled serve); Pix/cartão sem
   * provedor autorizado resolve para erro honesto, nunca para o fake.
   * Fake só é resolvido quando pedido EXPLICITAMENTE por id em sandbox
   * (caminho de teste), via `providerId`.
   */
  resolveForCharge(input: {
    method: PaymentMethod;
    environment: PaymentEnvironment;
    providerId?: string;
  }):
    | { ok: true; provider: PaymentProvider; guard: ChargeGuardDecision }
    | { ok: false; error: PaymentProviderError; guard: ChargeGuardDecision } {
    const registered = input.providerId
      ? this.providers.get(input.providerId)
      : this.providers.get(this.defaultProviderId);
    if (!registered) {
      const guard = decideChargeGuard({
        method: input.method,
        environment: input.environment,
        provider: null,
      });
      return {
        ok: false,
        error: {
          code: "provider_not_configured",
          message: `Provedor ${input.providerId ?? this.defaultProviderId} não registrado.`,
          retryable: false,
        },
        guard,
      };
    }
    const guard = decideChargeGuard({
      method: input.method,
      environment: input.environment,
      provider: registered.authorization,
    });
    if (!guard.allowed) {
      return {
        ok: false,
        error: {
          code: guard.code === "ok" ? "provider_not_configured" : guard.code,
          message: guard.reasons.join(" "),
          retryable: false,
        },
        guard,
      };
    }
    return { ok: true, provider: registered.provider, guard };
  }
}

export function createPaymentProviderRegistry(): PaymentProviderRegistry {
  return new PaymentProviderRegistry();
}
