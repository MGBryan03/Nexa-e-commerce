import { describe, expect, it } from "vitest";
import {
  PAYMENT_METHODS,
  STORE_COLORS,
  STORE_NAME,
  WHATSAPP_NUMBER,
  formatWhatsappDisplay,
  storeTitle,
} from "./store";

describe("identidade Mercado Matos (loja única)", () => {
  it("nome padrão, título e cores", () => {
    expect(STORE_NAME).toBe("Mercado Matos");
    expect(storeTitle("Carrinho")).toBe("Carrinho | Mercado Matos");
    expect(STORE_COLORS.primary).toBe("#e00202");
  });
  it("mantém WhatsApp e formas de pagamento", () => {
    expect(WHATSAPP_NUMBER).toMatch(/^\d{12,13}$/);
    expect(formatWhatsappDisplay()).toContain("(11)");
    expect(PAYMENT_METHODS.map((p) => p.id)).toEqual(["pix", "card_on_delivery", "cash"]);
  });
});
