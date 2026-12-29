/**
 * Fase 27 — logística: regras puras (sem banco, sem rede).
 *
 * Fonte oficial continua sendo o banco (`delivery_settings/slots/zones/
 * closures` + `place_order` revalidando capacidade/zona/feriado). Aqui
 * ficam só validações e cálculos determinísticos usados pela UI admin,
 * pela tela do entregador e pelos testes:
 *   - CEP/zona: faixa válida e SEM sobreposição entre regiões ativas
 *     (sobreposição tornaria taxa/cobertura ambíguas no place_order);
 *   - faixa de horário: janela, dias e capacidade coerentes;
 *   - ocupação real por faixa (pedidos não cancelados / capacidade);
 *   - agrupamento da fila por região (CEP) para distribuição manual;
 *   - indicadores só de dados registrados (atraso = janela agendada já
 *     encerrada sem entrega; nada de distância/tempo/GPS inventados);
 *   - link de navegação para app de mapas (só o endereço, sem rota
 *     otimizada nem estimativa — provedor de rotas é futuro).
 */
import { cepDigits, isCepValid, type DeliverySlot, type DeliveryZone } from "./delivery";

export type ZoneInput = DeliveryZone & { id?: string | undefined; active?: boolean };

/** Faixas de CEP ativas se sobrepõem? Retorna os pares conflitantes. */
export function zoneOverlaps(zones: readonly ZoneInput[]): [ZoneInput, ZoneInput][] {
  const active = zones.filter((z) => z.active !== false);
  const pairs: [ZoneInput, ZoneInput][] = [];
  for (let i = 0; i < active.length; i++) {
    for (let j = i + 1; j < active.length; j++) {
      const a = active[i]!;
      const b = active[j]!;
      if (a.cepStart <= b.cepEnd && b.cepStart <= a.cepEnd) pairs.push([a, b]);
    }
  }
  return pairs;
}

export function validateZone(zone: ZoneInput, others: readonly ZoneInput[] = []): string[] {
  const errors: string[] = [];
  if (!zone.name.trim()) errors.push("Informe o nome da região.");
  if (!isCepValid(zone.cepStart)) errors.push("CEP inicial inválido (8 números).");
  if (!isCepValid(zone.cepEnd)) errors.push("CEP final inválido (8 números).");
  if (
    isCepValid(zone.cepStart) &&
    isCepValid(zone.cepEnd) &&
    cepDigits(zone.cepStart) > cepDigits(zone.cepEnd)
  )
    errors.push("CEP inicial maior que o CEP final.");
  if (zone.feeOverride != null && (!Number.isFinite(zone.feeOverride) || zone.feeOverride < 0))
    errors.push("Taxa da região não pode ser negativa.");
  if (zone.active !== false && errors.length === 0) {
    const conflicts = zoneOverlaps([
      { ...zone, cepStart: cepDigits(zone.cepStart), cepEnd: cepDigits(zone.cepEnd) },
      ...others.filter((o) => !zone.id || o.id !== zone.id),
    ]);
    if (conflicts.length)
      errors.push(
        `Faixa de CEP sobrepõe a região ativa "${conflicts[0]![1].name}". Ajuste os intervalos ou desative uma delas.`,
      );
  }
  return errors;
}

export function validateSlot(slot: DeliverySlot & { active?: boolean }): string[] {
  const errors: string[] = [];
  if (!slot.id.trim()) errors.push("Informe o código da faixa.");
  if (!slot.label.trim()) errors.push("Informe o rótulo da faixa.");
  if (!Number.isInteger(slot.startHour) || slot.startHour < 0 || slot.startHour > 23)
    errors.push("Hora inicial deve ser inteira entre 0 e 23.");
  if (!Number.isInteger(slot.endHour) || slot.endHour < 1 || slot.endHour > 24)
    errors.push("Hora final deve ser inteira entre 1 e 24.");
  if (slot.endHour <= slot.startHour) errors.push("Hora final deve ser depois da inicial.");
  if (!Number.isInteger(slot.capacity) || slot.capacity < 0)
    errors.push("Capacidade deve ser um inteiro maior ou igual a zero.");
  if (
    !slot.weekdays.length ||
    slot.weekdays.some((d) => !Number.isInteger(d) || d < 0 || d > 6) ||
    new Set(slot.weekdays).size !== slot.weekdays.length
  )
    errors.push("Selecione dias da semana válidos, sem repetir.");
  return errors;
}

export interface SlotOccupancy {
  slotId: string;
  date: string;
  booked: number;
  capacity: number;
  remaining: number;
  full: boolean;
  occupancyPercent: number | null;
}

/**
 * Ocupação real: conta pedidos não cancelados da data/faixa.
 * Capacidade 0 = faixa fechada para novos pedidos (lotada por definição).
 */
export function slotOccupancy(
  orders: readonly { deliveryDate: string; deliverySlot: string; status: string }[],
  slots: readonly DeliverySlot[],
  date: string,
): SlotOccupancy[] {
  return slots.map((slot) => {
    const booked = orders.filter(
      (o) => o.deliveryDate === date && o.deliverySlot === slot.id && o.status !== "cancelled",
    ).length;
    const remaining = Math.max(0, slot.capacity - booked);
    return {
      slotId: slot.id,
      date,
      booked,
      capacity: slot.capacity,
      remaining,
      full: booked >= slot.capacity,
      occupancyPercent:
        slot.capacity > 0 ? Math.min(100, Math.round((booked / slot.capacity) * 100)) : null,
    };
  });
}

export interface QueueOrder {
  id: string;
  orderNumber: string;
  deliveryCep: string | null;
  deliveryDate: string;
  deliverySlot: string;
  operationalStatus: string;
  priority: string;
  assignedCourierId: string | null;
}

const PRIORITY_RANK: Record<string, number> = { high: 0, normal: 1, low: 2 };

/** Fila manual: data, faixa, prioridade, número. Sem otimização de rota. */
export function sortQueue<T extends QueueOrder>(orders: readonly T[]): T[] {
  return [...orders].sort(
    (a, b) =>
      a.deliveryDate.localeCompare(b.deliveryDate) ||
      a.deliverySlot.localeCompare(b.deliverySlot) ||
      (PRIORITY_RANK[a.priority] ?? 1) - (PRIORITY_RANK[b.priority] ?? 1) ||
      a.orderNumber.localeCompare(b.orderNumber),
  );
}

/** Agrupa por região atendida (CEP); fora de região vai para grupo próprio visível. */
export function groupQueueByZone<T extends QueueOrder>(
  orders: readonly T[],
  zones: readonly ZoneInput[],
): { zoneName: string; orders: T[] }[] {
  const groups = new Map<string, T[]>();
  for (const order of sortQueue(orders)) {
    const cep = order.deliveryCep ? cepDigits(order.deliveryCep) : "";
    const zone =
      cep.length === 8
        ? zones.find((z) => z.active !== false && cep >= z.cepStart && cep <= z.cepEnd)
        : undefined;
    const key = zone?.name ?? "Sem região identificada";
    groups.set(key, [...(groups.get(key) ?? []), order]);
  }
  return [...groups.entries()]
    .map(([zoneName, list]) => ({ zoneName, orders: list }))
    .sort((a, b) => a.zoneName.localeCompare(b.zoneName));
}

export interface LogisticsOrderFacts {
  operationalStatus: string;
  deliveryDate: string;
  slotEndHour: number | null;
  deliveredAt: string | null;
  assignedCourierId: string | null;
  failedAttempts: number;
}

export interface LogisticsIndicators {
  pending: number;
  inProgress: number;
  completed: number;
  /** Janela agendada encerrada e pedido ainda não entregue/cancelado. */
  late: number;
  failedAttempts: number;
  unassignedReady: number;
}

/**
 * Indicadores só de fatos registrados. Atraso usa o fim REAL da janela
 * agendada (data + hora final da faixa, horário local do aparelho de
 * quem consulta); sem faixa conhecida não se declara atraso.
 */
export function logisticsIndicators(
  orders: readonly LogisticsOrderFacts[],
  now = new Date(),
): LogisticsIndicators {
  let pending = 0;
  let inProgress = 0;
  let completed = 0;
  let late = 0;
  let failedAttempts = 0;
  let unassignedReady = 0;
  for (const o of orders) {
    failedAttempts += o.failedAttempts;
    if (o.operationalStatus === "delivered") completed++;
    else if (o.operationalStatus === "cancelled") continue;
    else if (o.operationalStatus === "out_for_delivery") inProgress++;
    else pending++;
    if (o.operationalStatus === "ready" && !o.assignedCourierId) unassignedReady++;
    if (
      o.operationalStatus !== "delivered" &&
      o.operationalStatus !== "cancelled" &&
      o.slotEndHour != null
    ) {
      const end = new Date(`${o.deliveryDate}T00:00:00`);
      end.setHours(o.slotEndHour, 0, 0, 0);
      if (now.getTime() > end.getTime()) late++;
    }
  }
  return { pending, inProgress, completed, late, failedAttempts, unassignedReady };
}

export interface CourierPerformance {
  courierId: string;
  assigned: number;
  delivered: number;
  failed: number;
  inProgress: number;
}

export function courierPerformance(
  assignments: readonly { courierId: string; status: string }[],
): CourierPerformance[] {
  const map = new Map<string, CourierPerformance>();
  for (const a of assignments) {
    const row = map.get(a.courierId) ?? {
      courierId: a.courierId,
      assigned: 0,
      delivered: 0,
      failed: 0,
      inProgress: 0,
    };
    row.assigned++;
    if (a.status === "delivered") row.delivered++;
    else if (a.status === "failed") row.failed++;
    else if (a.status === "out_for_delivery") row.inProgress++;
    map.set(a.courierId, row);
  }
  return [...map.values()].sort((a, b) => b.delivered - a.delivered);
}

/**
 * Link de navegação (Google Maps, busca pelo endereço). Não é rota
 * otimizada, não estima distância/tempo e não rastreia ninguém.
 */
export function mapsNavigationUrl(address: string, cep?: string | null): string | null {
  const query = [address.trim(), cep ? cepDigits(cep) : ""].filter(Boolean).join(", ");
  if (!query) return null;
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`;
}

/** Telefone só vira link quando tem DDD+número plausíveis. */
export function phoneHref(phone: string): string | null {
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 10 || digits.length > 13) return null;
  return `tel:+${digits.length <= 11 ? `55${digits}` : digits}`;
}

export const ASSIGNMENT_STATUS_LABEL: Record<string, string> = {
  assigned: "Atribuída",
  out_for_delivery: "Em entrega",
  delivered: "Entregue",
  failed: "Tentativa frustrada",
  cancelled: "Cancelada",
  reassigned: "Reatribuída",
};
