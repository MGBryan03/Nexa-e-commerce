import { redactForLog } from "@/lib/security-core";
import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { Json } from "@/integrations/supabase/types";
import { parseOrThrow } from "@/lib/admin-schemas";
import { assertPermission } from "@/lib/rbac-server";
import {
  canTransitionTicket,
  describeSegmentCriteria,
  isCampaignEditable,
  isCampaignStatus,
  isCampaignType,
  isCrmChannel,
  isDeliveryStatus,
  isTicketStatus,
  normalizeSegmentCriteria,
  segmentCriteriaFromDb,
  segmentCriteriaToDb,
  summarizeDeliveries,
  type CampaignPurpose,
  type CampaignStatus,
  type CampaignType,
  type ConsentState,
  type CrmChannel,
  type DeliveryStatus,
  type SegmentCriteria,
  type SegmentKind,
  type TicketCategory,
  type TicketPriority,
  type TicketStatus,
} from "@/lib/crm-core";
import {
  CRM_ADAPTER_NOT_CONFIGURED_MESSAGE,
  CRM_MIGRATION_MESSAGE,
  createSupportTicketSchema,
  crmCampaignReportSchema,
  crmIdSchema,
  enqueueCrmCampaignSchema,
  isMissingCrmMigrationError,
  listCrmCampaignsSchema,
  listCrmCustomersSchema,
  listCrmDeliveriesSchema,
  listCrmSegmentsSchema,
  listMySupportTicketsSchema,
  listSupportTicketsAdminSchema,
  previewCrmSegmentSchema,
  replySupportTicketSchema,
  saveCrmCampaignSchema,
  saveCrmSegmentSchema,
  setMyBirthDateSchema,
  setMyCrmConsentSchema,
  updateCrmProviderSettingsSchema,
  updateSupportTicketAdminSchema,
} from "@/lib/crm-schemas";

export type {
  CampaignPurpose,
  CampaignStatus,
  CampaignType,
  ConsentState,
  CrmChannel,
  DeliveryStatus,
  SegmentCriteria,
  SegmentKind,
  TicketCategory,
  TicketPriority,
  TicketStatus,
} from "@/lib/crm-core";

/**
 * Fase 33 — CRM, campanhas e suporte (server functions).
 *
 * Contrato de banco: migration 0024. Tipos gerados ainda não conhecem
 * estas tabelas/RPCs: acesso via LooseDb local, RLS/RPC impondo
 * posse/permissão no banco; aqui `requireSupabaseAuth` +
 * `assertPermission` (rbac-server) em toda função administrativa, sem
 * service role.
 *
 * - Clientes: RPC `crm_customers_admin(_search,_limit,_offset)`
 *   (customers.view; telefone mascarado sem edit/export, sem e-mail).
 * - Segmentos: tabela `crm_segments` direta sob RLS
 *   (view/create/edit; arquivar = active=false, campaigns.archive) +
 *   preview RPC `crm_segment_preview(_criteria)` (só contagem +
 *   sample_ids, sem PII).
 * - Campanhas: tabela `crm_campaigns` direta (view/create/edit;
 *   apagar rascunho/cancelada campaigns.edit + RLS campaigns.delete),
 *   enqueue RPC `crm_enqueue_campaign(_campaign_id)`
 *   (campaigns.approve; consentimento + frequency cap + provedor
 *   classificam cada entrega), cancelar RPC `crm_cancel_campaign`
 *   (campaigns.edit). Agendada com data futura não enfileira
 *   (`campaign_not_due`): quem agenda chama o enqueue na hora — não há
 *   scheduler presumido.
 * - Entregas/relatório: `crm_deliveries` direta (campaigns.view),
 *   colunas sem destino/PII; relatório agrega os status reais.
 * - Provedores: singleton `notification_provider_settings`
 *   (settings.view/edit), por canal (email/whatsapp/push), ligar exige
 *   provider + secret_ref (só o nome). Salvar NÃO liga adapter:
 *   `adapterConfigured` é sempre `false`, entrega externa fica
 *   `disabled` com provedor desligado e falha
 *   `provider_not_configured` no outbox se ligado sem adapter. Nada é
 *   simulado; só in_app envia de verdade.
 * - Suporte equipe: lista/detalhe diretos sob RLS (customers.view),
 *   atualizar RPC `support_admin_update` e responder/nota interna RPC
 *   `support_reply_ticket(_internal)` (customers.edit).
 * - Suporte cliente: lista/detalhe próprios diretos sob RLS (nota
 *   interna nunca selecionada), criar RPC `support_create_ticket`,
 *   responder RPC `support_reply_ticket`.
 * - Consentimento próprio: RPC `crm_set_marketing_consent(_channel,
 *   _enabled)`; leitura direta de `notification_preferences` (RLS do
 *   dono). Timestamps/auditoria são dos triggers do banco.
 *
 * Sem a migration, toda operação falha com CRM_MIGRATION_MESSAGE.
 * `idempotencyKey` é aceita nos inputs da UI; o dedupe real é do banco
 * (status da campanha + dedupe_key das entregas), por isso respostas
 * trazem `duplicate` calculado do estado, nunca presumido.
 */

// ---------------------------------------------------------------------------
// LooseDb (tabelas fora dos types gerados)
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;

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
  delete(): LooseQuery<T>;
  eq(column: string, value: unknown): LooseQuery<T>;
  neq(column: string, value: unknown): LooseQuery<T>;
  ilike(column: string, pattern: string): LooseQuery<T>;
  order(column: string, options?: { ascending?: boolean }): LooseQuery<T>;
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

const RPC_ERROR_MESSAGES: Record<string, string> = {
  forbidden: "Você não tem permissão para esta ação.",
  segment_inactive: "Segmento arquivado ou inexistente; reative ou escolha outro.",
  campaign_not_found: "Campanha não encontrada.",
  campaign_not_enqueueable: "Esta campanha não pode ser enfileirada neste estado.",
  campaign_not_due: "Campanha agendada para o futuro; enfileire na data/hora marcada.",
  campaign_without_segment: "Campanha sem segmento não pode ser enfileirada.",
  campaign_not_cancellable: "Campanha concluída/falha não pode ser cancelada.",
  campaign_locked: "Campanha travada neste estado; recarregue para ver o estado atual.",
  invalid_coupon: "Cupom não está ativo para campanha (confira código, validade e público).",
  invalid_criteria: "Critérios de segmento inválidos.",
  ticket_not_found: "Chamado não encontrado.",
  ticket_closed: "Chamado fechado não aceita resposta; a equipe precisa reabrir.",
  too_many_open_tickets: "Você já tem muitos chamados abertos; aguarde o atendimento.",
  invalid_assignee: "Responsável inválido (precisa ser funcionário ativo ou admin).",
  order_not_found: "Pedido não encontrado para o seu usuário.",
  provider_not_configured: CRM_ADAPTER_NOT_CONFIGURED_MESSAGE,
};

function fail(where: string, error: DbError, fallback: string): never {
  console.error(`[crm] ${where}`, error.code ?? "", redactForLog(error.message ?? ""));
  if (isMissingCrmMigrationError(error)) throw new Error(CRM_MIGRATION_MESSAGE);
  const message = error.message ?? "";
  for (const [code, text] of Object.entries(RPC_ERROR_MESSAGES))
    if (message.includes(code)) throw new Error(text);
  if (error.code === "23505") throw new Error("Registro duplicado.");
  if (error.code === "23503")
    throw new Error("Referência inválida ou em uso. Arquive em vez de apagar.");
  if (error.code === "23514") throw new Error("Combinação inválida. Confira os campos.");
  throw new Error(fallback);
}

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const num = (v: unknown): number | null =>
  v == null || v === "" || Number.isNaN(Number(v)) ? null : Number(v);
const bool = (v: unknown, fallback: boolean): boolean => (typeof v === "boolean" ? v : fallback);
const asRow = (v: unknown): Row =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Row) : {};
const asRows = (v: unknown): Row[] =>
  Array.isArray(v) ? v.filter((r): r is Row => !!r && typeof r === "object") : [];

// ---------------------------------------------------------------------------
// Tipos de saída (UI)
// ---------------------------------------------------------------------------

export interface CrmCustomer {
  id: string;
  name: string | null;
  /** RPC não expõe e-mail; sempre `null` (não inventar contato). */
  email: null;
  /** Mascarado pelo banco sem customers.edit/export. */
  phone: string | null;
  phoneMasked: boolean;
  city: null;
  ordersCount: number;
  totalSpentCents: number;
  avgTicketCents: number | null;
  firstOrderAt: string | null;
  lastOrderAt: string | null;
  ordersLast30d: number;
  ordersLast90d: number;
  registeredAt: string | null;
  hasBirthDate: boolean;
  /** Só com customers.edit/export; senão `null`. */
  birthDate: string | null;
  serviceStatus: string;
  tags: string[];
  /** Só com customers.edit; senão `null`. */
  internalNotes: string | null;
  loyaltyPoints: number;
  loyaltyPending: number;
  openTickets: number;
  /** Opt-in efetivo por canal (marketing + canal ligado). */
  consents: Record<CrmChannel, ConsentState>;
}

export interface CrmSegment {
  id: string;
  name: string;
  description: string | null;
  criteria: SegmentCriteria;
  /** Descrição transparente gerada dos critérios (crm-core). */
  criteriaDescription: string;
  active: boolean;
  status: "active" | "archived";
  createdAt: string | null;
  updatedAt: string | null;
}

export interface SegmentPreview {
  count: number;
  /** Amostra só de ids (sem PII), como a RPC devolve. */
  sampleIds: string[];
}

export interface CrmCampaign {
  id: string;
  name: string;
  type: CampaignType;
  /** Campanha é sempre marketing. */
  purpose: CampaignPurpose;
  channel: CrmChannel;
  segmentId: string | null;
  segmentName: string | null;
  subject: string | null;
  body: string;
  couponCode: string | null;
  status: CampaignStatus;
  scheduledAt: string | null;
  confirmedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface EnqueueCampaignResult {
  ok: true;
  campaignId: string;
  status: string;
  segmentCount: number;
  queued: number;
  disabled: number;
  blockedConsent: number;
  suppressedFrequency: number;
  /** blockedConsent + suppressedFrequency (compat. UI). */
  suppressed: number;
  /** disabled (aguardando provedor). */
  skipped: number;
  alreadyExisted: number;
  duplicate: boolean;
}

export interface CrmDelivery {
  id: string;
  campaignId: string | null;
  customerUserId: string;
  channel: CrmChannel;
  kind: CampaignPurpose;
  status: DeliveryStatus;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
  nextRetryAt: string | null;
  scheduledAt: string | null;
  sentAt: string | null;
  deliveredAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface CrmCampaignReport {
  campaignId: string;
  total: number;
  byStatus: Record<DeliveryStatus, number>;
  /** `null` = sem base (nenhuma tentativa), nunca 0% inventado. */
  deliveryRate: number | null;
  failureRate: number | null;
  /** true se há mais entregas que o teto de leitura do relatório. */
  truncated: boolean;
}

export interface ChannelProviderSettings {
  enabled: boolean;
  provider: string | null;
  /** Só o nome da referência; valor de segredo nunca é exposto. */
  secretRef: string | null;
}

export interface CrmProviderSettings {
  email: ChannelProviderSettings;
  whatsapp: ChannelProviderSettings;
  push: ChannelProviderSettings;
  frequencyCapMax: number;
  /** 0 = sem teto. */
  frequencyCapDays: number;
  updatedAt: string | null;
  /** Sempre `false` até existir adapter homologado; UI deve avisar. */
  adapterConfigured: false;
  externalSendingAvailable: false;
  warning: string;
}

export interface SupportTicket {
  id: string;
  customerUserId: string;
  orderId: string | null;
  subject: string;
  category: TicketCategory;
  priority: TicketPriority;
  status: TicketStatus;
  assignedTo: string | null;
  lastMessageAt: string | null;
  resolvedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface SupportTicketMessage {
  id: string;
  ticketId: string;
  authorRole: "customer" | "staff";
  body: string;
  isInternal: boolean;
  createdAt: string | null;
}

export interface SupportTicketDetail {
  ticket: SupportTicket;
  messages: SupportTicketMessage[];
}

export interface MyCrmConsent {
  channel: CrmChannel;
  state: ConsentState;
  consentAt: string | null;
  optoutAt: string | null;
}

// ---------------------------------------------------------------------------
// Normalização de linhas/RPC
// ---------------------------------------------------------------------------

function mapCustomer(r: Row): CrmCustomer {
  const consentsRaw = asRow(r["consents"]);
  const effective = (channel: CrmChannel): ConsentState => {
    const marketing = consentsRaw[`marketing_${channel}`] === true;
    const channelOn = channel === "in_app" ? true : consentsRaw[`channel_${channel}`] === true;
    return marketing && channelOn ? "granted" : "unknown";
  };
  const ordersTotal = num(r["orders_total"]) ?? 0;
  const avgTicket = num(r["avg_ticket"]);
  return {
    id: String(r["customer_id"] ?? r["id"] ?? ""),
    name: str(r["full_name"]) ?? str(r["name"]),
    email: null,
    phone: str(r["phone"]),
    phoneMasked: r["phone_masked"] === true,
    city: null,
    ordersCount: num(r["orders_count"]) ?? 0,
    totalSpentCents: Math.round(ordersTotal * 100),
    avgTicketCents: avgTicket == null ? null : Math.round(avgTicket * 100),
    firstOrderAt: str(r["first_order_at"]),
    lastOrderAt: str(r["last_order_at"]),
    ordersLast30d: num(r["orders_last_30d"]) ?? 0,
    ordersLast90d: num(r["orders_last_90d"]) ?? 0,
    registeredAt: str(r["created_at"]),
    hasBirthDate: r["has_birth_date"] === true,
    birthDate: str(r["birth_date"]),
    serviceStatus: str(r["service_status"]) ?? "active",
    tags: Array.isArray(r["tags"])
      ? r["tags"].filter((t): t is string => typeof t === "string")
      : [],
    internalNotes: str(r["internal_notes"]),
    loyaltyPoints: num(r["loyalty_points"]) ?? 0,
    loyaltyPending: num(r["loyalty_pending"]) ?? 0,
    openTickets: num(r["open_tickets"]) ?? 0,
    consents: {
      in_app: effective("in_app"),
      email: effective("email"),
      whatsapp: effective("whatsapp"),
      push: effective("push"),
    },
  };
}

function mapSegment(r: Row): CrmSegment {
  const criteria = segmentCriteriaFromDb(r["criteria"]);
  const active = r["active"] !== false;
  return {
    id: String(r["id"] ?? ""),
    name: String(r["name"] ?? ""),
    description: str(r["description"]),
    criteria,
    criteriaDescription: describeSegmentCriteria(criteria),
    active,
    status: active ? "active" : "archived",
    createdAt: str(r["created_at"]),
    updatedAt: str(r["updated_at"]),
  };
}

function mapCampaign(r: Row, segmentName: string | null = null): CrmCampaign {
  return {
    id: String(r["id"] ?? ""),
    name: String(r["name"] ?? ""),
    type: isCampaignType(r["campaign_type"]) ? r["campaign_type"] : "offer",
    purpose: "marketing",
    channel: isCrmChannel(r["channel"]) ? r["channel"] : "in_app",
    segmentId: str(r["segment_id"]),
    segmentName,
    subject: str(r["subject"]),
    body: String(r["body"] ?? ""),
    couponCode: str(r["coupon_code"]),
    status: isCampaignStatus(r["status"]) ? r["status"] : "draft",
    scheduledAt: str(r["scheduled_at"]),
    confirmedAt: str(r["confirmed_at"]),
    createdAt: str(r["created_at"]),
    updatedAt: str(r["updated_at"]),
  };
}

function mapDelivery(r: Row): CrmDelivery {
  return {
    id: String(r["id"] ?? ""),
    campaignId: str(r["campaign_id"]),
    customerUserId: String(r["user_id"] ?? ""),
    channel: isCrmChannel(r["channel"]) ? r["channel"] : "in_app",
    kind: r["kind"] === "transactional" ? "transactional" : "marketing",
    status: isDeliveryStatus(r["status"]) ? r["status"] : "queued",
    attempts: num(r["attempts"]) ?? 0,
    maxAttempts: num(r["max_attempts"]) ?? 3,
    lastError: str(r["last_error"]),
    nextRetryAt: str(r["next_attempt_at"]),
    scheduledAt: str(r["scheduled_at"]),
    sentAt: str(r["sent_at"]),
    deliveredAt: str(r["delivered_at"]),
    createdAt: str(r["created_at"]),
    updatedAt: str(r["updated_at"]),
  };
}

const PROVIDER_WARNING =
  "Adapter de envio externo não configurado: salvar provedor e secret_ref não envia nada. Entrega externa fica aguardando provedor (canal desligado) ou falha provider_not_configured no outbox (ligado sem adapter); só a notificação no app envia de verdade.";

function mapProviderSettings(r: Row | null): CrmProviderSettings {
  const row = r ?? {};
  const channel = (prefix: string): ChannelProviderSettings => ({
    enabled: bool(row[`${prefix}_enabled`], false),
    provider: str(row[`${prefix}_provider`]),
    secretRef: str(row[`${prefix}_secret_ref`]),
  });
  return {
    email: channel("email"),
    whatsapp: channel("whatsapp"),
    push: channel("push"),
    frequencyCapMax: num(row["frequency_cap_max"]) ?? 2,
    frequencyCapDays: num(row["frequency_cap_days"]) ?? 7,
    updatedAt: str(row["updated_at"]),
    adapterConfigured: false,
    externalSendingAvailable: false,
    warning: PROVIDER_WARNING,
  };
}

function mapTicket(r: Row): SupportTicket {
  return {
    id: String(r["id"] ?? r["ticket_id"] ?? ""),
    customerUserId: String(r["customer_id"] ?? ""),
    orderId: str(r["order_id"]),
    subject: String(r["subject"] ?? ""),
    category: (str(r["category"]) ?? "other") as TicketCategory,
    priority: (str(r["priority"]) ?? "normal") as TicketPriority,
    status: isTicketStatus(r["status"]) ? r["status"] : "open",
    assignedTo: str(r["assignee_id"]),
    lastMessageAt: str(r["last_message_at"]),
    resolvedAt: str(r["resolved_at"]),
    createdAt: str(r["created_at"]),
    updatedAt: str(r["updated_at"]),
  };
}

function mapTicketMessage(r: Row): SupportTicketMessage {
  return {
    id: String(r["id"] ?? ""),
    ticketId: String(r["ticket_id"] ?? ""),
    authorRole: r["author_type"] === "staff" ? "staff" : "customer",
    body: String(r["body"] ?? ""),
    isInternal: r["visibility"] === "internal",
    createdAt: str(r["created_at"]),
  };
}

// ---------------------------------------------------------------------------
// Clientes (customers.view, RPC crm_customers_admin)
// ---------------------------------------------------------------------------

export const listCrmCustomers = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(listCrmCustomersSchema, data ?? {}))
  .handler(async ({ context, data }) => {
    await assertPermission(context.supabase, context.userId, "customers.view");
    const res = await loose(context.supabase).rpc("crm_customers_admin", {
      _search: data.search ?? null,
      _limit: data.limit,
      _offset: data.offset,
    });
    if (res.error) fail("listCustomers", res.error, "Não foi possível listar os clientes.");
    const root = asRow(res.data);
    const customers = asRows(root["customers"]).map(mapCustomer);
    return {
      customers,
      total: num(root["total"]) ?? customers.length,
      limit: data.limit,
      offset: data.offset,
    };
  });

// ---------------------------------------------------------------------------
// Segmentos (campaigns.view/create/edit/archive + preview RPC)
// ---------------------------------------------------------------------------

export const listCrmSegments = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(listCrmSegmentsSchema, data ?? {}))
  .handler(async ({ context, data }) => {
    await assertPermission(context.supabase, context.userId, "campaigns.view");
    let query = loose(context.supabase)
      .from<Row[]>("crm_segments")
      .select("*", { count: "exact" })
      .order("created_at", { ascending: false })
      .range(data.offset, data.offset + data.limit - 1);
    if (!data.includeArchived) query = query.eq("active", true);
    const res = await query;
    if (res.error) fail("listSegments", res.error, "Não foi possível listar os segmentos.");
    const segments = (res.data ?? []).map(mapSegment);
    return {
      segments,
      total: res.count ?? segments.length,
      limit: data.limit,
      offset: data.offset,
    };
  });

export const createCrmSegment = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(saveCrmSegmentSchema, data))
  .handler(async ({ context, data }) => {
    await assertPermission(context.supabase, context.userId, "campaigns.create");
    const criteria = normalizeSegmentCriteria(data.criteria as SegmentCriteria);
    const res = await loose(context.supabase)
      .from<Row>("crm_segments")
      .insert({
        name: data.name,
        description: data.description ?? null,
        criteria: segmentCriteriaToDb(criteria) as unknown as Json,
        active: true,
        created_by: context.userId,
      })
      .select("*")
      .single();
    if (res.error) fail("createSegment", res.error, "Não foi possível criar o segmento.");
    return { segment: mapSegment(res.data ?? {}) };
  });

export const updateCrmSegment = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(saveCrmSegmentSchema, data))
  .handler(async ({ context, data }) => {
    await assertPermission(context.supabase, context.userId, "campaigns.edit");
    if (!data.id) throw new Error("Informe o segmento a editar.");
    const db = loose(context.supabase);
    const current = await db.from<Row>("crm_segments").select("*").eq("id", data.id).maybeSingle();
    if (current.error) fail("getSegment", current.error, "Não foi possível ler o segmento.");
    if (!current.data) throw new Error("Segmento não encontrado.");
    if (current.data["active"] === false)
      throw new Error("Segmento arquivado não pode ser editado; reative antes.");
    const criteria = normalizeSegmentCriteria(data.criteria as SegmentCriteria);
    const res = await db
      .from<Row>("crm_segments")
      .update({
        name: data.name,
        description: data.description ?? null,
        criteria: segmentCriteriaToDb(criteria) as unknown as Json,
      })
      .eq("id", data.id)
      .select("*")
      .single();
    if (res.error) fail("updateSegment", res.error, "Não foi possível salvar o segmento.");
    return { segment: mapSegment(res.data ?? {}) };
  });

export const archiveCrmSegment = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(crmIdSchema, data))
  .handler(async ({ context, data }) => {
    await assertPermission(context.supabase, context.userId, "campaigns.archive");
    const res = await loose(context.supabase)
      .from<Row>("crm_segments")
      .update({ active: false })
      .eq("id", data.id)
      .select("*")
      .maybeSingle();
    if (res.error) fail("archiveSegment", res.error, "Não foi possível arquivar o segmento.");
    if (!res.data) throw new Error("Segmento não encontrado.");
    return { ok: true, segment: mapSegment(res.data) };
  });

export const previewCrmSegment = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(previewCrmSegmentSchema, data))
  .handler(async ({ context, data }): Promise<SegmentPreview> => {
    await assertPermission(context.supabase, context.userId, "campaigns.view");
    const db = loose(context.supabase);
    let criteria: SegmentCriteria;
    if (data.criteria) {
      criteria = normalizeSegmentCriteria(data.criteria as SegmentCriteria);
    } else {
      const segmentRes = await db
        .from<Row>("crm_segments")
        .select("criteria")
        .eq("id", data.segmentId!)
        .maybeSingle();
      if (segmentRes.error)
        fail("getSegment", segmentRes.error, "Não foi possível ler o segmento.");
      if (!segmentRes.data) throw new Error("Segmento não encontrado.");
      criteria = segmentCriteriaFromDb(segmentRes.data["criteria"]);
    }
    const res = await db.rpc("crm_segment_preview", {
      _criteria: segmentCriteriaToDb(criteria) as unknown as Json,
    });
    if (res.error) fail("previewSegment", res.error, "Não foi possível pré-visualizar o segmento.");
    const root = asRow(res.data);
    return {
      count: num(root["count"]) ?? 0,
      sampleIds: Array.isArray(root["sample_ids"])
        ? root["sample_ids"].filter((v): v is string => typeof v === "string")
        : [],
    };
  });

// ---------------------------------------------------------------------------
// Campanhas (view/create/edit; enqueue approve; cancelar edit)
// ---------------------------------------------------------------------------

export const listCrmCampaigns = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(listCrmCampaignsSchema, data ?? {}))
  .handler(async ({ context, data }) => {
    await assertPermission(context.supabase, context.userId, "campaigns.view");
    const db = loose(context.supabase);
    let query = db
      .from<Row[]>("crm_campaigns")
      .select("*", { count: "exact" })
      .order("created_at", { ascending: false })
      .range(data.offset, data.offset + data.limit - 1);
    if (data.status) query = query.eq("status", data.status);
    if (data.channel) query = query.eq("channel", data.channel);
    const res = await query;
    if (res.error) fail("listCampaigns", res.error, "Não foi possível listar as campanhas.");
    const rows = res.data ?? [];
    // Nome do segmento p/ a tela (leitura campaigns.view sob RLS).
    const segmentIds = [...new Set(rows.map((r) => str(r["segment_id"])).filter(Boolean))];
    const segmentName = new Map<string, string>();
    if (segmentIds.length) {
      const segmentsRes = await db.from<Row[]>("crm_segments").select("id, name").limit(500);
      for (const s of segmentsRes.data ?? [])
        if (segmentIds.includes(str(s["id"])))
          segmentName.set(String(s["id"]), String(s["name"] ?? ""));
    }
    const campaigns = rows.map((r) =>
      mapCampaign(r, segmentName.get(str(r["segment_id"]) ?? "") ?? null),
    );
    return {
      campaigns,
      total: res.count ?? campaigns.length,
      limit: data.limit,
      offset: data.offset,
    };
  });

function campaignRow(data: {
  name: string;
  type: CampaignType;
  channel: CrmChannel;
  segmentId: string;
  subject?: string | null | undefined;
  body: string;
  couponCode?: string | null | undefined;
  scheduledAt?: string | null | undefined;
}): Record<string, Json> {
  return {
    name: data.name,
    campaign_type: data.type,
    channel: data.channel,
    segment_id: data.segmentId,
    subject: data.subject ?? null,
    body: data.body,
    coupon_code: data.couponCode ?? null,
    scheduled_at: data.scheduledAt ?? null,
    status: data.scheduledAt ? "scheduled" : "draft",
  };
}

export const createCrmCampaign = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(saveCrmCampaignSchema, data))
  .handler(async ({ context, data }) => {
    await assertPermission(context.supabase, context.userId, "campaigns.create");
    const res = await loose(context.supabase)
      .from<Row>("crm_campaigns")
      .insert({ ...campaignRow(data), created_by: context.userId })
      .select("*")
      .single();
    if (res.error) fail("createCampaign", res.error, "Não foi possível criar a campanha.");
    return { campaign: mapCampaign(res.data ?? {}) };
  });

async function getCampaignRow(db: LooseDb, id: string): Promise<Row> {
  const res = await db.from<Row>("crm_campaigns").select("*").eq("id", id).maybeSingle();
  if (res.error) fail("getCampaign", res.error, "Não foi possível ler a campanha.");
  if (!res.data) throw new Error("Campanha não encontrada.");
  return res.data;
}

export const updateCrmCampaign = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(saveCrmCampaignSchema, data))
  .handler(async ({ context, data }) => {
    await assertPermission(context.supabase, context.userId, "campaigns.edit");
    if (!data.id) throw new Error("Informe a campanha a editar.");
    const db = loose(context.supabase);
    const current = mapCampaign(await getCampaignRow(db, data.id));
    if (!isCampaignEditable(current.status))
      throw new Error("Campanha já entrou na fila e não pode mais ser editada.");
    // Guard do banco: conteúdo de agendada só muda voltando a rascunho.
    if (current.status === "scheduled") {
      const back = await db
        .from("crm_campaigns")
        .update({ status: "draft" })
        .eq("id", data.id)
        .eq("status", "scheduled");
      if (back.error) fail("updateCampaign", back.error, "Não foi possível salvar a campanha.");
    }
    const res = await db
      .from<Row>("crm_campaigns")
      .update(campaignRow(data))
      .eq("id", data.id)
      .eq("status", "draft")
      .select("*")
      .maybeSingle();
    if (res.error) fail("updateCampaign", res.error, "Não foi possível salvar a campanha.");
    if (!res.data)
      throw new Error(
        "A campanha mudou de estado enquanto você editava. Recarregue e tente de novo.",
      );
    return { campaign: mapCampaign(res.data) };
  });

export const deleteCrmCampaign = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(crmIdSchema, data))
  .handler(async ({ context, data }) => {
    await assertPermission(context.supabase, context.userId, "campaigns.edit");
    const db = loose(context.supabase);
    const current = mapCampaign(await getCampaignRow(db, data.id));
    if (current.status !== "draft" && current.status !== "cancelled")
      throw new Error("Só rascunho ou campanha cancelada pode ser apagada.");
    const res = await db
      .from("crm_campaigns")
      .delete()
      .eq("id", data.id)
      .eq("status", current.status);
    if (res.error) fail("deleteCampaign", res.error, "Não foi possível apagar a campanha.");
    return { ok: true };
  });

export const enqueueCrmCampaign = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(enqueueCrmCampaignSchema, data))
  .handler(async ({ context, data }): Promise<EnqueueCampaignResult> => {
    await assertPermission(context.supabase, context.userId, "campaigns.approve");
    const db = loose(context.supabase);
    const campaign = mapCampaign(await getCampaignRow(db, data.id));
    if (
      campaign.status === "queued" ||
      campaign.status === "processing" ||
      campaign.status === "completed"
    ) {
      return {
        ok: true,
        campaignId: data.id,
        status: campaign.status,
        segmentCount: 0,
        queued: 0,
        disabled: 0,
        blockedConsent: 0,
        suppressedFrequency: 0,
        suppressed: 0,
        skipped: 0,
        alreadyExisted: 0,
        duplicate: true,
      };
    }
    const res = await db.rpc("crm_enqueue_campaign", { _campaign_id: data.id });
    if (res.error) fail("enqueueCampaign", res.error, "Não foi possível enfileirar a campanha.");
    const root = asRow(res.data);
    const blockedConsent = num(root["blocked_consent"]) ?? 0;
    const suppressedFrequency = num(root["suppressed_frequency"]) ?? 0;
    const disabled = num(root["disabled"]) ?? 0;
    return {
      ok: true,
      campaignId: data.id,
      status: str(root["status"]) ?? "queued",
      segmentCount: num(root["segment_count"]) ?? 0,
      queued: num(root["queued"]) ?? 0,
      disabled,
      blockedConsent,
      suppressedFrequency,
      suppressed: blockedConsent + suppressedFrequency,
      skipped: disabled,
      alreadyExisted: num(root["already_existed"]) ?? 0,
      duplicate: false,
    };
  });

export const cancelCrmCampaign = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(crmIdSchema, data))
  .handler(async ({ context, data }) => {
    await assertPermission(context.supabase, context.userId, "campaigns.edit");
    const db = loose(context.supabase);
    const res = await db.rpc("crm_cancel_campaign", { _campaign_id: data.id });
    if (res.error) fail("cancelCampaign", res.error, "Não foi possível cancelar a campanha.");
    const root = asRow(res.data);
    const campaign = mapCampaign(await getCampaignRow(db, data.id));
    return {
      ok: true,
      duplicate: root["already_cancelled"] === true,
      deliveriesCancelled: num(root["deliveries_cancelled"]) ?? 0,
      campaign,
    };
  });

// ---------------------------------------------------------------------------
// Entregas e relatório (campaigns.view)
// ---------------------------------------------------------------------------

const DELIVERY_COLUMNS =
  "id, campaign_id, user_id, channel, kind, status, attempts, max_attempts, last_error, next_attempt_at, scheduled_at, sent_at, delivered_at, created_at, updated_at";

export const listCrmCampaignDeliveries = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(listCrmDeliveriesSchema, data))
  .handler(async ({ context, data }) => {
    await assertPermission(context.supabase, context.userId, "campaigns.view");
    let query = loose(context.supabase)
      .from<Row[]>("crm_deliveries")
      .select(DELIVERY_COLUMNS, { count: "exact" })
      .eq("campaign_id", data.campaignId)
      .order("created_at", { ascending: false })
      .range(data.offset, data.offset + data.limit - 1);
    if (data.status) query = query.eq("status", data.status);
    const res = await query;
    if (res.error) fail("listDeliveries", res.error, "Não foi possível listar as entregas.");
    const deliveries = (res.data ?? []).map(mapDelivery);
    return {
      deliveries,
      total: res.count ?? deliveries.length,
      limit: data.limit,
      offset: data.offset,
    };
  });

const REPORT_READ_LIMIT = 10_000;

export const getCrmCampaignReport = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(crmCampaignReportSchema, data))
  .handler(async ({ context, data }): Promise<CrmCampaignReport> => {
    await assertPermission(context.supabase, context.userId, "campaigns.view");
    const res = await loose(context.supabase)
      .from<Row[]>("crm_deliveries")
      .select("status", { count: "exact" })
      .eq("campaign_id", data.campaignId)
      .limit(REPORT_READ_LIMIT);
    if (res.error) fail("campaignReport", res.error, "Não foi possível gerar o relatório.");
    const statuses = (res.data ?? []).map((r) => String(r["status"] ?? ""));
    const summary = summarizeDeliveries(statuses);
    const total = res.count ?? summary.total;
    return {
      campaignId: data.campaignId,
      total,
      byStatus: summary.byStatus,
      deliveryRate: summary.deliveryRate,
      failureRate: summary.failureRate,
      truncated: total > statuses.length,
    };
  });

// ---------------------------------------------------------------------------
// Provedores externos (settings.view / settings.edit)
// ---------------------------------------------------------------------------

export const getCrmProviderSettings = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<{ settings: CrmProviderSettings }> => {
    await assertPermission(context.supabase, context.userId, "settings.view");
    const res = await loose(context.supabase)
      .from<Row>("notification_provider_settings")
      .select("*")
      .eq("id", true)
      .maybeSingle();
    if (res.error) fail("getProviderSettings", res.error, "Não foi possível ler os provedores.");
    return { settings: mapProviderSettings(res.data) };
  });

export const updateCrmProviderSettings = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(updateCrmProviderSettingsSchema, data))
  .handler(async ({ context, data }): Promise<{ settings: CrmProviderSettings }> => {
    await assertPermission(context.supabase, context.userId, "settings.edit");
    // Revalida no servidor (schema + CHECK do banco também impõem):
    // canal ligado exige provider + secret_ref. Salvar NÃO liga adapter.
    for (const [channel, config] of Object.entries(data) as [string, unknown][]) {
      if (channel === "frequencyCapMax" || channel === "frequencyCapDays") continue;
      const c = config as { enabled: boolean; provider: string | null; secretRef: string | null };
      if (c.enabled && (!c.provider || !c.secretRef))
        throw new Error(`Canal ${channel} ligado exige provedor e secret_ref configurados.`);
    }
    const res = await loose(context.supabase)
      .from<Row>("notification_provider_settings")
      .update({
        email_enabled: data.email.enabled,
        email_provider: data.email.provider,
        email_secret_ref: data.email.secretRef,
        whatsapp_enabled: data.whatsapp.enabled,
        whatsapp_provider: data.whatsapp.provider,
        whatsapp_secret_ref: data.whatsapp.secretRef,
        push_enabled: data.push.enabled,
        push_provider: data.push.provider,
        push_secret_ref: data.push.secretRef,
        frequency_cap_max: data.frequencyCapMax,
        frequency_cap_days: data.frequencyCapDays,
        updated_by: context.userId,
      })
      .eq("id", true)
      .select("*")
      .maybeSingle();
    if (res.error)
      fail("updateProviderSettings", res.error, "Não foi possível salvar os provedores.");
    if (!res.data) throw new Error(CRM_MIGRATION_MESSAGE);
    return { settings: mapProviderSettings(res.data) };
  });

// ---------------------------------------------------------------------------
// Suporte — equipe (customers.view ler; customers.edit atualizar/responder)
// ---------------------------------------------------------------------------

const escapeIlike = (value: string): string => value.replace(/[%_\\]/g, "\\$&");

export const listSupportTicketsAdmin = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(listSupportTicketsAdminSchema, data ?? {}))
  .handler(async ({ context, data }) => {
    await assertPermission(context.supabase, context.userId, "customers.view");
    let query = loose(context.supabase)
      .from<Row[]>("support_tickets")
      .select("*", { count: "exact" })
      .order("last_message_at", { ascending: false })
      .range(data.offset, data.offset + data.limit - 1);
    if (data.status) query = query.eq("status", data.status);
    if (data.priority) query = query.eq("priority", data.priority);
    if (data.category) query = query.eq("category", data.category);
    if (data.search) query = query.ilike("subject", `%${escapeIlike(data.search)}%`);
    const res = await query;
    if (res.error) fail("listTicketsAdmin", res.error, "Não foi possível listar os chamados.");
    const tickets = (res.data ?? []).map(mapTicket);
    return { tickets, total: res.count ?? tickets.length, limit: data.limit, offset: data.offset };
  });

async function getTicketDetail(
  db: LooseDb,
  ticketId: string,
  options: { customerUserId?: string; includeInternal: boolean },
): Promise<SupportTicketDetail> {
  let ticketQuery = db.from<Row>("support_tickets").select("*").eq("id", ticketId);
  if (options.customerUserId) ticketQuery = ticketQuery.eq("customer_id", options.customerUserId);
  const ticketRes = await ticketQuery.maybeSingle();
  if (ticketRes.error) fail("getTicket", ticketRes.error, "Não foi possível ler o chamado.");
  if (!ticketRes.data) throw new Error("Chamado não encontrado.");
  let messagesQuery = db
    .from<Row[]>("support_messages")
    .select("*")
    .eq("ticket_id", ticketId)
    .order("created_at", { ascending: true })
    .limit(500);
  if (!options.includeInternal) messagesQuery = messagesQuery.eq("visibility", "customer");
  const messagesRes = await messagesQuery;
  if (messagesRes.error)
    fail("getTicketMessages", messagesRes.error, "Não foi possível ler as mensagens.");
  return {
    ticket: mapTicket(ticketRes.data),
    messages: (messagesRes.data ?? []).map(mapTicketMessage),
  };
}

export const getSupportTicketAdmin = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(crmIdSchema, data))
  .handler(async ({ context, data }): Promise<SupportTicketDetail> => {
    await assertPermission(context.supabase, context.userId, "customers.view");
    return getTicketDetail(loose(context.supabase), data.id, { includeInternal: true });
  });

export const updateSupportTicketAdmin = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(updateSupportTicketAdminSchema, data))
  .handler(async ({ context, data }) => {
    await assertPermission(context.supabase, context.userId, "customers.edit");
    const db = loose(context.supabase);
    const currentRes = await db
      .from<Row>("support_tickets")
      .select("id, status")
      .eq("id", data.id)
      .maybeSingle();
    if (currentRes.error) fail("getTicket", currentRes.error, "Não foi possível ler o chamado.");
    if (!currentRes.data) throw new Error("Chamado não encontrado.");
    const currentStatus = isTicketStatus(currentRes.data["status"])
      ? currentRes.data["status"]
      : "open";
    let nextStatus: TicketStatus | null = data.status ?? null;
    if (nextStatus === currentStatus) nextStatus = null;
    else if (nextStatus && !canTransitionTicket(currentStatus, nextStatus, "staff"))
      throw new Error("Transição de status não permitida para este chamado.");

    let ticket: SupportTicket | null = null;
    if (nextStatus || data.priority || data.assignedTo !== undefined) {
      const res = await db.rpc("support_admin_update", {
        _ticket_id: data.id,
        _status: nextStatus,
        _priority: data.priority ?? null,
        _assignee_id: data.assignedTo ?? null,
        _clear_assignee: data.assignedTo === null,
      });
      if (res.error) fail("updateTicketAdmin", res.error, "Não foi possível atualizar o chamado.");
    }
    if (data.internalNote) {
      const noteRes = await db.rpc("support_reply_ticket", {
        _ticket_id: data.id,
        _body: data.internalNote,
        _internal: true,
      });
      if (noteRes.error)
        fail("ticketInternalNote", noteRes.error, "Não foi possível salvar a nota interna.");
    }
    const detail = await getTicketDetail(db, data.id, { includeInternal: true });
    ticket = detail.ticket;
    return { ok: true, ticket };
  });

export const replySupportTicketAdmin = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(replySupportTicketSchema, data))
  .handler(async ({ context, data }) => {
    await assertPermission(context.supabase, context.userId, "customers.edit");
    const res = await loose(context.supabase).rpc("support_reply_ticket", {
      _ticket_id: data.id,
      _body: data.body,
      _internal: false,
    });
    if (res.error) fail("replyTicketAdmin", res.error, "Não foi possível responder o chamado.");
    const root = asRow(res.data);
    return {
      ok: true,
      duplicate: false,
      messageId: str(root["message_id"]),
      status: str(root["status"]),
    };
  });

// ---------------------------------------------------------------------------
// Suporte — cliente (próprios chamados; posse no banco/RLS)
// ---------------------------------------------------------------------------

export const listMySupportTickets = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(listMySupportTicketsSchema, data ?? {}))
  .handler(async ({ context, data }) => {
    const res = await loose(context.supabase)
      .from<Row[]>("support_tickets")
      .select("*", { count: "exact" })
      .eq("customer_id", context.userId)
      .order("last_message_at", { ascending: false })
      .range(data.offset, data.offset + data.limit - 1);
    if (res.error) fail("listMyTickets", res.error, "Não foi possível listar seus chamados.");
    const tickets = (res.data ?? []).map(mapTicket);
    return { tickets, total: res.count ?? tickets.length, limit: data.limit, offset: data.offset };
  });

export const getMySupportTicket = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(crmIdSchema, data))
  .handler(async ({ context, data }): Promise<SupportTicketDetail> => {
    // Nota interna nunca entra na visão do cliente.
    return getTicketDetail(loose(context.supabase), data.id, {
      customerUserId: context.userId,
      includeInternal: false,
    });
  });

export const createSupportTicket = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(createSupportTicketSchema, data))
  .handler(async ({ context, data }) => {
    const res = await loose(context.supabase).rpc("support_create_ticket", {
      _order_id: data.orderId ?? null,
      _category: data.category,
      _priority: data.priority,
      _subject: data.subject,
      _body: data.body,
    });
    if (res.error) fail("createTicket", res.error, "Não foi possível abrir o chamado.");
    const root = asRow(res.data);
    return {
      ok: true,
      duplicate: false,
      ticket: mapTicket({
        ...root,
        id: root["ticket_id"],
        customer_id: context.userId,
        subject: data.subject,
      }),
    };
  });

export const replyMySupportTicket = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(replySupportTicketSchema, data))
  .handler(async ({ context, data }) => {
    const res = await loose(context.supabase).rpc("support_reply_ticket", {
      _ticket_id: data.id,
      _body: data.body,
      _internal: false,
    });
    if (res.error) fail("replyMyTicket", res.error, "Não foi possível enviar sua resposta.");
    const root = asRow(res.data);
    return {
      ok: true,
      duplicate: false,
      messageId: str(root["message_id"]),
      status: str(root["status"]),
    };
  });

// ---------------------------------------------------------------------------
// Consentimento do próprio cliente (RPC crm_set_marketing_consent)
// ---------------------------------------------------------------------------

const CONSENT_CHANNELS: CrmChannel[] = ["in_app", "email", "whatsapp", "push"];

function mapConsentRow(row: Row | null): MyCrmConsent[] {
  const r = row ?? {};
  return CONSENT_CHANNELS.map((channel) => {
    const marketing = r[`marketing_${channel}`] === true;
    const channelOn = channel === "in_app" ? true : r[`channel_${channel}`] === true;
    const optoutAt = str(r[`marketing_${channel}_optout_at`]);
    return {
      channel,
      state: marketing && channelOn ? "granted" : optoutAt ? "denied" : "unknown",
      consentAt: str(r[`marketing_${channel}_consent_at`]),
      optoutAt,
    } satisfies MyCrmConsent;
  });
}

async function readMyConsent(db: LooseDb, userId: string): Promise<MyCrmConsent[]> {
  const res = await db
    .from<Row>("notification_preferences")
    .select(
      "marketing_in_app, marketing_email, marketing_whatsapp, marketing_push, channel_email, channel_whatsapp, channel_push, marketing_in_app_consent_at, marketing_in_app_optout_at, marketing_email_consent_at, marketing_email_optout_at, marketing_whatsapp_consent_at, marketing_whatsapp_optout_at, marketing_push_consent_at, marketing_push_optout_at",
    )
    .eq("user_id", userId)
    .maybeSingle();
  if (res.error) fail("myConsent", res.error, "Não foi possível ler suas preferências.");
  return mapConsentRow(res.data);
}

export const getMyCrmConsent = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<{ consents: MyCrmConsent[] }> => {
    return { consents: await readMyConsent(loose(context.supabase), context.userId) };
  });

export const setMyCrmConsent = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(setMyCrmConsentSchema, data))
  .handler(async ({ context, data }): Promise<{ consents: MyCrmConsent[] }> => {
    const db = loose(context.supabase);
    const res = await db.rpc("crm_set_marketing_consent", {
      _channel: data.channel,
      _enabled: data.granted,
    });
    if (res.error) fail("setMyConsent", res.error, "Não foi possível salvar sua preferência.");
    return { consents: await readMyConsent(db, context.userId) };
  });

export const getMyBirthDate = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<{ birthDate: string | null }> => {
    const res = await loose(context.supabase)
      .from("profiles")
      .select("birth_date")
      .eq("id", context.userId)
      .maybeSingle();
    if (res.error) fail("getMyBirthDate", res.error, "Não foi possível carregar seu aniversário.");
    const row = res.data as { birth_date?: string | null } | null;
    return { birthDate: row?.birth_date ?? null };
  });

export const setMyBirthDate = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(setMyBirthDateSchema, data))
  .handler(async ({ context, data }): Promise<{ birthDate: string | null }> => {
    if (data.birthDate && data.birthDate > new Date().toISOString().slice(0, 10))
      throw new Error("Data de nascimento não pode ser futura.");
    const res = await loose(context.supabase)
      .from("profiles")
      .update({ birth_date: data.birthDate })
      .eq("id", context.userId)
      .select("birth_date")
      .maybeSingle();
    if (res.error) fail("setMyBirthDate", res.error, "Não foi possível salvar seu aniversário.");
    return { birthDate: data.birthDate };
  });
