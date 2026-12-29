/**
 * Acesso a recorrências, fidelidade e notificações do cliente.
 * Tudo passa pelas regras de acesso do banco: o cliente só vê e altera o que é seu,
 * e não consegue gravar pontos nem notificações (apenas o servidor da loja).
 */
import { supabase } from "@/integrations/supabase/client";
import type { Frequency, SubscriptionStatus } from "@/lib/recurrence";
import type { LoyaltyTx } from "@/lib/loyalty";

export type Subscription = {
  id: string;
  product_id: string;
  quantity: number;
  frequency_days: Frequency;
  next_date: string;
  status: SubscriptionStatus;
  created_at: string;
};

export async function fetchSubscriptions(): Promise<Subscription[]> {
  const { data, error } = await supabase
    .from("subscriptions")
    .select("id, product_id, quantity, frequency_days, next_date, status, created_at")
    .order("created_at", { ascending: false });
  if (error) throw error;
  return data as Subscription[];
}

export async function createSubscription(
  userId: string,
  s: { productId: string; quantity: number; frequency: Frequency; nextDate: string },
) {
  const { error } = await supabase.from("subscriptions").insert({
    user_id: userId,
    product_id: s.productId,
    quantity: s.quantity,
    frequency_days: s.frequency,
    next_date: s.nextDate,
  });
  if (error) throw error;
}

export async function updateSubscription(
  id: string,
  patch: Partial<{
    quantity: number;
    frequency_days: Frequency;
    next_date: string;
    status: SubscriptionStatus;
  }>,
) {
  const { error } = await supabase.from("subscriptions").update(patch).eq("id", id);
  if (error) throw error;
}

export function subscriptionErrorMessage(
  err: { message?: string; code?: string } | null | undefined,
) {
  const m = err?.message ?? "";
  if (err?.code === "23505")
    return "Você já tem uma recorrência para este produto. Gerencie em Minha conta.";
  if (m.includes("amanhã") || m.includes("60 dias")) return m;
  if (m.includes("indisponível")) return "Produto indisponível no momento. Tente mais tarde.";
  if (m.includes("cancelada")) return "Esta recorrência foi cancelada e não pode ser alterada.";
  return "Não foi possível salvar a recorrência. Tente novamente.";
}

export async function fetchLoyalty(): Promise<LoyaltyTx[]> {
  const { data, error } = await supabase
    .from("loyalty_transactions")
    .select("id, kind, points, status, description, order_ref, created_at, confirmed_at")
    .order("created_at", { ascending: false })
    .limit(200);
  if (error) throw error;
  return data as LoyaltyTx[];
}

export type SubscriptionEvent = {
  id: string;
  subscription_id: string;
  event: "created" | "edited" | "paused" | "resumed" | "cancelled";
  details: { quantity?: number; frequency_days?: number; next_date?: string };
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
};

/** Saldo oficial calculado pelo banco (inclui expiração). */
export async function fetchLoyaltyBalance(): Promise<LoyaltyBalance> {
  const { data, error } = await supabase.rpc("my_loyalty_balance");
  if (error) throw error;
  const r: Partial<{ available: number; pending: number; earned_total: number; expired: number }> =
    (Array.isArray(data) ? data[0] : data) ?? {};
  return {
    available: r.available ?? 0,
    pending: r.pending ?? 0,
    earnedTotal: r.earned_total ?? 0,
    expired: r.expired ?? 0,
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
