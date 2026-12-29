import { describe, expect, it } from "vitest";
import {
  assignDeliverySchema,
  confirmDeliverySchema,
  courierSchema,
  deliverySlotSchema,
  deliveryZoneSchema,
} from "./logistics-schemas";

const uuid = "00000000-0000-4000-8000-000000000001";

describe("schemas logística", () => {
  it("zona normaliza CEP e rejeita invertido/inválido", () => {
    expect(
      deliveryZoneSchema.parse({
        name: "Centro",
        cepStart: "06500-000",
        cepEnd: "06599-999",
        feeOverride: null,
        active: true,
      }).cepStart,
    ).toBe("06500000");
    expect(() =>
      deliveryZoneSchema.parse({
        name: "Centro",
        cepStart: "06599999",
        cepEnd: "06500000",
        feeOverride: null,
        active: true,
      }),
    ).toThrow();
    expect(() =>
      deliveryZoneSchema.parse({
        name: "Centro",
        cepStart: "00000000",
        cepEnd: "06599999",
        feeOverride: null,
        active: true,
      }),
    ).toThrow();
  });

  it("faixa rejeita janela invertida e dia repetido", () => {
    const base = {
      id: "08-10",
      label: "08h às 10h",
      startHour: 8,
      endHour: 10,
      capacity: 8,
      weekdays: [1, 2],
      active: true,
    };
    expect(deliverySlotSchema.parse(base).id).toBe("08-10");
    expect(() => deliverySlotSchema.parse({ ...base, endHour: 8 })).toThrow();
    expect(() => deliverySlotSchema.parse({ ...base, weekdays: [1, 1] })).toThrow();
    expect(() => deliverySlotSchema.parse({ ...base, capacity: -1 })).toThrow();
  });

  it("strict: campo desconhecido não passa", () => {
    expect(() =>
      courierSchema.parse({
        name: "Entregador Teste",
        phone: null,
        userId: null,
        vehicle: null,
        active: true,
        available: true,
        notes: null,
        isAdmin: true,
      }),
    ).toThrow();
    expect(() =>
      assignDeliverySchema.parse({
        orderId: uuid,
        courierId: uuid,
        routeSequence: 1,
        reason: null,
        total: 0,
      }),
    ).toThrow();
  });

  it("confirmação exige código numérico e idempotência", () => {
    expect(
      confirmDeliverySchema.parse({
        assignmentId: uuid,
        proofCode: "123456",
        receiverName: null,
        occurrence: null,
        idempotencyKey: "confirm-123",
      }).proofCode,
    ).toBe("123456");
    expect(() =>
      confirmDeliverySchema.parse({
        assignmentId: uuid,
        proofCode: "abc",
        receiverName: null,
        occurrence: null,
        idempotencyKey: "confirm-123",
      }),
    ).toThrow();
  });
});
