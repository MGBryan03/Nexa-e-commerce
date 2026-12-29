import { PAYMENT_METHODS, type PaymentMethod, STORE_NAME } from "@/config/store";

export type OrderMessageInput = {
  orderNumber: string;
  name: string;
  phone: string;
  address: string;
  date: string;
  slot: string;
  items: { name: string; qty: number; unitPrice: number; detail?: string }[];
  subtotal: number;
  deliveryFee: number;
  discount: number;
  total: number;
  paymentMethod: PaymentMethod | null;
  notes?: string;
  fulfillmentType?: "delivery" | "pickup";
};

/** Mensagem do WhatsApp com os valores registrados pelo servidor. */
export function buildOrderMessage(o: OrderMessageInput, fmt: (v: number) => string) {
  const pay = PAYMENT_METHODS.find((p) => p.id === o.paymentMethod)?.label;
  return [
    `Olá! Acabei de registrar o pedido *${o.orderNumber}* na loja ${STORE_NAME}.`,
    "",
    `Nome: ${o.name}`,
    `Telefone: ${o.phone}`,
    ...(o.fulfillmentType === "pickup"
      ? ["Retirada na loja pelo cliente"]
      : [`Endereço: ${o.address}`]),
    `${o.fulfillmentType === "pickup" ? "Retirada" : "Entrega"}: ${o.date}, ${o.slot}`,
    "",
    "Produtos:",
    ...o.items.map((i) =>
      i.detail
        ? `- ${i.name} (${i.detail}) — ${fmt(i.unitPrice * i.qty)}`
        : `- ${i.qty}x ${i.name} — ${fmt(i.unitPrice)} cada (${fmt(i.unitPrice * i.qty)})`,
    ),
    "",
    `Subtotal: ${fmt(o.subtotal)}`,
    `Frete: ${o.deliveryFee === 0 ? "Grátis" : fmt(o.deliveryFee)}`,
    `Descontos: ${o.discount > 0 ? `- ${fmt(o.discount)}` : fmt(0)}`,
    `Total: ${fmt(o.total)}`,
    ...(pay ? [`Pagamento: ${pay}`] : []),
    ...(o.notes ? [`Observações: ${o.notes}`] : []),
    "",
    "Aguardo a confirmação da loja. Obrigado!",
  ].join("\n");
}
