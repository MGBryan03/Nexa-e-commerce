import { PAYMENT_METHODS, type PaymentMethod, STORE_NAME } from "@/config/store";

export interface RecordedOrderMessageItem {
  name: string;
  qty: number;
  unitPrice: number;
  /** Subtotal gravado da linha; quando presente, manda sobre qty × unitPrice. */
  subtotal?: number | undefined;
  variantName?: string | null | undefined;
  saleMode?: string | null | undefined;
  estimatedGrams?: number | null | undefined;
  productUnit?: string | null | undefined;
  detail?: string | undefined;
}

export type OrderMessageInput = {
  orderNumber: string;
  name: string;
  phone: string;
  address: string;
  date: string;
  slot: string;
  items: RecordedOrderMessageItem[];
  subtotal: number;
  deliveryFee: number;
  discount: number;
  total: number;
  paymentMethod: PaymentMethod | null;
  /** Rótulo vindo da configuração do banco; vence o rótulo estático legado. */
  paymentLabel?: string | null | undefined;
  couponCode?: string | null | undefined;
  notes?: string;
  fulfillmentType?: "delivery" | "pickup";
};

function formatGrams(grams: number): string {
  if (grams >= 1000) {
    const kg = grams / 1000;
    return `${kg.toLocaleString("pt-BR", { maximumFractionDigits: 3 })} kg`;
  }
  return `${grams.toLocaleString("pt-BR")} g`;
}

/**
 * Detalhe da linha a partir do snapshot gravado (`order_items`), nunca do
 * carrinho: variação, peso estimado total e preço/kg derivado do subtotal
 * gravado. Peso continua estimado até a separação.
 */
export function recordedItemDetail(
  item: RecordedOrderMessageItem,
  fmt: (v: number) => string,
): string | undefined {
  if (item.detail) return item.detail;
  const parts: string[] = [];
  if (item.variantName) parts.push(item.variantName);
  if (item.saleMode === "weight" && item.estimatedGrams && item.estimatedGrams > 0) {
    const totalGrams = item.estimatedGrams * Math.max(1, item.qty);
    const lineSubtotal = item.subtotal ?? item.unitPrice * item.qty;
    const pricePerKg = totalGrams > 0 ? lineSubtotal / (totalGrams / 1000) : 0;
    parts.push(
      `≈${formatGrams(totalGrams)} estimadas${pricePerKg > 0 ? `, ${fmt(pricePerKg)}/kg` : ""} — valor final pelo peso separado`,
    );
  }
  return parts.length ? parts.join(" · ") : undefined;
}

/** Mensagem do WhatsApp com os valores registrados pelo servidor. */
export function buildOrderMessage(o: OrderMessageInput, fmt: (v: number) => string) {
  const pay = o.paymentLabel ?? PAYMENT_METHODS.find((p) => p.id === o.paymentMethod)?.label;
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
    ...o.items.map((i) => {
      const detail = recordedItemDetail(i, fmt);
      const lineTotal = i.subtotal ?? i.unitPrice * i.qty;
      return detail
        ? `- ${i.saleMode === "weight" ? "" : `${i.qty}x `}${i.name} (${detail}) — ${fmt(lineTotal)}`
        : `- ${i.qty}x ${i.name} — ${fmt(i.unitPrice)} cada (${fmt(lineTotal)})`;
    }),
    "",
    `Subtotal: ${fmt(o.subtotal)}`,
    `Frete: ${o.deliveryFee === 0 ? "Grátis" : fmt(o.deliveryFee)}`,
    `Descontos: ${o.discount > 0 ? `- ${fmt(o.discount)}` : fmt(0)}`,
    ...(o.couponCode ? [`Cupom: ${o.couponCode}`] : []),
    `Total: ${fmt(o.total)}`,
    ...(pay ? [`Pagamento: ${pay}`] : []),
    ...(o.notes ? [`Observações: ${o.notes}`] : []),
    "",
    "Aguardo a confirmação da loja. Obrigado!",
  ].join("\n");
}
