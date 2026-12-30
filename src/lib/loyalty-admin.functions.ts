import { redactForLog } from "@/lib/security-core";
import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, Json } from "@/integrations/supabase/types";
import { parseOrThrow } from "@/lib/admin-schemas";
import { assertPermission } from "@/lib/rbac-server";
import {
  LOYALTY_MIGRATION_MESSAGE,
  emptyLoyaltySchema,
  isMissingLoyaltyMigrationError,
  listRecurrencesAdminSchema,
  listRedemptionsAdminSchema,
  loyaltyIdSchema,
  saveLoyaltyCampaignSchema,
  saveLoyaltyRewardSchema,
  saveLoyaltySettingsSchema,
  saveLoyaltyTierSchema,
  type EmptyLoyaltyInput,
  type ListRecurrencesAdminInput,
  type ListRedemptionsAdminInput,
  type LoyaltyIdInput,
  type SaveLoyaltyCampaignInput,
  type SaveLoyaltyRewardInput,
  type SaveLoyaltySettingsInput,
  type SaveLoyaltyTierInput,
} from "@/lib/loyalty-admin-schemas";

/**
 * Fase 32 — fidelidade e recorrências (admin, server functions).
 *
 * Contrato de banco: migration da Fase 32 (outro agente) —
 * loyalty_settings (singleton), loyalty_tiers/rewards/campaigns (CRUD
 * admin, RLS has_role(admin)), subscriptions/subscription_occurrences/
 * order_loyalty_redemptions (leitura admin), RPCs
 * loyalty_admin_report()/recurrence_admin_report() e
 * process_due_subscriptions() (service_role). Os tipos gerados ainda não
 * conhecem essas tabelas: acesso por tipos locais com cast controlado
 * (LooseDb), como em promo.functions.ts. Leitura é tolerante a colunas
 * extras/aliases; escrita usa só as colunas do contrato documentado em
 * docs/FASE32-FIDELIDADE-RECORRENCIA.md.
 *
 * Autorização: requireSupabaseAuth + has_role(admin) no servidor em TODA
 * função (padrão admin.functions.ts), RLS reforça. Sem service role no
 * painel — a única exceção é runSubscriptionScheduler, que só depois de
 * admin + RBAC (customers.edit) chama process_due_subscriptions via
 * supabaseAdmin, porque a RPC é service_role. O scheduler gera propostas
 * de recorrência para o cliente confirmar; nunca cria pedido nem cobra.
 *
 * Honestidade de estado: sem a migration, leitura/escrita falham com
 * LOYALTY_MIGRATION_MESSAGE (nada simulado); relatório sem RPC volta
 * null com a flag, e o status do pg_cron nunca é presumido — só o que o
 * relatório informar, senão "não confirmado".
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
  delete(): LooseQuery<T>;
  eq(column: string, value: unknown): LooseQuery<T>;
  order(column: string, options?: { ascending?: boolean; nullsFirst?: boolean }): LooseQuery<T>;
  limit(count: number): LooseQuery<T>;
  maybeSingle(): PromiseLike<LooseResult<T>>;
  single(): PromiseLike<LooseResult<T>>;
}
interface LooseDb {
  from<T = unknown>(table: string): LooseQuery<T>;
  rpc(fn: string, args?: Record<string, Json>): PromiseLike<LooseResult>;
}

const loose = (db: unknown): LooseDb => db as LooseDb;

// ---------------------------------------------------------------------------
// Tipos locais (contrato Fase 32)
// ---------------------------------------------------------------------------

export interface LoyaltySettingsRow {
  id: string | number | boolean;
  enabled: boolean;
  points_per_real: number;
  points_per_real_redeemed: number;
  min_redeem_points: number;
  max_redeem_share_of_order: number;
  expiration_months: number;
  redemption_enabled: boolean;
  updated_at: string | null;
}

export interface LoyaltyTierRow {
  id: string;
  name: string;
  min_points: number;
  sort_order: number;
  active: boolean;
  benefit_description: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface LoyaltyRewardRow {
  id: string;
  name: string;
  description: string | null;
  points_cost: number;
  reward_type: string;
  discount_cents: number | null;
  product_id: string | null;
  usage_limit_total: number | null;
  sort_order: number;
  active: boolean;
  starts_at: string | null;
  ends_at: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface LoyaltyCampaignRow {
  id: string;
  name: string;
  description: string | null;
  campaign_type: string;
  multiplier: number | null;
  bonus_points: number | null;
  min_subtotal_cents: number | null;
  active: boolean;
  starts_at: string | null;
  ends_at: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface SubscriptionAdminRow {
  id: string;
  user_id: string;
  product_id: string;
  quantity: number;
  frequency_days: number;
  next_date: string;
  status: string;
  cancelled_at: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface SubscriptionOccurrenceRow {
  id: string;
  subscription_id: string;
  user_id: string | null;
  scheduled_for: string | null;
  status: string;
  order_id: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface OrderLoyaltyRedemptionRow {
  id: string;
  order_id: string | null;
  user_id: string | null;
  reward_id: string | null;
  points_redeemed: number | null;
  discount_cents: number | null;
  status: string;
  created_at: string | null;
  updated_at: string | null;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Toda função administrativa valida o papel no servidor; o banco reforça via RLS. */
function dbFail(where: string, error: DbError, userMessage: string): never {
  console.error(`[loyalty-admin] ${where}`, error.code ?? "", redactForLog(error.message ?? ""));
  if (isMissingLoyaltyMigrationError(error)) throw new Error(LOYALTY_MIGRATION_MESSAGE);
  if (error.code === "23505") {
    throw new Error("Já existe um registro com este nome/identificador.");
  }
  if (error.code === "23503") {
    throw new Error(
      "Registro em uso por pedidos/resgates não pode ser excluído; desative em vez de excluir.",
    );
  }
  if (error.code === "23514") {
    throw new Error("Combinação inválida para este registro. Confira os campos.");
  }
  throw new Error(userMessage);
}

type Row = Record<string, unknown>;
const num = (v: unknown): number | null =>
  v == null || v === "" || Number.isNaN(Number(v)) ? null : Number(v);
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const bool = (v: unknown, fallback: boolean): boolean => (typeof v === "boolean" ? v : fallback);

/** Linha do banco -> settings normalizada (tolera aliases de coluna). */
export function normalizeLoyaltySettings(row: Row | null): LoyaltySettingsRow | null {
  if (!row) return null;
  const shareBps = num(row["max_redeem_share_bps"]);
  const share =
    num(row["max_redeem_share_of_order"]) ?? (shareBps != null ? shareBps / 10_000 : null);
  return {
    id: (row["id"] as string | number | boolean) ?? true,
    enabled: bool(row["enabled"] ?? row["active"], true),
    points_per_real: num(row["points_per_real"]) ?? 1,
    points_per_real_redeemed: num(row["points_per_real_redeemed"]) ?? 20,
    min_redeem_points: num(row["min_redeem_points"]) ?? 500,
    max_redeem_share_of_order: share ?? 0.2,
    expiration_months: num(row["expiration_months"]) ?? 12,
    redemption_enabled: bool(row["redemption_enabled"], false),
    updated_at: str(row["updated_at"]),
  };
}

const normalizeTier = (row: Row): LoyaltyTierRow => ({
  id: String(row["id"]),
  name: str(row["name"]) ?? "",
  min_points: num(row["min_lifetime_points"] ?? row["min_points"]) ?? 0,
  sort_order: num(row["sort_order"]) ?? 0,
  active: bool(row["active"], true),
  benefit_description: str(row["benefit"] ?? row["benefit_description"]),
  created_at: str(row["created_at"]),
  updated_at: str(row["updated_at"]),
});

const normalizeReward = (row: Row): LoyaltyRewardRow => ({
  id: String(row["id"]),
  name: str(row["name"]) ?? "",
  description: str(row["description"]),
  points_cost: num(row["points_cost"] ?? row["cost_points"]) ?? 0,
  reward_type:
    (str(row["discount_type"] ?? row["reward_type"]) === "fixed"
      ? "discount"
      : str(row["discount_type"] ?? row["reward_type"])) ?? "discount",
  discount_cents:
    row["discount_type"] === "fixed" && row["value"] != null
      ? Math.round(Number(row["value"]) * 100)
      : num(row["discount_cents"]),
  product_id: str(row["product_id"]),
  usage_limit_total: num(row["stock"] ?? row["usage_limit_total"]),
  sort_order: num(row["sort_order"]) ?? 0,
  active: bool(row["active"], true),
  starts_at: str(row["starts_at"]),
  ends_at: str(row["ends_at"]),
  created_at: str(row["created_at"]),
  updated_at: str(row["updated_at"]),
});

const normalizeCampaign = (row: Row): LoyaltyCampaignRow => ({
  id: String(row["id"]),
  name: str(row["name"]) ?? "",
  description: str(row["description"]),
  campaign_type: Number(row["multiplier"] ?? 1) !== 1 ? "points_multiplier" : "bonus_points",
  multiplier: num(row["multiplier"] ?? row["points_multiplier"]),
  bonus_points: num(row["bonus_points"]),
  min_subtotal_cents:
    row["min_subtotal"] != null
      ? Math.round(Number(row["min_subtotal"]) * 100)
      : num(row["min_subtotal_cents"]),
  active: bool(row["active"], str(row["status"]) !== "paused" && str(row["status"]) !== "ended"),
  starts_at: str(row["starts_at"]),
  ends_at: str(row["ends_at"]),
  created_at: str(row["created_at"]),
  updated_at: str(row["updated_at"]),
});

async function listRows<T>(
  db: Db,
  table: string,
  orderColumn: string,
  normalize: (row: Row) => T,
  limit = 500,
): Promise<T[]> {
  const { data, error } = await loose(db)
    .from<Row[]>(table)
    .select("*")
    .order(orderColumn, { ascending: true })
    .limit(limit);
  if (error) dbFail(`list:${table}`, error, "Não foi possível carregar os dados de fidelidade.");
  return (data ?? []).map(normalize);
}

// ---------------------------------------------------------------------------
// Leitura do painel: regras + níveis + recompensas + campanhas
// ---------------------------------------------------------------------------

export const getLoyaltyAdminData = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d?: EmptyLoyaltyInput) => parseOrThrow(emptyLoyaltySchema, d ?? {}))
  .handler(async ({ context }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "customers.view");
    const { data: settingsRow, error } = await loose(db)
      .from<Row>("loyalty_settings")
      .select("*")
      .limit(1)
      .maybeSingle();
    if (error) dbFail("getSettings", error, "Não foi possível carregar as regras de fidelidade.");
    const [tiers, rewards, campaigns] = await Promise.all([
      listRows(db, "loyalty_tiers", "sort_order", normalizeTier),
      listRows(db, "loyalty_rewards", "sort_order", normalizeReward),
      listRows(db, "loyalty_campaigns", "created_at", normalizeCampaign),
    ]);
    return {
      migration_applied: true,
      settings: normalizeLoyaltySettings(settingsRow),
      tiers: tiers.sort((a, b) => a.sort_order - b.sort_order || a.min_points - b.min_points),
      rewards,
      campaigns,
    };
  });

// ---------------------------------------------------------------------------
// Regras (singleton: update na linha existente; insert só se ainda não há)
// ---------------------------------------------------------------------------

export const saveLoyaltySettings = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: SaveLoyaltySettingsInput) => parseOrThrow(saveLoyaltySettingsSchema, d))
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "settings.administer");
    const { enabled, ...rest } = data;
    const patch: Record<string, Json> = { ...rest, active: enabled };
    const { data: existing, error: readError } = await loose(db)
      .from<Row>("loyalty_settings")
      .select("id")
      .limit(1)
      .maybeSingle();
    if (readError) dbFail("saveSettingsRead", readError, "Não foi possível salvar as regras.");
    const q = existing
      ? loose(db).from<Row>("loyalty_settings").update(patch).eq("id", existing["id"]).select("*")
      : loose(db).from<Row>("loyalty_settings").insert(patch).select("*");
    const { data: saved, error } = await q.single();
    if (error || !saved) {
      dbFail(
        "saveSettings",
        error ?? { message: "sem retorno" },
        "Não foi possível salvar as regras.",
      );
    }
    return { ok: true, settings: normalizeLoyaltySettings(saved) };
  });

// ---------------------------------------------------------------------------
// CRUD de tiers/rewards/campaigns (RLS has_role(admin) reforça)
// ---------------------------------------------------------------------------

async function saveRow<T>(
  db: Db,
  table: string,
  label: string,
  id: string | undefined,
  row: Record<string, Json>,
  normalize: (row: Row) => T,
): Promise<T> {
  const q = id
    ? loose(db).from<Row>(table).update(row).eq("id", id).select("*")
    : loose(db).from<Row>(table).insert(row).select("*");
  const { data: saved, error } = await q.single();
  if (error || !saved) {
    dbFail(
      `save:${table}`,
      error ?? { message: "sem retorno" },
      `Não foi possível salvar ${label}.`,
    );
  }
  return normalize(saved);
}

async function deleteRow(db: Db, table: string, label: string, id: string): Promise<void> {
  const { error } = await loose(db).from(table).delete().eq("id", id);
  if (error) dbFail(`delete:${table}`, error, `Não foi possível excluir ${label}.`);
}

export const saveLoyaltyTier = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: SaveLoyaltyTierInput) => parseOrThrow(saveLoyaltyTierSchema, d))
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "settings.administer");
    const item = await saveRow(
      db,
      "loyalty_tiers",
      "o nível",
      data.id,
      {
        name: data.name,
        min_lifetime_points: data.min_points,
        sort_order: data.sort_order ?? 0,
        active: data.active,
        benefit: data.benefit_description?.trim() ? data.benefit_description.trim() : null,
      },
      normalizeTier,
    );
    return { ok: true, item };
  });

export const deleteLoyaltyTier = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: LoyaltyIdInput) => parseOrThrow(loyaltyIdSchema, d))
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "settings.administer");
    await deleteRow(db, "loyalty_tiers", "o nível", data.id);
    return { ok: true };
  });

export const saveLoyaltyReward = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: SaveLoyaltyRewardInput) => parseOrThrow(saveLoyaltyRewardSchema, d))
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "settings.administer");
    const item = await saveRow(
      db,
      "loyalty_rewards",
      "a recompensa",
      data.id,
      {
        name: data.name,
        description: data.description?.trim() ? data.description.trim() : null,
        points_cost: data.points_cost,
        discount_type: data.reward_type === "free_shipping" ? "free_shipping" : "fixed",
        value: data.reward_type === "discount" ? (data.discount_cents ?? 0) / 100 : null,
        stock: data.usage_limit_total ?? null,
        sort_order: data.sort_order ?? 0,
        active: data.active,
        starts_at: data.starts_at ?? null,
        ends_at: data.ends_at ?? null,
      },
      normalizeReward,
    );
    return { ok: true, item };
  });

export const deleteLoyaltyReward = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: LoyaltyIdInput) => parseOrThrow(loyaltyIdSchema, d))
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "settings.administer");
    await deleteRow(db, "loyalty_rewards", "a recompensa", data.id);
    return { ok: true };
  });

export const saveLoyaltyCampaign = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: SaveLoyaltyCampaignInput) => parseOrThrow(saveLoyaltyCampaignSchema, d))
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "campaigns.edit");
    const item = await saveRow(
      db,
      "loyalty_campaigns",
      "a campanha",
      data.id,
      {
        name: data.name,
        description: data.description?.trim() ? data.description.trim() : null,
        multiplier: data.campaign_type === "points_multiplier" ? (data.multiplier ?? 1) : 1,
        bonus_points: data.campaign_type === "bonus_points" ? (data.bonus_points ?? 0) : 0,
        min_subtotal: (data.min_subtotal_cents ?? 0) / 100,
        active: data.active,
        starts_at: data.starts_at ?? null,
        ends_at: data.ends_at ?? null,
      },
      normalizeCampaign,
    );
    return { ok: true, item };
  });

export const deleteLoyaltyCampaign = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: LoyaltyIdInput) => parseOrThrow(loyaltyIdSchema, d))
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "campaigns.delete");
    await deleteRow(db, "loyalty_campaigns", "a campanha", data.id);
    return { ok: true };
  });

// ---------------------------------------------------------------------------
// Recorrências e propostas (leitura admin; cliente gerencia as próprias)
// ---------------------------------------------------------------------------

export const listRecurrencesAdmin = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d?: ListRecurrencesAdminInput) =>
    parseOrThrow(listRecurrencesAdminSchema, d ?? {}),
  )
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "customers.view");
    const limit = data.limit ?? 200;
    let subsQ = loose(db)
      .from<Row[]>("subscriptions")
      .select("*")
      .order("next_date", { ascending: true })
      .limit(limit);
    if (data.status) subsQ = subsQ.eq("status", data.status);
    const { data: subs, error: subsError } = await subsQ;
    if (subsError)
      dbFail("listSubscriptions", subsError, "Não foi possível carregar as recorrências.");

    let occQ = loose(db)
      .from<Row[]>("subscription_occurrences")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(limit);
    if (data.occurrence_status) occQ = occQ.eq("status", data.occurrence_status);
    const { data: occs, error: occError } = await occQ;
    if (occError) dbFail("listOccurrences", occError, "Não foi possível carregar as propostas.");

    return {
      subscriptions: (subs ?? []).map((row): SubscriptionAdminRow => ({
        id: String(row["id"]),
        user_id: String(row["user_id"] ?? ""),
        product_id: String(row["product_id"] ?? ""),
        quantity: num(row["quantity"]) ?? 0,
        frequency_days: num(row["frequency_days"]) ?? 0,
        next_date: str(row["next_date"]) ?? "",
        status: str(row["status"]) ?? "",
        cancelled_at: str(row["cancelled_at"]),
        created_at: str(row["created_at"]),
        updated_at: str(row["updated_at"]),
      })),
      occurrences: (occs ?? []).map((row): SubscriptionOccurrenceRow => ({
        id: String(row["id"]),
        subscription_id: String(row["subscription_id"] ?? ""),
        user_id: str(row["user_id"]),
        scheduled_for: str(row["scheduled_for"] ?? row["due_date"] ?? row["occurrence_date"]),
        status: str(row["status"]) ?? "",
        order_id: str(row["order_id"]),
        created_at: str(row["created_at"]),
        updated_at: str(row["updated_at"]),
      })),
    };
  });

// ---------------------------------------------------------------------------
// Resgates em pedidos (leitura admin; escrita é do motor de pedido)
// ---------------------------------------------------------------------------

export const listLoyaltyRedemptionsAdmin = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d?: ListRedemptionsAdminInput) =>
    parseOrThrow(listRedemptionsAdminSchema, d ?? {}),
  )
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "customers.view");
    let q = loose(db)
      .from<Row[]>("order_loyalty_redemptions")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(data.limit ?? 200);
    if (data.status) q = q.eq("status", data.status);
    const { data: rows, error } = await q;
    if (error) dbFail("listRedemptions", error, "Não foi possível carregar os resgates.");
    return {
      redemptions: (rows ?? []).map((row): OrderLoyaltyRedemptionRow => ({
        id: String(row["id"]),
        order_id: str(row["order_id"]),
        user_id: str(row["user_id"]),
        reward_id: str(row["reward_id"]),
        points_redeemed: num(row["points_redeemed"] ?? row["points"]),
        discount_cents:
          row["discount_type"] === "fixed" && row["value"] != null
            ? Math.round(Number(row["value"]) * 100)
            : num(row["discount_cents"]),
        status: str(row["status"]) ?? "",
        created_at: str(row["created_at"]),
        updated_at: str(row["updated_at"]),
      })),
    };
  });

// ---------------------------------------------------------------------------
// Relatórios reais (RPCs admin). Sem RPC: null + flag, nunca número inventado.
// ---------------------------------------------------------------------------

async function callReport(db: Db, fn: string): Promise<Record<string, Json> | null> {
  const { data, error } = await loose(db).rpc(fn);
  if (error) {
    if (isMissingLoyaltyMigrationError(error)) return null;
    dbFail(`report:${fn}`, error, "Não foi possível gerar o relatório.");
  }
  const row = Array.isArray(data) ? data[0] : data;
  return row && typeof row === "object" ? (row as Record<string, Json>) : null;
}

export const getLoyaltyReportsAdmin = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d?: EmptyLoyaltyInput) => parseOrThrow(emptyLoyaltySchema, d ?? {}))
  .handler(async ({ context }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "reports.view");
    const [loyalty, recurrence] = await Promise.all([
      callReport(db, "loyalty_admin_report"),
      callReport(db, "recurrence_admin_report"),
    ]);
    return {
      loyalty_report: loyalty,
      recurrence_report: recurrence,
      reports_available: loyalty != null || recurrence != null,
    };
  });

// ---------------------------------------------------------------------------
// Scheduler manual: única exceção de service role, após settings.administer.
// process_due_subscriptions gera propostas vencidas (idempotente no banco);
// não cria pedido nem cobra o cliente.
// ---------------------------------------------------------------------------

export const runSubscriptionScheduler = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d?: EmptyLoyaltyInput) => parseOrThrow(emptyLoyaltySchema, d ?? {}))
  .handler(async ({ context }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "settings.administer");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data, error } = await loose(supabaseAdmin).rpc("process_due_subscriptions");
    if (error) {
      dbFail(
        "runSubscriptionScheduler",
        error,
        "Não foi possível executar o processamento de recorrências vencidas.",
      );
    }
    const row = Array.isArray(data) ? data[0] : data;
    return {
      ok: true,
      ran_at: new Date().toISOString(),
      result: (row ?? null) as Json,
    };
  });
