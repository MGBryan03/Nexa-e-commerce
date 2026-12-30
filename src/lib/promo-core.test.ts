import { describe, expect, it } from "vitest";
import {
  belowCostWarning,
  evaluatePromotions,
  percentOfCents,
  promoStatus,
  promotionGateReason,
  type PromoLine,
  type Promotion,
} from "./promo-core";

// 2026-12-29T15:00Z = terça-feira 12:00 em America/Sao_Paulo (UTC-3).
const NOW = new Date("2026-12-29T15:00:00.000Z");

const promo = (partial: Partial<Promotion>): Promotion => ({
  id: "p1",
  name: "Promo",
  type: "percent",
  percentBps: 1000,
  startsAt: "2026-12-01T00:00:00.000Z",
  endsAt: "2027-01-31T23:59:59.000Z",
  timezone: "America/Sao_Paulo",
  audience: "all",
  priority: 1,
  stackable: true,
  active: true,
  ...partial,
});

const line = (partial: Partial<PromoLine>): PromoLine => ({
  productId: "a",
  qty: 1,
  unitPriceCents: 1000,
  ...partial,
});

const run = (
  promotions: Promotion[],
  lines: PromoLine[] = [line({})],
  extra: Partial<Parameters<typeof evaluatePromotions>[0]> = {},
) =>
  evaluatePromotions({
    lines,
    promotions,
    isFirstPurchase: false,
    deliveryFeeCents: 0,
    now: NOW,
    ...extra,
  });

describe("percentual e arredondamento half-up por linha", () => {
  it("10% sobre a linha, half-up (33,5 → 34)", () => {
    const r = run([promo({})], [line({ unitPriceCents: 335 })]);
    expect(r.discountCents).toBe(34);
    expect(r.lineDiscounts).toEqual({ a: 34 });
    expect(r.totalCents).toBe(301);
  });

  it("arredonda por linha, não sobre o total (34 + 34, não 67)", () => {
    const r = run(
      [promo({})],
      [
        line({ productId: "a", unitPriceCents: 335 }),
        line({ productId: "b", unitPriceCents: 335 }),
      ],
    );
    expect(r.discountCents).toBe(68);
    expect(r.lineDiscounts).toEqual({ a: 34, b: 34 });
  });

  it("percentOfCents é exato e clampado", () => {
    expect(percentOfCents(999, 3333)).toBe(333);
    expect(percentOfCents(1000, 15000)).toBe(1000);
    expect(percentOfCents(1000, -500)).toBe(0);
    expect(percentOfCents(-1000, 1000)).toBe(0);
  });

  it("escopo por produto e por categoria", () => {
    const lines = [
      line({ productId: "a", categoryId: "bebidas" }),
      line({ productId: "b", categoryId: "mercearia" }),
    ];
    expect(run([promo({ productIds: ["a"] })], lines).discountCents).toBe(100);
    expect(run([promo({ categoryIds: ["mercearia"] })], lines).discountCents).toBe(100);
    const none = run([promo({ productIds: ["zzz"] })], lines);
    expect(none.discountCents).toBe(0);
    expect(none.rejected[0]?.reason).toBe("no_eligible_items");
  });

  it("linha por peso usa o preço unitário já convertido", () => {
    const r = run([promo({})], [line({ qty: 2, unitPriceCents: 500, weightGrams: 800 })]);
    expect(r.subtotalCents).toBe(1000);
    expect(r.discountCents).toBe(100);
  });
});

describe("valor fixo", () => {
  it("distribui proporcionalmente fechando a soma exata", () => {
    const r = run(
      [promo({ type: "fixed", percentBps: undefined, amountCents: 100 })],
      [
        line({ productId: "a", unitPriceCents: 333 }),
        line({ productId: "b", unitPriceCents: 333 }),
        line({ productId: "c", unitPriceCents: 334 }),
      ],
    );
    expect(r.discountCents).toBe(100);
    expect(r.lineDiscounts).toEqual({ a: 33, b: 33, c: 34 });
  });

  it("nunca passa do subtotal nem deixa total negativo", () => {
    const r = run(
      [promo({ type: "fixed", percentBps: undefined, amountCents: 999_999 })],
      [line({})],
      { deliveryFeeCents: 500 },
    );
    expect(r.discountCents).toBe(1000);
    expect(r.totalCents).toBe(500);
  });
});

describe("preço promocional", () => {
  it("reprecifica a unidade", () => {
    const r = run(
      [promo({ type: "promo_price", percentBps: undefined, promoPriceCents: 799 })],
      [line({ qty: 3 })],
    );
    expect(r.discountCents).toBe(603);
  });

  it("preço promo maior que o atual não gera desconto", () => {
    const r = run([promo({ type: "promo_price", percentBps: undefined, promoPriceCents: 1200 })]);
    expect(r.discountCents).toBe(0);
    expect(r.rejected[0]?.reason).toBe("no_discount");
  });

  it("empilhado após percentual, só abate até o preço promo", () => {
    const r = run([
      promo({ id: "pct", priority: 10 }),
      promo({
        id: "pp",
        type: "promo_price",
        percentBps: undefined,
        promoPriceCents: 850,
        priority: 1,
      }),
    ]);
    // 10% de 1000 = 100 (restam 900); preço promo 850 abate mais 50.
    expect(r.discountCents).toBe(150);
  });
});

describe("leve X pague Y", () => {
  const leve3 = promo({
    type: "buy_x_pay_y",
    percentBps: undefined,
    buyQty: 3,
    payQty: 2,
  });

  it("7 unidades = 2 grupos = 2 grátis", () => {
    const r = run([leve3], [line({ qty: 7 })]);
    expect(r.discountCents).toBe(2000);
    expect(r.totalCents).toBe(5000);
  });

  it("sem grupo completo não aplica", () => {
    const r = run([leve3], [line({ qty: 2 })]);
    expect(r.discountCents).toBe(0);
    expect(r.rejected[0]?.reason).toBe("min_qty_not_met");
  });

  it("a unidade grátis é a mais barata entre as elegíveis", () => {
    const r = run(
      [leve3],
      [
        line({ productId: "a", qty: 2, unitPriceCents: 1000 }),
        line({ productId: "b", unitPriceCents: 400 }),
      ],
    );
    expect(r.discountCents).toBe(400);
    expect(r.lineDiscounts).toEqual({ b: 400 });
  });
});

describe("progressivo por quantidade", () => {
  const prog = promo({
    type: "progressive_qty",
    percentBps: undefined,
    tiers: [
      { minQty: 3, percentBps: 500 },
      { minQty: 5, percentBps: 1000 },
      { minQty: 10, percentBps: 2000 },
    ],
  });

  it("vale o maior tier atingido", () => {
    expect(run([prog], [line({ qty: 6 })]).discountCents).toBe(600);
    expect(run([prog], [line({ qty: 10 })]).discountCents).toBe(2000);
    expect(run([prog], [line({ qty: 3 })]).discountCents).toBe(150);
  });

  it("abaixo do primeiro tier rejeita", () => {
    const r = run([prog], [line({ qty: 2 })]);
    expect(r.discountCents).toBe(0);
    expect(r.rejected[0]?.reason).toBe("min_qty_not_met");
  });
});

describe("combo", () => {
  const combo = promo({
    type: "combo",
    percentBps: undefined,
    comboProductIds: ["a", "b"],
    comboPriceCents: 1200,
  });
  const lines = (qa: number, qb: number) => [
    line({ productId: "a", qty: qa, unitPriceCents: 1000 }),
    line({ productId: "b", qty: qb, unitPriceCents: 500 }),
  ];

  it("desconto = soma − preço do combo, distribuído entre os itens", () => {
    const r = run([combo], lines(2, 1));
    expect(r.discountCents).toBe(300);
    expect(r.lineDiscounts).toEqual({ a: 200, b: 100 });
  });

  it("repete pela menor quantidade entre os itens", () => {
    const r = run([combo], lines(3, 2));
    expect(r.discountCents).toBe(600);
    expect(r.lineDiscounts).toEqual({ a: 400, b: 200 });
  });

  it("combo incompleto rejeita", () => {
    const r = run([combo], [line({ productId: "a" })]);
    expect(r.discountCents).toBe(0);
    expect(r.rejected[0]?.reason).toBe("combo_incomplete");
  });

  it("combo mais caro que a soma não aplica", () => {
    const r = run([promo({ ...combo, comboPriceCents: 1600 })], lines(1, 1));
    expect(r.discountCents).toBe(0);
    expect(r.rejected[0]?.reason).toBe("no_discount");
  });
});

describe("departamento e marca", () => {
  const lines = [
    line({ productId: "a", department: "Bebidas", brand: "Marca X" }),
    line({ productId: "b", department: "Mercearia", brand: "Marca Y" }),
  ];

  it("department ignora caixa e só atinge o departamento", () => {
    const r = run([promo({ type: "department", department: " bebidas " })], lines);
    expect(r.lineDiscounts).toEqual({ a: 100 });
  });

  it("brand só atinge a marca; escopos se combinam com E", () => {
    expect(run([promo({ type: "brand", brand: "marca y" })], lines).lineDiscounts).toEqual({
      b: 100,
    });
    const r = run([promo({ type: "brand", brand: "Marca X", productIds: ["b"] })], lines);
    expect(r.discountCents).toBe(0);
    expect(r.rejected[0]?.reason).toBe("no_eligible_items");
  });
});

describe("validade, dias e horário no timezone da loja", () => {
  it("expirada, agendada e inativa são rejeitadas com motivo", () => {
    expect(run([promo({ endsAt: "2026-12-28T00:00:00.000Z" })]).rejected[0]?.reason).toBe(
      "expired",
    );
    expect(run([promo({ startsAt: "2027-01-01T00:00:00.000Z" })]).rejected[0]?.reason).toBe(
      "not_started",
    );
    expect(run([promo({ active: false })]).rejected[0]?.reason).toBe("inactive");
  });

  it("flash dentro/fora da janela de horário (12:00 em SP)", () => {
    const flash = (startTime: string, endTime: string) =>
      promo({ type: "flash", percentBps: 2000, startTime, endTime });
    expect(run([flash("11:00", "13:00")]).discountCents).toBe(200);
    const fora = run([flash("13:00", "15:00")]);
    expect(fora.discountCents).toBe(0);
    expect(fora.rejected[0]?.reason).toBe("outside_hours");
  });

  it("weekday é o da loja, não o UTC (02:00Z = segunda 23:00 em SP)", () => {
    const seg = promo({ weekdays: [1], startTime: "22:00", endTime: "23:59" });
    const ter = promo({ id: "p2", weekdays: [2], startTime: "22:00", endTime: "23:59" });
    const r = run([seg, ter], [line({})], { now: new Date("2026-12-29T02:00:00.000Z") });
    expect(r.applied.map((a) => a.promotionId)).toEqual(["p1"]);
    expect(r.rejected[0]?.reason).toBe("weekday_not_allowed");
  });

  it("janela que cruza a meia-noite (22:00–02:00, 01:30 em SP)", () => {
    const madrugada = promo({ startTime: "22:00", endTime: "02:00", weekdays: [3] });
    const r = run([madrugada], [line({})], { now: new Date("2026-12-30T04:30:00.000Z") });
    expect(r.discountCents).toBe(100);
  });

  it("timezone inválido cai para America/Sao_Paulo", () => {
    const r = run([promo({ timezone: "Marte/Olimpo", weekdays: [2] })]);
    expect(r.discountCents).toBe(100);
  });

  it("promoStatus cobre os quatro estados", () => {
    expect(promoStatus(promo({}), NOW)).toBe("active");
    expect(promoStatus(promo({ startsAt: "2027-01-01T00:00:00.000Z" }), NOW)).toBe("scheduled");
    expect(promoStatus(promo({ endsAt: "2026-12-01T00:00:00.000Z" }), NOW)).toBe("expired");
    expect(promoStatus(promo({ active: false }), NOW)).toBe("inactive");
    expect(promoStatus(promo({ startsAt: "não-é-data" }), NOW)).toBe("inactive");
  });
});

describe("cupons", () => {
  const cupom = promo({ couponCode: "BEMVINDO10" });

  it("código certo (caixa/espaços ignorados) aplica", () => {
    const r = run([cupom], [line({})], { couponCode: " bemvindo10 " });
    expect(r.discountCents).toBe(100);
    expect(r.applied[0]?.couponCode).toBe("BEMVINDO10");
  });

  it("sem código informado, promoção de cupom é ignorada em silêncio", () => {
    const r = run([cupom]);
    expect(r.discountCents).toBe(0);
    expect(r.rejected).toEqual([]);
  });

  it("código inexistente é rejeitado como inválido", () => {
    const r = run([cupom], [line({})], { couponCode: "NAOEXISTE" });
    expect(r.discountCents).toBe(0);
    expect(r.rejected).toEqual([{ code: "NAOEXISTE", reason: "invalid_coupon" }]);
  });

  it("cupom expirado é rejeitado com o motivo, não como inválido", () => {
    const velho = promo({ couponCode: "VELHO", endsAt: "2026-12-20T00:00:00.000Z" });
    const r = run([velho], [line({})], { couponCode: "VELHO" });
    expect(r.rejected).toEqual([{ promotionId: "p1", code: "VELHO", reason: "expired" }]);
  });

  it("cupom inválido não impede promoção automática", () => {
    const r = run([promo({ id: "auto" }), cupom], [line({})], { couponCode: "X" });
    expect(r.discountCents).toBe(100);
    expect(r.rejected).toEqual([{ code: "X", reason: "invalid_coupon" }]);
  });
});

describe("público: primeira compra e cliente específico", () => {
  it("first_purchase exige primeira compra", () => {
    const p = promo({ type: "first_purchase", percentBps: 1500 });
    expect(run([p]).rejected[0]?.reason).toBe("not_first_purchase");
    expect(run([p], [line({})], { isFirstPurchase: true }).discountCents).toBe(150);
  });

  it("audience first_purchase vale para qualquer tipo", () => {
    const p = promo({ audience: "first_purchase" });
    expect(run([p]).rejected[0]?.reason).toBe("not_first_purchase");
  });

  it("customer_coupon exige o cliente certo", () => {
    const p = promo({
      type: "customer_coupon",
      couponCode: "VIP10",
      audience: "specific_customer",
      customerIds: ["cliente-1"],
    });
    const errado = run([p], [line({})], { couponCode: "VIP10", customerId: "cliente-2" });
    expect(errado.rejected[0]?.reason).toBe("customer_not_eligible");
    const certo = run([p], [line({})], { couponCode: "VIP10", customerId: "cliente-1" });
    expect(certo.discountCents).toBe(100);
  });
});

describe("frete grátis e pedido mínimo", () => {
  const frete = promo({ type: "free_shipping", percentBps: undefined });

  it("zera o frete sem mexer no desconto de produtos", () => {
    const r = run([frete], [line({})], { deliveryFeeCents: 1290 });
    expect(r.shippingDiscountCents).toBe(1290);
    expect(r.discountCents).toBe(0);
    expect(r.totalCents).toBe(1000);
    expect(r.applied[0]?.discountCents).toBe(1290);
  });

  it("amountCents limita e percentBps abate percentual (half-up)", () => {
    const limitado = promo({ ...frete, amountCents: 300 });
    expect(run([limitado], [line({})], { deliveryFeeCents: 500 }).shippingDiscountCents).toBe(300);
    const metade = promo({ ...frete, percentBps: 5000 });
    expect(run([metade], [line({})], { deliveryFeeCents: 501 }).shippingDiscountCents).toBe(251);
  });

  it("sem frete, não aplica", () => {
    const r = run([frete]);
    expect(r.applied).toEqual([]);
    expect(r.rejected[0]?.reason).toBe("no_discount");
  });

  it("min_order compara com o subtotal original", () => {
    const p = promo({
      type: "min_order",
      percentBps: undefined,
      amountCents: 500,
      minOrderCents: 5000,
    });
    const abaixo = run([p], [line({ qty: 4 })]);
    expect(abaixo.rejected[0]?.reason).toBe("min_order_not_met");
    expect(run([p], [line({ qty: 5 })]).discountCents).toBe(500);
  });

  it("minOrderCents em promoção comum também é respeitado", () => {
    const p = promo({ minOrderCents: 2000 });
    expect(run([p]).rejected[0]?.reason).toBe("min_order_not_met");
  });
});

describe("empilhamento, prioridade e grupo exclusivo", () => {
  it("acumuláveis incidem sobre o restante (10% + 10% = 19%)", () => {
    const r = run(
      [promo({ id: "a1", priority: 2 }), promo({ id: "a2", priority: 1 })],
      [line({ unitPriceCents: 10000 })],
    );
    expect(r.discountCents).toBe(1900);
    expect(r.applied.map((a) => a.promotionId)).toEqual(["a1", "a2"]);
  });

  it("prioridade maior aplica primeiro", () => {
    const r = run([
      promo({ id: "baixa", priority: 1, percentBps: 500 }),
      promo({ id: "alta", priority: 9, percentBps: 2000 }),
    ]);
    expect(r.applied.map((a) => a.promotionId)).toEqual(["alta", "baixa"]);
  });

  it("não-acumulável bloqueia as seguintes, exceto frete", () => {
    const r = run(
      [
        promo({ id: "forte", priority: 10, percentBps: 2000, stackable: false }),
        promo({ id: "fraca", priority: 1 }),
        promo({ id: "frete", type: "free_shipping", percentBps: undefined, priority: 0 }),
      ],
      [line({})],
      { deliveryFeeCents: 700 },
    );
    expect(r.applied.map((a) => a.promotionId)).toEqual(["forte", "frete"]);
    expect(r.discountCents).toBe(200);
    expect(r.shippingDiscountCents).toBe(700);
    expect(r.rejected).toContainEqual({
      promotionId: "fraca",
      reason: "blocked_by_non_stackable",
    });
  });

  it("não-acumulável depois de acumulável ainda aplica e bloqueia o resto", () => {
    const r = run([
      promo({ id: "a1", priority: 10 }),
      promo({ id: "a2", priority: 5, stackable: false }),
      promo({ id: "a3", priority: 1 }),
    ]);
    expect(r.applied.map((a) => a.promotionId)).toEqual(["a1", "a2"]);
    expect(r.rejected[0]?.reason).toBe("blocked_by_non_stackable");
  });

  it("frete grátis não-acumulável não bloqueia desconto de produto", () => {
    const r = run(
      [
        promo({
          id: "frete",
          type: "free_shipping",
          percentBps: undefined,
          priority: 10,
          stackable: false,
        }),
        promo({ id: "pct", priority: 1 }),
      ],
      [line({})],
      { deliveryFeeCents: 700 },
    );
    expect(r.applied.map((a) => a.promotionId)).toEqual(["frete", "pct"]);
  });

  it("exclusiveGroup: só a primeira do grupo vale", () => {
    const r = run([
      promo({ id: "g1", priority: 5, exclusiveGroup: "cupons" }),
      promo({ id: "g2", priority: 4, exclusiveGroup: "cupons" }),
      promo({ id: "livre", priority: 3 }),
    ]);
    expect(r.applied.map((a) => a.promotionId)).toEqual(["g1", "livre"]);
    expect(r.rejected).toContainEqual({ promotionId: "g2", reason: "exclusive_group" });
  });

  it("soma de applied = desconto de produtos + frete", () => {
    const r = run(
      [promo({ id: "pct" }), promo({ id: "frete", type: "free_shipping", percentBps: undefined })],
      [line({})],
      { deliveryFeeCents: 700 },
    );
    const soma = r.applied.reduce((a, x) => a + x.discountCents, 0);
    expect(soma).toBe(r.discountCents + r.shippingDiscountCents);
    expect(r.totalCents).toBe(
      r.subtotalCents - r.discountCents + r.deliveryFeeCents - r.shippingDiscountCents,
    );
  });
});

describe("limites de uso e quantidade", () => {
  it("usageLimit e perCustomerLimit com uso informado", () => {
    const p = promo({ usageLimit: 5, perCustomerLimit: 1 });
    expect(run([p], [line({})], { usage: { p1: { total: 5 } } }).rejected[0]?.reason).toBe(
      "usage_limit_reached",
    );
    expect(
      run([p], [line({})], { usage: { p1: { total: 2, customer: 1 } } }).rejected[0]?.reason,
    ).toBe("per_customer_limit_reached");
    // Sem uso informado, o motor puro assume zero (servidor conta).
    expect(run([p]).discountCents).toBe(100);
  });

  it("minQty exige quantidade elegível", () => {
    const p = promo({ minQty: 3 });
    expect(run([p], [line({ qty: 2 })]).rejected[0]?.reason).toBe("min_qty_not_met");
    expect(run([p], [line({ qty: 3 })]).discountCents).toBe(300);
  });

  it("maxQty limita as unidades descontadas", () => {
    const p = promo({ percentBps: 5000, maxQty: 2 });
    expect(run([p], [line({ qty: 5 })]).discountCents).toBe(1000);
  });
});

describe("manipulação e configurações inválidas", () => {
  it("linhas com qty/preço negativos ou NaN são saneadas", () => {
    const r = run(
      [promo({})],
      [
        line({ productId: "neg-qty", qty: -3 }),
        line({ productId: "neg-price", unitPriceCents: -500 }),
        line({ productId: "nan", qty: Number.NaN }),
        line({ productId: "ok", qty: 2.9 }),
      ],
      { deliveryFeeCents: -100 },
    );
    expect(r.subtotalCents).toBe(2000);
    expect(r.discountCents).toBe(200);
    expect(r.deliveryFeeCents).toBe(0);
    expect(r.totalCents).toBe(1800);
  });

  it("percentual acima de 100% é clampado; negativo é inválido", () => {
    expect(run([promo({ percentBps: 15000 })]).discountCents).toBe(1000);
    const r = run([promo({ percentBps: -1000 })]);
    expect(r.discountCents).toBe(0);
    expect(r.rejected[0]?.reason).toBe("invalid_promotion");
  });

  it("valores negativos e configs quebradas rejeitam sem quebrar", () => {
    const casos: Promotion[] = [
      promo({ id: "f", type: "fixed", percentBps: undefined, amountCents: -100 }),
      promo({ id: "pp", type: "promo_price", percentBps: undefined, promoPriceCents: -1 }),
      promo({ id: "bx", type: "buy_x_pay_y", percentBps: undefined, buyQty: 2, payQty: 2 }),
      promo({
        id: "cb",
        type: "combo",
        percentBps: undefined,
        comboProductIds: [],
        comboPriceCents: 100,
      }),
      promo({ id: "hr", startTime: "25:99" }),
      promo({ id: "mo", type: "min_order", percentBps: undefined, amountCents: 100 }),
      promo({ id: "dp", type: "department", department: undefined }),
    ];
    for (const p of casos) {
      const r = run([p]);
      expect(r.discountCents, p.id).toBe(0);
      expect(r.rejected[0]?.reason, p.id).toBe("invalid_promotion");
    }
  });

  it("mesma promoção duplicada não desconta duas vezes", () => {
    const p = promo({});
    const r = run([p, { ...p }]);
    expect(r.discountCents).toBe(100);
    expect(r.rejected[0]?.reason).toBe("duplicate_promotion");
  });

  it("carrinho vazio e listas vazias não quebram", () => {
    const r = evaluatePromotions({ lines: [], promotions: [], now: NOW });
    expect(r).toMatchObject({ subtotalCents: 0, discountCents: 0, totalCents: 0 });
    expect(run([promo({})], []).discountCents).toBe(0);
  });

  it("linhas repetidas do mesmo produto somam em lineDiscounts", () => {
    const r = run([promo({})], [line({ qty: 1 }), line({ qty: 2 })]);
    expect(r.lineDiscounts).toEqual({ a: 300 });
  });
});

describe("belowCostWarning", () => {
  it("alerta só quando preço < custo conhecido", () => {
    expect(belowCostWarning(900, 1000)).toBe(true);
    expect(belowCostWarning(1000, 1000)).toBe(false);
    expect(belowCostWarning(1100, 1000)).toBe(false);
    expect(belowCostWarning(500, 0)).toBe(false);
    expect(belowCostWarning(Number.NaN, 1000)).toBe(false);
  });
});

describe("promotionGateReason (vitrine)", () => {
  it("dia da semana e horário no timezone da promoção", () => {
    // NOW = terça 12:00 em São Paulo.
    expect(promotionGateReason(promo({ weekdays: [2] }), { now: NOW })).toBeNull();
    expect(promotionGateReason(promo({ weekdays: [1] }), { now: NOW })).toBe("weekday_not_allowed");
    expect(promotionGateReason(promo({ startTime: "13:00", endTime: "18:00" }), { now: NOW })).toBe(
      "outside_hours",
    );
    expect(
      promotionGateReason(promo({ startTime: "08:00", endTime: "18:00" }), { now: NOW }),
    ).toBeNull();
  });

  it("limite de uso e audiência", () => {
    expect(promotionGateReason(promo({ usageLimit: 10 }), { now: NOW, usage: { total: 10 } })).toBe(
      "usage_limit_reached",
    );
    expect(
      promotionGateReason(promo({ perCustomerLimit: 2 }), { now: NOW, usage: { customer: 2 } }),
    ).toBe("per_customer_limit_reached");
    expect(
      promotionGateReason(promo({ audience: "specific_customer", customerIds: ["u1"] }), {
        now: NOW,
        customerId: "u2",
      }),
    ).toBe("customer_not_eligible");
    expect(
      promotionGateReason(promo({ audience: "first_purchase" }), {
        now: NOW,
        isFirstPurchase: false,
      }),
    ).toBe("not_first_purchase");
  });
});
