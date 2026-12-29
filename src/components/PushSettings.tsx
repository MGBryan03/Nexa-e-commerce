import { useEffect, useState } from "react";
import { Bell, BellOff } from "lucide-react";
import { PUSH_TOPICS, type PushTopic } from "@/lib/pwa-core";
import { currentPushSupport, listMyDevices, subscribePush, unsubscribePush } from "@/lib/push";
const LABEL: Record<PushTopic, string> = {
  pedidos: "Pedidos",
  entregas: "Entregas",
  ofertas: "Ofertas autorizadas",
};
export function PushSettings() {
  const [support] = useState(() =>
    typeof window === "undefined" ? "unsupported" : currentPushSupport(),
  );
  const [topics, setTopics] = useState<PushTopic[]>(["pedidos", "entregas"]);
  const [devices, setDevices] = useState<Awaited<ReturnType<typeof listMyDevices>>>([]);
  const [msg, setMsg] = useState("");
  const load = () =>
    listMyDevices()
      .then(setDevices)
      .catch(() => setDevices([]));
  useEffect(() => {
    void load();
  }, []);
  return (
    <section
      className="mt-6 rounded-xl border border-border bg-card p-4"
      aria-label="Notificações no aparelho"
    >
      <h2 className="flex items-center gap-2 font-semibold">
        <Bell className="size-5 text-primary" /> Notificações no aparelho
      </h2>
      {support === "unsupported" && (
        <p className="mt-2 text-sm text-muted-foreground">
          Este navegador não suporta notificações push. No iPhone, instale a loja na Tela de Início
          e abra pelo ícone.
        </p>
      )}
      {support === "disabled-no-vapid" && (
        <p className="mt-2 text-sm text-muted-foreground">
          Push ainda não está ativado nesta loja (sem credencial VAPID configurada). Nenhuma
          notificação será enviada por enquanto; avisos seguem no centro de notificações da conta.
        </p>
      )}
      {support === "ready" && (
        <>
          <div className="mt-3 flex flex-wrap gap-3">
            {PUSH_TOPICS.map((t) => (
              <label key={t} className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={topics.includes(t)}
                  onChange={(e) =>
                    setTopics(e.target.checked ? [...topics, t] : topics.filter((x) => x !== t))
                  }
                />
                {LABEL[t]}
              </label>
            ))}
          </div>
          <button
            className="mt-3 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground"
            onClick={async () => {
              try {
                await subscribePush(topics);
                setMsg("Notificações ativadas neste aparelho.");
                await load();
              } catch (e) {
                setMsg(e instanceof Error ? e.message : "Não foi possível ativar.");
              }
            }}
          >
            Ativar neste aparelho
          </button>
        </>
      )}
      {devices.length > 0 && (
        <ul className="mt-3 space-y-2 text-sm">
          {devices.map((d) => (
            <li key={d.id} className="flex items-center justify-between gap-2">
              <span>
                {d.device_label || "Aparelho"} · {d.topics.join(", ")}
              </span>
              <button
                className="flex items-center gap-1 text-destructive"
                onClick={async () => {
                  await unsubscribePush(d.id);
                  await load();
                }}
              >
                <BellOff className="size-4" /> Remover
              </button>
            </li>
          ))}
        </ul>
      )}
      {msg && (
        <p role="status" className="mt-2 text-sm text-muted-foreground">
          {msg}
        </p>
      )}
    </section>
  );
}
