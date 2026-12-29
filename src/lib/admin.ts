/** Regras do painel administrativo (puras, usadas no servidor e na tela). */
export const LOW_STOCK_LIMIT = 5;

export const ORDER_STATUSES = [
  "pending_confirmation",
  "confirmed",
  "preparing",
  "ready_for_delivery",
  "out_for_delivery",
  "delivered",
  "cancelled",
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const STATUS_LABEL: Record<OrderStatus, string> = {
  pending_confirmation: "Pendente",
  confirmed: "Confirmado",
  preparing: "Em preparação",
  ready_for_delivery: "Pronto p/ entrega",
  out_for_delivery: "Em entrega",
  delivered: "Entregue",
  cancelled: "Cancelado",
};

/** Espelha order_status_transition_ok do banco (que é quem decide de verdade). */
const NEXT: Record<OrderStatus, OrderStatus[]> = {
  pending_confirmation: ["confirmed", "cancelled"],
  confirmed: ["preparing", "cancelled"],
  preparing: ["ready_for_delivery", "cancelled"],
  ready_for_delivery: ["out_for_delivery", "cancelled"],
  out_for_delivery: ["delivered"],
  delivered: [],
  cancelled: [],
};

export function nextStatuses(s: string): OrderStatus[] {
  return NEXT[s as OrderStatus] ?? [];
}
