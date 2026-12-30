import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const sql = readFileSync("drizzle/migrations/0031_fase39_saas.sql", "utf8");

describe("Fase 39 — migration 0031 SaaS", () => {
  it("planos nascem sem preço e sem cobrança", () => {
    for (const slug of ["essencial", "profissional", "empresarial"]) {
      expect(sql).toContain(`'${slug}'`);
    }
    expect(sql).toContain("price_cents integer CHECK (price_cents IS NULL");
    expect(sql).not.toMatch(/'(essencial|profissional|empresarial)'[^)]*,\s*\d{3,}/);
    expect(sql).toContain("'trialing', 'not_configured', NULL");
  });

  it("tabelas SaaS com RLS e membro só lê o próprio tenant", () => {
    for (const table of [
      "saas_plans",
      "tenant_subscriptions",
      "tenant_domains",
      "tenant_feature_overrides",
      "tenant_usage_snapshots",
      "support_access_grants",
      "platform_audit_log",
      "tenant_onboarding",
    ]) {
      expect(sql).toContain(`CREATE TABLE IF NOT EXISTS public.${table}`);
    }
    expect(sql).toContain("ENABLE ROW LEVEL SECURITY");
    expect(sql).toContain(
      '"tenant_subscriptions: membro lê a própria"',
    );
    expect(sql).toContain('"tenant_domains: membro lê os próprios"');
    expect(sql).toContain("public.is_tenant_member(store_id)");
    expect(sql).toContain(
      "REVOKE INSERT, UPDATE, DELETE ON public.platform_audit_log FROM authenticated",
    );
  });

  it("helpers de domínio, feature, uso e limite", () => {
    expect(sql).toContain("resolve_tenant_by_domain(_host text)");
    expect(sql).toContain("tenant_feature_enabled(");
    expect(sql).toContain("tenant_usage_counts(_store_id uuid)");
    expect(sql).toContain("assert_tenant_limit(");
    expect(sql).toContain("tenant_limit_exceeded");
    expect(sql).toContain("is_platform_admin(_user_id uuid DEFAULT auth.uid())");
  });

  it("suporte expira/revoga com auditoria e export sem PII", () => {
    expect(sql).toContain("platform_create_support_grant");
    expect(sql).toContain("platform_revoke_support_grant");
    expect(sql).toContain("expire_support_access_grants");
    expect(sql).toContain("audit_saas_change");
    const exp = sql.slice(
      sql.indexOf("export_tenant_metadata"),
      sql.indexOf("platform_set_tenant_status"),
    );
    expect(exp).not.toContain("contact_email");
    expect(exp).not.toContain("contact_whatsapp");
    expect(exp).not.toContain("provider_customer_ref");
    expect(exp).not.toContain("verification_token_hash");
  });

  it("encerrar é controlado, terminal e não apaga dados", () => {
    expect(sql).toContain("platform_set_tenant_status");
    expect(sql).toContain("tenant_closed_is_terminal");
    expect(sql).toContain("reason_required");
    expect(sql).not.toMatch(/DELETE FROM public\.(stores|orders|products)/);
    expect(sql).not.toMatch(/DROP TABLE/);
  });
});
