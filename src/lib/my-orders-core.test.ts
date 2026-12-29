import { describe, expect, it } from "vitest";
import type { Product } from "@/data/products";
import {
  buildOrderTimeline,
  buildRepurchase,
  canCustomerCancel,
  canDecideSubstitution,
  canReviewOrder,
  cancelEligibility,
  countMyOrders,
  customerOrderActions,
  customerStatusLabel,
  filterMyOrders,
  formatOrderNumber,
  normalizeCustomerOrder,
  normalizeOrderNumber,
  orderSituation,
  orderValueChanges,
  pendingSubstitutions,
  scheduledWindow,
  sortMyOrders,
  substitutionPriceDifference,
  summarizeOrderValues,
  validateOrderReview,
  validateSubstitutionDecision,
  type CustomerOrder,
  type CustomerOrderItem,
  type CustomerSubstitution,
} from "./my-orders-core";

const item = (over: Partial<CustomerOrderItem> = {}): CustomerOrderItem => ({
  id: "item-1",
  productId: "arroz",
  variantId: null,
  name: "Arroz 5kg",
  brand: null,
  variantName: null,
  imageUrl: null,
  quantity: 2,
  unitPrice: 20,
  subtotal: 40,
  saleMode: "unit",
  estimatedGrams: null,
  actualGrams: null,
  weightApprovalStatus: null,
  ...over,
});

const substitution = (over: Partial<CustomerSubstitution> = {}): CustomerSubstitution => ({
  id: "sub-1",
  orderItemId: "item-1",
  status: "pending",
  action: "substitute",
  decisionRequired: true,
  original: { productId: "arroz", name: "Arroz 5kg", quantity: 1, unitPrice: 20 },
  substitute: {
    productId: "arroz-premium",
    variantId: null,
    name: "Arroz Premium 5kg",
    variantName: null,
    quantity: 1,
    unitPrice: 23.5,
  },
  priceDifference: null,
  requestedAt: "2026-12-29T12:00:00.000Z",
  decidedAt: null,
  ...over,
});

const order = (over: Partial<CustomerOrder> = {}): CustomerOrder => ({
  id: "order-1",
  orderNumber: "MM-1001",
  storeName: null,
  createdAt: "2026-12-20T12:00:00.000Z",
  updatedAt: null,
  status: "confirmed",
  rawStatus: "confirmed",
  fulfillment: "delivery",
  scheduledDate: "2026-12-30",
  scheduledSlot: "14h às 16h",
  deliveryAddress: "Rua A, 1",
  deliveryInstructions: null,
  customerNote: null,
  substitutionPreference: "contact_me",
  paymentMethod: "pix",
  paymentStatus: "pending",
  items: [item()],
  substitutions: [],
  events: [],
  adjustments: [],
  subtotal: 40,
  deliveryFee: 9.9,
  discount: 0,
  total: 49.9,
  deliveredAt: null,
  cancelledAt: null,
  review: null,
  ...over,
});

const product = (over: Partial<Product> = {}): Product => ({
  id: "arroz",
  name: "Arroz 5kg",
  brand: "Marca",
  price: 22,
  unit: "un",
  category: "mercearia",
  emoji: "",
  stock: 10,
  ...over,
});

describe("normalizeCustomerOrder — pedido novo sem nada interno", () => {
  it("lê snake_case, descarta nota interna/custo/responsável/ator e mantém a nota do cliente", () => {
    const normalized = normalizeCustomerOrder({
      id: "o1",
      order_number: "MM-1042",
      operational_status: "awaiting_substitution",
      status: "preparing",
      fulfillment_type: "pickup",
      delivery_date: "2026-12-30",
      delivery_slot: "10h às 12h",
      notes: "deixar na portaria",
      internal_notes: "cliente reclamou antes",
      internal_note: "não entregar sem ligar",
      assigned_to: "staff-1",
      priority: "high",
      substitution_preference: "contact_me",
      payment_method: "pix",
      payment_status: "paid",
      subtotal: "40.00",
      delivery_fee: 0,
      discount: 5,
      total: 35,
      created_at: "2026-12-29T10:00:00Z",
      order_items: [
        {
          id: "i1",
          product_id: "arroz",
          product_name: "Arroz 5kg",
          quantity: 2,
          unit_price: 20,
          subtotal: 40,
          sale_mode: "unit",
          cost_price: 11,
        },
      ],
      order_substitutions: [
        {
          id: "s1",
          order_item_id: "i1",
          status: "pending",
          original_product_id: "arroz",
          substitute_product_id: "arroz-premium",
          substitute_name: "Arroz Premium",
          created_at: "2026-12-29T11:00:00Z",
        },
      ],
      order_events: [
        {
          id: "e1",
          to_operational_status: "picking",
          actor_id: "staff-1",
          note: "separando com pressa",
          created_at: "2026-12-29T10:30:00Z",
        },
      ],
    });

    expect(normalized).not.toBeNull();
    expect(normalized?.status).toBe("awaiting_substitution");
    expect(normalized?.fulfillment).toBe("pickup");
    expect(normalized?.customerNote).toBe("deixar na portaria");
    expect(normalized?.subtotal).toBe(40);
    expect(normalized?.substitutions[0]?.decisionRequired).toBe(true);
    const serialized = JSON.stringify(normalized);
    expect(serialized).not.toContain("reclamou");
    expect(serialized).not.toContain("staff-1");
    expect(serialized).not.toContain("cost");
    expect(serialized).not.toContain("separando com pressa");
    expect(serialized).not.toContain("internal");
  });

  it("preferência replace_similar não exige decisão do cliente", () => {
    const normalized = normalizeCustomerOrder({
      id: "o1",
      status: "preparing",
      substitution_preference: "replace_similar",
      substitutions: [{ id: "s1", status: "pending", substitute_product_id: "x" }],
    });
    expect(normalized?.substitutions[0]?.decisionRequired).toBe(false);
  });
});

describe("normalizeCustomerOrder — pedidos antigos/legados", () => {
  it("mapeia status legado e assume entrega agendada", () => {
    const normalized = normalizeCustomerOrder({
      id: "old-1",
      order_number: "MM-1001",
      status: "ready_for_delivery",
      delivery_date: "2026-11-01",
      delivery_slot: "08h às 10h",
      total: 30,
      created_at: "2026-11-01T08:00:00Z",
      items: [{ product_id: "feijao", product_name: "Feijão", quantity: 1, unit_price: 30 }],
    });
    expect(normalized?.status).toBe("ready");
    expect(normalized?.fulfillment).toBe("delivery");
    expect(normalized?.items[0]?.subtotal).toBe(30);
    expect(customerStatusLabel(normalized as CustomerOrder)).toBe("Pronto para entrega");
  });

  it("pedido local antigo sem status fica desconhecido, sem timeline inventada", () => {
    const normalized = normalizeCustomerOrder({
      id: "1730000000000",
      createdAt: "2025-01-01T12:00:00Z",
      total: 25,
      items: [{ productId: "cafe", name: "Café", price: 25, qty: 1 }],
    });
    expect(normalized?.status).toBeNull();
    expect(orderSituation(normalized as CustomerOrder)).toBe("unknown");
    expect(buildOrderTimeline(normalized as CustomerOrder).steps).toEqual([]);
    expect(normalized?.subtotal).toBe(25);
  });

  it("data agendada inválida e status desconhecido não são chutados", () => {
    const normalized = normalizeCustomerOrder({
      id: "o9",
      status: "em_analise_misteriosa",
      delivery_date: "2026-02-30",
      delivery_slot: "14h às 16h",
    });
    expect(normalized?.status).toBeNull();
    expect(normalized?.scheduledDate).toBeNull();
    expect(customerStatusLabel(normalized as CustomerOrder)).toBe("em_analise_misteriosa");
    expect(normalizeCustomerOrder({ items: [] })).toBeNull();
    expect(normalizeCustomerOrder(null)).toBeNull();
  });
});

describe("formatOrderNumber", () => {
  it("formata o número real, sem inventar prefixo", () => {
    expect(formatOrderNumber("MM-1001")).toBe("#MM-1001");
    expect(formatOrderNumber(" mm-1042 ")).toBe("#MM-1042");
    expect(formatOrderNumber("#MM-1042")).toBe("#MM-1042");
    expect(formatOrderNumber(1042)).toBe("#1042");
    expect(formatOrderNumber(null, "abcdef12-3456")).toBe("#ABCDEF12");
    expect(formatOrderNumber(null, null)).toBe("—");
    expect(normalizeOrderNumber("# mm-1001")).toBe("MM-1001");
  });
});

describe("filtros de período, situação e andamento × histórico", () => {
  const now = new Date("2026-12-29T12:00:00Z");
  const orders = [
    order({ id: "a", orderNumber: "MM-1", status: "picking", createdAt: "2026-12-28T12:00:00Z" }),
    order({ id: "b", orderNumber: "MM-2", status: "delivered", createdAt: "2026-12-10T12:00:00Z" }),
    order({ id: "c", orderNumber: "MM-3", status: "cancelled", createdAt: "2026-06-01T12:00:00Z" }),
    order({ id: "d", orderNumber: "MM-4", status: null, rawStatus: "???", createdAt: null }),
    order({
      id: "e",
      orderNumber: "MM-5",
      status: "received",
      createdAt: "2026-12-29T11:00:00Z",
      items: [item({ name: "Açúcar mascavo" })],
    }),
  ];

  it("separa andamento de histórico e conta", () => {
    expect(filterMyOrders(orders, { scope: "in_progress" }, now).map((o) => o.id)).toEqual([
      "a",
      "e",
    ]);
    expect(filterMyOrders(orders, { scope: "history" }, now).map((o) => o.id)).toEqual(["b", "c"]);
    expect(countMyOrders(orders)).toEqual({ all: 5, inProgress: 2, history: 2, unknown: 1 });
  });

  it("período relativo é inclusivo no corte e exclui sem data", () => {
    expect(filterMyOrders(orders, { period: "last_7_days" }, now).map((o) => o.id)).toEqual([
      "a",
      "e",
    ]);
    expect(filterMyOrders(orders, { period: "last_30_days" }, now).map((o) => o.id)).toEqual([
      "a",
      "b",
      "e",
    ]);
    const boundary = order({ id: "edge", createdAt: "2026-12-22T12:00:00Z" });
    expect(filterMyOrders([boundary], { period: "last_7_days" }, now)).toHaveLength(1);
  });

  it("período customizado, status e busca combinam", () => {
    expect(
      filterMyOrders(orders, { from: "2026-12-01", to: "2026-12-15" }, now).map((o) => o.id),
    ).toEqual(["b"]);
    expect(
      filterMyOrders(orders, { statuses: ["delivered", "cancelled"] }, now).map((o) => o.id),
    ).toEqual(["b", "c"]);
    expect(filterMyOrders(orders, { search: "acucar" }, now).map((o) => o.id)).toEqual(["e"]);
    expect(filterMyOrders(orders, { search: "#mm-3" }, now).map((o) => o.id)).toEqual(["c"]);
    expect(
      filterMyOrders(orders, { scope: "history", period: "last_30_days" }, now).map((o) => o.id),
    ).toEqual(["b"]);
  });

  it("ordena mais recentes primeiro, sem data no fim, sem mutar", () => {
    const sorted = sortMyOrders(orders);
    expect(sorted.map((o) => o.id)).toEqual(["e", "a", "b", "c", "d"]);
    expect(orders[0]?.id).toBe("a");
  });
});

describe("timeline só com estados e horários registrados", () => {
  it("usa eventos reais, deduplica repetição e não inventa etapas futuras", () => {
    const timeline = buildOrderTimeline(
      order({
        status: "picking",
        createdAt: "2026-12-29T09:00:00Z",
        events: [
          {
            id: "1",
            status: "confirmed",
            rawStatus: "confirmed",
            occurredAt: "2026-12-29T09:10:00Z",
          },
          { id: "2", status: "picking", rawStatus: "picking", occurredAt: "2026-12-29T09:20:00Z" },
          { id: "3", status: "picking", rawStatus: "picking", occurredAt: "2026-12-29T09:25:00Z" },
        ],
      }),
    );
    expect(timeline.steps.map((s) => [s.status, s.occurredAt, s.state])).toEqual([
      ["received", "2026-12-29T09:00:00Z", "completed"],
      ["confirmed", "2026-12-29T09:10:00Z", "completed"],
      ["picking", "2026-12-29T09:20:00Z", "current"],
    ]);
    expect(timeline.scheduled?.label).toBe("30/12/2026 · 14h às 16h");
  });

  it("estado atual sem evento entra sem horário; entregue usa deliveredAt registrado", () => {
    const inProgress = buildOrderTimeline(order({ status: "packed", events: [] }));
    expect(inProgress.steps.at(-1)).toMatchObject({
      status: "packed",
      occurredAt: null,
      state: "current",
    });

    const delivered = buildOrderTimeline(
      order({ status: "delivered", deliveredAt: "2026-12-21T15:00:00Z", events: [] }),
    );
    expect(delivered.steps.at(-1)).toMatchObject({
      status: "delivered",
      occurredAt: "2026-12-21T15:00:00Z",
      state: "completed",
    });
    expect(delivered.scheduled).toBeNull();
  });

  it("previsão só com data E faixa reais e pedido em andamento", () => {
    expect(scheduledWindow(order({ scheduledSlot: null }))).toBeNull();
    expect(scheduledWindow(order({ scheduledDate: null }))).toBeNull();
    expect(scheduledWindow(order({ scheduledDate: "2026-02-30" }))).toBeNull();
    expect(scheduledWindow(order({ status: "cancelled" }))).toBeNull();
    expect(scheduledWindow(order())?.slot).toBe("14h às 16h");
  });

  it("rótulo de pronto para retirada e de substituição aguardando cliente", () => {
    expect(customerStatusLabel(order({ status: "ready", fulfillment: "pickup" }))).toBe(
      "Pronto para retirada",
    );
    expect(
      customerStatusLabel(
        order({ status: "awaiting_substitution", substitutions: [substitution()] }),
      ),
    ).toContain("sua decisão");
  });
});

describe("cancelar, avaliar e decidir substituição", () => {
  it("cliente cancela até confirmar; separação em diante é com a loja", () => {
    for (const status of ["received", "awaiting_payment", "confirmed"] as const) {
      expect(canCustomerCancel(order({ status }))).toBe(true);
    }
    for (const status of [
      "picking",
      "awaiting_substitution",
      "checked",
      "packed",
      "ready",
    ] as const) {
      const eligibility = cancelEligibility(order({ status }));
      expect(eligibility.allowed).toBe(false);
      expect(eligibility.requiresStoreContact).toBe(true);
      expect(eligibility.reason).toBe("preparation_started");
    }
    expect(cancelEligibility(order({ status: "out_for_delivery" })).reason).toBe(
      "out_for_delivery",
    );
    expect(cancelEligibility(order({ status: "delivered" })).reason).toBe("delivered");
    expect(cancelEligibility(order({ status: "cancelled" })).reason).toBe("already_cancelled");
    expect(cancelEligibility(order({ status: null })).reason).toBe("unknown_status");
  });

  it("avaliação só pós-entrega, uma vez, 1–5 estrelas", () => {
    expect(canReviewOrder(order({ status: "delivered" }))).toBe(true);
    expect(canReviewOrder(order({ status: "out_for_delivery" }))).toBe(false);
    expect(
      canReviewOrder(
        order({ status: "delivered", review: { rating: 5, comment: null, createdAt: null } }),
      ),
    ).toBe(false);
    expect(
      validateOrderReview(order({ status: "delivered" }), { rating: 5, comment: " ótimo " }),
    ).toEqual({
      ok: true,
      rating: 5,
      comment: "ótimo",
    });
    expect(validateOrderReview(order({ status: "delivered" }), { rating: 6 })).toMatchObject({
      ok: false,
      reason: "invalid_rating",
    });
    expect(validateOrderReview(order({ status: "confirmed" }), { rating: 5 })).toMatchObject({
      ok: false,
      reason: "not_delivered",
    });
  });

  it("aprovar substituição mais cara exige ciência da diferença; recusar não", () => {
    const pending = order({ status: "awaiting_substitution", substitutions: [substitution()] });
    expect(pendingSubstitutions(pending)).toHaveLength(1);
    expect(substitutionPriceDifference(substitution())).toBe(3.5);
    expect(canDecideSubstitution(pending, "sub-1")).toBe(true);
    expect(validateSubstitutionDecision(pending, "sub-1", "approved")).toMatchObject({
      ok: false,
      reason: "price_difference_not_acknowledged",
    });
    expect(
      validateSubstitutionDecision(pending, "sub-1", "approved", {
        acknowledgedPriceDifference: true,
      }),
    ).toMatchObject({ ok: true, priceDifference: 3.5 });
    expect(validateSubstitutionDecision(pending, "sub-1", "rejected")).toMatchObject({ ok: true });
  });

  it("não aprova sem diferença conhecida, já decidida ou sem decisão do cliente", () => {
    const unknownPrice = order({
      status: "awaiting_substitution",
      substitutions: [
        substitution({
          original: { productId: "arroz", name: "Arroz", quantity: 1, unitPrice: null },
          substitute: {
            productId: "x",
            variantId: null,
            name: "Outro",
            variantName: null,
            quantity: 1,
            unitPrice: null,
          },
        }),
      ],
    });
    expect(
      validateSubstitutionDecision(unknownPrice, "sub-1", "approved", {
        acknowledgedPriceDifference: true,
      }),
    ).toMatchObject({ ok: false, reason: "price_difference_unknown" });

    const decided = order({
      status: "picking",
      substitutions: [substitution({ status: "approved" })],
    });
    expect(validateSubstitutionDecision(decided, "sub-1", "rejected")).toMatchObject({
      ok: false,
      reason: "not_pending",
    });

    const automatic = order({
      status: "awaiting_substitution",
      substitutions: [substitution({ decisionRequired: false })],
    });
    expect(validateSubstitutionDecision(automatic, "sub-1", "rejected")).toMatchObject({
      ok: false,
      reason: "decision_not_required",
    });
    expect(validateSubstitutionDecision(automatic, "nada", "rejected")).toMatchObject({
      ok: false,
      reason: "not_found",
    });
  });

  it("resumo de ações junta as regras", () => {
    const actions = customerOrderActions(
      order({ status: "awaiting_substitution", substitutions: [substitution()] }),
    );
    expect(actions).toEqual({
      canCancel: false,
      cancelRequiresStoreContact: true,
      canReview: false,
      canRepurchase: true,
      pendingSubstitutionIds: ["sub-1"],
    });
  });
});

describe("alterações de valor", () => {
  it("substituição pendente não é cobrada; peso aprovado já está no total", () => {
    const withChanges = order({
      status: "awaiting_substitution",
      substitutions: [substitution()],
      items: [
        item({
          id: "peso-1",
          productId: "banana",
          name: "Banana",
          quantity: 1,
          unitPrice: 5,
          subtotal: 6,
          saleMode: "weight",
          estimatedGrams: 500,
          actualGrams: 600,
          weightApprovalStatus: "approved",
        }),
      ],
      adjustments: [
        {
          id: "adj-1",
          kind: "refund",
          label: "Estorno parcial",
          amount: -2,
          status: "applied",
          createdAt: null,
        },
      ],
    });
    const changes = orderValueChanges(withChanges);
    expect(changes).toEqual([
      expect.objectContaining({
        kind: "substitution",
        amount: 3.5,
        status: "pending",
        includedInTotal: null,
      }),
      expect.objectContaining({
        kind: "weight",
        amount: 1,
        status: "applied",
        includedInTotal: true,
      }),
      expect.objectContaining({
        kind: "adjustment",
        amount: -2,
        status: "applied",
        includedInTotal: true,
      }),
    ]);
    const summary = summarizeOrderValues(withChanges);
    expect(summary.pendingChangesTotal).toBe(3.5);
    expect(summary.hasUnknownPendingChange).toBe(false);
    expect(summary.total).toBe(withChanges.total);
  });

  it("diferença pendente desconhecida é sinalizada", () => {
    const summary = summarizeOrderValues(
      order({
        substitutions: [
          substitution({
            original: { productId: "a", name: "A", quantity: 1, unitPrice: null },
            substitute: {
              productId: "b",
              variantId: null,
              name: "B",
              variantName: null,
              quantity: 1,
              unitPrice: null,
            },
          }),
        ],
      }),
    );
    expect(summary.pendingChangesTotal).toBe(0);
    expect(summary.hasUnknownPendingChange).toBe(true);
  });
});

describe("recompra com preço e disponibilidade atuais", () => {
  it("usa preço vigente e sinaliza alta", () => {
    const result = buildRepurchase(order(), [product({ price: 22 })]);
    expect(result.canRepurchase).toBe(true);
    expect(result.lines[0]).toMatchObject({
      available: true,
      currentPrice: 22,
      currentLineTotal: 44,
      priceDifference: 4,
      priceChange: "up",
    });
    expect(result.cartLines).toEqual([{ id: "arroz", qty: 2, seenPrice: 22 }]);
    expect(result.currentSubtotal).toBe(44);
    expect(result.originalComparableSubtotal).toBe(40);
    expect(result.priceDifference).toBe(4);
    expect(result.hasPriceChanges).toBe(true);
  });

  it("indisponível fica fora: sumiu, inativo, sem estoque", () => {
    const missing = buildRepurchase(order(), []);
    expect(missing.lines[0]).toMatchObject({ available: false, unavailableReason: "not_found" });
    expect(missing.cartLines).toEqual([]);
    expect(missing.canRepurchase).toBe(false);

    expect(
      buildRepurchase(order(), [product({ status: "archived" })]).lines[0]?.unavailableReason,
    ).toBe("inactive");
    expect(buildRepurchase(order(), [product({ stock: 0 })]).lines[0]?.unavailableReason).toBe(
      "out_of_stock",
    );
    // Estoque desconhecido não bloqueia nem é inventado.
    expect(buildRepurchase(order(), [product({ stock: null })]).lines[0]?.available).toBe(true);
  });

  it("estoque parcial limita a quantidade e compara preço unitário", () => {
    const result = buildRepurchase(order(), [product({ price: 18, stock: 1 })]);
    expect(result.lines[0]).toMatchObject({
      available: true,
      includedQuantity: 1,
      quantityAdjusted: true,
      currentLineTotal: 18,
      priceDifference: -2,
      priceChange: "down",
    });
  });

  it("variação: preço/estoque próprios; variação sumida não troca sozinha", () => {
    const withVariant = order({
      items: [
        item({ variantId: "v-1kg", variantName: "1kg", quantity: 1, unitPrice: 10, subtotal: 10 }),
      ],
    });
    const catalog = [
      product({
        price: 99,
        variants: [
          { id: "v-1kg", name: "1kg", price: 12, stock: 3, status: "active" },
          { id: "v-5kg", name: "5kg", price: 50, stock: 3, status: "active" },
        ],
      }),
    ];
    const result = buildRepurchase(withVariant, catalog);
    expect(result.lines[0]).toMatchObject({
      available: true,
      currentPrice: 12,
      priceDifference: 2,
    });
    expect(result.cartLines[0]).toMatchObject({ variantId: "v-1kg", qty: 1 });

    const gone = buildRepurchase(withVariant, [
      product({ variants: [{ id: "v-5kg", name: "5kg", price: 50, stock: 3 }] }),
    ]);
    expect(gone.lines[0]).toMatchObject({
      available: false,
      unavailableReason: "variant_not_found",
    });
    expect(gone.cartLines).toEqual([]);

    const soldOut = buildRepurchase(withVariant, [
      product({ variants: [{ id: "v-1kg", name: "1kg", price: 12, stock: 0 }] }),
    ]);
    expect(soldOut.lines[0]?.unavailableReason).toBe("variant_unavailable");

    const unverified = buildRepurchase(withVariant, [product({ price: 11, variants: [] })]);
    expect(unverified.lines[0]).toMatchObject({ available: true, variantUnverified: true });
  });

  it("peso: volta pelas gramas reais, no incremento e preço/kg atuais", () => {
    const weightOrder = order({
      items: [
        item({
          id: "peso-1",
          productId: "banana",
          name: "Banana",
          quantity: 2,
          unitPrice: 5,
          subtotal: 10,
          saleMode: "weight",
          estimatedGrams: 500,
          actualGrams: 600,
        }),
      ],
    });
    const result = buildRepurchase(weightOrder, [
      product({
        id: "banana",
        name: "Banana",
        price: 12,
        saleMode: "weight",
        pricePerKg: 12,
        minIncrementGrams: 100,
        defaultGrams: 500,
      }),
    ]);
    expect(result.lines[0]).toMatchObject({
      available: true,
      requestedGrams: 1200,
      includedGrams: 1200,
      includedQuantity: 12,
      currentPrice: 12,
      priceBasis: "kg",
      currentLineTotal: 14.4,
      priceDifference: 4.4,
      priceChange: "up",
    });
    expect(result.cartLines[0]).toEqual({
      id: "banana",
      qty: 12,
      seenPrice: 12,
      saleMode: "weight",
      estimatedGrams: 1200,
    });
  });

  it("peso sem gramas registradas ou modo de venda trocado fica fora", () => {
    const noGrams = order({
      items: [item({ saleMode: "weight", estimatedGrams: null, actualGrams: null })],
    });
    expect(
      buildRepurchase(noGrams, [
        product({ saleMode: "weight", pricePerKg: 10, minIncrementGrams: 100, defaultGrams: 500 }),
      ]).lines[0]?.unavailableReason,
    ).toBe("missing_weight");

    expect(
      buildRepurchase(order(), [
        product({ saleMode: "weight", pricePerKg: 10, minIncrementGrams: 100, defaultGrams: 500 }),
      ]).lines[0]?.unavailableReason,
    ).toBe("sale_mode_changed");
  });

  it("linhas duplicadas somam no carrinho e indisponível não entra no subtotal", () => {
    const duplicated = order({
      items: [
        item({ id: "a", quantity: 1, unitPrice: 20, subtotal: 20 }),
        item({ id: "b", quantity: 3, unitPrice: 20, subtotal: 60 }),
        item({
          id: "c",
          productId: "sumiu",
          name: "Sumiu",
          quantity: 1,
          unitPrice: 5,
          subtotal: 5,
        }),
      ],
    });
    const result = buildRepurchase(duplicated, [product({ price: 20, stock: 99 })]);
    expect(result.cartLines).toEqual([{ id: "arroz", qty: 4, seenPrice: 20 }]);
    expect(result.availableCount).toBe(2);
    expect(result.unavailableCount).toBe(1);
    expect(result.currentSubtotal).toBe(80);
    expect(result.priceDifference).toBe(0);
    expect(result.hasPriceChanges).toBe(false);
  });
});
