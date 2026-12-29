/** Dados oficiais da loja — fonte única. Número real do WhatsApp do Mercado Matos. */
export const WHATSAPP_NUMBER = "5511971714178";

export const PAYMENT_METHODS = [
  { id: "pix", label: "Pix" },
  { id: "card_on_delivery", label: "Cartão na entrega" },
  { id: "cash", label: "Dinheiro" },
] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number]["id"];
