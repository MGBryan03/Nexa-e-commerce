/**
 * Regras de entrega — puras e parametrizadas pela configuração que vem do banco
 * (taxa, pedido mínimo, regiões, faixas, dias, feriados). O servidor revalida tudo
 * ao registrar o pedido; aqui só orientamos o cliente antes do envio.
 */
export type DeliverySlot = {
  id: string;
  label: string;
  startHour: number;
  endHour: number;
  capacity: number;
  /** 0 = domingo ... 6 = sábado */
  weekdays: number[];
};

export type DeliveryZone = {
  name: string;
  cepStart: string;
  cepEnd: string;
  feeOverride: number | null;
};

export type DeliveryConfig = {
  minOrder: number;
  fee: number;
  /** null = sem frete grátis */
  freeThreshold: number | null;
  minLeadMinutes: number;
  maxDaysAhead: number;
  slots: DeliverySlot[];
  zones: DeliveryZone[];
  /** Datas sem operação, formato yyyy-mm-dd */
  closures: { day: string; reason: string }[];
  /** Fase 27 (0018): ausente = ativo, como antes da migration. */
  deliveryEnabled?: boolean;
  pickupEnabled?: boolean;
  pickupAddress?: string | null;
  pickupInstructions?: string | null;
};

/**
 * Usado apenas até a configuração do banco chegar (e nos testes).
 * Fase 27: NENHUMA região demonstrativa aqui — sem a configuração real
 * do banco, nenhum CEP é tratado como atendido (cobertura inventada
 * venderia entrega onde a loja não entrega). Faixas/taxa são só
 * orientação visual até o banco responder; o servidor revalida tudo.
 */
export const DEFAULT_DELIVERY: DeliveryConfig = {
  minOrder: 0,
  fee: 9.9,
  freeThreshold: 150,
  minLeadMinutes: 60,
  maxDaysAhead: 14,
  slots: [
    {
      id: "08-10",
      label: "08h às 10h",
      startHour: 8,
      endHour: 10,
      capacity: 8,
      weekdays: [1, 2, 3, 4, 5, 6],
    },
    {
      id: "10-12",
      label: "10h às 12h",
      startHour: 10,
      endHour: 12,
      capacity: 8,
      weekdays: [1, 2, 3, 4, 5, 6],
    },
    {
      id: "14-16",
      label: "14h às 16h",
      startHour: 14,
      endHour: 16,
      capacity: 8,
      weekdays: [1, 2, 3, 4, 5, 6],
    },
    {
      id: "19-21",
      label: "19h às 21h",
      startHour: 19,
      endHour: 21,
      capacity: 8,
      weekdays: [1, 2, 3, 4, 5, 6],
    },
  ],
  zones: [],
  closures: [],
};

export const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const pad = (n: number) => String(n).padStart(2, "0");
export const isoDay = (d: Date) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

export const cepDigits = (cep: string) => cep.replace(/\D/g, "");
export const isCepValid = (cep: string) =>
  /^\d{8}$/.test(cepDigits(cep)) && !/^(\d)\1{7}$/.test(cepDigits(cep));

export function findZone(cep: string, cfg: DeliveryConfig) {
  const d = cepDigits(cep);
  if (!isCepValid(cep)) return undefined;
  return cfg.zones.find((z) => d >= z.cepStart && d <= z.cepEnd);
}

export function closureFor(date: Date, cfg: DeliveryConfig) {
  return cfg.closures.find((c) => c.day === isoDay(date));
}

/** Faixa aberta neste dia (dia da semana, feriado, antecedência mínima). Não considera lotação. */
export function isSlotAvailable(
  date: Date,
  slot: DeliverySlot,
  now = new Date(),
  cfg = DEFAULT_DELIVERY,
) {
  if (!slot.weekdays.includes(date.getDay()) || closureFor(date, cfg)) return false;
  const start = startOfDay(date);
  start.setHours(slot.startHour);
  return start.getTime() - now.getTime() >= cfg.minLeadMinutes * 60_000;
}

export function isDateAllowed(date: Date, now = new Date(), cfg = DEFAULT_DELIVERY) {
  const day = startOfDay(date).getTime();
  const today = startOfDay(now).getTime();
  if (day < today || day > today + cfg.maxDaysAhead * 86_400_000) return false;
  return cfg.slots.some((s) => isSlotAvailable(date, s, now, cfg));
}

export function deliveryFee(subtotal: number, cfg = DEFAULT_DELIVERY, cep?: string) {
  if (subtotal === 0) return 0;
  if (cfg.freeThreshold != null && subtotal >= cfg.freeThreshold) return 0;
  const zone = cep ? findZone(cep, cfg) : undefined;
  return zone?.feeOverride ?? cfg.fee;
}

export type CheckoutForm = {
  name: string;
  phone: string;
  cep: string;
  address: string;
  number: string;
  complement: string;
  district: string;
};

export function validateCheckout(
  form: CheckoutForm,
  date: Date | undefined,
  slotId: string | null,
  now = new Date(),
  cfg = DEFAULT_DELIVERY,
  subtotal?: number,
) {
  const e: Partial<Record<keyof CheckoutForm | "date" | "slot" | "minimum", string>> = {};
  if (form.name.trim().length < 2) e.name = "Informe seu nome.";
  const digits = form.phone.replace(/\D/g, "");
  if (digits.length < 10 || digits.length > 11) e.phone = "Informe um telefone com DDD.";
  if (!isCepValid(form.cep)) e.cep = "CEP deve ter 8 números.";
  else if (!findZone(form.cep, cfg)) e.cep = "Ainda não entregamos neste CEP.";
  if (form.address.trim().length < 3) e.address = "Informe a rua.";
  if (!form.number.trim()) e.number = "Informe o número.";
  if (form.district.trim().length < 2) e.district = "Informe o bairro.";
  if (!date || !isDateAllowed(date, now, cfg)) e.date = "Escolha uma data válida.";
  const slot = cfg.slots.find((s) => s.id === slotId);
  if (!slot) e.slot = "Escolha uma faixa de horário.";
  else if (date && !isSlotAvailable(date, slot, now, cfg))
    e.slot = "Esta faixa não está disponível.";
  if (subtotal != null && subtotal < cfg.minOrder) e.minimum = "Pedido abaixo do valor mínimo.";
  return e;
}
