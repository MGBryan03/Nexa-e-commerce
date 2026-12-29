import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import { format } from "date-fns";
import { ptBR } from "date-fns/locale";
import { Repeat } from "lucide-react";
import { toast } from "sonner";
import { useQuery, useQueryClient } from "@tanstack/react-query";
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
import { fetchAddresses } from "@/lib/account";
import { useDeliveryConfig } from "@/lib/catalog";
import { createSubscription, subscriptionErrorMessage } from "@/lib/engagement";
import {
  isNextDateAllowed,
  recurringPrice,
  toISODate,
  upcomingDates,
  type Frequency,
} from "@/lib/recurrence";

/**
 * Fase 32 (cliente) — frequência semanal/quinzenal/mensal/personalizada,
 * endereço salvo e faixa de horário na recorrência.
 *
 * Contrato 0023: `frequency_days`/`interval_days` 1..90 com
 * `frequency_type` weekly|biweekly|monthly|custom; endereço é
 * cep+delivery_address+delivery_slot e entrega exige os três (retirada
 * zera). Os campos vão em aliases camel/snake para `createSubscription`
 * (outra frente) mapear; enquanto o backend não os conhecer, a
 * implementação atual ignora o excedente — nada é prometido além do que o
 * servidor aceita.
 */
export const FREQUENCY_PRESETS = [
  { days: 7, label: "Semanal", hint: "a cada 7 dias" },
  { days: 15, label: "Quinzenal", hint: "a cada 15 dias" },
  { days: 30, label: "Mensal", hint: "a cada 30 dias" },
] as const;
export const CUSTOM_FREQUENCY_MIN = 1;
export const CUSTOM_FREQUENCY_MAX = 90;

export const isPresetFrequency = (days: number) => FREQUENCY_PRESETS.some((p) => p.days === days);

export function frequencyLabel(days: number): string {
  const preset = FREQUENCY_PRESETS.find((p) => p.days === days);
  if (preset) return `${preset.label} (${preset.hint})`;
  return days === 1 ? "Todos os dias" : `A cada ${days} dias (personalizada)`;
}

export const frequencyTypeFor = (days: number) =>
  days === 7 ? "weekly" : days === 15 ? "biweekly" : days === 30 ? "monthly" : "custom";

export function validateFrequencyDays(days: number): string | null {
  if (!Number.isInteger(days) || days < CUSTOM_FREQUENCY_MIN || days > CUSTOM_FREQUENCY_MAX)
    return `Frequência entre ${CUSTOM_FREQUENCY_MIN} e ${CUSTOM_FREQUENCY_MAX} dias.`;
  return null;
}

/** Próximas datas para qualquer frequência (inclusive personalizada). */
export function upcomingDatesFor(next: Date, days: number, count = 3): Date[] {
  return upcomingDates(next, days as Frequency, count);
}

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
  const cfg = useDeliveryConfig();
  const [quantity, setQuantity] = useState(1);
  const [frequency, setFrequency] = useState<number>(15);
  const [custom, setCustom] = useState(false);
  const [customDays, setCustomDays] = useState("10");
  const [date, setDate] = useState<Date | undefined>();
  const [fulfillment, setFulfillment] = useState<"delivery" | "pickup">("delivery");
  const [addressId, setAddressId] = useState<string>("");
  const [slotId, setSlotId] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [tried, setTried] = useState(false);

  const { data: addresses = [] } = useQuery({
    queryKey: ["addresses", user?.id],
    queryFn: fetchAddresses,
    enabled: !!user,
  });
  useEffect(() => {
    if (!addressId && addresses.length > 0)
      setAddressId((addresses.find((a) => a.is_default) ?? addresses[0])!.id);
  }, [addresses, addressId]);

  const effectiveFrequency = custom ? Number(customDays) : frequency;
  const frequencyError = validateFrequencyDays(effectiveFrequency);
  const dateError =
    !date || !isNextDateAllowed(date)
      ? `Escolha uma data entre amanhã e ${RECURRENCE.maxDaysAhead} dias.`
      : null;
  const chosenAddress = addresses.find((a) => a.id === addressId) ?? null;
  const fulfillmentError =
    fulfillment === "delivery" && (!chosenAddress || !slotId)
      ? "Para entrega, escolha um endereço salvo e uma faixa de horário (ou mude para retirada)."
      : null;
  const discounted = recurringPrice(product.price);
  const unit = discounted ?? product.price;

  const submit = async () => {
    setTried(true);
    if (!user || frequencyError || dateError || fulfillmentError || !date) return;
    setBusy(true);
    try {
      await createSubscription(user.id, {
        productId: product.id,
        quantity,
        frequency: effectiveFrequency as Frequency,
        nextDate: toISODate(date),
        // Fase 32: aliases camel/snake p/ o contrato novo de engagement.
        frequencyType: frequencyTypeFor(effectiveFrequency),
        frequency_type: frequencyTypeFor(effectiveFrequency),
        intervalDays: effectiveFrequency,
        interval_days: effectiveFrequency,
        fulfillmentType: fulfillment,
        fulfillment_type: fulfillment,
        ...(fulfillment === "delivery" && chosenAddress
          ? {
              cep: chosenAddress.cep.replace(/\D/g, ""),
              deliveryAddress: `${chosenAddress.street}, ${chosenAddress.number}${chosenAddress.complement ? ` - ${chosenAddress.complement}` : ""} · ${chosenAddress.district} · ${chosenAddress.city}/${chosenAddress.state} · CEP ${chosenAddress.cep.replace(/\D/g, "")}`,
              delivery_address: `${chosenAddress.street}, ${chosenAddress.number}${chosenAddress.complement ? ` - ${chosenAddress.complement}` : ""} · ${chosenAddress.district} · ${chosenAddress.city}/${chosenAddress.state} · CEP ${chosenAddress.cep.replace(/\D/g, "")}`,
              deliverySlot: slotId,
              delivery_slot: slotId,
            }
          : {
              cep: null,
              deliveryAddress: null,
              delivery_address: null,
              deliverySlot: null,
              delivery_slot: null,
            }),
        items: [{ productId: product.id, quantity }],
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
            Escolha quantidade, frequência, data, endereço e horário. Nada é cobrado ou enviado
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
              <div className="mt-1 grid grid-cols-2 gap-2">
                {FREQUENCY_PRESETS.map((p) => (
                  <button
                    key={p.days}
                    type="button"
                    aria-pressed={!custom && frequency === p.days}
                    onClick={() => {
                      setCustom(false);
                      setFrequency(p.days);
                    }}
                    className={`rounded-lg border px-2 py-2 text-xs font-semibold ${!custom && frequency === p.days ? "border-primary bg-primary text-primary-foreground" : "border-input hover:border-primary"}`}
                  >
                    {p.label}
                    <span className="block font-normal opacity-80">{p.hint}</span>
                  </button>
                ))}
                <button
                  type="button"
                  aria-pressed={custom}
                  onClick={() => setCustom(true)}
                  className={`rounded-lg border px-2 py-2 text-xs font-semibold ${custom ? "border-primary bg-primary text-primary-foreground" : "border-input hover:border-primary"}`}
                >
                  Personalizada
                  <span className="block font-normal opacity-80">você escolhe os dias</span>
                </button>
              </div>
              {custom && (
                <label className="mt-2 block text-xs font-medium">
                  Repetir a cada quantos dias?
                  <input
                    inputMode="numeric"
                    value={customDays}
                    onChange={(e) => setCustomDays(e.target.value.replace(/\D/g, "").slice(0, 3))}
                    aria-invalid={!!frequencyError || undefined}
                    className="mt-1 h-10 w-32 rounded-md border border-input bg-background px-3 text-sm outline-none focus:border-primary"
                  />
                </label>
              )}
              {tried && frequencyError && (
                <p className="mt-1 text-xs text-destructive">{frequencyError}</p>
              )}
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
              {tried && dateError && <p className="text-xs text-destructive">{dateError}</p>}
              {date && !frequencyError && (
                <p className="mt-2 text-xs text-muted-foreground">
                  {frequencyLabel(effectiveFrequency)} · próximas previstas:{" "}
                  {upcomingDatesFor(date, effectiveFrequency)
                    .map((d) => format(d, "dd/MM", { locale: ptBR }))
                    .join(" · ")}
                </p>
              )}
            </div>

            <fieldset>
              <legend className="text-xs font-medium">Como você recebe</legend>
              <div className="mt-1 grid grid-cols-2 gap-2">
                {(
                  [
                    { id: "delivery", label: "Entrega no endereço" },
                    { id: "pickup", label: "Retirada na loja" },
                  ] as const
                ).map((o) => (
                  <button
                    key={o.id}
                    type="button"
                    aria-pressed={fulfillment === o.id}
                    onClick={() => setFulfillment(o.id)}
                    className={`rounded-lg border px-2 py-2 text-xs font-semibold ${fulfillment === o.id ? "border-primary bg-primary text-primary-foreground" : "border-input hover:border-primary"}`}
                  >
                    {o.label}
                  </button>
                ))}
              </div>
            </fieldset>

            {fulfillment === "delivery" ? (
              <>
                <div>
                  <label htmlFor="recurrence-address" className="block text-xs font-medium">
                    Endereço de entrega
                  </label>
                  {addresses.length > 0 ? (
                    <select
                      id="recurrence-address"
                      value={addressId}
                      onChange={(e) => setAddressId(e.target.value)}
                      className="mt-1 h-11 w-full rounded-md border border-input bg-background px-3 text-sm outline-none focus:border-primary"
                    >
                      <option value="">Escolha um endereço salvo</option>
                      {addresses.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.label}
                          {a.is_default ? " (principal)" : ""} — {a.street}, {a.number} ·{" "}
                          {a.district}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <p className="mt-1 text-xs text-muted-foreground">
                      Nenhum endereço salvo.{" "}
                      <Link to="/conta" className="font-semibold text-primary underline">
                        Cadastre um endereço na sua conta
                      </Link>{" "}
                      ou escolha retirada na loja.
                    </p>
                  )}
                </div>

                <div>
                  <label htmlFor="recurrence-slot" className="block text-xs font-medium">
                    Faixa de horário da entrega
                  </label>
                  <select
                    id="recurrence-slot"
                    value={slotId}
                    onChange={(e) => setSlotId(e.target.value)}
                    className="mt-1 h-11 w-full rounded-md border border-input bg-background px-3 text-sm outline-none focus:border-primary"
                  >
                    <option value="">Escolha uma faixa</option>
                    {cfg.slots.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.label}
                      </option>
                    ))}
                  </select>
                </div>
                {tried && fulfillmentError && (
                  <p className="text-xs text-destructive">{fulfillmentError}</p>
                )}
              </>
            ) : (
              <p className="text-xs text-muted-foreground">
                Retirada na loja: sem endereço nem faixa de entrega; a loja confirma o dia com você.
              </p>
            )}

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
