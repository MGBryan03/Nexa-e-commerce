import { PAYMENT_METHODS, type PaymentMethod } from "@/config/store";

export type OrderMessageInput = {
  orderNumber: string;
  name: string;
  phone: string;
  address: string;
  date: string;
  slot: string;
  items: { name: string; qty: number; unitPrice: number }[];
  subtotal: number;
  deliveryFee: number;
  discount: number;
  total: number;
  paymentMethod: PaymentMethod | null;
  notes?: string;
};

/** Mensagem do WhatsApp com os valores registrados pelo servidor. */
export function buildOrderMessage(o: OrderMessageInput, fmt: (v: number) => string) {
  const pay = PAYMENT_METHODS.find((p) => p.id === o.paymentMethod)?.label;
  return [
    `Olá! Acabei de registrar o pedido *${o.orderNumber}* no Mercado Matos.`,
    "",
    `Nome: ${o.name}`,
    `Telefone: ${o.phone}`,
    `Endereço: ${o.address}`,
    `Entrega: ${o.date}, ${o.slot}`,
    "",
    "Produtos:",
    ...o.items.map(
      (i) => `- ${i.qty}x ${i.name} — ${fmt(i.unitPrice)} cada (${fmt(i.unitPrice * i.qty)})`,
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
