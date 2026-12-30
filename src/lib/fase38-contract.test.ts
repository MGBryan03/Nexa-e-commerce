import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { passwordProblem, redactForLog, safeInternalPath, securityHeaders } from "./security-core";

const sql = readFileSync("drizzle/migrations/0030_fase38_hardening_lgpd.sql", "utf8");
const server = readFileSync("src/server.ts", "utf8");

describe("Fase 38 — core", () => {
  it("senha mínima 10 com letras e números", () => {
    expect(passwordProblem("curta1")).toBeTruthy();
    expect(passwordProblem("abcdefghij")).toBeTruthy();
    expect(passwordProblem("mercado2026")).toBeNull();
  });
  it("headers de segurança e HSTS só em https", () => {
    const h = securityHeaders(true);
    expect(h["x-frame-options"]).toBe("DENY");
    expect(h["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(h["strict-transport-security"]).toContain("max-age=");
    expect(securityHeaders(false)["strict-transport-security"]).toBeUndefined();
  });
  it("redação de log oculta segredo/cpf/jwt", () => {
    const out = JSON.stringify(redactForLog({ password: "x", cpf: "123.456.789-00", note: "ok" }));
    expect(out).not.toContain("123.456");
    expect(out).toContain("[oculto]");
    expect(out).toContain("ok");
  });
  it("redirect interno seguro", () => {
    expect(safeInternalPath("/conta")).toBe("/conta");
    expect(safeInternalPath("//evil.com")).toBe("/conta");
    expect(safeInternalPath("https://evil.com")).toBe("/conta");
    expect(safeInternalPath("/\\evil")).toBe("/conta");
  });
  it("healthz sem dados e headers em toda resposta", () => {
    expect(server).toContain('"/healthz"');
    expect(server).toContain("withSecurityHeaders(await handleFetch");
  });
});

describe("Fase 38 — migration 0030", () => {
  it("privacy_requests RLS dono/admin e rate limit", () => {
    expect(sql).toContain("ENABLE ROW LEVEL SECURITY");
    expect(sql).toContain("privacy_rate_limited");
    expect(sql).toContain("REVOKE ALL ON public.privacy_requests FROM PUBLIC, anon");
  });
  it("consent_events append-only via trigger", () => {
    expect(sql).toContain("log_marketing_consent_event");
    expect(sql).not.toMatch(/GRANT (UPDATE|DELETE) ON public\.consent_events/);
  });
  it("export curado sem hash/nota/custo", () => {
    const fn = sql.slice(sql.indexOf("export_my_data"), sql.indexOf("purge_expired_data"));
    expect(fn).not.toContain("guest_token_hash");
    expect(fn).not.toContain("order_internal_notes");
    expect(fn).not.toContain("product_costs");
  });
  it("purge dry-run não apaga pedido", () => {
    expect(sql).toContain("_dry_run boolean DEFAULT true");
    expect(sql).not.toMatch(/DELETE FROM public\.orders/);
  });
  it("search_path fixo em SECURITY DEFINER", () => {
    expect(sql).toContain("SET search_path = public, pg_temp");
  });
});
