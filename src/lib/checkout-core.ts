/**
 * Regras puras do checkout (Fase 23) — sem React, sem rede, sem relógio
 * implícito (quem chama passa `now` quando importa). A UI renderiza a partir
 * daqui; o servidor continua revalidando preço, estoque, frete e horário ao
 * registrar o pedido — nada aqui é fonte de verdade comercial.
 *
 * Cobre: etapas, validação de visitante/autenticado, fulfillment
 * (entrega/retirada), preferência de substituição, instruções, CEP,
 * fingerprint de idempotência, detecção de mudança de preço/disponibilidade
 * exigindo reconfirmação e elegibilidade de lembrete de carrinho abandonado
 * (só com consentimento explícito e sem opt-out).
 */
import { cartLineKey, type CartItem, type CartLine, type SaleMode } from "@/lib/cart-core";

/* ------------------------------------------------------------------ */
/* CEP                                                                 */
/* ------------------------------------------------------------------ */

/** Só dígitos, sem validar (para comparar faixas). */
export const cepDigits = (cep: string) => (cep ?? "").replace(/\D/g, "");

/**
 * CEP válido: 8 dígitos (aceita "01310-100", "01310100", espaços/ponto),
 * sem letras e sem repetir o mesmo dígito 8 vezes (mesma regra de
 * `@/lib/delivery`). Não confere se o CEP existe nem se a loja entrega lá.
 */
export function isValidCep(cep: string): boolean {
  if (typeof cep !== "string" || /[^\d\s.-]/.test(cep)) return false;
  const d = cepDigits(cep);
  return /^\d{8}$/.test(d) && !/^(\d)\1{7}$/.test(d);
}

/** Dígitos do CEP válido, ou null. */
export const normalizeCep = (cep: string): string | null =>
  isValidCep(cep) ? cepDigits(cep) : null;

/** "01310100" -> "01310-100"; inválido -> null (não formata lixo). */
export function formatCep(cep: string): string | null {
  const d = normalizeCep(cep);
  return d ? `${d.slice(0, 5)}-${d.slice(5)}` : null;
}

/**
 * Formatação progressiva para o campo enquanto digita: corta em 8 dígitos e
 * põe o hífen depois do 5º. Não valida — validar é `isValidCep` no envio.
 */
export function formatCepInput(value: string): string {
  const d = cepDigits(value ?? "").slice(0, 8);
  return d.length > 5 ? `${d.slice(0, 5)}-${d.slice(5)}` : d;
}

export type CepRange = { start: string; end: string };

/** O CEP cai em alguma faixa atendida? Faixas vazias = sem restrição aqui. */
export function isCepServed(cep: string, ranges: CepRange[] | undefined): boolean {
  const d = normalizeCep(cep);
  if (!d) return false;
  if (!ranges?.length) return true;
  return ranges.some((r) => d >= cepDigits(r.start) && d <= cepDigits(r.end));
}

/* ------------------------------------------------------------------ */
/* Contato                                                             */
/* ------------------------------------------------------------------ */

export const phoneDigits = (phone: string) => (phone ?? "").replace(/\D/g, "");

/** Telefone BR com DDD: 10 ou 11 dígitos (aceita +55 na frente). */
export function isValidPhoneBr(phone: string): boolean {
  let d = phoneDigits(phone);
  if (d.length === 12 || d.length === 13) {
    if (!d.startsWith("55")) return false;
    d = d.slice(2);
  }
  return d.length === 10 || d.length === 11;
}

/** Telefone normalizado (só dígitos, sem +55) ou null. */
export function normalizePhoneBr(phone: string): string | null {
  if (!isValidPhoneBr(phone)) return null;
  const d = phoneDigits(phone);
  return d.length > 11 ? d.slice(2) : d;
}

/** Validação de e-mail pragmática (formato), não de existência. */
export const isValidEmail = (email: string) =>
  /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test((email ?? "").trim());

/* ------------------------------------------------------------------ */
/* Modelo do checkout                                                  */
/* ------------------------------------------------------------------ */

export type CheckoutStep =
  "cart" | "identification" | "fulfillment" | "preferences" | "payment" | "review";

export const CHECKOUT_STEPS: { id: CheckoutStep; label: string }[] = [
  { id: "cart", label: "Carrinho" },
  { id: "identification", label: "Identificação" },
  { id: "fulfillment", label: "Entrega ou retirada" },
  { id: "preferences", label: "Substituições e observações" },
  { id: "payment", label: "Pagamento" },
  { id: "review", label: "Revisão" },
];

export type CustomerKind = "guest" | "authenticated";

export type CheckoutCustomer = {
  kind: CustomerKind;
  /** Obrigatório só para autenticado; visitante compra sem conta. */
  userId?: string | undefined;
  name: string;
  phone: string;
  email?: string | undefined;
};

export type DeliveryAddress = {
  cep: string;
  street: string;
  number: string;
  complement?: string | undefined;
  district: string;
  city?: string | undefined;
  state?: string | undefined;
  reference?: string | undefined;
};

/**
 * Como o pedido chega ao cliente. Entrega exige endereço+CEP; retirada não
 * pede endereço (e não deve cobrar frete — quem calcula é o servidor/UI a
 * partir deste `type`). Data/faixa são opcionais aqui porque a agenda real
 * vem da configuração da loja; `requireSchedule` liga a exigência.
 */
export type Fulfillment =
  | {
      type: "delivery";
      address: DeliveryAddress;
      date?: string | undefined;
      slotId?: string | undefined;
      instructions?: string | undefined;
    }
  | {
      type: "pickup";
      pickupLocationId?: string | undefined;
      pickupLocationName?: string | undefined;
      date?: string | undefined;
      slotId?: string | undefined;
      instructions?: string | undefined;
    };

/**
 * Valores canônicos do servidor (migration 0014 / checkout.functions):
 * o core usa os MESMOS, para a UI não precisar traduzir na hora de enviar.
 */
export type SubstitutionPreference = "contact_me" | "replace_similar" | "remove_item";

export const SUBSTITUTION_PREFERENCE_LABELS: Record<SubstitutionPreference, string> = {
  replace_similar: "Pode substituir por item semelhante",
  contact_me: "Me avisem antes de substituir",
  remove_item: "Removam o item que faltar",
};

export const isSubstitutionPreference = (v: unknown): v is SubstitutionPreference =>
  v === "contact_me" || v === "replace_similar" || v === "remove_item";

/** Linha como o cliente viu ao revisar (preço vigente naquele momento). */
export type CheckoutLineSnapshot = {
  id: string;
  name?: string | undefined;
  variantId?: string | undefined;
  saleMode?: SaleMode | undefined;
  qty: number;
  unitPrice: number;
  estimatedGrams?: number | undefined;
  available: boolean;
};

export type CheckoutDraft = {
  customer: CheckoutCustomer;
  fulfillment: Fulfillment;
  items: CheckoutLineSnapshot[];
  /** Preferência geral; `substitutionByLine` sobrescreve por linha (chave: cartLineKey). */
  substitution: SubstitutionPreference;
  substitutionByLine?: Record<string, SubstitutionPreference> | undefined;
  /** Teto de aumento aceito ao substituir (%), só p/ "replace_similar". */
  substitutionMaxPriceIncreasePercent?: number | undefined;
  /** Observações do pedido (ex.: "troco para R$ 100", "portaria"). */
  instructions?: string | undefined;
  paymentMethod?: string | null | undefined;
  couponCode?: string | null | undefined;
  subtotal?: number | undefined;
  /** Consentimento p/ lembrete de abandono — nunca presumido. */
  abandonmentConsent?: boolean | undefined;
  abandonmentOptOut?: boolean | undefined;
};

export const MAX_INSTRUCTIONS_LENGTH = 500;

/** Limpa instruções: sem caracteres de controle, espaços colapsados. */
export function normalizeInstructions(
  text: string | undefined | null,
  maxLength = MAX_INSTRUCTIONS_LENGTH,
): { value: string; valid: boolean; error?: string } {
  const value = [...(text ?? "")]
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code === 0x0a || code === 0x09 || (code >= 0x20 && code !== 0x7f);
    })
    .join("")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (value.length > maxLength)
    return {
      value,
      valid: false,
      error: `Use no máximo ${maxLength} caracteres nas observações.`,
    };
  return { value, valid: true };
}

/** Preferência efetiva de uma linha (a específica vence a geral). */
export function resolveSubstitutionPreference(
  draft: Pick<CheckoutDraft, "substitution" | "substitutionByLine">,
  line: Pick<CartLine, "id" | "variantId" | "saleMode">,
): SubstitutionPreference {
  return draft.substitutionByLine?.[cartLineKey(line)] ?? draft.substitution;
}

/** Snapshot a partir dos itens reconciliados do carrinho. */
export function snapshotCheckoutLines(
  items: CartItem[],
  unavailable: CartItem[] = [],
): CheckoutLineSnapshot[] {
  const toSnap = (i: CartItem, available: boolean): CheckoutLineSnapshot => ({
    id: i.product.id,
    name: i.variant ? `${i.product.name} (${i.variant.name})` : i.product.name,
    ...(i.variantId ? { variantId: i.variantId } : {}),
    saleMode: i.saleMode,
    qty: i.qty,
    unitPrice: i.unitPrice,
    ...(i.estimatedGrams != null ? { estimatedGrams: i.estimatedGrams } : {}),
    available,
  });
  return [...items.map((i) => toSnap(i, true)), ...unavailable.map((i) => toSnap(i, false))];
}

/* ------------------------------------------------------------------ */
/* Validação por etapa                                                 */
/* ------------------------------------------------------------------ */

export type CheckoutFieldError = {
  step: CheckoutStep;
  field: string;
  code: string;
  message: string;
};

export type CheckoutValidationOptions = {
  /** Faixas de CEP atendidas (entrega). Vazio/ausente = não restringe aqui. */
  servedCepRanges?: CepRange[];
  /** Exige data+faixa no fulfillment (agenda da loja). */
  requireSchedule?: boolean;
  /** Locais de retirada válidos; se informado, a retirada precisa escolher um. */
  pickupLocationIds?: string[];
  minSubtotal?: number;
  /** Exige método de pagamento já na validação completa (padrão: sim). */
  requirePayment?: boolean;
  maxInstructionsLength?: number;
};

export type CheckoutValidation = {
  valid: boolean;
  errors: CheckoutFieldError[];
  errorsByStep: Partial<Record<CheckoutStep, CheckoutFieldError[]>>;
  completedSteps: CheckoutStep[];
  /** Primeira etapa incompleta, ou null se está tudo pronto p/ revisar/enviar. */
  nextStep: CheckoutStep | null;
  canPlaceOrder: boolean;
};

const err = (
  step: CheckoutStep,
  field: string,
  code: string,
  message: string,
): CheckoutFieldError => ({ step, field, code, message });

function validateStep(
  step: CheckoutStep,
  draft: CheckoutDraft,
  opts: CheckoutValidationOptions,
): CheckoutFieldError[] {
  const e: CheckoutFieldError[] = [];
  switch (step) {
    case "cart": {
      const available = draft.items.filter((i) => i.available);
      if (!available.length) e.push(err(step, "items", "empty_cart", "Seu carrinho está vazio."));
      if (draft.items.some((i) => !Number.isFinite(i.qty) || i.qty < 1))
        e.push(err(step, "items", "invalid_qty", "Confira as quantidades do carrinho."));
      // Item esgotado só trava se a preferência (geral ou da linha) for
      // inválida — as três canônicas dizem o que fazer com a falta.
      const stuck = draft.items.filter(
        (i) => !i.available && !isSubstitutionPreference(resolveSubstitutionPreference(draft, i)),
      );
      if (stuck.length)
        e.push(
          err(
            step,
            "items",
            "unavailable_items",
            "Alguns itens estão esgotados. Remova-os ou escolha como lidar com a falta.",
          ),
        );
      if (opts.minSubtotal != null && draft.subtotal != null && draft.subtotal < opts.minSubtotal)
        e.push(err(step, "subtotal", "below_minimum", "Pedido abaixo do valor mínimo."));
      break;
    }
    case "identification": {
      const c = draft.customer;
      if (c.kind === "authenticated" && !c.userId?.trim())
        e.push(err(step, "userId", "missing_user", "Entre na sua conta para continuar."));
      // Visitante não precisa de conta nem e-mail: nome + telefone bastam.
      if (c.name.trim().length < 2) e.push(err(step, "name", "invalid_name", "Informe seu nome."));
      if (!isValidPhoneBr(c.phone))
        e.push(err(step, "phone", "invalid_phone", "Informe um telefone com DDD."));
      if (c.email?.trim() && !isValidEmail(c.email))
        e.push(err(step, "email", "invalid_email", "Confira o e-mail informado."));
      break;
    }
    case "fulfillment": {
      const f = draft.fulfillment;
      if (f.type === "delivery") {
        const a = f.address;
        if (!isValidCep(a.cep)) e.push(err(step, "cep", "invalid_cep", "CEP deve ter 8 números."));
        else if (!isCepServed(a.cep, opts.servedCepRanges))
          e.push(err(step, "cep", "out_of_area", "Ainda não entregamos neste CEP."));
        if (a.street.trim().length < 3)
          e.push(err(step, "street", "invalid_street", "Informe a rua."));
        if (!a.number.trim()) e.push(err(step, "number", "invalid_number", "Informe o número."));
        if (a.district.trim().length < 2)
          e.push(err(step, "district", "invalid_district", "Informe o bairro."));
        if (a.state?.trim() && !/^[A-Za-z]{2}$/.test(a.state.trim()))
          e.push(err(step, "state", "invalid_state", "Informe a UF com 2 letras."));
      } else {
        if (
          opts.pickupLocationIds?.length &&
          (!f.pickupLocationId || !opts.pickupLocationIds.includes(f.pickupLocationId))
        )
          e.push(err(step, "pickupLocationId", "invalid_pickup", "Escolha o local de retirada."));
      }
      if (opts.requireSchedule) {
        if (!f.date?.trim()) e.push(err(step, "date", "missing_date", "Escolha uma data."));
        if (!f.slotId?.trim())
          e.push(err(step, "slotId", "missing_slot", "Escolha uma faixa de horário."));
      }
      const fi = normalizeInstructions(f.instructions, opts.maxInstructionsLength);
      if (!fi.valid) e.push(err(step, "instructions", "instructions_too_long", fi.error ?? ""));
      break;
    }
    case "preferences": {
      if (!isSubstitutionPreference(draft.substitution))
        e.push(
          err(
            step,
            "substitution",
            "invalid_substitution",
            "Escolha o que fazer se faltar um item.",
          ),
        );
      for (const [key, pref] of Object.entries(draft.substitutionByLine ?? {})) {
        if (!isSubstitutionPreference(pref))
          e.push(
            err(
              step,
              `substitutionByLine.${key}`,
              "invalid_substitution",
              "Preferência de substituição inválida.",
            ),
          );
      }
      const max = draft.substitutionMaxPriceIncreasePercent;
      if (max != null && (!Number.isFinite(max) || max < 0 || max > 100))
        e.push(
          err(
            step,
            "substitutionMaxPriceIncreasePercent",
            "invalid_substitution_limit",
            "O limite de aumento na substituição deve ficar entre 0% e 100%.",
          ),
        );
      const ins = normalizeInstructions(draft.instructions, opts.maxInstructionsLength);
      if (!ins.valid) e.push(err(step, "instructions", "instructions_too_long", ins.error ?? ""));
      break;
    }
    case "payment": {
      if (opts.requirePayment !== false && !draft.paymentMethod?.trim())
        e.push(err(step, "paymentMethod", "missing_payment", "Escolha a forma de pagamento."));
      break;
    }
    case "review": {
      // Revisão não tem campo próprio: completa quando as anteriores estão.
      break;
    }
  }
  return e;
}

/** Erros de uma etapa só (para avançar/voltar sem travar o resto). */
export const validateCheckoutStep = (
  step: CheckoutStep,
  draft: CheckoutDraft,
  opts: CheckoutValidationOptions = {},
): CheckoutFieldError[] =>
  step === "review"
    ? CHECKOUT_STEPS.filter((s) => s.id !== "review").flatMap((s) =>
        validateStep(s.id, draft, opts),
      )
    : validateStep(step, draft, opts);

export function validateCheckoutDraft(
  draft: CheckoutDraft,
  opts: CheckoutValidationOptions = {},
): CheckoutValidation {
  const errorsByStep: Partial<Record<CheckoutStep, CheckoutFieldError[]>> = {};
  const errors: CheckoutFieldError[] = [];
  for (const { id } of CHECKOUT_STEPS) {
    if (id === "review") continue;
    const stepErrors = validateStep(id, draft, opts);
    if (stepErrors.length) {
      errorsByStep[id] = stepErrors;
      errors.push(...stepErrors);
    }
  }
  const completedSteps = CHECKOUT_STEPS.map((s) => s.id).filter(
    (id) => id !== "review" && !errorsByStep[id]?.length,
  );
  const nextStep =
    CHECKOUT_STEPS.map((s) => s.id).find((id) => id !== "review" && errorsByStep[id]?.length) ??
    null;
  const valid = errors.length === 0;
  if (valid) completedSteps.push("review");
  return { valid, errors, errorsByStep, completedSteps, nextStep, canPlaceOrder: valid };
}

/** Dá para sair desta etapa para a próxima? */
export const canAdvanceFromStep = (
  step: CheckoutStep,
  draft: CheckoutDraft,
  opts: CheckoutValidationOptions = {},
) => validateCheckoutStep(step, draft, opts).length === 0;

export function checkoutProgress(
  draft: CheckoutDraft,
  opts: CheckoutValidationOptions = {},
): { completedSteps: CheckoutStep[]; currentStep: CheckoutStep; percent: number } {
  const v = validateCheckoutDraft(draft, opts);
  const currentStep = v.nextStep ?? "review";
  return {
    completedSteps: v.completedSteps,
    currentStep,
    percent: Math.round((v.completedSteps.length / CHECKOUT_STEPS.length) * 100),
  };
}

/* ------------------------------------------------------------------ */
/* Fingerprint de idempotência                                         */
/* ------------------------------------------------------------------ */

const normKeyText = (v: string | undefined | null) =>
  (v ?? "").trim().replace(/\s+/g, " ").toLowerCase();
const cents = (v: number) => Math.round(v * 100);

/**
 * Forma canônica do pedido: mesma compra => mesmo objeto, independente da
 * ordem dos itens, de espaços/caixa no texto e da formatação de CEP/telefone.
 * Consentimento de abandono e timestamps ficam FORA de propósito: mudar o
 * consentimento não é um pedido novo.
 */
export function canonicalCheckoutPayload(draft: CheckoutDraft) {
  const f = draft.fulfillment;
  return {
    v: 1,
    customer: {
      kind: draft.customer.kind,
      userId: draft.customer.userId?.trim() ?? "",
      name: normKeyText(draft.customer.name),
      phone: normalizePhoneBr(draft.customer.phone) ?? phoneDigits(draft.customer.phone),
      email: normKeyText(draft.customer.email),
    },
    fulfillment:
      f.type === "delivery"
        ? {
            type: f.type,
            cep: cepDigits(f.address.cep),
            street: normKeyText(f.address.street),
            number: normKeyText(f.address.number),
            complement: normKeyText(f.address.complement),
            district: normKeyText(f.address.district),
            city: normKeyText(f.address.city),
            state: normKeyText(f.address.state),
            reference: normKeyText(f.address.reference),
            date: f.date ?? "",
            slotId: f.slotId ?? "",
            instructions: normKeyText(normalizeInstructions(f.instructions).value),
          }
        : {
            type: f.type,
            pickupLocationId: f.pickupLocationId ?? "",
            pickupLocationName: normKeyText(f.pickupLocationName),
            date: f.date ?? "",
            slotId: f.slotId ?? "",
            instructions: normKeyText(normalizeInstructions(f.instructions).value),
          },
    items: [...draft.items]
      .map((i) => ({
        key: cartLineKey(i),
        qty: i.qty,
        unitPriceCents: cents(i.unitPrice),
        estimatedGrams: i.estimatedGrams ?? 0,
        available: i.available,
      }))
      .sort((a, b) => a.key.localeCompare(b.key)),
    substitution: draft.substitution,
    substitutionByLine: Object.entries(draft.substitutionByLine ?? {}).sort(([a], [b]) =>
      a.localeCompare(b),
    ),
    substitutionMaxPriceIncreasePercent: draft.substitutionMaxPriceIncreasePercent ?? null,
    instructions: normKeyText(normalizeInstructions(draft.instructions).value),
    paymentMethod: normKeyText(draft.paymentMethod),
    couponCode: (draft.couponCode ?? "").trim().toUpperCase(),
    subtotalCents: draft.subtotal != null ? cents(draft.subtotal) : null,
  };
}

/**
 * Fingerprint determinístico (FNV-1a 64 bits sobre a forma canônica).
 * Serve para detectar "o pedido mudou?" e reaproveitar a chave de
 * idempotência em clique repetido/retry — NÃO é assinatura nem prova de
 * nada; a deduplicação de verdade é do servidor, pela chave.
 */
export function checkoutFingerprint(draft: CheckoutDraft): string {
  const text = JSON.stringify(canonicalCheckoutPayload(draft));
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  for (let i = 0; i < text.length; i++) {
    hash ^= BigInt(text.charCodeAt(i));
    hash = (hash * prime) & 0xffffffffffffffffn;
  }
  return `ck1_${hash.toString(16).padStart(16, "0")}`;
}

/**
 * Reaproveita a chave anterior se o fingerprint não mudou (duplo clique,
 * retry de rede, recarregar a página); qualquer mudança gera chave nova.
 * `createKey` é injetado (ex.: crypto.randomUUID) para manter a função pura.
 */
export function resolveIdempotencyKey(
  previous: { fingerprint: string; key: string } | null | undefined,
  draft: CheckoutDraft,
  createKey: () => string,
): { key: string; fingerprint: string; reused: boolean } {
  const fingerprint = checkoutFingerprint(draft);
  if (previous && previous.fingerprint === fingerprint && previous.key)
    return { key: previous.key, fingerprint, reused: true };
  return { key: createKey(), fingerprint, reused: false };
}

/* ------------------------------------------------------------------ */
/* Mudança de preço/disponibilidade -> reconfirmação                   */
/* ------------------------------------------------------------------ */

export type CheckoutChangeKind =
  | "price_increased"
  | "price_decreased"
  | "unavailable"
  | "available_again"
  | "quantity_capped"
  | "removed"
  | "added";

export type CheckoutChange = {
  /** Identidade estável da mudança (para registrar o "vi e confirmo"). */
  id: string;
  kind: CheckoutChangeKind;
  key: string;
  productId: string;
  variantId?: string | undefined;
  name?: string | undefined;
  from?: number | undefined;
  to?: number | undefined;
  /** Bloqueante = não dá para enviar sem resolver (esgotou/sumiu). */
  blocking: boolean;
  message: string;
};

export type CheckoutChangeReport = {
  changes: CheckoutChange[];
  /** Qualquer mudança de preço/disponibilidade/quantidade pede reconfirmação. */
  requiresReconfirmation: boolean;
  hasBlockingChange: boolean;
};

/**
 * Compara o que o cliente viu (`previous`) com o catálogo de agora
 * (`currentAvailable` + `currentUnavailable`). Preço diferente em 1 centavo
 * já conta — para mais OU para menos, o cliente confirma o total novo.
 */
export function detectCheckoutChanges(
  previous: CheckoutLineSnapshot[],
  currentAvailable: CheckoutLineSnapshot[],
  currentUnavailable: CheckoutLineSnapshot[] = [],
): CheckoutChangeReport {
  const current = new Map<string, CheckoutLineSnapshot>();
  for (const i of currentAvailable) current.set(cartLineKey(i), { ...i, available: true });
  for (const i of currentUnavailable) current.set(cartLineKey(i), { ...i, available: false });
  const seen = new Set<string>();
  const changes: CheckoutChange[] = [];
  const push = (c: CheckoutChange) => changes.push(c);

  for (const prev of previous) {
    const key = cartLineKey(prev);
    seen.add(key);
    const cur = current.get(key);
    const base = {
      key,
      productId: prev.id,
      ...(prev.variantId ? { variantId: prev.variantId } : {}),
      ...((prev.name ?? cur?.name) ? { name: prev.name ?? cur?.name } : {}),
    };
    if (!cur) {
      push({
        ...base,
        id: `removed:${key}`,
        kind: "removed",
        blocking: true,
        message: `${base.name ?? "Um item"} saiu do catálogo.`,
      });
      continue;
    }
    if (prev.available && !cur.available) {
      push({
        ...base,
        id: `unavailable:${key}`,
        kind: "unavailable",
        blocking: true,
        message: `${base.name ?? "Um item"} esgotou.`,
      });
      continue;
    }
    if (!prev.available && cur.available)
      push({
        ...base,
        id: `available_again:${key}`,
        kind: "available_again",
        blocking: false,
        message: `${base.name ?? "Um item"} voltou ao estoque.`,
      });
    if (cents(prev.unitPrice) !== cents(cur.unitPrice)) {
      const up = cur.unitPrice > prev.unitPrice;
      push({
        ...base,
        id: `price:${key}:${cents(prev.unitPrice)}>${cents(cur.unitPrice)}`,
        kind: up ? "price_increased" : "price_decreased",
        from: prev.unitPrice,
        to: cur.unitPrice,
        blocking: false,
        message: up
          ? `O preço de ${base.name ?? "um item"} subiu.`
          : `O preço de ${base.name ?? "um item"} baixou.`,
      });
    }
    if (cur.available && cur.qty < prev.qty)
      push({
        ...base,
        id: `quantity_capped:${key}:${prev.qty}>${cur.qty}`,
        kind: "quantity_capped",
        from: prev.qty,
        to: cur.qty,
        blocking: false,
        message: `Só restam ${cur.qty} de ${base.name ?? "um item"}.`,
      });
  }
  for (const [key, cur] of current) {
    if (seen.has(key) || !cur.available) continue;
    changes.push({
      id: `added:${key}`,
      kind: "added",
      key,
      productId: cur.id,
      ...(cur.variantId ? { variantId: cur.variantId } : {}),
      ...(cur.name ? { name: cur.name } : {}),
      blocking: false,
      message: `${cur.name ?? "Um item"} entrou no pedido.`,
    });
  }
  return {
    changes,
    requiresReconfirmation: changes.length > 0,
    hasBlockingChange: changes.some((c) => c.blocking),
  };
}

/**
 * Ainda precisa reconfirmar? Só deixa de precisar quando TODAS as mudanças
 * atuais foram reconhecidas pelo cliente (pelos ids). Mudança nova — mesmo
 * item, preço diferente de novo — volta a exigir confirmação.
 */
export function isReconfirmationRequired(
  report: CheckoutChangeReport,
  acknowledgedChangeIds: Iterable<string> = [],
): boolean {
  if (!report.changes.length) return false;
  const ack = new Set(acknowledgedChangeIds);
  return report.changes.some((c) => !ack.has(c.id));
}

/* ------------------------------------------------------------------ */
/* Carrinho abandonado (consentimento/opt-out)                         */
/* ------------------------------------------------------------------ */

export type AbandonmentBlockReason =
  | "empty_cart"
  | "order_placed"
  | "no_consent"
  | "opted_out"
  | "no_contact"
  | "not_idle_yet"
  | "cooldown"
  | "max_reminders_reached";

export const ABANDONMENT_BLOCK_MESSAGES: Record<AbandonmentBlockReason, string> = {
  empty_cart: "Carrinho vazio não gera lembrete.",
  order_placed: "O pedido já foi feito.",
  no_consent: "Sem consentimento explícito, nenhum lembrete é enviado.",
  opted_out: "O cliente pediu para não receber lembretes.",
  no_contact: "Sem e-mail ou telefone válido para lembrar.",
  not_idle_yet: "O cliente ainda pode estar comprando.",
  cooldown: "Lembrete recente demais; aguardar o intervalo.",
  max_reminders_reached: "Limite de lembretes atingido.",
};

export type AbandonmentInput = {
  itemCount: number;
  /** Última atividade no carrinho/checkout. */
  lastActivityAt: Date | number | string;
  now?: Date | number;
  /** Consentimento explícito p/ lembrete (nunca presumido de compra anterior). */
  consent: boolean;
  consentAt?: Date | number | string | undefined;
  /** Opt-out vence o consentimento, mesmo que `consent` continue true. */
  optedOut?: boolean | undefined;
  optedOutAt?: Date | number | string | undefined;
  email?: string | undefined;
  phone?: string | undefined;
  orderPlaced?: boolean | undefined;
  remindersSent?: number | undefined;
  lastReminderAt?: Date | number | string | undefined;
  /** Inatividade mínima antes do 1º lembrete (padrão 60 min). */
  minIdleMinutes?: number | undefined;
  /** Intervalo mínimo entre lembretes (padrão 24 h). */
  cooldownHours?: number | undefined;
  /** Teto de lembretes por carrinho (padrão 2). */
  maxReminders?: number | undefined;
};

export type AbandonmentEligibility = {
  eligible: boolean;
  reasons: AbandonmentBlockReason[];
  /** Quando o bloqueio temporal (idle/cooldown) libera, se for só isso. */
  nextEligibleAt: string | null;
  channel: "email" | "phone" | null;
};

const toTime = (v: Date | number | string | undefined): number | null => {
  if (v == null) return null;
  const t = v instanceof Date ? v.getTime() : typeof v === "number" ? v : Date.parse(v);
  return Number.isFinite(t) ? t : null;
};

/**
 * Elegibilidade do lembrete de abandono. Regras duras: consentimento
 * explícito, opt-out sempre vence (inclusive opt-out posterior ao
 * consentimento), canal de contato válido, inatividade mínima, cooldown e
 * teto de lembretes. Visitante sem contato/consentimento nunca é elegível.
 */
export function abandonmentEligibility(input: AbandonmentInput): AbandonmentEligibility {
  const reasons: AbandonmentBlockReason[] = [];
  const now = toTime(input.now ?? new Date()) ?? Date.now();
  const lastActivity = toTime(input.lastActivityAt);
  const minIdleMs = Math.max(0, input.minIdleMinutes ?? 60) * 60_000;
  const cooldownMs = Math.max(0, input.cooldownHours ?? 24) * 3_600_000;
  const maxReminders = Math.max(0, Math.floor(input.maxReminders ?? 2));
  let nextEligibleAt: number | null = null;

  if (!Number.isFinite(input.itemCount) || input.itemCount < 1) reasons.push("empty_cart");
  if (input.orderPlaced) reasons.push("order_placed");

  const consentAt = toTime(input.consentAt);
  const optedOutAt = toTime(input.optedOutAt);
  const optedOut =
    input.optedOut === true ||
    (optedOutAt != null && (consentAt == null || optedOutAt >= consentAt));
  if (optedOut) reasons.push("opted_out");
  else if (!input.consent) reasons.push("no_consent");

  const channel: AbandonmentEligibility["channel"] =
    input.email && isValidEmail(input.email)
      ? "email"
      : input.phone && isValidPhoneBr(input.phone)
        ? "phone"
        : null;
  if (!channel) reasons.push("no_contact");

  if (lastActivity == null || now - lastActivity < minIdleMs) {
    reasons.push("not_idle_yet");
    if (lastActivity != null) nextEligibleAt = lastActivity + minIdleMs;
  }
  const remindersSent = Math.max(0, Math.floor(input.remindersSent ?? 0));
  if (remindersSent >= maxReminders) reasons.push("max_reminders_reached");
  const lastReminder = toTime(input.lastReminderAt);
  if (lastReminder != null && now - lastReminder < cooldownMs) {
    reasons.push("cooldown");
    const at = lastReminder + cooldownMs;
    nextEligibleAt = nextEligibleAt == null ? at : Math.max(nextEligibleAt, at);
  }

  const onlyTemporal = reasons.every((r) => r === "not_idle_yet" || r === "cooldown");
  return {
    eligible: reasons.length === 0,
    reasons,
    nextEligibleAt:
      reasons.length && onlyTemporal && nextEligibleAt != null
        ? new Date(nextEligibleAt).toISOString()
        : null,
    channel,
  };
}

/** Atalho booleano de `abandonmentEligibility`. */
export const isAbandonmentReminderEligible = (input: AbandonmentInput) =>
  abandonmentEligibility(input).eligible;

/* ------------------------------------------------------------------ */
/* price_changed do servidor: expected -> current por linha            */
/* ------------------------------------------------------------------ */

/** Problem de preço devolvido pelo placeOrder (centavos, por unidade/pacote). */
export type ServerPriceChange = {
  productId: string;
  variantId?: string | undefined;
  expectedUnitPriceCents: number;
  currentUnitPriceCents: number;
};

/** Extrai só os problems `price_changed` bem-formados da resposta do servidor. */
export function serverPriceChanges(
  problems:
    | readonly {
        product_id: string;
        variant_id?: string | undefined;
        reason: string;
        expected_unit_price_cents?: number | undefined;
        current_unit_price_cents?: number | undefined;
      }[]
    | null
    | undefined,
): ServerPriceChange[] {
  const out: ServerPriceChange[] = [];
  for (const p of problems ?? []) {
    if (p.reason !== "price_changed") continue;
    if (
      typeof p.expected_unit_price_cents !== "number" ||
      typeof p.current_unit_price_cents !== "number" ||
      !Number.isFinite(p.expected_unit_price_cents) ||
      !Number.isFinite(p.current_unit_price_cents)
    )
      continue;
    out.push({
      productId: p.product_id,
      ...(p.variant_id ? { variantId: p.variant_id } : {}),
      expectedUnitPriceCents: Math.round(p.expected_unit_price_cents),
      currentUnitPriceCents: Math.round(p.current_unit_price_cents),
    });
  }
  return out;
}

export type PriceChangeLine = ServerPriceChange & {
  /** Unidades cobradas na linha (peso = 1 pacote). */
  qty: number;
  /** Delta da linha em centavos: (current - expected) * qty. */
  deltaCents: number;
};

/**
 * Casa os problems do servidor com as linhas atuais do carrinho e calcula o
 * ajuste do subtotal. Problem de linha que saiu do carrinho é ignorado (não
 * ajusta total de item que não está mais no pedido); linha repetida conta uma
 * vez por problem, como o servidor precificou.
 */
export function priceChangeAdjustment(
  changes: readonly ServerPriceChange[],
  lines: readonly {
    productId: string;
    variantId?: string | undefined;
    qty: number;
    saleMode?: string | undefined;
  }[],
): { lines: PriceChangeLine[]; deltaCents: number } {
  const out: PriceChangeLine[] = [];
  let deltaCents = 0;
  for (const change of changes) {
    const line = lines.find(
      (l) => l.productId === change.productId && (l.variantId ?? undefined) === change.variantId,
    );
    if (!line) continue;
    const qty = line.saleMode === "weight" ? 1 : Math.max(0, Math.floor(line.qty));
    if (qty === 0) continue;
    const delta = (change.currentUnitPriceCents - change.expectedUnitPriceCents) * qty;
    deltaCents += delta;
    out.push({ ...change, qty, deltaCents: delta });
  }
  return { lines: out, deltaCents };
}
