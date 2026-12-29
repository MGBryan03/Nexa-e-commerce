import { describe, expect, it } from "vitest";
import {
  PAYMENT_METHODS,
  STORE_COLORS,
  STORE_NAME,
  WHATSAPP_NUMBER,
  formatWhatsappDisplay,
  storeTitle,
} from "./store";

describe("branding white-label (padrão Nexxa)", () => {
  it("nome padrão, título e cores", () => {
    expect(STORE_NAME).toBe("Nexxa e-commerce");
    expect(storeTitle("Carrinho")).toBe("Carrinho | Nexxa e-commerce");
    expect(STORE_COLORS.primary).toBeTruthy();
  });
  it("mantém WhatsApp e formas de pagamento", () => {
    expect(WHATSAPP_NUMBER).toMatch(/^\d{12,13}$/);
    expect(formatWhatsappDisplay()).toContain("(11)");
    expect(PAYMENT_METHODS.map((p) => p.id)).toEqual(["pix", "card_on_delivery", "cash"]);
  });
});
