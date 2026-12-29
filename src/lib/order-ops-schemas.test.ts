import { describe, expect, it } from "vitest";
import {
  assignOrderSchema,
  decideSubstitutionSchema,
  listAssigneesSchema,
  listOpsOrdersSchema,
  requestSubstitutionSchema,
  saveInternalNoteSchema,
  transitionOpsOrderSchema,
  updatePickingSchema,
} from "./order-ops-schemas";

const orderId = "00000000-0000-4000-8000-000000000001";
const itemId = "00000000-0000-4000-8000-000000000002";
const productId = "00000000-0000-4000-8000-000000000003";

describe("schemas da operação de pedidos (Fase 25)", () => {
  it("lista: defaults e filtros válidos", () => {
    expect(listOpsOrdersSchema.parse({})).toMatchObject({ limit: 100, offset: 0 });
    expect(listOpsOrdersSchema.parse(undefined)).toMatchObject({ limit: 100 });
    const parsed = listOpsOrdersSchema.parse({
      status: "picking",
      from: "2026-12-01",
      to: "2026-12-29",
      search: "  Maria  ",
      payment_method: "pix",
      payment_status: "pending",
      fulfillment_type: "pickup",
      priority: "high",
    });
    expect(parsed.search).toBe("Maria");
    expect(parsed.status).toBe("picking");
  });

  it("lista: strict rejeita campo desconhecido e período invertido", () => {
    expect(() => listOpsOrdersSchema.parse({ foo: 1 })).toThrow();
    expect(() => listOpsOrdersSchema.parse({ from: "2026-12-29", to: "2026-12-01" })).toThrow();
    expect(() => listOpsOrdersSchema.parse({ payment_method: "boleto" })).toThrow();
    expect(() => listOpsOrdersSchema.parse({ status: "Picking!" })).toThrow();
  });

  it("transição: exige destino válido e versão não-negativa", () => {
    expect(
      transitionOpsOrderSchema.parse({ id: orderId, to: "ready", expected_version: 3 }),
    ).toMatchObject({ to: "ready", expected_version: 3 });
    expect(() =>
      transitionOpsOrderSchema.parse({ id: orderId, to: "ready", expected_version: -1 }),
    ).toThrow();
    expect(() => transitionOpsOrderSchema.parse({ id: orderId })).toThrow();
    expect(() =>
      transitionOpsOrderSchema.parse({ id: orderId, to: "ready", admin: true }),
    ).toThrow();
  });

  it("separação: confirmar exige quantidade ou peso", () => {
    expect(() =>
      updatePickingSchema.parse({ order_id: orderId, order_item_id: itemId, status: "picked" }),
    ).toThrow();
    expect(
      updatePickingSchema.parse({
        order_id: orderId,
        order_item_id: itemId,
        status: "picked",
        picked_grams: 850,
      }).picked_grams,
    ).toBe(850);
    expect(
      updatePickingSchema.parse({
        order_id: orderId,
        order_item_id: itemId,
        status: "unavailable",
        picked_quantity: 0,
      }).status,
    ).toBe("unavailable");
  });

  it("substituição/atribuição/nota/responsáveis", () => {
    expect(
      requestSubstitutionSchema.parse({
        order_id: orderId,
        order_item_id: itemId,
        substitute_product_id: productId,
      }).substitute_product_id,
    ).toBe(productId);
    expect(() =>
      decideSubstitutionSchema.parse({ substitution_id: itemId, decision: "maybe" }),
    ).toThrow();
    expect(assignOrderSchema.parse({ id: orderId, assignee_id: null })).toMatchObject({
      assignee_id: null,
    });
    expect(() => assignOrderSchema.parse({ id: orderId })).toThrow();
    expect(saveInternalNoteSchema.parse({ id: orderId, notes: "" }).notes).toBe("");
    expect(listAssigneesSchema.parse(undefined)).toEqual({});
    expect(() => listAssigneesSchema.parse({ store_id: "x" })).toThrow();
  });
});
