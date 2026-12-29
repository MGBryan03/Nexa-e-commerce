import { describe, expect, it } from "vitest";
import {
  clampQty,
  derivePantryAlerts,
  estimatePantryItem,
  mergePantry,
  mergePantryItems,
  normalizePantryEntry,
  normalizePantryPreferences,
  parsePantryGuestState,
  recipeCompatibility,
  replenishmentSuggestions,
  runningOut,
  serializePantryGuestState,
  type PantryEntry,
  type PantryEvent,
  type PantryOrder,
} from "./pantry-core";

const NOW = new Date("2026-12-29T12:00:00.000Z");

const entry = (over: Partial<PantryEntry> = {}): PantryEntry => ({
  clientKey: "k-arroz",
  productId: "arroz",
  manualName: null,
  nameSnapshot: "Arroz 5kg",
  qty: 2,
  unit: "un",
  category: "alimentacao",
  minQty: null,
  acquiredOn: null,
  openedOn: null,
  expiresOn: null,
  consumptionFrequencyDays: null,
  notes: null,
  source: "catalog",
  informedAt: "2026-12-29T12:00:00.000Z",
  archivedAt: null,
  createdAt: "2026-12-01T12:00:00.000Z",
  updatedAt: "2026-12-29T12:00:00.000Z",
  ...over,
});

const event = (over: Partial<PantryEvent> = {}): PantryEvent => ({
  itemClientKey: "k-arroz",
  productId: "arroz",
  nameSnapshot: "Arroz 5kg",
  kind: "consumed",
  qtyDelta: -1,
  qtyAfter: 1,
  note: null,
  occurredAt: "2026-12-20T12:00:00.000Z",
  ...over,
});

const order = (id: string, date: string, productId = "p1"): PantryOrder => ({
  id,
  label: id,
  createdAt: date,
  total: 10,
  items: [{ productId, name: "Arroz", price: 10, qty: 1 }],
});

describe("quantidade fracionada", () => {
  it("aceita fração e zero (acabou), limita a 999", () => {
    expect(clampQty(0.5)).toBe(0.5);
    expect(clampQty(0)).toBe(0);
    expect(clampQty(-3)).toBe(0);
    expect(clampQty(1500)).toBe(999);
    expect(clampQty(Number.NaN)).toBe(0);
    expect(normalizePantryEntry({ productId: "a", qty: 0.25 })?.qty).toBe(0.25);
  });

  it("produto XOR manual: produto vence, sem nenhum devolve null", () => {
    const both = normalizePantryEntry({ productId: "a", manualName: "Leite", qty: 1 });
    expect(both?.productId).toBe("a");
    expect(both?.manualName).toBeNull();
    const manual = normalizePantryEntry({ manualName: "  Ração   do cachorro ", qty: 1 });
    expect(manual?.manualName).toBe("Ração do cachorro");
    expect(manual?.source).toBe("manual");
    expect(normalizePantryEntry({ qty: 1 })).toBeNull();
    expect(normalizePantryEntry({ manualName: "   ", qty: 1 })).toBeNull();
  });

  it("data inválida não vira validade; categoria/origem novas são aceitas", () => {
    const e = normalizePantryEntry({
      manualName: "Leite",
      qty: 1,
      expiresOn: "2026-02-31",
      category: "geladeira",
      source: "favorite",
    });
    expect(e?.expiresOn).toBeNull();
    expect(e?.category).toBe("geladeira");
    expect(e?.source).toBe("favorite");
    expect(normalizePantryEntry({ productId: "a", source: "list" })?.source).toBe("list");
  });
});

describe("estado do visitante (sync)", () => {
  it("lê o formato legado {productId, qty, source} sem inventar datas", () => {
    const state = parsePantryGuestState(
      JSON.stringify([{ productId: "a", qty: 3, source: "order" }]),
    );
    expect(state.items).toHaveLength(1);
    expect(state.items[0]).toMatchObject({
      productId: "a",
      qty: 3,
      source: "order",
      clientKey: "product:a",
      informedAt: null,
      expiresOn: null,
    });
  });

  it("lixo vira estado vazio e item inválido sai fora", () => {
    expect(parsePantryGuestState("não é json").items).toEqual([]);
    expect(parsePantryGuestState(null).items).toEqual([]);
    const state = parsePantryGuestState(
      JSON.stringify({ version: 2, items: [{ qty: 1 }, { productId: "a", qty: 1 }] }),
    );
    expect(state.items.map((i) => i.productId)).toEqual(["a"]);
  });

  it("roundtrip preserva itens, eventos e preferências", () => {
    const state = parsePantryGuestState(
      serializePantryGuestState({
        version: 2,
        items: [entry({ qty: 0.5, unit: "kg", expiresOn: "2027-01-10" })],
        events: [event()],
        preferences: normalizePantryPreferences({ expiryWarningDays: 3 }),
      }),
    );
    expect(state.items[0]).toMatchObject({ qty: 0.5, unit: "kg", expiresOn: "2027-01-10" });
    expect(state.events).toHaveLength(1);
    expect(state.preferences.expiryWarningDays).toBe(3);
  });
});

describe("merge visitante -> conta", () => {
  it("mantém a maior quantidade, nunca a soma (API antiga preservada)", () => {
    const r = mergePantry(
      [entry({ qty: 2 })],
      [entry({ qty: 5, source: "order" }), entry({ clientKey: "k-b", productId: "b", qty: 1 })],
    );
    expect(r.find((e) => e.productId === "arroz")?.qty).toBe(5);
    expect(r).toHaveLength(2);
  });

  it("merge duplicado é idempotente: repetir não duplica nem muda", () => {
    const conta = [entry({ id: "uuid-1", qty: 2 })];
    const aparelho = [
      entry({ clientKey: "outra-chave", qty: 3, updatedAt: "2026-12-28T12:00:00.000Z" }),
      entry({
        clientKey: "k-leite",
        productId: null,
        manualName: "Leite",
        nameSnapshot: "Leite",
        qty: 1,
      }),
    ];
    const once = mergePantryItems(conta, aparelho);
    const twice = mergePantryItems(once, aparelho);
    const thrice = mergePantryItems(twice, conta);
    expect(once).toHaveLength(2);
    expect(twice).toEqual(once);
    expect(thrice).toEqual(once);
    // Identidade do servidor prevalece; quantidade é o maior valor.
    expect(once[0]).toMatchObject({ id: "uuid-1", clientKey: "k-arroz", qty: 3 });
  });

  it("casa item manual pelo nome normalizado (acento/caixa)", () => {
    const r = mergePantryItems(
      [entry({ clientKey: "a", productId: null, manualName: "Açúcar", qty: 1 })],
      [entry({ clientKey: "b", productId: null, manualName: "acucar", qty: 4 })],
    );
    expect(r).toHaveLength(1);
    expect(r[0]?.qty).toBe(4);
  });

  it("metadados da cópia mais recente, completando vazios da antiga", () => {
    const antiga = entry({
      qty: 9,
      category: "outros",
      expiresOn: "2027-02-01",
      minQty: 1,
      updatedAt: "2026-12-20T12:00:00.000Z",
    });
    const recente = entry({
      qty: 1,
      category: "geladeira",
      notes: "aberto",
      updatedAt: "2026-12-29T12:00:00.000Z",
    });
    const [merged] = mergePantryItems([antiga], [recente]);
    expect(merged).toMatchObject({
      qty: 9,
      category: "geladeira",
      notes: "aberto",
      expiresOn: "2027-02-01",
      minQty: 1,
    });
  });

  it("arquivado não ressuscita com cópia antiga ativa", () => {
    const arquivado = entry({ archivedAt: "2026-12-29T12:00:00.000Z" });
    const copiaAntiga = entry({ updatedAt: "2026-12-20T12:00:00.000Z", archivedAt: null });
    expect(mergePantryItems([arquivado], [copiaAntiga])[0]?.archivedAt).not.toBeNull();
    expect(mergePantryItems([copiaAntiga], [arquivado])[0]?.archivedAt).not.toBeNull();
    // Restaurado depois (cópia mais recente ativa) volta a valer.
    const restaurado = entry({ updatedAt: "2026-12-30T12:00:00.000Z", archivedAt: null });
    expect(mergePantryItems([arquivado], [restaurado])[0]?.archivedAt).toBeNull();
  });
});

describe("estimativa: informado x estimado x sem histórico", () => {
  it("sem histórico e nunca informado: dados insuficientes, sem projeção", () => {
    const est = estimatePantryItem(entry({ informedAt: null }), [], NOW);
    expect(est.status).toBe("insufficient_data");
    expect(est.estimatedQty).toBeNull();
    expect(est.runsOutOn).toBeNull();
  });

  it("informado sem ritmo: devolve o informado, sem inventar projeção", () => {
    const est = estimatePantryItem(entry({ qty: 2 }), [], NOW);
    expect(est).toMatchObject({ status: "informed", estimatedQty: 2, basis: "informed" });
  });

  it("compra/importação não prova consumo: não gera ritmo", () => {
    const compras = [
      event({ kind: "order_imported", qtyDelta: 2, occurredAt: "2026-12-01T12:00:00.000Z" }),
      event({ kind: "restocked", qtyDelta: 2, occurredAt: "2026-12-15T12:00:00.000Z" }),
      event({ kind: "added", qtyDelta: 2, occurredAt: "2026-12-20T12:00:00.000Z" }),
    ];
    const est = estimatePantryItem(entry({ informedAt: null }), compras, NOW);
    expect(est.status).toBe("insufficient_data");
    expect(est.consumptionEvents).toBe(0);
  });

  it("um único evento de consumo não basta; dois em dias distintos projetam", () => {
    const um = [event({ occurredAt: "2026-12-22T12:00:00.000Z" })];
    expect(estimatePantryItem(entry(), um, NOW).status).toBe("informed");
    const dois = [
      event({ qtyDelta: -1, occurredAt: "2026-12-15T12:00:00.000Z" }),
      event({ qtyDelta: -1, occurredAt: "2026-12-22T12:00:00.000Z" }),
    ];
    // Ritmo: 1 unidade em 7 dias. Informado 2 em 29/12 -> ~14 dias restantes.
    const est = estimatePantryItem(entry({ qty: 2 }), dois, NOW);
    expect(est).toMatchObject({
      status: "estimated",
      basis: "consumption_events",
      consumptionEvents: 2,
      estimatedQty: 2,
      daysRemaining: 14,
    });
  });

  it("frequência informada projeta e desconta o tempo desde o informe", () => {
    const item = entry({
      qty: 2,
      unit: "kg",
      consumptionFrequencyDays: 7,
      informedAt: "2026-12-22T12:00:00.000Z",
    });
    const est = estimatePantryItem(item, [], NOW);
    expect(est).toMatchObject({ status: "estimated", basis: "frequency", estimatedQty: 1 });
    expect(est.daysRemaining).toBe(7);
  });

  it("acabou e arquivado têm estado próprio", () => {
    expect(estimatePantryItem(entry({ qty: 0 }), [], NOW).status).toBe("empty");
    expect(
      estimatePantryItem(entry({ archivedAt: "2026-12-29T12:00:00.000Z" }), [], NOW).status,
    ).toBe("archived");
  });
});

describe("alertas e sugestões", () => {
  it("validade só alerta quando informada (nunca deduzida da compra)", () => {
    const semValidade = entry({ acquiredOn: "2026-01-01", openedOn: "2026-01-02" });
    expect(derivePantryAlerts([semValidade], [], null, NOW)).toEqual([]);
    const vencendo = entry({ expiresOn: "2027-01-02" });
    expect(derivePantryAlerts([vencendo], [], null, NOW)[0]).toMatchObject({
      kind: "expiring",
      daysToExpiry: 4,
    });
    const vencido = entry({ expiresOn: "2026-12-28" });
    expect(derivePantryAlerts([vencido], [], null, NOW)[0]).toMatchObject({
      kind: "expired",
      severity: "critical",
    });
    // Fora da janela configurada não alerta.
    expect(derivePantryAlerts([vencendo], [], { expiryWarningDays: 2 }, NOW)).toEqual([]);
  });

  it("respeita preferências: chave geral e toggles por tipo", () => {
    const vencido = entry({ expiresOn: "2026-12-28" });
    expect(derivePantryAlerts([vencido], [], { alertsEnabled: false }, NOW)).toEqual([]);
    expect(derivePantryAlerts([vencido], [], { expiryAlerts: false }, NOW)).toEqual([]);
    const acabou = entry({ qty: 0 });
    expect(derivePantryAlerts([acabou], [], null, NOW)[0]?.kind).toBe("repurchase");
    expect(derivePantryAlerts([acabou], [], { repurchaseAlerts: false }, NOW)).toEqual([]);
  });

  it("abaixo do mínimo e acabando (projeção) alertam; arquivado nunca", () => {
    const minimo = entry({ qty: 0.5, minQty: 1 });
    expect(derivePantryAlerts([minimo], [], null, NOW).map((a) => a.kind)).toEqual([
      "below_minimum",
    ]);
    const acabando = entry({ qty: 1, consumptionFrequencyDays: 3 });
    expect(derivePantryAlerts([acabando], [], null, NOW).map((a) => a.kind)).toEqual([
      "running_out",
    ]);
    const arquivado = entry({
      qty: 0,
      expiresOn: "2026-12-01",
      archivedAt: "2026-12-29T12:00:00.000Z",
    });
    expect(derivePantryAlerts([arquivado], [], null, NOW)).toEqual([]);
    expect(replenishmentSuggestions([arquivado], [], null, NOW)).toEqual([]);
  });

  it("sugestões de recompra repõem até o mínimo e ignoram item tranquilo", () => {
    const items = [
      entry({ clientKey: "a", productId: "a", qty: 0, minQty: 2 }),
      entry({ clientKey: "b", productId: "b", qty: 0.5, minQty: 2 }),
      entry({ clientKey: "c", productId: "c", qty: 10 }),
    ];
    const s = replenishmentSuggestions(items, [], null, NOW);
    expect(s).toHaveLength(2);
    expect(s[0]).toMatchObject({ productId: "a", reason: "empty", suggestedQty: 2 });
    expect(s[1]).toMatchObject({ productId: "b", reason: "below_minimum", suggestedQty: 2 });
  });
});

describe("compatibilidade com receita", () => {
  it("casa por produto e por nome, sem contar vencido/arquivado como 'tem'", () => {
    const items = [
      entry({ qty: 2, unit: "kg" }),
      entry({
        clientKey: "k-leite",
        productId: null,
        manualName: "Leite",
        nameSnapshot: "Leite",
        qty: 1,
        expiresOn: "2026-12-28",
      }),
      entry({
        clientKey: "k-ovo",
        productId: null,
        manualName: "Ovo",
        nameSnapshot: "Ovo",
        qty: 12,
        archivedAt: "2026-12-29T12:00:00.000Z",
      }),
    ];
    const compat = recipeCompatibility(
      items,
      {
        ingredients: [
          { name: "Arroz", productId: "arroz", amount: 0.5, unit: "kg" },
          { name: "leite", amount: 1, unit: "l" },
          { name: "Ovo", amount: 2, unit: "un" },
          { name: "Queijo", amount: 200, unit: "g" },
        ],
      },
      NOW,
    );
    expect(compat.lines.map((l) => l.status)).toEqual(["have", "expired", "archived", "missing"]);
    expect(compat).toMatchObject({ total: 4, have: 1, missing: 3, score: 0.25 });
  });

  it("tem pouco quando a quantidade na mesma unidade não cobre a receita", () => {
    const compat = recipeCompatibility(
      [entry({ qty: 0.3, unit: "kg" })],
      { ingredients: [{ name: "Arroz", productId: "arroz", amount: 0.5, unit: "kg" }] },
      NOW,
    );
    expect(compat.lines[0]?.status).toBe("low");
    expect(compat.score).toBe(0.5);
  });
});

describe("legado: pode estar acabando pelos pedidos", () => {
  it("uma única compra nunca gera alerta", () => {
    expect(runningOut([order("1", "2026-01-01")], new Date("2026-12-01"))).toEqual([]);
  });
  it("compras a cada 10 dias: alerta quando passam 10 dias da última", () => {
    const orders = [order("1", "2026-01-01"), order("2", "2026-01-11")];
    expect(runningOut(orders, new Date("2026-01-20"))).toEqual([]);
    expect(runningOut(orders, new Date("2026-01-21"))[0]?.avgDays).toBe(10);
  });
});
