import { RECURRENCE } from "@/config/loyalty";

export type Frequency = (typeof RECURRENCE.frequencies)[number];
export type SubscriptionStatus = "active" | "paused" | "cancelled";
export type SubscriptionAction = "pause" | "resume" | "cancel";

export const FREQUENCY_LABEL: Record<Frequency, string> = {
  7: "A cada 7 dias",
  15: "A cada 15 dias",
  30: "A cada 30 dias",
};

export const STATUS_LABEL: Record<SubscriptionStatus, string> = {
  active: "Ativa",
  paused: "Pausada",
  cancelled: "Cancelada",
};

export const isFrequency = (n: number): n is Frequency =>
  (RECURRENCE.frequencies as readonly number[]).includes(n);

const DAY = 86_400_000;
const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());

/** Data em formato AAAA-MM-DD (local), como o banco espera. */
export const toISODate = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

export const fromISODate = (s: string) => {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(y ?? 1970, (m ?? 1) - 1, d ?? 1);
};

export function isNextDateAllowed(date: Date, now = new Date()) {
  const diff = Math.round((startOfDay(date).getTime() - startOfDay(now).getTime()) / DAY);
  return diff >= RECURRENCE.minDaysAhead && diff <= RECURRENCE.maxDaysAhead;
}

/** Próximas N datas previstas a partir da próxima compra. */
export function upcomingDates(next: Date, frequency: Frequency, count = 3) {
  return Array.from(
    { length: count },
    (_, i) => new Date(startOfDay(next).getTime() + i * frequency * DAY),
  );
}

export function validateRecurrence(
  input: { quantity: number; frequency: number; nextDate?: Date | undefined },
  now = new Date(),
) {
  const e: Partial<Record<"quantity" | "frequency" | "nextDate", string>> = {};
  if (
    !Number.isInteger(input.quantity) ||
    input.quantity < 1 ||
    input.quantity > RECURRENCE.maxQuantity
  )
    e.quantity = `Quantidade entre 1 e ${RECURRENCE.maxQuantity}.`;
  if (!isFrequency(input.frequency)) e.frequency = "Escolha 7, 15 ou 30 dias.";
  if (!input.nextDate || !isNextDateAllowed(input.nextDate, now))
    e.nextDate = `Escolha uma data entre amanhã e ${RECURRENCE.maxDaysAhead} dias.`;
  return e;
}

/** Transições permitidas — cancelada é definitivo. Mesma regra aplicada no banco. */
export function nextStatus(
  current: SubscriptionStatus,
  action: SubscriptionAction,
): SubscriptionStatus | null {
  if (current === "cancelled") return null;
  if (action === "cancel") return "cancelled";
  if (action === "pause") return current === "active" ? "paused" : null;
  if (action === "resume") return current === "paused" ? "active" : null;
  return null;
}

/**
 * Ao retomar, se a data prevista já passou (ou é hoje), avança em ciclos da frequência
 * até cair a partir de amanhã.
 */
export function rollForward(next: Date, frequency: Frequency, now = new Date()) {
  let d = startOfDay(next);
  const tomorrow = startOfDay(now).getTime() + DAY;
  while (d.getTime() < tomorrow) d = new Date(d.getTime() + frequency * DAY);
  return d;
}

/** Preço com desconto recorrente — só existe se houver regra configurada. */
export function recurringPrice(price: number) {
  const disc = RECURRENCE.discount;
  if (disc == null || disc <= 0) return null;
  return Math.round(price * (1 - disc) * 100) / 100;
}

/** Produto da recorrência pode seguir ativo? (fora do catálogo = desativado pela loja) */
export function recurrenceAvailability(p: { stock?: number | null } | undefined) {
  if (!p) return "unavailable" as const;
  if (p.stock != null && p.stock <= 0) return "out_of_stock" as const;
  return "ok" as const;
}

export type SubscriptionEventKind = "created" | "edited" | "paused" | "resumed" | "cancelled";
export const EVENT_LABEL: Record<SubscriptionEventKind, string> = {
  created: "Criada",
  edited: "Alterada",
  paused: "Pausada",
  resumed: "Retomada",
  cancelled: "Cancelada",
};

// ---------------------------------------------------------------------------
// Fase 32 — frequência customizada, próxima ocorrência e proposta.
// ---------------------------------------------------------------------------

export type FrequencyType = (typeof RECURRENCE.frequencyTypes)[number];
export type FulfillmentType = "delivery" | "pickup";

export const FREQUENCY_TYPE_LABEL: Record<FrequencyType, string> = {
  weekly: "Semanal (7 dias)",
  biweekly: "Quinzenal (15 dias)",
  monthly: "Mensal (30 dias)",
  custom: "Personalizada",
};

export const FULFILLMENT_LABEL: Record<FulfillmentType, string> = {
  delivery: "Entrega",
  pickup: "Retirada na loja",
};

const PRESET_INTERVAL: Record<Exclude<FrequencyType, "custom">, Frequency> = {
  weekly: 7,
  biweekly: 15,
  monthly: 30,
};

/** Intervalo (dias) de um tipo preset; custom exige o intervalo informado. */
export function intervalForFrequencyType(
  type: FrequencyType,
  customIntervalDays?: number | null,
): number | null {
  if (type !== "custom") return PRESET_INTERVAL[type];
  return isCustomInterval(customIntervalDays) ? customIntervalDays : null;
}

/** Tipo correspondente a um intervalo legado (7/15/30 = preset, resto custom). */
export function frequencyTypeForInterval(intervalDays: number): FrequencyType {
  if (intervalDays === 7) return "weekly";
  if (intervalDays === 15) return "biweekly";
  if (intervalDays === 30) return "monthly";
  return "custom";
}

export function isCustomInterval(n: number | null | undefined): n is number {
  return (
    typeof n === "number" &&
    Number.isInteger(n) &&
    n >= RECURRENCE.minIntervalDays &&
    n <= RECURRENCE.maxIntervalDays
  );
}

export function frequencyLabel(type: FrequencyType, intervalDays: number) {
  if (type !== "custom") return FREQUENCY_LABEL[PRESET_INTERVAL[type]];
  return intervalDays === 1 ? "Todos os dias" : `A cada ${intervalDays} dias`;
}

/** Próxima ocorrência a partir de uma data, pelo intervalo (dias). */
export function nextOccurrenceDate(from: Date, intervalDays: number) {
  return new Date(startOfDay(from).getTime() + intervalDays * DAY);
}

/**
 * Avança a próxima data por intervalos até passar de hoje — mesma regra do
 * `process_due_subscriptions` (ciclos perdidos não viram várias propostas).
 */
export function advanceNextDate(next: Date, intervalDays: number, now = new Date()) {
  let d = startOfDay(next);
  const today = startOfDay(now).getTime();
  while (d.getTime() <= today) d = new Date(d.getTime() + intervalDays * DAY);
  return d;
}

/** Validação da frequência Fase 32 (preset ou custom 1..90). */
export function validateFrequency(
  type: FrequencyType,
  customIntervalDays?: number | null,
): string | undefined {
  if (type === "custom" && !isCustomInterval(customIntervalDays))
    return `Intervalo personalizado entre ${RECURRENCE.minIntervalDays} e ${RECURRENCE.maxIntervalDays} dias.`;
  return undefined;
}

export type OccurrenceStatus =
  "proposed" | "awaiting_confirmation" | "confirmed" | "skipped" | "expired" | "cancelled";

export const OCCURRENCE_STATUS_LABEL: Record<OccurrenceStatus, string> = {
  proposed: "Proposta gerada",
  awaiting_confirmation: "Aguardando confirmação",
  confirmed: "Confirmada",
  skipped: "Pulada",
  expired: "Expirada",
  cancelled: "Cancelada",
};

export type ProposalItem = {
  product_id: string;
  variant_id: string | null;
  name: string | null;
  unit: string | null;
  sale_mode: string | null;
  quantity: number;
  estimated_grams: number | null;
  unit_price_cents: number;
  old_price_cents: number | null;
  line_total_cents: number;
  available_qty: number | null;
  problems: string[];
};

export type ProposalProblem = {
  code: string;
  product_id?: string;
  variant_id?: string | null;
  problems?: string[];
  [key: string]: unknown;
};

export type SubscriptionOccurrence = {
  id: string;
  subscription_id: string;
  user_id: string;
  occurrence_date: string;
  status: OccurrenceStatus;
  items_snapshot: ProposalItem[];
  problems: ProposalProblem[];
  subtotal_cents: number;
  savings_cents: number;
  delivery_fee_cents: number;
  total_cents: number;
  order_id: string | null;
  notified_at: string | null;
  confirmed_at: string | null;
  skipped_at: string | null;
  created_at: string;
};

export const PROPOSAL_PROBLEM_LABEL: Record<string, string> = {
  occurrence_overdue: "A data prevista já passou; confira antes de confirmar.",
  no_items: "A recorrência está sem itens.",
  item_problem: "Um item precisa de atenção.",
  product_not_found: "Produto não está mais no catálogo.",
  product_inactive: "Produto desativado pela loja.",
  variant_unavailable: "Variação indisponível.",
  weight_missing: "Peso estimado não informado para produto por peso.",
  stock_unknown: "Estoque não confirmado pela loja.",
  out_of_stock: "Estoque insuficiente para a quantidade pedida.",
  delivery_address_missing: "Endereço de entrega incompleto na recorrência.",
  delivery_zone_unavailable: "CEP fora da área de entrega atual.",
  delivery_slot_unavailable: "Faixa de horário indisponível.",
  delivery_slot_weekday: "A faixa não atende nesse dia da semana.",
  delivery_closure: "A loja não entrega nessa data (fechamento).",
  delivery_slot_full: "Faixa de horário lotada nessa data.",
  delivery_slot_lead_time: "Horário muito próximo para preparar a entrega.",
};

export function proposalProblemLabel(code: string) {
  return PROPOSAL_PROBLEM_LABEL[code] ?? "Confira este item antes de confirmar.";
}

/**
 * Problemas da proposta derivados do snapshot (espelho do que o
 * `process_due_subscriptions` grava): itens com problema, proposta vazia
 * e entrega sem endereço. Problemas de zona/faixa só o servidor conhece —
 * vêm no campo `problems` da ocorrência.
 */
export function deriveProposalProblems(input: {
  items: readonly ProposalItem[];
  fulfillmentType: FulfillmentType;
  cep?: string | null;
  deliveryAddress?: string | null;
  deliverySlot?: string | null;
}): ProposalProblem[] {
  const problems: ProposalProblem[] = [];
  if (input.items.length === 0) problems.push({ code: "no_items" });
  for (const item of input.items) {
    if (item.problems.length > 0)
      problems.push({
        code: "item_problem",
        product_id: item.product_id,
        variant_id: item.variant_id,
        problems: [...item.problems],
      });
  }
  if (
    input.fulfillmentType === "delivery" &&
    (!input.cep || !input.deliveryAddress || !input.deliverySlot)
  )
    problems.push({ code: "delivery_address_missing" });
  return problems;
}

/** Itens da proposta que podem ir ao carrinho (sem problema algum). */
export function confirmableItems(occurrence: Pick<SubscriptionOccurrence, "items_snapshot">) {
  return occurrence.items_snapshot.filter((item) => item.problems.length === 0);
}

/** Totais do snapshot em centavos, recalculados dos itens (conferência). */
export function proposalTotals(items: readonly ProposalItem[], deliveryFeeCents = 0) {
  const subtotalCents = items.reduce((sum, item) => sum + item.line_total_cents, 0);
  const savingsCents = items.reduce(
    (sum, item) =>
      sum +
      (item.old_price_cents != null && item.old_price_cents > item.unit_price_cents
        ? (item.old_price_cents - item.unit_price_cents) * item.quantity
        : 0),
    0,
  );
  return {
    subtotalCents,
    savingsCents,
    deliveryFeeCents,
    totalCents: subtotalCents + deliveryFeeCents,
  };
}
