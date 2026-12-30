import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const sql = readFileSync(
  "drizzle/migrations/0032_fase39_saas_hardening.sql",
  "utf8",
);

describe("Fase 39 — migration 0032 hardening SaaS", () => {
  it("membro não lê provider refs nem token hash direto da tabela", () => {
    expect(sql).toContain(
      'DROP POLICY IF EXISTS "tenant_subscriptions: membro lê a própria"',
    );
    expect(sql).toContain(
      'DROP POLICY IF EXISTS "tenant_domains: membro lê os próprios"',
    );
    expect(sql).toContain("my_tenant_subscription");
    expect(sql).toContain("my_tenant_domains");
    const rpcs = sql.slice(
      sql.indexOf("my_tenant_subscription"),
      sql.indexOf("platform_create_support_grant"),
    );
    expect(rpcs).not.toContain("provider_customer_ref");
    expect(rpcs).not.toContain("verification_token_hash");
  });

  it("sem assinatura vigente não há feature nem limite liberado", () => {
    expect(sql).toContain("tenant_valid_subscription");
    expect(sql).toContain("tenant_without_valid_subscription");
    expect(sql).toContain("guard_tenant_resource_limit");
    expect(sql).toContain("guard_tenant_feature");
    expect(sql).toContain("tenant_limit_exceeded");
    expect(sql).toContain("tenant_feature_disabled");
  });

  it("oráculos de identidade e grants públicos fechados", () => {
    expect(sql).toContain("can_inspect_user");
    expect(sql).toContain(
      "REVOKE EXECUTE ON FUNCTION public.has_role(uuid, public.app_role) FROM PUBLIC, anon",
    );
    expect(sql).toContain(
      "REVOKE EXECUTE ON FUNCTION public.tenant_feature_enabled(uuid, text) FROM PUBLIC, anon",
    );
    expect(sql).not.toContain("search_path = public, pg_temp AS");
  });

  it("não apaga dado nem ativa multi-empresa", () => {
    expect(sql).not.toMatch(/DROP TABLE/);
    expect(sql).not.toMatch(/DELETE FROM public\.(stores|orders|products)/);
    expect(sql).toContain("NÃO resolve o isolamento de");
  });
});
