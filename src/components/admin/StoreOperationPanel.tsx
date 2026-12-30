import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import {
  getStoreOperation,
  listStoreOperationHistory,
  setStoreOperation,
} from "@/lib/admin.functions";
import { useAuth } from "@/lib/auth";
import { useStoreBranding } from "@/lib/catalog";

const input = "w-full rounded-md border border-input bg-background px-3 py-2 text-sm";
const btn =
  "rounded-md bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-50";
const btn2 = "rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted";
const card = "rounded-xl border border-border bg-card p-4";

type State = "open" | "restricted" | "temporarily_closed" | "maintenance";
const STATES: { id: State; label: string; dot: string; help: string }[] = [
  { id: "open", label: "Aberta", dot: "bg-green-600", help: "Recebe pedidos normalmente." },
  {
    id: "restricted",
    label: "Funcionando com restrições",
    dot: "bg-amber-500",
    help: "Aceita pedidos, com aviso ao cliente.",
  },
  {
    id: "temporarily_closed",
    label: "Temporariamente fechada",
    dot: "bg-primary",
    help: "Não recebe pedidos novos; carrinho e compras anteriores ficam.",
  },
  {
    id: "maintenance",
    label: "Em manutenção",
    dot: "bg-neutral-900",
    help: "Não recebe pedidos novos durante a manutenção.",
  },
];

const toLocalInput = (iso?: string | null) => {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const fromLocalInput = (v: string) => (v ? new Date(v).toISOString() : null);
const fmtDate = (v: unknown) =>
  typeof v === "string" && v ? new Date(v).toLocaleString("pt-BR") : "—";
const text = (v: unknown) => (typeof v === "string" && v ? v : "—");
const stateLabel = (v: unknown) => STATES.find((s) => s.id === v)?.label ?? text(v);

/** Controle administrativo da pausa/estado da loja (backend 0037). */
export function StoreOperationPanel() {
  const store = useStoreBranding();
  const { user } = useAuth();
  const qc = useQueryClient();
  const router = useRouter();
  const getFn = useServerFn(getStoreOperation);
  const setFn = useServerFn(setStoreOperation);
  const historyFn = useServerFn(listStoreOperationHistory);
  const storeId = store?.id;
  const [state, setState] = useState<State>("open");
  const [reason, setReason] = useState("");
  const [message, setMessage] = useState("");
  const [expectedReturn, setExpectedReturn] = useState("");
  const [autoReopen, setAutoReopen] = useState("");
  const [responsibleName, setResponsibleName] = useState("");
  const [historyPage, setHistoryPage] = useState(1);

  const status = useQuery({
    queryKey: ["admin", "store-operation", storeId],
    queryFn: () => getFn({ data: { storeId: storeId! } }),
    enabled: !!storeId,
    retry: false,
  });
  const history = useQuery({
    queryKey: ["admin", "store-operation-history", storeId, historyPage],
    queryFn: () =>
      historyFn({ data: { storeId: storeId!, page: historyPage, pageSize: 10 } as never }),
    enabled: !!storeId,
    retry: false,
  });

  useEffect(() => {
    const data = status.data;
    if (!data) return;
    setState(data.state);
    setReason(data.reason ?? "");
    setMessage(data.public_message ?? "");
    setExpectedReturn(toLocalInput(data.expected_return_at));
    setAutoReopen(toLocalInput(data.auto_reopen_at));
    setResponsibleName(data.responsible_name ?? "");
  }, [status.data]);

  const mutation = useMutation({
    mutationFn: () => {
      if (!storeId) throw new Error("Loja ainda não carregada.");
      return setFn({
        data: {
          storeId,
          state,
          reason: reason.trim() || null,
          publicMessage: message.trim() || null,
          expectedReturnAt: fromLocalInput(expectedReturn),
          autoReopenAt: fromLocalInput(autoReopen),
          responsibleId: user?.id ?? null,
          responsibleName: responsibleName.trim() || null,
        } as never,
      });
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["admin", "store-operation"] });
      void router.invalidate();
    },
  });

  if (!storeId)
    return (
      <section className={card}>
        <h2 className="font-semibold">Estado da loja</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Registro do Mercado Matos ainda não retornado pelo catálogo.
        </p>
      </section>
    );

  const current = STATES.find(
    (s) => s.id === (status.data?.state ?? store.operationState ?? "open"),
  );

  return (
    <section className={`${card} space-y-4`} aria-labelledby="store-operation-title">
      <div>
        <h2 id="store-operation-title" className="flex items-center gap-2 font-semibold">
          <span className={`size-3 rounded-full ${current?.dot ?? "bg-green-600"}`} aria-hidden />
          Estado da loja: {status.isLoading ? "carregando…" : (current?.label ?? "Aberta")}
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Fechar ou entrar em manutenção bloqueia só pedidos novos. Carrinho, pedidos existentes e
          compras anteriores são preservados.
        </p>
        {status.isError && (
          <p role="alert" className="mt-2 text-sm text-destructive">
            {status.error instanceof Error
              ? status.error.message
              : "Estado da loja requer a migration 0037 aplicada."}
          </p>
        )}
      </div>

      <fieldset>
        <legend className="mb-2 text-sm font-medium">Novo estado</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          {STATES.map((s) => (
            <label
              key={s.id}
              className={`flex cursor-pointer gap-2 rounded-lg border p-3 text-sm ${
                state === s.id ? "border-primary bg-accent" : "border-border"
              }`}
            >
              <input
                type="radio"
                name="store-operation-state"
                value={s.id}
                checked={state === s.id}
                onChange={() => setState(s.id)}
                className="mt-1 accent-primary"
              />
              <span>
                <span className={`mr-2 inline-block size-2.5 rounded-full ${s.dot}`} aria-hidden />
                <strong>{s.label}</strong>
                <span className="block text-muted-foreground">{s.help}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      <div className="grid gap-3 md:grid-cols-2">
        <label className="text-sm">
          Motivo interno {state !== "open" ? "(obrigatório)" : ""}
          <input
            className={input}
            value={reason}
            maxLength={300}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Ex.: alto volume de entregas"
          />
        </label>
        <label className="text-sm">
          Mensagem ao cliente{" "}
          {state === "temporarily_closed" || state === "maintenance" ? "(obrigatória)" : ""}
          <input
            className={input}
            value={message}
            maxLength={300}
            onChange={(e) => setMessage(e.target.value)}
            placeholder="Ex.: Voltamos às 15h30; monte seu carrinho."
          />
        </label>
        <label className="text-sm">
          Previsão de retorno
          <input
            type="datetime-local"
            className={input}
            value={expectedReturn}
            onChange={(e) => setExpectedReturn(e.target.value)}
          />
        </label>
        <label className="text-sm">
          Reabertura automática
          <input
            type="datetime-local"
            className={input}
            value={autoReopen}
            onChange={(e) => setAutoReopen(e.target.value)}
          />
        </label>
        <label className="text-sm">
          Responsável
          <input
            className={input}
            value={responsibleName}
            maxLength={120}
            onChange={(e) => setResponsibleName(e.target.value)}
            placeholder="Nome de quem está cuidando"
          />
        </label>
      </div>

      <button
        type="button"
        className={btn}
        disabled={mutation.isPending || status.isLoading}
        onClick={() => mutation.mutate()}
      >
        {mutation.isPending ? "Salvando…" : "Salvar estado da loja"}
      </button>
      {mutation.isSuccess && (
        <p role="status" className="text-sm">
          Estado atualizado e registrado no histórico.
        </p>
      )}
      {mutation.error && (
        <p role="alert" className="text-sm text-destructive">
          {mutation.error instanceof Error ? mutation.error.message : "Não foi possível salvar."}
        </p>
      )}

      <div>
        <h3 className="font-semibold">Histórico de alterações</h3>
        {history.isLoading ? (
          <p className="text-sm text-muted-foreground">Carregando histórico…</p>
        ) : history.isError ? (
          <p role="alert" className="text-sm text-destructive">
            {history.error instanceof Error
              ? history.error.message
              : "Histórico requer a migration 0037 aplicada."}
          </p>
        ) : (
          <>
            <ul className="mt-2 divide-y divide-border text-sm">
              {(history.data?.rows ?? []).map((row, i) => (
                <li key={String(row["id"] ?? i)} className="py-2">
                  <strong>
                    {stateLabel(row["previous_state"])} → {stateLabel(row["new_state"])}
                  </strong>{" "}
                  · {fmtDate(row["created_at"])}
                  <span className="block text-muted-foreground">
                    Motivo: {text(row["reason"])} · Mensagem: {text(row["public_message"])} ·
                    Retorno: {fmtDate(row["expected_return_at"])} · Reabertura:{" "}
                    {fmtDate(row["auto_reopen_at"])} · Responsável: {text(row["responsible_name"])}
                  </span>
                </li>
              ))}
              {(history.data?.rows ?? []).length === 0 && (
                <li className="py-2 text-muted-foreground">Nenhuma alteração registrada.</li>
              )}
            </ul>
            <div className="mt-2 flex items-center gap-3 text-sm">
              <button
                type="button"
                className={btn2}
                disabled={historyPage <= 1}
                onClick={() => setHistoryPage((p) => Math.max(1, p - 1))}
              >
                Anterior
              </button>
              <span>
                Página {historyPage} · {history.data?.total ?? 0} registro(s)
              </span>
              <button
                type="button"
                className={btn2}
                disabled={historyPage * 10 >= (history.data?.total ?? 0)}
                onClick={() => setHistoryPage((p) => p + 1)}
              >
                Próxima
              </button>
            </div>
          </>
        )}
      </div>
    </section>
  );
}
