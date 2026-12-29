import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { format } from "date-fns";
import { ptBR } from "date-fns/locale";
import { Repeat } from "lucide-react";
import { toast } from "sonner";
import { useQueryClient } from "@tanstack/react-query";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Calendar } from "@/components/ui/calendar";
import { formatBRL, type Product } from "@/data/products";
import { RECURRENCE } from "@/config/loyalty";
import { useAuth } from "@/lib/auth";
import { createSubscription, subscriptionErrorMessage } from "@/lib/engagement";
import {
  FREQUENCY_LABEL,
  isNextDateAllowed,
  recurringPrice,
  toISODate,
  upcomingDates,
  validateRecurrence,
  type Frequency,
} from "@/lib/recurrence";

/** Botão discreto + diálogo para pedir compra recorrente de um produto. */
export function RecurrenceButton({ product }: { product: Product }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="mt-1 flex w-full items-center justify-center gap-1 text-xs font-medium text-muted-foreground hover:text-primary"
      >
        <Repeat className="size-3.5" /> Comprar sempre
      </button>
      {open && <RecurrenceDialog product={product} open={open} onOpenChange={setOpen} />}
    </>
  );
}

function RecurrenceDialog({
  product,
  open,
  onOpenChange,
}: {
  product: Product;
  open: boolean;
  onOpenChange: (v: boolean) => void;
}) {
  const { user } = useAuth();
  const qc = useQueryClient();
  const [quantity, setQuantity] = useState(1);
  const [frequency, setFrequency] = useState<Frequency>(15);
  const [date, setDate] = useState<Date | undefined>();
  const [busy, setBusy] = useState(false);
  const [tried, setTried] = useState(false);
  const errors = validateRecurrence({ quantity, frequency, nextDate: date });
  const discounted = recurringPrice(product.price);
  const unit = discounted ?? product.price;

  const submit = async () => {
    setTried(true);
    if (!user || Object.keys(errors).length > 0 || !date) return;
    setBusy(true);
    try {
      await createSubscription(user.id, {
        productId: product.id,
        quantity,
        frequency,
        nextDate: toISODate(date),
      });
      qc.invalidateQueries({ queryKey: ["subscriptions", user.id] });
      qc.invalidateQueries({ queryKey: ["subscription-events", user.id] });
      toast.success(
        "Recorrência registrada. A loja confirma cada entrega com você antes de enviar.",
      );
      onOpenChange(false);
    } catch (e) {
      toast.error(subscriptionErrorMessage(e as { message?: string; code?: string }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Comprar sempre: {product.name}</DialogTitle>
          <DialogDescription>
            Escolha quantidade, frequência e a data da próxima compra. Nada é cobrado ou enviado
            automaticamente: a loja confirma cada entrega com você.
          </DialogDescription>
        </DialogHeader>

        {!user ? (
          <div className="rounded-lg border border-border bg-accent p-4 text-sm text-accent-foreground">
            Entre na sua conta para criar uma compra recorrente.
            <Link to="/conta" className="mt-2 block font-semibold text-primary underline">
              Entrar ou criar conta
            </Link>
          </div>
        ) : (
          <div className="space-y-4">
            <div>
              <p className="text-xs font-medium">Quantidade</p>
              <div className="mt-1 flex items-center gap-2">
                <button
                  type="button"
                  aria-label="Diminuir"
                  onClick={() => setQuantity((q) => Math.max(1, q - 1))}
                  className="size-9 rounded-md border border-input"
                >
                  −
                </button>
                <span className="w-8 text-center font-semibold">{quantity}</span>
                <button
                  type="button"
                  aria-label="Aumentar"
                  onClick={() => setQuantity((q) => Math.min(RECURRENCE.maxQuantity, q + 1))}
                  className="size-9 rounded-md border border-input"
                >
                  +
                </button>
                <span className="text-xs text-muted-foreground">/{product.unit}</span>
              </div>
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
                    className={`rounded-lg border px-2 py-2 text-xs font-semibold ${frequency === f ? "border-primary bg-primary text-primary-foreground" : "border-input hover:border-primary"}`}
                  >
                    {FREQUENCY_LABEL[f]}
                  </button>
                ))}
              </div>
            </fieldset>

            <div>
              <p className="text-xs font-medium">Data da próxima compra</p>
              <Calendar
                mode="single"
                selected={date}
                onSelect={setDate}
                locale={ptBR}
                disabled={(d) => !isNextDateAllowed(d)}
                className="mt-1 rounded-lg border border-border"
              />
              {tried && errors.nextDate && (
                <p className="text-xs text-destructive">{errors.nextDate}</p>
              )}
              {date && (
                <p className="mt-2 text-xs text-muted-foreground">
                  Próximas previstas:{" "}
                  {upcomingDates(date, frequency)
                    .map((d) => format(d, "dd/MM", { locale: ptBR }))
                    .join(" · ")}
                </p>
              )}
            </div>

            <div className="rounded-lg bg-muted p-3 text-sm">
              {discounted != null && (
                <p className="text-xs text-muted-foreground line-through">
                  {formatBRL(product.price * quantity)}
                </p>
              )}
              <p className="font-semibold">Estimativa por entrega: {formatBRL(unit * quantity)}</p>
              <p className="text-xs text-muted-foreground">
                Preço atual, sujeito a alteração até a confirmação.
              </p>
            </div>

            <button
              type="button"
              disabled={busy}
              onClick={submit}
              className="h-11 w-full rounded-lg bg-primary text-sm font-semibold text-primary-foreground hover:bg-primary-dark disabled:opacity-60"
            >
              {busy ? "Salvando..." : "Registrar recorrência"}
            </button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
