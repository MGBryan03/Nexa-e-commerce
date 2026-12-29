import { useEffect, useState } from "react";
import { STORE_NAME } from "@/config/store";
import { Loading } from "@/components/Loading";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { format } from "date-fns";
import { Bell } from "lucide-react";
import { toast } from "sonner";
import { Switch } from "@/components/ui/switch";
import {
  DEFAULT_PREFS,
  NOTIFICATION_EVENTS,
  fetchNotificationPrefs,
  fetchNotifications,
  markNotificationRead,
  saveNotificationPrefs,
  type NotificationPrefs,
} from "@/lib/engagement";

export function Notifications({ userId }: { userId: string }) {
  const qc = useQueryClient();
  const prefsQ = useQuery({
    queryKey: ["notif-prefs", userId],
    queryFn: () => fetchNotificationPrefs(userId),
  });
  const listQ = useQuery({ queryKey: ["notifications", userId], queryFn: fetchNotifications });
  const [prefs, setPrefs] = useState<NotificationPrefs>(DEFAULT_PREFS);
  useEffect(() => {
    if (prefsQ.data) setPrefs(prefsQ.data);
  }, [prefsQ.data]);

  const save = useMutation({
    mutationFn: () => saveNotificationPrefs(userId, prefs),
    onSuccess: () => {
      toast.success("Preferências salvas.");
      qc.invalidateQueries({ queryKey: ["notif-prefs", userId] });
    },
    onError: () => toast.error("Não foi possível salvar as preferências."),
  });
  const read = useMutation({
    mutationFn: markNotificationRead,
    onSuccess: () => qc.invalidateQueries({ queryKey: ["notifications", userId] }),
  });

  const toggle = (k: keyof NotificationPrefs) => (v: boolean) =>
    setPrefs((p) => ({ ...p, [k]: v }));

  return (
    <section className="rounded-2xl border border-border bg-card p-6">
      <h2 className="flex items-center gap-2 font-bold text-foreground">
        <Bell className="size-5 text-primary" /> Notificações
      </h2>
      <p className="mt-1 rounded-md bg-accent px-3 py-2 text-xs text-accent-foreground">
        Suas preferências ficam salvas, mas os avisos por e-mail e WhatsApp ainda não estão sendo
        enviados. Eles serão ativados quando a loja conectar o serviço de envio.
      </p>

      {prefsQ.isLoading ? (
        <Loading className="mt-4" />
      ) : (
        <form
          className="mt-4 space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <fieldset>
            <legend className="text-sm font-semibold">Quero ser avisado sobre</legend>
            <ul className="mt-2 divide-y divide-border">
              {NOTIFICATION_EVENTS.map((ev) => (
                <li key={ev.key} className="flex items-center justify-between py-2 text-sm">
                  <label htmlFor={`n-${ev.key}`}>{ev.label}</label>
                  <Switch
                    id={`n-${ev.key}`}
                    checked={prefs[ev.key]}
                    onCheckedChange={toggle(ev.key)}
                  />
                </li>
              ))}
            </ul>
          </fieldset>
          <fieldset>
            <legend className="text-sm font-semibold">Por onde</legend>
            <ul className="mt-2 divide-y divide-border">
              <li className="flex items-center justify-between py-2 text-sm">
                <label htmlFor="n-email">E-mail</label>
                <Switch
                  id="n-email"
                  checked={prefs.channel_email}
                  onCheckedChange={toggle("channel_email")}
                />
              </li>
              <li className="flex items-center justify-between gap-3 py-2 text-sm">
                <label htmlFor="n-wa">
                  WhatsApp
                  <span className="block text-xs text-muted-foreground">
                    Ao ativar, você autoriza o {STORE_NAME} a enviar avisos dos seus pedidos para o
                    telefone cadastrado.
                    {prefs.whatsapp_consent_at &&
                      ` Autorizado em ${format(new Date(prefs.whatsapp_consent_at), "dd/MM/yyyy")}.`}
                  </span>
                </label>
                <Switch
                  id="n-wa"
                  checked={prefs.channel_whatsapp}
                  onCheckedChange={toggle("channel_whatsapp")}
                />
              </li>
            </ul>
          </fieldset>
          <button
            disabled={save.isPending}
            className="h-10 rounded-lg bg-primary px-4 text-sm font-semibold text-primary-foreground hover:bg-primary-dark disabled:opacity-60"
          >
            {save.isPending ? "Salvando..." : "Salvar preferências"}
          </button>
        </form>
      )}

      <div className="mt-6">
        <h3 className="text-sm font-semibold">Histórico de notificações</h3>
        {listQ.isLoading ? (
          <Loading className="mt-2" />
        ) : listQ.isError ? (
          <p className="mt-2 text-sm text-destructive">Não foi possível carregar o histórico.</p>
        ) : (listQ.data ?? []).length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground">Nenhuma notificação por enquanto.</p>
        ) : (
          <ul className="mt-2 space-y-2">
            {(listQ.data ?? []).map((n) => (
              <li
                key={n.id}
                className={`rounded-lg border p-3 text-sm ${n.read_at ? "border-border" : "border-primary"}`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <p className="font-semibold">{n.title}</p>
                    <p className="text-muted-foreground">{n.body}</p>
                    <p className="mt-1 text-[11px] text-muted-foreground">
                      {format(new Date(n.created_at), "dd/MM/yyyy HH:mm")}
                      {n.channel !== "in_app" &&
                        ` · ${n.channel} · ${{ pending: "aguardando envio", sent: "enviado", failed: "falhou" }[n.delivery_status]}`}
                    </p>
                  </div>
                  {!n.read_at && (
                    <button
                      onClick={() => read.mutate(n.id)}
                      className="shrink-0 text-xs font-semibold text-primary"
                    >
                      Marcar como lida
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
