import { describe, expect, it } from "vitest";
import {
  courierPerformance,
  groupQueueByZone,
  logisticsIndicators,
  mapsNavigationUrl,
  phoneHref,
  slotOccupancy,
  sortQueue,
  validateSlot,
  validateZone,
  zoneOverlaps,
  type QueueOrder,
} from "./logistics-core";

const zone = (name: string, cepStart: string, cepEnd: string, extra = {}) => ({
  name,
  cepStart,
  cepEnd,
  feeOverride: null,
  ...extra,
});

describe("regiões e CEP", () => {
  it("rejeita CEP inválido e intervalo invertido", () => {
    expect(validateZone(zone("A", "123", "06599999"))).toContain(
      "CEP inicial inválido (8 números).",
    );
    expect(validateZone(zone("A", "06599999", "06500000"))).toContain(
      "CEP inicial maior que o CEP final.",
    );
    expect(validateZone(zone("A", "00000000", "06599999"))).toContain(
      "CEP inicial inválido (8 números).",
    );
  });

  it("detecta sobreposição só entre regiões ativas", () => {
    const a = zone("Centro", "06500000", "06599999");
    const b = zone("Vizinha", "06550000", "06699999");
    const off = zone("Desativada", "06550000", "06699999", { active: false });
    expect(zoneOverlaps([a, b])).toHaveLength(1);
    expect(zoneOverlaps([a, off])).toHaveLength(0);
    expect(validateZone(b, [a])[0]).toContain("sobrepõe");
    expect(
      validateZone({ ...b, id: "b" }, [
        { ...a, id: "a" },
        { ...b, id: "b" },
      ])[0],
    ).toContain("sobrepõe");
  });

  it("aceita região válida sem conflito e taxa não negativa", () => {
    expect(validateZone(zone("Centro", "06500-000", "06599-999"))).toEqual([]);
    expect(validateZone({ ...zone("Centro", "06500000", "06599999"), feeOverride: -1 })).toContain(
      "Taxa da região não pode ser negativa.",
    );
  });
});

describe("faixas e lotação", () => {
  const slot = {
    id: "08-10",
    label: "08h às 10h",
    startHour: 8,
    endHour: 10,
    capacity: 2,
    weekdays: [1, 2, 3],
  };
  it("valida janela, capacidade e dias", () => {
    expect(validateSlot(slot)).toEqual([]);
    expect(validateSlot({ ...slot, endHour: 8 })).toContain(
      "Hora final deve ser depois da inicial.",
    );
    expect(validateSlot({ ...slot, capacity: -1 })).toContain(
      "Capacidade deve ser um inteiro maior ou igual a zero.",
    );
    expect(validateSlot({ ...slot, weekdays: [1, 1] })).toContain(
      "Selecione dias da semana válidos, sem repetir.",
    );
  });

  it("ocupação conta não cancelados e marca lotada", () => {
    const orders = [
      { deliveryDate: "2026-12-30", deliverySlot: "08-10", status: "confirmed" },
      { deliveryDate: "2026-12-30", deliverySlot: "08-10", status: "ready" },
      { deliveryDate: "2026-12-30", deliverySlot: "08-10", status: "cancelled" },
      { deliveryDate: "2026-12-31", deliverySlot: "08-10", status: "confirmed" },
    ];
    const [occ] = slotOccupancy(orders, [slot], "2026-12-30");
    expect(occ).toMatchObject({
      booked: 2,
      capacity: 2,
      remaining: 0,
      full: true,
      occupancyPercent: 100,
    });
    const [closed] = slotOccupancy([], [{ ...slot, capacity: 0 }], "2026-12-30");
    expect(closed).toMatchObject({ full: true, occupancyPercent: null });
  });
});

const q = (id: string, extra: Partial<QueueOrder> = {}): QueueOrder => ({
  id,
  orderNumber: id,
  deliveryCep: "06500100",
  deliveryDate: "2026-12-30",
  deliverySlot: "08-10",
  operationalStatus: "ready",
  priority: "normal",
  assignedCourierId: null,
  ...extra,
});

describe("fila e agrupamento", () => {
  it("ordena por data, faixa, prioridade e número", () => {
    const list = sortQueue([
      q("3", { priority: "low" }),
      q("2", { priority: "high" }),
      q("1", { deliverySlot: "10-12", priority: "high" }),
    ]);
    expect(list.map((o) => o.id)).toEqual(["2", "3", "1"]);
  });

  it("agrupa por região e expõe sem região", () => {
    const groups = groupQueueByZone(
      [q("1"), q("2", { deliveryCep: "20040000" }), q("3", { deliveryCep: null })],
      [zone("Centro", "06500000", "06599999")],
    );
    expect(groups.map((g) => [g.zoneName, g.orders.length])).toEqual([
      ["Centro", 1],
      ["Sem região identificada", 2],
    ]);
  });
});

describe("indicadores reais", () => {
  it("conta estados, atraso pela janela e tentativas", () => {
    const now = new Date(2026, 11, 30, 11, 0);
    const ind = logisticsIndicators(
      [
        {
          operationalStatus: "ready",
          deliveryDate: "2026-12-30",
          slotEndHour: 10,
          deliveredAt: null,
          assignedCourierId: null,
          failedAttempts: 1,
        },
        {
          operationalStatus: "out_for_delivery",
          deliveryDate: "2026-12-30",
          slotEndHour: 12,
          deliveredAt: null,
          assignedCourierId: "c1",
          failedAttempts: 0,
        },
        {
          operationalStatus: "delivered",
          deliveryDate: "2026-12-30",
          slotEndHour: 10,
          deliveredAt: "2026-12-30T09:00:00",
          assignedCourierId: "c1",
          failedAttempts: 0,
        },
        {
          operationalStatus: "cancelled",
          deliveryDate: "2026-12-30",
          slotEndHour: 10,
          deliveredAt: null,
          assignedCourierId: null,
          failedAttempts: 2,
        },
        {
          operationalStatus: "confirmed",
          deliveryDate: "2026-12-30",
          slotEndHour: null,
          deliveredAt: null,
          assignedCourierId: null,
          failedAttempts: 0,
        },
      ],
      now,
    );
    expect(ind).toEqual({
      pending: 2,
      inProgress: 1,
      completed: 1,
      late: 1,
      failedAttempts: 3,
      unassignedReady: 1,
    });
  });

  it("desempenho por entregador", () => {
    expect(
      courierPerformance([
        { courierId: "a", status: "delivered" },
        { courierId: "a", status: "failed" },
        { courierId: "b", status: "out_for_delivery" },
      ]),
    ).toEqual([
      { courierId: "a", assigned: 2, delivered: 1, failed: 1, inProgress: 0 },
      { courierId: "b", assigned: 1, delivered: 0, failed: 0, inProgress: 1 },
    ]);
  });
});

describe("navegação e contato", () => {
  it("link de mapas só com endereço, sem estimativa", () => {
    expect(mapsNavigationUrl("Rua A, 10 - Centro", "06500-100")).toBe(
      "https://www.google.com/maps/search/?api=1&query=Rua%20A%2C%2010%20-%20Centro%2C%2006500100",
    );
    expect(mapsNavigationUrl("  ")).toBeNull();
  });
  it("telefone plausível vira tel:", () => {
    expect(phoneHref("(11) 96029-2454")).toBe("tel:+5511960292454");
    expect(phoneHref("123")).toBeNull();
  });
});
