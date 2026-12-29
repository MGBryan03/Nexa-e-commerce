import { describe, expect, it } from "vitest";
import { nextStatuses } from "./admin";

describe("status de pedidos no painel", () => {
  it("pendente pode ser confirmado ou cancelado", () => {
    expect(nextStatuses("pending_confirmation")).toEqual(["confirmed", "cancelled"]);
  });
  it("pedido em entrega não pode ser cancelado", () => {
    expect(nextStatuses("out_for_delivery")).toEqual(["delivered"]);
  });
  it("entregue e cancelado são finais", () => {
    expect(nextStatuses("delivered")).toEqual([]);
    expect(nextStatuses("cancelled")).toEqual([]);
  });
});
