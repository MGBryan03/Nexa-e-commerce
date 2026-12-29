/** Fase 35 — inscrição push voluntária. Sem VITE_VAPID_PUBLIC_KEY: desativado. */
import { supabase } from "@/integrations/supabase/client";
import { pushSupport, urlBase64ToUint8Array, type PushTopic } from "./pwa-core";
const vapid = () =>
  (import.meta.env?.["VITE_VAPID_PUBLIC_KEY"] as string | undefined)?.trim() || null;
export function currentPushSupport() {
  return pushSupport({
    hasServiceWorker: "serviceWorker" in navigator,
    hasPushManager: "PushManager" in window,
    hasNotification: "Notification" in window,
    vapidPublicKey: vapid(),
  });
}
export async function listMyDevices() {
  const { data, error } = await supabase
    .from("push_subscriptions" as never)
    .select("id,device_label,topics,enabled,created_at,last_seen_at")
    .order("created_at", { ascending: false });
  if (error) throw new Error("Não foi possível carregar os dispositivos.");
  return (data ?? []) as unknown as {
    id: string;
    device_label: string;
    topics: string[];
    enabled: boolean;
    created_at: string;
    last_seen_at: string;
  }[];
}
export async function subscribePush(topics: PushTopic[]) {
  if (currentPushSupport() !== "ready")
    throw new Error("Notificações push não estão ativadas nesta loja.");
  const permission = await Notification.requestPermission();
  if (permission !== "granted") throw new Error("Permissão de notificação não concedida.");
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(vapid()!) as BufferSource,
  });
  const json = sub.toJSON();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) throw new Error("Entre na sua conta para ativar notificações.");
  const { error } = await supabase.from("push_subscriptions" as never).upsert(
    {
      user_id: user.id,
      endpoint: json.endpoint,
      p256dh: json.keys?.["p256dh"],
      auth_key: json.keys?.["auth"],
      topics,
      device_label: navigator.userAgent.slice(0, 80),
      enabled: true,
      last_seen_at: new Date().toISOString(),
    } as never,
    { onConflict: "endpoint" },
  );
  if (error) {
    await sub.unsubscribe().catch(() => {});
    throw new Error("Não foi possível salvar a inscrição.");
  }
}
export async function unsubscribePush(id?: string) {
  const reg = await navigator.serviceWorker.getRegistration();
  const sub = await reg?.pushManager.getSubscription();
  if (sub) await sub.unsubscribe().catch(() => {});
  const q = supabase.from("push_subscriptions" as never).delete();
  const { error } = id ? await q.eq("id", id) : await q.eq("endpoint", sub?.endpoint ?? "");
  if (error) throw new Error("Não foi possível remover o dispositivo.");
}
