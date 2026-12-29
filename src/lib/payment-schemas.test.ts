import { describe, expect, it } from "vitest";
import {
  canTransitionPaymentStatus,
  createPaymentTransactionSchema,
  DEFAULT_PAYMENT_METHODS_CONFIG,
  DEFAULT_PAYMENT_PROVIDER_CONFIG,
  hasForbiddenPaymentKeys,
  isMissingPaymentMigrationError,
  isOnlinePaymentMethod,
  isPresencialPaymentMethod,
  isTerminalPaymentStatus,
  manualConfirmPresencialSchema,
  paymentChannelForMethod,
  recordPaymentEventSchema,
  requestRefundSchema,
  savePaymentMethodConfigSchema,
  savePaymentProviderConfigSchema,
} from "./payment-schemas";

const orderId = "00000000-0000-4000-8000-000000000001";
const actorId = "00000000-0000-4000-8000-000000000002";
const hash = "a".repeat(64);

describe("padrões da Fase 24", () => {
  it("integração nasce desativada, sem provedor, em sandbox", () => {
    expect(DEFAULT_PAYMENT_PROVIDER_CONFIG).toMatchObject({
      provider: null,
      enabled: false,
      environment: "sandbox",
      secret_ref: null,
    });
  });

  it("presencial habilitado preserva o fluxo; online desabilitado", () => {
    const byMethod = Object.fromEntries(
      DEFAULT_PAYMENT_METHODS_CONFIG.map((row) => [row.method, row.enabled]),
    );
    expect(byMethod).toEqual({
      cash: true,
      card_on_delivery: true,
      pix: true,
      pix_online: false,
      card_online: false,
    });
  });

  it("canal derivado do método", () => {
    expect(paymentChannelForMethod("cash")).toBe("presencial");
    expect(paymentChannelForMethod("pix")).toBe("presencial");
    expect(paymentChannelForMethod("pix_online")).toBe("online");
    expect(paymentChannelForMethod("card_online")).toBe("online");
    expect(isOnlinePaymentMethod("card_online")).toBe(true);
    expect(isPresencialPaymentMethod("card_online")).toBe(false);
  });
});

describe("savePaymentProviderConfigSchema", () => {
  it("aceita o estado inicial desativado", () => {
    const parsed = savePaymentProviderConfigSchema.parse({});
    expect(parsed.enabled).toBe(false);
    expect(parsed.environment).toBe("sandbox");
  });

  it("sem provedor não liga nem referencia segredo", () => {
    expect(() => savePaymentProviderConfigSchema.parse({ enabled: true })).toThrow();
    expect(() => savePaymentProviderConfigSchema.parse({ secret_ref: "PAYMENT_SECRET" })).toThrow();
  });

  it("secret_ref é só o NOME: valor de credencial é recusado", () => {
    const base = { provider: "provedor_x" };
    expect(
      savePaymentProviderConfigSchema.parse({
        ...base,
        secret_ref: "PAYMENT_PROVIDER_SECRET",
      }).secret_ref,
    ).toBe("PAYMENT_PROVIDER_SECRET");
    for (const bad of ["sk-live-123", "payment_secret", "SECRET=abc", "AB"]) {
      expect(() => savePaymentProviderConfigSchema.parse({ ...base, secret_ref: bad })).toThrow();
    }
  });

  it("ligar exige credencial; produção exige homologação", () => {
    const base = { provider: "provedor_x", secret_ref: "PAYMENT_SECRET" };
    expect(() => savePaymentProviderConfigSchema.parse({ ...base, enabled: true })).toThrow();
    expect(
      savePaymentProviderConfigSchema.parse({
        ...base,
        enabled: true,
        credentials_configured: true,
      }).enabled,
    ).toBe(true);
    expect(() =>
      savePaymentProviderConfigSchema.parse({
        ...base,
        enabled: true,
        credentials_configured: true,
        environment: "production",
      }),
    ).toThrow();
    expect(
      savePaymentProviderConfigSchema.parse({
        ...base,
        enabled: true,
        credentials_configured: true,
        environment: "production",
        homologated_at: "2026-12-01T10:00:00Z",
      }).environment,
    ).toBe("production");
  });

  it("campo desconhecido/credencial é erro (strict)", () => {
    expect(() =>
      savePaymentProviderConfigSchema.parse({
        provider: "provedor_x",
        api_key: "segredo",
      }),
    ).toThrow();
    expect(() =>
      savePaymentProviderConfigSchema.parse({
        provider: "provedor_x",
        config: { success_url: "http://loja.exemplo/ok" },
      }),
    ).toThrow();
  });
});

describe("savePaymentMethodConfigSchema", () => {
  it("deriva o canal e recusa método fora do contrato", () => {
    expect(
      savePaymentMethodConfigSchema.parse({
        method: "pix_online",
        label: "Pix online",
        enabled: false,
      }).channel,
    ).toBe("online");
    expect(() =>
      savePaymentMethodConfigSchema.parse({
        method: "boleto",
        label: "Boleto",
        enabled: true,
      }),
    ).toThrow();
  });
});

describe("createPaymentTransactionSchema", () => {
  const presencial = {
    order_id: orderId,
    method: "cash",
    amount_cents: 10000,
    idempotency_key: "pedido-1-cash",
    sandbox: false,
    change_for_cents: 15000,
  } as const;

  it("presencial fecha net = amount - fee e canal presencial", () => {
    const parsed = createPaymentTransactionSchema.parse({ ...presencial });
    expect(parsed.channel).toBe("presencial");
    expect(parsed.net_cents).toBe(10000);
    expect(parsed.fee_cents).toBe(0);
  });

  it("online exige provedor; presencial recusa provedor/sandbox/checkout", () => {
    expect(() =>
      createPaymentTransactionSchema.parse({
        order_id: orderId,
        method: "pix_online",
        amount_cents: 10000,
        idempotency_key: "pedido-1-pix",
      }),
    ).toThrow();
    expect(() =>
      createPaymentTransactionSchema.parse({ ...presencial, provider: "provedor_x" }),
    ).toThrow();
    expect(() => createPaymentTransactionSchema.parse({ ...presencial, sandbox: true })).toThrow();
    expect(() =>
      createPaymentTransactionSchema.parse({
        ...presencial,
        hosted_checkout_url: "https://provedor.exemplo/checkout/1",
      }),
    ).toThrow();
  });

  it("pix online com QR e taxa fecha o líquido", () => {
    const parsed = createPaymentTransactionSchema.parse({
      order_id: orderId,
      method: "pix_online",
      amount_cents: 10000,
      fee_cents: 99,
      provider: "provedor_x",
      provider_charge_id: "chg_1",
      idempotency_key: "pedido-1-pix",
      pix_copy_paste: "000201pix",
      pix_expires_at: "2026-12-29T18:00:00Z",
    });
    expect(parsed.net_cents).toBe(9901);
    expect(parsed.sandbox).toBe(true);
  });

  it("valores negativos, taxa maior, líquido divergente e troco errado", () => {
    expect(() =>
      createPaymentTransactionSchema.parse({ ...presencial, amount_cents: -1 }),
    ).toThrow();
    expect(() =>
      createPaymentTransactionSchema.parse({ ...presencial, fee_cents: 10001 }),
    ).toThrow();
    expect(() =>
      createPaymentTransactionSchema.parse({ ...presencial, net_cents: 9999 }),
    ).toThrow();
    expect(() =>
      createPaymentTransactionSchema.parse({ ...presencial, refunded_cents: 10001 }),
    ).toThrow();
    expect(() =>
      createPaymentTransactionSchema.parse({ ...presencial, change_for_cents: 5000 }),
    ).toThrow();
    expect(() =>
      createPaymentTransactionSchema.parse({
        ...presencial,
        method: "card_on_delivery",
      }),
    ).toThrow();
  });

  it("dado de cartão não entra (strict)", () => {
    expect(() =>
      createPaymentTransactionSchema.parse({
        ...presencial,
        method: "card_online",
        provider: "provedor_x",
        change_for_cents: null,
        card_number: "4111111111111111",
        cvv: "123",
      }),
    ).toThrow();
  });
});

describe("recordPaymentEventSchema", () => {
  const event = {
    provider: "provedor_x",
    provider_event_id: "evt_1",
    event_type: "charge.paid",
    provider_charge_id: "chg_1",
    signature_valid: true,
    payload_hash: hash,
    reported_status: "paid",
    amount_cents: 10000,
  } as const;

  it("aceita webhook normalizado com hash e payload sanitizado", () => {
    const parsed = recordPaymentEventSchema.parse({
      ...event,
      sanitized_payload: { charge: { id: "chg_1", status: "paid" } },
    });
    expect(parsed.reported_status).toBe("paid");
  });

  it("payload com segredo/cartão em qualquer nível é recusado", () => {
    for (const payload of [
      { api_key: "x" },
      { charge: { card_number: "4111" } },
      { charge: { cvv: "123" } },
      { items: [{ token: "x" }] },
    ]) {
      expect(() =>
        recordPaymentEventSchema.parse({ ...event, sanitized_payload: payload }),
      ).toThrow();
    }
    expect(hasForbiddenPaymentKeys({ secret_ref: "PAYMENT_SECRET" })).toBe(false);
    expect(hasForbiddenPaymentKeys({ credentials_configured: true })).toBe(false);
  });

  it("hash malformado e status fora do contrato são recusados", () => {
    expect(() => recordPaymentEventSchema.parse({ ...event, payload_hash: "abc" })).toThrow();
    expect(() =>
      recordPaymentEventSchema.parse({ ...event, reported_status: "delivered" }),
    ).toThrow();
  });
});

describe("manualConfirmPresencialSchema", () => {
  const base = {
    order_id: orderId,
    actor_id: actorId,
    method: "cash",
    idempotency_key: "confirm-1",
  } as const;

  it("aceita dinheiro com troco coerente", () => {
    const parsed = manualConfirmPresencialSchema.parse({
      ...base,
      received_amount_cents: 15000,
      change_for_cents: 15000,
    });
    expect(parsed.method).toBe("cash");
  });

  it("método online não é confirmável manualmente", () => {
    expect(() => manualConfirmPresencialSchema.parse({ ...base, method: "pix_online" })).toThrow();
    expect(() => manualConfirmPresencialSchema.parse({ ...base, method: "card_online" })).toThrow();
  });

  it("troco fora do dinheiro e recebido divergente são recusados", () => {
    expect(() =>
      manualConfirmPresencialSchema.parse({
        ...base,
        method: "pix",
        change_for_cents: 15000,
      }),
    ).toThrow();
    expect(() =>
      manualConfirmPresencialSchema.parse({
        ...base,
        received_amount_cents: 15000,
        change_for_cents: 20000,
      }),
    ).toThrow();
  });

  it("nota com número longo (possível cartão) é recusada", () => {
    expect(() =>
      manualConfirmPresencialSchema.parse({
        ...base,
        note: "cartao 4111111111111111",
      }),
    ).toThrow();
  });
});

describe("requestRefundSchema", () => {
  it("aceita estorno parcial com motivo e idempotência", () => {
    const parsed = requestRefundSchema.parse({
      transaction_id: orderId,
      actor_id: actorId,
      amount_cents: 2500,
      reason: "customer_request",
      idempotency_key: "refund-1",
    });
    expect(parsed.amount_cents).toBe(2500);
  });

  it("valor zero/negativo e motivo fora do contrato são recusados", () => {
    const base = {
      transaction_id: orderId,
      actor_id: actorId,
      reason: "other",
      idempotency_key: "refund-1",
    } as const;
    expect(() => requestRefundSchema.parse({ ...base, amount_cents: 0 })).toThrow();
    expect(() =>
      requestRefundSchema.parse({ ...base, amount_cents: 100, reason: "arrependi" }),
    ).toThrow();
  });
});

describe("transições do status financeiro", () => {
  it("fluxo normal e terminais", () => {
    expect(canTransitionPaymentStatus("pending", "processing")).toBe(true);
    expect(canTransitionPaymentStatus("processing", "paid")).toBe(true);
    expect(canTransitionPaymentStatus("paid", "partially_refunded")).toBe(true);
    expect(canTransitionPaymentStatus("partially_refunded", "refunded")).toBe(true);
    expect(canTransitionPaymentStatus("paid", "paid")).toBe(true);
    expect(isTerminalPaymentStatus("refunded")).toBe(true);
    expect(isTerminalPaymentStatus("failed")).toBe(true);
    expect(isTerminalPaymentStatus("paid")).toBe(false);
  });

  it("fora de ordem não regride", () => {
    expect(canTransitionPaymentStatus("paid", "processing")).toBe(false);
    expect(canTransitionPaymentStatus("paid", "pending")).toBe(false);
    expect(canTransitionPaymentStatus("refunded", "paid")).toBe(false);
    expect(canTransitionPaymentStatus("failed", "paid")).toBe(false);
    expect(canTransitionPaymentStatus("expired", "paid")).toBe(false);
  });
});

describe("isMissingPaymentMigrationError", () => {
  it("reconhece tabela/função ausente e ignora erro comum", () => {
    expect(isMissingPaymentMigrationError({ code: "42P01" })).toBe(true);
    expect(isMissingPaymentMigrationError({ message: "Could not find the table" })).toBe(true);
    expect(isMissingPaymentMigrationError({ message: "permission denied" })).toBe(false);
    expect(isMissingPaymentMigrationError(null)).toBe(false);
  });
});
