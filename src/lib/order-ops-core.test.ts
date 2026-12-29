import { describe, expect, it } from "vitest";
import {
  DEFAULT_ALERT_PREFS,
  NO_DEPARTMENT_LABEL,
  OPS_STATUSES,
  OPS_STATUS_LABELS,
  OPS_TRANSITIONS,
  allowedTransitions,
  barcodeMatch,
  canTransition,
  detectNewOrders,
  derivePriority,
  filterOrders,
  groupPickingByDepartment,
  isOpsStatus,
  isStaleVersion,
  isTerminalStatus,
  itemPickingState,
  legacyToOps,
  normalizeBarcode,
  opsStatusLabel,
  opsToLegacy,
  parseAlertPrefs,
  pickingProgress,
  priceDiffCents,
  sortPriority,
  substitutionAction,
  validatePickedQty,
  weightApprovalNeeded,
  type OrderOpsSummary,
  type PickingItem,
} from "./order-ops-core";

function order(partial: Partial<OrderOpsSummary> & { id: string }): OrderOpsSummary {
  return {
    status: "received",
    createdAt: "2026-12-29T10:00:00.000Z",
    fulfillment: "delivery",
    ...partial,
  };
}

describe("status operacionais e rótulos", () => {
  it("tem os 11 status do contrato, todos com rótulo PT", () => {
    expect(OPS_STATUSES).toEqual([
      "received",
      "awaiting_payment",
      "confirmed",
      "picking",
      "awaiting_substitution",
      "checked",
      "packed",
      "ready",
      "out_for_delivery",
      "delivered",
      "cancelled",
    ]);
    for (const status of OPS_STATUSES) {
      expect(OPS_STATUS_LABELS[status]).toBeTruthy();
    }
    expect(OPS_STATUS_LABELS.awaiting_payment).toBe("Aguardando pagamento");
    expect(OPS_STATUS_LABELS.out_for_delivery).toBe("Saiu para entrega");
  });

  it("isOpsStatus e opsStatusLabel não quebram com desconhecido", () => {
    expect(isOpsStatus("picking")).toBe(true);
    expect(isOpsStatus("preparing")).toBe(false);
    expect(isOpsStatus(null)).toBe(false);
    expect(opsStatusLabel("checked")).toBe("Conferido");
    expect(opsStatusLabel("qualquer")).toBe("qualquer");
  });
});

describe("ponte legado ↔ operacional", () => {
  it("legacyToOps mapeia o contrato inteiro", () => {
    expect(legacyToOps("pending_confirmation")).toBe("received");
    expect(legacyToOps("preparing")).toBe("picking");
    expect(legacyToOps("ready_for_delivery")).toBe("ready");
    expect(legacyToOps("confirmed")).toBe("confirmed");
    expect(legacyToOps("out_for_delivery")).toBe("out_for_delivery");
    expect(legacyToOps("delivered")).toBe("delivered");
    expect(legacyToOps("cancelled")).toBe("cancelled");
  });

  it("legacyToOps: desconhecido/vazio → null, caixa/espaço tolerados", () => {
    expect(legacyToOps("shipped")).toBeNull();
    expect(legacyToOps("")).toBeNull();
    expect(legacyToOps(null)).toBeNull();
    expect(legacyToOps(undefined)).toBeNull();
    expect(legacyToOps("  Preparing ")).toBe("picking");
  });

  it("opsToLegacy colapsa os status operacionais no legado certo", () => {
    expect(opsToLegacy("received")).toBe("pending_confirmation");
    expect(opsToLegacy("awaiting_payment")).toBe("pending_confirmation");
    expect(opsToLegacy("confirmed")).toBe("confirmed");
    expect(opsToLegacy("picking")).toBe("preparing");
    expect(opsToLegacy("awaiting_substitution")).toBe("preparing");
    expect(opsToLegacy("checked")).toBe("preparing");
    expect(opsToLegacy("packed")).toBe("preparing");
    expect(opsToLegacy("ready")).toBe("ready_for_delivery");
    expect(opsToLegacy("out_for_delivery")).toBe("out_for_delivery");
    expect(opsToLegacy("delivered")).toBe("delivered");
    expect(opsToLegacy("cancelled")).toBe("cancelled");
  });
});

describe("transições", () => {
  it("fluxo feliz de entrega ponta a ponta", () => {
    const flow = [
      "received",
      "awaiting_payment",
      "confirmed",
      "picking",
      "checked",
      "packed",
      "ready",
      "out_for_delivery",
      "delivered",
    ] as const;
    for (let i = 0; i < flow.length - 1; i++) {
      expect(canTransition(flow[i]!, flow[i + 1]!, "delivery")).toBe(true);
    }
  });

  it("received pode confirmar direto (pagamento na entrega)", () => {
    expect(canTransition("received", "confirmed")).toBe(true);
    expect(canTransition("received", "picking")).toBe(false);
  });

  it("substituição volta para separação; conferência pode voltar", () => {
    expect(canTransition("picking", "awaiting_substitution")).toBe(true);
    expect(canTransition("awaiting_substitution", "picking")).toBe(true);
    expect(canTransition("awaiting_substitution", "checked")).toBe(false);
    expect(canTransition("checked", "packed")).toBe(true);
    expect(canTransition("checked", "picking")).toBe(true);
    expect(canTransition("packed", "picking")).toBe(false);
  });

  it("cancelamento permitido até ready, proibido depois que saiu", () => {
    for (const from of [
      "received",
      "awaiting_payment",
      "confirmed",
      "picking",
      "awaiting_substitution",
      "checked",
      "packed",
      "ready",
    ] as const) {
      expect(canTransition(from, "cancelled")).toBe(true);
    }
    expect(canTransition("out_for_delivery", "cancelled")).toBe(false);
    expect(canTransition("out_for_delivery", "delivered")).toBe(true);
  });

  it("terminais não têm saída e auto-transição é proibida", () => {
    expect(isTerminalStatus("delivered")).toBe(true);
    expect(isTerminalStatus("cancelled")).toBe(true);
    expect(isTerminalStatus("ready")).toBe(false);
    for (const status of OPS_STATUSES) {
      expect(canTransition(status, status)).toBe(false);
      if (isTerminalStatus(status)) expect(OPS_TRANSITIONS[status]).toEqual([]);
    }
    expect(canTransition("delivered", "received")).toBe(false);
    expect(canTransition("cancelled", "confirmed")).toBe(false);
  });

  it("guarda de fulfillment em ready: delivered só retirada, out só entrega", () => {
    expect(canTransition("ready", "delivered", "pickup")).toBe(true);
    expect(canTransition("ready", "delivered", "delivery")).toBe(false);
    expect(canTransition("ready", "out_for_delivery", "delivery")).toBe(true);
    expect(canTransition("ready", "out_for_delivery", "pickup")).toBe(false);
    expect(canTransition("ready", "cancelled", "pickup")).toBe(true);
    // Sem fulfillment informado: só a estrutura (documentado).
    expect(canTransition("ready", "delivered")).toBe(true);
    expect(canTransition("ready", "out_for_delivery")).toBe(true);
  });

  it("allowedTransitions já aplica a guarda", () => {
    expect(allowedTransitions("ready", "pickup")).toEqual(["delivered", "cancelled"]);
    expect(allowedTransitions("ready", "delivery")).toEqual(["out_for_delivery", "cancelled"]);
    expect(allowedTransitions("delivered")).toEqual([]);
    expect(allowedTransitions("picking")).toEqual([
      "awaiting_substitution",
      "checked",
      "cancelled",
    ]);
  });
});

describe("filterOrders", () => {
  const orders: OrderOpsSummary[] = [
    order({
      id: "a1",
      status: "received",
      createdAt: "2026-12-29T08:00:00.000Z",
      customerName: "José Ávila",
      paymentStatus: "pending",
      paymentMethod: "pix",
      assigneeId: null,
      priority: "high",
    }),
    order({
      id: "a2",
      status: "picking",
      createdAt: "2026-12-29T09:30:00.000Z",
      customerName: "Maria Souza",
      paymentStatus: "paid",
      paymentMethod: "card",
      assigneeId: "op-1",
    }),
    order({
      id: "a3",
      status: "ready",
      createdAt: "2026-12-28T18:00:00.000Z",
      customerName: "Josefa Lima",
      paymentStatus: "paid",
      paymentMethod: "pix",
      fulfillment: "pickup",
      assigneeId: "op-2",
      priority: "low",
    }),
    order({
      id: "a4",
      status: "cancelled",
      createdAt: "2026-12-27T12:00:00.000Z",
      customerName: null,
      paymentStatus: "refunded",
      paymentMethod: "cash",
    }),
  ];
  const ids = (list: OrderOpsSummary[]) => list.map((o) => o.id);

  it("sem filtros devolve todos (cópia, sem mutar)", () => {
    const result = filterOrders(orders, {});
    expect(ids(result)).toEqual(["a1", "a2", "a3", "a4"]);
    expect(result).not.toBe(orders);
  });

  it("status único e lista", () => {
    expect(ids(filterOrders(orders, { status: "picking" }))).toEqual(["a2"]);
    expect(ids(filterOrders(orders, { status: ["received", "ready"] }))).toEqual(["a1", "a3"]);
  });

  it("data ISO: instante inclusivo e só-data (UTC)", () => {
    expect(ids(filterOrders(orders, { dateFrom: "2026-12-29T09:30:00.000Z" }))).toEqual(["a2"]);
    expect(ids(filterOrders(orders, { dateTo: "2026-12-28T18:00:00.000Z" }))).toEqual(["a3", "a4"]);
    expect(ids(filterOrders(orders, { dateFrom: "2026-12-29", dateTo: "2026-12-29" }))).toEqual([
      "a1",
      "a2",
    ]);
    expect(ids(filterOrders(orders, { dateFrom: "lixo" }))).toEqual(["a1", "a2", "a3", "a4"]);
  });

  it("cliente sem caixa/acento, e pelo id", () => {
    expect(ids(filterOrders(orders, { customer: "jose avila" }))).toEqual(["a1"]);
    expect(ids(filterOrders(orders, { customer: "JOSE" }))).toEqual(["a1", "a3"]);
    expect(ids(filterOrders(orders, { customer: "a4" }))).toEqual(["a4"]);
    expect(ids(filterOrders(orders, { customer: "ninguém" }))).toEqual([]);
  });

  it("pagamento financeiro + método, exatos sem caixa", () => {
    expect(ids(filterOrders(orders, { paymentStatus: "PAID" }))).toEqual(["a2", "a3"]);
    expect(ids(filterOrders(orders, { paymentStatus: ["pending", "refunded"] }))).toEqual([
      "a1",
      "a4",
    ]);
    expect(ids(filterOrders(orders, { paymentMethod: "pix" }))).toEqual(["a1", "a3"]);
    expect(ids(filterOrders(orders, { paymentStatus: "paid", paymentMethod: "pix" }))).toEqual([
      "a3",
    ]);
  });

  it("fulfillment, responsável (null = sem responsável) e prioridade", () => {
    expect(ids(filterOrders(orders, { fulfillment: "pickup" }))).toEqual(["a3"]);
    expect(ids(filterOrders(orders, { assigneeId: "op-1" }))).toEqual(["a2"]);
    expect(ids(filterOrders(orders, { assigneeId: null }))).toEqual(["a1", "a4"]);
    expect(ids(filterOrders(orders, { priority: "high" }))).toEqual(["a1"]);
    // Sem prioridade marcada conta como normal.
    expect(ids(filterOrders(orders, { priority: "normal" }))).toEqual(["a2", "a4"]);
  });

  it("filtros combinam com E", () => {
    expect(
      ids(filterOrders(orders, { status: ["received", "ready"], paymentMethod: "pix" })),
    ).toEqual(["a1", "a3"]);
    expect(ids(filterOrders(orders, { status: "ready", fulfillment: "delivery" }))).toEqual([]);
  });
});

describe("sortPriority e derivePriority", () => {
  it("alta > normal > baixa; dentro, mais antigo primeiro; não muta", () => {
    const list = [
      order({ id: "low-old", priority: "low", createdAt: "2026-12-29T06:00:00.000Z" }),
      order({ id: "normal-new", createdAt: "2026-12-29T11:00:00.000Z" }),
      order({ id: "high-new", priority: "high", createdAt: "2026-12-29T11:30:00.000Z" }),
      order({ id: "normal-old", priority: "normal", createdAt: "2026-12-29T07:00:00.000Z" }),
      order({ id: "high-old", priority: "high", createdAt: "2026-12-29T06:30:00.000Z" }),
    ];
    const sorted = sortPriority(list);
    expect(sorted.map((o) => o.id)).toEqual([
      "high-old",
      "high-new",
      "normal-old",
      "normal-new",
      "low-old",
    ]);
    expect(list[0]!.id).toBe("low-old");
  });

  it("pedido antigo em espera vira high; novo não; limite configurável", () => {
    const now = "2026-12-29T12:00:00.000Z";
    const old = order({ id: "x", status: "received", createdAt: "2026-12-29T11:00:00.000Z" });
    const fresh = order({
      id: "y",
      status: "awaiting_payment",
      createdAt: "2026-12-29T11:45:00.000Z",
    });
    expect(derivePriority(old, now)).toBe("high"); // 60min > 30 padrão
    expect(derivePriority(fresh, now)).toBe("normal"); // 15min
    expect(derivePriority(fresh, now, { thresholdMinutes: 10 })).toBe("high");
    expect(derivePriority(old, now, { thresholdMinutes: 120 })).toBe("normal");
    // Exatamente no limite ainda não escala (é "mais que X").
    const borderline = order({
      id: "z",
      status: "received",
      createdAt: "2026-12-29T11:30:00.000Z",
    });
    expect(derivePriority(borderline, now)).toBe("normal");
  });

  it("status fora de espera não escala por idade; prioridade marcada é respeitada", () => {
    const now = new Date("2026-12-29T12:00:00.000Z");
    const pickingOld = order({ id: "p", status: "picking", createdAt: "2026-12-29T08:00:00.000Z" });
    expect(derivePriority(pickingOld, now)).toBe("normal");
    expect(derivePriority({ ...pickingOld, priority: "low" }, now)).toBe("low");
    expect(derivePriority({ ...pickingOld, priority: "high" }, now)).toBe("high");
    const deliveredOld = order({
      id: "d",
      status: "delivered",
      createdAt: "2026-12-20T08:00:00.000Z",
    });
    expect(derivePriority(deliveredOld, now)).toBe("normal");
    // Aguardando substituição também é espera (configurável).
    const subOld = order({
      id: "s",
      status: "awaiting_substitution",
      createdAt: "2026-12-29T10:00:00.000Z",
    });
    expect(derivePriority(subOld, now)).toBe("high");
    expect(derivePriority(subOld, now, { escalateStatuses: ["received"] })).toBe("normal");
  });

  it("data inválida/futura não inventa prioridade", () => {
    const now = "2026-12-29T12:00:00.000Z";
    expect(derivePriority(order({ id: "i", createdAt: "não-é-data" }), now)).toBe("normal");
    expect(derivePriority(order({ id: "f", createdAt: "2026-12-29T13:00:00.000Z" }), now)).toBe(
      "normal",
    );
  });
});

describe("detectNewOrders", () => {
  it("só os ids desconhecidos, na ordem, sem duplicar", () => {
    const incoming = [
      order({ id: "1" }),
      order({ id: "2" }),
      order({ id: "3" }),
      order({ id: "2" }),
    ];
    expect(detectNewOrders(["1"], incoming).map((o) => o.id)).toEqual(["2", "3"]);
    expect(detectNewOrders(new Set(["1", "2", "3"]), incoming)).toEqual([]);
    expect(detectNewOrders([], incoming).map((o) => o.id)).toEqual(["1", "2", "3"]);
    expect(detectNewOrders(["1"], [])).toEqual([]);
  });
});

describe("picking: agrupamento, progresso parcial e indisponível", () => {
  const items: PickingItem[] = [
    { id: "i1", name: "Arroz 5kg", department: "Mercearia", requestedQty: 2, pickedQty: 2 },
    { id: "i2", name: "Feijão 1kg", department: "Mercearia", requestedQty: 4, pickedQty: 1 },
    {
      id: "i3",
      name: "Leite 1L",
      department: "Frios",
      requestedQty: 6,
      pickedQty: 0,
      unavailable: true,
    },
    { id: "i4", name: "Pão francês", department: null, requestedQty: 10, pickedQty: 10 },
    { id: "i5", name: "Item sem depto", department: "  ", requestedQty: 1 },
  ];

  it("agrupa por departamento com fallback e progresso por grupo", () => {
    const groups = groupPickingByDepartment(items);
    expect(groups.map((g) => g.department)).toEqual(["Mercearia", "Frios", NO_DEPARTMENT_LABEL]);
    expect(groups[0]!.items.map((i) => i.id)).toEqual(["i1", "i2"]);
    expect(groups[2]!.items.map((i) => i.id)).toEqual(["i4", "i5"]);
    expect(groups[0]!.progress.partial).toBe(true);
    expect(groups[1]!.progress.unavailableItems).toBe(1);
  });

  it("progresso parcial: percent é média por item, contagens batem", () => {
    const progress = pickingProgress(items);
    expect(progress.requested).toBe(23);
    expect(progress.picked).toBe(13);
    expect(progress.remaining).toBe(10);
    // (100 + 25 + 0 + 100 + 0) / 5 = 45
    expect(progress.percent).toBe(45);
    expect(progress.complete).toBe(false);
    expect(progress.partial).toBe(true);
    expect(progress.completedItems).toBe(2);
    expect(progress.unavailableItems).toBe(1);
    expect(progress.itemCount).toBe(5);
  });

  it("completo, vazio e item separado além do pedido (limitado)", () => {
    const done = pickingProgress([{ id: "a", name: "A", requestedQty: 2, pickedQty: 5 }]);
    expect(done).toMatchObject({ picked: 2, percent: 100, complete: true, partial: false });
    expect(pickingProgress([])).toMatchObject({ percent: 100, complete: true, partial: false });
    const untouched = pickingProgress([{ id: "a", name: "A", requestedQty: 2 }]);
    expect(untouched).toMatchObject({ percent: 0, complete: false, partial: false });
  });

  it("estado do item: pendente/parcial/completo/indisponível", () => {
    expect(itemPickingState({ id: "a", name: "A", requestedQty: 3 })).toBe("pending");
    expect(itemPickingState({ id: "a", name: "A", requestedQty: 3, pickedQty: 1 })).toBe("partial");
    expect(itemPickingState({ id: "a", name: "A", requestedQty: 3, pickedQty: 3 })).toBe(
      "complete",
    );
    expect(
      itemPickingState({ id: "a", name: "A", requestedQty: 3, pickedQty: 1, unavailable: true }),
    ).toBe("unavailable");
    // Separou tudo: completo vence o marcador de indisponível.
    expect(
      itemPickingState({ id: "a", name: "A", requestedQty: 3, pickedQty: 3, unavailable: true }),
    ).toBe("complete");
  });

  it("progresso mistura unidade e gramas sem distorcer o percent", () => {
    const mixed = pickingProgress([
      { id: "a", name: "Unidade", requestedQty: 2, pickedQty: 2 },
      { id: "b", name: "Queijo", requestedQty: 500, pickedQty: 250, unit: "grams" },
    ]);
    expect(mixed.percent).toBe(75);
    expect(mixed.partial).toBe(true);
  });
});

describe("validatePickedQty", () => {
  it("unidade: 0..pedido inteiro", () => {
    expect(validatePickedQty(3, 0)).toEqual({ ok: true });
    expect(validatePickedQty(3, 3)).toEqual({ ok: true });
    expect(validatePickedQty(3, 2)).toEqual({ ok: true });
    expect(validatePickedQty(3, 4)).toEqual({ ok: false, reason: "exceeds_requested" });
    expect(validatePickedQty(3, -1)).toEqual({ ok: false, reason: "negative" });
    expect(validatePickedQty(3, 1.5)).toEqual({ ok: false, reason: "not_integer" });
  });

  it("gramas: fracionado permitido, teto continua valendo", () => {
    expect(validatePickedQty(500, 487.5, "grams")).toEqual({ ok: true });
    expect(validatePickedQty(500, 500, "grams")).toEqual({ ok: true });
    expect(validatePickedQty(500, 500.1, "grams")).toEqual({
      ok: false,
      reason: "exceeds_requested",
    });
    expect(validatePickedQty(500, -0.1, "grams")).toEqual({ ok: false, reason: "negative" });
  });

  it("entradas inválidas", () => {
    expect(validatePickedQty(0, 0)).toEqual({ ok: true });
    expect(validatePickedQty(-1, 0)).toEqual({ ok: false, reason: "invalid_requested" });
    expect(validatePickedQty(Number.NaN, 0)).toEqual({ ok: false, reason: "invalid_requested" });
    expect(validatePickedQty(2.5, 1)).toEqual({ ok: false, reason: "invalid_requested" });
    expect(validatePickedQty(3, Number.NaN)).toEqual({ ok: false, reason: "invalid_picked" });
    expect(validatePickedQty(3, Number.POSITIVE_INFINITY)).toEqual({
      ok: false,
      reason: "invalid_picked",
    });
  });
});

describe("barcodeMatch (EAN/SKU normalizado)", () => {
  const item = { barcode: "7891000100103", sku: "ARR-5KG" };

  it("EAN exato e SKU sem caixa/hífen/espaço", () => {
    expect(barcodeMatch(item, "7891000100103")).toBe(true);
    expect(barcodeMatch(item, "arr 5kg")).toBe(true);
    expect(barcodeMatch(item, "ARR5KG")).toBe(true);
    expect(barcodeMatch(item, "7891000100104")).toBe(false);
    expect(barcodeMatch(item, "FEI-1KG")).toBe(false);
  });

  it("UPC-A (12) confere com EAN-13 (zero à esquerda)", () => {
    expect(barcodeMatch({ barcode: "012345678905" }, "12345678905")).toBe(true);
    expect(barcodeMatch("012345678905", "012345678905")).toBe(true);
  });

  it("formas de entrada e leitura vazia", () => {
    expect(barcodeMatch(["ABC-1", null, undefined], "abc1")).toBe(true);
    expect(barcodeMatch({ ean: "7891234567890" }, "7891234567890")).toBe(true);
    expect(barcodeMatch(item, "")).toBe(false);
    expect(barcodeMatch(item, "   ")).toBe(false);
    expect(barcodeMatch({}, "7891000100103")).toBe(false);
    expect(normalizeBarcode(" ab-c_d.e ")).toBe("ABCDE");
  });
});

describe("substituição", () => {
  it("preferência → ação; desconhecida exige aprovação (nunca automática)", () => {
    expect(substitutionAction("contact_me")).toBe("require_approval");
    expect(substitutionAction("replace_similar")).toBe("auto_equivalent");
    expect(substitutionAction("remove_item")).toBe("remove");
    expect(substitutionAction(null)).toBe("require_approval");
    expect(substitutionAction(undefined)).toBe("require_approval");
    expect(substitutionAction("qualquer")).toBe("require_approval");
  });

  it("priceDiffCents: sinal e arredondamento", () => {
    expect(priceDiffCents(1000, 1250)).toBe(250);
    expect(priceDiffCents(1000, 800)).toBe(-200);
    expect(priceDiffCents(1000, 1000)).toBe(0);
    expect(priceDiffCents(999.6, 1000.4)).toBe(1);
  });

  it("peso: tolerância zero exige aprovação em qualquer diferença", () => {
    expect(weightApprovalNeeded(500, 500, 0)).toBe(false);
    expect(weightApprovalNeeded(500, 501, 0)).toBe(true);
    expect(weightApprovalNeeded(500, 499, 0)).toBe(true);
  });

  it("peso: dentro da tolerância passa, na borda passa, fora exige", () => {
    expect(weightApprovalNeeded(1000, 1050, 10)).toBe(false);
    expect(weightApprovalNeeded(1000, 1100, 10)).toBe(false);
    expect(weightApprovalNeeded(1000, 900, 10)).toBe(false);
    expect(weightApprovalNeeded(1000, 1101, 10)).toBe(true);
    expect(weightApprovalNeeded(1000, 899, 10)).toBe(true);
  });

  it("peso: estimado zero e entradas inválidas exigem aprovação", () => {
    expect(weightApprovalNeeded(0, 0, 10)).toBe(false);
    expect(weightApprovalNeeded(0, 100, 10)).toBe(true);
    expect(weightApprovalNeeded(Number.NaN, 500, 10)).toBe(true);
    expect(weightApprovalNeeded(500, -1, 10)).toBe(true);
    expect(weightApprovalNeeded(500, 500, Number.NaN)).toBe(true);
  });
});

describe("concorrência otimista", () => {
  it("versão igual está fresca; diferente está velha", () => {
    expect(isStaleVersion(3, 3)).toBe(false);
    expect(isStaleVersion(3, 4)).toBe(true);
    expect(isStaleVersion(4, 3)).toBe(true);
    expect(isStaleVersion(0, 0)).toBe(false);
  });

  it("versão ausente de qualquer lado conta como velha (força recarregar)", () => {
    expect(isStaleVersion(undefined, 3)).toBe(true);
    expect(isStaleVersion(3, undefined)).toBe(true);
    expect(isStaleVersion(null, null)).toBe(true);
  });
});

describe("parseAlertPrefs (localStorage seguro)", () => {
  it("JSON válido completo e parcial", () => {
    expect(parseAlertPrefs('{"newOrders":false,"sound":false,"browserNotification":true}')).toEqual(
      { newOrders: false, sound: false, browserNotification: true },
    );
    expect(parseAlertPrefs('{"sound":false}')).toEqual({
      ...DEFAULT_ALERT_PREFS,
      sound: false,
    });
  });

  it("lixo, vazio e não-objeto caem no padrão sem quebrar", () => {
    expect(parseAlertPrefs(null)).toEqual(DEFAULT_ALERT_PREFS);
    expect(parseAlertPrefs(undefined)).toEqual(DEFAULT_ALERT_PREFS);
    expect(parseAlertPrefs("")).toEqual(DEFAULT_ALERT_PREFS);
    expect(parseAlertPrefs("{quebrado")).toEqual(DEFAULT_ALERT_PREFS);
    expect(parseAlertPrefs('"texto"')).toEqual(DEFAULT_ALERT_PREFS);
    expect(parseAlertPrefs("[1,2]")).toEqual(DEFAULT_ALERT_PREFS);
    expect(parseAlertPrefs("42")).toEqual(DEFAULT_ALERT_PREFS);
  });

  it("tipo errado cai no padrão campo a campo; chave extra é ignorada", () => {
    expect(parseAlertPrefs('{"sound":"sim","newOrders":false,"extra":1}')).toEqual({
      newOrders: false,
      sound: DEFAULT_ALERT_PREFS.sound,
      browserNotification: DEFAULT_ALERT_PREFS.browserNotification,
    });
  });
});
