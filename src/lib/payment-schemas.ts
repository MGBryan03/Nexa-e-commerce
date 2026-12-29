import { z } from "zod";

/**
 * Fase 24 — validação das entradas do módulo de pagamentos/conciliação.
 *
 * Como em promo-schemas.ts/integration-schemas.ts, os esquemas são
 * .strict(): campo desconhecido é erro, nunca descartado em silêncio —
 * aqui um campo ignorado poderia ser um dado de cartão ou uma
 * credencial colados no lugar errado.
 *
 * Regras que este arquivo garante antes do banco (a migration 0015
 * reforça todas com CHECK/RLS/RPC):
 * - integração nasce DESATIVADA: provider null, enabled false,
 *   environment sandbox; ligar exige provider + secret_ref (só o NOME
 *   da variável/cofre) + credentials_configured, e production exige
 *   homologated_at;
 * - métodos presenciais (cash/card_on_delivery/pix) nascem habilitados
 *   preservando o fluxo atual; online (pix_online/card_online) nascem
 *   desabilitados;
 * - dinheiro em centavos inteiros, net = amount - fee,
 *   refunded <= amount, nenhum valor negativo;
 * - NENHUM dado de cartão (PAN/CVV/validade/portador) e nenhuma
 *   credencial entram por schema: cartão online é só a URL https do
 *   checkout hospedado do provedor;
 * - status financeiro é separado de orders.status e as transições são
 *   as mesmas de payment_status_transition_ok (0015): evento fora de
 *   ordem nunca regride a transação.
 */

export const PAYMENT_MIGRATION_MESSAGE =
  "O módulo de pagamentos requer a migration 0015 (ainda não aplicada neste ambiente).";

export const PAYMENT_ONLINE_UNAVAILABLE_MESSAGE =
  "Pagamento online indisponível: a integração ainda não foi ativada nesta loja. Pague na entrega/retirada.";

export const PAYMENT_METHODS = [
  "cash",
  "card_on_delivery",
  "pix",
  "pix_online",
  "card_online",
] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export const PRESENCIAL_PAYMENT_METHODS = ["cash", "card_on_delivery", "pix"] as const;
export type PresencialPaymentMethod = (typeof PRESENCIAL_PAYMENT_METHODS)[number];

export const ONLINE_PAYMENT_METHODS = ["pix_online", "card_online"] as const;
export type OnlinePaymentMethod = (typeof ONLINE_PAYMENT_METHODS)[number];

export const PAYMENT_CHANNELS = ["presencial", "online"] as const;
export type PaymentChannel = (typeof PAYMENT_CHANNELS)[number];

export function isOnlinePaymentMethod(method: string): method is OnlinePaymentMethod {
  return (ONLINE_PAYMENT_METHODS as readonly string[]).includes(method);
}

export function isPresencialPaymentMethod(method: string): method is PresencialPaymentMethod {
  return (PRESENCIAL_PAYMENT_METHODS as readonly string[]).includes(method);
}

export function paymentChannelForMethod(method: PaymentMethod): PaymentChannel {
  return isOnlinePaymentMethod(method) ? "online" : "presencial";
}

export const PAYMENT_PROVIDER_ENVIRONMENTS = ["sandbox", "production"] as const;
export type PaymentProviderEnvironment = (typeof PAYMENT_PROVIDER_ENVIRONMENTS)[number];

export const PAYMENT_TRANSACTION_STATUSES = [
  "pending",
  "processing",
  "authorized",
  "paid",
  "failed",
  "expired",
  "cancelled",
  "partially_refunded",
  "refunded",
  "disputed",
] as const;
export type PaymentTransactionStatus = (typeof PAYMENT_TRANSACTION_STATUSES)[number];

/** Espelho de payment_status_transition_ok da migration 0015. */
const PAYMENT_TRANSITIONS: Record<PaymentTransactionStatus, readonly PaymentTransactionStatus[]> = {
  pending: ["processing", "authorized", "paid", "failed", "expired", "cancelled"],
  processing: ["authorized", "paid", "failed", "expired", "cancelled"],
  authorized: ["paid", "failed", "cancelled", "refunded"],
  paid: ["partially_refunded", "refunded", "disputed"],
  failed: [],
  expired: [],
  cancelled: [],
  partially_refunded: ["refunded", "disputed"],
  refunded: [],
  disputed: ["paid", "partially_refunded", "refunded"],
};

export function canTransitionPaymentStatus(
  from: PaymentTransactionStatus,
  to: PaymentTransactionStatus,
): boolean {
  return from === to || PAYMENT_TRANSITIONS[from].includes(to);
}

export function isTerminalPaymentStatus(status: PaymentTransactionStatus): boolean {
  return PAYMENT_TRANSITIONS[status].length === 0;
}

/** Status em que o dinheiro já foi capturado (um por pedido, 0015). */
export const CAPTURED_PAYMENT_STATUSES = [
  "authorized",
  "paid",
  "partially_refunded",
  "refunded",
  "disputed",
] as const;

export const PAYMENT_EVENT_PROCESSING_STATUSES = ["processed", "duplicate", "rejected"] as const;
export type PaymentEventProcessingStatus = (typeof PAYMENT_EVENT_PROCESSING_STATUSES)[number];

export const PAYMENT_REFUND_STATUSES = [
  "requested",
  "processing",
  "succeeded",
  "failed",
  "cancelled",
] as const;
export type PaymentRefundStatus = (typeof PAYMENT_REFUND_STATUSES)[number];

export const PAYMENT_REFUND_REASONS = [
  "customer_request",
  "order_cancelled",
  "duplicate_charge",
  "amount_error",
  "product_issue",
  "other",
] as const;
export type PaymentRefundReason = (typeof PAYMENT_REFUND_REASONS)[number];

export const RECONCILIATION_ENTRY_TYPES = [
  "matched",
  "amount_mismatch",
  "fee_mismatch",
  "status_mismatch",
  "missing_local",
  "missing_provider",
  "duplicate_charge",
  "refund_mismatch",
  "paid_for_cancelled_order",
  "unknown_charge",
] as const;
export type ReconciliationEntryType = (typeof RECONCILIATION_ENTRY_TYPES)[number];

export const RECONCILIATION_STATUSES = ["matched", "divergent", "resolved", "ignored"] as const;
export type ReconciliationStatus = (typeof RECONCILIATION_STATUSES)[number];

export const PAYMENT_AUDIT_ACTOR_TYPES = ["admin", "system", "webhook", "customer"] as const;
export type PaymentAuditActorType = (typeof PAYMENT_AUDIT_ACTOR_TYPES)[number];

/**
 * Estado inicial semeado pela 0015: integração desativada, presencial
 * habilitado, online desabilitado. É o fallback honesto do servidor
 * enquanto a migration não foi aplicada/homologada.
 */
export const DEFAULT_PAYMENT_PROVIDER_CONFIG = {
  provider: null,
  environment: "sandbox",
  enabled: false,
  secret_ref: null,
  webhook_secret_ref: null,
  credentials_configured: false,
  homologated_at: null,
} as const;

export const DEFAULT_PAYMENT_METHODS_CONFIG = [
  { method: "cash", channel: "presencial", label: "Dinheiro", enabled: true, sort_order: 10 },
  {
    method: "card_on_delivery",
    channel: "presencial",
    label: "Cartão na entrega/retirada",
    enabled: true,
    sort_order: 20,
  },
  {
    method: "pix",
    channel: "presencial",
    label: "Pix na entrega/retirada",
    enabled: true,
    sort_order: 30,
  },
  { method: "pix_online", channel: "online", label: "Pix online", enabled: false, sort_order: 40 },
  {
    method: "card_online",
    channel: "online",
    label: "Cartão online",
    enabled: false,
    sort_order: 50,
  },
] as const;

const uuid = z.string().uuid("Identificador inválido.");
const storeId = z.string().uuid("Loja inválida.").nullable().optional();
const cents = z
  .number()
  .int("Valor deve ser em centavos inteiros.")
  .min(0, "Valor não pode ser negativo.")
  .max(100_000_000, "Valor acima do limite.");
const positiveCents = cents.min(1, "Valor deve ser positivo.");
const idempotencyKey = z
  .string()
  .trim()
  .min(8, "Chave de idempotência muito curta.")
  .max(200, "Chave de idempotência muito longa.");
const note = z
  .string()
  .trim()
  .max(500)
  .refine((value) => !/[0-9]{13,}/.test(value), {
    message: "Observação não pode conter número de cartão ou documento longo.",
  })
  .nullable()
  .optional();

/** Só o nome da referência (variável de ambiente/cofre), nunca o valor. */
export const paymentSecretRefSchema = z
  .string()
  .trim()
  .regex(
    /^[A-Z][A-Z0-9_]{2,127}$/,
    "Referência do segredo deve ser só o nome da variável/cofre (ex.: PAYMENT_PROVIDER_SECRET), nunca o valor.",
  );

export const paymentProviderSlugSchema = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9_-]{1,63}$/, "Provedor inválido.");

const FORBIDDEN_KEY_NAMES = new Set([
  "password",
  "passwd",
  "secret",
  "clientsecret",
  "token",
  "accesstoken",
  "refreshtoken",
  "apikey",
  "apisecret",
  "authorization",
  "privatekey",
  "credential",
  "credentials",
  "hmacsecret",
  "webhooksecret",
  "sessioncookie",
  "cookie",
  "pan",
  "cardnumber",
  "cardnum",
  "cardpan",
  "cvv",
  "cvc",
  "cvv2",
  "securitycode",
  "cardexpiry",
  "cardexpiration",
  "cardholder",
  "cardholdername",
  "trackdata",
]);

/**
 * Há chave de segredo ou de cartão em algum nível do valor? (mesma regra
 * do CHECK payment_jsonb_has_forbidden_keys da 0015; secret_ref e flags
 * como credentials_configured não são barrados.)
 */
export function hasForbiddenPaymentKeys(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasForbiddenPaymentKeys);
  if (value && typeof value === "object") {
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
      if (FORBIDDEN_KEY_NAMES.has(normalized)) return true;
      if (hasForbiddenPaymentKeys(inner)) return true;
    }
  }
  return false;
}

const httpsUrl = z
  .string()
  .trim()
  .max(2000)
  .url("URL inválida.")
  .refine((url) => url.startsWith("https://"), "URL deve ser https.");

/** Configuração NÃO secreta do provedor; credencial vive fora (secret_ref). */
export const paymentProviderConfigJsonSchema = z
  .object({
    success_url: httpsUrl.optional(),
    cancel_url: httpsUrl.optional(),
    webhook_url: httpsUrl.optional(),
    pix_expiration_minutes: z.number().int().min(1).max(10080).optional(),
    statement_descriptor: z.string().trim().min(1).max(22).optional(),
    notes: z.string().trim().max(500).optional(),
  })
  .strict();

export const savePaymentProviderConfigSchema = z
  .object({
    id: uuid.optional(),
    store_id: storeId,
    provider: paymentProviderSlugSchema.nullable().optional(),
    display_name: z.string().trim().min(2).max(120).nullable().optional(),
    environment: z.enum(PAYMENT_PROVIDER_ENVIRONMENTS).default("sandbox"),
    enabled: z.boolean().default(false),
    secret_ref: paymentSecretRefSchema.nullable().optional(),
    webhook_secret_ref: paymentSecretRefSchema.nullable().optional(),
    config: paymentProviderConfigJsonSchema.optional(),
    credentials_configured: z.boolean().default(false),
    homologated_at: z
      .string()
      .datetime({ offset: true })
      .refine((value) => new Date(value).getTime() <= Date.now(), {
        message: "Homologação não pode ser no futuro.",
      })
      .nullable()
      .optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (!value.provider) {
      if (value.enabled) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["enabled"],
          message: "Sem provedor a integração fica desativada.",
        });
      }
      if (value.secret_ref || value.webhook_secret_ref || value.credentials_configured) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["provider"],
          message: "Sem provedor não há referência de segredo nem credencial.",
        });
      }
      return;
    }
    if (value.credentials_configured && !value.secret_ref) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["secret_ref"],
        message: "Credencial configurada exige secret_ref (só o nome).",
      });
    }
    if (value.enabled) {
      if (!value.secret_ref || !value.credentials_configured) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["enabled"],
          message: "Ligar exige secret_ref e credencial configurada.",
        });
      }
      if (value.environment === "production" && !value.homologated_at) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["homologated_at"],
          message: "Produção exige homologação registrada antes de ligar.",
        });
      }
    }
  });
export type SavePaymentProviderConfig = z.infer<typeof savePaymentProviderConfigSchema>;

export const savePaymentMethodConfigSchema = z
  .object({
    store_id: storeId,
    method: z.enum(PAYMENT_METHODS),
    label: z.string().trim().min(2).max(80),
    enabled: z.boolean(),
    sort_order: z.number().int().min(0).max(10000).default(0),
  })
  .strict()
  .transform((value) => ({ ...value, channel: paymentChannelForMethod(value.method) }));
export type SavePaymentMethodConfig = z.infer<typeof savePaymentMethodConfigSchema>;

/**
 * Criação de cobrança pelo servidor (service_role). O valor vem do
 * pedido recalculado no servidor, nunca do navegador; net_cents, se
 * enviado, tem que fechar amount - fee.
 */
export const createPaymentTransactionSchema = z
  .object({
    order_id: uuid,
    store_id: storeId,
    provider_config_id: uuid.nullable().optional(),
    method: z.enum(PAYMENT_METHODS),
    amount_cents: positiveCents,
    fee_cents: cents.default(0),
    net_cents: cents.optional(),
    refunded_cents: cents.default(0),
    provider: paymentProviderSlugSchema.nullable().optional(),
    provider_charge_id: z.string().trim().min(1).max(200).nullable().optional(),
    idempotency_key: idempotencyKey,
    pix_qr_payload: z.string().trim().min(1).max(2000).nullable().optional(),
    pix_copy_paste: z.string().trim().min(1).max(2000).nullable().optional(),
    pix_expires_at: z.string().datetime({ offset: true }).nullable().optional(),
    hosted_checkout_url: httpsUrl.nullable().optional(),
    change_for_cents: cents.nullable().optional(),
    sandbox: z.boolean().default(true),
  })
  .strict()
  .superRefine((value, ctx) => {
    const online = isOnlinePaymentMethod(value.method);
    if (value.fee_cents > value.amount_cents) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["fee_cents"],
        message: "Taxa não pode passar do valor.",
      });
    }
    if (value.net_cents !== undefined && value.net_cents !== value.amount_cents - value.fee_cents) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["net_cents"],
        message: "Líquido deve ser valor menos taxa.",
      });
    }
    if (value.refunded_cents > value.amount_cents) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["refunded_cents"],
        message: "Estornado não pode passar do valor.",
      });
    }
    if (online && !value.provider) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["provider"],
        message: "Pagamento online exige provedor.",
      });
    }
    if (!online) {
      if (value.provider || value.provider_charge_id || value.provider_config_id) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["provider"],
          message: "Pagamento presencial não tem provedor.",
        });
      }
      if (value.sandbox) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["sandbox"],
          message: "Pagamento presencial nunca é sandbox.",
        });
      }
      if (value.hosted_checkout_url) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["hosted_checkout_url"],
          message: "Checkout hospedado é só do online.",
        });
      }
    }
    if (
      value.method !== "pix_online" &&
      (value.pix_qr_payload || value.pix_copy_paste || value.pix_expires_at)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["pix_qr_payload"],
        message: "QR Pix é só do Pix online.",
      });
    }
    if (value.change_for_cents != null) {
      if (value.method !== "cash") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["change_for_cents"],
          message: "Troco é só do dinheiro.",
        });
      } else if (value.change_for_cents < value.amount_cents) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["change_for_cents"],
          message: "Troco para valor menor que o total.",
        });
      }
    }
  })
  .transform((value) => ({
    ...value,
    channel: paymentChannelForMethod(value.method),
    net_cents: value.amount_cents - value.fee_cents,
  }));
export type CreatePaymentTransaction = z.infer<typeof createPaymentTransactionSchema>;

/**
 * Webhook já normalizado pelo servidor: assinatura verificada fora do
 * banco (entra só o veredito), payload bruto nunca entra — só o
 * SHA-256 e a versão sanitizada sem segredo/cartão.
 * refund_amount_cents é o total ACUMULADO estornado.
 */
export const recordPaymentEventSchema = z
  .object({
    provider: paymentProviderSlugSchema,
    provider_event_id: z.string().trim().min(1).max(200),
    event_type: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9_.-]{0,119}$/, "Tipo de evento inválido."),
    provider_charge_id: z.string().trim().min(1).max(200).nullable().optional(),
    signature_valid: z.boolean(),
    payload_hash: z
      .string()
      .trim()
      .regex(/^[0-9a-f]{64}$/, "Hash do payload deve ser SHA-256 em hex."),
    sanitized_payload: z
      .record(z.string(), z.unknown())
      .default({})
      .refine((value) => !hasForbiddenPaymentKeys(value), {
        message: "Payload sanitizado não pode conter segredo nem dado de cartão.",
      }),
    reported_status: z.enum(PAYMENT_TRANSACTION_STATUSES).nullable().optional(),
    amount_cents: cents.nullable().optional(),
    fee_cents: cents.nullable().optional(),
    provider_refund_id: z.string().trim().min(1).max(200).nullable().optional(),
    refund_amount_cents: cents.nullable().optional(),
    occurred_at: z.string().datetime({ offset: true }).nullable().optional(),
  })
  .strict();
export type RecordPaymentEvent = z.infer<typeof recordPaymentEventSchema>;

/**
 * Confirmação manual presencial (entrega/retirada). O valor da
 * transação é o total do pedido no banco; recebido/troco só validam o
 * dinheiro. Método online não é confirmável manualmente.
 */
export const manualConfirmPresencialSchema = z
  .object({
    order_id: uuid,
    actor_id: uuid,
    method: z.enum(PRESENCIAL_PAYMENT_METHODS),
    idempotency_key: idempotencyKey,
    received_amount_cents: cents.nullable().optional(),
    change_for_cents: cents.nullable().optional(),
    note,
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.change_for_cents != null && value.method !== "cash") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["change_for_cents"],
        message: "Troco é só do dinheiro.",
      });
    }
    if (
      value.received_amount_cents != null &&
      value.change_for_cents != null &&
      value.received_amount_cents !== value.change_for_cents
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["change_for_cents"],
        message: "Valor recebido e troco para devem ser o mesmo valor.",
      });
    }
  });
export type ManualConfirmPresencial = z.infer<typeof manualConfirmPresencialSchema>;

export const requestRefundSchema = z
  .object({
    transaction_id: uuid,
    actor_id: uuid,
    amount_cents: positiveCents,
    reason: z.enum(PAYMENT_REFUND_REASONS),
    idempotency_key: idempotencyKey,
    note,
  })
  .strict();
export type RequestRefund = z.infer<typeof requestRefundSchema>;

export const listPaymentTransactionsSchema = z
  .object({
    status: z.enum(PAYMENT_TRANSACTION_STATUSES).optional(),
    method: z.enum(PAYMENT_METHODS).optional(),
    channel: z.enum(PAYMENT_CHANNELS).optional(),
    provider: paymentProviderSlugSchema.optional(),
    order_id: uuid.optional(),
    sandbox: z.boolean().optional(),
    limit: z.number().int().min(1).max(500).default(100),
    offset: z.number().int().min(0).max(100000).default(0),
  })
  .strict();
export type ListPaymentTransactions = z.infer<typeof listPaymentTransactionsSchema>;

export const listReconciliationEntriesSchema = z
  .object({
    status: z.enum(RECONCILIATION_STATUSES).optional(),
    entry_type: z.enum(RECONCILIATION_ENTRY_TYPES).optional(),
    provider: paymentProviderSlugSchema.optional(),
    order_id: uuid.optional(),
    limit: z.number().int().min(1).max(500).default(100),
    offset: z.number().int().min(0).max(100000).default(0),
  })
  .strict();
export type ListReconciliationEntries = z.infer<typeof listReconciliationEntriesSchema>;

export function isMissingPaymentMigrationError(
  error: { code?: string; message?: string } | null | undefined,
): boolean {
  if (!error) return false;
  if (["42P01", "42883", "PGRST202", "PGRST205"].includes(error.code ?? "")) return true;
  const message = (error.message ?? "").toLowerCase();
  return (
    message.includes("does not exist") ||
    message.includes("could not find the table") ||
    message.includes("could not find the function") ||
    message.includes("schema cache")
  );
}
