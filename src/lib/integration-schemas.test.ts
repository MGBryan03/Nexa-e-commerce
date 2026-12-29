import { describe, expect, it } from "vitest";
import {
  authorityBlock,
  authorityFor,
  canConnect,
  connectionReadiness,
  hasSecretKeys,
  isMissingIntegrationMigrationError,
  listIntegrationQueueSchema,
  requeueIntegrationEventSchema,
  saveIntegrationConnectionSchema,
  startIntegrationReconciliationSchema,
} from "./integration-schemas";

const uuid = "00000000-0000-4000-8000-000000000001";
const base = { name: "SIP loja", provider: "sip", adapter: "rest" } as const;

describe("saveIntegrationConnectionSchema", () => {
  it("aceita configuração preparatória mínima (estado omitido = servidor decide)", () => {
    const parsed = saveIntegrationConnectionSchema.parse({ ...base });
    expect(parsed.status).toBeUndefined();
    expect(parsed.provider).toBe("sip");
  });

  it("recusa provider/adapter/status fora do contrato e campo desconhecido", () => {
    expect(() => saveIntegrationConnectionSchema.parse({ ...base, provider: "bling" })).toThrow();
    expect(() => saveIntegrationConnectionSchema.parse({ ...base, adapter: "ftp" })).toThrow();
    expect(() => saveIntegrationConnectionSchema.parse({ ...base, status: "online" })).toThrow();
    expect(() => saveIntegrationConnectionSchema.parse({ ...base, api_key: "x" })).toThrow();
  });

  it("secret_ref é só o NOME: valor de segredo é recusado", () => {
    expect(
      saveIntegrationConnectionSchema.parse({ ...base, secret_ref: "SIP_API_KEY" }).secret_ref,
    ).toBe("SIP_API_KEY");
    for (const bad of ["sip_api_key", "sk-live-123", "SIP API KEY", "KEY=abc123", "AB"]) {
      expect(() => saveIntegrationConnectionSchema.parse({ ...base, secret_ref: bad })).toThrow();
    }
  });

  it("config sem segredo em nenhum nível; endpoint só https", () => {
    expect(
      saveIntegrationConnectionSchema.parse({
        ...base,
        config: { endpoint_url: "https://erp.exemplo.com/v1", scopes: ["catalog:read"] },
      }).config?.endpoint_url,
    ).toContain("https://");
    expect(() =>
      saveIntegrationConnectionSchema.parse({
        ...base,
        config: { endpoint_url: "http://erp.exemplo.com" },
      }),
    ).toThrow();
    expect(() =>
      saveIntegrationConnectionSchema.parse({ ...base, config: { notes: "ok", token: "x" } }),
    ).toThrow();
  });

  it("connected com portão fechado é recusado; com os três portões, aceito", () => {
    expect(() =>
      saveIntegrationConnectionSchema.parse({
        ...base,
        status: "connected",
        docs_received: false,
        credentials_configured: true,
        secret_ref: "SIP_API_KEY",
        homologated_at: "2026-12-01T10:00:00Z",
      }),
    ).toThrow();
    expect(() =>
      saveIntegrationConnectionSchema.parse({
        ...base,
        status: "connected",
        docs_received: true,
        credentials_configured: true,
        secret_ref: "SIP_API_KEY",
        homologated_at: null,
      }),
    ).toThrow();
    const ok = saveIntegrationConnectionSchema.parse({
      ...base,
      status: "connected",
      docs_received: true,
      credentials_configured: true,
      secret_ref: "SIP_API_KEY",
      homologated_at: "2026-12-01T10:00:00Z",
    });
    expect(ok.status).toBe("connected");
  });

  it("credencial configurada em rest/webhook exige secret_ref; homologação futura não", () => {
    expect(() =>
      saveIntegrationConnectionSchema.parse({ ...base, credentials_configured: true }),
    ).toThrow();
    expect(
      saveIntegrationConnectionSchema.parse({
        ...base,
        adapter: "file",
        credentials_configured: true,
      }).credentials_configured,
    ).toBe(true);
    expect(() =>
      saveIntegrationConnectionSchema.parse({
        ...base,
        homologated_at: "2999-01-01T00:00:00Z",
      }),
    ).toThrow();
  });

  it("authority por domínio: valor/domínio inválido é erro", () => {
    expect(
      saveIntegrationConnectionSchema.parse({
        ...base,
        authority: { price: "erp", promo: "nexxa", stock: "shared" },
      }).authority,
    ).toEqual({ price: "erp", promo: "nexxa", stock: "shared" });
    expect(() =>
      saveIntegrationConnectionSchema.parse({ ...base, authority: { price: "pdv" } }),
    ).toThrow();
    expect(() =>
      saveIntegrationConnectionSchema.parse({ ...base, authority: { fiscal: "erp" } }),
    ).toThrow();
  });
});

describe("helpers puros", () => {
  it("authorityFor: ausente/inválido = nexxa", () => {
    expect(authorityFor({}, "price")).toBe("nexxa");
    expect(authorityFor(null, "stock")).toBe("nexxa");
    expect(authorityFor({ price: "erp" }, "price")).toBe("erp");
    expect(authorityFor({ price: "shared" }, "price")).toBe("shared");
  });

  it("readiness lista os portões que faltam", () => {
    expect(connectionReadiness({})).toEqual([
      "docs_received",
      "credentials_configured",
      "homologated_at",
    ]);
    expect(
      canConnect({
        docs_received: true,
        credentials_configured: true,
        homologated_at: "2026-12-01T10:00:00Z",
      }),
    ).toBe(true);
    expect(canConnect({ docs_received: true })).toBe(false);
  });

  it("authorityBlock: só conexão ativa da loja com authority erp bloqueia", () => {
    const store = "00000000-0000-4000-8000-0000000000aa";
    const other = "00000000-0000-4000-8000-0000000000bb";
    const erpPrice = { store_id: store, status: "configured", authority: { price: "erp" } };
    expect(authorityBlock([erpPrice], store, "price")).toBe(erpPrice);
    // Promo é outro domínio: authority de preço não bloqueia promoção.
    expect(authorityBlock([erpPrice], store, "promo")).toBeNull();
    // Desligada não trava o painel; outra loja também não.
    expect(authorityBlock([{ ...erpPrice, status: "disconnected" }], store, "price")).toBeNull();
    expect(authorityBlock([erpPrice], other, "price")).toBeNull();
    // Conexão global vale para qualquer loja; shared não bloqueia.
    expect(authorityBlock([{ ...erpPrice, store_id: null }], other, "price")).not.toBeNull();
    expect(
      authorityBlock(
        [{ store_id: store, status: "connected", authority: { price: "shared" } }],
        store,
        "price",
      ),
    ).toBeNull();
  });

  it("hasSecretKeys enxerga chave aninhada e em lista, sem barrar secret_ref", () => {
    expect(hasSecretKeys({ endpoint_url: "https://x", secret_ref: "SIP_API_KEY" })).toBe(false);
    expect(hasSecretKeys({ auth: { api_key: "x" } })).toBe(true);
    expect(hasSecretKeys([{ "client-secret": "x" }])).toBe(true);
    expect(hasSecretKeys({ credentials_configured: true })).toBe(false);
    expect(hasSecretKeys(null)).toBe(false);
  });

  it("migration ausente é reconhecida (Postgres e PostgREST)", () => {
    expect(isMissingIntegrationMigrationError({ code: "42P01" })).toBe(true);
    expect(isMissingIntegrationMigrationError({ code: "PGRST205" })).toBe(true);
    expect(isMissingIntegrationMigrationError({ message: "relation does not exist" })).toBe(true);
    expect(isMissingIntegrationMigrationError({ code: "23505", message: "duplicate" })).toBe(false);
    expect(isMissingIntegrationMigrationError(null)).toBe(false);
  });
});

describe("schemas de fila/requeue/reconciliação", () => {
  it("fila aplica padrões e recusa status/direção inválidos", () => {
    expect(listIntegrationQueueSchema.parse({})).toMatchObject({
      direction: "outbox",
      limit: 100,
      offset: 0,
    });
    expect(() => listIntegrationQueueSchema.parse({ status: "failed" })).toThrow();
    expect(() => listIntegrationQueueSchema.parse({ direction: "both" })).toThrow();
  });

  it("requeue exige uuid e direção válida", () => {
    expect(requeueIntegrationEventSchema.parse({ id: uuid })).toMatchObject({
      direction: "outbox",
    });
    expect(() => requeueIntegrationEventSchema.parse({ id: "evt-1" })).toThrow();
  });

  it("reconciliação exige conexão e escopo conhecido", () => {
    expect(startIntegrationReconciliationSchema.parse({ connection_id: uuid })).toMatchObject({
      scope: "links",
    });
    expect(() => startIntegrationReconciliationSchema.parse({ scope: "links" })).toThrow();
    expect(() =>
      startIntegrationReconciliationSchema.parse({ connection_id: uuid, scope: "fiscal" }),
    ).toThrow();
  });
});
