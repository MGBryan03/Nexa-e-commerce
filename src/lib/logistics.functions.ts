import { redactForLog } from "@/lib/security-core";
import { createServerFn } from "@tanstack/react-start";
import { assertPermission } from "@/lib/rbac-server";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, Json } from "@/integrations/supabase/types";
import { parseOrThrow } from "@/lib/admin-schemas";
import { legacyToOps } from "@/lib/order-ops-core";
import { validateSlot, validateZone } from "@/lib/logistics-core";
import {
  adminConfirmDeliverySchema,
  assignDeliverySchema,
  confirmDeliverySchema,
  courierActionSchema,
  courierSchema,
  deleteClosureSchema,
  deleteSlotSchema,
  deleteZoneSchema,
  deliveryClosureSchema,
  deliverySettingsSchema,
  deliverySlotSchema,
  deliveryZoneSchema,
  generateProofCodeSchema,
  logisticsQueueSchema,
  reorderRouteSchema,
  unassignDeliverySchema,
} from "@/lib/logistics-schemas";

/**
 * Fase 27 — logística (server functions admin + entregador).
 *
 * Contrato: migration 0018 (couriers, delivery_assignments,
 * delivery_events, código de recebimento com hash, RPCs de admin e
 * de entregador). Configuração de entrega (settings/slots/zones/closures)
 * já existe desde a 0002 com RLS admin: lê/edita de verdade mesmo sem
 * a 0018, exceto campos novos de retirada e criar/apagar faixa (grant
 * da 0018). Fila sem a 0018 lê pedidos legados mapeados
 * (migration_applied=false); atribuir/despachar/confirmar sem RPC é
 * erro explícito — nada simulado, nenhuma atribuição local.
 *
 * Entregador: identidade é couriers.user_id ativo (sem papel admin).
 * Ele nunca lê orders direto; a lista dele vem da projeção mínima
 * courier_my_deliveries e toda ação revalida posse dentro da RPC.
 * Código de recebimento: gerado aqui, só o hash (com o order_id no
 * material) vai ao banco; o código em claro é devolvido uma vez ao
 * admin e, se o cliente tem conta, inserido na notificação dele.
 */

type Db = SupabaseClient<Database>;
type Row = Record<string, unknown>;

interface DbError {
  code?: string;
  message?: string;
}
interface LooseResult<T = unknown> {
  data: T | null;
  error: DbError | null;
}
interface LooseQuery<T = unknown> extends PromiseLike<LooseResult<T>> {
  select(columns?: string): LooseQuery<T>;
  insert(rows: Record<string, Json> | Record<string, Json>[]): LooseQuery<T>;
  update(patch: Record<string, Json>): LooseQuery<T>;
  upsert(
    rows: Record<string, Json> | Record<string, Json>[],
    options?: { onConflict?: string },
  ): LooseQuery<T>;
  delete(): LooseQuery<T>;
  eq(column: string, value: unknown): LooseQuery<T>;
  gte(column: string, value: unknown): LooseQuery<T>;
  lte(column: string, value: unknown): LooseQuery<T>;
  order(column: string, options?: { ascending?: boolean }): LooseQuery<T>;
  limit(count: number): LooseQuery<T>;
  maybeSingle(): PromiseLike<LooseResult<T>>;
  single(): PromiseLike<LooseResult<T>>;
}
interface LooseDb {
  from<T = unknown>(table: string): LooseQuery<T>;
  rpc(fn: string, args?: Record<string, Json>): PromiseLike<LooseResult>;
}
const loose = (db: unknown): LooseDb => db as LooseDb;

export const LOGISTICS_MIGRATION_MESSAGE =
  "A logística de entregadores (cadastro, atribuição, despacho e código de recebimento) requer a migration da Fase 27, ainda não aplicada neste ambiente. A configuração de regiões/faixas e a fila legada abaixo são reais; nada foi simulado.";

export function isMissingLogisticsMigrationError(error: DbError | null | undefined): boolean {
  if (!error) return false;
  if (
    ["42P01", "42703", "42883", "PGRST202", "PGRST204", "PGRST205", "42501"].includes(
      error.code ?? "",
    )
  )
    return true;
  const message = (error.message ?? "").toLowerCase();
  return (
    message.includes("does not exist") ||
    message.includes("could not find") ||
    message.includes("schema cache")
  );
}

const RPC_ERROR_MESSAGES: Record<string, string> = {
  forbidden: "Acesso restrito.",
  order_not_found: "Pedido não encontrado.",
  order_not_delivery: "Pedido de retirada não recebe entregador.",
  order_not_ready_for_assignment:
    "Só é possível atribuir pedido embalado, pronto ou já em entrega (nova tentativa).",
  order_not_ready: "Pedido ainda não está pronto para sair.",
  courier_not_found: "Entregador não encontrado.",
  courier_inactive: "Entregador inativo ou inexistente.",
  courier_unavailable: "Entregador marcado como indisponível.",
  courier_user_not_found: "Usuário não encontrado para vincular ao entregador.",
  courier_user_already_linked: "Este usuário já está vinculado a outro entregador.",
  courier_already_out:
    "Entregador já saiu com este pedido. Registre a tentativa frustrada antes de reatribuir.",
  assignment_not_found: "Entrega não encontrada para o seu usuário.",
  assignment_not_unassignable: "Só dá para desatribuir entrega ainda não iniciada.",
  assignment_not_startable: "Esta entrega não pode ser iniciada neste estado.",
  assignment_not_out: "Esta entrega não está em andamento.",
  assignment_closed: "Esta entrega já foi encerrada.",
  route_assignment_mismatch: "A rota contém entrega de outro entregador ou já encerrada.",
  reason_required: "Informe o motivo.",
  occurrence_required: "Descreva a ocorrência.",
  delivery_zone_overlap:
    "Faixa de CEP sobrepõe outra região ativa. Ajuste os intervalos ou desative uma delas.",
  invalid_proof_code: "Código de recebimento inválido.",
};

function fail(where: string, error: DbError, fallback: string): never {
  console.error(`[logistics] ${where}`, error.code ?? "", redactForLog(error.message ?? ""));
  if (isMissingLogisticsMigrationError(error)) throw new Error(LOGISTICS_MIGRATION_MESSAGE);
  const message = error.message ?? "";
  for (const [code, text] of Object.entries(RPC_ERROR_MESSAGES))
    if (message.includes(code)) throw new Error(text);
  if (error.code === "23503")
    throw new Error(
      "Referência em uso ou inválida (ex.: faixa com pedidos). Desative em vez de apagar.",
    );
  if (error.code === "23505") throw new Error("Registro duplicado.");
  throw new Error(fallback);
}

const num = (v: unknown): number | null =>
  v == null ? null : Number.isFinite(Number(v)) ? Number(v) : null;
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

// ---------------------------------------------------------------------------
// Configuração de entrega (0002 + campos 0018)
// ---------------------------------------------------------------------------

export interface LogisticsConfig {
  migration_applied: boolean;
  settings: {
    minOrder: number;
    fee: number;
    freeThreshold: number | null;
    minLeadMinutes: number;
    maxDaysAhead: number;
    deliveryEnabled: boolean;
    pickupEnabled: boolean;
    pickupAddress: string | null;
    pickupInstructions: string | null;
  };
  slots: {
    id: string;
    label: string;
    startHour: number;
    endHour: number;
    capacity: number;
    weekdays: number[];
    active: boolean;
  }[];
  zones: {
    id: string;
    name: string;
    cepStart: string;
    cepEnd: string;
    feeOverride: number | null;
    active: boolean;
  }[];
  closures: { day: string; reason: string }[];
}

export const getLogisticsConfig = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<LogisticsConfig> => {
    await assertPermission(context.supabase, context.userId, "deliveries.view");
    const db = loose(context.supabase);
    const [settingsRes, slotsRes, zonesRes, closuresRes] = await Promise.all([
      db.from<Row>("delivery_settings").select("*").eq("id", true).maybeSingle(),
      db.from<Row[]>("delivery_slots").select("*").order("start_hour"),
      db.from<Row[]>("delivery_zones").select("*").order("name"),
      db.from<Row[]>("delivery_closures").select("*").order("day"),
    ]);
    for (const [where, res] of [
      ["settings", settingsRes],
      ["slots", slotsRes],
      ["zones", zonesRes],
      ["closures", closuresRes],
    ] as const)
      if (res.error) fail(where, res.error, "Não foi possível ler a configuração de entrega.");
    const s = settingsRes.data ?? {};
    return {
      migration_applied: "delivery_enabled" in s,
      settings: {
        minOrder: num(s["min_order"]) ?? 0,
        fee: num(s["delivery_fee"]) ?? 0,
        freeThreshold: num(s["free_threshold"]),
        minLeadMinutes: num(s["min_lead_minutes"]) ?? 60,
        maxDaysAhead: num(s["max_days_ahead"]) ?? 14,
        deliveryEnabled: s["delivery_enabled"] !== false,
        pickupEnabled: s["pickup_enabled"] !== false,
        pickupAddress: str(s["pickup_address"]),
        pickupInstructions: str(s["pickup_instructions"]),
      },
      slots: (slotsRes.data ?? []).map((r) => ({
        id: String(r["id"]),
        label: String(r["label"] ?? r["id"]),
        startHour: num(r["start_hour"]) ?? 0,
        endHour: num(r["end_hour"]) ?? 0,
        capacity: num(r["capacity"]) ?? 0,
        weekdays: Array.isArray(r["weekdays"]) ? (r["weekdays"] as number[]) : [],
        active: r["active"] !== false,
      })),
      zones: (zonesRes.data ?? []).map((r) => ({
        id: String(r["id"]),
        name: String(r["name"] ?? ""),
        cepStart: String(r["cep_start"] ?? ""),
        cepEnd: String(r["cep_end"] ?? ""),
        feeOverride: num(r["fee_override"]),
        active: r["active"] !== false,
      })),
      closures: (closuresRes.data ?? []).map((r) => ({
        day: String(r["day"]),
        reason: String(r["reason"] ?? ""),
      })),
    };
  });

export const saveDeliverySettings = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(deliverySettingsSchema, data))
  .handler(async ({ context, data }) => {
    await assertPermission(context.supabase, context.userId, "deliveries.approve");
    const db = loose(context.supabase);
    const legacy = {
      min_order: data.minOrder,
      delivery_fee: data.fee,
      free_threshold: data.freeThreshold,
      min_lead_minutes: data.minLeadMinutes,
      max_days_ahead: data.maxDaysAhead,
    };
    const full = {
      ...legacy,
      delivery_enabled: data.deliveryEnabled,
      pickup_enabled: data.pickupEnabled,
      pickup_address: data.pickupAddress,
      pickup_instructions: data.pickupInstructions,
    };
    const res = await db.from("delivery_settings").update(full).eq("id", true);
    if (!res.error) return { ok: true, migration_applied: true };
    if (!isMissingLogisticsMigrationError(res.error))
      fail("saveSettings", res.error, "Não foi possível salvar a configuração.");
    // Sem a 0018: grava o legado e recusa fingir os campos novos.
    if (
      !data.deliveryEnabled ||
      !data.pickupEnabled ||
      data.pickupAddress ||
      data.pickupInstructions
    )
      throw new Error(LOGISTICS_MIGRATION_MESSAGE);
    const retry = await db.from("delivery_settings").update(legacy).eq("id", true);
    if (retry.error) fail("saveSettingsLegacy", retry.error, "Não foi possível salvar.");
    return { ok: true, migration_applied: false };
  });

export const saveDeliverySlot = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(deliverySlotSchema, data))
  .handler(async ({ context, data }) => {
    await assertPermission(context.supabase, context.userId, "deliveries.approve");
    const errors = validateSlot(data);
    if (errors.length) throw new Error(errors[0]);
    const db = loose(context.supabase);
    const row = {
      id: data.id,
      label: data.label,
      start_hour: data.startHour,
      end_hour: data.endHour,
      capacity: data.capacity,
      weekdays: data.weekdays,
      active: data.active,
    };
    const res = await db.from("delivery_slots").upsert(row, { onConflict: "id" });
    if (res.error) fail("saveSlot", res.error, "Não foi possível salvar a faixa.");
    return { ok: true };
  });

export const deleteDeliverySlot = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(deleteSlotSchema, data))
  .handler(async ({ context, data }) => {
    await assertPermission(context.supabase, context.userId, "deliveries.delete");
    const res = await loose(context.supabase).from("delivery_slots").delete().eq("id", data.id);
    if (res.error) fail("deleteSlot", res.error, "Não foi possível apagar a faixa.");
    return { ok: true };
  });

export const saveDeliveryZone = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(deliveryZoneSchema, data))
  .handler(async ({ context, data }) => {
    await assertPermission(context.supabase, context.userId, "deliveries.approve");
    const db = loose(context.supabase);
    const othersRes = await db.from<Row[]>("delivery_zones").select("*");
    if (othersRes.error) fail("zones", othersRes.error, "Não foi possível ler as regiões.");
    const others = (othersRes.data ?? []).map((r) => ({
      id: String(r["id"]),
      name: String(r["name"] ?? ""),
      cepStart: String(r["cep_start"] ?? ""),
      cepEnd: String(r["cep_end"] ?? ""),
      feeOverride: num(r["fee_override"]),
      active: r["active"] !== false,
    }));
    const errors = validateZone(data, others);
    if (errors.length) throw new Error(errors[0]);
    const row = {
      name: data.name,
      cep_start: data.cepStart,
      cep_end: data.cepEnd,
      fee_override: data.feeOverride,
      active: data.active,
    };
    const res = data.id
      ? await db.from("delivery_zones").update(row).eq("id", data.id)
      : await db.from("delivery_zones").insert(row);
    if (res.error) fail("saveZone", res.error, "Não foi possível salvar a região.");
    return { ok: true };
  });

export const deleteDeliveryZone = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(deleteZoneSchema, data))
  .handler(async ({ context, data }) => {
    await assertPermission(context.supabase, context.userId, "deliveries.delete");
    const res = await loose(context.supabase).from("delivery_zones").delete().eq("id", data.id);
    if (res.error) fail("deleteZone", res.error, "Não foi possível apagar a região.");
    return { ok: true };
  });

export const saveDeliveryClosure = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(deliveryClosureSchema, data))
  .handler(async ({ context, data }) => {
    await assertPermission(context.supabase, context.userId, "deliveries.approve");
    const res = await loose(context.supabase)
      .from("delivery_closures")
      .upsert({ day: data.day, reason: data.reason }, { onConflict: "day" });
    if (res.error) fail("saveClosure", res.error, "Não foi possível salvar o bloqueio.");
    return { ok: true };
  });

export const deleteDeliveryClosure = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(deleteClosureSchema, data))
  .handler(async ({ context, data }) => {
    await assertPermission(context.supabase, context.userId, "deliveries.delete");
    const res = await loose(context.supabase)
      .from("delivery_closures")
      .delete()
      .eq("day", data.day);
    if (res.error) fail("deleteClosure", res.error, "Não foi possível remover o bloqueio.");
    return { ok: true };
  });

// ---------------------------------------------------------------------------
// Entregadores, fila e atribuições (0018)
// ---------------------------------------------------------------------------

export interface CourierRow {
  id: string;
  userId: string | null;
  name: string;
  phone: string | null;
  vehicle: string | null;
  active: boolean;
  available: boolean;
  notes: string | null;
}

const mapCourier = (r: Row): CourierRow => ({
  id: String(r["id"]),
  userId: str(r["user_id"]),
  name: String(r["display_name"] ?? ""),
  phone: str(r["phone"]),
  vehicle: str(r["vehicle"]),
  active: r["active"] !== false,
  available: r["available"] !== false,
  notes: str(r["notes"]),
});

export const listCouriers = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    await assertPermission(context.supabase, context.userId, "deliveries.approve");
    const res = await loose(context.supabase)
      .from<Row[]>("couriers")
      .select("*")
      .order("display_name");
    if (res.error) {
      if (isMissingLogisticsMigrationError(res.error))
        return { migration_applied: false, couriers: [] as CourierRow[] };
      fail("listCouriers", res.error, "Não foi possível listar entregadores.");
    }
    return { migration_applied: true, couriers: (res.data ?? []).map(mapCourier) };
  });

export const saveCourier = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(courierSchema, data))
  .handler(async ({ context, data }) => {
    await assertPermission(context.supabase, context.userId, "deliveries.approve");
    const res = await loose(context.supabase).rpc("admin_upsert_courier", {
      _id: data.id ?? null,
      _display_name: data.name,
      _phone: data.phone,
      _user_id: data.userId,
      _vehicle: data.vehicle,
      _active: data.active,
      _available: data.available,
      _notes: data.notes,
    });
    if (res.error) fail("saveCourier", res.error, "Não foi possível salvar o entregador.");
    return { ok: true, courier: mapCourier((res.data ?? {}) as Row) };
  });

export interface LogisticsQueueOrder {
  id: string;
  orderNumber: string;
  customerName: string;
  customerPhone: string;
  deliveryAddress: string | null;
  deliveryCep: string | null;
  deliveryDate: string;
  deliverySlot: string;
  operationalStatus: string;
  legacyStatus: string;
  priority: string;
  total: number;
  paymentMethod: string | null;
  fulfillmentType: string;
  deliveredAt: string | null;
  failedAttempts: number;
  assignment: {
    id: string;
    courierId: string;
    courierName: string | null;
    status: string;
    routeSequence: number | null;
  } | null;
}

export const getLogisticsQueue = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(logisticsQueueSchema, data ?? { date: null }))
  .handler(async ({ context, data }) => {
    await assertPermission(context.supabase, context.userId, "deliveries.approve");
    const db = loose(context.supabase);
    const today = new Date();
    const iso = (d: Date) => d.toISOString().slice(0, 10);
    const from = data.date ?? iso(new Date(today.getTime() - 7 * 86_400_000));
    const to = data.date ?? iso(new Date(today.getTime() + 14 * 86_400_000));

    // Probe: colunas 0014/0016 podem não existir; cai para o legado.
    const rich =
      "id, order_number, customer_name, customer_phone, delivery_address, delivery_cep, delivery_date, delivery_slot, status, operational_status, priority, fulfillment_type, total, payment_method, delivered_at";
    const legacy =
      "id, order_number, customer_name, customer_phone, delivery_address, delivery_date, delivery_slot, status, total, payment_method";
    let ordersRes = await db
      .from<Row[]>("orders")
      .select(rich)
      .gte("delivery_date", from)
      .lte("delivery_date", to)
      .order("delivery_date")
      .limit(500);
    if (ordersRes.error && isMissingLogisticsMigrationError(ordersRes.error)) {
      ordersRes = await db
        .from<Row[]>("orders")
        .select(legacy)
        .gte("delivery_date", from)
        .lte("delivery_date", to)
        .order("delivery_date")
        .limit(500);
    }
    if (ordersRes.error) fail("queue", ordersRes.error, "Não foi possível ler a fila de entregas.");

    const assignmentsRes = await db
      .from<Row[]>("delivery_assignments")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(1000);
    const migrationApplied = !assignmentsRes.error;
    if (assignmentsRes.error && !isMissingLogisticsMigrationError(assignmentsRes.error))
      fail("assignments", assignmentsRes.error, "Não foi possível ler as atribuições.");

    const couriersRes = migrationApplied
      ? await db.from<Row[]>("couriers").select("id, display_name")
      : { data: [] as Row[], error: null };
    const courierName = new Map(
      (couriersRes.data ?? []).map((c) => [String(c["id"]), String(c["display_name"] ?? "")]),
    );

    const activeByOrder = new Map<string, Row>();
    const failedByOrder = new Map<string, number>();
    for (const a of assignmentsRes.data ?? []) {
      const orderId = String(a["order_id"]);
      if (a["status"] === "failed")
        failedByOrder.set(orderId, (failedByOrder.get(orderId) ?? 0) + 1);
      if (
        (a["status"] === "assigned" || a["status"] === "out_for_delivery") &&
        !activeByOrder.has(orderId)
      )
        activeByOrder.set(orderId, a);
    }

    // Retirada entra na lista só para a ocupação da faixa (capacidade
    // compartilhada); indicadores/atribuição filtram delivery no painel.
    const orders: LogisticsQueueOrder[] = (ordersRes.data ?? []).map((r) => {
      const assignment = activeByOrder.get(String(r["id"]));
      return {
        id: String(r["id"]),
        orderNumber: String(r["order_number"] ?? ""),
        customerName: String(r["customer_name"] ?? ""),
        customerPhone: String(r["customer_phone"] ?? ""),
        deliveryAddress: str(r["delivery_address"]),
        deliveryCep: str(r["delivery_cep"]),
        deliveryDate: String(r["delivery_date"]),
        deliverySlot: String(r["delivery_slot"]),
        operationalStatus:
          str(r["operational_status"]) ?? legacyToOps(str(r["status"])) ?? "received",
        legacyStatus: String(r["status"] ?? ""),
        priority: str(r["priority"]) ?? "normal",
        total: num(r["total"]) ?? 0,
        paymentMethod: str(r["payment_method"]),
        fulfillmentType: String(r["fulfillment_type"] ?? "delivery"),
        deliveredAt: str(r["delivered_at"]),
        failedAttempts: failedByOrder.get(String(r["id"])) ?? 0,
        assignment: assignment
          ? {
              id: String(assignment["id"]),
              courierId: String(assignment["courier_id"]),
              courierName: courierName.get(String(assignment["courier_id"])) ?? null,
              status: String(assignment["status"]),
              routeSequence: num(assignment["route_sequence"]),
            }
          : null,
      };
    });

    // Desempenho: todas as atribuições lidas (janela limitada acima).
    const performance = (assignmentsRes.data ?? []).map((a) => ({
      courierId: String(a["courier_id"]),
      courierName: courierName.get(String(a["courier_id"])) ?? null,
      status: String(a["status"]),
    }));

    return { migration_applied: migrationApplied, from, to, orders, performance };
  });

async function adminRpc(
  db: Db,
  userId: string,
  fn: string,
  args: Record<string, Json>,
  fallback: string,
) {
  await assertPermission(db, userId, "deliveries.approve");
  const res = await loose(db).rpc(fn, args);
  if (res.error) fail(fn, res.error, fallback);
  const result = (res.data ?? { ok: true }) as Row;
  return {
    ok: result["ok"] !== false,
    duplicate: result["duplicate"] === true,
    error: str(result["error"]),
  };
}

export const assignDelivery = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(assignDeliverySchema, data))
  .handler(async ({ context, data }) =>
    adminRpc(
      context.supabase,
      context.userId,
      "admin_assign_delivery",
      {
        _order_id: data.orderId,
        _courier_id: data.courierId,
        _route_sequence: data.routeSequence,
        _reason: data.reason,
      },
      "Não foi possível atribuir a entrega.",
    ),
  );

export const unassignDelivery = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(unassignDeliverySchema, data))
  .handler(async ({ context, data }) =>
    adminRpc(
      context.supabase,
      context.userId,
      "admin_unassign_delivery",
      { _assignment_id: data.assignmentId, _reason: data.reason },
      "Não foi possível desatribuir a entrega.",
    ),
  );

export const reorderRoute = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(reorderRouteSchema, data))
  .handler(async ({ context, data }) =>
    adminRpc(
      context.supabase,
      context.userId,
      "admin_reorder_route",
      { _courier_id: data.courierId, _assignment_ids: data.assignmentIds },
      "Não foi possível reordenar a rota.",
    ),
  );

export const adminConfirmDelivery = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(adminConfirmDeliverySchema, data))
  .handler(async ({ context, data }) => {
    const result = await adminRpc(
      context.supabase,
      context.userId,
      "admin_confirm_delivery_manual",
      {
        _assignment_id: data.assignmentId,
        _receiver_name: data.receiverName,
        _reason: data.reason,
        _idempotency_key: data.idempotencyKey,
      },
      "Não foi possível confirmar a entrega.",
    );
    if (!result.ok) throw new Error(confirmErrorText(result.error ?? ""));
    return result;
  });

function confirmErrorText(code: string): string {
  const map: Record<string, string> = {
    already_delivered: "Entrega já confirmada.",
    assignment_not_out: "Entrega ainda não saiu; inicie antes de confirmar.",
    proof_code_not_set:
      "Nenhum código de recebimento gerado para este pedido. Gere o código no painel de Logística.",
    proof_code_expired: "Código de recebimento expirado. Gere um novo.",
    proof_code_locked: "Código bloqueado após tentativas erradas. Gere um novo código no painel.",
    proof_code_invalid: "Código de recebimento incorreto. Confira com o cliente.",
  };
  return map[code] ?? "Não foi possível confirmar a entrega.";
}

async function sha256Hex(material: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(material));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const proofHash = (orderId: string, code: string) =>
  sha256Hex(`nexxa-delivery-proof:${orderId}:${code}`);

export const generateProofCode = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(generateProofCodeSchema, data))
  .handler(async ({ context, data }) => {
    await assertPermission(context.supabase, context.userId, "deliveries.approve");
    const code = String(crypto.getRandomValues(new Uint32Array(1))[0]! % 1_000_000).padStart(
      6,
      "0",
    );
    const res = await loose(context.supabase).rpc("admin_set_delivery_proof_code", {
      _order_id: data.orderId,
      _code_hash: await proofHash(data.orderId, code),
    });
    if (res.error) fail("proofCode", res.error, "Não foi possível gerar o código.");
    const result = (res.data ?? {}) as Row;
    // Cliente com conta recebe pelo centro de notificações (service role
    // só depois de deliveries.approve; o código é do próprio cliente).
    let notified = false;
    const customerUserId = str(result["customer_user_id"]);
    if (customerUserId) {
      const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
      const insert = await loose(supabaseAdmin)
        .from("notifications")
        .insert({
          user_id: customerUserId,
          event: "order_out_for_delivery",
          channel: "in_app",
          delivery_status: "sent",
          order_id: data.orderId,
          dedupe_key: `delivery-proof:${data.orderId}:${Date.now()}`,
          title: `Código de recebimento do pedido ${String(result["order_number"] ?? "")}`,
          body: `Informe este código ao entregador para confirmar o recebimento: ${code}`,
        });
      notified = !insert.error;
      if (insert.error) console.error("[logistics] proof notification", insert.error.code ?? "");
    }
    return {
      ok: true,
      code,
      expiresAt: str(result["expires_at"]),
      notifiedCustomer: notified,
    };
  });

// ---------------------------------------------------------------------------
// Área do entregador
// ---------------------------------------------------------------------------

export const checkIsCourier = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const res = await loose(context.supabase)
      .from<Row>("couriers")
      .select("id, display_name, active, available")
      .eq("user_id", context.userId)
      .maybeSingle();
    if (res.error) {
      if (isMissingLogisticsMigrationError(res.error))
        return { isCourier: false, migration_applied: false, name: null as string | null };
      fail("checkCourier", res.error, "Não foi possível verificar o acesso.");
    }
    const row = res.data;
    return {
      isCourier: !!row && row["active"] !== false,
      migration_applied: true,
      name: row ? String(row["display_name"] ?? "") : null,
    };
  });

export interface CourierDelivery {
  assignmentId: string;
  assignmentStatus: string;
  routeSequence: number | null;
  orderId: string;
  orderNumber: string;
  operationalStatus: string;
  customerName: string;
  customerPhone: string;
  deliveryAddress: string | null;
  deliveryCep: string | null;
  deliveryInstructions: string | null;
  deliveryDate: string;
  deliverySlot: string;
  paymentMethod: string | null;
  total: number;
  items: { productName: string; quantity: number; productUnit: string }[];
}

export const getMyDeliveries = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const res = await loose(context.supabase).rpc("courier_my_deliveries", {});
    if (res.error) fail("myDeliveries", res.error, "Não foi possível ler suas entregas.");
    const result = (res.data ?? {}) as Row;
    const deliveries = (Array.isArray(result["deliveries"]) ? result["deliveries"] : []) as Row[];
    return {
      deliveries: deliveries.map((r): CourierDelivery => ({
        assignmentId: String(r["assignment_id"]),
        assignmentStatus: String(r["assignment_status"]),
        routeSequence: num(r["route_sequence"]),
        orderId: String(r["order_id"]),
        orderNumber: String(r["order_number"] ?? ""),
        operationalStatus: String(r["operational_status"] ?? ""),
        customerName: String(r["customer_name"] ?? ""),
        customerPhone: String(r["customer_phone"] ?? ""),
        deliveryAddress: str(r["delivery_address"]),
        deliveryCep: str(r["delivery_cep"]),
        deliveryInstructions: str(r["delivery_instructions"]),
        deliveryDate: String(r["delivery_date"] ?? ""),
        deliverySlot: String(r["delivery_slot"] ?? ""),
        paymentMethod: str(r["payment_method"]),
        total: num(r["total"]) ?? 0,
        items: (Array.isArray(r["items"]) ? (r["items"] as Row[]) : []).map((i) => ({
          productName: String(i["product_name"] ?? ""),
          quantity: num(i["quantity"]) ?? 0,
          productUnit: String(i["product_unit"] ?? ""),
        })),
      })),
    };
  });

export const courierStartDelivery = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(courierActionSchema, data))
  .handler(async ({ context, data }) => {
    const res = await loose(context.supabase).rpc("courier_start_delivery", {
      _assignment_id: data.assignmentId,
      _idempotency_key: data.idempotencyKey,
    });
    if (res.error) fail("startDelivery", res.error, "Não foi possível iniciar a entrega.");
    const result = (res.data ?? { ok: true }) as Row;
    return { ok: result["ok"] !== false, duplicate: result["duplicate"] === true };
  });

export const courierReportOccurrence = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(courierActionSchema, data))
  .handler(async ({ context, data }) => {
    if (!data.occurrence) throw new Error("Descreva a ocorrência.");
    const res = await loose(context.supabase).rpc("courier_report_occurrence", {
      _assignment_id: data.assignmentId,
      _occurrence: data.occurrence,
      _failed: false,
      _idempotency_key: data.idempotencyKey,
    });
    if (res.error) fail("occurrence", res.error, "Não foi possível registrar a ocorrência.");
    const result = (res.data ?? { ok: true }) as Row;
    return { ok: result["ok"] !== false, duplicate: result["duplicate"] === true };
  });

export const courierReportFailed = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(courierActionSchema, data))
  .handler(async ({ context, data }) => {
    if (!data.occurrence) throw new Error("Descreva o motivo da tentativa frustrada.");
    const res = await loose(context.supabase).rpc("courier_report_occurrence", {
      _assignment_id: data.assignmentId,
      _occurrence: data.occurrence,
      _failed: true,
      _idempotency_key: data.idempotencyKey,
    });
    if (res.error) fail("failed", res.error, "Não foi possível registrar a tentativa.");
    const result = (res.data ?? { ok: true }) as Row;
    return { ok: result["ok"] !== false, duplicate: result["duplicate"] === true };
  });

export const courierConfirmDelivery = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(confirmDeliverySchema, data))
  .handler(async ({ context, data }) => {
    const db = loose(context.supabase);
    // RLS: entregador só enxerga a própria atribuição; dela sai o
    // order_id que entra no hash do código.
    const assignmentRes = await db
      .from<Row>("delivery_assignments")
      .select("id, order_id")
      .eq("id", data.assignmentId)
      .maybeSingle();
    if (assignmentRes.error) fail("confirmLookup", assignmentRes.error, "Entrega não encontrada.");
    if (!assignmentRes.data) throw new Error("Entrega não encontrada para o seu usuário.");
    const orderId = String(assignmentRes.data["order_id"]);
    const res = await db.rpc("courier_confirm_delivery", {
      _assignment_id: data.assignmentId,
      _code_hash: await proofHash(orderId, data.proofCode),
      _receiver_name: data.receiverName,
      _occurrence: data.occurrence,
      _idempotency_key: data.idempotencyKey,
    });
    if (res.error) fail("confirmDelivery", res.error, "Não foi possível confirmar a entrega.");
    const result = (res.data ?? {}) as Row;
    if (result["ok"] === false) throw new Error(confirmErrorText(String(result["error"])));
    return { ok: true, duplicate: result["duplicate"] === true };
  });
