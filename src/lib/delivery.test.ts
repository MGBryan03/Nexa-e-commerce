import { describe, expect, it } from "vitest";
import {
  DEFAULT_DELIVERY,
  deliveryFee,
  findZone,
  isCepValid,
  isDateAllowed,
  isSlotAvailable,
  validateCheckout,
  type DeliveryConfig,
} from "./delivery";
import { compareWithCatalog } from "./orders";

const now = new Date(2026, 9, 16, 11, 0); // sex 16/out 11h
const cfg: DeliveryConfig = {
  ...DEFAULT_DELIVERY,
  // Região declarada no teste: o padrão não traz cobertura demonstrativa.
  zones: [{ name: "Teste", cepStart: "06000000", cepEnd: "06999999", feeOverride: null }],
  closures: [{ day: "2026-10-19", reason: "Feriado" }],
};
const slot = (id: string) => cfg.slots.find((s) => s.id === id)!;
const form = {
  name: "Ana",
  phone: "(11) 97171-4178",
  cep: "06500-000",
  address: "Rua A",
  number: "10",
  complement: "",
  district: "Centro",
};

describe("agendamento", () => {
  it("bloqueia datas passadas", () =>
    expect(isDateAllowed(new Date(2026, 9, 15), now, cfg)).toBe(false));
  it("bloqueia faixa que já começou hoje", () => {
    expect(isSlotAvailable(new Date(2026, 9, 16), slot("10-12"), now, cfg)).toBe(false);
    expect(isSlotAvailable(new Date(2026, 9, 16), slot("14-16"), now, cfg)).toBe(true);
  });
  it("bloqueia domingo (dia sem entrega)", () =>
    expect(isDateAllowed(new Date(2026, 9, 18), now, cfg)).toBe(false));
  it("bloqueia feriado cadastrado", () =>
    expect(isDateAllowed(new Date(2026, 9, 19), now, cfg)).toBe(false));
  it("exige faixa de horário", () =>
    expect(validateCheckout(form, new Date(2026, 9, 17), null, now, cfg).slot).toBeDefined());
  it("aceita pedido completo", () =>
    expect(validateCheckout(form, new Date(2026, 9, 17), "08-10", now, cfg)).toEqual({}));
});

describe("CEP e regiões", () => {
  it("padrão sem região demonstrativa: nenhum CEP atendido sem config do banco", () => {
    expect(DEFAULT_DELIVERY.zones).toEqual([]);
    expect(findZone("06500-000", DEFAULT_DELIVERY)).toBeUndefined();
  });
  it("rejeita CEP inválido", () => {
    expect(isCepValid("1234-567")).toBe(false);
    expect(isCepValid("00000-000")).toBe(false);
  });
  it("recusa CEP fora da região atendida", () => {
    expect(findZone("20040-000", cfg)).toBeUndefined();
    expect(
      validateCheckout({ ...form, cep: "20040-000" }, new Date(2026, 9, 17), "08-10", now, cfg).cep,
    ).toBe("Ainda não entregamos neste CEP.");
  });
});

describe("frete e mínimo", () => {
  it("cobra a taxa abaixo do limite e zera acima", () => {
    expect(deliveryFee(149.99, cfg)).toBe(9.9);
    expect(deliveryFee(150, cfg)).toBe(0);
  });
  it("usa taxa própria da região", () => {
    const c = {
      ...cfg,
      zones: [{ name: "Z", cepStart: "06500000", cepEnd: "06599999", feeOverride: 15 }],
    };
    expect(deliveryFee(50, c, "06500-000")).toBe(15);
  });
  it("bloqueia pedido abaixo do mínimo", () => {
    expect(
      validateCheckout(form, new Date(2026, 9, 17), "08-10", now, { ...cfg, minOrder: 40 }, 30)
        .minimum,
    ).toBeDefined();
  });
});

describe("recompra", () => {
  it("detecta alteração de preço e indisponível", () => {
    const r = compareWithCatalog(
      [
        { productId: "a", name: "A", price: 5, qty: 1 },
        { productId: "x", name: "X", price: 5, qty: 1 },
      ],
      (id) => (id === "a" ? { price: 6 } : undefined),
    );
    expect(r.map((l) => l.status)).toEqual(["price-up", "unavailable"]);
  });
});
