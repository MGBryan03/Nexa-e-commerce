import { describe, expect, it, vi } from "vitest";
import {
  ackToQueueDecision,
  buildAck,
  createFileAdapter,
  createLocalAgentAdapter,
  createRestAdapter,
  createWebhookAdapter,
  normalizePollRequest,
  signWebhookPayload,
  timingSafeEqualHex,
  validateAck,
  validateRestConfig,
  validateSecretRef,
  verifyWebhookSignature,
  type FetchInitLike,
  type FetchLike,
} from "./integration-adapters";
import { buildEnvelope, type CanonicalRecord } from "./integration-core";

// Fakes existem SOMENTE nestes testes: nenhum transporte/segredo real,
// nenhum endpoint de fornecedor presumido (base é um host de exemplo e
// todo path é passado explicitamente pelo teste, como faria a config).

const fakeResponse = (status: number, body: string, headers: Record<string, string> = {}) => ({
  status,
  headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
  text: async () => body,
});

const orderEnvelope = () =>
  buildEnvelope(
    { entity: "order", external_id: "PED-1", sequence: 1, payload: { total_cents: 2590 } },
    { idFactory: () => "evt-order-1", now: () => new Date("2026-12-29T12:00:00Z") },
  );

describe("secret_ref: só o nome, nunca o valor", () => {
  it("aceita nome de referência e rejeita valor colado", () => {
    expect(validateSecretRef("erp/loja-1.token").ok).toBe(true);
    expect(validateSecretRef("").ok).toBe(false);
    expect(validateSecretRef("Bearer abc def").ok).toBe(false);
    expect(validateSecretRef(42).ok).toBe(false);
  });

  it("config REST recusa segredo em URL, query e header de credencial", () => {
    expect(validateRestConfig({ base_url: "https://user:pass@erp.exemplo" }).ok).toBe(false);
    expect(validateRestConfig({ base_url: "https://erp.exemplo?token=abc" }).ok).toBe(false);
    expect(
      validateRestConfig({
        base_url: "https://erp.exemplo",
        headers: { authorization: "Bearer colado" },
      }).ok,
    ).toBe(false);
    expect(
      validateRestConfig({
        base_url: "https://erp.exemplo/api",
        secret_ref: "erp/loja-1",
        headers: { "x-tenant": "loja-1" },
      }).ok,
    ).toBe(true);
  });
});

describe("adaptador REST (fetch injetado)", () => {
  it("push envia envelope com idempotency/event/sequence e credencial resolvida", async () => {
    const calls: Array<{ url: string; init: FetchInitLike }> = [];
    const fetchFake: FetchLike = async (url, init) => {
      calls.push({ url, init });
      return fakeResponse(201, JSON.stringify({ received: true }));
    };
    const adapter = createRestAdapter(
      { base_url: "https://erp.exemplo/api/", secret_ref: "erp/loja-1" },
      { fetch: fetchFake, resolveSecret: async () => "segredo-de-teste" },
    );
    const envelope = orderEnvelope();
    const result = await adapter.push(envelope, { path: "pedidos" });
    expect(result).toMatchObject({ ok: true, status: 201, data: { received: true } });
    expect(calls[0]?.url).toBe("https://erp.exemplo/api/pedidos");
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.headers["idempotency-key"]).toBe(envelope.idempotency_key);
    expect(calls[0]?.init.headers["x-event-id"]).toBe("evt-order-1");
    expect(calls[0]?.init.headers["x-event-sequence"]).toBe("1");
    expect(calls[0]?.init.headers["authorization"]).toBe("Bearer segredo-de-teste");
    expect(JSON.parse(calls[0]?.init.body ?? "{}")).toMatchObject({
      entity: "order",
      external_id: "PED-1",
    });
  });

  it("sem resolver de segredo falha fechado e não chama o fetch", async () => {
    const fetchFake = vi.fn(async () => fakeResponse(200, "{}"));
    const adapter = createRestAdapter(
      { base_url: "https://erp.exemplo", secret_ref: "erp/loja-1" },
      { fetch: fetchFake },
    );
    await expect(adapter.push(orderEnvelope(), { path: "pedidos" })).rejects.toThrow(/fail-closed/);
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it("segredo ausente cita só a referência, nunca valor", async () => {
    const adapter = createRestAdapter(
      { base_url: "https://erp.exemplo", secret_ref: "erp/loja-1" },
      { fetch: async () => fakeResponse(200, "{}"), resolveSecret: async () => null },
    );
    await expect(adapter.pull({ path: "produtos" })).rejects.toThrow(/erp\/loja-1/);
  });

  it("path absoluto ou com traversal é recusado (nenhum endpoint inventado)", async () => {
    const adapter = createRestAdapter(
      { base_url: "https://erp.exemplo" },
      { fetch: async () => fakeResponse(200, "{}") },
    );
    await expect(adapter.pull({ path: "https://outro.exemplo/x" })).rejects.toThrow(/relativo/);
    await expect(adapter.pull({ path: "../admin" })).rejects.toThrow(/relativo/);
    await expect(adapter.pull({ path: "" })).rejects.toThrow(/relativo/);
  });

  it("pull monta query de cursor/since/limit explícitos", async () => {
    let seenUrl = "";
    const adapter = createRestAdapter(
      { base_url: "https://erp.exemplo" },
      {
        fetch: async (url) => {
          seenUrl = url;
          return fakeResponse(200, JSON.stringify({ items: [] }));
        },
      },
    );
    const result = await adapter.pull({
      path: "/produtos",
      cursor: "abc",
      since: "2026-12-29T00:00:00Z",
      limit: 50,
    });
    expect(result.ok).toBe(true);
    const url = new URL(seenUrl);
    expect(url.pathname).toBe("/produtos");
    expect(url.searchParams.get("cursor")).toBe("abc");
    expect(url.searchParams.get("limit")).toBe("50");
  });

  it("429/5xx são retryable com Retry-After; 422 é permanente", async () => {
    const adapter429 = createRestAdapter(
      { base_url: "https://erp.exemplo" },
      { fetch: async () => fakeResponse(429, "slow down", { "retry-after": "30" }) },
    );
    const limited = await adapter429.pull({ path: "produtos" });
    expect(limited).toMatchObject({
      ok: false,
      status: 429,
      error: { retryable: true, retry_after_ms: 30_000 },
    });

    const adapter422 = createRestAdapter(
      { base_url: "https://erp.exemplo" },
      { fetch: async () => fakeResponse(422, JSON.stringify({ erro: "inválido" })) },
    );
    expect((await adapter422.pull({ path: "produtos" })).error?.retryable).toBe(false);
  });

  it("falha de rede vira resultado retryable, não exceção", async () => {
    const adapter = createRestAdapter(
      { base_url: "https://erp.exemplo" },
      {
        fetch: async () => {
          throw new TypeError("fetch failed");
        },
      },
    );
    const result = await adapter.pull({ path: "produtos" });
    expect(result).toMatchObject({
      ok: false,
      status: null,
      error: { code: "network_error", retryable: true },
    });
  });

  it("envelope inválido não é enviado", async () => {
    const fetchFake = vi.fn(async () => fakeResponse(200, "{}"));
    const adapter = createRestAdapter({ base_url: "https://erp.exemplo" }, { fetch: fetchFake });
    const result = await adapter.push({ ...orderEnvelope(), sequence: -1 }, { path: "pedidos" });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("invalid_envelope");
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it("auth_header/scheme configuráveis; config inválida lança na criação", async () => {
    let seenHeaders: Record<string, string> = {};
    const adapter = createRestAdapter(
      {
        base_url: "https://erp.exemplo",
        secret_ref: "erp/chave",
        auth_header: "x-custom-auth",
        auth_scheme: "",
      },
      {
        fetch: async (_url, init) => {
          seenHeaders = init.headers;
          return fakeResponse(200, "{}");
        },
        resolveSecret: async () => "valor-teste",
      },
    );
    await adapter.pull({ path: "produtos" });
    expect(seenHeaders["x-custom-auth"]).toBe("valor-teste");
    expect(seenHeaders["authorization"]).toBeUndefined();
    expect(() =>
      createRestAdapter({ base_url: "não é url" }, { fetch: async () => fakeResponse(200, "") }),
    ).toThrow(/inválida/);
  });
});

describe("webhook HMAC via WebCrypto", () => {
  const secret = "segredo-webhook-de-teste";
  const now = () => new Date("2026-12-29T12:00:00Z");

  it("assina e verifica ida e volta (t=...,v1=hex)", async () => {
    const { header, body } = await signWebhookPayload({ ok: true }, secret, { now });
    expect(header).toMatch(/^t=1798545600,v1=[0-9a-f]{64}$/);
    expect(body).toBe('{"ok":true}');
    const verified = await verifyWebhookSignature({
      body,
      signature_header: header,
      secret,
      now,
    });
    expect(verified.ok).toBe(true);
  });

  it("corpo adulterado, segredo errado e header ausente/malformado falham", async () => {
    const { header, body } = await signWebhookPayload("payload", secret, { now });
    expect(
      (await verifyWebhookSignature({ body: "outro", signature_header: header, secret, now })).ok,
    ).toBe(false);
    expect(
      (
        await verifyWebhookSignature({
          body,
          signature_header: header,
          secret: "errado",
          now,
        })
      ).ok,
    ).toBe(false);
    expect((await verifyWebhookSignature({ body, signature_header: null, secret, now })).ok).toBe(
      false,
    );
    expect((await verifyWebhookSignature({ body, signature_header: "lixo", secret, now })).ok).toBe(
      false,
    );
  });

  it("assinatura velha é replay e falha fora da tolerância", async () => {
    const { header, body } = await signWebhookPayload("payload", secret, {
      timestampSeconds: Math.floor(now().getTime() / 1000) - 3600,
    });
    const result = await verifyWebhookSignature({
      body,
      signature_header: header,
      secret,
      now,
    });
    expect(result).toMatchObject({ ok: false, code: "signature_stale" });
  });

  it("adaptador resolve segredo por referência e receive valida envelope", async () => {
    const adapter = createWebhookAdapter(
      { secret_ref: "webhook/loja-1" },
      { resolveSecret: async () => secret, now },
    );
    const envelope = orderEnvelope();
    const { header, body } = await adapter.sign(envelope);
    const received = await adapter.receive({ body, signature_header: header });
    expect(received.ok).toBe(true);
    if (received.ok) expect(received.value.event_id).toBe("evt-order-1");

    const tampered = await adapter.receive({
      body: body.replace("PED-1", "PED-2"),
      signature_header: header,
    });
    expect(tampered.ok).toBe(false);
  });

  it("receive com JSON inválido (assinatura ok) reporta parse_error", async () => {
    const adapter = createWebhookAdapter(
      { secret_ref: "webhook/loja-1" },
      { resolveSecret: async () => secret, now },
    );
    const { header, body } = await adapter.sign("não é json");
    const received = await adapter.receive({ body, signature_header: header });
    expect(received.ok).toBe(false);
    if (!received.ok) expect(received.errors[0]?.code).toBe("parse_error");
  });

  it("sem resolver, verify falha fechado sem lançar", async () => {
    const adapter = createWebhookAdapter({ secret_ref: "webhook/loja-1" }, { now });
    const result = await adapter.verify({ body: "{}", signature_header: "t=1,v1=aa" });
    expect(result).toMatchObject({ ok: false, code: "secret_unavailable" });
  });

  it("timingSafeEqualHex compara conteúdo e comprimento", () => {
    expect(timingSafeEqualHex("abcd", "abcd")).toBe(true);
    expect(timingSafeEqualHex("abcd", "abce")).toBe(false);
    expect(timingSafeEqualHex("abc", "abcd")).toBe(false);
  });
});

describe("adaptador de arquivo CSV/XML", () => {
  const records: CanonicalRecord[] = [
    {
      domain: "product",
      external_id: "EXT-1",
      sku: "SKU-1",
      ean: "7890000000017",
      data: { name: "Arroz & feijão", price_cents: 1290 },
    },
    {
      domain: "product",
      external_id: "EXT-2",
      sku: "SKU-2",
      ean: null,
      deleted: true,
      data: { name: "=formula" },
    },
  ];

  it("CSV: serialize → parse volta aos mesmos registros, fórmula neutralizada", () => {
    const adapter = createFileAdapter({ format: "csv", domain: "product" });
    const text = adapter.serialize(records);
    expect(text).toContain("'=formula");
    const parsed = adapter.parse(text);
    expect(parsed.fatal).toBeNull();
    expect(parsed.records).toHaveLength(2);
    expect(parsed.records[0]).toMatchObject({
      external_id: "EXT-1",
      data: { name: "Arroz & feijão", price_cents: 1290 },
    });
    expect(parsed.records[1]?.deleted).toBe(true);
  });

  it("XML: serialize sem DOCTYPE e parse de volta (round-trip)", () => {
    const adapter = createFileAdapter({ format: "xml", domain: "product" });
    const text = adapter.serialize(records);
    expect(text).not.toMatch(/DOCTYPE/);
    expect(text).toContain("Arroz &amp; feijão");
    const parsed = adapter.parse(text);
    expect(parsed.fatal).toBeNull();
    expect(parsed.records).toHaveLength(2);
    expect(parsed.records[0]).toMatchObject({
      external_id: "EXT-1",
      sku: "SKU-1",
      data: { name: "Arroz & feijão", price_cents: 1290 },
    });
    expect(parsed.records[1]?.deleted).toBe(true);
  });

  it("acceptFile recusa extensão de outro formato", () => {
    const adapter = createFileAdapter({ format: "csv", domain: "product" });
    const result = adapter.acceptFile({ name: "produtos.xml", content: "<records/>" });
    expect(result.fatal?.code).toBe("invalid_format");
    expect(adapter.acceptFile({ name: "produtos.CSV", content: "sku\nA" }).records).toHaveLength(1);
  });
});

describe("agente local outbound: poll/ack", () => {
  it("normalizePollRequest valida agente/capabilities e limita limit/wait", () => {
    const ok = normalizePollRequest({
      agent_id: " agente-1 ",
      capabilities: ["order", "order", "stock"],
      limit: 9999,
      wait_ms: 999999,
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value).toMatchObject({
        agent_id: "agente-1",
        capabilities: ["order", "stock"],
        limit: 100,
        wait_ms: 30_000,
      });
    }
    expect(normalizePollRequest({ agent_id: "" }).ok).toBe(false);
    expect(normalizePollRequest({ agent_id: "a", capabilities: ["banana"] }).ok).toBe(false);
  });

  it("pollOnce ordena por sequência, deduplica e isola inválidos", async () => {
    const command = (sequence: number, suffix = String(sequence)) =>
      buildEnvelope(
        { entity: "order", external_id: "PED-1", sequence, payload: {} },
        { idFactory: () => `evt-${suffix}`, now: () => new Date("2026-12-29T12:00:00Z") },
      );
    const adapter = createLocalAgentAdapter({
      transport: {
        poll: async () => ({
          commands: [command(2), command(1), command(1), { lixo: true }],
          next_cursor: "cursor-2",
          poll_after_ms: 5000,
        }),
        ack: async () => ({ ok: true }),
      },
    });
    const result = await adapter.pollOnce({ agent_id: "agente-1", capabilities: ["order"] });
    expect(result.ok).toBe(true);
    expect(result.commands.map((c) => c.sequence)).toEqual([1, 2]);
    expect(result.duplicates_skipped).toBe(1);
    expect(result.invalid).toHaveLength(1);
    expect(result.next_cursor).toBe("cursor-2");
    expect(result.poll_after_ms).toBe(5000);
  });

  it("falha de transporte no poll vira erro retryable com cursor preservado", async () => {
    const adapter = createLocalAgentAdapter({
      transport: {
        poll: async () => {
          throw new TypeError("fetch failed");
        },
        ack: async () => null,
      },
    });
    const result = await adapter.pollOnce({ agent_id: "agente-1", cursor: "c1" });
    expect(result).toMatchObject({
      ok: false,
      next_cursor: "c1",
      error: { retryable: true },
    });
  });

  it("buildAck/validateAck e tradução para a fila", () => {
    const envelope = orderEnvelope();
    const ack = buildAck(envelope, {
      agent_id: "agente-1",
      status: "applied",
      now: () => new Date("2026-12-29T12:01:00Z"),
    });
    expect(ack).toMatchObject({
      event_id: "evt-order-1",
      idempotency_key: envelope.idempotency_key,
      sequence: 1,
      acked_at: "2026-12-29T12:01:00.000Z",
    });
    expect(validateAck(ack).ok).toBe(true);
    expect(validateAck({ ...ack, status: "talvez" }).ok).toBe(false);
    expect(validateAck(null).ok).toBe(false);

    expect(ackToQueueDecision({ ack, status: "processing" }).status).toBe("completed");
    expect(
      ackToQueueDecision({ ack: { ...ack, status: "duplicate" }, status: "pending" }).status,
    ).toBe("completed");
    expect(
      ackToQueueDecision({ ack: { ...ack, status: "rejected" }, status: "processing" }).status,
    ).toBe("dead_letter");
    expect(
      ackToQueueDecision({
        ack: { ...ack, status: "failed" },
        status: "processing",
        attempt: 1,
        policy: { jitter_ratio: 0 },
        now: new Date("2026-12-29T12:00:00Z"),
      }).status,
    ).toBe("retry");
  });

  it("sendAck valida antes de enviar e reporta falha de transporte", async () => {
    const sent: unknown[] = [];
    const adapter = createLocalAgentAdapter({
      transport: {
        poll: async () => ({ commands: [] }),
        ack: async (ack) => {
          sent.push(ack);
          return { ok: true };
        },
      },
    });
    const ack = buildAck(orderEnvelope(), { agent_id: "agente-1", status: "applied" });
    expect((await adapter.sendAck(ack)).ok).toBe(true);
    expect(sent).toHaveLength(1);
    const invalid = await adapter.sendAck({ ...ack, event_id: "" });
    expect(invalid.ok).toBe(false);
    expect(sent).toHaveLength(1); // inválido não foi enviado

    const failing = createLocalAgentAdapter({
      transport: {
        poll: async () => ({ commands: [] }),
        ack: async () => {
          throw new TypeError("fetch failed");
        },
      },
    });
    expect((await failing.sendAck(ack)).error?.retryable).toBe(true);
  });
});
