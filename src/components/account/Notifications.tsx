import { useEffect, useState } from "react";
import { STORE_NAME } from "@/config/store";
import { Loading } from "@/components/Loading";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { format } from "date-fns";
import { Bell } from "lucide-react";
import { toast } from "sonner";
import { Switch } from "@/components/ui/switch";
import { useServerFn } from "@tanstack/react-start";
import {
  getMyBirthDate,
  getMyCrmConsent,
  setMyBirthDate,
  setMyCrmConsent,
  type CrmChannel,
} from "@/lib/crm.functions";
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
      ) : prefsQ.isError ? (
        <div
          role="alert"
          className="mt-4 rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm"
        >
          <p className="font-semibold">Não foi possível carregar suas preferências.</p>
          <p className="mt-1 text-muted-foreground">
            Para não salvar padrões por cima das suas escolhas, o formulário fica bloqueado até
            carregar.
          </p>
          <button
            type="button"
            className="mt-3 h-10 rounded-lg bg-primary px-4 font-semibold text-primary-foreground"
            onClick={() => void prefsQ.refetch()}
          >
            Tentar de novo
          </button>
        </div>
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

      <MarketingConsent userId={userId} />

      <div className="mt-6">
        <h3 className="text-sm font-semibold">Histórico de notificações</h3>
        {listQ.isLoading ? (
          <Loading className="mt-2" />
        ) : listQ.isError ? (
          <p role="alert" className="mt-2 text-sm text-destructive">
            Não foi possível carregar o histórico.{" "}
            <button
              type="button"
              className="font-semibold underline"
              onClick={() => void listQ.refetch()}
            >
              Tentar de novo
            </button>
          </p>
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

/**
 * Consentimento de MARKETING (Fase 33) — separado dos avisos de pedido
 * acima (transacionais): desligar propaganda aqui nunca desliga aviso
 * de pedido, e vice-versa. Estado real via `getMyCrmConsent`
 * (sem registro = não consentiu); cada toggle grava na hora com
 * `setMyCrmConsent({ channel, granted, source: "preferencias" })`.
 * Opt-out vale imediatamente para as próximas campanhas do canal.
 * Canais são só in_app/email/whatsapp/push. Nenhum outro
 * dado é coletado aqui: sem endpoint de atualização no backend, nada
 * é pedido nem guardado por esta tela.
 */
const MARKETING_CHANNELS: [CrmChannel, string, string][] = [
  ["in_app", "Dentro da conta", "Ofertas e novidades aqui na sua conta da loja."],
  ["email", "E-mail", "Ofertas e novidades no seu e-mail."],
  ["whatsapp", "WhatsApp", "Ofertas e novidades no telefone cadastrado."],
  ["push", "Push", "Ofertas e novidades como notificação no aparelho."],
];

function MarketingConsent({ userId }: { userId: string }) {
  const qc = useQueryClient();
  const getConsent = useServerFn(getMyCrmConsent);
  const setConsent = useServerFn(setMyCrmConsent);
  const getBirthDate = useServerFn(getMyBirthDate);
  const setBirthDate = useServerFn(setMyBirthDate);
  const birthQuery = useQuery({ queryKey: ["birth-date", userId], queryFn: () => getBirthDate() });
  const saveBirthDate = useMutation({
    mutationFn: async (birthDate: string | null) => setBirthDate({ data: { birthDate } }),
    onSuccess: (result) => {
      qc.setQueryData(["birth-date", userId], result);
      toast.success("Aniversário salvo.");
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Não foi possível salvar."),
  });
  const query = useQuery({
    queryKey: ["marketing-consent", userId],
    queryFn: () => getConsent(),
  });

  const save = useMutation({
    mutationFn: async (args: { channel: CrmChannel; granted: boolean }) =>
      setConsent({ data: { ...args, source: "preferencias" } }),
    onSuccess: (result) => {
      qc.setQueryData(["marketing-consent", userId], result);
      toast.success("Preferências de marketing salvas.");
    },
    onError: (e) => {
      toast.error(e instanceof Error ? e.message : "Não foi possível salvar. Tente de novo.");
      void query.refetch();
    },
  });
  const optOutAll = useMutation({
    mutationFn: async () => {
      let last: Awaited<ReturnType<typeof setConsent>> | null = null;
      for (const [channel] of MARKETING_CHANNELS) {
        last = await setConsent({
          data: { channel, granted: false, source: "preferencias" },
        });
      }
      return last;
    },
    onSuccess: (result) => {
      if (result) qc.setQueryData(["marketing-consent", userId], result);
      toast.success("Marketing desligado em todos os canais.");
    },
    onError: (e) => {
      toast.error(
        e instanceof Error ? e.message : "Não foi possível desligar tudo. Tente de novo.",
      );
      void query.refetch();
    },
  });

  const consentOf = (channel: CrmChannel) =>
    query.data?.consents.find((c) => c.channel === channel);
  const granted = (channel: CrmChannel) => consentOf(channel)?.state === "granted";
  const anyOn = MARKETING_CHANNELS.some(([channel]) => granted(channel));
  const busy = save.isPending || optOutAll.isPending;

  return (
    <div className="mt-6 border-t border-border pt-5">
      <h3 className="text-sm font-semibold">Ofertas e novidades (marketing)</h3>
      <p className="mt-1 text-xs text-muted-foreground">
        Isto é só propaganda: ofertas e novidades da loja. É separado dos avisos dos seus pedidos
        acima — desligar aqui <strong>não</strong> desliga aviso de pedido, e você pode desligar
        quando quiser (opt-out), sem precisar falar com a loja. Sem registro, a loja não manda
        marketing naquele canal. Por e-mail, WhatsApp e push o consentimento fica registrado, mas o
        envio externo ainda depende de a loja conectar o serviço de envio — só dentro da conta a
        oferta chega de verdade por enquanto.
      </p>
      {query.isLoading ? (
        <Loading className="mt-3" />
      ) : query.isError ? (
        <p className="mt-3 text-sm text-destructive">
          Não foi possível carregar suas preferências de marketing.{" "}
          <button
            type="button"
            className="font-semibold underline"
            onClick={() => void query.refetch()}
          >
            Tentar de novo
          </button>
        </p>
      ) : (
        <>
          <ul className="mt-2 divide-y divide-border">
            {MARKETING_CHANNELS.map(([channel, text, description]) => {
              const consent = consentOf(channel);
              return (
                <li key={channel} className="flex items-center justify-between gap-3 py-2 text-sm">
                  <label htmlFor={`mkt-${channel}`}>
                    {text}
                    <span className="block text-xs text-muted-foreground">
                      {description}
                      {consent?.state === "granted" && consent.consentAt
                        ? ` Autorizado em ${format(new Date(consent.consentAt), "dd/MM/yyyy")}.`
                        : consent?.state === "denied" && consent.optoutAt
                          ? ` Desligado em ${format(new Date(consent.optoutAt), "dd/MM/yyyy")}.`
                          : consent?.state === "unknown"
                            ? " Sem registro: a loja não manda marketing aqui."
                            : ""}
                    </span>
                  </label>
                  <Switch
                    id={`mkt-${channel}`}
                    checked={granted(channel)}
                    disabled={busy}
                    onCheckedChange={(v) => save.mutate({ channel, granted: v })}
                  />
                </li>
              );
            })}
          </ul>
          <label className="mt-4 block text-sm">
            Aniversário (opcional)
            <span className="block text-xs text-muted-foreground">
              Só se você quiser receber oferta de aniversário. Pode apagar quando quiser.
            </span>
            <input
              type="date"
              className="mt-2 h-10 rounded-lg border border-border bg-background px-3"
              value={birthQuery.data?.birthDate ?? ""}
              disabled={birthQuery.isLoading || birthQuery.isError || saveBirthDate.isPending}
              onChange={(e) => saveBirthDate.mutate(e.target.value || null)}
            />
          </label>
          {anyOn && (
            <button
              type="button"
              disabled={busy}
              onClick={() => optOutAll.mutate()}
              className="mt-2 h-10 rounded-lg border border-border px-4 text-sm font-semibold hover:bg-muted disabled:opacity-60"
            >
              {optOutAll.isPending ? "Desligando…" : "Não quero receber marketing em nenhum canal"}
            </button>
          )}
        </>
      )}
    </div>
  );
}
