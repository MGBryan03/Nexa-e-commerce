import { describe, expect, it } from "vitest";
import {
  advanceNextDate,
  confirmableItems,
  deriveProposalProblems,
  frequencyTypeForInterval,
  intervalForFrequencyType,
  nextOccurrenceDate,
  nextStatus,
  proposalTotals,
  recurringPrice,
  rollForward,
  upcomingDates,
  validateFrequency,
  validateRecurrence,
  toISODate,
  type ProposalItem,
} from "./recurrence";
import { maxRedeemable, pointsForOrder, pointsToBRL, summarize, type LoyaltyTx } from "./loyalty";
import { LOYALTY, RECURRENCE } from "@/config/loyalty";

const now = new Date(2026, 9, 21, 10); // 21/10/2026
const day = (d: number) => new Date(2026, 9, d);

describe("frequências de recorrência", () => {
  it("aceita somente 7, 15 e 30 dias", () => {
    for (const f of [7, 15, 30])
      expect(validateRecurrence({ quantity: 1, frequency: f, nextDate: day(22) }, now)).toEqual({});
    expect(
      validateRecurrence({ quantity: 1, frequency: 10, nextDate: day(22) }, now).frequency,
    ).toBeDefined();
  });
  it("próxima compra a partir de amanhã e no máximo 60 dias", () => {
    expect(
      validateRecurrence({ quantity: 1, frequency: 7, nextDate: day(21) }, now).nextDate,
    ).toBeDefined();
    expect(
      validateRecurrence({ quantity: 1, frequency: 7, nextDate: new Date(2026, 11, 20) }, now),
    ).toEqual({});
    expect(
      validateRecurrence({ quantity: 1, frequency: 7, nextDate: new Date(2026, 11, 21) }, now)
        .nextDate,
    ).toBeDefined();
  });
  it("quantidade entre 1 e 99", () => {
    expect(
      validateRecurrence({ quantity: 0, frequency: 7, nextDate: day(22) }, now).quantity,
    ).toBeDefined();
    expect(
      validateRecurrence({ quantity: 100, frequency: 7, nextDate: day(22) }, now).quantity,
    ).toBeDefined();
  });
  it("datas previstas seguem a frequência", () => {
    expect(upcomingDates(day(22), 15, 3).map(toISODate)).toEqual([
      "2026-10-22",
      "2026-11-06",
      "2026-11-21",
    ]);
  });
  it("ao retomar, data vencida avança em ciclos", () => {
    expect(toISODate(rollForward(day(10), 7, now))).toBe("2026-10-24");
    expect(toISODate(rollForward(day(25), 7, now))).toBe("2026-10-25");
  });
});

describe("estados da recorrência", () => {
  it("ativa ↔ pausada; cancelada é definitiva", () => {
    expect(nextStatus("active", "pause")).toBe("paused");
    expect(nextStatus("paused", "resume")).toBe("active");
    expect(nextStatus("active", "resume")).toBeNull();
    expect(nextStatus("paused", "cancel")).toBe("cancelled");
    expect(nextStatus("cancelled", "resume")).toBeNull();
  });
  it("sem regra comercial, não há preço com desconto", () => {
    expect(RECURRENCE.discount).toBeNull();
    expect(recurringPrice(10)).toBeNull();
  });
});

describe("regras de fidelidade", () => {
  const tx = (
    points: number,
    status: LoyaltyTx["status"],
    kind: LoyaltyTx["kind"] = "earn",
  ): LoyaltyTx => ({
    id: String(Math.abs(points)) + status + kind,
    kind,
    points,
    status,
    description: "x",
    order_ref: null,
    created_at: "",
  });
  it("1 ponto por real do subtotal, arredondado para baixo", () => {
    expect(pointsForOrder(149.9)).toBe(149);
    expect(pointsForOrder(0)).toBe(0);
  });
  it("20 pontos = R$ 1,00", () => {
    expect(pointsToBRL(500)).toBe(25);
  });
  it("só pontos confirmados entram no saldo", () => {
    const s = summarize([
      tx(300, "confirmed"),
      tx(200, "pending"),
      tx(-100, "confirmed", "redeem"),
      tx(50, "cancelled"),
    ]);
    expect(s).toEqual({
      available: 200,
      pending: 200,
      earnedTotal: 300,
      expired: 0,
      debt: 0,
      lifetimePoints: 300,
    });
  });
  it("resgate exige 500 pontos e cobre no máximo 20% do pedido", () => {
    expect(maxRedeemable(499, 100).points).toBe(0);
    expect(maxRedeemable(2000, 100)).toEqual({ points: 400, value: 20 });
  });
  it("resgate real ligado no servidor (Fase 32)", () => {
    expect(LOYALTY.redemptionEnabled).toBe(true);
  });
});

describe("frequência customizada (Fase 32)", () => {
  it("presets 7/15/30 e custom 1..90", () => {
    expect(intervalForFrequencyType("weekly")).toBe(7);
    expect(intervalForFrequencyType("biweekly")).toBe(15);
    expect(intervalForFrequencyType("monthly")).toBe(30);
    expect(intervalForFrequencyType("custom", 10)).toBe(10);
    expect(intervalForFrequencyType("custom", 0)).toBeNull();
    expect(intervalForFrequencyType("custom", 91)).toBeNull();
    expect(validateFrequency("custom", 45)).toBeUndefined();
    expect(validateFrequency("custom", 91)).toBeDefined();
    expect(frequencyTypeForInterval(15)).toBe("biweekly");
    expect(frequencyTypeForInterval(10)).toBe("custom");
  });
  it("próxima ocorrência e avanço de ciclos perdidos", () => {
    expect(toISODate(nextOccurrenceDate(day(22), 10))).toBe("2026-11-01");
    // Vencida há ciclos: avança até passar de hoje (21/10), sem enxurrada.
    expect(toISODate(advanceNextDate(day(1), 7, now))).toBe("2026-10-22");
    expect(toISODate(advanceNextDate(day(25), 7, now))).toBe("2026-10-25");
  });
});

describe("proposta de recorrência (Fase 32)", () => {
  const item = (p: Partial<ProposalItem>): ProposalItem => ({
    product_id: "arroz",
    variant_id: null,
    name: "Arroz",
    unit: "pct",
    sale_mode: "unit",
    quantity: 2,
    estimated_grams: null,
    unit_price_cents: 1000,
    old_price_cents: 1250,
    line_total_cents: 2000,
    available_qty: 10,
    problems: [],
    ...p,
  });
  it("totais em centavos com economia do old_price", () => {
    expect(proposalTotals([item({})], 990)).toEqual({
      subtotalCents: 2000,
      savingsCents: 500,
      deliveryFeeCents: 990,
      totalCents: 2990,
    });
  });
  it("problemas derivados: item, vazio e entrega sem endereço", () => {
    const problems = deriveProposalProblems({
      items: [item({ problems: ["out_of_stock"] })],
      fulfillmentType: "delivery",
      cep: null,
      deliveryAddress: null,
      deliverySlot: null,
    });
    expect(problems.map((p) => p.code)).toEqual(["item_problem", "delivery_address_missing"]);
    expect(
      deriveProposalProblems({ items: [], fulfillmentType: "pickup" }).map((p) => p.code),
    ).toEqual(["no_items"]);
    expect(
      confirmableItems({ items_snapshot: [item({}), item({ problems: ["x"] })] }),
    ).toHaveLength(1);
  });
});
