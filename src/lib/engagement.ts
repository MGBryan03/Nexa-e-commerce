/**
 * Acesso a recorrências, fidelidade e notificações do cliente.
 * Tudo passa pelas regras de acesso do banco: o cliente só vê e altera o que é seu,
 * e não consegue gravar pontos nem notificações (apenas o servidor da loja).
 *
 * Fase 32 (migration 0023): settings/tiers/rewards/campaigns ativos são
 * legíveis pelo cliente (RLS), propostas de recorrência vêm de
 * `subscription_occurrences` e confirmar/pular passa pelas RPCs do dono.
 * Enquanto a 0023 não é aplicada, as leituras novas falham de forma
 * honesta (erro do servidor) ou caem para o select legado — nenhum
 * benefício/proposta é inventado no cliente.
 */
import { supabase } from "@/integrations/supabase/client";
import type {
  Frequency,
  FrequencyType,
  FulfillmentType,
  SubscriptionOccurrence,
  SubscriptionStatus,
} from "@/lib/recurrence";
import {
  DEFAULT_LOYALTY_SETTINGS,
  type LoyaltyCampaign,
  type LoyaltyReward,
  type LoyaltySettings,
  type LoyaltyTier,
  type LoyaltyTx,
} from "@/lib/loyalty";

export type SubscriptionItemRow = {
  id: string;
  subscription_id: string;
  product_id: string;
  /** Alias camelCase para a UI. */
  productId: string;
  variant_id: string | null;
  quantity: number;
  estimated_grams: number | null;
};

export type Subscription = {
  id: string;
  product_id: string | null;
  quantity: number;
  frequency_days: number;
  next_date: string;
  status: SubscriptionStatus;
  created_at: string;
  name?: string | null;
  frequency_type?: FrequencyType | null;
  interval_days?: number | null;
  fulfillment_type?: FulfillmentType;
  cep?: string | null;
  delivery_address?: string | null;
  delivery_slot?: string | null;
  notes?: string | null;
  items?: SubscriptionItemRow[];
};

const SUBSCRIPTION_COLUMNS =
  "id, product_id, quantity, frequency_days, next_date, status, created_at, name, frequency_type, interval_days, fulfillment_type, cep, delivery_address, delivery_slot, notes";
const SUBSCRIPTION_COLUMNS_LEGACY =
  "id, product_id, quantity, frequency_days, next_date, status, created_at";

export async function fetchSubscriptions(): Promise<Subscription[]> {
  const { data, error } = await supabase
    .from("subscriptions")
    .select(SUBSCRIPTION_COLUMNS)
    .order("created_at", { ascending: false });
  if (error) {
    // Pré-0023: colunas novas não existem; leitura legada continua valendo.
    const legacy = await supabase
      .from("subscriptions")
      .select(SUBSCRIPTION_COLUMNS_LEGACY)
      .order("created_at", { ascending: false });
    if (legacy.error) throw legacy.error;
    return legacy.data as Subscription[];
  }
  const subscriptions = data as Subscription[];
  const items = await fetchSubscriptionItems().catch(() => [] as SubscriptionItemRow[]);
  if (items.length > 0) {
    const bySubscription = new Map<string, SubscriptionItemRow[]>();
    for (const item of items) {
      const list = bySubscription.get(item.subscription_id) ?? [];
      list.push(item);
      bySubscription.set(item.subscription_id, list);
    }
    for (const sub of subscriptions) sub.items = bySubscription.get(sub.id) ?? [];
  }
  return subscriptions;
}

export async function fetchSubscriptionItems(): Promise<SubscriptionItemRow[]> {
  const { data, error } = await supabase
    .from("subscription_items")
    .select("id, subscription_id, product_id, variant_id, quantity, estimated_grams")
    .order("created_at", { ascending: true });
  if (error) throw error;
  return (data ?? []).map((item) => ({
    ...item,
    productId: item.product_id,
  })) as SubscriptionItemRow[];
}

export type CreateSubscriptionInput = {
  productId?: string | null;
  quantity?: number;
  frequency?: Frequency | number;
  nextDate: string;
  name?: string | null;
  frequencyType?: FrequencyType;
  frequency_type?: FrequencyType;
  intervalDays?: number;
  interval_days?: number;
  fulfillmentType?: FulfillmentType;
  fulfillment_type?: FulfillmentType;
  cep?: string | null;
  deliveryAddress?: string | null;
  delivery_address?: string | null;
  deliverySlot?: string | null;
  delivery_slot?: string | null;
  notes?: string | null;
  items?: {
    productId: string;
    product_id?: string;
    variantId?: string | null;
    variant_id?: string | null;
    quantity: number;
    estimatedGrams?: number | null;
    estimated_grams?: number | null;
  }[];
};

export async function createSubscription(userId: string, s: CreateSubscriptionInput) {
  const intervalDays = s.intervalDays ?? s.interval_days ?? s.frequency ?? 30;
  const frequencyType =
    s.frequencyType ??
    s.frequency_type ??
    (intervalDays === 7
      ? "weekly"
      : intervalDays === 15
        ? "biweekly"
        : intervalDays === 30
          ? "monthly"
          : "custom");
  const fulfillment = s.fulfillmentType ?? s.fulfillment_type ?? "delivery";
  const firstItem = s.items?.[0];
  const { data, error } = await supabase
    .from("subscriptions")
    .insert({
      user_id: userId,
      product_id: s.productId ?? firstItem?.productId ?? null,
      quantity: s.quantity ?? firstItem?.quantity ?? 1,
      frequency_days: intervalDays,
      frequency_type: frequencyType,
      interval_days: intervalDays,
      next_date: s.nextDate,
      name: s.name ?? null,
      fulfillment_type: fulfillment,
      cep: fulfillment === "delivery" ? (s.cep?.replace(/\D/g, "") ?? null) : null,
      delivery_address:
        fulfillment === "delivery" ? (s.deliveryAddress ?? s.delivery_address ?? null) : null,
      delivery_slot:
        fulfillment === "delivery" ? (s.deliverySlot ?? s.delivery_slot ?? null) : null,
      notes: s.notes ?? null,
    })
    .select("id")
    .single();
  if (error) throw error;
  if (s.items && s.items.length > 0) {
    const { error: itemsError } = await supabase.from("subscription_items").insert(
      s.items.map((item) => ({
        subscription_id: data.id,
        product_id: item.productId ?? item.product_id ?? "",
        variant_id: item.variantId ?? item.variant_id ?? null,
        quantity: item.quantity,
        estimated_grams: item.estimatedGrams ?? item.estimated_grams ?? null,
      })),
    );
    if (itemsError) throw itemsError;
  }
  return data.id as string;
}

export type UpdateSubscriptionPatch = Partial<{
  name: string | null;
  quantity: number;
  frequency_days: number;
  frequency_type: FrequencyType;
  interval_days: number;
  next_date: string;
  status: SubscriptionStatus;
  fulfillment_type: FulfillmentType;
  cep: string | null;
  delivery_address: string | null;
  delivery_slot: string | null;
  notes: string | null;
}>;

export async function updateSubscription(id: string, patch: UpdateSubscriptionPatch) {
  const { error } = await supabase.from("subscriptions").update(patch).eq("id", id);
  if (error) throw error;
}

export function subscriptionErrorMessage(
  err: { message?: string; code?: string } | null | undefined,
) {
  const m = err?.message ?? "";
  if (m.includes("amanhã") || m.includes("60 dias")) return m;
  if (m.includes("endereço") || m.includes("CEP")) return m;
  if (m.includes("indisponível")) return "Produto indisponível no momento. Tente mais tarde.";
  if (m.includes("cancelada")) return "Esta recorrência foi cancelada e não pode ser alterada.";
  return "Não foi possível salvar a recorrência. Tente novamente.";
}

export async function fetchLoyalty(): Promise<LoyaltyTx[]> {
  const { data, error } = await supabase
    .from("loyalty_transactions")
    .select(
      "id, kind, points, status, description, order_ref, created_at, confirmed_at, expires_at, campaign_id, reward_id, reversal_of",
    )
    .order("created_at", { ascending: false })
    .limit(200);
  if (error) {
    const legacy = await supabase
      .from("loyalty_transactions")
      .select("id, kind, points, status, description, order_ref, created_at, confirmed_at")
      .order("created_at", { ascending: false })
      .limit(200);
    if (legacy.error) throw legacy.error;
    return legacy.data as LoyaltyTx[];
  }
  return data as LoyaltyTx[];
}

export type SubscriptionEvent = {
  id: string;
  subscription_id: string;
  event: "created" | "edited" | "paused" | "resumed" | "cancelled";
  details: {
    quantity?: number;
    frequency_days?: number;
    frequency_type?: string;
    interval_days?: number;
    next_date?: string;
    name?: string | null;
    fulfillment_type?: string;
  };
  created_at: string;
};

/** Histórico das recorrências — gravado só pelo banco a cada mudança. */
export async function fetchSubscriptionEvents(): Promise<SubscriptionEvent[]> {
  const { data, error } = await supabase
    .from("subscription_events")
    .select("id, subscription_id, event, details, created_at")
    .order("created_at", { ascending: false })
    .limit(300);
  if (error) throw error;
  return data as SubscriptionEvent[];
}

export type LoyaltyBalance = {
  available: number;
  pending: number;
  earnedTotal: number;
  expired: number;
  debt: number;
  lifetimePoints: number;
};

/** Saldo oficial calculado pelo banco (lotes FIFO, expiração e dívida). */
export async function fetchLoyaltyBalance(): Promise<LoyaltyBalance> {
  const { data, error } = await supabase.rpc("my_loyalty_balance");
  if (error) throw error;
  const r: Partial<{
    available: number;
    pending: number;
    earned_total: number;
    expired: number;
    debt: number;
    lifetime_points: number;
  }> = (Array.isArray(data) ? data[0] : data) ?? {};
  return {
    available: r.available ?? 0,
    pending: r.pending ?? 0,
    earnedTotal: r.earned_total ?? 0,
    expired: r.expired ?? 0,
    debt: r.debt ?? 0,
    lifetimePoints: r.lifetime_points ?? r.earned_total ?? 0,
  };
}

// ---------------------------------------------------------------------------
// Programa de fidelidade (Fase 32): regras/níveis/recompensas/campanhas
// ativos e vigentes, legíveis pelo cliente via RLS.
// ---------------------------------------------------------------------------

type LoyaltySettingsRow = {
  active: boolean;
  points_per_real: number;
  points_per_real_redeemed: number;
  min_redeem_points: number;
  max_redeem_share_of_order: number;
  expiration_months: number;
  redemption_enabled: boolean;
  scheduler_enabled: boolean;
  scheduler_status: string;
};

export async function fetchLoyaltySettings(): Promise<LoyaltySettings> {
  const { data, error } = await supabase
    .from("loyalty_settings")
    .select(
      "active, points_per_real, points_per_real_redeemed, min_redeem_points, max_redeem_share_of_order, expiration_months, redemption_enabled, scheduler_enabled, scheduler_status",
    )
    .eq("id", true)
    .maybeSingle();
  if (error) throw error;
  if (!data) return DEFAULT_LOYALTY_SETTINGS;
  const row = data as LoyaltySettingsRow;
  return {
    active: row.active,
    pointsPerReal: Number(row.points_per_real),
    pointsPerRealRedeemed: Number(row.points_per_real_redeemed),
    minRedeemPoints: Number(row.min_redeem_points),
    maxRedeemShareOfOrder: Number(row.max_redeem_share_of_order),
    expirationMonths: Number(row.expiration_months),
    redemptionEnabled: row.redemption_enabled,
    schedulerEnabled: row.scheduler_enabled,
    schedulerStatus: row.scheduler_status,
  };
}

export async function fetchLoyaltyTiers(): Promise<LoyaltyTier[]> {
  const { data, error } = await supabase
    .from("loyalty_tiers")
    .select("id, name, min_lifetime_points, multiplier, benefit, active, sort_order")
    .order("sort_order", { ascending: true });
  if (error) throw error;
  return (data ?? []).map((t) => ({ ...t, multiplier: Number(t.multiplier) })) as LoyaltyTier[];
}

export async function fetchLoyaltyRewards(): Promise<LoyaltyReward[]> {
  const { data, error } = await supabase
    .from("loyalty_rewards")
    .select(
      "id, name, description, points_cost, discount_type, value, starts_at, ends_at, stock, limit_per_user, active, sort_order",
    )
    .order("sort_order", { ascending: true });
  if (error) throw error;
  return (data ?? []).map((r) => ({
    ...r,
    value: r.value == null ? null : Number(r.value),
  })) as LoyaltyReward[];
}

export async function fetchLoyaltyCampaigns(): Promise<LoyaltyCampaign[]> {
  const { data, error } = await supabase
    .from("loyalty_campaigns")
    .select(
      "id, name, description, multiplier, bonus_points, min_subtotal, starts_at, ends_at, active",
    )
    .order("created_at", { ascending: false });
  if (error) throw error;
  return (data ?? []).map((c) => ({
    ...c,
    multiplier: Number(c.multiplier),
    min_subtotal: Number(c.min_subtotal),
  })) as LoyaltyCampaign[];
}

export type LoyaltyProgram = {
  settings: LoyaltySettings;
  tiers: LoyaltyTier[];
  rewards: LoyaltyReward[];
  campaigns: LoyaltyCampaign[];
  balance: LoyaltyBalance;
};

/** Programa completo do cliente; sem a 0023, o erro do servidor sobe. */
export async function fetchLoyaltyProgram(): Promise<LoyaltyProgram> {
  const [settings, tiers, rewards, campaigns, balance] = await Promise.all([
    fetchLoyaltySettings(),
    fetchLoyaltyTiers(),
    fetchLoyaltyRewards(),
    fetchLoyaltyCampaigns(),
    fetchLoyaltyBalance(),
  ]);
  return { settings, tiers, rewards, campaigns, balance };
}

// ---------------------------------------------------------------------------
// Propostas de recorrência (Fase 32): leitura das próprias + confirmar/pular
// pelas RPCs do dono. Confirmar devolve o snapshot para montar o carrinho;
// nenhum pedido ou cobrança nasce da proposta.
// ---------------------------------------------------------------------------

export async function fetchSubscriptionProposals(): Promise<SubscriptionOccurrence[]> {
  const { data, error } = await supabase
    .from("subscription_occurrences")
    .select(
      "id, subscription_id, user_id, occurrence_date, status, items_snapshot, problems, subtotal_cents, savings_cents, delivery_fee_cents, total_cents, order_id, notified_at, confirmed_at, skipped_at, created_at",
    )
    .order("occurrence_date", { ascending: false })
    .limit(100);
  if (error) throw error;
  return data as unknown as SubscriptionOccurrence[];
}

/** Alias curto do contrato da Fase 32. */
export const fetchProposals = fetchSubscriptionProposals;

export type ConfirmOccurrenceResult = {
  ok: boolean;
  error?: string;
  occurrence_id: string;
  subscription_id?: string;
  occurrence_date?: string;
  status: string;
  items?: {
    product_id: string;
    variant_id: string | null;
    quantity: number;
    estimated_grams: number | null;
    unit_price_cents: number;
  }[];
  problems?: unknown[];
  subtotal_cents?: number;
  savings_cents?: number;
  delivery_fee_cents?: number;
  total_cents?: number;
  fulfillment_type?: FulfillmentType;
  cep?: string | null;
  delivery_address?: string | null;
  delivery_slot?: string | null;
  order_id?: string | null;
};

export async function confirmSubscriptionOccurrence(
  occurrenceId: string,
): Promise<ConfirmOccurrenceResult> {
  const { data, error } = await supabase.rpc("confirm_subscription_occurrence", {
    _occurrence_id: occurrenceId,
  });
  if (error) throw error;
  return data as unknown as ConfirmOccurrenceResult;
}

export async function skipSubscriptionOccurrence(occurrenceId: string) {
  const { data, error } = await supabase.rpc("skip_subscription_occurrence", {
    _occurrence_id: occurrenceId,
  });
  if (error) throw error;
  return data as unknown as {
    ok: boolean;
    error?: string;
    occurrence_id: string;
    status: string;
  };
}

export const NOTIFICATION_EVENTS = [
  { key: "order_confirmed", label: "Pedido confirmado" },
  { key: "order_preparing", label: "Pedido em preparação" },
  { key: "order_out_for_delivery", label: "Pedido saiu para entrega" },
  { key: "order_delivered", label: "Pedido entregue" },
  { key: "back_in_stock", label: "Produto voltou ao estoque" },
  { key: "recurring_reminder", label: "Próxima entrega recorrente" },
] as const;
export type NotificationEvent = (typeof NOTIFICATION_EVENTS)[number]["key"];

export type NotificationPrefs = Record<NotificationEvent, boolean> & {
  channel_email: boolean;
  channel_whatsapp: boolean;
  whatsapp_consent_at: string | null;
};

export const DEFAULT_PREFS: NotificationPrefs = {
  order_confirmed: true,
  order_preparing: true,
  order_out_for_delivery: true,
  order_delivered: true,
  back_in_stock: false,
  recurring_reminder: true,
  channel_email: true,
  channel_whatsapp: false,
  whatsapp_consent_at: null,
};

export async function fetchNotificationPrefs(userId: string): Promise<NotificationPrefs> {
  const { data, error } = await supabase
    .from("notification_preferences")
    .select(
      "order_confirmed, order_preparing, order_out_for_delivery, order_delivered, back_in_stock, recurring_reminder, channel_email, channel_whatsapp, whatsapp_consent_at",
    )
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw error;
  return data ?? DEFAULT_PREFS;
}

export async function saveNotificationPrefs(userId: string, prefs: NotificationPrefs) {
  // O registro de consentimento do WhatsApp é definido pelo servidor.
  const { whatsapp_consent_at: _ignored, ...rest } = prefs;
  const { error } = await supabase
    .from("notification_preferences")
    .upsert({ user_id: userId, ...rest }, { onConflict: "user_id" });
  if (error) throw error;
}

export type AppNotification = {
  id: string;
  event: NotificationEvent;
  title: string;
  body: string;
  channel: string;
  delivery_status: "pending" | "sent" | "failed";
  created_at: string;
  read_at: string | null;
};

export async function fetchNotifications(): Promise<AppNotification[]> {
  const { data, error } = await supabase
    .from("notifications")
    .select("id, event, title, body, channel, delivery_status, created_at, read_at")
    .order("created_at", { ascending: false })
    .limit(100);
  if (error) throw error;
  return data as AppNotification[];
}

export async function markNotificationRead(id: string) {
  const { error } = await supabase
    .from("notifications")
    .update({ read_at: new Date().toISOString() })
    .eq("id", id);
  if (error) throw error;
}
