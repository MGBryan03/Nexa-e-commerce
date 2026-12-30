import { createServerFn } from "@tanstack/react-start";
import { redactForLog } from "@/lib/security-core";
import { z } from "zod";
import { assertPermission } from "@/lib/rbac-server";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, Json } from "@/integrations/supabase/types";
import { parseOrThrow } from "@/lib/admin-schemas";
import { ORDER_STATUSES, nextStatuses } from "@/lib/admin";
import { OPS_LABEL, legacyToOps, type OpsStatus } from "@/lib/order-ops-core";
import {
  assignOrderSchema,
  getOpsOrderSchema,
  listAssigneesSchema,
  listOpsOrdersSchema,
  saveInternalNoteSchema,
  transitionOpsOrderSchema,
  updatePickingSchema,
  type AssignOrderInput,
  type GetOpsOrderInput,
  type ListAssigneesInput,
  type ListOpsOrdersInput,
  type OpsPriority,
  type PickingStatus,
  type SaveInternalNoteInput,
  type SubstitutionStatus,
  type TransitionOpsOrderInput,
  type UpdatePickingInput,
} from "@/lib/order-ops-schemas";

/**
 * Fase 25 — operação de pedidos (server functions, só admin).
 *
 * requireSupabaseAuth + permissão granular orders.* no servidor
 * (admin legado/proprietário têm todas) e leitura/escrita sob RLS, sem
 * service role. RPCs de domínio ainda podem exigir has_role(admin).
 * Tabelas/colunas
 * da migration da Fase 25 ainda não estão nos tipos gerados: acesso por
 * tipos locais com cast controlado (LooseDb), como payment.functions.
 *
 * Contrato da migration 0016 (Fase 25):
 *   orders.operational_status/priority(low|normal|high)/assigned_to/
 *   ops_version, tabelas order_item_picking (item_id, picked_qty em
 *   unidades ou kg no peso, unavailable, department, stock_snapshot,
 *   version), order_substitutions, order_events e RPCs SECURITY
 *   DEFINER admin_transition_order(_order_id,_to,_expected_version,
 *   _reason), admin_update_picking, admin_assign_order,
 *   admin_request_substitution, admin_decide_substitution — escrita
 *   operacional é só via RPC (grants diretos revogados). Erros das
 *   RPCs são RAISE com código (ex.: ops_version_conflict), mapeados
 *   para PT em rpcFail. Nomes alternativos são tentados na leitura.
 *
 * Fallback honesto sem a migration: lista/detalhe leem o legado e mapeiam
 * legacyToOps (priority 'normal', responsável null,
 * ops_migration_applied=false). Transição sem a RPC só faz o update
 * legado seguro (orders.status, grant que o admin já tem) quando o
 * destino tem equivalente legado alcançável; estado operacional novo
 * sem RPC é erro explícito, nunca simulado. Separação/substituição/
 * atribuição sem as tabelas/colunas também falham com mensagem clara.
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
  upsert(
    rows: Record<string, Json> | Record<string, Json>[],
    options?: { onConflict?: string },
  ): LooseQuery<T>;
  delete(): LooseQuery<T>;
  eq(column: string, value: unknown): LooseQuery<T>;
  neq(column: string, value: unknown): LooseQuery<T>;
  in(column: string, values: unknown[]): LooseQuery<T>;
  gte(column: string, value: unknown): LooseQuery<T>;
  lte(column: string, value: unknown): LooseQuery<T>;
  or(filter: string): LooseQuery<T>;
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

export const OPS_MIGRATION_MESSAGE =
  "A operação de pedidos (separação, substituições, responsáveis e estados operacionais) requer a migration da Fase 25, ainda não aplicada neste ambiente. A lista abaixo mostra os pedidos legados mapeados; nada foi simulado.";

export const OPS_VERSION_CONFLICT_MESSAGE =
  "Conflito de versão: outra pessoa alterou este pedido agora. Recarregue o pedido antes de tentar de novo.";

/** Tabela/coluna/função inexistente (migration ausente ou cache PostgREST). */
export function isMissingOpsMigrationError(error: DbError | null | undefined): boolean {
  if (!error) return false;
  if (["42P01", "42703", "42883", "PGRST202", "PGRST204", "PGRST205"].includes(error.code ?? ""))
    return true;
  const message = (error.message ?? "").toLowerCase();
  return (
    message.includes("does not exist") ||
    message.includes("could not find the table") ||
    message.includes("could not find the function") ||
    message.includes("could not find the") ||
    message.includes("schema cache")
  );
}

function dbFail(where: string, error: DbError, userMessage: string): never {
  console.error(`[order-ops] ${where}`, error.code ?? "", redactForLog(error.message ?? ""));
  if (isMissingOpsMigrationError(error)) throw new Error(OPS_MIGRATION_MESSAGE);
  if (error.code === "23505") throw new Error("Registro duplicado para este pedido/item.");
  if (error.code === "23503")
    throw new Error("Referência inválida: confira pedido, item ou produto.");
  if (error.code === "23514")
    throw new Error("Combinação inválida para esta operação. Confira os campos.");
  if ((error.message ?? "").includes("Transição"))
    throw new Error("Essa mudança de status não é permitida a partir do estado atual.");
  throw new Error(userMessage);
}

/** Códigos RAISE das RPCs da 0016 -> mensagem PT (nunca vaza código cru). */
const RPC_ERROR_MESSAGES: Record<string, string> = {
  forbidden: "Acesso restrito a administradores.",
  order_not_found: "Pedido não encontrado.",
  substitution_not_found: "Substituição não encontrada.",
  order_item_not_found: "Item do pedido não encontrado.",
  picking_item_not_found: "Item de separação não encontrado. Recarregue o pedido.",
  ops_version_conflict: OPS_VERSION_CONFLICT_MESSAGE,
  picking_version_conflict: OPS_VERSION_CONFLICT_MESSAGE,
  invalid_operational_transition:
    "Essa mudança de status não é permitida a partir do estado atual.",
  cancellation_reason_required: "Informe o motivo do cancelamento.",
  payment_not_confirmed_requires_reason:
    "Pagamento não confirmado: informe o motivo para avançar mesmo assim.",
  substitution_unresolved: "Há substituição em aberto neste pedido.",
  picking_incomplete: "Separação incompleta: confira todos os itens antes de avançar.",
  weight_approval_pending: "Há peso separado aguardando aprovação do cliente.",
  ready_requires_packed: "O pedido precisa estar embalado antes de ficar pronto.",
  invalid_picking_update: "Dados de separação inválidos. Confira quantidade e notas.",
  picking_not_open: "A separação não está aberta neste estado do pedido.",
  picked_qty_exceeds_requested: "Quantidade separada maior que a solicitada.",
  unavailable_conflict: "Item indisponível não pode ter a quantidade completa separada.",
  ean_mismatch: "EAN bipado não confere com o item.",
  invalid_assignment: "Atribuição inválida. Confira responsável e prioridade.",
  assignee_not_admin: "O responsável precisa ser um administrador cadastrado.",
  order_terminal: "Pedido encerrado não recebe atribuição nova.",
  invalid_substitution_request: "Solicitação de substituição inválida. Confira os dados.",
  idempotency_conflict: "Esta solicitação já foi registrada para outro pedido/item.",
  substitution_not_open: "Substituições não estão abertas neste estado do pedido.",
  picking_not_assessed: "Avalie o item na separação (separado/indisponível) antes de substituir.",
  substitution_not_needed: "O item foi separado por completo; substituição não é necessária.",
  substitution_already_open: "Já existe uma substituição em aberto para este item.",
  substitute_not_allowed_for_remove_item: "O cliente pediu para remover o item, sem substituto.",
  substitute_required: "Escolha um produto substituto.",
  substitute_same_as_original: "O substituto precisa ser outro produto.",
  substitute_unavailable: "Produto substituto indisponível no catálogo.",
  substitute_variant_unavailable: "Variação do substituto indisponível.",
  substitute_not_equivalent: "Substituto não equivalente (categoria/modo de venda).",
  substitute_price_unavailable: "Preço do substituto indisponível.",
  substitute_out_of_stock: "Substituto sem estoque suficiente.",
  invalid_substitution_decision: "Decisão de substituição inválida.",
  substitution_already_decided: "Substituição já decidida. Recarregue o pedido.",
  decision_not_allowed_for_preference:
    "Essa decisão não é permitida para a preferência de substituição do cliente.",
  removal_requires_customer_preference:
    "Remover o item exige a preferência do cliente por remoção.",
  customer_approval_required:
    "Esta substituição exige aprovação do cliente antes de aplicar/remover.",
  approved_action_mismatch: "A ação aprovada pelo cliente não é esta.",
  price_diff_changed_requires_reapproval:
    "A diferença de preço mudou: o cliente precisa aprovar de novo.",
  financial_approval_required: "Diferença de preço exige aprovação financeira explícita.",
};

function rpcFail(where: string, error: DbError, fallback: string): never {
  console.error(`[order-ops] ${where}`, error.code ?? "", redactForLog(error.message ?? ""));
  if (isMissingOpsMigrationError(error)) throw new Error(OPS_MIGRATION_MESSAGE);
  const message = error.message ?? "";
  for (const [code, text] of Object.entries(RPC_ERROR_MESSAGES))
    if (message.includes(code)) throw new Error(text);
  if (message.includes("Transição"))
    throw new Error("Essa mudança de status não é permitida a partir do estado atual.");
  throw new Error(fallback);
}

/** Versão operacional atual (RPCs exigem _expected_version não-nulo). */
async function currentOpsVersion(db: Db, orderId: string): Promise<number | null> {
  const { data, error } = await loose(db)
    .from<Row>("orders")
    .select("ops_version")
    .eq("id", orderId)
    .maybeSingle();
  if (error || !data) return null;
  return num(data["ops_version"]);
}

// ---------------------------------------------------------------------------
// Tipos de saída (tolerantes: campos da Fase 25 podem vir null no fallback)
// ---------------------------------------------------------------------------

export interface OpsOrderListItem {
  id: string;
  order_number: string;
  customer_name: string;
  customer_phone: string;
  status: string; // legado (orders.status)
  operational_status: OpsStatus | string;
  operational_status_label: string;
  priority: OpsPriority | string;
  assignee_id: string | null;
  assignee_name: string | null;
  fulfillment_type: string | null; // null = 0014 ausente (legado: entrega)
  payment_method: string | null;
  payment_status: string | null; // null = 0015 ausente ou sem transação
  delivery_date: string | null;
  delivery_slot: string | null;
  total: number;
  items_count: number;
  items_quantity: number;
  ops_version: number | null;
  created_at: string;
  updated_at: string | null;
}

export interface OpsOrdersResult {
  items: OpsOrderListItem[];
  total: number;
  truncated: boolean;
  ops_migration_applied: boolean;
  fulfillment_migration_applied: boolean;
  payment_migration_applied: boolean;
}

export interface OpsOrderItemView {
  id: string;
  order_id: string;
  product_id: string;
  variant_id: string | null;
  product_name: string;
  product_brand: string | null;
  variant_name: string | null;
  quantity: number;
  unit_price: number;
  subtotal: number;
  sale_mode: string;
  estimated_grams: number | null;
  actual_grams: number | null;
  weight_approval_status: string | null;
  sku: string | null;
  ean: string | null;
  department: string | null; // products.category_name
  category_slug: string | null;
  stock: number | null;
  picking: {
    status: PickingStatus | string;
    picked_quantity: number | null;
    picked_grams: number | null;
    notes: string | null;
    updated_at: string | null;
    version: number | null;
    requested_quantity: number | null;
  } | null;
}

export interface OpsSubstitutionView {
  id: string;
  order_id: string;
  order_item_id: string;
  original_product_id: string | null;
  substitute_product_id: string | null;
  substitute_name: string | null;
  /** pending | approved | rejected | applied | removed (0016). */
  status: SubstitutionStatus | string;
  reason: string | null;
  created_at: string | null;
  decided_at: string | null;
  /** Preferência do cliente congelada na solicitação. */
  preference: string | null;
  /** O que foi aprovado: substitute | removal (null antes de aprovar). */
  approved_action: string | null;
  decision_source: string | null;
  /** Diferença de preço em centavos (substituto − original; remoção < 0). */
  price_diff_cents: number | null;
  requires_financial_approval: boolean;
  financial_approved_at: string | null;
  substitute_qty: number | null;
  original_qty: number | null;
}

export interface OpsPaymentView {
  id: string;
  method: string;
  status: string;
  amount_cents: number;
  refunded_cents: number;
  change_for_cents: number | null;
  paid_at: string | null;
  created_at: string | null;
}

export interface OpsCancellationRequestView {
  id: string;
  status: string; // pending | approved | rejected
  reason: string | null;
  request_source: string | null;
  decision_source: string | null;
  decision_reason: string | null;
  created_at: string | null;
  decided_at: string | null;
}

export interface OpsEventView {
  id: string;
  event_type: string;
  from_status: string | null;
  to_status: string | null;
  actor_id: string | null;
  note: string | null;
  created_at: string | null;
}

export interface OpsSuggestion {
  product_id: string;
  name: string;
  brand: string | null;
  price: number;
  stock: number | null;
  sku: string | null;
  ean: string | null;
  sale_mode: string;
}

export interface OpsOrderDetail {
  order: OpsOrderListItem & {
    delivery_address: string | null;
    delivery_instructions: string | null;
    substitution_preference: string | null;
    notes: string | null;
    subtotal: number;
    delivery_fee: number;
    discount: number;
    store_id: string | null;
  };
  items: OpsOrderItemView[];
  substitutions: OpsSubstitutionView[];
  /** Transações do pedido (0015), mais recentes primeiro. */
  payments: OpsPaymentView[];
  payments_available: boolean;
  /** Solicitações de cancelamento do cliente (0017). */
  cancellation_requests: OpsCancellationRequestView[];
  cancellation_requests_available: boolean;
  events: OpsEventView[];
  internal_note: string;
  /** Alternativas reais da mesma categoria, por item. */
  suggestions_by_item: Record<string, OpsSuggestion[]>;
  ops_migration_applied: boolean;
  picking_available: boolean;
  substitutions_available: boolean;
  events_available: boolean;
}

export interface OpsAssignee {
  id: string;
  name: string | null;
  phone: string | null;
}

// ---------------------------------------------------------------------------
// Leitura tolerante de orders (colunas novas podem não existir)
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

const BASE_ORDER_COLUMNS =
  "id, order_number, customer_name, customer_phone, delivery_address, delivery_date, delivery_slot, delivery_fee, discount, subtotal, total, status, payment_method, notes, store_id, created_at, updated_at";
const FULFILLMENT_COLUMNS = "fulfillment_type, delivery_instructions, substitution_preference";
const OPS_COLUMNS = "operational_status, ops_version, priority, assigned_to";
const OPS_COLUMNS_ALT = "operational_status, version, priority, assignee_id";

interface OrderColumnsProbe {
  columns: string;
  ops: boolean;
  fulfillment: boolean;
  versionColumn: "ops_version" | "version" | null;
  assigneeColumn: "assigned_to" | "assignee_id" | null;
}

/**
 * Descobre quais grupos de coluna existem tentando selects leves.
 * Ordem: completo → sem ops → sem fulfillment → base legada.
 */
async function probeOrderColumns(db: Db): Promise<OrderColumnsProbe> {
  const tries: OrderColumnsProbe[] = [
    {
      columns: `${BASE_ORDER_COLUMNS}, ${FULFILLMENT_COLUMNS}, ${OPS_COLUMNS}`,
      ops: true,
      fulfillment: true,
      versionColumn: "ops_version",
      assigneeColumn: "assigned_to",
    },
    {
      columns: `${BASE_ORDER_COLUMNS}, ${FULFILLMENT_COLUMNS}, ${OPS_COLUMNS_ALT}`,
      ops: true,
      fulfillment: true,
      versionColumn: "version",
      assigneeColumn: "assignee_id",
    },
    {
      columns: `${BASE_ORDER_COLUMNS}, ${FULFILLMENT_COLUMNS}`,
      ops: false,
      fulfillment: true,
      versionColumn: null,
      assigneeColumn: null,
    },
    {
      columns: `${BASE_ORDER_COLUMNS}, ${OPS_COLUMNS}`,
      ops: true,
      fulfillment: false,
      versionColumn: "ops_version",
      assigneeColumn: "assigned_to",
    },
    {
      columns: BASE_ORDER_COLUMNS,
      ops: false,
      fulfillment: false,
      versionColumn: null,
      assigneeColumn: null,
    },
  ];
  for (const probe of tries) {
    const { error } = await loose(db).from("orders").select(probe.columns).limit(1);
    if (!error) return probe;
    if (!isMissingOpsMigrationError(error))
      dbFail("probeOrderColumns", error, "Não foi possível carregar os pedidos.");
  }
  // Base legada também falhou por migration: devolve base e o select real
  // produz o erro honesto.
  return tries[tries.length - 1] as OrderColumnsProbe;
}

function opsStatusOf(row: Row, opsApplied: boolean): string {
  const stored = opsApplied ? str(row["operational_status"]) : null;
  if (stored) return stored;
  try {
    // legacyToOps devolve null p/ legado desconhecido: mantém o legado cru.
    return legacyToOps(str(row["status"])) ?? str(row["status"]) ?? "received";
  } catch {
    return str(row["status"]) ?? "received";
  }
}

function toListItem(
  row: Row,
  probe: OrderColumnsProbe,
  extra: {
    itemsCount: number;
    itemsQuantity: number;
    paymentStatus: string | null;
    assigneeName: string | null;
  },
): OpsOrderListItem {
  const operational = opsStatusOf(row, probe.ops);
  const assigneeId = probe.assigneeColumn ? str(row[probe.assigneeColumn]) : null;
  return {
    id: String(row["id"]),
    order_number: str(row["order_number"]) ?? String(row["id"]).slice(0, 8),
    customer_name: str(row["customer_name"]) ?? "",
    customer_phone: str(row["customer_phone"]) ?? "",
    status: str(row["status"]) ?? "",
    operational_status: operational,
    operational_status_label: (OPS_LABEL as Record<string, string>)[operational] ?? operational,
    priority: probe.ops ? (str(row["priority"]) ?? "normal") : "normal",
    assignee_id: assigneeId,
    assignee_name: assigneeId ? extra.assigneeName : null,
    fulfillment_type: probe.fulfillment ? str(row["fulfillment_type"]) : null,
    payment_method: str(row["payment_method"]),
    payment_status: extra.paymentStatus,
    delivery_date: str(row["delivery_date"]),
    delivery_slot: str(row["delivery_slot"]),
    total: num(row["total"]) ?? 0,
    items_count: extra.itemsCount,
    items_quantity: extra.itemsQuantity,
    ops_version: probe.versionColumn ? num(row[probe.versionColumn]) : null,
    created_at: str(row["created_at"]) ?? "",
    updated_at: str(row["updated_at"]),
  };
}

/** Última transação por pedido (0015); tabela ausente = flag false. */
async function latestPaymentStatus(
  db: Db,
  orderIds: string[],
): Promise<{ applied: boolean; byOrder: Map<string, string> }> {
  const byOrder = new Map<string, string>();
  if (!orderIds.length) {
    // Sem pedidos, ainda assim sonda a tabela para a flag ser honesta.
    const { error } = await loose(db).from("payment_transactions").select("id").limit(1);
    return { applied: !error, byOrder };
  }
  const { data, error } = await loose(db)
    .from<Row[]>("payment_transactions")
    .select("order_id, status, created_at")
    .in("order_id", orderIds)
    .order("created_at", { ascending: false })
    .limit(2000);
  if (error) {
    if (isMissingOpsMigrationError(error)) return { applied: false, byOrder };
    dbFail("latestPaymentStatus", error, "Não foi possível carregar o status financeiro.");
  }
  for (const row of data ?? []) {
    const orderId = str(row["order_id"]);
    const status = str(row["status"]);
    if (orderId && status && !byOrder.has(orderId)) byOrder.set(orderId, status);
  }
  return { applied: true, byOrder };
}

async function assigneeNames(db: Db, ids: string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return names;
  const { data, error } = await loose(db)
    .from<Row[]>("profiles")
    .select("id, full_name")
    .in("id", unique);
  if (error) return names; // nome é cosmético; id continua válido
  for (const row of data ?? []) {
    const id = str(row["id"]);
    const name = str(row["full_name"]);
    if (id && name) names.set(id, name);
  }
  return names;
}

// ---------------------------------------------------------------------------
// Lista
// ---------------------------------------------------------------------------

const LIST_FETCH_CAP = 500;

export const listOpsOrders = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: ListOpsOrdersInput) => parseOrThrow(listOpsOrdersSchema, d ?? {}))
  .handler(async ({ data, context }): Promise<OpsOrdersResult> => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "orders.view");
    const probe = await probeOrderColumns(db);

    let q = loose(db)
      .from<Row[]>("orders")
      .select(probe.columns)
      .order("created_at", { ascending: false })
      .limit(LIST_FETCH_CAP);
    if (data.store_id) q = q.eq("store_id", data.store_id);
    if (data.legacy_status) q = q.eq("status", data.legacy_status);
    if (data.payment_method) q = q.eq("payment_method", data.payment_method);
    if (data.from)
      q = q.gte("created_at", data.from.length === 10 ? `${data.from}T00:00:00` : data.from);
    if (data.to)
      q = q.lte("created_at", data.to.length === 10 ? `${data.to}T23:59:59.999` : data.to);
    if (data.search) {
      const term = data.search.replace(/[%_,()]/g, " ").trim();
      if (term)
        q = q.or(
          `customer_name.ilike.%${term}%,customer_phone.ilike.%${term}%,order_number.ilike.%${term}%`,
        );
    }
    if (probe.ops && data.status) q = q.eq("operational_status", data.status);
    if (probe.fulfillment && data.fulfillment_type)
      q = q.eq("fulfillment_type", data.fulfillment_type);
    if (probe.ops && data.priority) q = q.eq("priority", data.priority);
    if (probe.assigneeColumn && data.assignee_id) q = q.eq(probe.assigneeColumn, data.assignee_id);

    const { data: rows, error } = await q;
    if (error) dbFail("listOpsOrders", error, "Não foi possível carregar os pedidos.");
    let filtered = rows ?? [];
    const truncated = filtered.length >= LIST_FETCH_CAP;

    // Filtros que o banco (ainda) não sabe responder: em memória, honestos.
    if (!probe.ops && data.status)
      filtered = filtered.filter((r) => opsStatusOf(r, false) === data.status);
    if (!probe.fulfillment && data.fulfillment_type === "pickup") filtered = [];
    // Sem 0014 todo pedido legado é entrega: fulfillment=delivery não corta.
    if (!probe.ops && data.priority && data.priority !== "normal") filtered = [];
    if (!probe.assigneeColumn && data.assignee_id) filtered = [];

    const ids = filtered.map((r) => String(r["id"]));
    const payments = await latestPaymentStatus(db, ids);
    if (data.payment_status) {
      filtered = payments.applied
        ? filtered.filter((r) => payments.byOrder.get(String(r["id"])) === data.payment_status)
        : [];
    }

    const total = filtered.length;
    const page = filtered.slice(data.offset, data.offset + data.limit);
    const pageIds = page.map((r) => String(r["id"]));

    const counts = new Map<string, { count: number; quantity: number }>();
    if (pageIds.length) {
      const { data: itemRows, error: itemsError } = await loose(db)
        .from<Row[]>("order_items")
        .select("order_id, quantity")
        .in("order_id", pageIds)
        .limit(5000);
      if (itemsError)
        dbFail("listOpsOrdersItems", itemsError, "Não foi possível contar os itens dos pedidos.");
      for (const item of itemRows ?? []) {
        const orderId = str(item["order_id"]);
        if (!orderId) continue;
        const entry = counts.get(orderId) ?? { count: 0, quantity: 0 };
        entry.count += 1;
        entry.quantity += num(item["quantity"]) ?? 0;
        counts.set(orderId, entry);
      }
    }
    const names = await assigneeNames(
      db,
      page.map((r) => (probe.assigneeColumn ? (str(r[probe.assigneeColumn]) ?? "") : "")),
    );

    return {
      items: page.map((row) =>
        toListItem(row, probe, {
          itemsCount: counts.get(String(row["id"]))?.count ?? 0,
          itemsQuantity: counts.get(String(row["id"]))?.quantity ?? 0,
          paymentStatus: payments.byOrder.get(String(row["id"])) ?? null,
          assigneeName:
            names.get(probe.assigneeColumn ? (str(row[probe.assigneeColumn]) ?? "") : "") ?? null,
        }),
      ),
      total,
      truncated,
      ops_migration_applied: probe.ops,
      fulfillment_migration_applied: probe.fulfillment,
      payment_migration_applied: payments.applied,
    };
  });

// ---------------------------------------------------------------------------
// Detalhe
// ---------------------------------------------------------------------------

async function selectOptionalTable(
  db: Db,
  tables: string[],
  columns: string,
  orderId: string,
): Promise<{ rows: Row[]; available: boolean }> {
  for (const table of tables) {
    const { data, error } = await loose(db)
      .from<Row[]>(table)
      .select(columns)
      .eq("order_id", orderId)
      .order("created_at", { ascending: true })
      .limit(1000);
    if (!error) return { rows: data ?? [], available: true };
    if (!isMissingOpsMigrationError(error)) {
      // order_events pode não ter created_at ordenável/coluna: tenta sem ordem.
      const retry = await loose(db)
        .from<Row[]>(table)
        .select(columns)
        .eq("order_id", orderId)
        .limit(1000);
      if (!retry.error) return { rows: retry.data ?? [], available: true };
      if (!isMissingOpsMigrationError(retry.error))
        dbFail(`select:${table}`, retry.error, "Não foi possível carregar o detalhe do pedido.");
    }
  }
  return { rows: [], available: false };
}

export const getOpsOrder = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: GetOpsOrderInput) => parseOrThrow(getOpsOrderSchema, d))
  .handler(async ({ data, context }): Promise<OpsOrderDetail> => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "orders.view");
    const probe = await probeOrderColumns(db);

    const { data: orderRow, error: orderError } = await loose(db)
      .from<Row>("orders")
      .select(probe.columns)
      .eq("id", data.id)
      .maybeSingle();
    if (orderError) dbFail("getOpsOrder", orderError, "Não foi possível carregar o pedido.");
    if (!orderRow) throw new Error("Pedido não encontrado.");

    const [
      itemsRes,
      noteRes,
      picking,
      substitutions,
      events,
      payments,
      paymentRows,
      cancellationRequests,
    ] = await Promise.all([
      loose(db)
        .from<Row[]>("order_items")
        .select(
          "id, order_id, product_id, variant_id, product_name, product_brand, variant_name, quantity, unit_price, subtotal, sale_mode, estimated_grams, actual_grams, weight_approval_status, sku, ean",
        )
        .eq("order_id", data.id)
        .limit(1000),
      loose(db)
        .from<Row>("order_internal_notes")
        .select("notes")
        .eq("order_id", data.id)
        .maybeSingle(),
      selectOptionalTable(
        db,
        ["order_item_picking", "order_picking_items", "picking_items"],
        "*",
        data.id,
      ),
      selectOptionalTable(
        db,
        ["order_substitutions", "order_item_substitutions", "substitutions"],
        "*",
        data.id,
      ),
      selectOptionalTable(
        db,
        ["order_events", "order_status_events", "order_operational_events"],
        "*",
        data.id,
      ),
      latestPaymentStatus(db, [data.id]),
      // Transações do pedido p/ o painel decidir presencial/reembolso
      // sem inventar estado: tabela ausente (0015) = available false.
      (async (): Promise<{ rows: Row[]; available: boolean }> => {
        const { data: rows, error } = await loose(db)
          .from<Row[]>("payment_transactions")
          .select(
            "id, method, status, amount_cents, refunded_cents, change_for_cents, paid_at, created_at",
          )
          .eq("order_id", data.id)
          .order("created_at", { ascending: false })
          .limit(50);
        if (!error) return { rows: rows ?? [], available: true };
        if (isMissingOpsMigrationError(error)) return { rows: [], available: false };
        dbFail("getOpsOrderPayments", error, "Não foi possível carregar os pagamentos do pedido.");
      })(),
      selectOptionalTable(db, ["order_cancellation_requests"], "*", data.id),
    ]);
    if (itemsRes.error)
      dbFail("getOpsOrderItems", itemsRes.error, "Não foi possível carregar os itens do pedido.");
    const itemRows = itemsRes.data ?? [];

    const productIds = [
      ...new Set(itemRows.map((i) => str(i["product_id"])).filter(Boolean)),
    ] as string[];
    const products = new Map<string, Row>();
    if (productIds.length) {
      const { data: productRows, error: productError } = await loose(db)
        .from<Row[]>("products")
        .select("id, name, brand, category_name, category_slug, stock, sku, ean, sale_mode, price")
        .in("id", productIds);
      if (productError)
        dbFail(
          "getOpsOrderProducts",
          productError,
          "Não foi possível carregar os produtos do pedido.",
        );
      for (const p of productRows ?? []) products.set(String(p["id"]), p);
    }

    const pickingByItem = new Map<string, Row>();
    for (const row of picking.rows) {
      const itemId = str(row["item_id"]) ?? str(row["order_item_id"]);
      if (itemId) pickingByItem.set(itemId, row);
    }

    const items: OpsOrderItemView[] = itemRows.map((item) => {
      const product = products.get(str(item["product_id"]) ?? "");
      const pick = pickingByItem.get(String(item["id"]));
      return {
        id: String(item["id"]),
        order_id: String(item["order_id"]),
        product_id: str(item["product_id"]) ?? "",
        variant_id: str(item["variant_id"]),
        product_name: str(item["product_name"]) ?? str(product?.["name"]) ?? "Produto",
        product_brand: str(item["product_brand"]) ?? str(product?.["brand"]),
        variant_name: str(item["variant_name"]),
        quantity: num(item["quantity"]) ?? 0,
        unit_price: num(item["unit_price"]) ?? 0,
        subtotal: num(item["subtotal"]) ?? 0,
        sale_mode: str(item["sale_mode"]) ?? str(product?.["sale_mode"]) ?? "unit",
        estimated_grams: num(item["estimated_grams"]),
        actual_grams: num(item["actual_grams"]),
        weight_approval_status: str(item["weight_approval_status"]),
        sku: str(item["sku"]) ?? str(product?.["sku"]),
        ean: str(item["ean"]) ?? str(product?.["ean"]),
        department: str(product?.["category_name"]) ?? str(pick?.["department"]),
        category_slug: str(product?.["category_slug"]),
        stock: num(product?.["stock"]) ?? num(pick?.["stock_snapshot"]),
        picking: pick
          ? {
              status:
                pick["unavailable"] === true
                  ? "unavailable"
                  : (str(pick["status"]) ??
                    ((num(pick["picked_qty"]) ?? 0) >=
                    (num(pick["requested_qty"]) ?? Number.POSITIVE_INFINITY)
                      ? "picked"
                      : (num(pick["picked_qty"]) ?? 0) > 0
                        ? "partial"
                        : "pending")),
              picked_quantity:
                num(pick["picked_qty"]) ??
                num(pick["picked_quantity"]) ??
                num(pick["quantity_picked"]),
              picked_grams:
                num(pick["picked_grams"]) ??
                (str(item["sale_mode"]) === "weight" && num(pick["picked_qty"]) !== null
                  ? Math.round((num(pick["picked_qty"]) ?? 0) * 1000)
                  : null),
              notes: str(pick["notes"]) ?? str(pick["note"]),
              updated_at: str(pick["updated_at"]),
              version: num(pick["version"]),
              requested_quantity: num(pick["requested_qty"]),
            }
          : null,
      };
    });

    // Sugestões reais: mesma categoria, ativo, fora o próprio produto.
    const suggestionsByItem: Record<string, OpsSuggestion[]> = {};
    const categorySlugs = [
      ...new Set(items.map((i) => i.category_slug).filter(Boolean)),
    ] as string[];
    if (categorySlugs.length) {
      const { data: candidates, error: candError } = await loose(db)
        .from<Row[]>("products")
        .select("id, name, brand, price, stock, sku, ean, sale_mode, category_slug, active, status")
        .in("category_slug", categorySlugs)
        .limit(500);
      if (!candError) {
        for (const item of items) {
          if (!item.category_slug) continue;
          suggestionsByItem[item.id] = (candidates ?? [])
            .filter(
              (c) =>
                str(c["category_slug"]) === item.category_slug &&
                String(c["id"]) !== item.product_id &&
                c["active"] !== false &&
                str(c["status"]) !== "archived" &&
                (num(c["stock"]) === null || (num(c["stock"]) ?? 0) > 0),
            )
            .slice(0, 6)
            .map((c) => ({
              product_id: String(c["id"]),
              name: str(c["name"]) ?? "Produto",
              brand: str(c["brand"]),
              price: num(c["price"]) ?? 0,
              stock: num(c["stock"]),
              sku: str(c["sku"]),
              ean: str(c["ean"]),
              sale_mode: str(c["sale_mode"]) ?? "unit",
            }));
        }
      }
    }

    const substituteIds = [
      ...new Set(substitutions.rows.map((s) => str(s["substitute_product_id"])).filter(Boolean)),
    ] as string[];
    const substituteNames = new Map<string, string>();
    if (substituteIds.length) {
      const { data: rows } = await loose(db)
        .from<Row[]>("products")
        .select("id, name")
        .in("id", substituteIds);
      for (const r of rows ?? []) {
        const name = str(r["name"]);
        if (name) substituteNames.set(String(r["id"]), name);
      }
    }

    const names = await assigneeNames(db, [
      probe.assigneeColumn ? (str(orderRow[probe.assigneeColumn]) ?? "") : "",
    ]);
    const base = toListItem(orderRow, probe, {
      itemsCount: items.length,
      itemsQuantity: items.reduce((s, i) => s + i.quantity, 0),
      paymentStatus: payments.byOrder.get(data.id) ?? null,
      assigneeName:
        names.get(probe.assigneeColumn ? (str(orderRow[probe.assigneeColumn]) ?? "") : "") ?? null,
    });

    return {
      order: {
        ...base,
        delivery_address: str(orderRow["delivery_address"]),
        delivery_instructions: probe.fulfillment ? str(orderRow["delivery_instructions"]) : null,
        substitution_preference: probe.fulfillment
          ? str(orderRow["substitution_preference"])
          : null,
        notes: str(orderRow["notes"]),
        subtotal: num(orderRow["subtotal"]) ?? 0,
        delivery_fee: num(orderRow["delivery_fee"]) ?? 0,
        discount: num(orderRow["discount"]) ?? 0,
        store_id: str(orderRow["store_id"]),
      },
      items,
      substitutions: substitutions.rows.map((s) => ({
        id: String(s["id"]),
        order_id: str(s["order_id"]) ?? data.id,
        order_item_id: str(s["item_id"]) ?? str(s["order_item_id"]) ?? "",
        original_product_id: str(s["original_product_id"]),
        substitute_product_id: str(s["substitute_product_id"]),
        substitute_name:
          substituteNames.get(str(s["substitute_product_id"]) ?? "") ?? str(s["substitute_name"]),
        status: str(s["status"]) ?? "pending",
        reason: str(s["reason"]) ?? str(s["note"]),
        created_at: str(s["requested_at"]) ?? str(s["created_at"]),
        decided_at: str(s["decided_at"]),
        preference: str(s["preference"]),
        approved_action: str(s["approved_action"]),
        decision_source: str(s["decision_source"]),
        price_diff_cents: num(s["price_diff_cents"]),
        requires_financial_approval:
          s["requires_financial_approval"] === true || (num(s["price_diff_cents"]) ?? 0) !== 0,
        financial_approved_at: str(s["financial_approved_at"]),
        substitute_qty: num(s["substitute_qty"]),
        original_qty: num(s["original_qty"]),
      })),
      payments: paymentRows.rows.map((p) => ({
        id: String(p["id"]),
        method: str(p["method"]) ?? "",
        status: str(p["status"]) ?? "",
        amount_cents: num(p["amount_cents"]) ?? 0,
        refunded_cents: num(p["refunded_cents"]) ?? 0,
        change_for_cents: num(p["change_for_cents"]),
        paid_at: str(p["paid_at"]),
        created_at: str(p["created_at"]),
      })),
      payments_available: paymentRows.available,
      cancellation_requests: cancellationRequests.rows.map((c) => ({
        id: String(c["id"]),
        status: str(c["status"]) ?? "pending",
        reason: str(c["reason"]),
        request_source: str(c["request_source"]),
        decision_source: str(c["decision_source"]),
        decision_reason: str(c["decision_reason"]),
        created_at: str(c["created_at"]),
        decided_at: str(c["decided_at"]),
      })),
      cancellation_requests_available: cancellationRequests.available,
      events: events.rows.map((e) => ({
        id: String(e["id"] ?? ""),
        event_type: str(e["event_type"]) ?? str(e["type"]) ?? str(e["event"]) ?? "evento",
        from_status:
          str(e["from_operational_status"]) ?? str(e["from_status"]) ?? str(e["previous_status"]),
        to_status: str(e["to_operational_status"]) ?? str(e["to_status"]) ?? str(e["new_status"]),
        actor_id: str(e["actor_id"]) ?? str(e["created_by"]),
        note: str(e["reason"]) ?? str(e["note"]) ?? str(e["notes"]),
        created_at: str(e["created_at"]),
      })),
      internal_note: str(noteRes.data?.["notes"]) ?? "",
      suggestions_by_item: suggestionsByItem,
      ops_migration_applied: probe.ops,
      picking_available: picking.available,
      substitutions_available: substitutions.available,
      events_available: events.available,
    };
  });

// ---------------------------------------------------------------------------
// Transição operacional (RPC; fallback legado seguro sem a RPC)
// ---------------------------------------------------------------------------

/** Equivalente legado presumido de cada estado operacional conhecido. */
const OPS_TO_LEGACY_LOCAL: Record<string, string> = {
  received: "pending_confirmation",
  awaiting_payment: "pending_confirmation",
  pending_confirmation: "pending_confirmation",
  confirmed: "confirmed",
  picking: "preparing",
  separating: "preparing",
  preparing: "preparing",
  awaiting_substitution: "preparing",
  substitution_pending: "preparing",
  checked: "preparing",
  packed: "preparing",
  ready: "ready_for_delivery",
  ready_for_delivery: "ready_for_delivery",
  ready_for_pickup: "ready_for_delivery",
  out_for_delivery: "out_for_delivery",
  delivered: "delivered",
  cancelled: "cancelled",
  canceled: "cancelled",
};

export const transitionOpsOrder = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: TransitionOpsOrderInput) => parseOrThrow(transitionOpsOrderSchema, d))
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "orders.edit");
    const known = Object.keys(OPS_LABEL as Record<string, string>);
    if (known.length && !known.includes(data.to))
      throw new Error(`Status operacional desconhecido: ${data.to}.`);

    // RPC real da 0016: (_order_id, _to, _expected_version, _reason).
    // _expected_version é obrigatório lá: sem versão do cliente, lê a atual.
    const expectedVersion = data.expected_version ?? (await currentOpsVersion(db, data.id));
    if (expectedVersion !== null) {
      const { data: result, error } = await loose(db).rpc("admin_transition_order", {
        _order_id: data.id,
        _to: data.to,
        _expected_version: expectedVersion,
        _reason: data.reason ?? null,
      });
      if (!error) {
        const row = (result ?? {}) as Record<string, Json>;
        return {
          ok: true as const,
          via: "rpc" as const,
          operational_status: data.to,
          ops_version: typeof row["ops_version"] === "number" ? row["ops_version"] : null,
        };
      }
      if (!isMissingOpsMigrationError(error))
        rpcFail("transitionOpsOrder", error, "Não foi possível mudar o estado do pedido.");
      // RPC ausente (0016 não aplicada): cai para o fallback legado abaixo.
    }

    // Sem a RPC: só transição legada segura, e só se o estado atual legado
    // permite (a máquina do banco decide de verdade no update).
    const legacyTo = OPS_TO_LEGACY_LOCAL[data.to];
    if (!legacyTo || !(ORDER_STATUSES as readonly string[]).includes(legacyTo))
      throw new Error(
        `O estado "${(OPS_LABEL as Record<string, string>)[data.to] ?? data.to}" exige a migration da Fase 25 (RPC admin_transition_order ausente). Nenhuma alteração foi feita.`,
      );
    const { data: current, error: currentError } = await loose(db)
      .from<Row>("orders")
      .select("status")
      .eq("id", data.id)
      .maybeSingle();
    if (currentError) dbFail("transitionOpsOrderCurrent", currentError, "Pedido não encontrado.");
    if (!current) throw new Error("Pedido não encontrado.");
    const currentStatus = str(current["status"]) ?? "";
    if (currentStatus === legacyTo)
      return {
        ok: true as const,
        via: "legacy" as const,
        operational_status: data.to,
        ops_version: null,
      };
    if (!nextStatuses(currentStatus).includes(legacyTo as (typeof ORDER_STATUSES)[number]))
      throw new Error(
        `Sem a migration da Fase 25 só é possível a transição legada segura, e "${currentStatus}" → "${legacyTo}" não é permitida. Nenhuma alteração foi feita.`,
      );
    const { error } = await loose(db)
      .from("orders")
      .update({ status: legacyTo, updated_at: new Date().toISOString() })
      .eq("id", data.id)
      .eq("status", currentStatus);
    if (error) dbFail("transitionOpsOrderLegacy", error, "Não foi possível atualizar o pedido.");
    return {
      ok: true as const,
      via: "legacy" as const,
      operational_status: data.to,
      ops_version: null,
    };
  });

// ---------------------------------------------------------------------------
// Separação / substituições / responsável / nota interna
// ---------------------------------------------------------------------------

export const updatePicking = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: UpdatePickingInput) => parseOrThrow(updatePickingSchema, d))
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "orders.edit");
    // RPC admin_update_picking(_order_id,_item_id,_expected_version,
    // _picked_qty,_unavailable,_notes,_ean): _picked_qty em unidades ou
    // kg no item de peso (picked_grams/1000). Versão omitida = lê a atual
    // da linha de separação (1 se ela ainda não existe: a RPC cria).
    let expectedVersion = data.expected_version ?? null;
    if (expectedVersion === null) {
      const { data: row } = await loose(db)
        .from<Row>("order_item_picking")
        .select("version")
        .eq("order_id", data.order_id)
        .eq("item_id", data.order_item_id)
        .maybeSingle();
      expectedVersion = num(row?.["version"]) ?? 1;
    }
    let pickedQty =
      data.picked_grams !== undefined ? data.picked_grams / 1000 : (data.picked_quantity ?? 0);
    // Item de peso: gramas reais diferentes da estimativa NÃO são erro
    // de separação (a RPC rejeitaria picked > requested). O item foi
    // separado no peso real — registrado via registerActualWeight, com
    // aprovação do cliente se o preço mudar — então a separação marca
    // a quantidade pedida como separada e a diferença de peso/preço
    // segue o fluxo de aprovação, nunca um picked_qty acima do pedido.
    if (data.picked_grams !== undefined && data.picked_grams > 0 && data.status !== "unavailable") {
      const { data: itemRow } = await loose(db)
        .from<Row>("order_items")
        .select("sale_mode, estimated_grams, quantity")
        .eq("id", data.order_item_id)
        .maybeSingle();
      if (itemRow && str(itemRow["sale_mode"]) === "weight") {
        const estimated = num(itemRow["estimated_grams"]);
        const packs = num(itemRow["quantity"]) ?? 1;
        if (estimated !== null && estimated > 0) pickedQty = (estimated * packs) / 1000;
      }
    }
    const { data: result, error } = await loose(db).rpc("admin_update_picking", {
      _order_id: data.order_id,
      _item_id: data.order_item_id,
      _expected_version: expectedVersion,
      _picked_qty: pickedQty,
      _unavailable: data.status === "unavailable",
      _notes: data.notes ?? null,
      _ean: data.ean ?? null,
    });
    if (error) rpcFail("updatePicking", error, "Não foi possível salvar a separação do item.");
    const row = (result ?? {}) as Record<string, Json>;
    return {
      ok: true as const,
      version: typeof row["version"] === "number" ? row["version"] : null,
      ops_version: typeof row["ops_version"] === "number" ? row["ops_version"] : null,
    };
  });

/**
 * Schemas locais estendidos (o vocabulário completo da RPC 0016):
 * - solicitar sem substituto é o fluxo remove_item (a RPC recusa
 *   substituto nesse caso e exige nos demais);
 * - decidir inclui applied/removed, o passo que fecha uma
 *   substituição já approved — sem ele o pedido trava em approved.
 * O restante da validação espelha order-ops-schemas (.strict()).
 */
const requestSubstitutionInputSchema = z
  .object({
    order_id: z.string().uuid("Identificador inválido."),
    order_item_id: z.string().uuid("Identificador inválido."),
    substitute_product_id: z.string().uuid("Identificador inválido.").nullable().optional(),
    reason: z
      .string()
      .trim()
      .max(500)
      .optional()
      .transform((v) => (v ? v : undefined)),
  })
  .strict();
type RequestSubstitutionPanelInput = z.input<typeof requestSubstitutionInputSchema>;

const decideSubstitutionInputSchema = z
  .object({
    substitution_id: z.string().uuid("Identificador inválido."),
    decision: z.enum(["approved", "rejected", "applied", "removed"]),
    reason: z
      .string()
      .trim()
      .max(500)
      .optional()
      .transform((v) => (v ? v : undefined)),
    decision_source: z.enum(["customer", "admin"]).optional(),
    approved_action: z.enum(["substitute", "removal"]).optional(),
    financial_approved: z.boolean().optional(),
  })
  .strict();
type DecideSubstitutionPanelInput = z.input<typeof decideSubstitutionInputSchema>;

export const requestSubstitution = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: RequestSubstitutionPanelInput) =>
    parseOrThrow(requestSubstitutionInputSchema, d),
  )
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "orders.edit");
    // RPC admin_request_substitution(_order_id,_item_id,
    // _substitute_product_id,_substitute_variant_id,_substitute_qty,
    // _reason,_idempotency_key,_preference). Substituto NULL = fluxo
    // remove_item da preferência do cliente (a RPC valida); qty/
    // variante/preferência NULL = falta do item / preferência do
    // checkout, decididos lá.
    const { data: result, error } = await loose(db).rpc("admin_request_substitution", {
      _order_id: data.order_id,
      _item_id: data.order_item_id,
      _substitute_product_id: data.substitute_product_id ?? null,
      _substitute_variant_id: null,
      _substitute_qty: null,
      _reason: data.reason ?? "Item indisponível/curto na separação.",
      _idempotency_key: `ops-panel:${crypto.randomUUID()}`,
      _preference: null,
    });
    if (error) rpcFail("requestSubstitution", error, "Não foi possível solicitar a substituição.");
    const row = (result ?? {}) as Record<string, Json>;
    return {
      ok: true as const,
      id: typeof row["substitution_id"] === "string" ? row["substitution_id"] : null,
      status: typeof row["status"] === "string" ? row["status"] : null,
      preference: typeof row["preference"] === "string" ? row["preference"] : null,
      price_diff_cents:
        typeof row["price_diff_cents"] === "number" ? row["price_diff_cents"] : null,
      requires_financial_approval: row["requires_financial_approval"] === true,
    };
  });

export const decideSubstitution = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: DecideSubstitutionPanelInput) =>
    parseOrThrow(decideSubstitutionInputSchema, d),
  )
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "orders.edit");
    // RPC admin_decide_substitution(_substitution_id,_decision,
    // _decision_source,_approved_action,_financial_approved,_reason).
    // Decisões: approved/rejected (decisão) e applied/removed (fecha
    // uma approved ajustando total/estoque na RPC). A preferência do
    // cliente manda lá dentro (contact_me exige fonte customer p/
    // aprovar; diff <> 0 exige aprovação financeira).
    const { data: result, error } = await loose(db).rpc("admin_decide_substitution", {
      _substitution_id: data.substitution_id,
      _decision: data.decision,
      _decision_source: data.decision_source ?? "admin",
      _approved_action:
        data.decision === "approved" ? (data.approved_action ?? "substitute") : null,
      _financial_approved: data.financial_approved ?? false,
      _reason: data.reason ?? null,
    });
    if (error) rpcFail("decideSubstitution", error, "Não foi possível decidir a substituição.");
    const row = (result ?? {}) as Record<string, Json>;
    return {
      ok: true as const,
      status: typeof row["status"] === "string" ? row["status"] : data.decision,
      price_diff_cents:
        typeof row["price_diff_cents"] === "number" ? row["price_diff_cents"] : null,
      requires_financial_approval: row["requires_financial_approval"] === true,
      financial_action_required: row["financial_action_required"] === true,
      total_changed: row["total_changed"] === true,
    };
  });

export const assignOrder = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: AssignOrderInput) => parseOrThrow(assignOrderSchema, d))
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "orders.edit");
    // RPC admin_assign_order(_order_id,_expected_version,_priority,
    // _assigned_to,_clear_assignee): NULL mantém, clear desatribui.
    const expectedVersion = data.expected_version ?? (await currentOpsVersion(db, data.id));
    if (expectedVersion === null) throw new Error(OPS_MIGRATION_MESSAGE);
    const { data: result, error } = await loose(db).rpc("admin_assign_order", {
      _order_id: data.id,
      _expected_version: expectedVersion,
      _priority: data.priority ?? null,
      _assigned_to: data.assignee_id ?? null,
      _clear_assignee: data.assignee_id === null,
    });
    if (error) rpcFail("assignOrder", error, "Não foi possível atualizar responsável/prioridade.");
    const row = (result ?? {}) as Record<string, Json>;
    return {
      ok: true as const,
      ops_version: typeof row["ops_version"] === "number" ? row["ops_version"] : null,
    };
  });

export const saveInternalNote = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: SaveInternalNoteInput) => parseOrThrow(saveInternalNoteSchema, d))
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "orders.edit");
    // Mesma tabela/regra de updateAdminOrder: nota vazia apaga.
    const notes = data.notes.trim();
    const result = notes
      ? await loose(db).from("order_internal_notes").upsert(
          {
            order_id: data.id,
            notes,
            updated_by: context.userId,
            updated_at: new Date().toISOString(),
          },
          { onConflict: "order_id" },
        )
      : await loose(db).from("order_internal_notes").delete().eq("order_id", data.id);
    if (result.error)
      dbFail("saveInternalNote", result.error, "Não foi possível salvar a nota interna.");
    return { ok: true as const };
  });

export const listAssignees = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: ListAssigneesInput) => parseOrThrow(listAssigneesSchema, d ?? {}))
  .handler(async ({ context }): Promise<{ items: OpsAssignee[] }> => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "orders.edit");
    const { data: roles, error } = await loose(db)
      .from<Row[]>("user_roles")
      .select("user_id, role")
      .eq("role", "admin")
      .limit(200);
    if (error) dbFail("listAssignees", error, "Não foi possível carregar os responsáveis.");
    const ids = [
      ...new Set((roles ?? []).map((r) => str(r["user_id"])).filter(Boolean)),
    ] as string[];
    if (!ids.length) return { items: [] };
    const { data: profiles } = await loose(db)
      .from<Row[]>("profiles")
      .select("id, full_name, phone")
      .in("id", ids);
    const byId = new Map((profiles ?? []).map((p) => [String(p["id"]), p]));
    return {
      items: ids.map((id) => ({
        id,
        name: str(byId.get(id)?.["full_name"]),
        phone: str(byId.get(id)?.["phone"]),
      })),
    };
  });
