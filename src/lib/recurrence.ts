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
