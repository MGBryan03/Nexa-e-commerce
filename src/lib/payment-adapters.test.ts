import { describe, expect, it } from "vitest";
import {
  applyPaymentEvent,
  initialPaymentState,
  signPaymentWebhook,
  type PaymentProviderAuthorization,
} from "./payment-core";
import {
  createPaymentProviderRegistry,
  defaultPaymentProvider,
  DisabledPaymentProvider,
  FakeTestPaymentProvider,
  type CreateChargeInput,
  type PaymentProvider,
} from "./payment-adapters";

// Nenhum provedor comercial nestes testes: só o disabled (default) e o
// fake rotulado, em sandbox, sem rede e sem credencial real.

const charge = (overrides: Partial<CreateChargeInput> = {}): CreateChargeInput => ({
  paymentId: "pay-1",
  orderId: "ord-1",
  method: "pix",
  amountCents: 2590,
  idempotencyKey: "idem-1",
  environment: "sandbox",
  ...overrides,
});

const WEBHOOK_SECRET = "segredo-fake-de-teste";
const fakeWithWebhook = (options = {}) =>
  new FakeTestPaymentProvider({
    webhookSecretRef: "pagamentos/fake/webhook",
    resolveSecret: async (ref) => (ref === "pagamentos/fake/webhook" ? WEBHOOK_SECRET : null),
    ...options,
  });

describe("DisabledPaymentProvider: default honesto", () => {
  it("é o default e Pix/cartão retornam provider_not_configured, sem sucesso simulado", async () => {
    expect(defaultPaymentProvider).toBeInstanceOf(DisabledPaymentProvider);
    expect(defaultPaymentProvider.kind).toBe("disabled");
    for (const method of ["pix", "credit_card", "debit_card"] as const) {
      const result = await defaultPaymentProvider.createCharge(charge({ method }));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe("provider_not_configured");
    }
    const webhook = await defaultPaymentProvider.parseWebhook({
      rawBody: "{}",
      signatureHeader: "t=1,v1=00",
    });
    expect(webhook.ok).toBe(false);
    if (!webhook.ok) expect(webhook.error.code).toBe("provider_not_configured");
  });

  it("dinheiro físico/retirada funciona sem provedor, aguardando conferência", async () => {
    const cash = await defaultPaymentProvider.createCharge(
      charge({ method: "cash_change", tenderedCents: 5000, environment: "production" }),
    );
    expect(cash.ok).toBe(true);
    if (cash.ok) {
      expect(cash.data).toMatchObject({
        providerChargeId: null,
        status: "awaiting_payment",
        isTest: false,
        cash: { tenderedCents: 5000, changeCents: 2410 },
      });
    }
    const pickup = await defaultPaymentProvider.createCharge(
      charge({ method: "pickup", environment: "production" }),
    );
    expect(pickup.ok).toBe(true);
    // cash_change sem valor entregue não cria cobrança.
    const missing = await defaultPaymentProvider.createCharge(charge({ method: "cash_change" }));
    expect(missing.ok).toBe(false);
  });

  it("reembolso sem provedor é honesto; dinheiro físico é manual", async () => {
    const viaProvider = await defaultPaymentProvider.refund({
      paymentId: "pay-1",
      providerChargeId: "charge-x",
      amountCents: 2590,
      alreadyRefundedCents: 0,
      refundCents: 2590,
      idempotencyKey: "ref-1",
      environment: "production",
    });
    expect(viaProvider.ok).toBe(false);
    if (!viaProvider.ok) expect(viaProvider.error.code).toBe("provider_not_configured");

    const cash = await defaultPaymentProvider.refund({
      paymentId: "pay-1",
      providerChargeId: null,
      amountCents: 2590,
      alreadyRefundedCents: 0,
      refundCents: 2590,
      idempotencyKey: "ref-2",
      environment: "production",
    });
    expect(cash.ok).toBe(false);
    if (!cash.ok) expect(cash.error.code).toBe("manual_refund_required");
  });
});

describe("FakeTestPaymentProvider: só testes, sandbox-only", () => {
  it("Pix fake gera copia-e-cola rotulado de teste, aguardando pagamento", async () => {
    const fake = new FakeTestPaymentProvider();
    const result = await fake.createCharge(charge());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.isTest).toBe(true);
      expect(result.data.status).toBe("awaiting_payment");
      expect(result.data.pix?.copyPaste).toContain("FAKE-TEST-PIX");
    }
  });

  it("cartão fake é hosted checkout .invalid; aprovado/recusado/expirado simuláveis", async () => {
    const card = await new FakeTestPaymentProvider().createCharge(
      charge({ method: "credit_card", returnUrl: "https://loja.exemplo/retorno" }),
    );
    expect(card.ok).toBe(true);
    if (card.ok) expect(card.data.hostedCheckout?.url).toMatch(/^https:\/\/checkout\.invalid\//);

    for (const outcome of ["approved", "declined", "expired"] as const) {
      const fake = new FakeTestPaymentProvider({ chargeOutcome: outcome });
      const result = await fake.createCharge(charge({ method: "debit_card" }));
      expect(result.ok && result.data.status).toBe(outcome);
    }
  });

  it("production é recusado no fake (cobrança e reembolso)", async () => {
    const fake = new FakeTestPaymentProvider();
    const result = await fake.createCharge(charge({ environment: "production" }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("sandbox_only");
    const refund = await fake.refund({
      paymentId: "pay-1",
      providerChargeId: "charge-fake-test-1",
      amountCents: 2590,
      alreadyRefundedCents: 0,
      refundCents: 100,
      idempotencyKey: "ref-prod",
      environment: "production",
    });
    expect(refund.ok).toBe(false);
    if (!refund.ok) expect(refund.error.code).toBe("sandbox_only");
  });

  it("idempotência: mesma chave+payload repete a cobrança; payload diverso conflita", async () => {
    const fake = new FakeTestPaymentProvider();
    const first = await fake.createCharge(charge());
    const again = await fake.createCharge(charge());
    expect(first.ok && again.ok && again.data.providerChargeId).toBe(
      first.ok ? first.data.providerChargeId : null,
    );
    const conflict = await fake.createCharge(charge({ amountCents: 3000 }));
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error.code).toBe("idempotency_conflict");
  });

  it("reembolso fake parcial -> total e além do cobrado recusado", async () => {
    const fake = new FakeTestPaymentProvider();
    const partial = await fake.refund({
      paymentId: "pay-1",
      providerChargeId: "charge-fake-test-1",
      amountCents: 2590,
      alreadyRefundedCents: 0,
      refundCents: 1000,
      idempotencyKey: "ref-1",
      environment: "sandbox",
    });
    expect(partial.ok && partial.data).toMatchObject({
      status: "partially_refunded",
      refundedTotalCents: 1000,
      isTest: true,
    });
    const total = await fake.refund({
      paymentId: "pay-1",
      providerChargeId: "charge-fake-test-1",
      amountCents: 2590,
      alreadyRefundedCents: 1000,
      refundCents: 1590,
      idempotencyKey: "ref-2",
      environment: "sandbox",
    });
    expect(total.ok && total.data.status).toBe("refunded");
    const over = await fake.refund({
      paymentId: "pay-1",
      providerChargeId: "charge-fake-test-1",
      amountCents: 2590,
      alreadyRefundedCents: 2000,
      refundCents: 1000,
      idempotencyKey: "ref-3",
      environment: "sandbox",
    });
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.error.code).toBe("refund_exceeds_amount");
  });

  it("PAN/CVV na entrada são rejeitados antes de qualquer cobrança", async () => {
    const fake = new FakeTestPaymentProvider();
    const withCard = await fake.createCharge({
      ...charge({ method: "credit_card" }),
      card_number: "4111111111111111",
      cvv: "123",
    } as CreateChargeInput);
    expect(withCard.ok).toBe(false);
    if (!withCard.ok) {
      expect(withCard.error.code).toBe("card_data_not_allowed");
      expect(withCard.error.message).not.toContain("4111");
    }
  });
});

describe("webhook fake: assinatura, parse e fluxo no núcleo", () => {
  const now = () => new Date("2026-12-29T12:00:00Z");
  const body = JSON.stringify({
    id: "evt-1",
    type: "payment.approved",
    payment_id: "pay-1",
    provider_charge_id: "charge-fake-test-1",
    amount_cents: 2590,
    currency: "BRL",
    occurred_at: "2026-12-29T12:00:00Z",
    sequence: 1,
  });

  it("assinatura válida parseia p/ PaymentEvent e aprova no núcleo; repetido é duplicate", async () => {
    const fake = fakeWithWebhook();
    const signed = await signPaymentWebhook({ rawBody: body, secret: WEBHOOK_SECRET, now });
    const parsed = await fake.parseWebhook({ rawBody: body, signatureHeader: signed.header, now });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.data.event).toMatchObject({
      providerId: "fake_test",
      providerEventId: "evt-1",
      type: "payment.approved",
      amountCents: 2590,
    });

    const initial = initialPaymentState({ paymentId: "pay-1", method: "pix", amountCents: 2590 });
    const applied = applyPaymentEvent(initial, parsed.data.event);
    expect(applied.state.status).toBe("approved");
    const repeated = applyPaymentEvent(applied.state, parsed.data.event, applied.seenEventKeys);
    expect(repeated.outcome).toBe("duplicate");
  });

  it("assinatura inválida/expirada (replay) e sem segredo são recusadas", async () => {
    const fake = fakeWithWebhook();
    const signed = await signPaymentWebhook({ rawBody: body, secret: WEBHOOK_SECRET, now });
    const tampered = await fake.parseWebhook({
      rawBody: body.replace("2590", "100"),
      signatureHeader: signed.header,
      now,
    });
    expect(tampered.ok).toBe(false);
    if (!tampered.ok) expect(tampered.error.code).toBe("signature_invalid");

    const replay = await fake.parseWebhook({
      rawBody: body,
      signatureHeader: signed.header,
      now: () => new Date("2026-12-29T13:00:00Z"),
    });
    expect(replay.ok).toBe(false);
    if (!replay.ok) expect(replay.error.code).toBe("signature_stale");

    const noSecret = await new FakeTestPaymentProvider().parseWebhook({
      rawBody: body,
      signatureHeader: signed.header,
      now,
    });
    expect(noSecret.ok).toBe(false);
    if (!noSecret.ok) expect(noSecret.error.code).toBe("secret_unavailable");
  });
});

describe("registry: default disabled, fake nunca default", () => {
  it("nasce disabled; Pix em production sem provedor resolve p/ erro honesto", () => {
    const registry = createPaymentProviderRegistry();
    expect(registry.defaultProvider().id).toBe("disabled");
    const resolved = registry.resolveForCharge({ method: "pix", environment: "production" });
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) expect(resolved.error.code).toBe("provider_not_configured");
    // Offline resolve mesmo sem provedor.
    expect(registry.resolveForCharge({ method: "pickup", environment: "production" }).ok).toBe(
      true,
    );
  });

  it("fake registrado não vira default nem resolve sem pedido explícito em sandbox", () => {
    const registry = createPaymentProviderRegistry();
    expect(registry.register(new FakeTestPaymentProvider()).ok).toBe(true);
    expect(registry.defaultProvider().id).toBe("disabled");

    const promote = registry.setDefault("fake_test", "sandbox");
    expect(promote.ok).toBe(false);
    if (!promote.ok) expect(promote.error.code).toBe("fake_provider_cannot_be_default");
    expect(registry.defaultProvider().id).toBe("disabled");

    // Sem providerId explícito, sandbox continua no disabled honesto.
    expect(registry.resolveForCharge({ method: "pix", environment: "sandbox" }).ok).toBe(false);
    // Explícito em sandbox (caminho de teste) resolve; em production, não.
    const explicit = registry.resolveForCharge({
      method: "pix",
      environment: "sandbox",
      providerId: "fake_test",
    });
    expect(explicit.ok && explicit.provider.kind).toBe("fake_test");
    expect(
      registry.resolveForCharge({
        method: "pix",
        environment: "production",
        providerId: "fake_test",
      }).ok,
    ).toBe(false);
  });

  it("external só vira default/resolve com autorização + credenciais + ambiente", () => {
    // Stub mínimo de um futuro provedor autorizado — nenhum gateway real.
    const external: PaymentProvider = {
      id: "provedor-futuro",
      kind: "external",
      environment: "production",
      capabilities: { pix: true, hostedCardCheckout: true, refund: true, webhook: true },
      createCharge: async () => ({
        ok: false,
        error: { code: "unknown", message: "stub de teste", retryable: false },
      }),
      refund: async () => ({
        ok: false,
        error: { code: "unknown", message: "stub de teste", retryable: false },
      }),
      parseWebhook: async () => ({
        ok: false,
        error: { code: "unknown", message: "stub de teste", retryable: false },
      }),
    };
    const registry = createPaymentProviderRegistry();

    // Sem autorização/credenciais declaradas: não promove, não resolve.
    expect(registry.register(external).ok).toBe(true);
    expect(registry.setDefault("provedor-futuro", "production").ok).toBe(false);
    expect(
      registry.resolveForCharge({
        method: "pix",
        environment: "production",
        providerId: "provedor-futuro",
      }).ok,
    ).toBe(false);

    const authorized = createPaymentProviderRegistry();
    const authorization: Partial<PaymentProviderAuthorization> = {
      authorized: true,
      credentialsPresent: true,
    };
    expect(authorized.register(external, authorization).ok).toBe(true);
    expect(authorized.setDefault("provedor-futuro", "production").ok).toBe(true);
    const resolved = authorized.resolveForCharge({ method: "pix", environment: "production" });
    expect(resolved.ok && resolved.guard.realCharge).toBe(true);
    // Mesmo autorizado, sandbox com provedor de production bloqueia.
    expect(authorized.resolveForCharge({ method: "pix", environment: "sandbox" }).ok).toBe(false);
  });

  it("registro duplicado é recusado", () => {
    const registry = createPaymentProviderRegistry();
    expect(registry.register(new FakeTestPaymentProvider()).ok).toBe(true);
    expect(registry.register(new FakeTestPaymentProvider()).ok).toBe(false);
    expect(registry.register(new DisabledPaymentProvider()).ok).toBe(false);
  });
});
