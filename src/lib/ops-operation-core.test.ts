import { describe, expect, it } from "vitest";
import {
  bannerWarnings,
  isOrderOverdue,
  nextOrderAction,
  orderQueueSummary,
  presencialClosing,
  productQualityQueue,
  quoteDeliveryRule,
  repurchaseSelectionSummary,
} from "./ops-operation-core";

const settings = {
  minOrderCents: 3000,
  feeCents: 990,
  freeThresholdCents: 15000,
  deliveryEnabled: true,
  pickupEnabled: true,
  minLeadMinutes: 60,
  maxDaysAhead: 14,
};
const zones = [
  { name: "Perto", cepStart: "06500000", cepEnd: "06509999", feeOverrideCents: 500, active: true },
  { name: "Ampla", cepStart: "06000000", cepEnd: "06999999", feeOverrideCents: null, active: true },
  { name: "Off", cepStart: "07000000", cepEnd: "07999999", feeOverrideCents: 100, active: false },
];
const slots = [
  {
    id: "08-10",
    label: "08h às 10h",
    startHour: 8,
    endHour: 10,
    weekdays: [1, 2, 3, 4, 5, 6],
    active: true,
  },
  {
    id: "19-21",
    label: "19h às 21h",
    startHour: 19,
    endHour: 21,
    weekdays: [1, 2, 3, 4, 5, 6],
    active: true,
  },
];

describe("quoteDeliveryRule (mesma regra do checkout)", () => {
  it("taxa própria da zona vence a padrão; mínimo e falta p/ grátis", () => {
    const q = quoteDeliveryRule({
      cep: "06506-025",
      subtotalCents: 2000,
      settings,
      zones,
      slots,
      now: new Date(2026, 11, 30, 9, 0),
    });
    expect(q.served).toBe(true);
    expect(q.feeCents).toBe(500);
    expect(q.feeSource).toBe("zone");
    expect(q.belowMinimum).toBe(true);
    expect(q.missingForMinimumCents).toBe(1000);
    expect(q.missingForFreeCents).toBe(13000);
    // 30/12/2026 é quarta; 09h + 60min de antecedência pula 08-10 de hoje.
    expect(q.nextWindows[0]).toEqual({ day: "2026-12-30", slotId: "19-21", label: "19h às 21h" });
  });
  it("frete grátis no limiar, fora de área e CEP inválido não cotam", () => {
    expect(
      quoteDeliveryRule({ cep: "06506025", subtotalCents: 15000, settings, zones }).feeCents,
    ).toBe(0);
    const out = quoteDeliveryRule({ cep: "07100000", subtotalCents: 9000, settings, zones });
    expect(out.served).toBe(false);
    expect(out.feeCents).toBeNull();
    expect(
      quoteDeliveryRule({ cep: "11111111", subtotalCents: 9000, settings, zones }).validCep,
    ).toBe(false);
  });
  it("fechamento pula o dia na janela", () => {
    const q = quoteDeliveryRule({
      cep: "06506025",
      subtotalCents: 9000,
      settings,
      zones,
      slots,
      closures: [{ day: "2026-12-30" }],
      now: new Date(2026, 11, 30, 7, 0),
    });
    expect(q.nextWindows[0]?.day).toBe("2026-12-31");
  });
});

describe("fila de pedidos", () => {
  const now = new Date(2026, 11, 30, 11, 0);
  const orders = [
    {
      operational_status: "received",
      created_at: "2026-12-30T08:00:00",
      delivery_date: "2026-12-30",
      delivery_slot: "08-10",
      payment_status: null,
      assignee_id: null,
    },
    {
      operational_status: "picking",
      created_at: "2026-12-30T09:00:00",
      delivery_date: "2026-12-31",
      delivery_slot: "08-10",
      payment_status: "paid",
      assignee_id: "u1",
    },
    {
      operational_status: "delivered",
      created_at: "2026-12-29T09:00:00",
      delivery_date: "2026-12-29",
      delivery_slot: "08-10",
      payment_status: "paid",
      assignee_id: "u1",
    },
  ];
  it("contagem, atraso pela janela e próxima ação", () => {
    const s = orderQueueSummary(orders, now);
    expect(s).toMatchObject({
      total: 3,
      active: 2,
      overdue: 1,
      awaitingConfirmation: 1,
      picking: 1,
      unassignedActive: 1,
      unpaidActive: 1,
    });
    expect(isOrderOverdue(orders[2]!, now)).toBe(false);
    expect(nextOrderAction(orders[0]!)).toBe("Confirmar o pedido");
    expect(
      nextOrderAction({
        operational_status: "ready",
        fulfillment_type: "delivery",
        created_at: "",
      }),
    ).toContain("Logística");
    expect(
      nextOrderAction({ operational_status: "ready", fulfillment_type: "pickup", created_at: "" }),
    ).toContain("balcão");
  });
});

describe("fila de qualidade", () => {
  it("prioriza vendidos, conta pendências e categoria vazia", () => {
    const products = [
      {
        id: "a",
        name: "A",
        active: true,
        image_url: null,
        unit: "un",
        price: 10,
        description: "x",
        category_slug: "mercearia",
      },
      {
        id: "b",
        name: "B",
        active: true,
        image_url: "https://x/b.jpg",
        unit: "",
        price: 0,
        description: "",
        category_slug: "inexistente",
      },
      {
        id: "c",
        name: "C",
        active: false,
        image_url: null,
        unit: "",
        price: 0,
        description: "",
        category_slug: "",
      },
    ];
    const { queue, emptyCategories, issueCounts } = productQualityQueue(
      products,
      [{ slug: "mercearia" }, { slug: "bebidas" }],
      { a: 5, b: 50 },
    );
    expect(queue.map((q) => q.product.id)).toEqual(["b", "a"]);
    expect(queue[0]?.issues).toEqual([
      "sem_unidade",
      "sem_descricao",
      "preco_invalido",
      "sem_classificacao",
    ]);
    expect(emptyCategories).toEqual(["bebidas"]);
    expect(issueCounts.sem_foto).toBe(1);
  });
  it("banner ativo de oferta encerrada avisa; inativo não", () => {
    const now = new Date("2026-12-30T12:00:00");
    const warnings = bannerWarnings(
      [
        { title: "Natal", promotion_id: "p1", active: true },
        { title: "Velho", promotion_id: "p1", active: false },
        { title: "Janela", active: true, ends_at: "2026-12-29T00:00:00" },
      ],
      [{ id: "p1", name: "Natal 10%", status: "ended" }],
      now,
    );
    expect(warnings).toHaveLength(2);
    expect(warnings[0]?.message).toContain("já encerrou");
  });
});

describe("fechamento presencial e recompra", () => {
  it("esperado por método, troco entregue e divergência da contagem", () => {
    const closing = presencialClosing(
      [
        {
          method: "cash",
          status: "paid",
          amount_cents: 8000,
          refunded_cents: 0,
          change_for_cents: 10000,
        },
        { method: "cash", status: "partially_refunded", amount_cents: 5000, refunded_cents: 1000 },
        { method: "cash", status: "pending", amount_cents: 3000 },
        { method: "pix", status: "paid", amount_cents: 7000, sandbox: true },
        { method: "pix", status: "paid", amount_cents: 7000 },
      ],
      { cash: 11500 },
    );
    const cash = closing.find((c) => c.method === "cash")!;
    expect(cash).toMatchObject({
      grossCents: 13000,
      refundedCents: 1000,
      expectedCents: 12000,
      changeGivenCents: 2000,
      pendingCents: 3000,
      divergenceCents: -500,
    });
    expect(closing.find((c) => c.method === "pix")?.expectedCents).toBe(7000);
    expect(closing.find((c) => c.method === "card_on_delivery")?.divergenceCents).toBeNull();
  });
  it("resumo da recompra só conta o escolhido", () => {
    expect(
      repurchaseSelectionSummary([
        { selected: true, available: true, currentLineTotal: 22, originalLineTotal: 20 },
        { selected: false, available: true, currentLineTotal: 100, originalLineTotal: 90 },
        { selected: true, available: false, currentLineTotal: null, originalLineTotal: 10 },
      ]),
    ).toEqual({ selectedCount: 1, unavailableCount: 1, currentTotal: 22, priceDifference: 2 });
  });
});
