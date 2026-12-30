import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { format } from "date-fns";
import { ptBR } from "date-fns/locale";
import { Check, ChevronLeft, ChevronRight, Store, Truck } from "lucide-react";
import { Calendar } from "@/components/ui/calendar";
import { formatBRL } from "@/data/products";
import { useCart } from "@/lib/cart";
import { STORE_CONTACT, WHATSAPP_NUMBER, type PaymentMethod } from "@/config/store";
import { buildOrderMessage } from "@/lib/order-message";
import {
  getCheckoutPaymentMethods,
  placeOrder,
  type PlaceOrderInput,
} from "@/lib/orders.functions";
import {
  hasUnknownStock,
  unknownStockItems,
  unknownStockProblem,
  unknownStockSignature,
} from "@/lib/checkout-stock";
import { loyaltyBaseBRL } from "@/lib/loyalty-checkout";
import { cartLineKey } from "@/lib/cart-core";
import {
  priceChangeAdjustment,
  serverPriceChanges,
  type ServerPriceChange,
} from "@/lib/checkout-core";
import { isCompleteCep, readStoredCep, storeCep, subscribeStoredCep } from "@/lib/cep-storage";
import { useDeliveryConfig, useStoreBranding } from "@/lib/catalog";
import { storeOperationView } from "@/lib/fase24-25-ui-core";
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
import { calcDelivery } from "@/lib/shipping";
import { saveOrder } from "@/lib/orders";
import { useAuth } from "@/lib/auth";
import { fetchAddresses, fetchProfile, lookupCep, type Address } from "@/lib/account";
import { formatGrams } from "@/lib/product-sale";
import { CouponField, legacySavings, useCouponEstimate } from "./promo-ui";
import {
  LOCAL_LOYALTY_SETTINGS,
  fetchLoyaltyProgramDefensive,
  maxRedeemPoints,
  pointsValueBRL,
  rewardEstimateBRL,
} from "./account/Loyalty";
import { fetchLoyaltyBalance } from "@/lib/engagement";
import { CartSyncStatus, UnavailableItems, useRemoveWithUndo } from "./CartNotices";

/**
 * Fase 23 (unidade C) — checkout em 6 etapas, estado todo neste componente:
 * avançar/voltar (e "Editar" na revisão) nunca perde o que foi preenchido.
 * Etapas locais (a UI inclui comprovante como 6ª; o `checkout-core` modela
 * preferências como etapa própria e para na revisão).
 * CONFLITO DE CONTRATO: `checkout-core` usa substituição
 * allow_similar/remove_unavailable/no_substitution, mas o schema do
 * servidor (`checkout.functions`/`orders.functions`) valida
 * contact_me/replace_similar/remove_item — a UI envia os valores do
 * servidor, senão o zod recusa o pedido inteiro.
 */
export const CHECKOUT_STEPS = [
  { id: "conferencia", label: "Conferência" },
  { id: "identificacao", label: "Identificação" },
  { id: "entrega", label: "Entrega ou retirada" },
  { id: "pagamento", label: "Pagamento" },
  { id: "revisao", label: "Revisão" },
  { id: "comprovante", label: "Comprovante" },
] as const;
export type CheckoutStepId = (typeof CHECKOUT_STEPS)[number]["id"];
export type Fulfillment = "delivery" | "pickup";
/** Valores validados pelo schema do servidor (ver conflito no topo). */
export type SubstitutionPreference = "contact_me" | "replace_similar" | "remove_item";

export const SUBSTITUTION_OPTIONS: { id: SubstitutionPreference; label: string; hint: string }[] = [
  {
    id: "replace_similar",
    label: "Pode substituir por item semelhante",
    hint: "Se faltar algo, a loja troca por um produto parecido e confirma a diferença com você.",
  },
  {
    id: "contact_me",
    label: "Me avisem antes de substituir",
    hint: "A loja entra em contato antes de substituir ou retirar qualquer item.",
  },
  {
    id: "remove_item",
    label: "Removam o item que faltar",
    hint: "Item em falta sai do pedido, sem substituição.",
  },
];

const empty: CheckoutForm = {
  name: "",
  phone: "",
  cep: "",
  address: "",
  number: "",
  complement: "",
  district: "",
};

export type PlacedOrder = {
  orderNumber: string;
  total: number;
  whatsappUrl: string;
  /** Token de acompanhamento do visitante, quando o servidor devolver. */
  guestToken?: string;
  fulfillment?: Fulfillment;
  dateLabel?: string;
  slotLabel?: string;
  paymentLabel?: string | null;
  /** Fase 32: resgate confirmado pelo servidor, quando houve. */
  loyaltyPoints?: number;
  loyaltyDiscountCents?: number;
  rewardId?: string | null;
};

const ERRORS: Record<string, string> = {
  empty_cart: "Seu carrinho está vazio.",
  invalid_slot: "Esta faixa de horário não está disponível. Escolha outra.",
  slot_unavailable: "Esta faixa de horário já passou. Escolha outra.",
  slot_full: "Esta faixa de horário acabou de lotar. Escolha outro horário.",
  invalid_cep: "Confira o CEP informado.",
  out_of_area: "Ainda não entregamos neste CEP.",
  closed_day: "Não operamos nesta data. Escolha outro dia.",
  duplicate_booking: "Já existe um pedido neste telefone para esta data e horário.",
  below_minimum: "O pedido não atingiu o valor mínimo.",
  items: "Alguns produtos mudaram de estoque. Revise o carrinho e tente novamente.",
  unavailable: "Alguns produtos ficaram indisponíveis. Revise a conferência e tente novamente.",
  price_changed:
    "Alguns preços mudaram desde a sua conferência. Confira os valores atualizados na revisão e confirme para continuar — nada foi cobrado.",
  invalid_coupon: "O cupom não é válido para este pedido. Remova ou confira o código.",
  coupon_expired: "O cupom venceu. Remova o cupom para finalizar sem desconto.",
  coupon_not_applicable: "O cupom não vale para os itens deste pedido.",
  coupon_limit: "O cupom já atingiu o limite de usos.",
  pickup_unavailable:
    "Retirada na loja ainda não foi ativada nesta loja. Escolha entrega para concluir o pedido.",
  rate_limited: "Muitas tentativas em pouco tempo. Aguarde um instante e tente de novo.",
  idempotency_conflict:
    "Este pedido já foi registrado com outros dados. Confira o comprovante/WhatsApp antes de tentar de novo.",
  invalid_checkout: "Confira os dados do checkout e tente novamente.",
  coupon_unavailable:
    "Cupom indisponível: o módulo de promoções ainda não foi ativado nesta loja. Remova o cupom para concluir ou tente mais tarde.",
  loyalty_unavailable:
    "Pontos/recompensa indisponíveis: o resgate ainda não foi ativado nesta loja. Remova o resgate para concluir ou tente mais tarde.",
  loyalty_insufficient:
    "Seu saldo de pontos não cobre este resgate. Ajuste os pontos/recompensa e tente novamente.",
  loyalty_reward_unavailable:
    "Esta recompensa não está mais disponível. Escolha outra ou finalize sem recompensa.",
  loyalty_invalid:
    "Não foi possível aplicar o resgate de pontos. Confira saldo, mínimo e limite, ou finalize sem resgate.",
  payment_method_unavailable:
    "Esta forma de pagamento não está disponível no momento. Escolha outra ou combine com a loja.",
};

const formatCep = (v: string) => {
  const d = v.replace(/\D/g, "").slice(0, 8);
  return d.length > 5 ? `${d.slice(0, 5)}-${d.slice(5)}` : d;
};

export function CheckoutScheduler({
  onSent,
  onFulfillmentChange,
}: {
  /** Frete estimado da página; aqui recalculamos com CEP/zona e retirada (frete zero). */
  delivery: number;
  onSent: (o: PlacedOrder) => void;
  onFulfillmentChange?: (f: Fulfillment) => void;
}) {
  const { items, unavailable, notices, clearOrdered, subtotal, couponCode, acknowledgePrices } =
    useCart();
  const removeWithUndo = useRemoveWithUndo();
  const coupon = useCouponEstimate();
  const estimatedDiscount = coupon.totalDiscountCents / 100;
  const merchandiseDiscountCents = coupon.merchandiseDiscountCents;
  const loyaltyBase = loyaltyBaseBRL(subtotal, merchandiseDiscountCents);
  const offersSavings = legacySavings(items);
  const cfg = useDeliveryConfig();
  const operation = storeOperationView(useStoreBranding());
  const ordersBlocked = operation != null && !operation.acceptsOrders;
  const loadAvailability = useServerFn(getSlotAvailability);
  const [remaining, setRemaining] = useState<Record<string, number> | null>(null);
  const refreshAvailability = useCallback(() => {
    const from = new Date();
    const to = new Date(from.getTime() + cfg.maxDaysAhead * 86_400_000);
    loadAvailability({ data: { from: isoDay(from), to: isoDay(to) } })
      .then((r) => setRemaining(r.remaining))
      .catch(() => setRemaining(null));
  }, [cfg.maxDaysAhead, loadAvailability]);
  useEffect(refreshAvailability, [refreshAvailability]);
  const left = (d: Date, slotIdArg: string) => remaining?.[`${isoDay(d)}|${slotIdArg}`];
  const open = (d: Date, s: (typeof cfg.slots)[number]) =>
    isSlotAvailable(d, s, new Date(), cfg) && left(d, s.id) !== 0;
  const submit = useServerFn(placeOrder);
  const loadPaymentMethods = useServerFn(getCheckoutPaymentMethods);
  const paymentMethodsQuery = useQuery({
    queryKey: ["checkout-payment-methods"],
    queryFn: () => loadPaymentMethods(),
    staleTime: 30_000,
  });
  const paymentMethods = useMemo(
    () => (paymentMethodsQuery.data?.ok === true ? paymentMethodsQuery.data.methods : []),
    [paymentMethodsQuery.data],
  );
  const paymentConfigFailed = paymentMethodsQuery.isError || paymentMethodsQuery.data?.ok === false;

  // --- Estado das 6 etapas (nada se perde ao avançar/voltar) ---
  const [step, setStep] = useState(0);
  const [maxStep, setMaxStep] = useState(0);
  const [attempted, setAttempted] = useState<number | null>(null);
  const [returnToReview, setReturnToReview] = useState(false);
  const [fulfillment, setFulfillment] = useState<Fulfillment>("delivery");
  const [form, setForm] = useState<CheckoutForm>(empty);
  const [city, setCity] = useState("");
  const [uf, setUf] = useState("");
  const [date, setDate] = useState<Date | undefined>();
  const [slotId, setSlotId] = useState<string | null>(null);
  const [payment, setPayment] = useState<PaymentMethod | null>(null);
  const [instructions, setInstructions] = useState("");
  const [substitution, setSubstitution] = useState<SubstitutionPreference>("contact_me");
  const [recoveryConsent, setRecoveryConsent] = useState(false);
  const [confirmWithoutUnavailable, setConfirmWithoutUnavailable] = useState(false);
  const [unknownStockConfirmedSignature, setUnknownStockConfirmedSignature] = useState<
    string | null
  >(null);
  const [paymentNotice, setPaymentNotice] = useState<string | null>(null);
  const [priceChangedPending, setPriceChangedPending] = useState(false);
  // Problems price_changed do servidor (expected -> current): a revisão
  // mostra linha a linha e os totais já ajustados antes da reconfirmação.
  const [serverChanges, setServerChanges] = useState<ServerPriceChange[]>([]);
  const [reconfirmed, setReconfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<PlacedOrder | null>(null);
  const [savedAddresses, setSavedAddresses] = useState<Address[]>([]);
  // Fase 32: resgate de fidelidade (só logado; pontos XOR recompensa).
  const [usePoints, setUsePoints] = useState(false);
  const [pointsInput, setPointsInput] = useState("");
  const [rewardId, setRewardId] = useState<string | null>(null);
  const [selectedAddressId, setSelectedAddressId] = useState<string | null>(null);
  const [cepStatus, setCepStatus] = useState<"idle" | "searching" | "found" | "notfound">("idle");

  const headingRef = useRef<HTMLHeadingElement>(null);
  const firstRender = useRef(true);
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    headingRef.current?.focus({ preventScroll: false });
  }, [step]);

  const chooseFulfillment = (f: Fulfillment) => {
    setFulfillment(f);
    onFulfillmentChange?.(f);
  };

  // Cliente com conta: preenche nome, telefone e endereço principal (só campos ainda vazios).
  const { user } = useAuth();
  const [accountPrefillDone, setAccountPrefillDone] = useState(false);
  const prefilled = useRef<string | null>(null);
  useEffect(() => {
    if (!user || prefilled.current === user.id) return;
    prefilled.current = user.id;
    Promise.all([fetchProfile(user.id), fetchAddresses()])
      .then(([p, addrs]) => {
        setSavedAddresses(addrs);
        const a = addrs.find((x) => x.is_default) ?? addrs[0];
        if (a) setSelectedAddressId((cur) => cur ?? a.id);
        setForm((f) => ({
          name: f.name || p?.full_name || "",
          phone: f.phone || p?.phone || "",
          cep: f.cep || (a ? formatCep(a.cep) : ""),
          address: f.address || a?.street || "",
          number: f.number || a?.number || "",
          complement: f.complement || a?.complement || "",
          district: f.district || a?.district || "",
        }));
        setCity((c) => c || a?.city || "");
        setUf((u) => u || a?.state || "");
      })
      .catch(() => {
        /* sem preenchimento automático; cliente digita normalmente */
      })
      .finally(() => setAccountPrefillDone(true));
  }, [user]);

  // CEP informado no cabeçalho preenche só campo vazio; endereço salvo da
  // conta tem prioridade e nunca é sobrescrito pelo CEP guardado.
  useEffect(() => {
    const applyStored = (cep: string | null) => {
      if (!cep || (user && !accountPrefillDone)) return;
      setForm((f) => (f.cep.trim() ? f : { ...f, cep: formatCep(cep) }));
    };
    applyStored(readStoredCep());
    return subscribeStoredCep(applyStored);
  }, [user, accountPrefillDone]);

  // CEP válido digitado aqui volta para o cabeçalho/estimativas.
  useEffect(() => {
    if (isCompleteCep(form.cep)) storeCep(form.cep);
  }, [form.cep]);

  // Fase 32: programa + saldo só p/ cliente logado. Visitante não vê nem
  // envia resgate. Programa ausente (migration/contrato pendente) usa as
  // regras locais como ESTIMATIVA e o servidor decide (loyalty_unavailable
  // honesto se o resgate não estiver ativo) — nunca desconto prometido.
  const qc = useQueryClient();
  const { data: loyaltyProgram } = useQuery({
    queryKey: ["loyalty-program", user?.id],
    queryFn: fetchLoyaltyProgramDefensive,
    enabled: !!user,
  });
  const { data: loyaltyBalance } = useQuery({
    queryKey: ["loyalty-balance", user?.id],
    queryFn: fetchLoyaltyBalance,
    enabled: !!user,
  });
  const loyaltySettings = loyaltyProgram?.settings ?? LOCAL_LOYALTY_SETTINGS;
  const loyaltyAvailable = loyaltyProgram?.balance?.available ?? loyaltyBalance?.available ?? 0;
  const loyaltyRewards = loyaltyProgram?.rewards ?? [];
  const loyaltyDisabled =
    !!loyaltyProgram && (!loyaltySettings.enabled || !loyaltySettings.redemptionEnabled);
  const chosenReward = loyaltyRewards.find((r) => r.id === rewardId) ?? null;
  // Subtotal exibido = catálogo local + delta que o servidor informou no
  // price_changed. Frete recalcula sobre o subtotal ajustado (limiar de
  // frete grátis pode mudar); desconto/pontos seguem estimativa e o
  // servidor confirma no fechamento.
  const priceAdjustment = priceChangeAdjustment(
    serverChanges,
    items.map((i) => ({
      productId: i.product.id,
      ...(i.variantId ? { variantId: i.variantId } : {}),
      qty: i.qty,
      saleMode: i.saleMode,
    })),
  );
  const adjustedSubtotal = Math.max(
    0,
    Math.round((subtotal + priceAdjustment.deltaCents / 100) * 100) / 100,
  );
  const displayLineTotal = (i: (typeof items)[number]) => {
    const delta = priceAdjustment.lines
      .filter(
        (l) =>
          l.productId === i.product.id && (l.variantId ?? undefined) === (i.variantId ?? undefined),
      )
      .reduce((acc, l) => acc + l.deltaCents, 0);
    return Math.round((i.lineTotal + delta / 100) * 100) / 100;
  };
  const deliveryFee = fulfillment === "pickup" ? 0 : calcDelivery(adjustedSubtotal, cfg, form.cep);
  const remainingDeliveryFee = Math.max(0, deliveryFee - coupon.shippingDiscountCents / 100);
  // Pontos e recompensa podem ir juntos (RPC soma o custo): o teto de
  // pontos diretos considera o que sobra do saldo após a recompensa.
  const redeemCap = maxRedeemPoints(
    loyaltySettings,
    Math.max(0, loyaltyAvailable - (chosenReward?.pointsCost ?? 0)),
    loyaltyBase,
  );
  const requestedPoints = usePoints
    ? Math.min(redeemCap, Math.max(0, Math.floor(Number(pointsInput) || redeemCap)))
    : 0;
  const loyaltyPointsValid = !usePoints || requestedPoints >= loyaltySettings.minRedeemPoints;
  const loyaltyEstimate =
    (requestedPoints > 0 ? pointsValueBRL(loyaltySettings, requestedPoints) : 0) +
    (chosenReward ? (rewardEstimateBRL(chosenReward, loyaltyBase, remainingDeliveryFee) ?? 0) : 0);
  const loyaltyTotalPoints = requestedPoints + (chosenReward?.pointsCost ?? 0);
  const loyaltyRequested = !!user && (requestedPoints > 0 || !!chosenReward);

  const selectAddress = (a: Address) => {
    setSelectedAddressId(a.id);
    setCepStatus("idle");
    setForm((f) => ({
      ...f,
      cep: formatCep(a.cep),
      address: a.street,
      number: a.number,
      complement: a.complement ?? "",
      district: a.district,
    }));
    setCity(a.city);
    setUf(a.state);
  };

  // CEP completo (8 dígitos) busca rua/bairro/cidade/UF sem sobrescrever o que o cliente digitou.
  const autoFilled = useRef({ address: "", district: "", city: "", uf: "" });
  const lastCepLookup = useRef("");
  useEffect(() => {
    const digits = form.cep.replace(/\D/g, "");
    if (fulfillment !== "delivery" || digits.length !== 8 || lastCepLookup.current === digits)
      return;
    const t = window.setTimeout(() => {
      lastCepLookup.current = digits;
      setCepStatus("searching");
      lookupCep(digits)
        .then((r) => {
          if (!r) {
            setCepStatus("notfound");
            return;
          }
          setCepStatus("found");
          const fill = (cur: string, auto: string, next: string) =>
            next && (!cur.trim() || cur === auto) ? next : cur;
          setForm((f) => ({
            ...f,
            address: fill(f.address, autoFilled.current.address, r.street),
            district: fill(f.district, autoFilled.current.district, r.district),
          }));
          setCity((c) => fill(c, autoFilled.current.city, r.city));
          setUf((u) => fill(u, autoFilled.current.uf, r.state));
          autoFilled.current = {
            address: r.street,
            district: r.district,
            city: r.city,
            uf: r.state,
          };
        })
        .catch(() => setCepStatus("notfound"));
    }, 350);
    return () => window.clearTimeout(t);
  }, [form.cep, fulfillment]);

  const errors = validateCheckout(form, date, slotId, new Date(), cfg, adjustedSubtotal);
  if (date && slotId && left(date, slotId) === 0) errors.slot = "Esta faixa está lotada.";
  if (fulfillment === "pickup") {
    // Retirada não pede CEP nem endereço.
    delete errors.cep;
    delete errors.address;
    delete errors.number;
    delete errors.district;
  }
  const zone = findZone(form.cep, cfg);
  const slot = cfg.slots.find((s) => s.id === slotId);
  const priceNotices = notices.filter((n) => n.kind === "price");
  const couponBlocked = !!couponCode && coupon.state.status === "rejected";
  const estimatedTotal = Math.max(
    0,
    adjustedSubtotal + deliveryFee - estimatedDiscount - loyaltyEstimate,
  );
  const paymentLabel = paymentMethods.find((p) => p.id === payment)?.label ?? null;
  const paymentSelectionValid =
    payment == null || paymentMethods.some((method) => method.id === payment);
  const unknownItems = unknownStockItems(items);
  const currentUnknownSignature = unknownStockSignature(items);
  const unknownStockConfirmed =
    unknownItems.length === 0 || unknownStockConfirmedSignature === currentUnknownSignature;
  const substitutionLabel =
    SUBSTITUTION_OPTIONS.find((o) => o.id === substitution)?.label ?? substitution;

  useEffect(() => {
    if (
      payment != null &&
      paymentMethodsQuery.data?.ok === true &&
      !paymentMethods.some((method) => method.id === payment)
    ) {
      setPayment(null);
      setPaymentNotice(
        "A forma de pagamento escolhida foi desativada pela loja. Escolha outra ou combine na confirmação.",
      );
    }
  }, [payment, paymentMethods, paymentMethodsQuery.data]);

  const stepValid = [
    items.length > 0 &&
      priceNotices.length === 0 &&
      (unavailable.length === 0 || confirmWithoutUnavailable) &&
      unknownStockConfirmed &&
      !errors.minimum,
    !errors.name && !errors.phone,
    fulfillment === "pickup"
      ? !errors.date && !errors.slot
      : !errors.cep &&
        !errors.address &&
        !errors.number &&
        !errors.district &&
        !errors.date &&
        !errors.slot,
    !couponBlocked && loyaltyPointsValid && paymentSelectionValid,
    // Revisão: tudo válido + reconfirmação de preço/indisponível quando houver aviso.
    items.length > 0 &&
      !errors.name &&
      !errors.phone &&
      !errors.date &&
      !errors.slot &&
      !errors.minimum &&
      (fulfillment === "pickup" ||
        (!errors.cep && !errors.address && !errors.number && !errors.district)) &&
      !couponBlocked &&
      loyaltyPointsValid &&
      paymentSelectionValid &&
      unknownStockConfirmed &&
      priceNotices.length === 0 &&
      !priceChangedPending &&
      (unavailable.length === 0 || confirmWithoutUnavailable),
    true,
  ];

  const goTo = (next: number) => {
    setAttempted(null);
    setStep(next);
    setMaxStep((m) => Math.max(m, next));
    if (next === 4) setReturnToReview(false);
  };
  const advance = () => {
    if (!stepValid[step]) {
      setAttempted(step);
      return;
    }
    goTo(returnToReview && step < 4 ? 4 : Math.min(step + 1, 5));
  };
  const editFromReview = (target: number) => {
    setReturnToReview(true);
    goTo(target);
  };

  const address =
    fulfillment === "pickup"
      ? "Retirada na loja pelo cliente"
      : [
          `${form.address.trim()}, ${form.number.trim()}`,
          form.complement.trim(),
          form.district.trim(),
          city.trim() && uf.trim() ? `${city.trim()}/${uf.trim().toUpperCase()}` : city.trim(),
          `CEP ${form.cep.trim()}`,
        ]
          .filter(Boolean)
          .join(" - ");

  // Mesmo conteúdo => mesma chave: cliques repetidos e novas tentativas não duplicam o pedido.
  // Preços esperados entram na assinatura: preço reconfirmado gera chave nova.
  const signature = JSON.stringify([
    items.map((i) => [
      i.product.id,
      i.qty,
      i.variantId ?? "",
      i.saleMode,
      i.estimatedGrams ?? 0,
      i.unitPrice,
    ]),
    form,
    city,
    uf,
    fulfillment,
    date?.toDateString(),
    slotId,
    payment,
    instructions.trim(),
    substitution,
    recoveryConsent,
    couponCode ?? "",
    unknownStockConfirmed ? currentUnknownSignature : "",
    loyaltyRequested ? requestedPoints : 0,
    loyaltyRequested ? (chosenReward?.id ?? "") : "",
  ]);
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
    if (busy) return;
    if (!stepValid[4] || !date || !slot) {
      setAttempted(4);
      const firstInvalid = stepValid.findIndex((v, i) => i < 4 && !v);
      if (firstInvalid >= 0) goTo(firstInvalid);
      return;
    }
    setBusy(true);
    setFailure(null);
    try {
      const notes = [
        fulfillment === "pickup" ? "RETIRADA NA LOJA" : null,
        instructions.trim() || null,
        `Substituição: ${substitutionLabel}`,
        recoveryConsent ? "Autorizou lembrete sobre este pedido" : null,
      ]
        .filter(Boolean)
        .join(" | ")
        .slice(0, 500);
      const payload = {
        idempotencyKey,
        customerName: form.name.trim(),
        customerPhone: form.phone.trim(),
        // Retirada: sem CEP/endereço do cliente. Enquanto o schema do servidor
        // exigir os campos, vão vazios/marcados — nunca um CEP inventado.
        cep: fulfillment === "pickup" ? null : form.cep.trim(),
        deliveryAddress: fulfillment === "pickup" ? null : address,
        deliveryDate: format(date, "yyyy-MM-dd"),
        deliverySlot: slot.id,
        paymentMethod: payment,
        notes,
        ...(couponCode ? { couponCode } : {}),
        // Fase 32: só logado e só quando pediu resgate (pontos XOR recompensa).
        ...(loyaltyRequested
          ? { loyaltyPoints: requestedPoints, rewardId: chosenReward?.id ?? null }
          : {}),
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
          // Preço que o cliente viu, em centavos (por pacote no peso):
          // divergência no servidor vira price_changed até reconfirmar.
          expectedUnitPriceCents: Math.round(
            (i.saleMode === "weight" ? i.lineTotal : i.unitPrice) * 100,
          ),
          expectedUnitPrice: i.unitPrice,
          expectedLineTotal: i.lineTotal,
          ...(hasUnknownStock(i) && unknownStockConfirmed ? { unknownStockConfirmed: true } : {}),
        })),
        // Fase 23: campos extras via cast até o schema do servidor conhecê-los.
        // Schema atual (zod .strip) descarta o que não conhece; notes acima
        // preserva retirada/instruções/substituição no contrato de hoje.
        fulfillment:
          fulfillment === "pickup"
            ? {
                type: "pickup" as const,
                date: format(date, "yyyy-MM-dd"),
                slotId: slot.id,
                instructions: instructions.trim(),
              }
            : {
                type: "delivery" as const,
                address: {
                  cep: form.cep.trim(),
                  street: form.address.trim(),
                  number: form.number.trim(),
                  complement: form.complement.trim(),
                  district: form.district.trim(),
                  city: city.trim(),
                  state: uf.trim().toUpperCase(),
                },
                date: format(date, "yyyy-MM-dd"),
                slotId: slot.id,
                instructions: instructions.trim(),
              },
        fulfillmentType: fulfillment,
        deliveryInstructions: instructions.trim(),
        confirmChanges: reconfirmed,
        instructions: instructions.trim(),
        substitutionPreference: substitution,
        substitution,
        recoveryConsent,
        abandonmentConsent: recoveryConsent,
        isGuest: !user,
        expectedPrices: items.map((i) => ({
          productId: i.product.id,
          ...(i.variantId ? { variantId: i.variantId } : {}),
          saleMode: i.saleMode,
          // Preço que o cliente viu, em centavos (por pacote no peso):
          // divergência no servidor vira price_changed até reconfirmar.
          expectedUnitPriceCents: Math.round(
            (i.saleMode === "weight" ? i.lineTotal : i.unitPrice) * 100,
          ),
          expectedUnitPrice: i.unitPrice,
          expectedLineTotal: i.lineTotal,
        })),
        expectedSubtotal: adjustedSubtotal,
        expectedDeliveryFee: deliveryFee,
        expectedDiscount: estimatedDiscount,
        expectedTotal: estimatedTotal,
        ...(unavailable.length
          ? { unavailableProductIds: unavailable.map((i) => i.product.id) }
          : {}),
      };
      const orderedKeys = items.map((i) =>
        cartLineKey({ id: i.product.id, variantId: i.variantId, saleMode: i.saleMode }),
      );
      const res = await submit({ data: payload as unknown as PlaceOrderInput });
      if (!res.ok) {
        const code = (res as { error?: string }).error ?? "unavailable";
        if (code === "slot_full" || code === "closed_day") refreshAvailability();
        if (code === "price_changed") {
          // Preço mudou no servidor: volta à revisão, mostra expected ->
          // current linha a linha com totais ajustados e exige
          // reconfirmação explícita antes de qualquer nova tentativa.
          setServerChanges(serverPriceChanges(res.problems));
          setPriceChangedPending(true);
          setReconfirmed(false);
          setFailure(
            res.message ?? ERRORS["price_changed"] ?? "Preços atualizados; reconfirme na revisão.",
          );
          goTo(4);
          return;
        }
        setFailure(
          res.message ?? ERRORS[code] ?? "Não foi possível registrar o pedido. Tente novamente.",
        );
        if (unknownStockProblem(res.problems)) {
          setUnknownStockConfirmedSignature(null);
          goTo(0);
        } else if (code === "items" || code === "unavailable" || code === "empty_cart") goTo(0);
        if (code === "payment_method_unavailable") {
          setPayment(null);
          setPaymentNotice(
            res.message ??
              "Esta forma de pagamento não está disponível. Escolha outra ou combine com a loja.",
          );
          void paymentMethodsQuery.refetch();
          goTo(3);
        }
        if (code.startsWith("loyalty_")) goTo(3);
        return;
      }
      const raw = res as unknown as Record<string, unknown>;
      const guestToken =
        typeof raw["guestToken"] === "string"
          ? raw["guestToken"]
          : typeof raw["guest_token"] === "string"
            ? raw["guest_token"]
            : typeof raw["trackingToken"] === "string"
              ? raw["trackingToken"]
              : undefined;
      const dateLabel = format(date, "dd/MM/yyyy (EEEE)", { locale: ptBR });
      const recordedItems = res.items;
      const message = recordedItems.length
        ? buildOrderMessage(
            {
              orderNumber: res.orderNumber,
              name: form.name.trim(),
              phone: form.phone.trim(),
              address,
              fulfillmentType: fulfillment,
              date: dateLabel,
              slot: slot.label,
              items: recordedItems,
              subtotal: res.subtotal,
              deliveryFee: res.deliveryFee,
              discount: res.discount,
              total: res.total,
              paymentMethod: payment,
              paymentLabel: res.paymentMethodLabel ?? paymentLabel,
              notes,
              ...(couponCode ? { couponCode } : {}),
            },
            formatBRL,
          )
        : `Olá! Acabei de registrar o pedido *${res.orderNumber}* na loja, total ${formatBRL(res.total)}. O resumo detalhado dos itens não carregou aqui; aguardo a confirmação da loja. Obrigado!`;
      saveOrder({
        items: items.map((i) => ({
          productId: i.product.id,
          name: i.product.name,
          price: i.unitPrice,
          qty: i.qty,
        })),
        total: res.total,
      });
      if (loyaltyRequested) {
        qc.invalidateQueries({ queryKey: ["loyalty", user?.id] });
        qc.invalidateQueries({ queryKey: ["loyalty-balance", user?.id] });
        qc.invalidateQueries({ queryKey: ["loyalty-program", user?.id] });
      }
      const placed: PlacedOrder = {
        orderNumber: res.orderNumber,
        total: res.total,
        whatsappUrl: `https://wa.me/${WHATSAPP_NUMBER}?text=${encodeURIComponent(message)}`,
        ...(guestToken ? { guestToken } : {}),
        fulfillment,
        dateLabel,
        slotLabel: slot.label,
        paymentLabel: res.paymentMethodLabel ?? paymentLabel,
        ...(res.loyaltyPoints != null ? { loyaltyPoints: res.loyaltyPoints } : {}),
        ...(res.loyaltyDiscountCents != null
          ? { loyaltyDiscountCents: res.loyaltyDiscountCents }
          : {}),
        ...(res.rewardId !== undefined ? { rewardId: res.rewardId } : {}),
      };
      setServerChanges([]);
      setReceipt(placed);
      goTo(5);
      onSent(placed);
      // Só depois do pedido registrado — e só as linhas pedidas: item
      // esgotado que ficou fora do pedido continua no carrinho.
      clearOrdered(orderedKeys);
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
  ) => {
    const showError = attempted === step && !!errors[k];
    return (
      <div>
        <label htmlFor={`checkout-${k}`} className="block text-xs font-medium text-foreground">
          {label}
        </label>
        <input
          id={`checkout-${k}`}
          value={form[k]}
          onChange={(e) => {
            const value = k === "cep" ? formatCep(e.target.value) : e.target.value;
            if (["cep", "address", "number", "complement", "district"].includes(k))
              setSelectedAddressId(null);
            setForm((f) => ({ ...f, [k]: value }));
          }}
          maxLength={k === "cep" ? 9 : 120}
          aria-invalid={showError || undefined}
          aria-describedby={showError ? `checkout-${k}-error` : undefined}
          className="mt-1 h-11 w-full rounded-md border border-input bg-background px-3 text-base outline-none focus:border-primary aria-[invalid=true]:border-destructive sm:text-sm"
          {...props}
        />
        {showError && (
          <span
            id={`checkout-${k}-error`}
            role="alert"
            className="animate-mm-in mt-0.5 block text-[11px] text-destructive"
          >
            {errors[k]}
          </span>
        )}
      </div>
    );
  };

  const totals = (
    <dl className="space-y-1.5 text-sm" aria-label="Valores do pedido">
      <div className="flex justify-between">
        <dt className="text-muted-foreground">
          Subtotal{items.some((i) => i.saleMode === "weight") ? " estimado" : ""}
        </dt>
        <dd className="font-medium">{formatBRL(adjustedSubtotal)}</dd>
      </div>
      {priceAdjustment.deltaCents !== 0 && (
        <div className="flex justify-between">
          <dt className="text-muted-foreground">Ajuste de preços informado pelo servidor</dt>
          <dd className="font-medium">
            {priceAdjustment.deltaCents > 0 ? "+" : "−"}
            {formatBRL(Math.abs(priceAdjustment.deltaCents) / 100)}
          </dd>
        </div>
      )}
      {offersSavings > 0 && (
        <div className="flex justify-between">
          <dt className="text-muted-foreground">
            Economia nas ofertas (preço “de”, já no subtotal)
          </dt>
          <dd className="font-medium">−{formatBRL(offersSavings)}</dd>
        </div>
      )}
      <div className="flex justify-between">
        <dt className="text-muted-foreground">
          Desconto (promoções{couponCode ? ` + cupom ${couponCode}` : ""}, estimado)
        </dt>
        <dd className="font-medium">
          {estimatedDiscount > 0 ? `−${formatBRL(estimatedDiscount)}` : formatBRL(0)}
        </dd>
      </div>
      {loyaltyRequested && (
        <div className="flex justify-between">
          <dt className="text-muted-foreground">
            {chosenReward && requestedPoints > 0
              ? `Pontos + recompensa (${loyaltyTotalPoints} pts, estimado)`
              : chosenReward
                ? `Recompensa (${chosenReward.name}, estimada)`
                : `Pontos (${requestedPoints} pts, estimado)`}
          </dt>
          <dd className="font-medium">
            {loyaltyEstimate > 0 ? `−${formatBRL(loyaltyEstimate)}` : "a confirmar"}
          </dd>
        </div>
      )}
      <div className="flex justify-between">
        <dt className="text-muted-foreground">
          {fulfillment === "pickup" ? "Frete (retirada na loja)" : "Frete"}
        </dt>
        <dd className="font-medium">{deliveryFee === 0 ? "Grátis" : formatBRL(deliveryFee)}</dd>
      </div>
      <div className="flex justify-between border-t border-border pt-2 text-base">
        <dt className="font-semibold">Total estimado</dt>
        <dd className="font-bold text-primary">{formatBRL(estimatedTotal)}</dd>
      </div>
    </dl>
  );

  const reviewSection = (title: string, target: number, children: ReactNode) => (
    <section className="rounded-lg border border-border p-3">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-sm font-semibold">{title}</h4>
        <button
          type="button"
          onClick={() => editFromReview(target)}
          className="flex min-h-11 items-center px-1 text-xs font-semibold text-primary hover:underline"
        >
          Editar
        </button>
      </div>
      <div className="mt-1 space-y-1 text-sm text-muted-foreground">{children}</div>
    </section>
  );

  const unknownStockConfirmation = unknownItems.length > 0 && (
    <div className="rounded-md border border-primary/40 bg-accent p-3 text-sm text-accent-foreground">
      <p className="font-semibold">Estoque a confirmar</p>
      <p className="mt-1 text-xs">
        A loja ainda não controla o estoque de{" "}
        {unknownItems.length === 1 ? "1 item" : `${unknownItems.length} itens`} deste pedido (
        {unknownItems
          .slice(0, 3)
          .map((i) => i.product.name)
          .join(", ")}
        {unknownItems.length > 3 ? "…" : ""}). Isso não garante disponibilidade: a loja confere
        antes de confirmar e avisa se algo faltar.
      </p>
      <label className="mt-2 flex min-h-11 items-start gap-2">
        <input
          type="checkbox"
          checked={unknownStockConfirmed}
          onChange={(e) =>
            setUnknownStockConfirmedSignature(e.target.checked ? currentUnknownSignature : null)
          }
          className="mt-0.5 size-4 shrink-0 accent-primary"
        />
        <span>Entendo e confirmo o pedido com estoque a confirmar pela loja.</span>
      </label>
    </div>
  );

  const whenLabel = fulfillment === "pickup" ? "retirada" : "entrega";

  return (
    <div className="mt-5 border-t border-border pt-4">
      {/* Stepper: compacto no mobile, clicável nas etapas já alcançadas. */}
      <nav aria-label="Etapas do checkout">
        <p className="text-xs font-medium text-muted-foreground" aria-live="polite">
          Etapa {step + 1} de {CHECKOUT_STEPS.length} — {CHECKOUT_STEPS[step]?.label}
        </p>
        <div
          className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-muted"
          role="progressbar"
          aria-valuemin={1}
          aria-valuemax={CHECKOUT_STEPS.length}
          aria-valuenow={step + 1}
          aria-label={`Progresso: etapa ${step + 1} de ${CHECKOUT_STEPS.length}`}
        >
          <div
            className="h-full rounded-full bg-primary transition-all"
            style={{ width: `${((step + 1) / CHECKOUT_STEPS.length) * 100}%` }}
          />
        </div>
        <ol className="mt-2 flex gap-1 overflow-x-auto pb-1">
          {CHECKOUT_STEPS.map((s, i) => {
            const reachable = i <= maxStep && step < 5;
            return (
              <li key={s.id} className="shrink-0">
                <button
                  type="button"
                  disabled={!reachable || i === step}
                  onClick={() => goTo(i)}
                  aria-current={i === step ? "step" : undefined}
                  className={`flex min-h-11 items-center gap-1 rounded-full border px-2.5 text-[11px] font-medium ${
                    i === step
                      ? "border-primary bg-primary text-primary-foreground"
                      : i < step
                        ? "border-primary/50 text-primary"
                        : "border-border text-muted-foreground"
                  } disabled:cursor-default`}
                >
                  {i < step ? <Check className="size-3" aria-hidden /> : <span>{i + 1}.</span>}
                  {s.label}
                </button>
              </li>
            );
          })}
        </ol>
      </nav>

      <h3 ref={headingRef} tabIndex={-1} className="mt-3 text-base font-semibold outline-none">
        {CHECKOUT_STEPS[step]?.label}
      </h3>

      {failure && step !== 5 && (
        <p
          role="alert"
          className="mt-3 rounded-md border border-destructive/40 bg-destructive/10 p-2 text-xs text-destructive"
        >
          {failure}
        </p>
      )}

      {/* 1. Conferência */}
      {step === 0 && (
        <div className="mt-3 space-y-3">
          <ul className="space-y-1.5 text-sm">
            {items.map((i) => (
              <li
                key={`${i.product.id}-${i.variantId ?? ""}-${i.saleMode}`}
                className="flex items-center justify-between gap-2"
              >
                <span className="min-w-0 truncate">
                  {i.saleMode === "weight"
                    ? `≈${formatGrams(i.estimatedGrams ?? 0)} de `
                    : `${i.qty}× `}
                  {i.product.name}
                  {i.variant ? (
                    <span className="text-muted-foreground"> · {i.variant.name}</span>
                  ) : null}
                  <span className="block text-[11px] text-muted-foreground">
                    {i.saleMode === "weight"
                      ? `${formatBRL(i.unitPrice)}/kg — valor final pelo peso separado`
                      : `${formatBRL(i.unitPrice)} cada`}
                    {hasUnknownStock(i) ? " · estoque a confirmar" : ""}
                  </span>
                </span>
                <span className="flex shrink-0 items-center gap-1">
                  <span className="font-semibold">{formatBRL(displayLineTotal(i))}</span>
                  <button
                    type="button"
                    onClick={() => removeWithUndo(i)}
                    className="flex min-h-11 items-center px-1 text-xs font-semibold text-primary hover:underline"
                    aria-label={`Remover ${i.product.name} do carrinho`}
                  >
                    Remover
                  </button>
                </span>
              </li>
            ))}
          </ul>
          <p className="text-xs text-muted-foreground">
            Quantidades podem ser ajustadas na lista do carrinho. Itens esgotados não entram no
            pedido nem no total.
          </p>
          <UnavailableItems />
          {priceNotices.length > 0 && (
            <div className="rounded-md border border-primary/40 bg-accent p-3 text-sm text-accent-foreground">
              <p className="font-semibold">Preços atualizados desde que você montou o carrinho:</p>
              <ul className="mt-1 space-y-0.5">
                {priceNotices.map((n) => (
                  <li key={n.id}>
                    {n.name}: <span className="line-through">{formatBRL(n.from)}</span>{" "}
                    <strong>{formatBRL(n.to)}</strong>
                  </li>
                ))}
              </ul>
              <button
                type="button"
                onClick={() => {
                  acknowledgePrices();
                  setReconfirmed(true);
                }}
                className="mt-2 min-h-11 rounded-md bg-primary px-3 text-sm font-semibold text-primary-foreground"
              >
                Confirmo os novos preços
              </button>
            </div>
          )}
          {unavailable.length > 0 && (
            <label className="flex min-h-11 items-start gap-2 text-sm">
              <input
                type="checkbox"
                checked={confirmWithoutUnavailable}
                onChange={(e) => setConfirmWithoutUnavailable(e.target.checked)}
                className="mt-1 size-4 shrink-0 accent-primary"
              />
              <span>
                Continuar sem {unavailable.length === 1 ? "o item esgotado" : "os itens esgotados"}{" "}
                (eles ficam no carrinho, fora do pedido).
              </span>
            </label>
          )}
          {unknownStockConfirmation}
          {errors.minimum && (
            <p role="alert" className="text-xs text-destructive">
              Pedido mínimo de {formatBRL(cfg.minOrder)} — faltam{" "}
              {formatBRL(cfg.minOrder - adjustedSubtotal)}.
            </p>
          )}
          {totals}
          <CartSyncStatus />
        </div>
      )}

      {/* 2. Identificação */}
      {step === 1 && (
        <div className="mt-3 space-y-3">
          <p className="text-sm text-muted-foreground">
            {user
              ? `Dados da sua conta${user.email ? ` (${user.email})` : ""} — confira antes de continuar.`
              : "Comprando como visitante: só nome e telefone, sem criar conta."}
          </p>
          {field("name", "Nome", { autoComplete: "name", placeholder: "Seu nome" })}
          {field("phone", "Telefone / WhatsApp (com DDD)", {
            inputMode: "tel",
            autoComplete: "tel",
            placeholder: "(11) 99999-9999",
          })}
          <label className="flex min-h-11 items-start gap-2 rounded-md border border-border p-3 text-sm">
            <input
              type="checkbox"
              checked={recoveryConsent}
              onChange={(e) => setRecoveryConsent(e.target.checked)}
              className="mt-0.5 size-4 shrink-0 accent-primary"
            />
            <span>
              <span className="font-medium">Lembrete opcional sobre este pedido</span>
              <span className="block text-xs text-muted-foreground">
                Se você não concluir, a loja pode mandar uma única mensagem neste telefone para
                ajudar a finalizar. Sem propaganda e sem spam; desmarque quando quiser.
              </span>
            </span>
          </label>
        </div>
      )}

      {/* 3. Entrega ou retirada */}
      {step === 2 && (
        <div className="mt-3 space-y-4">
          <div
            className="grid grid-cols-2 gap-2"
            role="radiogroup"
            aria-label="Entrega ou retirada"
          >
            {(
              [
                { id: "delivery", label: "Entrega", hint: "No seu endereço", Icon: Truck },
                {
                  id: "pickup",
                  label: "Retirada",
                  hint: "Você busca na loja, sem frete",
                  Icon: Store,
                },
              ] as const
            ).map(({ id, label, hint, Icon }) => (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={fulfillment === id}
                disabled={
                  id === "delivery" ? cfg.deliveryEnabled === false : cfg.pickupEnabled === false
                }
                onClick={() => chooseFulfillment(id)}
                className={`min-h-11 rounded-md border px-3 py-2 text-left transition-colors ${
                  fulfillment === id
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border hover:border-primary"
                }`}
              >
                <span className="flex items-center gap-1.5 text-sm font-semibold">
                  <Icon className="size-4" aria-hidden /> {label}
                </span>
                <span
                  className={`block text-[11px] ${fulfillment === id ? "" : "text-muted-foreground"}`}
                >
                  {id === "delivery" && cfg.deliveryEnabled === false
                    ? "Indisponível no momento"
                    : id === "pickup" && cfg.pickupEnabled === false
                      ? "Indisponível no momento"
                      : hint}
                </span>
              </button>
            ))}
          </div>

          {fulfillment === "pickup" ? (
            <p className="rounded-md bg-accent p-3 text-sm text-accent-foreground">
              Retirada na loja, sem frete e sem precisar de CEP ou endereço.
              {cfg.pickupAddress || STORE_CONTACT.address ? (
                <>
                  {" "}
                  Endereço: <strong>{cfg.pickupAddress ?? STORE_CONTACT.address}</strong>.
                </>
              ) : (
                " A loja confirma o endereço de retirada com você."
              )}
              {cfg.pickupInstructions ? <> {cfg.pickupInstructions}</> : null}
              {STORE_CONTACT.hours ? <> Horário: {STORE_CONTACT.hours}.</> : null} Escolha abaixo o
              dia e a faixa em que você vem buscar.
            </p>
          ) : (
            <div className="space-y-3">
              {savedAddresses.length > 0 && (
                <fieldset>
                  <legend className="text-xs font-medium">Endereços salvos</legend>
                  <div className="mt-1 space-y-1.5">
                    {savedAddresses.map((a) => (
                      <label
                        key={a.id}
                        className={`flex min-h-11 cursor-pointer items-start gap-2 rounded-md border p-2.5 text-sm ${
                          selectedAddressId === a.id ? "border-primary bg-accent" : "border-border"
                        }`}
                      >
                        <input
                          type="radio"
                          name="saved-address"
                          checked={selectedAddressId === a.id}
                          onChange={() => selectAddress(a)}
                          className="mt-1 size-4 shrink-0 accent-primary"
                        />
                        <span>
                          <span className="font-medium">
                            {a.label}
                            {a.is_default ? " (principal)" : ""}
                          </span>
                          <span className="block text-xs text-muted-foreground">
                            {a.street}, {a.number}
                            {a.complement ? ` - ${a.complement}` : ""} · {a.district} · {a.city}/
                            {a.state} · CEP {formatCep(a.cep)}
                          </span>
                        </span>
                      </label>
                    ))}
                    <label
                      className={`flex min-h-11 cursor-pointer items-center gap-2 rounded-md border p-2.5 text-sm ${
                        selectedAddressId === null ? "border-primary bg-accent" : "border-border"
                      }`}
                    >
                      <input
                        type="radio"
                        name="saved-address"
                        checked={selectedAddressId === null}
                        onChange={() => {
                          setSelectedAddressId(null);
                          lastCepLookup.current = "";
                          setForm((f) => ({
                            ...f,
                            cep: "",
                            address: "",
                            number: "",
                            complement: "",
                            district: "",
                          }));
                          setCity("");
                          setUf("");
                        }}
                        className="size-4 shrink-0 accent-primary"
                      />
                      Usar outro endereço
                    </label>
                  </div>
                </fieldset>
              )}
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div>
                  {field("cep", "CEP", {
                    inputMode: "numeric",
                    autoComplete: "postal-code",
                    placeholder: "00000-000",
                  })}
                  <p className="mt-0.5 text-[11px] text-muted-foreground" aria-live="polite">
                    {cepStatus === "searching"
                      ? "Buscando endereço pelo CEP…"
                      : cepStatus === "found"
                        ? "Endereço preenchido pelo CEP — confira rua e número."
                        : cepStatus === "notfound" && isCepValid(form.cep)
                          ? "Não encontramos esse CEP; preencha o endereço manualmente."
                          : isCepValid(form.cep)
                            ? zone
                              ? `Entregamos em ${zone.name}.`
                              : "Ainda não entregamos neste CEP."
                            : "Digite o CEP completo para preencher rua e bairro."}
                  </p>
                </div>
                {field("district", "Bairro", { autoComplete: "address-level2" })}
                <div className="sm:col-span-2">
                  {field("address", "Rua", { autoComplete: "address-line1" })}
                </div>
                {field("number", "Número", { inputMode: "numeric" })}
                {field("complement", "Complemento (opcional)")}
                <div>
                  <label htmlFor="checkout-city" className="block text-xs font-medium">
                    Cidade
                  </label>
                  <input
                    id="checkout-city"
                    value={city}
                    onChange={(e) => {
                      setCity(e.target.value);
                      setSelectedAddressId(null);
                    }}
                    maxLength={80}
                    autoComplete="address-level2"
                    className="mt-1 h-11 w-full rounded-md border border-input bg-background px-3 text-base outline-none focus:border-primary sm:text-sm"
                  />
                </div>
                <div>
                  <label htmlFor="checkout-uf" className="block text-xs font-medium">
                    UF
                  </label>
                  <input
                    id="checkout-uf"
                    value={uf}
                    onChange={(e) => {
                      setUf(e.target.value.toUpperCase().slice(0, 2));
                      setSelectedAddressId(null);
                    }}
                    maxLength={2}
                    autoComplete="address-level1"
                    className="mt-1 h-11 w-full rounded-md border border-input bg-background px-3 text-base uppercase outline-none focus:border-primary sm:text-sm"
                  />
                </div>
              </div>
              <p className="text-xs text-muted-foreground">
                Frete:{" "}
                {deliveryFee === 0 ? "grátis neste pedido" : `${formatBRL(deliveryFee)} (estimado)`}
                {cfg.freeThreshold != null && ` · grátis acima de ${formatBRL(cfg.freeThreshold)}`}.
              </p>
            </div>
          )}

          <div>
            <h4 className="text-sm font-semibold">Data da {whenLabel}</h4>
            <Calendar
              mode="single"
              locale={ptBR}
              selected={date}
              onSelect={(d) => {
                setDate(d);
                if (d && slot && !open(d, slot)) setSlotId(null);
              }}
              disabled={(d) =>
                !isDateAllowed(d, new Date(), cfg) || !cfg.slots.some((s) => open(d, s))
              }
              className="pointer-events-auto mx-auto mt-1 rounded-md border border-border p-2"
            />
            {date && closureFor(date, cfg) && (
              <p className="text-[11px] text-muted-foreground">
                Sem operação: {closureFor(date, cfg)?.reason}.
              </p>
            )}
            {cfg.closures.length > 0 && (
              <p className="mt-1 text-[11px] text-muted-foreground">
                Sem operação em:{" "}
                {cfg.closures
                  .slice(0, 4)
                  .map((c) => `${c.day.slice(8)}/${c.day.slice(5, 7)} (${c.reason})`)
                  .join(", ")}
                .
              </p>
            )}
            {attempted === 2 && errors.date && (
              <p role="alert" className="animate-mm-in text-[11px] text-destructive">
                {errors.date}
              </p>
            )}
          </div>

          <div>
            <h4 className="text-sm font-semibold">Faixa de horário da {whenLabel}</h4>
            <div
              className="mt-2 grid grid-cols-2 gap-2"
              role="radiogroup"
              aria-label={`Faixa de horário da ${whenLabel}`}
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
            {attempted === 2 && errors.slot && (
              <p role="alert" className="animate-mm-in text-[11px] text-destructive">
                {errors.slot}
              </p>
            )}
          </div>

          {date && slot && (
            <p
              className="rounded-md bg-accent p-2 text-xs text-accent-foreground"
              aria-live="polite"
            >
              {fulfillment === "pickup" ? "Retirada" : "Entrega"} solicitada para{" "}
              <strong>{format(date, "dd/MM/yyyy", { locale: ptBR })}</strong>, das{" "}
              <strong>{slot.label}</strong> — a loja confirma a disponibilidade.
            </p>
          )}

          <div>
            <label htmlFor="checkout-instructions" className="block text-xs font-medium">
              {fulfillment === "pickup"
                ? "Instruções para a retirada (opcional)"
                : "Instruções para a entrega (opcional)"}
            </label>
            <textarea
              id="checkout-instructions"
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              maxLength={300}
              rows={2}
              placeholder={
                fulfillment === "pickup"
                  ? "Ex.: quem vai retirar, precisa de sacola reforçada…"
                  : "Ex.: portão azul, deixar na portaria, ligar ao chegar…"
              }
              className="mt-1 w-full rounded-md border border-input bg-background px-3 py-2 text-base outline-none focus:border-primary sm:text-sm"
            />
          </div>

          <fieldset>
            <legend className="text-xs font-medium">
              Se algum item faltar na separação, o que a loja deve fazer?
            </legend>
            <div className="mt-1 space-y-1.5">
              {SUBSTITUTION_OPTIONS.map((o) => (
                <label
                  key={o.id}
                  className={`flex min-h-11 cursor-pointer items-start gap-2 rounded-md border p-2.5 text-sm ${
                    substitution === o.id ? "border-primary bg-accent" : "border-border"
                  }`}
                >
                  <input
                    type="radio"
                    name="substitution"
                    checked={substitution === o.id}
                    onChange={() => setSubstitution(o.id)}
                    className="mt-1 size-4 shrink-0 accent-primary"
                  />
                  <span>
                    <span className="font-medium">{o.label}</span>
                    <span className="block text-xs text-muted-foreground">{o.hint}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
        </div>
      )}

      {/* 4. Pagamento */}
      {step === 3 && (
        <div className="mt-3 space-y-4">
          <div>
            <p className="text-sm text-muted-foreground">
              Pagamento {fulfillment === "pickup" ? "na retirada" : "na entrega"} — nenhum valor é
              cobrado agora e o pedido só é confirmado pela loja depois da conferência.
            </p>
            {paymentMethodsQuery.isLoading ? (
              <p className="mt-2 text-sm text-muted-foreground" aria-live="polite">
                Carregando formas de pagamento da loja…
              </p>
            ) : paymentConfigFailed ? (
              <div
                role="alert"
                className="mt-2 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive"
              >
                <p>
                  Não foi possível carregar as formas de pagamento agora. Você pode combinar com a
                  loja na confirmação ou tentar de novo.
                </p>
                <button
                  type="button"
                  onClick={() => void paymentMethodsQuery.refetch()}
                  className="mt-2 min-h-11 rounded-md border border-destructive/40 px-3 font-semibold"
                >
                  Tentar de novo
                </button>
              </div>
            ) : paymentMethods.length === 0 ? (
              <p className="mt-2 rounded-md bg-accent p-3 text-sm text-accent-foreground">
                Nenhuma forma presencial está ativa agora; combine o pagamento com a loja na
                confirmação.
              </p>
            ) : (
              <div
                className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-3"
                role="radiogroup"
                aria-label={`Forma de pagamento na ${whenLabel}`}
              >
                {paymentMethods.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    role="radio"
                    aria-checked={payment === p.id}
                    onClick={() => {
                      setPaymentNotice(null);
                      setPayment(payment === p.id ? null : (p.id as PaymentMethod));
                    }}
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
            )}
            {paymentNotice && (
              <p role="alert" className="mt-2 text-xs text-destructive">
                {paymentNotice}
              </p>
            )}
            <p className="mt-1 text-[11px] text-muted-foreground">
              {payment
                ? `Você paga ${paymentLabel ?? "na forma escolhida"} na ${whenLabel}.`
                : "Sem escolha agora? Combine com a loja na confirmação."}
            </p>
          </div>
          <div>
            <CouponField />
            <p className="mt-1 text-[11px] text-muted-foreground">
              A economia do cupom é uma estimativa validada no servidor e confirmada no fechamento
              do pedido.
            </p>
            {couponBlocked && (
              <p role="alert" className="mt-1 text-xs text-destructive">
                Este cupom não vale para o pedido. Remova o cupom para continuar.
              </p>
            )}
          </div>

          {/* Fase 32: fidelidade — só cliente logado; pontos XOR recompensa. */}
          {user ? (
            <fieldset className="rounded-md border border-border p-3">
              <legend className="px-1 text-sm font-semibold">Pontos e recompensas</legend>
              <p className="text-xs text-muted-foreground">
                Saldo disponível: <strong>{loyaltyAvailable} pts</strong>. Pontos e recompensa podem
                ir juntos — o custo total é a soma dos dois. Valores abaixo são estimativas; o
                servidor confirma saldo, limite e desconto final no fechamento.
              </p>
              {loyaltyDisabled ? (
                <p className="mt-2 text-sm text-muted-foreground">
                  O resgate de pontos está pausado pela loja no momento. Você continua acumulando
                  pontos normalmente.
                </p>
              ) : (
                <>
                  <label className="mt-3 flex min-h-11 items-start gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={usePoints}
                      disabled={redeemCap < loyaltySettings.minRedeemPoints}
                      onChange={(e) => {
                        setUsePoints(e.target.checked);
                        if (e.target.checked) setPointsInput(String(redeemCap));
                      }}
                      className="mt-1 size-4 shrink-0 accent-primary"
                    />
                    <span>
                      <span className="font-medium">Usar pontos como desconto</span>
                      <span className="block text-xs text-muted-foreground">
                        {redeemCap >= loyaltySettings.minRedeemPoints
                          ? `Mínimo de ${loyaltySettings.minRedeemPoints} pts · neste pedido, até ${redeemCap} pts (${Math.round(loyaltySettings.maxRedeemShareOfOrder * 100)}% dos produtos, estimativa).`
                          : loyaltyAvailable < loyaltySettings.minRedeemPoints
                            ? `Resgate a partir de ${loyaltySettings.minRedeemPoints} pts — faltam ${loyaltySettings.minRedeemPoints - loyaltyAvailable} pts.`
                            : `Neste pedido o limite de ${Math.round(loyaltySettings.maxRedeemShareOfOrder * 100)}% dos produtos fica abaixo do mínimo de ${loyaltySettings.minRedeemPoints} pts.`}
                      </span>
                    </span>
                  </label>
                  {usePoints && (
                    <div className="mt-2 flex flex-wrap items-end gap-3 pl-6">
                      <label className="text-xs font-medium">
                        Quantos pontos?
                        <input
                          inputMode="numeric"
                          value={pointsInput}
                          onChange={(e) =>
                            setPointsInput(e.target.value.replace(/\D/g, "").slice(0, 7))
                          }
                          aria-invalid={!loyaltyPointsValid || undefined}
                          className="mt-1 h-11 w-36 rounded-md border border-input bg-background px-3 text-base outline-none focus:border-primary sm:text-sm"
                        />
                      </label>
                      <button
                        type="button"
                        onClick={() => setPointsInput(String(redeemCap))}
                        className="min-h-11 rounded-md border border-border px-3 text-xs font-semibold"
                      >
                        Usar o máximo ({redeemCap} pts)
                      </button>
                      <p className="text-xs text-muted-foreground" aria-live="polite">
                        {loyaltyPointsValid
                          ? `Estimativa: −${formatBRL(pointsValueBRL(loyaltySettings, requestedPoints))} por ${requestedPoints} pts (servidor confirma).`
                          : `Informe pelo menos ${loyaltySettings.minRedeemPoints} pts (máximo ${redeemCap} neste pedido).`}
                      </p>
                    </div>
                  )}

                  {loyaltyRewards.length > 0 && (
                    <div className="mt-4">
                      <p className="text-sm font-medium">Recompensa (opcional)</p>
                      <div className="mt-1 space-y-1.5" role="radiogroup" aria-label="Recompensa">
                        <label
                          className={`flex min-h-11 cursor-pointer items-center gap-2 rounded-md border p-2.5 text-sm ${rewardId === null ? "border-primary bg-accent" : "border-border"}`}
                        >
                          <input
                            type="radio"
                            name="loyalty-reward"
                            checked={rewardId === null}
                            onChange={() => setRewardId(null)}
                            className="size-4 shrink-0 accent-primary"
                          />
                          Nenhuma recompensa
                        </label>
                        {loyaltyRewards.map((r) => {
                          const affordable = loyaltyAvailable - requestedPoints >= r.pointsCost;
                          const belowMin =
                            r.minSubtotalCents != null && loyaltyBase * 100 < r.minSubtotalCents;
                          const estimate = rewardEstimateBRL(r, loyaltyBase, remainingDeliveryFee);
                          return (
                            <label
                              key={r.id}
                              className={`flex min-h-11 items-start gap-2 rounded-md border p-2.5 text-sm ${rewardId === r.id ? "border-primary bg-accent" : "border-border"} ${affordable && !belowMin ? "cursor-pointer" : "opacity-60"}`}
                            >
                              <input
                                type="radio"
                                name="loyalty-reward"
                                checked={rewardId === r.id}
                                disabled={!affordable || belowMin}
                                onChange={() => setRewardId(r.id)}
                                className="mt-1 size-4 shrink-0 accent-primary"
                              />
                              <span>
                                <span className="font-medium">{r.name}</span> · {r.pointsCost} pts
                                <span className="block text-xs text-muted-foreground">
                                  {r.description ? `${r.description} · ` : ""}
                                  {estimate != null
                                    ? `desconto estimado de ${formatBRL(estimate)} (servidor confirma)`
                                    : "valor do desconto confirmado pelo servidor"}
                                  {!affordable
                                    ? ` · faltam ${r.pointsCost - (loyaltyAvailable - requestedPoints)} pts (considerando os pontos escolhidos)`
                                    : belowMin
                                      ? ` · exige ${formatBRL((r.minSubtotalCents ?? 0) / 100)} em produtos após o desconto promocional`
                                      : ""}
                                </span>
                              </span>
                            </label>
                          );
                        })}
                      </div>
                      {loyaltyRequested && (
                        <p className="mt-2 text-xs font-medium" aria-live="polite">
                          Total a debitar: {loyaltyTotalPoints} pts de {loyaltyAvailable} pts
                          {loyaltyEstimate > 0
                            ? ` · desconto estimado de ${formatBRL(loyaltyEstimate)} (servidor confirma)`
                            : " · desconto confirmado pelo servidor"}
                          .
                        </p>
                      )}
                    </div>
                  )}
                </>
              )}
            </fieldset>
          ) : (
            <p className="rounded-md border border-border p-3 text-xs text-muted-foreground">
              Comprando como visitante: pontos e recompensas são só para clientes com conta.
            </p>
          )}
          {totals}
        </div>
      )}

      {/* 5. Revisão */}
      {step === 4 && (
        <div className="mt-3 space-y-3">
          {(priceNotices.length > 0 || priceChangedPending) && (
            <div
              role="alert"
              className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm"
            >
              <p className="font-semibold text-destructive">Reconfirme os preços antes de enviar</p>
              {priceAdjustment.lines.length > 0 && (
                <ul className="mt-1 space-y-0.5">
                  {priceAdjustment.lines.map((l, idx) => {
                    const item = items.find(
                      (i) =>
                        i.product.id === l.productId &&
                        (i.variantId ?? undefined) === (l.variantId ?? undefined),
                    );
                    return (
                      <li key={`${l.productId}-${l.variantId ?? ""}-${idx}`}>
                        {item?.product.name ?? "Produto"}
                        {item?.variant ? ` · ${item.variant.name}` : ""}
                        {l.qty > 1 ? ` (${l.qty}×)` : ""}:{" "}
                        <span className="line-through">
                          {formatBRL(l.expectedUnitPriceCents / 100)}
                        </span>{" "}
                        → <strong>{formatBRL(l.currentUnitPriceCents / 100)}</strong>
                        {item?.saleMode === "weight" ? " (pacote estimado)" : ""}
                      </li>
                    );
                  })}
                </ul>
              )}
              {priceNotices.length > 0 && (
                <ul className="mt-1 space-y-0.5">
                  {priceNotices.map((n) => (
                    <li key={n.id}>
                      {n.name}: <span className="line-through">{formatBRL(n.from)}</span>{" "}
                      <strong>{formatBRL(n.to)}</strong>
                    </li>
                  ))}
                </ul>
              )}
              {priceAdjustment.lines.length === 0 && priceNotices.length === 0 && (
                <p className="mt-1 text-muted-foreground">
                  O servidor avisou que um preço mudou. Confira os totais atualizados abaixo e
                  confirme para tentar de novo.
                </p>
              )}
              <p className="mt-1 text-xs text-muted-foreground">
                Subtotal atualizado: <strong>{formatBRL(adjustedSubtotal)}</strong> · total
                estimado: <strong>{formatBRL(estimatedTotal)}</strong> (desconto/pontos são
                estimativa; o servidor confirma no fechamento). Nada foi cobrado.
              </p>
              <label className="mt-2 flex min-h-11 items-start gap-2">
                <input
                  type="checkbox"
                  checked={reconfirmed && !priceChangedPending && priceNotices.length === 0}
                  onChange={(e) => {
                    if (!e.target.checked) return;
                    acknowledgePrices();
                    setPriceChangedPending(false);
                    setReconfirmed(true);
                    setFailure(null);
                  }}
                  className="mt-1 size-4 shrink-0 accent-primary"
                />
                <span>Confirmo os preços atualizados mostrados nesta revisão.</span>
              </label>
            </div>
          )}
          {unavailable.length > 0 && (
            <div className="space-y-2">
              <UnavailableItems />
              <label className="flex min-h-11 items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={confirmWithoutUnavailable}
                  onChange={(e) => setConfirmWithoutUnavailable(e.target.checked)}
                  className="mt-1 size-4 shrink-0 accent-primary"
                />
                <span>
                  Confirmo o pedido sem{" "}
                  {unavailable.length === 1 ? "o item esgotado" : "os itens esgotados"}.
                </span>
              </label>
            </div>
          )}

          {unknownStockConfirmation}
          {reviewSection(
            "Itens",
            0,
            <ul className="space-y-1">
              {items.map((i) => (
                <li
                  key={`${i.product.id}-${i.variantId ?? ""}-${i.saleMode}`}
                  className="flex justify-between gap-2"
                >
                  <span className="min-w-0 truncate text-foreground">
                    {i.saleMode === "weight"
                      ? `≈${formatGrams(i.estimatedGrams ?? 0)} de `
                      : `${i.qty}× `}
                    {i.product.name}
                    {i.variant ? ` · ${i.variant.name}` : ""}
                  </span>
                  <span className="shrink-0 font-medium text-foreground">
                    {formatBRL(displayLineTotal(i))}
                  </span>
                </li>
              ))}
            </ul>,
          )}
          {reviewSection(
            "Identificação",
            1,
            <>
              <p className="text-foreground">
                {form.name.trim() || "—"} · {form.phone.trim() || "—"}
                {user ? " (conta)" : " (visitante)"}
              </p>
              <p>
                Lembrete de recuperação:{" "}
                {recoveryConsent ? "autorizado (uma mensagem)" : "não autorizado"}
              </p>
            </>,
          )}
          {reviewSection(
            fulfillment === "pickup" ? "Retirada" : "Entrega",
            2,
            <>
              <p className="text-foreground">
                {fulfillment === "pickup"
                  ? `Retirada na loja${STORE_CONTACT.address ? ` — ${STORE_CONTACT.address}` : ""} (sem frete)`
                  : address}
              </p>
              <p>
                {date && slot
                  ? `${format(date, "dd/MM/yyyy (EEEE)", { locale: ptBR })}, das ${slot.label}`
                  : "Data/horário não escolhidos"}
              </p>
              <p>Instruções: {instructions.trim() || "nenhuma"}</p>
              <p>Se faltar item: {substitutionLabel}</p>
            </>,
          )}
          {reviewSection(
            "Pagamento e cupom",
            3,
            <>
              <p className="text-foreground">
                {paymentLabel
                  ? `${paymentLabel} na ${whenLabel} — nada cobrado agora`
                  : `A combinar com a loja na ${whenLabel} — nada cobrado agora`}
              </p>
              <p>Cupom: {couponCode ?? "nenhum"}</p>
              <p>
                Fidelidade:{" "}
                {loyaltyRequested
                  ? `${[
                      requestedPoints > 0 ? `${requestedPoints} pts` : null,
                      chosenReward
                        ? `recompensa ${chosenReward.name} (${chosenReward.pointsCost} pts)`
                        : null,
                    ]
                      .filter(Boolean)
                      .join(
                        " + ",
                      )} — total ${loyaltyTotalPoints} pts, desconto estimado${loyaltyEstimate > 0 ? ` de ${formatBRL(loyaltyEstimate)}` : ""} (servidor confirma)`
                  : "sem resgate neste pedido"}
              </p>
            </>,
          )}
          <section className="rounded-lg border border-border p-3">{totals}</section>
          <p className="text-xs text-muted-foreground">
            Ao enviar, o pedido é registrado e aguarda a confirmação da loja (estoque, horário e
            pagamento). Itens por peso entram pelo valor estimado; diferença de peso é confirmada
            com você.
          </p>
          {attempted === 4 && !stepValid[4] && (
            <p role="alert" className="animate-mm-shake text-center text-[11px] text-destructive">
              Confira os avisos acima para enviar o pedido.
            </p>
          )}
        </div>
      )}

      {/* 6. Comprovante */}
      {step === 5 && receipt && (
        <div className="mt-3 space-y-3 text-sm">
          <p className="flex items-center gap-2 rounded-md bg-accent p-3 text-accent-foreground">
            <Check className="size-5 shrink-0" aria-hidden />
            <span>
              <strong>Pedido {receipt.orderNumber} registrado</strong> — total{" "}
              {formatBRL(receipt.total)}. Ele aguarda a confirmação da loja; o pagamento é na{" "}
              {receipt.fulfillment === "pickup" ? "retirada" : "entrega"}.
            </span>
          </p>
          <dl className="space-y-1 text-muted-foreground">
            <div className="flex justify-between gap-2">
              <dt>{receipt.fulfillment === "pickup" ? "Retirada" : "Entrega"}</dt>
              <dd className="text-right text-foreground">
                {receipt.dateLabel}
                {receipt.slotLabel ? `, das ${receipt.slotLabel}` : ""}
              </dd>
            </div>
            {(receipt.loyaltyPoints != null || receipt.loyaltyDiscountCents != null) && (
              <div className="flex justify-between gap-2">
                <dt>Fidelidade</dt>
                <dd className="text-right text-foreground">
                  {receipt.loyaltyPoints != null
                    ? `${receipt.loyaltyPoints} pts resgatados`
                    : "Recompensa aplicada"}
                  {receipt.loyaltyDiscountCents != null
                    ? ` · desconto de ${formatBRL(receipt.loyaltyDiscountCents / 100)}`
                    : ""}
                </dd>
              </div>
            )}
            <div className="flex justify-between gap-2">
              <dt>Pagamento</dt>
              <dd className="text-foreground">{receipt.paymentLabel ?? "A combinar"}</dd>
            </div>
          </dl>
          {receipt.guestToken && (
            <p className="rounded-md border border-border p-3">
              Guarde seu código de acompanhamento:{" "}
              <strong className="break-all">{receipt.guestToken}</strong>{" "}
              <a
                className="font-semibold underline"
                href={`/meus-pedidos?token=${encodeURIComponent(receipt.guestToken)}`}
              >
                Acompanhar pedido
              </a>
            </p>
          )}
          <a
            href={receipt.whatsappUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="flex min-h-11 items-center justify-center rounded-lg bg-primary px-4 py-3 text-center text-sm font-semibold text-primary-foreground hover:bg-primary-dark"
          >
            Enviar resumo pelo WhatsApp
          </a>
        </div>
      )}

      {operation && (
        <div
          role={ordersBlocked ? "alert" : "status"}
          className={`mt-4 rounded-lg border p-3 text-sm ${operation.className}`}
        >
          <strong>{operation.label}.</strong> {operation.message} Seu carrinho e seus pedidos
          anteriores continuam preservados.
        </div>
      )}

      {/* Navegação entre etapas */}
      {step < 5 && (
        <div className="mt-4 flex gap-2">
          {step > 0 && (
            <button
              type="button"
              onClick={() => goTo(step - 1)}
              disabled={busy}
              className="flex min-h-11 items-center gap-1 rounded-lg border border-border px-4 py-3 text-sm font-semibold hover:bg-muted disabled:opacity-60"
            >
              <ChevronLeft className="size-4" aria-hidden /> Voltar
            </button>
          )}
          {step < 4 ? (
            <button
              type="button"
              onClick={advance}
              className="flex min-h-11 flex-1 items-center justify-center gap-1 rounded-lg bg-primary px-4 py-3 text-sm font-semibold text-primary-foreground hover:bg-primary-dark"
            >
              {returnToReview ? "Voltar à revisão" : "Continuar"}
              <ChevronRight className="size-4" aria-hidden />
            </button>
          ) : (
            <button
              type="button"
              onClick={finish}
              disabled={busy || ordersBlocked}
              aria-busy={busy}
              className="min-h-11 flex-1 rounded-lg bg-primary px-4 py-3 text-center text-sm font-semibold text-primary-foreground hover:bg-primary-dark disabled:cursor-wait disabled:opacity-70"
            >
              {ordersBlocked
                ? "Pedidos novos pausados no momento"
                : busy
                  ? "Registrando pedido…"
                  : failure
                    ? "Tentar novamente"
                    : "Enviar pedido para confirmação da loja"}
            </button>
          )}
        </div>
      )}
      {attempted === step && step < 4 && !stepValid[step] && (
        <p role="alert" className="animate-mm-shake mt-2 text-center text-[11px] text-destructive">
          {step === 0 && priceNotices.length > 0
            ? "Confirme os novos preços para continuar."
            : step === 0 && unavailable.length > 0 && !confirmWithoutUnavailable
              ? "Confirme continuar sem os itens esgotados, ou substitua/remova acima."
              : step === 0 && !unknownStockConfirmed
                ? "Confirme o estoque a confirmar para continuar."
                : step === 3 && !paymentSelectionValid
                  ? "Escolha uma forma de pagamento disponível ou combine com a loja."
                  : "Preencha os campos destacados para continuar."}
        </p>
      )}
      <CartSyncStatus className="mt-3" />
    </div>
  );
}
