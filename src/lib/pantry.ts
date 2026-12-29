import { useCallback } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/lib/auth";
import { getOrders } from "@/lib/orders";
import {
  clampQty,
  mergePantryItems,
  normalizePantryEntry,
  normalizePantryEvent,
  normalizePantryPreferences,
  parsePantryGuestState,
  serializePantryGuestState,
  type PantryEntry,
  type PantryEntryInput,
  type PantryEvent,
  type PantryGuestState,
  type PantryOrder,
  type PantryPreferences,
  type PantrySource,
} from "@/lib/pantry-core";

export type { PantryEntry, PantryEvent, PantryPreferences } from "@/lib/pantry-core";

/**
 * Fase 31 — Minha Despensa 2.0.
 * Conta: pantry_items/events/preferences sob RLS owner-only.
 * Visitante: mesmo estado no aparelho; ao entrar, merge idempotente
 * (client_key/produto/manual, quantidade = maior, nunca soma) e o local
 * só limpa depois de gravar. Consumo/ajuste/reposição com conta passam
 * pela RPC atômica; importação só de pedido entregue, uma única vez.
 */
const LOCAL_KEY = "mercado-matos-pantry";
type PantryState = PantryGuestState & { importedOrderIds: string[] };
const emptyState = (): PantryState => ({
  ...parsePantryGuestState(null),
  importedOrderIds: [],
});

function readLocal(): PantryState {
  try {
    return { ...parsePantryGuestState(localStorage.getItem(LOCAL_KEY)), importedOrderIds: [] };
  } catch {
    return emptyState();
  }
}
function writeLocal(state: PantryState) {
  try {
    localStorage.setItem(LOCAL_KEY, serializePantryGuestState(state));
  } catch {
    /* sem espaço */
  }
}
function clearLocal() {
  try {
    localStorage.removeItem(LOCAL_KEY);
  } catch {
    /* ignora */
  }
}
const nowIso = () => new Date().toISOString();
const newKey = () =>
  globalThis.crypto?.randomUUID?.() ??
  `item-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

type ItemRow = {
  id: string;
  client_key: string;
  product_id: string | null;
  manual_name: string | null;
  name_snapshot: string | null;
  qty: number;
  unit: string;
  category: PantryEntry["category"];
  min_qty: number | null;
  acquired_on: string | null;
  opened_on: string | null;
  expires_on: string | null;
  consumption_frequency_days: number | null;
  notes: string | null;
  source: PantrySource;
  informed_at: string | null;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
};
const ITEM_COLS =
  "id, client_key, product_id, manual_name, name_snapshot, qty, unit, category, min_qty, acquired_on, opened_on, expires_on, consumption_frequency_days, notes, source, informed_at, archived_at, created_at, updated_at";
const itemFromRow = (r: ItemRow): PantryEntry =>
  normalizePantryEntry({
    id: r.id,
    clientKey: r.client_key,
    productId: r.product_id,
    manualName: r.manual_name,
    nameSnapshot: r.name_snapshot,
    qty: Number(r.qty),
    unit: r.unit,
    category: r.category,
    minQty: r.min_qty == null ? null : Number(r.min_qty),
    acquiredOn: r.acquired_on,
    openedOn: r.opened_on,
    expiresOn: r.expires_on,
    consumptionFrequencyDays:
      r.consumption_frequency_days == null ? null : Number(r.consumption_frequency_days),
    notes: r.notes,
    source: r.source,
    informedAt: r.informed_at,
    archivedAt: r.archived_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  })!;
const itemToRow = (userId: string, e: PantryEntry) => ({
  user_id: userId,
  client_key: e.clientKey,
  product_id: e.productId,
  manual_name: e.manualName,
  name_snapshot: e.nameSnapshot,
  qty: e.qty,
  unit: e.unit,
  category: e.category,
  min_qty: e.minQty,
  acquired_on: e.acquiredOn,
  opened_on: e.openedOn,
  expires_on: e.expiresOn,
  consumption_frequency_days: e.consumptionFrequencyDays,
  notes: e.notes,
  source: e.source,
  informed_at: e.informedAt,
  archived_at: e.archivedAt,
  updated_at: nowIso(),
});

type EventRow = {
  id: string;
  client_key: string;
  product_id: string | null;
  name_snapshot: string | null;
  kind: PantryEvent["kind"];
  qty_delta: number;
  qty_after: number | null;
  note: string | null;
  occurred_at: string;
  created_at: string;
};
const eventFromRow = (r: EventRow): PantryEvent =>
  normalizePantryEvent({
    id: r.id,
    itemClientKey: r.client_key,
    productId: r.product_id,
    nameSnapshot: r.name_snapshot,
    kind: r.kind,
    qtyDelta: Number(r.qty_delta),
    qtyAfter: r.qty_after == null ? null : Number(r.qty_after),
    note: r.note,
    occurredAt: r.occurred_at,
    createdAt: r.created_at,
  })!;
const eventKey = (e: PantryEvent) =>
  [e.itemClientKey, e.kind, e.qtyDelta, e.qtyAfter ?? "", e.occurredAt, e.note ?? ""].join("|");

async function fetchRemote(userId: string): Promise<PantryState> {
  const [items, events, prefs, imports] = await Promise.all([
    supabase.from("pantry_items").select(ITEM_COLS).eq("user_id", userId).order("created_at"),
    supabase
      .from("pantry_events")
      .select(
        "id, client_key, product_id, name_snapshot, kind, qty_delta, qty_after, note, occurred_at, created_at",
      )
      .eq("user_id", userId)
      .order("occurred_at", { ascending: false })
      .limit(500),
    supabase.from("pantry_preferences").select("*").eq("user_id", userId).maybeSingle(),
    supabase.from("pantry_order_imports").select("order_id").eq("user_id", userId),
  ]);
  for (const r of [items, events, prefs, imports]) if (r.error) throw r.error;
  const p = prefs.data as Record<string, unknown> | null;
  return {
    version: 2,
    items: (items.data as ItemRow[]).map(itemFromRow),
    events: (events.data as EventRow[]).map(eventFromRow),
    preferences: normalizePantryPreferences(
      p
        ? {
            alertsEnabled: p["alerts_enabled"] as boolean,
            lowStockAlerts: p["low_stock_alerts"] as boolean,
            expiryAlerts: p["expiry_alerts"] as boolean,
            repurchaseAlerts: p["repurchase_alerts"] as boolean,
            expiryWarningDays: p["expiry_warning_days"] as number,
            runningOutWarningDays: p["running_out_warning_days"] as number,
            defaultCategory: p["default_category"] as PantryPreferences["defaultCategory"],
            updatedAt: p["updated_at"] as string,
          }
        : null,
    ),
    importedOrderIds: (imports.data ?? []).map((r) => r.order_id as string),
  };
}

const prefsToRow = (userId: string, p: PantryPreferences) => ({
  user_id: userId,
  alerts_enabled: p.alertsEnabled,
  low_stock_alerts: p.lowStockAlerts,
  expiry_alerts: p.expiryAlerts,
  repurchase_alerts: p.repurchaseAlerts,
  expiry_warning_days: p.expiryWarningDays,
  running_out_warning_days: p.runningOutWarningDays,
  default_category: p.defaultCategory,
  updated_at: nowIso(),
});

async function loadPantry(userId: string | undefined): Promise<PantryState> {
  const local = readLocal();
  if (!userId) return local;
  const remote = await fetchRemote(userId);
  const hasLocal = local.items.length > 0 || local.events.length > 0;
  if (!hasLocal) return remote;
  const items = mergePantryItems(remote.items, local.items);
  const { error } = await supabase.from("pantry_items").upsert(
    items.map((e) => itemToRow(userId, e)),
    { onConflict: "user_id,client_key" },
  );
  if (error) throw error;
  const after = await fetchRemote(userId);
  const byKey = new Map(after.items.map((e) => [e.clientKey, e]));
  const known = new Set(after.events.map(eventKey));
  const newEvents = local.events.filter((e) => !known.has(eventKey(e)));
  if (newEvents.length) {
    const { error: evError } = await supabase.from("pantry_events").insert(
      newEvents.map((e) => ({
        user_id: userId,
        item_id: byKey.get(e.itemClientKey)?.id ?? null,
        client_key: e.itemClientKey,
        product_id: e.productId,
        name_snapshot: e.nameSnapshot,
        kind: e.kind,
        qty_delta: e.qtyDelta,
        qty_after: e.qtyAfter,
        note: e.note,
        occurred_at: e.occurredAt,
      })),
    );
    if (evError) throw evError;
  }
  const localPrefsNewer =
    (local.preferences.updatedAt ?? "") > (remote.preferences.updatedAt ?? "");
  if (localPrefsNewer) {
    const { error: prefError } = await supabase
      .from("pantry_preferences")
      .upsert(prefsToRow(userId, local.preferences), { onConflict: "user_id" });
    if (prefError) throw prefError;
  }
  clearLocal();
  return fetchRemote(userId);
}

export function usePantry() {
  const { user, loading } = useAuth();
  const qc = useQueryClient();
  const key = ["pantry", user?.id ?? "guest"];
  const q = useQuery({ queryKey: key, queryFn: () => loadPantry(user?.id), enabled: !loading });
  const state = q.data ?? emptyState();
  const entries = state.items;
  const invalidate = () => qc.invalidateQueries({ queryKey: ["pantry"] });

  const run = async (fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (e) {
      toast.error("Não foi possível salvar sua despensa. Tente novamente.");
      throw e;
    } finally {
      await invalidate();
    }
  };
  const guestWrite = (next: PantryState) => {
    writeLocal(next);
    qc.setQueryData(key, next);
  };

  const saveItem = async (input: PantryEntryInput): Promise<PantryEntry> => {
    const existing = entries.find(
      (e) =>
        (input.id && e.id === input.id) ||
        (input.clientKey && e.clientKey === input.clientKey) ||
        (input.productId && e.productId === input.productId),
    );
    const merged = normalizePantryEntry({
      ...existing,
      ...input,
      clientKey:
        input.clientKey ??
        existing?.clientKey ??
        (input.productId ? `product:${input.productId}` : newKey()),
      informedAt: input.informedAt ?? (input.qty !== undefined ? nowIso() : existing?.informedAt),
      updatedAt: nowIso(),
    });
    if (!merged) throw new Error("Informe um produto ou nome do item.");
    await run(async () => {
      if (!user) {
        guestWrite({
          ...state,
          items: mergePantryItems(
            entries.filter((e) => e.clientKey !== merged.clientKey),
            [merged],
          ),
        });
        return;
      }
      const { error } = await supabase
        .from("pantry_items")
        .upsert(itemToRow(user.id, merged), { onConflict: "user_id,client_key" });
      if (error) throw error;
    });
    return merged;
  };

  const addMany = (
    items: { productId: string; qty?: number; name?: string; unit?: string }[],
    source: PantrySource,
  ) => {
    void (async () => {
      for (const i of items) {
        const cur = entries.find((e) => e.productId === i.productId);
        await saveItem({
          productId: i.productId,
          qty: Math.max(cur?.qty ?? 0, i.qty ?? 1),
          source: cur?.source ?? source,
          nameSnapshot: i.name ?? cur?.nameSnapshot,
          unit: i.unit ?? cur?.unit,
          archivedAt: null,
        });
      }
      toast.success(
        items.length === 1
          ? "Salvo na Minha Despensa"
          : `${items.length} produtos salvos na Minha Despensa`,
        { duration: 1800 },
      );
    })().catch(() => undefined);
  };

  const remove = (entryOrProductId: PantryEntry | string) => {
    const entry =
      typeof entryOrProductId === "string"
        ? entries.find((e) => e.productId === entryOrProductId)
        : entryOrProductId;
    if (!entry) return;
    void run(async () => {
      if (!user) {
        guestWrite({ ...state, items: entries.filter((e) => e.clientKey !== entry.clientKey) });
        return;
      }
      const { error } = await supabase
        .from("pantry_items")
        .delete()
        .eq("user_id", user.id)
        .eq("client_key", entry.clientKey);
      if (error) throw error;
    }).catch(() => undefined);
  };

  const applyChange = async (
    entry: PantryEntry,
    kind: "consume" | "adjust" | "restock",
    amount: number,
    note?: string,
  ) => {
    const rpcKind = kind === "consume" ? "consumed" : kind === "adjust" ? "adjusted" : "restocked";
    await run(async () => {
      if (user && entry.id) {
        const { error } = await supabase.rpc("pantry_apply_change", {
          _item_id: entry.id,
          _kind: rpcKind,
          _qty: amount,
          ...(note ? { _note: note } : {}),
        });
        if (error) throw error;
        return;
      }
      const qtyAfter = clampQty(
        kind === "consume" ? entry.qty - amount : kind === "restock" ? entry.qty + amount : amount,
      );
      const event = normalizePantryEvent({
        itemClientKey: entry.clientKey,
        productId: entry.productId,
        nameSnapshot: entry.nameSnapshot ?? entry.manualName,
        kind: rpcKind,
        qtyDelta: qtyAfter - entry.qty,
        qtyAfter,
        note: note ?? null,
        occurredAt: nowIso(),
      })!;
      const nextItem = {
        ...entry,
        qty: qtyAfter,
        informedAt: nowIso(),
        updatedAt: nowIso(),
        archivedAt: kind === "restock" ? null : entry.archivedAt,
      };
      if (!user) {
        guestWrite({
          ...state,
          items: entries.map((e) => (e.clientKey === entry.clientKey ? nextItem : e)),
          events: [event, ...state.events],
        });
        return;
      }
      const { data, error } = await supabase
        .from("pantry_items")
        .upsert(itemToRow(user.id, nextItem), { onConflict: "user_id,client_key" })
        .select("id")
        .single();
      if (error) throw error;
      const { error: evError } = await supabase.from("pantry_events").insert({
        user_id: user.id,
        item_id: data.id,
        client_key: entry.clientKey,
        product_id: entry.productId,
        name_snapshot: event.nameSnapshot,
        kind: rpcKind,
        qty_delta: event.qtyDelta,
        qty_after: qtyAfter,
        note: note ?? null,
      });
      if (evError) throw evError;
    });
  };

  const setPreferences = async (patch: Partial<PantryPreferences>) => {
    const preferences = normalizePantryPreferences({
      ...state.preferences,
      ...patch,
      updatedAt: nowIso(),
    });
    await run(async () => {
      if (!user) {
        guestWrite({ ...state, preferences });
        return;
      }
      const { error } = await supabase
        .from("pantry_preferences")
        .upsert(prefsToRow(user.id, preferences), { onConflict: "user_id" });
      if (error) throw error;
    });
  };

  const importDeliveredOrder = async (orderId: string) => {
    if (!user) throw new Error("Entre na sua conta para importar um pedido entregue.");
    let result: unknown;
    await run(async () => {
      const { data, error } = await supabase.rpc("import_delivered_order_to_pantry", {
        _order_id: orderId,
      });
      if (error) throw error;
      result = data;
    });
    const r = result as { already_imported?: boolean } | null;
    toast.success(
      r?.already_imported
        ? "Esse pedido já estava na despensa."
        : "Pedido entregue adicionado à despensa.",
    );
    return result;
  };

  const deleteAll = async () => {
    await run(async () => {
      if (!user) {
        clearLocal();
        qc.setQueryData(key, emptyState());
        return;
      }
      for (const table of [
        "pantry_events",
        "pantry_order_imports",
        "pantry_items",
        "pantry_preferences",
      ] as const) {
        const { error } = await supabase.from(table).delete().eq("user_id", user.id);
        if (error) throw error;
      }
    });
  };

  return {
    entries,
    items: entries,
    events: state.events,
    preferences: state.preferences,
    importedOrderIds: state.importedOrderIds,
    loading: loading || q.isLoading,
    signedIn: !!user,
    error: q.error,
    has: useCallback(
      (id: string) => entries.some((e) => e.productId === id && !e.archivedAt),
      [entries],
    ),
    addMany,
    saveItem,
    applyChange,
    importDeliveredOrder,
    setPreferences,
    deleteAll,
    exportData: async () => ({
      exportedAt: nowIso(),
      items: entries,
      events: state.events,
      preferences: state.preferences,
      importedOrderIds: state.importedOrderIds,
    }),
    setQty: (e: PantryEntry, qty: number) => {
      void saveItem({ ...e, qty }).catch(() => undefined);
    },
    remove,
  };
}

export type PantryOrderWithStatus = PantryOrder & {
  status: string | null;
  deliveredAt: string | null;
};

/** Pedidos da conta (status real) ou deste aparelho (sem status comprovado). */
export function usePantryOrders() {
  const { user, loading } = useAuth();
  return useQuery({
    queryKey: ["pantry-orders", user?.id ?? "guest"],
    enabled: !loading,
    queryFn: async (): Promise<PantryOrderWithStatus[]> => {
      const local: PantryOrderWithStatus[] = getOrders().map((o) => ({
        id: `local-${o.id}`,
        label: "Pedido pelo WhatsApp",
        createdAt: o.createdAt,
        total: o.total,
        items: o.items,
        status: null,
        deliveredAt: null,
      }));
      if (!user) return local;
      const { data, error } = await supabase
        .from("orders")
        .select(
          "id, order_number, created_at, total, status, operational_status, delivered_at, order_items(product_id, product_name, unit_price, quantity)",
        )
        .eq("user_id", user.id)
        .neq("status", "cancelled")
        .order("created_at", { ascending: false })
        .limit(30);
      if (error) throw error;
      const remote = (data ?? []).map((o) => ({
        id: o.id,
        label: `Pedido ${o.order_number}`,
        createdAt: o.created_at,
        total: Number(o.total),
        status: (o.operational_status as string | null) ?? o.status,
        deliveredAt: o.delivered_at as string | null,
        items: o.order_items.map((i) => ({
          productId: i.product_id,
          name: i.product_name,
          price: Number(i.unit_price),
          qty: i.quantity,
        })),
      }));
      return [...remote, ...local].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },
  });
}
