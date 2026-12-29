import { PantryButton } from "@/components/PantryButton";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Calendar } from "@/components/ui/calendar";
import { RECURRENCE } from "@/config/loyalty";
import { PantrySkeleton } from "@/components/Skeletons";
import { format } from "date-fns";
import { ptBR } from "date-fns/locale";
import { History, Pause, Pencil, Play, Repeat, X } from "lucide-react";
import { toast } from "sonner";
import { formatBRL } from "@/data/products";
import { useCatalog } from "@/lib/catalog";
import {
  fetchSubscriptionEvents,
  fetchSubscriptions,
  type SubscriptionEvent,
  subscriptionErrorMessage,
  updateSubscription,
  type Subscription,
} from "@/lib/engagement";
import {
  EVENT_LABEL,
  FREQUENCY_LABEL,
  STATUS_LABEL,
  isNextDateAllowed,
  recurrenceAvailability,
  validateRecurrence,
  type Frequency,
  fromISODate,
  nextStatus,
  rollForward,
  toISODate,
  type SubscriptionAction,
} from "@/lib/recurrence";

export function Subscriptions({ userId }: { userId: string }) {
  const qc = useQueryClient();
  const { byId } = useCatalog();
  const {
    data = [],
    isLoading,
    isError,
  } = useQuery({ queryKey: ["subscriptions", userId], queryFn: fetchSubscriptions });

  const { data: events = [] } = useQuery({
    queryKey: ["subscription-events", userId],
    queryFn: fetchSubscriptionEvents,
  });
  const [editing, setEditing] = useState<string | null>(null);
  const [historyOf, setHistoryOf] = useState<string | null>(null);
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["subscriptions", userId] });
    qc.invalidateQueries({ queryKey: ["subscription-events", userId] });
  };

  const act = useMutation({
    mutationFn: async ({ s, action }: { s: Subscription; action: SubscriptionAction }) => {
      const status = nextStatus(s.status, action);
      if (!status) throw new Error("Ação indisponível");
      const patch: Parameters<typeof updateSubscription>[1] = { status };
      if (action === "resume")
        patch.next_date = toISODate(rollForward(fromISODate(s.next_date), s.frequency_days));
      await updateSubscription(s.id, patch);
    },
    onSuccess: (_, { action }) => {
      toast.success(
        {
          pause: "Recorrência pausada.",
          resume: "Recorrência retomada.",
          cancel: "Recorrência cancelada.",
        }[action],
      );
      refresh();
    },
    onError: (e) => toast.error(subscriptionErrorMessage(e as { message?: string })),
  });

  const open = data.filter((s) => s.status !== "cancelled");
  const closed = data.filter((s) => s.status === "cancelled");

  return (
    <section className="rounded-2xl border border-border bg-card p-6">
      <h2 className="flex items-center gap-2 font-bold text-foreground">
        <Repeat className="size-5 text-primary" /> Minhas recorrências
      </h2>
      <p className="mt-1 text-xs text-muted-foreground">
        Recorrências são pedidos de compra programada. Ainda não há envio nem cobrança automática: a
        loja confirma cada entrega com você pelo WhatsApp.
      </p>

      {isLoading ? (
        <div className="mt-4">
          <PantrySkeleton count={3} />
        </div>
      ) : isError ? (
        <p className="mt-4 text-sm text-destructive">
          Não foi possível carregar suas recorrências.
        </p>
      ) : open.length === 0 ? (
        <p className="mt-4 text-sm text-muted-foreground">
          Nenhuma recorrência ativa. Use "Comprar sempre" no card de um produto para criar.
        </p>
      ) : (
        <ul className="mt-4 space-y-3">
          {open.map((s) => {
            const p = byId(s.product_id);
            return (
              <li key={s.id} className="rounded-xl border border-border p-4 text-sm">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="flex gap-3">
                    <span
                      className="grid size-10 place-items-center rounded-lg bg-muted text-xl"
                      aria-hidden
                    >
                      {p?.emoji ?? "📦"}
                    </span>
                    <div>
                      <p className="font-semibold text-foreground">
                        {s.quantity}x {p?.name ?? "Produto fora do catálogo"}
                      </p>
                      <p className="text-muted-foreground">
                        {FREQUENCY_LABEL[s.frequency_days]} · próxima em{" "}
                        {format(fromISODate(s.next_date), "dd/MM/yyyy (EEE)", { locale: ptBR })}
                      </p>
                      {p && (
                        <p className="text-xs text-muted-foreground">
                          Estimativa com o preço de hoje: {formatBRL(p.price * s.quantity)} (
                          {formatBRL(p.price)}/{p.unit})
                        </p>
                      )}
                      {recurrenceAvailability(p) !== "ok" && (
                        <p className="text-xs font-semibold text-destructive">
                          {recurrenceAvailability(p) === "out_of_stock"
                            ? "Produto esgotado no momento — não será possível retomar até voltar ao estoque."
                            : "Produto indisponível na loja."}
                        </p>
                      )}
                    </div>
                  </div>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${s.status === "active" ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground"}`}
                  >
                    {STATUS_LABEL[s.status]}
                  </span>
                </div>
                <div className="mt-3 flex flex-wrap gap-2">
                  {p && (
                    <PantryButton
                      productId={p.id}
                      qty={s.quantity}
                      source="subscription"
                      className="rounded-lg border border-input px-3 py-1.5 font-semibold"
                    />
                  )}
                  {s.status === "active" ? (
                    <button
                      onClick={() => act.mutate({ s, action: "pause" })}
                      disabled={act.isPending}
                      className="inline-flex items-center gap-1 rounded-lg border border-input px-3 py-1.5 text-xs font-semibold hover:bg-accent"
                    >
                      <Pause className="size-3.5" /> Pausar
                    </button>
                  ) : (
                    <button
                      onClick={() => act.mutate({ s, action: "resume" })}
                      disabled={act.isPending}
                      className="inline-flex items-center gap-1 rounded-lg border border-input px-3 py-1.5 text-xs font-semibold hover:bg-accent"
                    >
                      <Play className="size-3.5" /> Retomar
                    </button>
                  )}
                  <button
                    onClick={() => setEditing(editing === s.id ? null : s.id)}
                    className="inline-flex items-center gap-1 rounded-lg border border-input px-3 py-1.5 text-xs font-semibold hover:bg-accent"
                  >
                    <Pencil className="size-3.5" /> Editar
                  </button>
                  <button
                    onClick={() => setHistoryOf(historyOf === s.id ? null : s.id)}
                    aria-expanded={historyOf === s.id}
                    className="inline-flex items-center gap-1 rounded-lg border border-input px-3 py-1.5 text-xs font-semibold hover:bg-accent"
                  >
                    <History className="size-3.5" /> Histórico
                  </button>
                  <button
                    onClick={() => {
                      if (window.confirm("Cancelar esta recorrência? Não é possível desfazer."))
                        act.mutate({ s, action: "cancel" });
                    }}
                    disabled={act.isPending}
                    className="inline-flex items-center gap-1 rounded-lg border border-input px-3 py-1.5 text-xs font-semibold text-destructive hover:bg-accent"
                  >
                    <X className="size-3.5" /> Cancelar
                  </button>
                </div>
                {editing === s.id && (
                  <EditSubscription
                    s={s}
                    onDone={() => {
                      setEditing(null);
                      refresh();
                    }}
                  />
                )}
                {historyOf === s.id && (
                  <EventList events={events.filter((e) => e.subscription_id === s.id)} />
                )}
              </li>
            );
          })}
        </ul>
      )}
      {closed.length > 0 && (
        <details className="mt-4 text-sm">
          <summary className="cursor-pointer text-muted-foreground">
            Canceladas ({closed.length})
          </summary>
          <ul className="mt-2 space-y-1 text-muted-foreground">
            {closed.map((s) => (
              <li key={s.id}>
                {s.quantity}x {byId(s.product_id)?.name ?? "Produto"} ·{" "}
                {FREQUENCY_LABEL[s.frequency_days]}
                <EventList events={events.filter((e) => e.subscription_id === s.id)} />
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function EventList({ events }: { events: SubscriptionEvent[] }) {
  if (events.length === 0)
    return <p className="mt-2 text-xs text-muted-foreground">Sem histórico registrado.</p>;
  return (
    <ul className="mt-2 space-y-1 border-l-2 border-border pl-3 text-xs text-muted-foreground">
      {events.map((e) => {
        const parts = [
          e.details.quantity != null && `quantidade ${e.details.quantity}`,
          e.details.frequency_days != null && `a cada ${e.details.frequency_days} dias`,
          e.details.next_date &&
            `próxima em ${format(fromISODate(e.details.next_date), "dd/MM/yyyy")}`,
        ].filter(Boolean);
        return (
          <li key={e.id}>
            {format(new Date(e.created_at), "dd/MM/yyyy HH:mm")} · {EVENT_LABEL[e.event]}
            {parts.length > 0 && ` (${parts.join(", ")})`}
          </li>
        );
      })}
    </ul>
  );
}

function EditSubscription({ s, onDone }: { s: Subscription; onDone: () => void }) {
  const [quantity, setQuantity] = useState(s.quantity);
  const [frequency, setFrequency] = useState<Frequency>(s.frequency_days);
  const [date, setDate] = useState<Date | undefined>(fromISODate(s.next_date));
  const dateChanged = !!date && toISODate(date) !== s.next_date;
  const errors = validateRecurrence({ quantity, frequency, nextDate: date });
  // A data atual pode já ter passado numa recorrência pausada; só exige data válida se mudou ou se ativa.
  if (!dateChanged && s.status === "paused") delete errors.nextDate;
  const save = useMutation({
    mutationFn: () => {
      const patch: Parameters<typeof updateSubscription>[1] = {};
      if (quantity !== s.quantity) patch.quantity = quantity;
      if (frequency !== s.frequency_days) patch.frequency_days = frequency;
      if (dateChanged && date) patch.next_date = toISODate(date);
      if (Object.keys(patch).length === 0) return Promise.resolve();
      return updateSubscription(s.id, patch);
    },
    onSuccess: () => {
      toast.success("Recorrência atualizada.");
      onDone();
    },
    onError: (e) => toast.error(subscriptionErrorMessage(e as { message?: string })),
  });
  const invalid = Object.keys(errors).length > 0;
  return (
    <div className="mt-3 space-y-3 rounded-lg border border-border bg-muted p-3">
      <div className="flex items-center gap-2">
        <span className="text-xs font-medium">Quantidade</span>
        <button
          type="button"
          aria-label="Diminuir"
          onClick={() => setQuantity((q) => Math.max(1, q - 1))}
          className="size-8 rounded-md border border-input bg-background"
        >
          −
        </button>
        <span className="w-8 text-center font-semibold">{quantity}</span>
        <button
          type="button"
          aria-label="Aumentar"
          onClick={() => setQuantity((q) => Math.min(RECURRENCE.maxQuantity, q + 1))}
          className="size-8 rounded-md border border-input bg-background"
        >
          +
        </button>
      </div>
      <fieldset>
        <legend className="text-xs font-medium">Frequência</legend>
        <div className="mt-1 grid grid-cols-3 gap-2">
          {RECURRENCE.frequencies.map((f) => (
            <button
              key={f}
              type="button"
              aria-pressed={frequency === f}
              onClick={() => setFrequency(f)}
              className={`rounded-lg border px-2 py-1.5 text-xs font-semibold ${frequency === f ? "border-primary bg-primary text-primary-foreground" : "border-input bg-background hover:border-primary"}`}
            >
              {FREQUENCY_LABEL[f]}
            </button>
          ))}
        </div>
      </fieldset>
      <div>
        <p className="text-xs font-medium">Próxima compra</p>
        <Calendar
          mode="single"
          selected={date}
          onSelect={setDate}
          locale={ptBR}
          disabled={(d) => !isNextDateAllowed(d)}
          className="mt-1 rounded-lg border border-border bg-background"
        />
        {errors.nextDate && <p className="text-xs text-destructive">{errors.nextDate}</p>}
      </div>
      <div className="flex gap-2">
        <button
          type="button"
          disabled={invalid || save.isPending}
          onClick={() => save.mutate()}
          className="h-9 rounded-lg bg-primary px-4 text-xs font-semibold text-primary-foreground disabled:opacity-60"
        >
          {save.isPending ? "Salvando..." : "Salvar alterações"}
        </button>
        <button
          type="button"
          onClick={onDone}
          className="h-9 rounded-lg border border-input px-4 text-xs font-semibold"
        >
          Fechar
        </button>
      </div>
    </div>
  );
}
