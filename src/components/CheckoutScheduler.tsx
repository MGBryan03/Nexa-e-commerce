import { useEffect, useMemo, useRef, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { format } from "date-fns";
import { ptBR } from "date-fns/locale";
import { Calendar } from "@/components/ui/calendar";
import { formatBRL } from "@/data/products";
import { useCart } from "@/lib/cart";
import { PAYMENT_METHODS, WHATSAPP_NUMBER, type PaymentMethod } from "@/config/store";
import { buildOrderMessage } from "@/lib/order-message";
import { placeOrder } from "@/lib/orders.functions";
import { useDeliveryConfig } from "@/lib/catalog";
import { getSlotAvailability } from "@/lib/catalog.functions";
import {
  closureFor,
  findZone,
  isCepValid,
  isoDay,
  isDateAllowed,
  isSlotAvailable,
  validateCheckout,
  type CheckoutForm,
} from "@/lib/delivery";
import { saveOrder } from "@/lib/orders";
import { useAuth } from "@/lib/auth";
import { fetchAddresses, fetchProfile } from "@/lib/account";
import { formatGrams } from "@/lib/product-sale";
import { CouponField } from "./promo-ui";
import type { PlaceOrderInput } from "@/lib/orders.functions";

const empty: CheckoutForm = {
  name: "",
  phone: "",
  cep: "",
  address: "",
  number: "",
  complement: "",
  district: "",
};

export type PlacedOrder = { orderNumber: string; total: number; whatsappUrl: string };

const ERRORS: Record<string, string> = {
  empty_cart: "Seu carrinho está vazio.",
  invalid_slot: "Esta faixa de horário não está disponível. Escolha outra.",
  slot_unavailable: "Esta faixa de horário já passou. Escolha outra.",
  slot_full: "Esta faixa de horário acabou de lotar. Escolha outro horário.",
  invalid_cep: "Confira o CEP informado.",
  out_of_area: "Ainda não entregamos neste CEP.",
  closed_day: "Não fazemos entregas nesta data. Escolha outro dia.",
  duplicate_booking: "Já existe um pedido neste telefone para esta data e horário.",
  below_minimum: "O pedido não atingiu o valor mínimo.",
  items: "Alguns produtos mudaram de estoque. Revise o carrinho e tente novamente.",
  invalid_coupon: "O cupom não é válido para este pedido. Remova ou confira o código.",
  coupon_expired: "O cupom venceu. Remova o cupom para finalizar sem desconto.",
  coupon_not_applicable: "O cupom não vale para os itens deste pedido.",
  coupon_limit: "O cupom já atingiu o limite de usos.",
  coupon_unavailable:
    "Cupom indisponível: o módulo de promoções ainda não foi ativado nesta loja. Remova o cupom para concluir ou tente mais tarde.",
};

export function CheckoutScheduler({
  onSent,
}: {
  delivery: number;
  onSent: (o: PlacedOrder) => void;
}) {
  const { items, clear, subtotal, couponCode } = useCart();
  const cfg = useDeliveryConfig();
  const loadAvailability = useServerFn(getSlotAvailability);
  const [remaining, setRemaining] = useState<Record<string, number> | null>(null);
  const refreshAvailability = () => {
    const from = new Date();
    const to = new Date(from.getTime() + cfg.maxDaysAhead * 86_400_000);
    loadAvailability({ data: { from: isoDay(from), to: isoDay(to) } })
      .then((r) => setRemaining(r.remaining))
      .catch(() => setRemaining(null));
  };
  useEffect(refreshAvailability, [cfg.maxDaysAhead]);
  const left = (d: Date, slotIdArg: string) => remaining?.[`${isoDay(d)}|${slotIdArg}`];
  const open = (d: Date, s: (typeof cfg.slots)[number]) =>
    isSlotAvailable(d, s, new Date(), cfg) && left(d, s.id) !== 0;
  const submit = useServerFn(placeOrder);
  const [payment, setPayment] = useState<PaymentMethod | null>(null);
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [form, setForm] = useState<CheckoutForm>(empty);
  const [date, setDate] = useState<Date | undefined>();
  const [slotId, setSlotId] = useState<string | null>(null);
  const [tried, setTried] = useState(false);

  // Cliente com conta: preenche nome, telefone e endereço principal (só campos ainda vazios).
  const { user } = useAuth();
  const prefilled = useRef<string | null>(null);
  useEffect(() => {
    if (!user || prefilled.current === user.id) return;
    prefilled.current = user.id;
    Promise.all([fetchProfile(user.id), fetchAddresses()])
      .then(([p, addrs]) => {
        const a = addrs.find((x) => x.is_default) ?? addrs[0];
        setForm((f) => ({
          name: f.name || p?.full_name || "",
          phone: f.phone || p?.phone || "",
          cep: f.cep || a?.cep || "",
          address: f.address || a?.street || "",
          number: f.number || a?.number || "",
          complement: f.complement || a?.complement || "",
          district: f.district || a?.district || "",
        }));
      })
      .catch(() => {
        /* sem preenchimento automático; cliente digita normalmente */
      });
  }, [user]);

  const errors = validateCheckout(form, date, slotId, new Date(), cfg, subtotal);
  if (date && slotId && left(date, slotId) === 0) errors.slot = "Esta faixa está lotada.";
  const zone = findZone(form.cep, cfg);
  const valid = Object.keys(errors).length === 0;
  const slot = cfg.slots.find((s) => s.id === slotId);

  const address = [
    `${form.address.trim()}, ${form.number.trim()}`,
    form.complement.trim(),
    form.district.trim(),
    `CEP ${form.cep.trim()}`,
  ]
    .filter(Boolean)
    .join(" - ");

  // Mesmo conteúdo => mesma chave: cliques repetidos e novas tentativas não duplicam o pedido.
  const signature = JSON.stringify([
    items.map((i) => [i.product.id, i.qty, i.variantId ?? "", i.saleMode, i.estimatedGrams ?? 0]),
    form,
    date?.toDateString(),
    slotId,
    payment,
    notes.trim(),
    couponCode ?? "",
  ]);
  // Persistida na sessão: recarregar a página ou falha de conexão reaproveita a mesma chave.
  const idempotencyKey = useMemo(() => {
    const fresh = crypto.randomUUID();
    try {
      const raw = sessionStorage.getItem("mm-checkout-key");
      const saved = raw ? (JSON.parse(raw) as { sig: string; key: string }) : null;
      if (saved && saved.sig === signature) return saved.key;
      sessionStorage.setItem("mm-checkout-key", JSON.stringify({ sig: signature, key: fresh }));
    } catch {
      /* sessionStorage indisponível: chave só em memória */
    }
    return fresh;
  }, [signature]);

  async function finish() {
    if (!valid || !date || !slot) {
      setTried(true);
      return;
    }
    if (busy) return;
    setBusy(true);
    setFailure(null);
    try {
      const res = await submit({
        data: {
          idempotencyKey,
          customerName: form.name.trim(),
          customerPhone: form.phone.trim(),
          cep: form.cep.trim(),
          deliveryAddress: address,
          deliveryDate: format(date, "yyyy-MM-dd"),
          deliverySlot: slot.id,
          paymentMethod: payment,
          notes: notes.trim(),
          // Fase 22: só o código; desconto é recalculado e confirmado no servidor.
          ...(couponCode ? { couponCode } : {}),
          // Peso: quantity=1 item pesado + estimatedGrams totais (contrato
          // place_order: price_per_kg * estimated_grams/1000). Campos extras
          // em camelCase e snake_case; o servidor ignora o que não conhece.
          items: items.map((i) => ({
            productId: i.product.id,
            quantity: i.saleMode === "weight" ? 1 : i.qty,
            ...(i.variantId ? { variantId: i.variantId, variant_id: i.variantId } : {}),
            ...(i.saleMode === "weight"
              ? {
                  saleMode: i.saleMode,
                  sale_mode: i.saleMode,
                  estimatedGrams: i.estimatedGrams,
                  estimated_grams: i.estimatedGrams,
                }
              : {}),
          })) as { productId: string; quantity: number }[],
        } as PlaceOrderInput,
      });
      if (!res.ok) {
        if (res.error === "slot_full" || res.error === "closed_day") refreshAvailability();
        setFailure(
          res.message ??
            ERRORS[res.error] ??
            "Não foi possível registrar o pedido. Tente novamente.",
        );
        return;
      }
      const message = buildOrderMessage(
        {
          orderNumber: res.orderNumber,
          name: form.name.trim(),
          phone: form.phone.trim(),
          address,
          date: format(date, "dd/MM/yyyy (EEEE)", { locale: ptBR }),
          slot: slot.label,
          items: res.items.length
            ? res.items
            : items.map((i) => ({
                name: i.product.name,
                qty: i.saleMode === "weight" ? 1 : i.qty,
                unitPrice: i.saleMode === "weight" ? i.lineTotal : i.unitPrice,
                ...(i.variant || i.saleMode === "weight"
                  ? {
                      detail: [
                        i.variant?.name,
                        i.saleMode === "weight"
                          ? `≈${formatGrams(i.estimatedGrams ?? 0)} estimadas, ${formatBRL(i.unitPrice)}/kg — valor final pelo peso separado`
                          : null,
                      ]
                        .filter(Boolean)
                        .join(" · "),
                    }
                  : {}),
              })),
          subtotal: res.subtotal,
          deliveryFee: res.deliveryFee,
          discount: res.discount,
          total: res.total,
          paymentMethod: payment,
          notes: notes.trim(),
          // Fase 22: só o código; desconto é recalculado e confirmado no servidor.
          ...(couponCode ? { couponCode } : {}),
        },
        formatBRL,
      );
      saveOrder({
        items: items.map((i) => ({
          productId: i.product.id,
          name: i.product.name,
          price: i.unitPrice,
          qty: i.qty,
        })),
        total: res.total,
      });
      onSent({
        orderNumber: res.orderNumber,
        total: res.total,
        whatsappUrl: `https://wa.me/${WHATSAPP_NUMBER}?text=${encodeURIComponent(message)}`,
      });
      clear(); // só depois do pedido registrado
    } catch {
      setFailure(
        "Não conseguimos registrar seu pedido agora (falha de conexão). Seu carrinho e seus dados foram mantidos — tente novamente.",
      );
    } finally {
      setBusy(false);
    }
  }

  const field = (
    k: keyof CheckoutForm,
    label: string,
    props: React.InputHTMLAttributes<HTMLInputElement> = {},
  ) => (
    <label className="block text-xs font-medium text-foreground">
      {label}
      <input
        value={form[k]}
        onChange={(e) => setForm((f) => ({ ...f, [k]: e.target.value }))}
        maxLength={120}
        aria-invalid={tried && !!errors[k]}
        className="mt-1 h-11 w-full rounded-md border border-input bg-background px-3 text-base sm:text-sm outline-none focus:border-primary aria-[invalid=true]:border-destructive"
        {...props}
      />
      {tried && errors[k] && (
        <span className="animate-mm-in mt-0.5 block text-[11px] text-destructive">{errors[k]}</span>
      )}
    </label>
  );

  return (
    <div className="mt-5 space-y-4 border-t border-border pt-4">
      <div>
        <h3 className="text-sm font-semibold">1. Dados para entrega</h3>
        <div className="mt-2 grid grid-cols-2 gap-2">
          <div className="col-span-2">{field("name", "Nome", { autoComplete: "name" })}</div>
          <div className="col-span-2">
            {field("phone", "Telefone / WhatsApp", { inputMode: "tel", autoComplete: "tel" })}
          </div>
          {field("cep", "CEP", { inputMode: "numeric", autoComplete: "postal-code" })}
          {field("district", "Bairro")}
          <div className="col-span-2">
            {field("address", "Rua", { autoComplete: "address-line1" })}
          </div>
          {field("number", "Número")}
          {field("complement", "Complemento")}
        </div>
        {isCepValid(form.cep) && (
          <p className={`mt-1 text-[11px] ${zone ? "text-muted-foreground" : "text-destructive"}`}>
            {zone ? `Entregamos em ${zone.name}.` : "Ainda não entregamos neste CEP."}
          </p>
        )}
      </div>

      <div>
        <h3 className="text-sm font-semibold">2. Data da entrega</h3>
        <Calendar
          mode="single"
          locale={ptBR}
          selected={date}
          onSelect={(d) => {
            setDate(d);
            if (d && slot && !open(d, slot)) setSlotId(null);
          }}
          disabled={(d) => !isDateAllowed(d, new Date(), cfg) || !cfg.slots.some((s) => open(d, s))}
          className="pointer-events-auto mx-auto mt-1 rounded-md border border-border p-2"
        />
        {date && closureFor(date, cfg) && (
          <p className="text-[11px] text-muted-foreground">
            Sem entregas: {closureFor(date, cfg)?.reason}.
          </p>
        )}
        {cfg.closures.length > 0 && (
          <p className="mt-1 text-[11px] text-muted-foreground">
            Sem entregas em:{" "}
            {cfg.closures
              .slice(0, 4)
              .map((c) => `${c.day.slice(8)}/${c.day.slice(5, 7)} (${c.reason})`)
              .join(", ")}
            .
          </p>
        )}
        {tried && errors.date && (
          <p role="alert" className="animate-mm-in text-[11px] text-destructive">
            {errors.date}
          </p>
        )}
      </div>

      <div>
        <h3 className="text-sm font-semibold">3. Faixa de horário</h3>
        <div
          className="mt-2 grid grid-cols-2 gap-2"
          role="radiogroup"
          aria-label="Faixa de horário"
        >
          {cfg.slots.map((s) => {
            const available = !!date && open(date, s);
            const n = date ? left(date, s.id) : undefined;
            const on = slotId === s.id;
            return (
              <button
                key={s.id}
                type="button"
                role="radio"
                aria-checked={on}
                disabled={!available}
                onClick={() => setSlotId(s.id)}
                className={`min-h-11 rounded-md border px-2 py-2 text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                  on
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border hover:border-primary"
                }`}
              >
                {s.label}
                {date && n === 0 && <span className="block text-[10px]">Lotado</span>}
                {date && n != null && n > 0 && n <= 2 && (
                  <span className="block text-[10px]">Últimas vagas</span>
                )}
              </button>
            );
          })}
        </div>
        {!date && (
          <p className="mt-1 text-[11px] text-muted-foreground">
            Escolha a data para ver os horários.
          </p>
        )}
        {tried && errors.slot && (
          <p role="alert" className="animate-mm-in text-[11px] text-destructive">
            {errors.slot}
          </p>
        )}
        <p className="mt-2 text-[11px] text-muted-foreground">
          Cada faixa tem vagas limitadas; o horário é conferido ao registrar o pedido.
        </p>
      </div>

      {date && slot && (
        <p className="rounded-md bg-accent p-2 text-xs text-accent-foreground" aria-live="polite">
          Entrega solicitada para <strong>{format(date, "dd/MM/yyyy", { locale: ptBR })}</strong>,
          das <strong>{slot.label}</strong>.
        </p>
      )}

      <div>
        <h3 className="text-sm font-semibold">4. Pagamento (na entrega)</h3>
        <div
          className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-3"
          role="radiogroup"
          aria-label="Forma de pagamento"
        >
          {PAYMENT_METHODS.map((p) => (
            <button
              key={p.id}
              type="button"
              role="radio"
              aria-checked={payment === p.id}
              onClick={() => setPayment(payment === p.id ? null : p.id)}
              className={`min-h-11 rounded-md border px-2 py-2 text-sm font-medium transition-colors ${
                payment === p.id
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border hover:border-primary"
              }`}
            >
              {p.label}
            </button>
          ))}
        </div>
        <label className="mt-2 block text-xs font-medium text-foreground">
          Observações (opcional)
          <textarea
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            maxLength={500}
            rows={2}
            className="mt-1 w-full rounded-md border border-input bg-background px-2 py-1 text-sm outline-none focus:border-primary"
          />
        </label>
      </div>

      <div>
        <h3 className="text-sm font-semibold">5. Cupom de desconto (opcional)</h3>
        <div className="mt-2">
          <CouponField compact />
        </div>
        <p className="mt-1 text-[11px] text-muted-foreground">
          A economia mostrada é uma estimativa validada no servidor e é confirmada no fechamento do
          pedido.
        </p>
      </div>

      {errors.minimum && (
        <p role="alert" className="text-center text-[11px] text-destructive">
          Pedido mínimo de {formatBRL(cfg.minOrder)} — faltam {formatBRL(cfg.minOrder - subtotal)}.
        </p>
      )}
      {failure && (
        <p
          role="alert"
          className="rounded-md border border-destructive/40 bg-destructive/10 p-2 text-xs text-destructive"
        >
          {failure}
        </p>
      )}

      <button
        type="button"
        onClick={finish}
        disabled={busy}
        aria-busy={busy}
        data-incomplete={!valid || undefined}
        className="block w-full rounded-lg bg-primary px-4 py-3 text-center text-sm font-semibold text-primary-foreground hover:bg-primary-dark disabled:cursor-wait disabled:opacity-70 data-[incomplete]:opacity-80"
      >
        {busy ? "Registrando pedido…" : failure ? "Tentar novamente" : "Finalizar pedido"}
      </button>
      {tried && !valid && (
        <p role="alert" className="animate-mm-shake text-center text-[11px] text-destructive">
          Preencha os campos destacados para continuar.
        </p>
      )}
    </div>
  );
}
