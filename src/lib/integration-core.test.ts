import { describe, expect, it } from "vitest";
import {
  DEFAULT_AUTHORITY,
  EMPTY_SEQUENCE_STATE,
  INTEGRATION_DOMAINS,
  IntegrationError,
  assertCanLocalEdit,
  buildEnvelope,
  canEditAs,
  canLocalEdit,
  changedFields,
  classifyIntegrationError,
  computeRetryDelayMs,
  createSequenceTracker,
  decideQueueTransition,
  deriveIdempotencyKey,
  deterministicJitter,
  evaluateSequence,
  isRetryableHttpStatus,
  matchEntity,
  normalizeEan,
  normalizeRetryPolicy,
  normalizeSku,
  parseCanonicalFile,
  parseIntegrationCsv,
  parseIntegrationXml,
  reconcile,
  recordSequence,
  resolveAuthority,
  runBatch,
  summarizeBatch,
  syncDirection,
  validateEnvelope,
  type CanonicalRecord,
  type LocalEntityRef,
} from "./integration-core";

const envelope = (overrides: Record<string, unknown> = {}) => ({
  version: 1,
  event_id: "evt-1",
  idempotency_key: "key-1",
  entity: "product",
  external_id: "EXT-1",
  sequence: 1,
  occurred_at: "2026-12-29T12:00:00.000Z",
  payload: { name: "Arroz" },
  ...overrides,
});

describe("domínios e autoridade", () => {
  it("cobre todos os domínios do contrato", () => {
    expect(INTEGRATION_DOMAINS).toEqual([
      "catalog",
      "product",
      "category",
      "brand",
      "price",
      "promotion",
      "stock",
      "order",
      "cancellation",
      "return",
      "ack",
    ]);
    for (const domain of INTEGRATION_DOMAINS) {
      expect(DEFAULT_AUTHORITY[domain]).toBeDefined();
    }
  });

  it("defaults: cadastro/preço do ERP, pedido da loja, devolução manual", () => {
    expect(resolveAuthority("product")).toBe("erp");
    expect(resolveAuthority("price")).toBe("erp");
    expect(resolveAuthority("order")).toBe("nexxa");
    expect(resolveAuthority("return")).toBe("manual");
    expect(canLocalEdit("order")).toBe(true);
    expect(canLocalEdit("product")).toBe(false);
    expect(canLocalEdit("return")).toBe(true); // manual = edição humana local
    expect(syncDirection("product")).toBe("inbound");
    expect(syncDirection("order")).toBe("outbound");
    expect(syncDirection("return")).toBe("manual");
  });

  it("override por domínio muda autoridade, direção e edição local", () => {
    const overrides = { stock: "erp", price: "nexxa" } as const;
    expect(resolveAuthority("stock", overrides)).toBe("erp");
    expect(canLocalEdit("price", overrides)).toBe(true);
    expect(canEditAs("stock", "erp", overrides)).toBe(true);
    expect(canEditAs("stock", "pdv", overrides)).toBe(false);
    expect(syncDirection("price", overrides)).toBe("outbound");
  });

  it("autoridade inválida e edição somente-leitura lançam erro tipado", () => {
    expect(() => resolveAuthority("price", { price: "ninguem" as never })).toThrow(
      IntegrationError,
    );
    expect(() => assertCanLocalEdit("price")).toThrow(/somente leitura/);
    expect(() => assertCanLocalEdit("order")).not.toThrow();
  });
});

describe("envelope versionado", () => {
  it("valida e normaliza envelope correto", () => {
    const result = validateEnvelope(envelope({ external_id: " EXT-1 " }));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.external_id).toBe("EXT-1");
      expect(result.value.version).toBe(1);
    }
  });

  it("rejeita versão, domínio, sequência e timestamp inválidos com paths", () => {
    const result = validateEnvelope(
      envelope({ version: 2, entity: "cliente", sequence: -1, occurred_at: "ontem" }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.map((e) => e.path)).toEqual(
        expect.arrayContaining(["version", "entity", "sequence", "occurred_at"]),
      );
    }
  });

  it("rejeita payload não-objeto e campos obrigatórios ausentes", () => {
    expect(validateEnvelope(null).ok).toBe(false);
    expect(validateEnvelope(envelope({ payload: [1] })).ok).toBe(false);
    expect(validateEnvelope(envelope({ event_id: " " })).ok).toBe(false);
    expect(validateEnvelope(envelope({ idempotency_key: "" })).ok).toBe(false);
  });

  it("buildEnvelope deriva idempotency_key determinística e usa injeções", () => {
    const built = buildEnvelope(
      { entity: "order", external_id: "PED 1", sequence: 3, payload: { total_cents: 100 } },
      { idFactory: () => "evt-fixed", now: () => new Date("2026-12-29T10:00:00Z") },
    );
    expect(built.event_id).toBe("evt-fixed");
    expect(built.occurred_at).toBe("2026-12-29T10:00:00.000Z");
    expect(built.idempotency_key).toBe("v1:nexxa:order:PED%201:3");
    expect(deriveIdempotencyKey({ entity: "order", external_id: "PED 1", sequence: 3 })).toBe(
      built.idempotency_key,
    );
    // mesmo efeito ⇒ mesma chave; sequência nova ⇒ chave nova
    expect(deriveIdempotencyKey({ entity: "order", external_id: "PED 1", sequence: 4 })).not.toBe(
      built.idempotency_key,
    );
  });

  it("buildEnvelope inválido lança com issues", () => {
    expect(() =>
      buildEnvelope(
        { entity: "order", external_id: "", sequence: 1, payload: {} },
        { idFactory: () => "evt-1" },
      ),
    ).toThrow(IntegrationError);
  });
});

describe("matching external_id > SKU > EAN", () => {
  const locals: LocalEntityRef[] = [
    { id: "a", external_id: "EXT-A", sku: "SKU-A", ean: "7890000000017" },
    { id: "b", external_id: "EXT-B", sku: "SKU-B", ean: "7890000000024" },
    { id: "c", external_id: null, sku: "SKU-C", ean: "7890000000017" },
  ];

  it("external_id vence SKU/EAN que apontam para outro", () => {
    const result = matchEntity(
      { external_id: "EXT-B", sku: "SKU-A", ean: "7890000000017" },
      locals,
    );
    expect(result).toMatchObject({ status: "matched", by: "external_id" });
    if (result.status === "matched") expect(result.local.id).toBe("b");
  });

  it("sem external_id conhecido, cai para SKU (sem caixa) e depois EAN", () => {
    expect(matchEntity({ external_id: "NOVO", sku: " sku-a " }, locals)).toMatchObject({
      status: "matched",
      by: "sku",
    });
    expect(matchEntity({ ean: "789 0000-000024" }, locals)).toMatchObject({
      status: "matched",
      by: "ean",
    });
  });

  it("EAN duplicado é ambíguo e exige manual, sem casar no chute", () => {
    const result = matchEntity({ ean: "7890000000017" }, locals);
    expect(result.status).toBe("ambiguous");
    if (result.status === "ambiguous") {
      expect(result.requires_manual).toBe(true);
      expect(result.candidates.map((c) => c.id)).toEqual(["a", "c"]);
    }
  });

  it("ambiguidade na chave forte não cai para a fraca", () => {
    const duplicated: LocalEntityRef[] = [
      { id: "x", external_id: "EXT-X", sku: "SKU-1" },
      { id: "y", external_id: "EXT-X", sku: "SKU-2" },
    ];
    const result = matchEntity({ external_id: "EXT-X", sku: "SKU-1" }, duplicated);
    expect(result.status).toBe("ambiguous");
  });

  it("sem identidade ou sem correspondente é unmatched", () => {
    expect(matchEntity({}, locals).status).toBe("unmatched");
    expect(matchEntity({ sku: "  ", ean: "abc" }, locals).status).toBe("unmatched");
    expect(matchEntity({ sku: "SKU-Z" }, locals).status).toBe("unmatched");
  });

  it("normalizações de SKU/EAN", () => {
    expect(normalizeSku(" abc-1 ")).toBe("ABC-1");
    expect(normalizeSku("")).toBeNull();
    expect(normalizeEan("789-0000 000017")).toBe("7890000000017");
    expect(normalizeEan("789ABC")).toBeNull();
  });
});

describe("retry com backoff, cap e jitter determinístico", () => {
  it("cresce exponencialmente e respeita o cap duro", () => {
    const policy = { base_delay_ms: 1000, multiplier: 2, max_delay_ms: 5000, jitter_ratio: 0 };
    expect(computeRetryDelayMs(1, policy)).toBe(1000);
    expect(computeRetryDelayMs(2, policy)).toBe(2000);
    expect(computeRetryDelayMs(3, policy)).toBe(4000);
    expect(computeRetryDelayMs(4, policy)).toBe(5000);
    expect(computeRetryDelayMs(30, policy)).toBe(5000);
  });

  it("jitter injetado é simétrico e nunca passa do cap", () => {
    const policy = { base_delay_ms: 1000, multiplier: 1, max_delay_ms: 1000, jitter_ratio: 0.2 };
    expect(computeRetryDelayMs(1, policy, 0)).toBe(900);
    expect(computeRetryDelayMs(1, policy, 0.5)).toBe(1000);
    expect(computeRetryDelayMs(1, policy, 1)).toBe(1000); // cap duro
    expect(computeRetryDelayMs(1, policy, () => 0)).toBe(900);
  });

  it("jitter por seed é determinístico e fica em [0,1)", () => {
    expect(deterministicJitter("key-1", 2)).toBe(deterministicJitter("key-1", 2));
    expect(deterministicJitter("key-1", 2)).not.toBe(deterministicJitter("key-1", 3));
    for (let attempt = 1; attempt <= 20; attempt += 1) {
      const value = deterministicJitter("seed", attempt);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
    }
    const policy = { base_delay_ms: 1000, jitter_ratio: 0.5 };
    expect(computeRetryDelayMs(2, policy, "key-1")).toBe(computeRetryDelayMs(2, policy, "key-1"));
  });

  it("policy inválida é normalizada com limites seguros", () => {
    const policy = normalizeRetryPolicy({
      base_delay_ms: -5,
      max_delay_ms: 1,
      multiplier: 0,
      max_attempts: 0,
      jitter_ratio: 9,
    });
    expect(policy.base_delay_ms).toBe(0);
    expect(policy.max_delay_ms).toBeGreaterThanOrEqual(policy.base_delay_ms);
    expect(policy.multiplier).toBe(1);
    expect(policy.max_attempts).toBe(1);
    expect(policy.jitter_ratio).toBe(1);
  });
});

describe("decisão de fila", () => {
  const now = new Date("2026-12-29T12:00:00.000Z");
  const policy = { base_delay_ms: 1000, multiplier: 2, max_attempts: 3, jitter_ratio: 0 };

  it("pending/retry iniciam; processing conclui", () => {
    expect(decideQueueTransition({ status: "pending", outcome: "start" }).status).toBe(
      "processing",
    );
    expect(decideQueueTransition({ status: "retry", outcome: "start" }).status).toBe("processing");
    expect(decideQueueTransition({ status: "processing", outcome: "succeeded" }).status).toBe(
      "completed",
    );
  });

  it("falha transitória agenda retry com backoff; esgotou vira dead_letter", () => {
    const retry = decideQueueTransition({
      status: "processing",
      outcome: "failed_retryable",
      attempt: 1,
      policy,
      now,
    });
    expect(retry.status).toBe("retry");
    expect(retry.delay_ms).toBe(1000);
    expect(retry.next_attempt_at).toBe("2026-12-29T12:00:01.000Z");

    const dead = decideQueueTransition({
      status: "processing",
      outcome: "failed_retryable",
      attempt: 3,
      policy,
      now,
    });
    expect(dead.status).toBe("dead_letter");
    expect(dead.requires_manual).toBe(true);
  });

  it("falha permanente vai direto para dead_letter", () => {
    const dead = decideQueueTransition({
      status: "processing",
      outcome: "failed_permanent",
      attempt: 1,
      policy,
      now,
    });
    expect(dead.status).toBe("dead_letter");
    expect(dead.next_attempt_at).toBeNull();
  });

  it("duplicado conclui sem reaplicar; fora de ordem volta a pending com delay", () => {
    expect(decideQueueTransition({ status: "pending", outcome: "duplicate" }).status).toBe(
      "completed",
    );
    const deferred = decideQueueTransition({
      status: "processing",
      outcome: "out_of_order",
      attempt: 1,
      policy,
      now,
    });
    expect(deferred.status).toBe("pending");
    expect(deferred.delay_ms).toBe(1000);
  });

  it("dead_letter só sai por requeue manual, que zera tentativas", () => {
    expect(decideQueueTransition({ status: "dead_letter", outcome: "start" })).toMatchObject({
      status: "dead_letter",
      requires_manual: true,
    });
    expect(
      decideQueueTransition({ status: "dead_letter", outcome: "manual_requeue", attempt: 3 }),
    ).toMatchObject({ status: "pending", attempt: 0 });
    expect(decideQueueTransition({ status: "completed", outcome: "manual_requeue" }).status).toBe(
      "completed",
    );
  });

  it("transição inválida mantém estado em vez de inventar", () => {
    expect(decideQueueTransition({ status: "pending", outcome: "succeeded" }).status).toBe(
      "pending",
    );
    expect(
      decideQueueTransition({ status: "pending", outcome: "failed_retryable", attempt: 1 }).status,
    ).toBe("pending");
  });
});

describe("duplicado, stale e fora de ordem por sequência", () => {
  const evt = (sequence: number, suffix = String(sequence)) => ({
    event_id: `evt-${suffix}`,
    idempotency_key: `key-${suffix}`,
    entity: "stock" as const,
    external_id: "SKU-1",
    sequence,
  });

  it("primeiro evento define baseline; seguinte aceita", () => {
    const tracker = createSequenceTracker();
    expect(tracker.checkAndRecord(evt(10)).decision).toBe("accept");
    expect(tracker.checkAndRecord(evt(11)).decision).toBe("accept");
  });

  it("event_id ou idempotency_key repetidos são duplicado", () => {
    const tracker = createSequenceTracker();
    tracker.checkAndRecord(evt(1));
    expect(tracker.evaluate({ ...evt(2), event_id: "evt-1" }).decision).toBe("duplicate");
    expect(tracker.evaluate({ ...evt(2), idempotency_key: "key-1" })).toMatchObject({
      decision: "duplicate",
      queue_outcome: "duplicate",
    });
  });

  it("lacuna é out_of_order com esperado; atrasado é stale", () => {
    const tracker = createSequenceTracker();
    tracker.checkAndRecord(evt(1));
    expect(tracker.evaluate(evt(3))).toMatchObject({
      decision: "out_of_order",
      expected_sequence: 2,
      queue_outcome: "out_of_order",
    });
    // fora de ordem não registra: quando o 2 chegar, o 3 volta a ser aceito
    tracker.checkAndRecord(evt(2));
    expect(tracker.checkAndRecord(evt(3)).decision).toBe("accept");
    expect(tracker.evaluate(evt(2, "late"))).toMatchObject({
      decision: "stale",
      queue_outcome: "duplicate",
    });
  });

  it("sequência é por entidade+external_id e estado é serializável", () => {
    let state = recordSequence(evt(5), EMPTY_SEQUENCE_STATE);
    state = recordSequence({ ...evt(1), external_id: "SKU-2" }, state);
    expect(evaluateSequence(evt(6), state).decision).toBe("accept");
    expect(evaluateSequence({ ...evt(3), external_id: "SKU-2" }, state).decision).toBe(
      "out_of_order",
    );
    const snapshot = createSequenceTracker(state).snapshot();
    expect(JSON.parse(JSON.stringify(snapshot))).toEqual(snapshot);
  });
});

describe("falha parcial de lote", () => {
  it("resume sucesso total, parcial, falha total e vazio", () => {
    expect(summarizeBatch([]).overall).toBe("empty");
    expect(summarizeBatch([{ index: 0, external_id: "a", status: "succeeded" }]).overall).toBe(
      "succeeded",
    );
    const partial = summarizeBatch([
      { index: 0, external_id: "a", status: "succeeded" },
      { index: 1, external_id: "b", status: "failed", retryable: true },
      { index: 2, external_id: "c", status: "ambiguous" },
      { index: 3, external_id: "d", status: "duplicate" },
    ]);
    expect(partial.overall).toBe("partial_failure");
    expect(partial.retryable_indexes).toEqual([1]);
    expect(partial.manual_indexes).toEqual([2]);
    expect(summarizeBatch([{ index: 0, external_id: "a", status: "failed" }]).overall).toBe(
      "failed",
    );
  });

  it("runBatch não aborta o lote por um item e classifica o erro", async () => {
    const { results, summary } = await runBatch(
      ["a", "b", "c"],
      (item) => {
        if (item === "b") throw new IntegrationError("http_error", "HTTP 503", { retryable: true });
        if (item === "c") return { status: "ambiguous" as const };
        return undefined;
      },
      (item) => item,
    );
    expect(results.map((r) => r.status)).toEqual(["succeeded", "failed", "ambiguous"]);
    expect(summary.overall).toBe("partial_failure");
    expect(results[1]).toMatchObject({ retryable: true, error_code: "http_error" });
  });

  it("classifica HTTP e erros de transporte", () => {
    expect(isRetryableHttpStatus(429)).toBe(true);
    expect(isRetryableHttpStatus(503)).toBe(true);
    expect(isRetryableHttpStatus(422)).toBe(false);
    expect(classifyIntegrationError(new TypeError("fetch failed"))).toMatchObject({
      code: "network_error",
      retryable: true,
    });
    expect(classifyIntegrationError(new Error("boom")).retryable).toBe(false);
  });
});

describe("reconciliação full/incremental", () => {
  const record = (
    externalId: string,
    data: Record<string, unknown>,
    extra: Partial<CanonicalRecord> = {},
  ): CanonicalRecord => ({
    domain: "product",
    external_id: externalId,
    sku: null,
    ean: null,
    data,
    ...extra,
  });
  const local = [
    record("EXT-1", { name: "Arroz", price_cents: 100 }),
    record("EXT-2", { name: "Feijão", price_cents: 200 }),
    record("EXT-3", { name: "Óleo", price_cents: 300 }),
  ];

  it("full: create/update/unchanged/delete por ausência", () => {
    const result = reconcile({
      local,
      remote: [
        record("EXT-1", { name: "Arroz", price_cents: 110 }),
        record("EXT-2", { name: "Feijão", price_cents: 200 }),
        record("EXT-4", { name: "Sal", price_cents: 50 }),
      ],
      mode: "full",
    });
    expect(result.summary).toMatchObject({ creates: 1, updates: 1, unchanged: 1, deletes: 1 });
    expect(result.updates[0]?.changed_fields).toEqual(["price_cents"]);
    expect(result.deletes[0]?.external_id).toBe("EXT-3");
    expect(result.creates[0]?.external_id).toBe("EXT-4");
  });

  it("incremental: ausência NÃO exclui; tombstone explícito exclui", () => {
    const result = reconcile({
      local,
      remote: [record("EXT-1", {}, { deleted: true })],
      mode: "incremental",
    });
    expect(result.deletes.map((r) => r.external_id)).toEqual(["EXT-1"]);
    expect(result.summary.creates).toBe(0);
  });

  it("tombstone sem local é ignorado, não vira create nem erro", () => {
    const result = reconcile({
      local,
      remote: [record("EXT-9", {}, { deleted: true })],
      mode: "incremental",
    });
    expect(result.ignored_tombstones).toHaveLength(1);
    expect(result.creates).toHaveLength(0);
  });

  it("casa por SKU quando external_id é novo; ambíguo protege do delete", () => {
    const withSku: CanonicalRecord[] = [
      { domain: "product", external_id: null, sku: "SKU-1", ean: "111", data: { name: "A" } },
      { domain: "product", external_id: null, sku: "SKU-2", ean: "111", data: { name: "B" } },
    ];
    const bySku = reconcile({
      local: withSku,
      remote: [
        {
          domain: "product",
          external_id: "EXT-NEW",
          sku: "sku-1",
          ean: null,
          data: { name: "A2" },
        },
      ],
      mode: "incremental",
    });
    expect(bySku.updates[0]?.matched_by).toBe("sku");

    const ambiguous = reconcile({
      local: withSku,
      remote: [
        { domain: "product", external_id: null, sku: null, ean: "111", data: { name: "?" } },
      ],
      mode: "full",
    });
    expect(ambiguous.ambiguous).toHaveLength(1);
    expect(ambiguous.deletes).toHaveLength(0); // candidatos protegidos
    expect(ambiguous.creates).toHaveLength(0);
  });

  it("dois remotos para o mesmo local: segundo é ambíguo/manual", () => {
    const result = reconcile({
      local,
      remote: [
        record("EXT-1", { name: "Arroz", price_cents: 100 }),
        record("EXT-1", { name: "Arroz", price_cents: 999 }),
      ],
      mode: "incremental",
    });
    expect(result.unchanged).toHaveLength(1);
    expect(result.ambiguous).toHaveLength(1);
    expect(result.updates).toHaveLength(0);
  });

  it("changedFields compara fundo e respeita lista de campos", () => {
    const a = record("EXT-1", { name: "A", meta: { x: 1, y: 2 } });
    const b = record("EXT-1", { name: "A", meta: { y: 2, x: 1 }, extra: true });
    expect(changedFields(a, b)).toEqual(["extra"]);
    expect(changedFields(a, b, ["name"])).toEqual([]);
  });
});

describe("parse CSV seguro → canônico", () => {
  it("parseia com ;, vírgula decimal, aspas e aliases de identidade", () => {
    const csv = [
      "codigo_externo;sku;codigo_barras;name;price;stock;active",
      'EXT-1;SKU-1;7890000000017;"Arroz; tipo 1";12,90;5;true',
      "EXT-2;SKU-2;;Feijão;8,50;;false",
    ].join("\n");
    const result = parseIntegrationCsv(csv, { domain: "product" });
    expect(result.fatal).toBeNull();
    expect(result.errors).toEqual([]);
    expect(result.records).toHaveLength(2);
    expect(result.records[0]).toMatchObject({
      domain: "product",
      external_id: "EXT-1",
      sku: "SKU-1",
      ean: "7890000000017",
      data: { name: "Arroz; tipo 1", price: 12.9, stock: 5, active: true },
    });
    // stock vazio é null (desconhecido), nunca zero
    expect(result.records[1]?.data["stock"]).toBeNull();
  });

  it("linha ruim vira erro do item e as boas sobrevivem (parcial)", () => {
    const csv = [
      "external_id,name,price",
      "EXT-1,Arroz,10",
      ",Sem identidade,20",
      "EXT-3,Quebrado",
      "EXT-4,Sal,5",
    ].join("\n");
    const result = parseIntegrationCsv(csv, { domain: "product" });
    expect(result.records.map((r) => r.external_id)).toEqual(["EXT-1", "EXT-4"]);
    expect(result.errors.map((e) => e.row)).toEqual([3, 4]);
  });

  it("cabeçalho sem identidade, duplicado ou aspas abertas é fatal", () => {
    expect(parseIntegrationCsv("name,price\nArroz,10", { domain: "product" }).fatal?.code).toBe(
      "invalid_identity",
    );
    expect(parseIntegrationCsv("sku,sku\nA,B", { domain: "product" }).fatal?.message).toMatch(
      /duplicada/,
    );
    expect(
      parseIntegrationCsv('sku,name\nA,"aberto', { domain: "product" }).fatal?.message,
    ).toMatch(/Aspas/);
  });

  it("domain por linha é respeitado e inválido vira erro da linha", () => {
    const csv = ["external_id,domain,price_cents", "EXT-1,price,1990", "EXT-2,banana,10"].join(
      "\n",
    );
    const result = parseIntegrationCsv(csv, { domain: "product" });
    expect(result.records[0]).toMatchObject({ domain: "price", data: { price_cents: 1990 } });
    expect(result.errors).toHaveLength(1);
  });

  it("limites de tamanho/linhas são fatais", () => {
    expect(parseIntegrationCsv("sku\nA", { domain: "product", maxBytes: 2 }).fatal?.code).toBe(
      "payload_too_large",
    );
    expect(parseIntegrationCsv("sku\nA\nB", { domain: "product", maxRows: 1 }).fatal?.code).toBe(
      "payload_too_large",
    );
  });

  it("deleted=true vira tombstone canônico", () => {
    const result = parseIntegrationCsv("external_id,deleted\nEXT-1,true", {
      domain: "product",
    });
    expect(result.records[0]?.deleted).toBe(true);
  });
});

describe("parse XML seguro → canônico", () => {
  it("parseia registros com campos, atributos e entidades pré-definidas", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<records>
  <record external_id="EXT-1">
    <sku>SKU-1</sku>
    <name>Arroz &amp; feijão</name>
    <price_cents>1290</price_cents>
  </record>
  <record>
    <external_id>EXT-2</external_id>
    <name><![CDATA[Óleo <soja>]]></name>
    <stock>3</stock>
  </record>
</records>`;
    const result = parseIntegrationXml(xml, { domain: "product" });
    expect(result.fatal).toBeNull();
    expect(result.records).toHaveLength(2);
    expect(result.records[0]).toMatchObject({
      external_id: "EXT-1",
      sku: "SKU-1",
      data: { name: "Arroz & feijão", price_cents: 1290 },
    });
    expect(result.records[1]?.data).toMatchObject({ name: "Óleo <soja>", stock: 3 });
  });

  it("rejeita DOCTYPE/ENTITY (XXE) e entidades customizadas", () => {
    const xxe = `<?xml version="1.0"?>
<!DOCTYPE records [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>
<records><record><sku>A</sku><name>&xxe;</name></record></records>`;
    expect(parseIntegrationXml(xxe, { domain: "product" }).fatal?.message).toMatch(/DOCTYPE/);
    const custom = `<records><record><sku>A</sku><name>&inventada;</name></record></records>`;
    expect(parseIntegrationXml(custom, { domain: "product" }).fatal).not.toBeNull();
  });

  it("rejeita declaração <!...>, PI estranha e XML malformado (atômico)", () => {
    expect(
      parseIntegrationXml(`<records><!ELEMENT x></records>`, { domain: "product" }).fatal,
    ).not.toBeNull();
    expect(
      parseIntegrationXml(`<?php echo 1 ?><records/>`, { domain: "product" }).fatal,
    ).not.toBeNull();
    const malformed = parseIntegrationXml(`<records><record><sku>A</record></records>`, {
      domain: "product",
    });
    expect(malformed.fatal).not.toBeNull();
    expect(malformed.records).toEqual([]);
  });

  it("registro sem identidade é erro do item; recordTag filtra", () => {
    const xml = `<root>
      <item><sku>SKU-1</sku><name>A</name></item>
      <item><name>Sem identidade</name></item>
      <meta><sku>IGNORAR</sku></meta>
    </root>`;
    const result = parseIntegrationXml(xml, { domain: "product", recordTag: "item" });
    expect(result.records).toHaveLength(1);
    expect(result.errors).toHaveLength(1);
  });

  it("campos repetidos viram lista e aninhados viram objeto", () => {
    const xml = `<records><record><sku>SKU-1</sku>
      <tag>promo</tag><tag>novo</tag>
      <meta><origem>loja</origem></meta>
    </record></records>`;
    const result = parseIntegrationXml(xml, { domain: "product" });
    expect(result.records[0]?.data["tag"]).toEqual(["promo", "novo"]);
    expect(result.records[0]?.data["meta"]).toEqual({ origem: "loja" });
  });

  it("parseCanonicalFile despacha por formato", () => {
    expect(
      parseCanonicalFile("sku,name\nA,Arroz", "csv", { domain: "product" }).records,
    ).toHaveLength(1);
    expect(
      parseCanonicalFile("<records><record><sku>A</sku></record></records>", "xml", {
        domain: "product",
      }).records,
    ).toHaveLength(1);
  });
});
import { DB_AUTHORITY_DOMAIN, toDbAuthority } from "./integration-core";
describe("ponte authority 0012", () => {
  it("colapsa domínios e autoridades", () => {
    expect(DB_AUTHORITY_DOMAIN.promotion).toBe("promo");
    expect(DB_AUTHORITY_DOMAIN.cancellation).toBe("orders");
    expect(toDbAuthority("pdv")).toBe("erp");
    expect(toDbAuthority("manual")).toBe("shared");
  });
});
