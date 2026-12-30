import { redactForLog } from "@/lib/security-core";
import { createServerFn } from "@tanstack/react-start";
import { assertPermission } from "@/lib/rbac-server";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, Json } from "@/integrations/supabase/types";
import { parseOrThrow } from "@/lib/admin-schemas";
import { z } from "zod";
import { presencialClosing } from "@/lib/ops-operation-core";

/**
 * Fase 24 — pagamentos e conciliação (server functions, só admin).
 *
 * Contrato de banco: migration 0015 (drizzle/migrations/
 * 0015_fase24_pagamentos_conciliacao.sql, ainda NÃO aplicada; aplicar
 * depois da 0014). Tabelas payment_provider_configs,
 * payment_methods_config, payment_transactions, payment_events (inbox
 * de webhook), payment_refunds, reconciliation_entries e
 * payment_audit_log; RPCs service_role manual_confirm_presencial
 * (_order_id, _actor_id, _method, _idempotency_key,
 * _received_amount_cents, _change_for_cents, _note) e request_refund
 * (_transaction_id, _actor_id, _amount_cents, _reason,
 * _idempotency_key, _note). Os tipos gerados ainda não conhecem essas
 * tabelas: acesso por tipos locais com cast controlado (LooseDb), como
 * em promo.functions.ts / integration.functions.ts.
 *
 * ESTADO REAL: nenhum provedor online está conectado. A configuração
 * nasce provider NULL / enabled=false / sem credencial, e nenhuma
 * função aqui chama Mercado Pago, Asaas ou qualquer provedor, nem marca
 * pagamento online como pago. Habilitar método online no painel grava
 * a preferência em payment_methods_config, mas ele continua bloqueado
 * (blocked_online_methods) até conectar e homologar um provedor — o
 * checkout nunca deve oferecer método online só porque está marcado.
 * O que funciona de verdade (com a 0015 aplicada) é o presencial:
 * confirmação manual na entrega/retirada via RPC auditada.
 *
 * Reembolso: requestRefund só REGISTRA a solicitação via RPC. Online
 * fica `requested` e nada é estornado (executed=false, dito na
 * resposta); presencial registra a devolução já feita pelo admin fora
 * do sistema (a RPC marca succeeded) — solicitar nunca finge estorno
 * de provedor que não existe.
 *
 * Honestidade de estado: sem a migration 0015, TODA função falha com
 * PAYMENT_MIGRATION_MESSAGE. Nada é simulado, nenhum total é inventado.
 *
 * Permissões: requireSupabaseAuth + has_role(admin) no servidor em
 * toda função. Leitura roda como o admin (RLS has_role). Escrita é só
 * RPC SECURITY DEFINER ou service_role (regra da 0015: ninguém escreve
 * direto via PostgREST), então confirmação/reembolso/configuração
 * chamam a RPC ou o cliente service role DEPOIS de validar o admin —
 * nunca a partir do navegador. Dinheiro sempre em centavos inteiros.
 * Segredo nunca passa por aqui: só o NOME da referência (`secret_ref`);
 * o valor vive no cofre/variável de ambiente do servidor. Sem provedor
 * selecionado, a 0015 nem aceita gravar secret_ref — a função recusa
 * com essa explicação em vez de fingir que cadastrou credencial.
 */

type Db = SupabaseClient<Database>;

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
  select(columns?: string, options?: { count?: "exact" }): LooseQuery<T>;
  insert(rows: Record<string, Json> | Record<string, Json>[]): LooseQuery<T>;
  update(patch: Record<string, Json>): LooseQuery<T>;
  eq(column: string, value: unknown): LooseQuery<T>;
  in(column: string, values: unknown[]): LooseQuery<T>;
  gte(column: string, value: unknown): LooseQuery<T>;
  lte(column: string, value: unknown): LooseQuery<T>;
  order(column: string, options?: { ascending?: boolean; nullsFirst?: boolean }): LooseQuery<T>;
  range(from: number, to: number): LooseQuery<T>;
  limit(count: number): LooseQuery<T>;
  maybeSingle(): PromiseLike<LooseResult<T>>;
  single(): PromiseLike<LooseResult<T>>;
}
interface LooseDb {
  from<T = unknown>(table: string): LooseQuery<T>;
  rpc(fn: string, args?: Record<string, Json>): PromiseLike<LooseResult>;
}

const loose = (db: unknown): LooseDb => db as LooseDb;

/** Cliente service role, só depois da permissão granular (escrita da 0015). */
async function adminDb(): Promise<LooseDb> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  return loose(supabaseAdmin);
}

// ---------------------------------------------------------------------------
// Constantes do contrato (espelham os CHECKs da migration 0015)
// ---------------------------------------------------------------------------

export const PAYMENT_MIGRATION_MESSAGE =
  "O módulo de pagamentos e conciliação requer a migration 0015 (ainda não aplicada neste ambiente). Pagamentos online seguem desativados; o pagamento presencial continua como na Fase 23.";

export const PAYMENT_PROVIDER_DISABLED_MESSAGE =
  "Pagamentos online desativados: nenhum provedor (Mercado Pago, Asaas ou outro) está conectado ou homologado nesta loja. Nenhuma cobrança online foi criada ou executada.";

/** Métodos online: preferência configurável, mas bloqueados sem provedor. */
export const ONLINE_PAYMENT_METHODS = ["pix_online", "card_online"] as const;
/** Métodos presenciais (entrega/retirada): confirmação manual do admin. */
export const PRESENCIAL_PAYMENT_METHODS = ["cash", "card_on_delivery", "pix"] as const;
export const PAYMENT_METHODS_ALL = [
  ...PRESENCIAL_PAYMENT_METHODS,
  ...ONLINE_PAYMENT_METHODS,
] as const;
export type PaymentMethodId = (typeof PAYMENT_METHODS_ALL)[number];

export const PAYMENT_METHOD_LABELS: Record<PaymentMethodId, string> = {
  cash: "Dinheiro",
  card_on_delivery: "Cartão na entrega/retirada",
  pix: "Pix na entrega/retirada",
  pix_online: "Pix online",
  card_online: "Cartão online",
};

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

export const PAYMENT_REFUND_STATUSES = [
  "requested",
  "processing",
  "succeeded",
  "failed",
  "cancelled",
] as const;

export const PAYMENT_REFUND_REASONS = [
  "customer_request",
  "order_cancelled",
  "duplicate_charge",
  "amount_error",
  "product_issue",
  "other",
] as const;
export type PaymentRefundReason = (typeof PAYMENT_REFUND_REASONS)[number];

export const RECONCILIATION_STATUSES = ["matched", "divergent", "resolved", "ignored"] as const;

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

/** Migration 0015 ausente? (tabela/função inexistente ou cache do PostgREST) */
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

// ---------------------------------------------------------------------------
// Tipos locais das tabelas da 0015
// ---------------------------------------------------------------------------

export interface PaymentTransactionRow {
  id: string;
  order_id: string;
  store_id: string | null;
  provider_config_id: string | null;
  method: PaymentMethodId | string;
  channel: "presencial" | "online" | string;
  status: PaymentTransactionStatus | string;
  currency: string;
  amount_cents: number;
  fee_cents: number;
  net_cents: number;
  refunded_cents: number;
  provider: string | null;
  provider_charge_id: string | null;
  idempotency_key: string;
  pix_expires_at: string | null;
  change_for_cents: number | null;
  sandbox: boolean;
  failure_code: string | null;
  metadata: Json;
  authorized_at: string | null;
  paid_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface PaymentProviderConfigRow {
  id: string;
  store_id: string | null;
  /** NULL = nenhum provedor selecionado (estado desta fase). */
  provider: string | null;
  display_name: string | null;
  environment: string;
  enabled: boolean;
  /** Só o NOME da referência do segredo no servidor, nunca o valor. */
  secret_ref: string | null;
  webhook_secret_ref: string | null;
  credentials_configured: boolean;
  homologated_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  updated_by: string | null;
}

export interface PaymentMethodConfigRow {
  id: string;
  store_id: string | null;
  method: PaymentMethodId | string;
  channel: "presencial" | "online" | string;
  label: string;
  enabled: boolean;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

/** Linha de payment_audit_log normalizada para o painel. */
export interface PaymentEventRow {
  id: string;
  transaction_id: string | null;
  order_id: string | null;
  event_type: string;
  source: string;
  actor_id: string | null;
  amount_cents: number | null;
  payload: Json;
  created_at: string;
}

export interface PaymentRefundRow {
  id: string;
  transaction_id: string;
  order_id: string;
  provider: string | null;
  provider_refund_id: string | null;
  amount_cents: number;
  reason: PaymentRefundReason | string;
  note: string | null;
  status: string;
  sandbox: boolean;
  requested_by: string | null;
  requested_at: string;
  processed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ReconciliationEntryRow {
  id: string;
  store_id: string | null;
  provider: string | null;
  transaction_id: string | null;
  order_id: string | null;
  provider_charge_id: string | null;
  entry_type: string;
  status: string;
  expected_amount_cents: number | null;
  reported_amount_cents: number | null;
  difference_cents: number | null;
  expected_status: string | null;
  reported_status: string | null;
  settlement_date: string | null;
  resolution_note: string | null;
  created_at: string;
  updated_at: string;
}

// ---------------------------------------------------------------------------
// Schemas de entrada (.strict(): campo desconhecido é erro, como nas
// fases 21/22 — aqui um campo ignorado poderia ser um método que o
// operador achou que habilitou, ou um valor de segredo colado por engano)
// ---------------------------------------------------------------------------

const uuid = z.string().uuid("Identificador inválido.");
const storeId = z.string().uuid("Loja inválida.").nullable().optional();
const isoDateTime = z
  .string()
  .trim()
  .refine((v) => !Number.isNaN(Date.parse(v)), "Data/hora inválida (use ISO 8601).");
const cents = z.number().int("Valor deve ser em centavos inteiros.").min(0).max(100_000_000);
const idempotencyKey = z
  .string()
  .trim()
  .min(8, "Chave de idempotência muito curta.")
  .max(200)
  .optional();
/**
 * Nome de referência de segredo: nome de variável de ambiente
 * (MAIÚSCULAS, dígitos e _). Valor de chave/token não passa neste
 * formato — se colarem o segredo, o erro orienta a guardar só o nome.
 */
const secretRef = z
  .string()
  .trim()
  .max(128)
  .regex(
    /^[A-Z][A-Z0-9_]{2,127}$/,
    "Informe só o NOME da referência do segredo no servidor (ex.: PAYMENT_PROVIDER_API_KEY), nunca o valor da chave.",
  )
  .nullable()
  .optional();

const period = {
  from: isoDateTime.optional(),
  to: isoDateTime.optional(),
};
const periodRefine = (v: { from?: string | undefined; to?: string | undefined }) =>
  !v.from || !v.to || Date.parse(v.from) <= Date.parse(v.to);
const periodMessage = { message: "Período inválido: início depois do fim." };

export const listTransactionsSchema = z
  .object({
    store_id: storeId,
    status: z.enum(PAYMENT_TRANSACTION_STATUSES).optional(),
    method: z.enum(PAYMENT_METHODS_ALL).optional(),
    only_pending: z.boolean().optional(),
    ...period,
    limit: z.number().int().min(1).max(200).optional().default(50),
    offset: z.number().int().min(0).optional().default(0),
  })
  .strict()
  .refine(periodRefine, periodMessage)
  .default({});
export type ListTransactionsInput = z.input<typeof listTransactionsSchema>;

export const getPaymentConfigSchema = z.object({ store_id: storeId }).strict().default({});
export type GetPaymentConfigInput = z.input<typeof getPaymentConfigSchema>;

export const updatePaymentConfigSchema = z
  .object({
    store_id: storeId,
    enabled_methods: z
      .array(z.enum(PAYMENT_METHODS_ALL))
      .max(PAYMENT_METHODS_ALL.length)
      .refine((v) => new Set(v).size === v.length, "Método repetido na lista."),
    secret_ref: secretRef,
    webhook_secret_ref: secretRef,
  })
  .strict();
export type UpdatePaymentConfigInput = z.input<typeof updatePaymentConfigSchema>;

export const manualConfirmPresencialSchema = z
  .object({
    /** Transação pendente já registrada (painel) OU pedido + método. */
    transaction_id: uuid.optional(),
    order_id: uuid.optional(),
    method: z.enum(PRESENCIAL_PAYMENT_METHODS).optional(),
    /** Dinheiro: valor recebido/troco só validam, não definem o total. */
    received_amount_cents: cents.optional(),
    change_for_cents: cents.optional(),
    note: z.string().trim().max(500).optional(),
    idempotency_key: idempotencyKey,
  })
  .strict()
  .refine((v) => Boolean(v.transaction_id) || Boolean(v.order_id), {
    message: "Informe a transação ou o pedido a confirmar.",
  })
  .refine((v) => !v.order_id || v.transaction_id || Boolean(v.method), {
    message: "Informe o método presencial (cash, card_on_delivery ou pix).",
  });
export type ManualConfirmPresencialInput = z.input<typeof manualConfirmPresencialSchema>;

export const requestRefundSchema = z
  .object({
    transaction_id: uuid,
    amount_cents: cents.min(1, "Valor do reembolso deve ser maior que zero (centavos)."),
    reason: z.enum(PAYMENT_REFUND_REASONS),
    note: z.string().trim().max(500).optional(),
    idempotency_key: idempotencyKey,
  })
  .strict();
export type RequestRefundInput = z.input<typeof requestRefundSchema>;

export const listRefundsSchema = z
  .object({
    status: z.enum(PAYMENT_REFUND_STATUSES).optional(),
    transaction_id: uuid.optional(),
    ...period,
    limit: z.number().int().min(1).max(200).optional().default(50),
    offset: z.number().int().min(0).optional().default(0),
  })
  .strict()
  .refine(periodRefine, periodMessage)
  .default({});
export type ListRefundsInput = z.input<typeof listRefundsSchema>;

export const listPaymentEventsSchema = z
  .object({
    transaction_id: uuid.optional(),
    event_type: z.string().trim().min(1).max(120).optional(),
    limit: z.number().int().min(1).max(200).optional().default(50),
    offset: z.number().int().min(0).optional().default(0),
  })
  .strict()
  .default({});
export type ListPaymentEventsInput = z.input<typeof listPaymentEventsSchema>;

export const reconciliationReportSchema = z
  .object({
    store_id: storeId,
    status: z.enum(RECONCILIATION_STATUSES).optional(),
    entry_type: z.enum(RECONCILIATION_ENTRY_TYPES).optional(),
    ...period,
    limit: z.number().int().min(1).max(500).optional().default(100),
    offset: z.number().int().min(0).optional().default(0),
  })
  .strict()
  .refine(periodRefine, periodMessage)
  .default({});
export type ReconciliationReportInput = z.input<typeof reconciliationReportSchema>;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function dbFail(where: string, error: DbError, userMessage: string): never {
  console.error(`[payment] ${where}`, error.code ?? "", redactForLog(error.message ?? ""));
  if (isMissingPaymentMigrationError(error)) throw new Error(PAYMENT_MIGRATION_MESSAGE);
  if (error.code === "23505") {
    throw new Error("Registro duplicado: esta operação já foi registrada (idempotência).");
  }
  if (error.code === "23503") {
    throw new Error("Referência inválida: confira loja, pedido ou transação.");
  }
  if (error.code === "23514") {
    throw new Error("Combinação inválida para esta operação de pagamento. Confira os campos.");
  }
  throw new Error(userMessage);
}

/** RPC da 0015 devolve jsonb {ok, error?}: ok=false vira erro claro. */
function rpcResultOrThrow(where: string, result: unknown, fallback: string): Record<string, Json> {
  const row = (result ?? {}) as Record<string, Json>;
  if (row["ok"] === true) return row;
  const code = typeof row["error"] === "string" ? row["error"] : "";
  console.error(`[payment] ${where}`, redactForLog(code));
  const messages: Record<string, string> = {
    forbidden: "Acesso restrito a administradores.",
    invalid_manual_confirmation:
      "Confirmação presencial inválida. Confira pedido, método e valores.",
    change_only_for_cash: "Troco só vale para pagamento em dinheiro.",
    invalid_refund: "Solicitação de reembolso inválida. Confira valor, motivo e observação.",
  };
  throw new Error(messages[code] ?? fallback);
}

const TRANSACTION_COLUMNS =
  "id, order_id, store_id, provider_config_id, method, channel, status, currency, " +
  "amount_cents, fee_cents, net_cents, refunded_cents, provider, provider_charge_id, " +
  "idempotency_key, pix_expires_at, change_for_cents, sandbox, failure_code, metadata, " +
  "authorized_at, paid_at, created_at, updated_at";
const PROVIDER_CONFIG_COLUMNS =
  "id, store_id, provider, display_name, environment, enabled, secret_ref, " +
  "webhook_secret_ref, credentials_configured, homologated_at, last_error, " +
  "created_at, updated_at, updated_by";
const METHOD_CONFIG_COLUMNS =
  "id, store_id, method, channel, label, enabled, sort_order, created_at, updated_at";
const AUDIT_COLUMNS =
  "id, actor_id, actor_type, action, entity_type, entity_id, order_id, transaction_id, " +
  "before_status, after_status, amount_cents, details, created_at";
const REFUND_COLUMNS =
  "id, transaction_id, order_id, provider, provider_refund_id, amount_cents, reason, " +
  "note, status, sandbox, requested_by, requested_at, processed_at, created_at, updated_at";
const RECONCILIATION_COLUMNS =
  "id, store_id, provider, transaction_id, order_id, provider_charge_id, entry_type, " +
  "status, expected_amount_cents, reported_amount_cents, difference_cents, " +
  "expected_status, reported_status, settlement_date, resolution_note, created_at, updated_at";

const isOnlineMethod = (method: string): boolean =>
  (ONLINE_PAYMENT_METHODS as readonly string[]).includes(method);
const isPresencialMethod = (method: string): boolean =>
  (PRESENCIAL_PAYMENT_METHODS as readonly string[]).includes(method);

async function loadTransaction(db: Db, id: string): Promise<PaymentTransactionRow> {
  const { data, error } = await loose(db)
    .from<PaymentTransactionRow>("payment_transactions")
    .select(TRANSACTION_COLUMNS)
    .eq("id", id)
    .maybeSingle();
  if (error) dbFail("loadTransaction", error, "Não foi possível carregar a transação.");
  if (!data) throw new Error("Transação de pagamento não encontrada.");
  return data;
}

async function loadProviderConfig(
  db: Db,
  storeIdValue: string | null | undefined,
): Promise<PaymentProviderConfigRow | null> {
  let q = loose(db)
    .from<PaymentProviderConfigRow[]>("payment_provider_configs")
    .select(PROVIDER_CONFIG_COLUMNS);
  if (storeIdValue) q = q.eq("store_id", storeIdValue);
  const { data, error } = await q.limit(50);
  if (error)
    dbFail("loadProviderConfig", error, "Não foi possível carregar a configuração de pagamentos.");
  const rows = data ?? [];
  if (storeIdValue) return rows[0] ?? null;
  // Sem loja informada: a configuração global (store_id NULL) vence.
  return rows.find((r) => r.store_id == null) ?? rows[0] ?? null;
}

async function loadMethodConfigs(
  db: Db,
  storeIdValue: string | null | undefined,
): Promise<PaymentMethodConfigRow[]> {
  let q = loose(db)
    .from<PaymentMethodConfigRow[]>("payment_methods_config")
    .select(METHOD_CONFIG_COLUMNS)
    .order("sort_order", { ascending: true });
  if (storeIdValue) q = q.eq("store_id", storeIdValue);
  const { data, error } = await q.limit(100);
  if (error)
    dbFail("loadMethodConfigs", error, "Não foi possível carregar os métodos de pagamento.");
  const rows = data ?? [];
  if (storeIdValue) return rows;
  const global = rows.filter((r) => r.store_id == null);
  return global.length ? global : rows;
}

/**
 * Visão honesta da configuração: método online marcado é só preferência
 * e volta em blocked_online_methods enquanto não houver provedor
 * selecionado, habilitado e com credencial configurada no servidor.
 */
function configView(
  providerRow: PaymentProviderConfigRow | null,
  methodRows: readonly PaymentMethodConfigRow[],
  storeIdValue: string | null | undefined,
) {
  const providerActive = Boolean(
    providerRow?.provider && providerRow.enabled && providerRow.credentials_configured,
  );
  const byMethod = new Map(methodRows.map((r) => [r.method, r]));
  const methods = PAYMENT_METHODS_ALL.map((method) => {
    const row = byMethod.get(method);
    return {
      method,
      channel: isOnlineMethod(method) ? ("online" as const) : ("presencial" as const),
      label: row?.label ?? PAYMENT_METHOD_LABELS[method],
      enabled: row?.enabled ?? false,
      configured: row != null,
    };
  });
  const enabled = methods.filter((m) => m.enabled).map((m) => m.method);
  return {
    configured: providerRow != null || methodRows.length > 0,
    id: providerRow?.id ?? null,
    store_id: providerRow?.store_id ?? storeIdValue ?? null,
    provider: providerRow?.provider ?? ("disabled" as const),
    provider_status: providerActive ? ("enabled" as const) : ("disabled" as const),
    provider_message: providerActive
      ? "Provedor habilitado nesta loja."
      : PAYMENT_PROVIDER_DISABLED_MESSAGE,
    environment: providerRow?.environment ?? "sandbox",
    secret_ref: providerRow?.secret_ref ?? null,
    webhook_secret_ref: providerRow?.webhook_secret_ref ?? null,
    credentials_configured: providerRow?.credentials_configured ?? false,
    homologated_at: providerRow?.homologated_at ?? null,
    methods,
    /** Preferência gravada (o que o operador marcou). */
    enabled_methods: enabled,
    /** O que de fato pode ser oferecido hoje. */
    effective_enabled_methods: enabled.filter((m) => isPresencialMethod(m) || providerActive),
    /** Marcados, mas bloqueados até conectar/homologar um provedor. */
    blocked_online_methods: providerActive ? [] : enabled.filter(isOnlineMethod),
    online_payments_enabled: providerActive,
    updated_at: providerRow?.updated_at ?? null,
  };
}
export type PaymentConfigView = ReturnType<typeof configView>;

/** Auditoria em payment_audit_log via service role; falha vira flag. */
async function recordAuditEvent(event: {
  actor_id: string;
  action: string;
  entity_type: string;
  entity_id: string | null;
  details: Record<string, Json>;
}): Promise<boolean> {
  const db = await adminDb();
  const { error } = await db.from("payment_audit_log").insert({
    actor_id: event.actor_id,
    actor_type: "admin",
    action: event.action,
    entity_type: event.entity_type,
    entity_id: event.entity_id,
    order_id: null,
    transaction_id: null,
    before_status: null,
    after_status: null,
    amount_cents: null,
    details: event.details,
  });
  if (error) {
    console.error("[payment] audit", error.code ?? "", redactForLog(error.message ?? ""));
    return false;
  }
  return true;
}

/**
 * Totais reais das transações do período (centavos). Bruto/taxas/líquido
 * somam só o que já entrou (paid/partially_refunded/refunded/disputed);
 * estornado sai à parte em refunded_cents. Sem transação = zeros reais.
 */
export function summarizeTransactions(rows: readonly PaymentTransactionRow[]) {
  const paidStatuses = new Set(["paid", "partially_refunded", "refunded", "disputed"]);
  const pending = rows.filter((r) => r.status === "pending" || r.status === "processing");
  const paid = rows.filter((r) => paidStatuses.has(r.status));
  return {
    total_count: rows.length,
    pending_count: pending.length,
    pending_cents: pending.reduce((a, r) => a + r.amount_cents, 0),
    paid_count: paid.length,
    gross_cents: paid.reduce((a, r) => a + r.amount_cents, 0),
    fee_cents: paid.reduce((a, r) => a + r.fee_cents, 0),
    net_cents: paid.reduce((a, r) => a + r.net_cents, 0),
    refunded_cents: rows.reduce((a, r) => a + r.refunded_cents, 0),
    failed_count: rows.filter((r) => r.status === "failed" || r.status === "expired").length,
    disputed_count: rows.filter((r) => r.status === "disputed").length,
    refunded_count: rows.filter((r) => r.status === "refunded" || r.status === "partially_refunded")
      .length,
    // Fechamento presencial por método (esperado na gaveta/maquininha,
    // troco entregue e pendentes) — mesma regra pura da tela.
    presencial_closing: presencialClosing(rows),
  };
}
export type PaymentTransactionsSummary = ReturnType<typeof summarizeTransactions>;

// ---------------------------------------------------------------------------
// Transações: lista filtrável + resumo do período
// ---------------------------------------------------------------------------

export const listTransactions = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: ListTransactionsInput) => parseOrThrow(listTransactionsSchema, d ?? {}))
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "payments.view");

    const applyPeriod = <T>(q: LooseQuery<T>): LooseQuery<T> => {
      let out = q;
      if (data.store_id) out = out.eq("store_id", data.store_id);
      if (data.from) out = out.gte("created_at", data.from);
      if (data.to) out = out.lte("created_at", data.to);
      return out;
    };

    let q = applyPeriod(
      loose(db)
        .from<PaymentTransactionRow[]>("payment_transactions")
        .select(TRANSACTION_COLUMNS, { count: "exact" })
        .order("created_at", { ascending: false }),
    );
    if (data.only_pending) q = q.in("status", ["pending", "processing"]);
    else if (data.status) q = q.eq("status", data.status);
    if (data.method) q = q.eq("method", data.method);
    const { data: rows, error, count } = await q.range(data.offset, data.offset + data.limit - 1);
    if (error) dbFail("listTransactions", error, "Não foi possível carregar as transações.");

    // Resumo respeita loja/período (não status/método) para os cartões do
    // painel não mudarem conforme o filtro da tabela. Teto de leitura
    // explícito: acima dele, summary_truncated avisa em vez de mentir.
    const SUMMARY_LIMIT = 10_000;
    const summaryQuery = await applyPeriod(
      loose(db).from<PaymentTransactionRow[]>("payment_transactions").select(TRANSACTION_COLUMNS),
    ).limit(SUMMARY_LIMIT + 1);
    if (summaryQuery.error) {
      dbFail(
        "listTransactionsSummary",
        summaryQuery.error,
        "Não foi possível resumir as transações.",
      );
    }
    const summaryRows = summaryQuery.data ?? [];
    return {
      items: rows ?? [],
      total: count ?? rows?.length ?? 0,
      summary: summarizeTransactions(summaryRows.slice(0, SUMMARY_LIMIT)),
      summary_truncated: summaryRows.length > SUMMARY_LIMIT,
    };
  });

// ---------------------------------------------------------------------------
// Configuração: métodos habilitados + nomes de referência de segredo.
// Provedor NÃO é selecionável nesta fase: a entrada nem aceita provider
// ou enabled (.strict()) e a gravação mantém provider NULL/enabled
// false. Escrita via service role depois de validar o admin (0015).
// ---------------------------------------------------------------------------

export const getPaymentConfig = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: GetPaymentConfigInput) => parseOrThrow(getPaymentConfigSchema, d ?? {}))
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "payments.view");
    const [providerRow, methodRows] = await Promise.all([
      loadProviderConfig(db, data.store_id),
      loadMethodConfigs(db, data.store_id),
    ]);
    return { config: configView(providerRow, methodRows, data.store_id) };
  });

export const updatePaymentConfig = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: UpdatePaymentConfigInput) => parseOrThrow(updatePaymentConfigSchema, d))
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "settings.administer");
    const [providerRow, methodRows] = await Promise.all([
      loadProviderConfig(db, data.store_id),
      loadMethodConfigs(db, data.store_id),
    ]);

    // Sem provedor selecionado, a 0015 proíbe gravar secret_ref (CHECK
    // payment_provider_configs_no_provider_shape): recusar explicando,
    // nunca fingir que a credencial foi cadastrada.
    const wantsSecretRef =
      (data.secret_ref != null && data.secret_ref !== providerRow?.secret_ref) ||
      (data.webhook_secret_ref != null &&
        data.webhook_secret_ref !== providerRow?.webhook_secret_ref);
    if (wantsSecretRef && !providerRow?.provider) {
      throw new Error(
        "Nenhum provedor está selecionado nesta loja, então ainda não é possível cadastrar a referência do segredo. A seleção e a homologação do provedor são etapa futura (ver docs/FASE24-PAGAMENTOS-CONCILIACAO.md); nada foi salvo.",
      );
    }

    const svc = await adminDb();
    const storeIdValue = data.store_id ?? providerRow?.store_id ?? null;

    // Métodos: uma linha por método/loja em payment_methods_config.
    const byMethod = new Map(methodRows.map((r) => [r.method, r]));
    for (const [index, method] of PAYMENT_METHODS_ALL.entries()) {
      const writeRow: Record<string, Json> = {
        store_id: storeIdValue,
        method,
        channel: isOnlineMethod(method) ? "online" : "presencial",
        label: byMethod.get(method)?.label ?? PAYMENT_METHOD_LABELS[method],
        enabled: data.enabled_methods.includes(method),
        sort_order: byMethod.get(method)?.sort_order ?? (index + 1) * 10,
      };
      const existing = byMethod.get(method);
      const { error } = existing
        ? await svc.from("payment_methods_config").update(writeRow).eq("id", existing.id)
        : await svc.from("payment_methods_config").insert(writeRow);
      if (error) {
        dbFail("updatePaymentMethods", error, "Não foi possível salvar os métodos de pagamento.");
      }
    }

    // Provedor: continua desativado. Só atualiza os nomes de referência
    // quando já existe provedor (etapa futura); nunca liga `enabled`.
    if (providerRow && (data.secret_ref !== undefined || data.webhook_secret_ref !== undefined)) {
      const { error } = await svc
        .from("payment_provider_configs")
        .update({
          secret_ref: data.secret_ref !== undefined ? data.secret_ref : providerRow.secret_ref,
          webhook_secret_ref:
            data.webhook_secret_ref !== undefined
              ? data.webhook_secret_ref
              : providerRow.webhook_secret_ref,
          updated_by: context.userId,
        })
        .eq("id", providerRow.id);
      if (error) {
        dbFail("updateProviderConfig", error, "Não foi possível salvar a referência do segredo.");
      }
    }

    const auditRecorded = await recordAuditEvent({
      actor_id: context.userId,
      action: "payment.config.updated",
      entity_type: "method_config",
      entity_id: providerRow?.id ?? null,
      details: {
        store_id: storeIdValue,
        enabled_methods: data.enabled_methods,
        provider: providerRow?.provider ?? null,
        online_payments_enabled: false,
      },
    });

    const [savedProvider, savedMethods] = await Promise.all([
      loadProviderConfig(db, data.store_id),
      loadMethodConfigs(db, data.store_id),
    ]);
    const view = configView(savedProvider, savedMethods, data.store_id);
    return {
      ok: true,
      config: view,
      audit_recorded: auditRecorded,
      message:
        view.blocked_online_methods.length > 0
          ? `Preferência salva. ${PAYMENT_PROVIDER_DISABLED_MESSAGE} Métodos online marcados (${view.blocked_online_methods.join(", ")}) continuam bloqueados e não aparecem para o cliente; só o presencial está ativo.`
          : "Configuração salva. Pagamentos online continuam desativados (sem provedor conectado).",
    };
  });

// ---------------------------------------------------------------------------
// Confirmação manual presencial (entrega/retirada) via RPC
// manual_confirm_presencial (service_role; a RPC revalida o admin,
// usa o total do PEDIDO e é idempotente). Online nunca é confirmado
// à mão — só por webhook do provedor, quando existir um.
// ---------------------------------------------------------------------------

export const manualConfirmPresencial = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: ManualConfirmPresencialInput) =>
    parseOrThrow(manualConfirmPresencialSchema, d),
  )
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "payments.approve");

    let orderId = data.order_id ?? null;
    let method: string | null = data.method ?? null;
    if (data.transaction_id) {
      const tx = await loadTransaction(db, data.transaction_id);
      if (!isPresencialMethod(tx.method)) {
        throw new Error(
          "Confirmação manual só vale para pagamento presencial (entrega/retirada). Pagamento online só é confirmado pelo provedor — e nenhum provedor está conectado.",
        );
      }
      if (tx.status !== "pending" && tx.status !== "processing") {
        throw new Error(
          `Transação não está pendente (status atual: ${tx.status}). Nada foi alterado.`,
        );
      }
      orderId = tx.order_id;
      method = tx.method;
    }
    if (!orderId || !method) {
      throw new Error("Informe a transação pendente ou o pedido com o método presencial.");
    }

    const svc = await adminDb();
    const { data: result, error } = await svc.rpc("manual_confirm_presencial", {
      _order_id: orderId,
      _actor_id: context.userId,
      _method: method,
      // Determinística por pedido+método: clique duplicado/retry reaproveita.
      _idempotency_key: data.idempotency_key ?? `manual-confirm:${orderId}:${method}`,
      _received_amount_cents: data.received_amount_cents ?? null,
      _change_for_cents: data.change_for_cents ?? null,
      _note: data.note ?? null,
    });
    if (error) {
      dbFail(
        "manualConfirmPresencial",
        error,
        "Não foi possível confirmar o pagamento presencial. Confira o pedido e tente de novo.",
      );
    }
    const rpc = rpcResultOrThrow(
      "manualConfirmPresencial",
      result,
      "Não foi possível confirmar o pagamento presencial. Confira o pedido e tente de novo.",
    );
    const transactionId = typeof rpc["transaction_id"] === "string" ? rpc["transaction_id"] : null;
    return {
      ok: true,
      transaction: transactionId ? await loadTransaction(db, transactionId) : null,
      rpc_result: rpc as Json,
      message: "Pagamento presencial confirmado manualmente pelo admin (registrado em auditoria).",
    };
  });

// ---------------------------------------------------------------------------
// Reembolso via RPC request_refund: registra a solicitação, NÃO executa
// provedor. Online fica `requested` (executed=false, dito na resposta);
// presencial registra a devolução já feita pelo admin (succeeded).
// ---------------------------------------------------------------------------

export const requestRefund = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: RequestRefundInput) => parseOrThrow(requestRefundSchema, d))
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "refunds.create");
    const tx = await loadTransaction(db, data.transaction_id);
    if (tx.status !== "paid" && tx.status !== "partially_refunded") {
      throw new Error(
        `Só transação paga pode ter reembolso solicitado (status atual: ${tx.status}). Nada foi registrado.`,
      );
    }
    if (data.amount_cents > tx.amount_cents - tx.refunded_cents) {
      throw new Error(
        "Valor do reembolso maior que o saldo ainda não estornado da transação. Nada foi registrado.",
      );
    }
    const svc = await adminDb();
    const { data: result, error } = await svc.rpc("request_refund", {
      _transaction_id: tx.id,
      _actor_id: context.userId,
      _amount_cents: data.amount_cents,
      _reason: data.reason,
      _idempotency_key: data.idempotency_key ?? `refund-request:${crypto.randomUUID()}`,
      _note: data.note ?? null,
    });
    if (error) {
      dbFail(
        "requestRefund",
        error,
        "Não foi possível registrar a solicitação de reembolso. Confira a transação e tente de novo.",
      );
    }
    const rpc = rpcResultOrThrow(
      "requestRefund",
      result,
      "Não foi possível registrar a solicitação de reembolso. Confira a transação e tente de novo.",
    );
    const presencial = isPresencialMethod(tx.method);
    return {
      ok: true,
      registered: true as const,
      // Presencial: devolução manual já feita, registrada pela RPC.
      // Online: nada executado — sem provedor, não há estorno.
      executed: presencial,
      provider_status: presencial ? ("presencial" as const) : ("disabled" as const),
      rpc_result: rpc as Json,
      message: presencial
        ? "Devolução presencial registrada (valor devolvido manualmente pelo admin, fora de provedor). Ficou registrada em auditoria."
        : "Solicitação de reembolso registrada, mas NÃO executada: nenhum provedor de pagamento está conectado nesta loja, então nenhum valor foi estornado ao cliente por este sistema. O estorno real exige conectar/homologar o provedor.",
    };
  });

export const listRefunds = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: ListRefundsInput) => parseOrThrow(listRefundsSchema, d ?? {}))
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "refunds.view");
    let q = loose(db)
      .from<PaymentRefundRow[]>("payment_refunds")
      .select(REFUND_COLUMNS, { count: "exact" })
      .order("created_at", { ascending: false });
    if (data.status) q = q.eq("status", data.status);
    if (data.transaction_id) q = q.eq("transaction_id", data.transaction_id);
    if (data.from) q = q.gte("created_at", data.from);
    if (data.to) q = q.lte("created_at", data.to);
    const { data: rows, error, count } = await q.range(data.offset, data.offset + data.limit - 1);
    if (error) dbFail("listRefunds", error, "Não foi possível carregar os reembolsos.");
    const items = rows ?? [];
    return {
      items,
      total: count ?? items.length,
      requested_cents: items
        .filter((r) => r.status === "requested" || r.status === "processing")
        .reduce((a, r) => a + r.amount_cents, 0),
      completed_cents: items
        .filter((r) => r.status === "succeeded")
        .reduce((a, r) => a + r.amount_cents, 0),
    };
  });

// ---------------------------------------------------------------------------
// Auditoria (payment_audit_log): leitura admin da trilha
// ---------------------------------------------------------------------------

interface AuditRow {
  id: string;
  actor_id: string | null;
  actor_type: string;
  action: string;
  entity_type: string;
  entity_id: string | null;
  order_id: string | null;
  transaction_id: string | null;
  amount_cents: number | null;
  details: Json;
  created_at: string;
}

export const listPaymentEvents = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: ListPaymentEventsInput) => parseOrThrow(listPaymentEventsSchema, d ?? {}))
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "payments.view");
    let q = loose(db)
      .from<AuditRow[]>("payment_audit_log")
      .select(AUDIT_COLUMNS, { count: "exact" })
      .order("created_at", { ascending: false });
    if (data.transaction_id) q = q.eq("transaction_id", data.transaction_id);
    if (data.event_type) q = q.eq("action", data.event_type);
    const { data: rows, error, count } = await q.range(data.offset, data.offset + data.limit - 1);
    if (error) dbFail("listPaymentEvents", error, "Não foi possível carregar a auditoria.");
    const items: PaymentEventRow[] = (rows ?? []).map((r) => ({
      id: r.id,
      transaction_id: r.transaction_id,
      order_id: r.order_id,
      event_type: r.action,
      source: r.actor_type,
      actor_id: r.actor_id,
      amount_cents: r.amount_cents,
      payload: r.details,
      created_at: r.created_at,
    }));
    return { items, total: count ?? items.length };
  });

// ---------------------------------------------------------------------------
// Conciliação: relatório + exportação CSV
// ---------------------------------------------------------------------------

export function summarizeReconciliation(rows: readonly ReconciliationEntryRow[]) {
  const sum = (pick: (r: ReconciliationEntryRow) => number | null) =>
    rows.reduce((a, r) => a + (pick(r) ?? 0), 0);
  return {
    total_count: rows.length,
    matched_count: rows.filter((r) => r.status === "matched").length,
    divergent_count: rows.filter((r) => r.status === "divergent").length,
    resolved_count: rows.filter((r) => r.status === "resolved" || r.status === "ignored").length,
    expected_cents: sum((r) => r.expected_amount_cents),
    reported_cents: sum((r) => r.reported_amount_cents),
    difference_cents: sum((r) => r.difference_cents),
  };
}
export type ReconciliationSummary = ReturnType<typeof summarizeReconciliation>;

async function loadReconciliation(
  db: Db,
  data: z.output<typeof reconciliationReportSchema>,
  limit: number,
  offset: number,
) {
  let q = loose(db)
    .from<ReconciliationEntryRow[]>("reconciliation_entries")
    .select(RECONCILIATION_COLUMNS, { count: "exact" })
    .order("created_at", { ascending: false });
  if (data.store_id) q = q.eq("store_id", data.store_id);
  if (data.status) q = q.eq("status", data.status);
  if (data.entry_type) q = q.eq("entry_type", data.entry_type);
  if (data.from) q = q.gte("created_at", data.from);
  if (data.to) q = q.lte("created_at", data.to);
  const { data: rows, error, count } = await q.range(offset, offset + limit - 1);
  if (error) dbFail("reconciliation", error, "Não foi possível carregar a conciliação.");
  return { items: rows ?? [], total: count ?? rows?.length ?? 0 };
}

export const getReconciliationReport = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: ReconciliationReportInput) =>
    parseOrThrow(reconciliationReportSchema, d ?? {}),
  )
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "payments.view");
    const page = await loadReconciliation(db, data, data.limit, data.offset);
    // Resumo do período inteiro (não só da página), com teto explícito.
    const SUMMARY_LIMIT = 10_000;
    const all = await loadReconciliation(db, data, SUMMARY_LIMIT + 1, 0);
    return {
      items: page.items,
      total: page.total,
      summary: summarizeReconciliation(all.items.slice(0, SUMMARY_LIMIT)),
      summary_truncated: all.items.length > SUMMARY_LIMIT,
    };
  });

const csvCell = (value: string | number | null | undefined): string => {
  const raw = value == null ? "" : String(value);
  const text = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw; // anti-fórmula (Fase 38)
  return /[",\n;]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

/**
 * CSV da conciliação (separador ;, valores em centavos inteiros com
 * coluna *_cents — sem arredondamento de exibição escondendo diferença).
 */
export function buildReconciliationCsv(rows: readonly ReconciliationEntryRow[]): string {
  const header = [
    "created_at",
    "settlement_date",
    "store_id",
    "order_id",
    "transaction_id",
    "provider",
    "provider_charge_id",
    "entry_type",
    "status",
    "expected_amount_cents",
    "reported_amount_cents",
    "difference_cents",
    "expected_status",
    "reported_status",
    "resolution_note",
  ].join(";");
  const lines = rows.map((r) =>
    [
      csvCell(r.created_at),
      csvCell(r.settlement_date),
      csvCell(r.store_id),
      csvCell(r.order_id),
      csvCell(r.transaction_id),
      csvCell(r.provider),
      csvCell(r.provider_charge_id),
      csvCell(r.entry_type),
      csvCell(r.status),
      csvCell(r.expected_amount_cents),
      csvCell(r.reported_amount_cents),
      csvCell(r.difference_cents),
      csvCell(r.expected_status),
      csvCell(r.reported_status),
      csvCell(r.resolution_note),
    ].join(";"),
  );
  return [header, ...lines].join("\n") + "\n";
}

export const exportReconciliationCsv = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: ReconciliationReportInput) =>
    parseOrThrow(reconciliationReportSchema, d ?? {}),
  )
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "payments.export");
    const EXPORT_LIMIT = 10_000;
    const { items, total } = await loadReconciliation(db, data, EXPORT_LIMIT + 1, 0);
    const exported = items.slice(0, EXPORT_LIMIT);
    const stamp = new Date().toISOString().slice(0, 10);
    const auditRecorded = await recordAuditEvent({
      actor_id: context.userId,
      action: "payment.reconciliation.exported",
      entity_type: "reconciliation",
      entity_id: null,
      details: {
        store_id: data.store_id ?? null,
        status: data.status ?? null,
        entry_type: data.entry_type ?? null,
        from: data.from ?? null,
        to: data.to ?? null,
        rows: exported.length,
        truncated: items.length > EXPORT_LIMIT,
      },
    });
    return {
      filename: `conciliacao-pagamentos-${stamp}.csv`,
      csv: buildReconciliationCsv(exported),
      rows: exported.length,
      total,
      truncated: items.length > EXPORT_LIMIT,
      audit_recorded: auditRecorded,
    };
  });

/** Aliases para a integração do /admin e do checkout (mesmas funções). */
export const listPaymentTransactions = listTransactions;
export const getReconciliation = getReconciliationReport;
