import { redactForLog } from "@/lib/security-core";
import { createServerFn } from "@tanstack/react-start";
import { assertPermission } from "@/lib/rbac-server";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, Json } from "@/integrations/supabase/types";
import { parseOrThrow } from "@/lib/admin-schemas";
import {
  INTEGRATION_MIGRATION_MESSAGE,
  authorityFor,
  canConnect,
  connectionReadiness,
  getIntegrationDiagnosticSchema,
  getIntegrationOverviewSchema,
  isMissingIntegrationMigrationError,
  listIntegrationDivergencesSchema,
  listIntegrationLinksSchema,
  listIntegrationLogsSchema,
  listIntegrationQueueSchema,
  requeueIntegrationEventSchema,
  saveIntegrationConnectionSchema,
  startIntegrationReconciliationSchema,
  type GetIntegrationDiagnosticInput,
  type GetIntegrationOverviewInput,
  type IntegrationAuthority,
  type IntegrationDomain,
  type ListIntegrationDivergencesInput,
  type ListIntegrationLinksInput,
  type ListIntegrationLogsInput,
  type ListIntegrationQueueInput,
  type RequeueIntegrationEventInput,
  type SaveIntegrationConnectionInput,
  type StartIntegrationReconciliationInput,
} from "@/lib/integration-schemas";

/**
 * Fase 21 — módulo de integração ERP/PDV (server functions do painel).
 *
 * Contrato de banco: migration 0012 (drizzle/migrations/
 * 0012_fase21_integracao_erp_pdv.sql, ainda NÃO aplicada; aplicar
 * depois da 0011). Tabelas integration_connections/_entity_links/
 * _outbox/_inbox/_logs/_reconciliation_runs/_divergences e RPCs
 * enqueue/claim/ack/fail/requeue/record_inbox/
 * apply_integration_stock_movement/start_integration_reconciliation.
 * Os tipos gerados ainda não conhecem essas tabelas: acesso por tipos
 * locais com cast controlado (LooseDb), como em stock.functions.ts.
 *
 * Honestidade de estado: sem a migration, o overview devolve
 * migration_applied=false e connected=false (nunca simula integração);
 * as demais funções falham com INTEGRATION_MIGRATION_MESSAGE. Conexão
 * 'connected' só existe com homologação + docs + credencial (schema e
 * CHECK do banco); o diagnóstico NÃO faz ping no ERP — adapter real é
 * outra unidade, então ele reporta configuração/fila, não "online".
 *
 * Admin: requireSupabaseAuth + has_role(admin) no servidor, RLS
 * reforça, sem service role no painel. Despacho/recebimento de evento
 * é server-to-server (service_role nas RPCs), nunca pelo browser.
 * Segredo nunca passa por aqui: só secret_ref (nome da variável/cofre).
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
  neq(column: string, value: unknown): LooseQuery<T>;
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

const loose = (db: Db): LooseDb => db as unknown as LooseDb;

// ---------------------------------------------------------------------------
// Tipos locais das tabelas da 0012
// ---------------------------------------------------------------------------

export interface IntegrationConnectionRow {
  id: string;
  store_id: string | null;
  name: string;
  provider: string;
  adapter: string;
  status: string;
  authority: IntegrationAuthority;
  secret_ref: string | null;
  config: Record<string, Json>;
  docs_received: boolean;
  credentials_configured: boolean;
  homologated_at: string | null;
  last_sync_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface IntegrationQueueRow {
  id: string;
  connection_id: string;
  event_id: string;
  idempotency_key: string;
  event_type: string;
  entity_type: string;
  entity_id: string;
  sequence: number | null;
  status: string;
  attempts: number;
  max_attempts: number;
  next_attempt_at: string;
  last_error: string | null;
  payload: Record<string, Json>;
  created_at: string;
  updated_at: string;
}

export interface IntegrationLogRow {
  id: string;
  connection_id: string | null;
  level: string;
  event_type: string | null;
  entity_type: string | null;
  entity_id: string | null;
  message: string;
  details: Record<string, Json>;
  created_at: string;
}

export interface IntegrationLinkRow {
  id: string;
  connection_id: string;
  entity_type: string;
  local_id: string;
  external_id: string | null;
  sku: string | null;
  ean: string | null;
  status: string;
  last_synced_version: number;
  last_synced_hash: string | null;
  last_synced_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface IntegrationDivergenceRow {
  id: string;
  run_id: string;
  connection_id: string;
  entity_type: string;
  local_id: string | null;
  external_id: string | null;
  divergence_type: string;
  severity: string;
  status: string;
  details: Record<string, Json>;
  created_at: string;
  updated_at: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const RPC_ERROR_LABELS: Record<string, string> = {
  forbidden: "Sem permissão para esta operação de integração.",
  connection_not_found: "Conexão de integração não encontrada.",
  outbox_not_found: "Evento de saída não encontrado.",
  inbox_not_found: "Evento de entrada não encontrado.",
  invalid_scope: "Escopo de reconciliação inválido.",
  invalid_event: "Evento de integração inválido.",
  invalid_payload: "Payload de integração inválido (objeto sem segredo).",
  payload_too_large: "Payload de integração excede o limite.",
};

function dbFail(where: string, error: DbError, userMessage: string): never {
  console.error(`[integration] ${where}`, error.code ?? "", redactForLog(error.message ?? ""));
  if (isMissingIntegrationMigrationError(error)) throw new Error(INTEGRATION_MIGRATION_MESSAGE);
  const label = error.message ? RPC_ERROR_LABELS[error.message.trim()] : undefined;
  if (label) throw new Error(label);
  throw new Error(userMessage);
}

function countByStatus(rows: readonly { status: string }[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const row of rows) counts[row.status] = (counts[row.status] ?? 0) + 1;
  return counts;
}

async function listConnections(
  db: Db,
  storeId?: string | null,
): Promise<LooseResult<IntegrationConnectionRow[]>> {
  let q = loose(db)
    .from<IntegrationConnectionRow[]>("integration_connections")
    .select("*")
    .order("created_at", { ascending: true })
    .limit(200);
  if (storeId) q = q.or(`store_id.eq.${storeId},store_id.is.null`);
  return q;
}

// ---------------------------------------------------------------------------
// Overview honesto: migration ausente e "não conectado" são estados
// reportados, não erro nem simulação.
// ---------------------------------------------------------------------------

export const getIntegrationOverview = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: GetIntegrationOverviewInput) =>
    parseOrThrow(getIntegrationOverviewSchema, d ?? {}),
  )
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "integrations.view");
    const connections = await listConnections(db, data.store_id);
    if (connections.error) {
      if (isMissingIntegrationMigrationError(connections.error)) {
        return {
          migration_applied: false,
          migrationApplied: false,
          connected: false,
          status: "migration_missing" as const,
          message: INTEGRATION_MIGRATION_MESSAGE,
          connections: [] as IntegrationConnectionRow[],
          queue: { outbox: {}, inbox: {} },
          counts: {} as Record<string, number>,
          logs: [] as IntegrationLogRow[],
          diagnostics: [
            { label: "Migration 0012", value: "não aplicada neste ambiente" },
            { label: "Conexão com ERP/PDV", value: "não conectado" },
          ],
          open_divergences: 0,
        };
      }
      dbFail("overview", connections.error, "Não foi possível carregar as integrações.");
    }
    const rows = connections.data ?? [];
    const [outbox, inbox, divergences, links, products, logs] = await Promise.all([
      loose(db)
        .from<{ status: string; entity_type: string }[]>("integration_outbox")
        .select("status, entity_type")
        .limit(5000),
      loose(db).from<{ status: string }[]>("integration_inbox").select("status").limit(5000),
      loose(db)
        .from<{ id: string }[]>("integration_reconciliation_divergences")
        .select("id")
        .eq("status", "open")
        .limit(5000),
      loose(db)
        .from<{ local_id: string }[]>("integration_entity_links")
        .select("local_id")
        .eq("entity_type", "product")
        .limit(5000),
      db.from("products").select("id").eq("active", true).limit(5000),
      loose(db)
        .from<IntegrationLogRow[]>("integration_logs")
        .select("*")
        .order("created_at", { ascending: false })
        .limit(20),
    ]);
    if (outbox.error) dbFail("overviewOutbox", outbox.error, "Não foi possível carregar a fila.");
    if (inbox.error) dbFail("overviewInbox", inbox.error, "Não foi possível carregar a fila.");
    const connected = rows.some((row) => row.status === "connected");
    const outboxCounts = countByStatus(outbox.data ?? []);
    const inboxCounts = countByStatus(inbox.data ?? []);
    const linkedIds = new Set((links.data ?? []).map((link) => link.local_id));
    const activeIds = (products.data ?? []).map((product) => product.id);
    const counts = {
      linked_products: activeIds.filter((id) => linkedIds.has(id)).length,
      unlinked_products: activeIds.filter((id) => !linkedIds.has(id)).length,
      divergences: divergences.data?.length ?? 0,
      pending_orders: (outbox.data ?? []).filter(
        (row) =>
          row.entity_type === "order" && ["pending", "retry", "processing"].includes(row.status),
      ).length,
      queue_pending:
        (outboxCounts["pending"] ?? 0) +
        (outboxCounts["retry"] ?? 0) +
        (inboxCounts["pending"] ?? 0),
      queue_failed: (outboxCounts["retry"] ?? 0) + (inboxCounts["retry"] ?? 0),
      queue_dead_letter: (outboxCounts["dead_letter"] ?? 0) + (inboxCounts["dead_letter"] ?? 0),
    };
    return {
      migration_applied: true,
      migrationApplied: true,
      connected,
      status: connected
        ? ("connected" as const)
        : rows.length
          ? ("not_connected" as const)
          : ("no_connection" as const),
      message: connected
        ? "Há conexão de integração ativa (homologada)."
        : rows.length
          ? "Nenhuma conexão ativa: integração não conectada."
          : "Nenhuma conexão de integração configurada.",
      connections: rows.map((row) => ({
        ...row,
        can_connect: canConnect(row),
        missing_for_connection: connectionReadiness(row),
      })),
      queue: { outbox: outboxCounts, inbox: inboxCounts },
      counts,
      logs: logs.data ?? [],
      diagnostics: [
        { label: "Migration 0012", value: "aplicada neste ambiente" },
        {
          label: "Conexão com ERP/PDV",
          value: connected ? "conectado (homologado)" : "não conectado",
        },
        {
          label: "Ping ao ERP/PDV",
          value: "não realizado nesta unidade (diagnóstico é de configuração e fila)",
        },
      ],
      open_divergences: divergences.data?.length ?? 0,
    };
  });

// ---------------------------------------------------------------------------
// Salvar conexão: nunca ativa 'connected' sem as três flags (schema +
// CHECK). last_sync_at/last_error são do despachante, não do painel.
// ---------------------------------------------------------------------------

export const saveIntegrationConnection = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: SaveIntegrationConnectionInput) =>
    parseOrThrow(saveIntegrationConnectionSchema, d),
  )
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "integrations.edit");
    // Update preserva o que foi omitido (salvar configuração não
    // desconecta nem apaga homologação); criação nasce disconnected.
    let existing: IntegrationConnectionRow | null = null;
    if (data.id) {
      const found = await loose(db)
        .from<IntegrationConnectionRow>("integration_connections")
        .select("*")
        .eq("id", data.id)
        .maybeSingle();
      if (found.error)
        dbFail("saveConnectionRead", found.error, "Não foi possível carregar a conexão.");
      if (!found.data) throw new Error("Conexão de integração não encontrada.");
      existing = found.data;
    }
    const merged = {
      status: data.status ?? existing?.status ?? "disconnected",
      docs_received: data.docs_received ?? existing?.docs_received ?? false,
      credentials_configured:
        data.credentials_configured ?? existing?.credentials_configured ?? false,
      homologated_at:
        data.homologated_at !== undefined
          ? data.homologated_at
          : (existing?.homologated_at ?? null),
    };
    if (merged.status === "connected" && connectionReadiness(merged).length) {
      throw new Error(
        "Conexão só pode ficar 'connected' com homologação registrada, documentação recebida e credencial configurada.",
      );
    }
    const row: Record<string, Json> = {
      store_id: data.store_id !== undefined ? data.store_id : (existing?.store_id ?? null),
      name: data.name,
      provider: data.provider,
      adapter: data.adapter,
      status: merged.status,
      authority: data.authority ?? existing?.authority ?? {},
      secret_ref: data.secret_ref !== undefined ? data.secret_ref : (existing?.secret_ref ?? null),
      // Config informada substitui (limpar endpoint no painel funciona);
      // omitida preserva a gravada.
      config: data.config ?? existing?.config ?? {},
      docs_received: merged.docs_received,
      credentials_configured: merged.credentials_configured,
      homologated_at: merged.homologated_at,
      updated_by: context.userId,
    };
    const q = data.id
      ? loose(db)
          .from<IntegrationConnectionRow>("integration_connections")
          .update(row)
          .eq("id", data.id)
          .select("*")
      : loose(db)
          .from<IntegrationConnectionRow>("integration_connections")
          .insert({ ...row, created_by: context.userId })
          .select("*");
    const { data: saved, error } = await q.single();
    if (error) {
      if (error.code === "23514") {
        throw new Error(
          "Conexão só pode ficar 'connected' com homologação registrada, documentação recebida e credencial configurada.",
        );
      }
      dbFail("saveConnection", error, "Não foi possível salvar a conexão de integração.");
    }
    return { ok: true, connection: saved };
  });

// ---------------------------------------------------------------------------
// Listagens do painel (fila, logs, vínculos, divergências)
// ---------------------------------------------------------------------------

export const listIntegrationQueue = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: ListIntegrationQueueInput) =>
    parseOrThrow(listIntegrationQueueSchema, d ?? {}),
  )
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "integrations.view");
    const table = data.direction === "inbox" ? "integration_inbox" : "integration_outbox";
    let q = loose(db)
      .from<IntegrationQueueRow[]>(table)
      .select("*", { count: "exact" })
      .order("created_at", { ascending: false })
      .range(data.offset, data.offset + data.limit - 1);
    if (data.connection_id) q = q.eq("connection_id", data.connection_id);
    if (data.status) q = q.eq("status", data.status);
    if (data.entity_type) q = q.eq("entity_type", data.entity_type);
    if (data.event_type) q = q.eq("event_type", data.event_type);
    const { data: rows, error, count } = await q;
    if (error) dbFail("listQueue", error, "Não foi possível carregar a fila de integração.");
    return {
      direction: data.direction,
      items: (rows ?? []).map((row) => ({
        ...row,
        direction: data.direction,
        next_retry_at: row.next_attempt_at,
      })),
      total: count ?? rows?.length ?? 0,
    };
  });

export const listIntegrationLogs = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: ListIntegrationLogsInput) => parseOrThrow(listIntegrationLogsSchema, d ?? {}))
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "integrations.view");
    let q = loose(db)
      .from<IntegrationLogRow[]>("integration_logs")
      .select("*", { count: "exact" })
      .order("created_at", { ascending: false })
      .range(data.offset, data.offset + data.limit - 1);
    if (data.connection_id) q = q.eq("connection_id", data.connection_id);
    if (data.level) q = q.eq("level", data.level);
    const { data: rows, error, count } = await q;
    if (error) dbFail("listLogs", error, "Não foi possível carregar os logs de integração.");
    return { items: rows ?? [], total: count ?? rows?.length ?? 0 };
  });

export const listIntegrationLinks = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: ListIntegrationLinksInput) =>
    parseOrThrow(listIntegrationLinksSchema, d ?? {}),
  )
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "integrations.view");
    let q = loose(db)
      .from<IntegrationLinkRow[]>("integration_entity_links")
      .select("*", { count: "exact" })
      .order("entity_type", { ascending: true })
      .order("local_id", { ascending: true })
      .range(data.offset, data.offset + data.limit - 1);
    if (data.connection_id) q = q.eq("connection_id", data.connection_id);
    if (data.entity_type) q = q.eq("entity_type", data.entity_type);
    if (data.status) q = q.eq("status", data.status);
    if (data.search) {
      const term = data.search.replace(/[%_,()]/g, " ").trim();
      if (term) {
        q = q.or(
          `local_id.ilike.%${term}%,external_id.ilike.%${term}%,sku.ilike.%${term}%,ean.ilike.%${term}%`,
        );
      }
    }
    const { data: rows, error, count } = await q;
    if (error) dbFail("listLinks", error, "Não foi possível carregar os vínculos.");
    return { items: rows ?? [], total: count ?? rows?.length ?? 0 };
  });

export const listIntegrationDivergences = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: ListIntegrationDivergencesInput) =>
    parseOrThrow(listIntegrationDivergencesSchema, d ?? {}),
  )
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "integrations.view");
    let q = loose(db)
      .from<IntegrationDivergenceRow[]>("integration_reconciliation_divergences")
      .select("*", { count: "exact" })
      .order("created_at", { ascending: false })
      .range(data.offset, data.offset + data.limit - 1);
    if (data.connection_id) q = q.eq("connection_id", data.connection_id);
    if (data.run_id) q = q.eq("run_id", data.run_id);
    if (data.status) q = q.eq("status", data.status);
    if (data.severity) q = q.eq("severity", data.severity);
    const { data: rows, error, count } = await q;
    if (error) dbFail("listDivergences", error, "Não foi possível carregar as divergências.");
    return { items: rows ?? [], total: count ?? rows?.length ?? 0 };
  });

// ---------------------------------------------------------------------------
// Requeue manual e reconciliação: RPC auditada (admin), nunca UPDATE
// direto na fila pelo painel.
// ---------------------------------------------------------------------------

export const requeueIntegrationEvent = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: RequeueIntegrationEventInput) =>
    parseOrThrow(requeueIntegrationEventSchema, d),
  )
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "integrations.edit");
    const fn =
      data.direction === "inbox" ? "requeue_integration_inbox" : "requeue_integration_outbox";
    const args =
      data.direction === "inbox"
        ? { _inbox_id: data.id, _reason: data.reason ?? null }
        : { _outbox_id: data.id, _reason: data.reason ?? null };
    const { data: result, error } = await loose(db).rpc(fn, args);
    if (error) dbFail("requeue", error, "Não foi possível reenfileirar o evento.");
    const outcome = (result ?? {}) as { ok?: boolean; error?: string; status?: string };
    if (!outcome.ok) {
      throw new Error(
        outcome.error === "already_acked"
          ? "Evento já confirmado pelo destino não volta para a fila."
          : outcome.error === "already_processed"
            ? "Evento já processado não volta para a fila."
            : "Não foi possível reenfileirar o evento.",
      );
    }
    return { ok: true, direction: data.direction, status: outcome.status ?? "pending" };
  });

export const startIntegrationReconciliation = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: StartIntegrationReconciliationInput) =>
    parseOrThrow(startIntegrationReconciliationSchema, d),
  )
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "integrations.edit");
    const { data: result, error } = await loose(db).rpc("start_integration_reconciliation", {
      _connection_id: data.connection_id,
      _scope: data.scope,
    });
    if (error) dbFail("reconciliation", error, "Não foi possível iniciar a reconciliação.");
    return result as {
      ok: boolean;
      run_id: string;
      status: string;
      scope: string;
      checked_products: number;
      checked_links: number;
      divergences: Record<string, number>;
      external_snapshot_received: boolean;
    };
  });

// ---------------------------------------------------------------------------
// Diagnóstico: configuração, prontidão e fila — sem ping inventado.
// 'connected' aqui é estado configurado/homologado, não prova de que o
// ERP respondeu agora (adapter/despachante é outra unidade).
// ---------------------------------------------------------------------------

export interface IntegrationDiagnosticCheck {
  key: string;
  status: "ok" | "warn" | "error" | "unknown";
  message: string;
}

export const getIntegrationDiagnostic = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: GetIntegrationDiagnosticInput) =>
    parseOrThrow(getIntegrationDiagnosticSchema, d ?? {}),
  )
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "integrations.view");
    const connections = await listConnections(db);
    if (connections.error) {
      if (isMissingIntegrationMigrationError(connections.error)) {
        return {
          migration_applied: false,
          connected: false,
          live_probe: "not_performed" as const,
          message: INTEGRATION_MIGRATION_MESSAGE,
          connections: [] as never[],
        };
      }
      dbFail("diagnostic", connections.error, "Não foi possível diagnosticar a integração.");
    }
    const rows = (connections.data ?? []).filter(
      (row) => !data.connection_id || row.id === data.connection_id,
    );
    if (data.connection_id && !rows.length) {
      throw new Error("Conexão de integração não encontrada.");
    }
    const diagnostics = [];
    for (const connection of rows) {
      const [outbox, inbox] = await Promise.all([
        loose(db)
          .from<{ status: string }[]>("integration_outbox")
          .select("status")
          .eq("connection_id", connection.id)
          .limit(5000),
        loose(db)
          .from<{ status: string }[]>("integration_inbox")
          .select("status")
          .eq("connection_id", connection.id)
          .limit(5000),
      ]);
      if (outbox.error) dbFail("diagnosticOutbox", outbox.error, "Diagnóstico incompleto.");
      if (inbox.error) dbFail("diagnosticInbox", inbox.error, "Diagnóstico incompleto.");
      const outboxCounts = countByStatus(outbox.data ?? []);
      const inboxCounts = countByStatus(inbox.data ?? []);
      const missing = connectionReadiness(connection);
      const domains: IntegrationDomain[] = ["catalog", "price", "promo", "stock", "orders"];
      const checks: IntegrationDiagnosticCheck[] = [
        {
          key: "migration",
          status: "ok",
          message: "Migration 0012 aplicada neste ambiente.",
        },
        {
          key: "status",
          status:
            connection.status === "connected"
              ? "ok"
              : connection.status === "error"
                ? "error"
                : "warn",
          message:
            connection.status === "connected"
              ? "Conexão marcada como connected (homologada)."
              : `Conexão em '${connection.status}': integração não conectada.`,
        },
        {
          key: "readiness",
          status: missing.length ? "warn" : "ok",
          message: missing.length
            ? `Falta para conectar: ${missing.join(", ")}.`
            : "Documentação, credencial e homologação registrados.",
        },
        {
          key: "secret_ref",
          status: connection.secret_ref ? "ok" : "warn",
          message: connection.secret_ref
            ? `Segredo referenciado por nome (${connection.secret_ref}); valor fora do banco.`
            : "Nenhum secret_ref configurado (só o nome da variável/cofre).",
        },
        {
          key: "queue",
          status:
            (outboxCounts["dead_letter"] ?? 0) + (inboxCounts["dead_letter"] ?? 0) ? "error" : "ok",
          message: `Fila de saída ${JSON.stringify(outboxCounts)}; entrada ${JSON.stringify(inboxCounts)}.`,
        },
        {
          key: "last_sync",
          status: connection.last_sync_at ? "ok" : "unknown",
          message: connection.last_sync_at
            ? `Última sincronização registrada em ${connection.last_sync_at}.`
            : "Nenhuma sincronização registrada ainda.",
        },
        {
          key: "live_probe",
          status: "unknown",
          message:
            "Sem ping ao ERP/PDV nesta unidade: diagnóstico é de configuração e fila, não prova de resposta do sistema externo.",
        },
      ];
      diagnostics.push({
        connection_id: connection.id,
        name: connection.name,
        provider: connection.provider,
        adapter: connection.adapter,
        status: connection.status,
        connected: connection.status === "connected",
        can_connect: canConnect(connection),
        missing_for_connection: missing,
        authority: Object.fromEntries(
          domains.map((domain) => [domain, authorityFor(connection.authority, domain)]),
        ),
        last_sync_at: connection.last_sync_at,
        last_error: connection.last_error,
        queue: { outbox: outboxCounts, inbox: inboxCounts },
        checks,
      });
    }
    return {
      migration_applied: true,
      connected: diagnostics.some((d) => d.connected),
      live_probe: "not_performed" as const,
      message: diagnostics.length
        ? "Diagnóstico de configuração e fila (sem ping ao sistema externo)."
        : "Nenhuma conexão de integração configurada.",
      connections: diagnostics,
    };
  });
