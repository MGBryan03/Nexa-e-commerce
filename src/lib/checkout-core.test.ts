import { describe, expect, it } from "vitest";
import {
  abandonmentEligibility,
  canAdvanceFromStep,
  checkoutFingerprint,
  checkoutProgress,
  detectCheckoutChanges,
  formatCep,
  formatCepInput,
  isReconfirmationRequired,
  isValidCep,
  normalizeInstructions,
  priceChangeAdjustment,
  serverPriceChanges,
  resolveIdempotencyKey,
  resolveSubstitutionPreference,
  validateCheckoutDraft,
  validateCheckoutStep,
  type CheckoutDraft,
  type CheckoutLineSnapshot,
} from "./checkout-core";

const item = (over: Partial<CheckoutLineSnapshot> = {}): CheckoutLineSnapshot => ({
  id: "1",
  name: "Arroz",
  qty: 2,
  unitPrice: 10,
  available: true,
  ...over,
});

const guestDelivery = (over: Partial<CheckoutDraft> = {}): CheckoutDraft => ({
  customer: { kind: "guest", name: "Maria Silva", phone: "(11) 98765-4321" },
  fulfillment: {
    type: "delivery",
    address: {
      cep: "01310-100",
      street: "Av. Paulista",
      number: "1000",
      district: "Bela Vista",
    },
    date: "2026-12-30",
    slotId: "08-10",
  },
  items: [item()],
  substitution: "contact_me",
  paymentMethod: "pix",
  subtotal: 20,
  ...over,
});

describe("CEP — formatação e validação", () => {
  it("formata completo e progressivo; inválido não formata", () => {
    expect(formatCep("01310100")).toBe("01310-100");
    expect(formatCep("01310-100")).toBe("01310-100");
    expect(formatCep("0131")).toBeNull();
    expect(formatCep("abcdefgh")).toBeNull();
    expect(formatCepInput("013101")).toBe("01310-1");
    expect(formatCepInput("01310100999")).toBe("01310-100");
    expect(formatCepInput("")).toBe("");
  });

  it("valida 8 dígitos, rejeita repetido, curto e com letra", () => {
    expect(isValidCep("01310-100")).toBe(true);
    expect(isValidCep(" 01310100 ")).toBe(true);
    expect(isValidCep("11111111")).toBe(false);
    expect(isValidCep("0131010")).toBe(false);
    expect(isValidCep("013101000")).toBe(false);
    expect(isValidCep("01310-10a")).toBe(false);
  });
});

describe("validação — visitante e autenticado", () => {
  it("visitante compra sem conta e sem e-mail", () => {
    const v = validateCheckoutDraft(guestDelivery(), { requireSchedule: true });
    expect(v.valid).toBe(true);
    expect(v.canPlaceOrder).toBe(true);
    expect(v.nextStep).toBeNull();
    expect(v.completedSteps).toContain("review");
  });

  it("visitante precisa de nome e telefone com DDD; e-mail só se informado", () => {
    const draft = guestDelivery({
      customer: { kind: "guest", name: "M", phone: "123", email: "sem-arroba" },
    });
    const codes = validateCheckoutStep("identification", draft).map((e) => e.code);
    expect(codes).toEqual(["invalid_name", "invalid_phone", "invalid_email"]);
  });

  it("autenticado exige userId; visitante não", () => {
    const semConta = guestDelivery({
      customer: { kind: "authenticated", name: "Maria", phone: "11987654321" },
    });
    expect(validateCheckoutStep("identification", semConta).map((e) => e.code)).toContain(
      "missing_user",
    );
    const comConta = guestDelivery({
      customer: { kind: "authenticated", userId: "u-1", name: "Maria", phone: "11987654321" },
    });
    expect(validateCheckoutStep("identification", comConta)).toEqual([]);
  });

  it("etapas: nextStep aponta a primeira incompleta e progresso acompanha", () => {
    const draft = guestDelivery({ paymentMethod: null });
    const v = validateCheckoutDraft(draft);
    expect(v.nextStep).toBe("payment");
    expect(canAdvanceFromStep("identification", draft)).toBe(true);
    expect(canAdvanceFromStep("payment", draft)).toBe(false);
    expect(checkoutProgress(draft).currentStep).toBe("payment");
    expect(checkoutProgress(guestDelivery()).percent).toBe(100);
  });

  it("carrinho vazio e abaixo do mínimo travam na etapa do carrinho", () => {
    expect(validateCheckoutStep("cart", guestDelivery({ items: [] })).map((e) => e.code)).toContain(
      "empty_cart",
    );
    expect(
      validateCheckoutStep("cart", guestDelivery(), { minSubtotal: 50 }).map((e) => e.code),
    ).toContain("below_minimum");
  });
});

describe("fulfillment — entrega x retirada", () => {
  it("entrega exige CEP válido, dentro da área, rua, número e bairro", () => {
    const draft = guestDelivery({
      fulfillment: {
        type: "delivery",
        address: { cep: "20040-020", street: "", number: "", district: "" },
      },
    });
    const codes = validateCheckoutStep("fulfillment", draft, {
      servedCepRanges: [{ start: "01000000", end: "09999999" }],
    }).map((e) => e.code);
    expect(codes).toEqual(["out_of_area", "invalid_street", "invalid_number", "invalid_district"]);
  });

  it("retirada não pede endereço nem CEP", () => {
    const draft = guestDelivery({
      fulfillment: {
        type: "pickup",
        pickupLocationId: "loja-1",
        date: "2026-12-30",
        slotId: "08-10",
      },
    });
    expect(
      validateCheckoutStep("fulfillment", draft, {
        requireSchedule: true,
        pickupLocationIds: ["loja-1"],
      }),
    ).toEqual([]);
    expect(validateCheckoutDraft(draft, { requireSchedule: true }).valid).toBe(true);
  });

  it("retirada com locais definidos exige escolher um válido; agenda quando exigida", () => {
    const draft = guestDelivery({ fulfillment: { type: "pickup" } });
    const codes = validateCheckoutStep("fulfillment", draft, {
      requireSchedule: true,
      pickupLocationIds: ["loja-1"],
    }).map((e) => e.code);
    expect(codes).toEqual(["invalid_pickup", "missing_date", "missing_slot"]);
  });
});

describe("substituição e instruções", () => {
  it("preferência por linha vence a geral", () => {
    // chave da linha = cartLineKey do cart-core: id::variantId::saleMode
    const draft = guestDelivery({
      substitution: "contact_me",
      substitutionByLine: { "1::::unit": "replace_similar" },
    });
    expect(resolveSubstitutionPreference(draft, { id: "1" })).toBe("replace_similar");
    expect(resolveSubstitutionPreference(draft, { id: "2" })).toBe("contact_me");
  });

  it("esgotado não trava com nenhuma preferência canônica; preferência inválida trava", () => {
    const items = [item(), item({ id: "2", name: "Feijão", available: false })];
    for (const pref of ["remove_item", "contact_me", "replace_similar"] as const) {
      const ok = guestDelivery({ items, substitution: pref });
      expect(validateCheckoutStep("cart", ok)).toEqual([]);
    }
    const invalida = guestDelivery({
      items,
      substitution: "tanto_faz" as CheckoutDraft["substitution"],
    });
    expect(validateCheckoutStep("cart", invalida).map((e) => e.code)).toContain(
      "unavailable_items",
    );
    expect(validateCheckoutStep("preferences", invalida).map((e) => e.code)).toContain(
      "invalid_substitution",
    );
  });

  it("limite de aumento da substituição entre 0 e 100; instruções com teto", () => {
    const draft = guestDelivery({
      substitution: "replace_similar",
      substitutionMaxPriceIncreasePercent: 150,
      instructions: "x".repeat(501),
    });
    expect(validateCheckoutStep("preferences", draft).map((e) => e.code)).toEqual([
      "invalid_substitution_limit",
      "instructions_too_long",
    ]);
    expect(normalizeInstructions("  troco   para 100 \n\n\n portaria ")).toEqual({
      value: "troco para 100\n\nportaria",
      valid: true,
    });
  });
});

describe("fingerprint de idempotência", () => {
  it("mesma compra, mesmo fingerprint (ordem/formatação não importam)", () => {
    const a = guestDelivery({ items: [item(), item({ id: "2", qty: 1, unitPrice: 5 })] });
    const b = guestDelivery({
      customer: { kind: "guest", name: "  maria   silva ", phone: "+55 11 98765-4321" },
      fulfillment: {
        type: "delivery",
        address: {
          cep: "01310100",
          street: "av. paulista",
          number: "1000",
          district: "bela vista",
        },
        date: "2026-12-30",
        slotId: "08-10",
      },
      items: [item({ id: "2", qty: 1, unitPrice: 5 }), item()],
    });
    expect(checkoutFingerprint(a)).toBe(checkoutFingerprint(b));
  });

  it("mudança de qty, preço, endereço ou pagamento muda o fingerprint", () => {
    const base = checkoutFingerprint(guestDelivery());
    expect(checkoutFingerprint(guestDelivery({ items: [item({ qty: 3 })] }))).not.toBe(base);
    expect(checkoutFingerprint(guestDelivery({ items: [item({ unitPrice: 11 })] }))).not.toBe(base);
    expect(checkoutFingerprint(guestDelivery({ paymentMethod: "cartao" }))).not.toBe(base);
    // Consentimento de abandono não é pedido novo.
    expect(checkoutFingerprint(guestDelivery({ abandonmentConsent: true }))).toBe(base);
  });

  it("reaproveita a chave se nada mudou; gera nova se mudou", () => {
    let n = 0;
    const create = () => `key-${++n}`;
    const first = resolveIdempotencyKey(null, guestDelivery(), create);
    expect(first).toMatchObject({ key: "key-1", reused: false });
    const retry = resolveIdempotencyKey(first, guestDelivery(), create);
    expect(retry).toMatchObject({ key: "key-1", reused: true });
    const changed = resolveIdempotencyKey(
      first,
      guestDelivery({ items: [item({ qty: 1 })] }),
      create,
    );
    expect(changed).toMatchObject({ key: "key-2", reused: false });
  });
});

describe("mudança de preço/disponibilidade exige reconfirmação", () => {
  it("preço subiu ou baixou: reconfirmar, sem bloquear", () => {
    const up = detectCheckoutChanges([item()], [item({ unitPrice: 12 })]);
    expect(up.requiresReconfirmation).toBe(true);
    expect(up.hasBlockingChange).toBe(false);
    expect(up.changes[0]).toMatchObject({ kind: "price_increased", from: 10, to: 12 });
    const down = detectCheckoutChanges([item()], [item({ unitPrice: 9 })]);
    expect(down.changes[0]?.kind).toBe("price_decreased");
    expect(down.requiresReconfirmation).toBe(true);
  });

  it("esgotou ou sumiu do catálogo: bloqueante", () => {
    const out = detectCheckoutChanges([item()], [], [item({ available: false })]);
    expect(out.changes[0]?.kind).toBe("unavailable");
    expect(out.hasBlockingChange).toBe(true);
    const gone = detectCheckoutChanges([item()], []);
    expect(gone.changes[0]?.kind).toBe("removed");
    expect(gone.hasBlockingChange).toBe(true);
  });

  it("quantidade limitada pelo estoque e item novo também pedem confirmação", () => {
    const capped = detectCheckoutChanges([item({ qty: 5 })], [item({ qty: 2 })]);
    expect(capped.changes[0]).toMatchObject({ kind: "quantity_capped", from: 5, to: 2 });
    const added = detectCheckoutChanges([item()], [item(), item({ id: "9", name: "Leite" })]);
    expect(added.changes[0]?.kind).toBe("added");
    const same = detectCheckoutChanges([item()], [item()]);
    expect(same).toEqual({ changes: [], requiresReconfirmation: false, hasBlockingChange: false });
  });

  it("reconhecer as mudanças libera; mudança nova volta a exigir", () => {
    const report = detectCheckoutChanges([item()], [item({ unitPrice: 12 })]);
    expect(isReconfirmationRequired(report)).toBe(true);
    expect(
      isReconfirmationRequired(
        report,
        report.changes.map((c) => c.id),
      ),
    ).toBe(false);
    const newer = detectCheckoutChanges([item()], [item({ unitPrice: 13 })]);
    expect(
      isReconfirmationRequired(
        newer,
        report.changes.map((c) => c.id),
      ),
    ).toBe(true);
  });

  it("variação/peso são linhas distintas na comparação", () => {
    const prev = [item({ variantId: "1-500", unitPrice: 25 })];
    const cur = [item({ variantId: "1-250", unitPrice: 14 })];
    const report = detectCheckoutChanges(prev, cur);
    expect(report.changes.map((c) => c.kind).sort()).toEqual(["added", "removed"]);
  });
});

describe("carrinho abandonado — consentimento e opt-out", () => {
  const now = new Date("2026-12-29T15:00:00.000Z");
  const base = {
    itemCount: 3,
    lastActivityAt: "2026-12-29T12:00:00.000Z",
    now,
    consent: true,
    email: "maria@exemplo.com",
  };

  it("com consentimento, contato e inatividade: elegível", () => {
    expect(abandonmentEligibility(base)).toMatchObject({
      eligible: true,
      reasons: [],
      channel: "email",
    });
    expect(
      abandonmentEligibility({ ...base, email: undefined, phone: "(11) 98765-4321" }).channel,
    ).toBe("phone");
  });

  it("sem consentimento nunca lembra (visitante sem opt-in incluso)", () => {
    const r = abandonmentEligibility({ ...base, consent: false });
    expect(r.eligible).toBe(false);
    expect(r.reasons).toContain("no_consent");
  });

  it("opt-out vence consentimento, inclusive opt-out posterior", () => {
    expect(abandonmentEligibility({ ...base, optedOut: true }).reasons).toContain("opted_out");
    const later = abandonmentEligibility({
      ...base,
      consentAt: "2026-12-28T10:00:00.000Z",
      optedOutAt: "2026-12-29T10:00:00.000Z",
    });
    expect(later.eligible).toBe(false);
    expect(later.reasons).toContain("opted_out");
    // Consentiu de novo depois do opt-out: volta a valer.
    const reconsent = abandonmentEligibility({
      ...base,
      consentAt: "2026-12-29T11:00:00.000Z",
      optedOutAt: "2026-12-29T10:00:00.000Z",
    });
    expect(reconsent.eligible).toBe(true);
  });

  it("sem contato válido, carrinho vazio ou pedido feito: não lembra", () => {
    expect(abandonmentEligibility({ ...base, email: "lixo" }).reasons).toContain("no_contact");
    expect(abandonmentEligibility({ ...base, itemCount: 0 }).reasons).toContain("empty_cart");
    expect(abandonmentEligibility({ ...base, orderPlaced: true }).reasons).toContain(
      "order_placed",
    );
  });

  it("inatividade mínima, cooldown e teto de lembretes", () => {
    const recent = abandonmentEligibility({
      ...base,
      lastActivityAt: "2026-12-29T14:30:00.000Z",
    });
    expect(recent.reasons).toContain("not_idle_yet");
    expect(recent.nextEligibleAt).toBe("2026-12-29T15:30:00.000Z");

    const cooldown = abandonmentEligibility({
      ...base,
      remindersSent: 1,
      lastReminderAt: "2026-12-29T09:00:00.000Z",
    });
    expect(cooldown.reasons).toContain("cooldown");
    expect(cooldown.nextEligibleAt).toBe("2026-12-30T09:00:00.000Z");

    const maxed = abandonmentEligibility({ ...base, remindersSent: 2 });
    expect(maxed.reasons).toContain("max_reminders_reached");
    expect(maxed.nextEligibleAt).toBeNull();
  });
});

describe("price_changed do servidor (expected -> current)", () => {
  it("extrai só problems price_changed bem-formados", () => {
    expect(
      serverPriceChanges([
        {
          product_id: "a",
          reason: "price_changed",
          expected_unit_price_cents: 1000,
          current_unit_price_cents: 1250,
        },
        { product_id: "b", reason: "out_of_stock" },
        { product_id: "c", reason: "price_changed", expected_unit_price_cents: 500 },
      ]),
    ).toEqual([{ productId: "a", expectedUnitPriceCents: 1000, currentUnitPriceCents: 1250 }]);
    expect(serverPriceChanges(undefined)).toEqual([]);
  });

  it("ajusta subtotal por quantidade; peso conta 1 pacote; linha fora ignora", () => {
    const changes = serverPriceChanges([
      {
        product_id: "a",
        reason: "price_changed",
        expected_unit_price_cents: 1000,
        current_unit_price_cents: 1250,
      },
      {
        product_id: "w",
        reason: "price_changed",
        expected_unit_price_cents: 2000,
        current_unit_price_cents: 1800,
      },
      {
        product_id: "gone",
        reason: "price_changed",
        expected_unit_price_cents: 100,
        current_unit_price_cents: 999,
      },
    ]);
    const adj = priceChangeAdjustment(changes, [
      { productId: "a", qty: 3 },
      { productId: "w", qty: 5, saleMode: "weight" },
    ]);
    expect(adj.deltaCents).toBe(250 * 3 - 200);
    expect(adj.lines).toHaveLength(2);
  });
});
