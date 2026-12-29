import { describe, expect, it } from "vitest";
import {
  applyPaymentEvent,
  applyRefund,
  approveLatePayment,
  assertNoCardData,
  calculateCashChange,
  checkChargeAmount,
  decideChargeGuard,
  decidePaymentTransition,
  deriveFinancialFlags,
  initialPaymentState,
  isTerminalPaymentStatus,
  paymentEventDedupeKey,
  reconcileBatch,
  reconcilePayment,
  signPaymentWebhook,
  validateCashPayment,
  verifyPaymentWebhookSignature,
  PAYMENT_FINANCIAL_STATUSES,
  PAYMENT_METHODS,
  PAYMENT_METHOD_INFO,
  type PaymentEvent,
  type PaymentState,
} from "./payment-core";

const state = (overrides: Partial<PaymentState> = {}): PaymentState => ({
  ...initialPaymentState({ paymentId: "pay-1", method: "pix", amountCents: 2590 }),
  ...overrides,
});

const event = (
  overrides: Partial<Omit<PaymentEvent, "sequence">> & { sequence?: number | undefined } = {},
): PaymentEvent => {
  const { sequence, ...rest } = overrides;
  const base: PaymentEvent = {
    providerId: "fake_test",
    providerEventId: "evt-1",
    paymentId: "pay-1",
    type: "payment.approved",
    amountCents: 2590,
    currency: "BRL",
    occurredAt: "2026-12-29T12:00:00Z",
    sequence: 1,
    ...rest,
  };
  if ("sequence" in overrides) {
    if (sequence === undefined) delete base.sequence;
    else base.sequence = sequence;
  }
  return base;
};

describe("métodos e estados financeiros", () => {
  it("cobre os seis métodos com provedor/offline corretos", () => {
    expect(PAYMENT_METHODS).toEqual([
      "pix",
      "credit_card",
      "debit_card",
      "cash_on_delivery",
      "cash_change",
      "pickup",
    ]);
    expect(PAYMENT_METHOD_INFO.pix.requiresProvider).toBe(true);
    expect(PAYMENT_METHOD_INFO.credit_card.hostedCheckout).toBe(true);
    expect(PAYMENT_METHOD_INFO.debit_card.hostedCheckout).toBe(true);
    expect(PAYMENT_METHOD_INFO.cash_on_delivery.offline).toBe(true);
    expect(PAYMENT_METHOD_INFO.cash_change.requiresTenderedAmount).toBe(true);
    expect(PAYMENT_METHOD_INFO.pickup.offline).toBe(true);
  });

  it("estados financeiros são só financeiros (sem status operacional)", () => {
    expect(PAYMENT_FINANCIAL_STATUSES).toEqual([
      "awaiting_payment",
      "processing",
      "approved",
      "declined",
      "expired",
      "cancelled",
      "refunded",
      "partially_refunded",
    ]);
    // approved libera financeiramente, mas não é "enviado/entregue".
    expect(deriveFinancialFlags("approved")).toEqual({
      paid: true,
      terminal: false,
      refundable: true,
      financiallyCleared: true,
    });
    expect(deriveFinancialFlags("awaiting_payment").financiallyCleared).toBe(false);
    expect(deriveFinancialFlags("refunded").paid).toBe(false);
  });
});

describe("máquina de transições", () => {
  it("aprovado: awaiting/processing -> approved", () => {
    expect(decidePaymentTransition("awaiting_payment", "approved").allowed).toBe(true);
    expect(decidePaymentTransition("processing", "approved").allowed).toBe(true);
    expect(decidePaymentTransition("awaiting_payment", "processing").allowed).toBe(true);
  });

  it("recusado/expirado/cancelado são terminais para esta cobrança", () => {
    for (const terminal of ["declined", "expired", "cancelled", "refunded"] as const) {
      expect(isTerminalPaymentStatus(terminal)).toBe(true);
      for (const to of PAYMENT_FINANCIAL_STATUSES) {
        if (to === terminal) continue;
        const decision = decidePaymentTransition(terminal, to);
        expect(decision.allowed, `${terminal} -> ${to}`).toBe(false);
      }
    }
  });

  it("mesmo estado é no-op idempotente; approved não volta p/ awaiting", () => {
    expect(decidePaymentTransition("approved", "approved").kind).toBe("noop");
    expect(decidePaymentTransition("approved", "awaiting_payment").allowed).toBe(false);
    expect(decidePaymentTransition("approved", "declined").allowed).toBe(false);
  });

  it("expirado -> aprovado tardio exige revisão manual, nunca automático", () => {
    const held = decidePaymentTransition("expired", "approved");
    expect(held.allowed).toBe(false);
    expect(held.kind).toBe("manual_review");
    expect(held.flagsToAdd).toContain("late_payment_review");
    // Flag sem revisor identificado também não libera.
    expect(
      decidePaymentTransition("expired", "approved", { latePaymentReviewApproved: true }).allowed,
    ).toBe(false);
    const reviewed = decidePaymentTransition("expired", "approved", {
      latePaymentReviewApproved: true,
      reviewerId: "admin-1",
    });
    expect(reviewed.allowed).toBe(true);
  });
});

describe("reembolso parcial -> total", () => {
  it("parcial mantém partially_refunded e aceita novo parcial até o total", () => {
    const first = applyRefund({
      status: "approved",
      amountCents: 2590,
      alreadyRefundedCents: 0,
      refundCents: 1000,
    });
    expect(first).toMatchObject({
      ok: true,
      status: "partially_refunded",
      refundedTotalCents: 1000,
    });
    const second = applyRefund({
      status: first.status,
      amountCents: 2590,
      alreadyRefundedCents: first.refundedTotalCents,
      refundCents: 1590,
    });
    expect(second).toMatchObject({ ok: true, status: "refunded", remainingRefundableCents: 0 });
  });

  it("reembolso além do cobrado e em estado não aprovado são rejeitados", () => {
    expect(
      applyRefund({
        status: "approved",
        amountCents: 2590,
        alreadyRefundedCents: 2000,
        refundCents: 591,
      }).code,
    ).toBe("refund_exceeds_amount");
    expect(
      applyRefund({
        status: "awaiting_payment",
        amountCents: 2590,
        alreadyRefundedCents: 0,
        refundCents: 100,
      }).code,
    ).toBe("invalid_transition");
    expect(
      applyRefund({
        status: "approved",
        amountCents: 2590,
        alreadyRefundedCents: 0,
        refundCents: 10.5,
      }).code,
    ).toBe("invalid_amount");
  });
});

describe("valor em centavos e divergência", () => {
  it("igualdade exata; 1 centavo de diferença já diverge", () => {
    expect(checkChargeAmount({ expectedCents: 2590, reportedCents: 2590 }).ok).toBe(true);
    const short = checkChargeAmount({ expectedCents: 2590, reportedCents: 2589 });
    expect(short).toMatchObject({ ok: false, code: "amount_mismatch", diffCents: -1 });
    expect(checkChargeAmount({ expectedCents: 2590, reportedCents: 2590.0 }).ok).toBe(true);
    expect(checkChargeAmount({ expectedCents: 2590, reportedCents: 25.9 }).code).toBe(
      "invalid_amount",
    );
    expect(
      checkChargeAmount({ expectedCents: 2590, reportedCents: 2590, reportedCurrency: "USD" }).code,
    ).toBe("currency_mismatch");
  });
});

describe("eventos: idempotência e fora de ordem", () => {
  it("aplica aprovado e o mesmo webhook repetido vira duplicate sem reaplicar", () => {
    const first = applyPaymentEvent(state(), event());
    expect(first.outcome).toBe("applied");
    expect(first.state.status).toBe("approved");
    expect(first.dedupeKey).toBe(paymentEventDedupeKey(event()));

    const repeated = applyPaymentEvent(first.state, event(), first.seenEventKeys);
    expect(repeated.outcome).toBe("duplicate");
    expect(repeated.state.status).toBe("approved");
  });

  it("recusado e expirado aplicam e encerram a cobrança", () => {
    const declined = applyPaymentEvent(state(), event({ type: "payment.declined" }));
    expect(declined.state.status).toBe("declined");
    const expired = applyPaymentEvent(state(), event({ type: "payment.expired" }));
    expect(expired.state.status).toBe("expired");
    // Depois de recusado, aprovado (nova sequence) não ressuscita.
    const zombie = applyPaymentEvent(
      declined.state,
      event({ providerEventId: "evt-2", sequence: 2, occurredAt: "2026-12-29T12:01:00Z" }),
      declined.seenEventKeys,
    );
    expect(zombie.outcome).toBe("rejected");
    expect(zombie.state.status).toBe("declined");
  });

  it("fora de ordem por sequence: processing atrasado não regride approved", () => {
    const approved = applyPaymentEvent(state(), event({ sequence: 5 }));
    const stale = applyPaymentEvent(
      approved.state,
      event({
        providerEventId: "evt-old",
        type: "payment.processing",
        sequence: 3,
        occurredAt: "2026-12-29T13:00:00Z", // relógio maior, sequence menor: sequence manda
      }),
      approved.seenEventKeys,
    );
    expect(stale.outcome).toBe("stale_out_of_order");
    expect(stale.state.status).toBe("approved");
  });

  it("fora de ordem por occurred_at quando não há sequence", () => {
    const approved = applyPaymentEvent(
      state(),
      event({ sequence: undefined, occurredAt: "2026-12-29T12:05:00Z" }),
    );
    const stale = applyPaymentEvent(
      approved.state,
      event({
        providerEventId: "evt-old",
        type: "payment.processing",
        sequence: undefined,
        occurredAt: "2026-12-29T12:00:00Z",
      }),
      approved.seenEventKeys,
    );
    expect(stale.outcome).toBe("stale_out_of_order");
    expect(stale.state.status).toBe("approved");
  });

  it("divergência de valor no webhook não aprova e pede revisão", () => {
    const result = applyPaymentEvent(state(), event({ amountCents: 2500 }));
    expect(result.outcome).toBe("rejected");
    expect(result.code).toBe("amount_mismatch");
    expect(result.state.status).toBe("awaiting_payment");
    expect(result.state.flags).toContain("amount_divergence");
    expect(result.requiresManualReview).toBe(true);
    // Retry do mesmo evento divergente não reprocessa.
    expect(
      applyPaymentEvent(result.state, event({ amountCents: 2500 }), result.seenEventKeys).outcome,
    ).toBe("duplicate");
  });

  it("aprovado tardio após expirado fica retido até approveLatePayment", () => {
    const expired = applyPaymentEvent(state(), event({ type: "payment.expired", sequence: 1 }));
    const late = applyPaymentEvent(
      expired.state,
      event({ providerEventId: "evt-late", sequence: 2, occurredAt: "2026-12-29T12:30:00Z" }),
      expired.seenEventKeys,
    );
    expect(late.outcome).toBe("manual_review");
    expect(late.state.status).toBe("expired");
    expect(late.state.flags).toContain("late_payment_review");

    expect(approveLatePayment(late.state, { reviewerId: "", confirmedAmountCents: 2590 }).ok).toBe(
      false,
    );
    expect(
      approveLatePayment(late.state, { reviewerId: "admin-1", confirmedAmountCents: 2500 }).ok,
    ).toBe(false);
    const approved = approveLatePayment(late.state, {
      reviewerId: "admin-1",
      confirmedAmountCents: 2590,
    });
    expect(approved.ok).toBe(true);
    if (approved.ok) {
      expect(approved.value.status).toBe("approved");
      expect(approved.value.flags).toContain("late_payment_review_resolved");
      expect(approved.value.flags).not.toContain("late_payment_review");
    }
  });

  it("reembolso por evento: parcial -> total pelo acumulado; acumulado menor é stale", () => {
    const approved = applyPaymentEvent(state(), event({ sequence: 1 }));
    const partial = applyPaymentEvent(
      approved.state,
      event({
        providerEventId: "evt-r1",
        type: "payment.partially_refunded",
        refundedTotalCents: 1000,
        sequence: 2,
        occurredAt: "2026-12-29T12:10:00Z",
      }),
      approved.seenEventKeys,
    );
    expect(partial.state).toMatchObject({ status: "partially_refunded", refundedCents: 1000 });

    const stale = applyPaymentEvent(
      partial.state,
      event({
        providerEventId: "evt-r0",
        type: "payment.partially_refunded",
        refundedTotalCents: 500,
        sequence: 3,
        occurredAt: "2026-12-29T12:11:00Z",
      }),
      partial.seenEventKeys,
    );
    expect(stale.outcome).toBe("stale_out_of_order");

    const total = applyPaymentEvent(
      partial.state,
      event({
        providerEventId: "evt-r2",
        type: "payment.refunded",
        refundedTotalCents: 2590,
        sequence: 4,
        occurredAt: "2026-12-29T12:12:00Z",
      }),
      partial.seenEventKeys,
    );
    expect(total.state).toMatchObject({ status: "refunded", refundedCents: 2590 });
  });

  it("evento de outro pagamento/malformado não é marcado como visto", () => {
    const wrong = applyPaymentEvent(state(), event({ paymentId: "pay-2" }));
    expect(wrong.outcome).toBe("rejected");
    expect(wrong.seenEventKeys).toEqual([]);
  });
});

describe("assinatura de webhook HMAC-SHA256 + anti-replay", () => {
  const secret = "segredo-de-teste-webhook";
  const now = () => new Date("2026-12-29T12:00:00Z");
  const body = JSON.stringify({ id: "evt-1", type: "payment.approved" });

  it("assinatura válida verifica; corpo adulterado e segredo errado falham", async () => {
    const signed = await signPaymentWebhook({ rawBody: body, secret, now });
    expect(signed.header).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    await expect(
      verifyPaymentWebhookSignature({ rawBody: body, signatureHeader: signed.header, secret, now }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      verifyPaymentWebhookSignature({
        rawBody: body.replace("approved", "refunded"),
        signatureHeader: signed.header,
        secret,
        now,
      }),
    ).resolves.toMatchObject({ ok: false, code: "signature_invalid" });
    await expect(
      verifyPaymentWebhookSignature({
        rawBody: body,
        signatureHeader: signed.header,
        secret: "outro-segredo",
        now,
      }),
    ).resolves.toMatchObject({ ok: false, code: "signature_invalid" });
  });

  it("replay fora da tolerância (passado ou futuro) é rejeitado mesmo válido", async () => {
    const old = await signPaymentWebhook({
      rawBody: body,
      secret,
      timestampSeconds: Math.floor(now().getTime() / 1000) - 301,
    });
    await expect(
      verifyPaymentWebhookSignature({ rawBody: body, signatureHeader: old.header, secret, now }),
    ).resolves.toMatchObject({ ok: false, code: "signature_stale" });

    const future = await signPaymentWebhook({
      rawBody: body,
      secret,
      timestampSeconds: Math.floor(now().getTime() / 1000) + 301,
    });
    await expect(
      verifyPaymentWebhookSignature({ rawBody: body, signatureHeader: future.header, secret, now }),
    ).resolves.toMatchObject({ ok: false, code: "signature_stale" });
  });

  it("ausente/malformada/sem segredo falham fechadas", async () => {
    await expect(
      verifyPaymentWebhookSignature({ rawBody: body, signatureHeader: null, secret, now }),
    ).resolves.toMatchObject({ ok: false, code: "signature_missing" });
    await expect(
      verifyPaymentWebhookSignature({
        rawBody: body,
        signatureHeader: "t=abc,v1=xyz",
        secret,
        now,
      }),
    ).resolves.toMatchObject({ ok: false, code: "signature_malformed" });
    await expect(
      verifyPaymentWebhookSignature({
        rawBody: body,
        signatureHeader: "t=1,v1=00",
        secret: "",
        now,
      }),
    ).resolves.toMatchObject({ ok: false, code: "secret_unavailable" });
  });
});

describe("troco", () => {
  it("calcula troco com quebra em cédulas/moedas", () => {
    const change = calculateCashChange({ totalCents: 2590, tenderedCents: 5000 });
    expect(change).toMatchObject({ ok: true, code: "ok", changeCents: 2410, unbreakableCents: 0 });
    expect(change.breakdown).toEqual([
      { denominationCents: 2000, count: 1 },
      { denominationCents: 200, count: 2 },
      { denominationCents: 10, count: 1 },
    ]);
  });

  it("exato, insuficiente e resto sem denominação", () => {
    expect(calculateCashChange({ totalCents: 2590, tenderedCents: 2590 }).code).toBe("exact");
    const short = calculateCashChange({ totalCents: 2590, tenderedCents: 2000 });
    expect(short).toMatchObject({ ok: false, code: "insufficient_cash", missingCents: 590 });
    const odd = calculateCashChange({ totalCents: 2597, tenderedCents: 2600 });
    expect(odd.changeCents).toBe(3);
    expect(odd.unbreakableCents).toBe(3);
  });

  it("cash_change exige valor entregue; cash_on_delivery/pickup não", () => {
    expect(validateCashPayment({ method: "cash_change", totalCents: 2590 }).ok).toBe(false);
    expect(
      validateCashPayment({ method: "cash_change", totalCents: 2590, tenderedCents: 3000 }).ok,
    ).toBe(true);
    expect(validateCashPayment({ method: "cash_on_delivery", totalCents: 2590 }).ok).toBe(true);
    expect(validateCashPayment({ method: "pickup", totalCents: 2590 }).ok).toBe(true);
    expect(validateCashPayment({ method: "pix", totalCents: 2590 }).ok).toBe(false);
  });
});

describe("conciliação bruto - taxa - reembolsado = líquido", () => {
  it("lançamento fechado concilia; divergências aparecem em centavos", () => {
    expect(
      reconcilePayment({
        grossCents: 10000,
        feeCents: 299,
        reportedNetCents: 9701,
        expectedGrossCents: 10000,
        expectedFeeCents: 299,
      }),
    ).toMatchObject({ balanced: true, expectedNetCents: 9701, divergences: [] });

    const divergent = reconcilePayment({
      grossCents: 10000,
      feeCents: 350,
      refundedCents: 1000,
      reportedNetCents: 8700,
      expectedGrossCents: 9900,
      expectedFeeCents: 299,
    });
    expect(divergent.balanced).toBe(false);
    expect(divergent.expectedNetCents).toBe(8650);
    expect(divergent.divergences.map((d) => d.code)).toEqual([
      "gross_mismatch",
      "fee_mismatch",
      "net_mismatch",
    ]);
    expect(divergent.divergences.find((d) => d.code === "net_mismatch")?.diffCents).toBe(50);
  });

  it("lote soma totais e aponta os divergentes", () => {
    const batch = reconcileBatch([
      { paymentId: "pay-1", grossCents: 10000, feeCents: 300, reportedNetCents: 9700 },
      { paymentId: "pay-2", grossCents: 5000, feeCents: 150, reportedNetCents: 4800 },
    ]);
    expect(batch.balanced).toBe(false);
    expect(batch.divergentPaymentIds).toEqual(["pay-2"]);
    expect(batch.totals).toMatchObject({
      grossCents: 15000,
      feeCents: 450,
      expectedNetCents: 14550,
    });
  });
});

describe("sandbox vs production", () => {
  const authorizedProd = {
    providerId: "provedor-futuro",
    environment: "production" as const,
    authorized: true,
    credentialsPresent: true,
  };

  it("production só com provedor autorizado + credenciais + production explícito", () => {
    expect(
      decideChargeGuard({ method: "pix", environment: "production", provider: authorizedProd }),
    ).toMatchObject({ allowed: true, realCharge: true });
    expect(
      decideChargeGuard({
        method: "pix",
        environment: "production",
        provider: { ...authorizedProd, authorized: false },
      }).code,
    ).toBe("provider_not_authorized");
    expect(
      decideChargeGuard({
        method: "credit_card",
        environment: "production",
        provider: { ...authorizedProd, credentialsPresent: false },
      }).code,
    ).toBe("credentials_missing");
    expect(
      decideChargeGuard({ method: "pix", environment: "production", provider: null }).code,
    ).toBe("provider_not_configured");
    // Ambiente ausente/desconhecido nunca vira production.
    expect(
      decideChargeGuard({ method: "pix", environment: undefined, provider: authorizedProd })
        .allowed,
    ).toBe(false);
    expect(
      decideChargeGuard({ method: "pix", environment: "prod", provider: authorizedProd }).allowed,
    ).toBe(false);
  });

  it("sandbox não cobra de verdade e credencial de production em sandbox bloqueia", () => {
    expect(
      decideChargeGuard({
        method: "pix",
        environment: "sandbox",
        provider: { ...authorizedProd, environment: "sandbox" },
      }),
    ).toMatchObject({ allowed: true, realCharge: false });
    expect(
      decideChargeGuard({ method: "pix", environment: "sandbox", provider: authorizedProd }).code,
    ).toBe("environment_mismatch");
    expect(
      decideChargeGuard({
        method: "pix",
        environment: "production",
        provider: { ...authorizedProd, environment: "sandbox" },
      }).code,
    ).toBe("environment_mismatch");
  });

  it("fake só em sandbox; disabled nunca cobra via provedor; offline não precisa", () => {
    const fake = {
      providerId: "fake_test",
      environment: "sandbox" as const,
      authorized: false,
      credentialsPresent: false,
      isFakeTestProvider: true,
    };
    expect(
      decideChargeGuard({ method: "pix", environment: "sandbox", provider: fake }).allowed,
    ).toBe(true);
    expect(
      decideChargeGuard({ method: "pix", environment: "production", provider: fake }).code,
    ).toBe("sandbox_only");
    const disabled = {
      ...fake,
      providerId: "disabled",
      isFakeTestProvider: false,
      isDisabledProvider: true,
    };
    expect(
      decideChargeGuard({ method: "pix", environment: "sandbox", provider: disabled }).code,
    ).toBe("provider_not_configured");
    for (const method of ["cash_on_delivery", "cash_change", "pickup"] as const) {
      expect(decideChargeGuard({ method, environment: "production", provider: null }).allowed).toBe(
        true,
      );
    }
  });
});

describe("sem PAN/CVV", () => {
  it("rejeita campos de cartão aninhados sem ecoar o valor", () => {
    const result = assertNoCardData({
      method: "credit_card",
      card: { number: "x", cvv: "123" },
      card_number: "4111",
      expiry_month: 12,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const paths = result.errors.map((e) => e.path);
      expect(paths).toContain("$.card.cvv");
      expect(paths).toContain("$.card_number");
      expect(JSON.stringify(result.errors)).not.toContain("4111");
    }
  });

  it("rejeita PAN solto (Luhn) mas aceita ids e copia-e-cola Pix", () => {
    // Número de teste público da indústria (Luhn válido), só p/ provar a rejeição.
    expect(assertNoCardData({ note: "4111 1111 1111 1111" }).ok).toBe(false);
    expect(
      assertNoCardData({
        payment_id: "4111111111111111",
        pix_copy_paste: "00020126580014BR.GOV.BCB.PIX0136fake-test",
        amount_cents: 2590,
      }).ok,
    ).toBe(true);
  });
});
