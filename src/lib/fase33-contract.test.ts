import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const sql = readFileSync("drizzle/migrations/0024_fase33_crm_atendimento.sql", "utf8");
const functions = readFileSync("src/lib/crm.functions.ts", "utf8");
const panel = readFileSync("src/components/admin/CrmPanel.tsx", "utf8");

describe("Fase 33 — CRM, consentimento e atendimento", () => {
  it("migration cria tabelas com RLS e provedores externos desligados", () => {
    for (const table of [
      "crm_customer_profiles",
      "crm_segments",
      "crm_campaigns",
      "notification_provider_settings",
      "crm_deliveries",
      "support_tickets",
      "support_messages",
    ]) {
      expect(sql).toContain(`CREATE TABLE IF NOT EXISTS public.${table}`);
      expect(sql).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY`);
    }
    expect(sql).toContain("marketing_email boolean NOT NULL DEFAULT false");
    expect(sql).toContain("provider_not_configured");
    expect(sql).not.toMatch(/DROP TABLE/i);
  });

  it("segmentos transparentes e campanha exige aprovação/consentimento", () => {
    for (const kind of [
      "new",
      "recurrent",
      "inactive",
      "abandoned_cart",
      "loyalty",
      "category",
      "birthday",
    ])
      expect(sql).toContain(`'${kind}'`);
    expect(sql).toContain("crm_enqueue_campaign");
    expect(sql).toContain("campaigns.approve");
    expect(sql).toContain("blocked_consent");
    expect(sql).toContain("suppressed_frequency");
  });

  it("servidor impõe RBAC e UI não oferece SMS nem envio simulado", () => {
    expect(functions).toContain(
      'assertPermission(context.supabase, context.userId, "customers.view")',
    );
    expect(functions).toContain(
      'assertPermission(context.supabase, context.userId, "campaigns.approve")',
    );
    expect(panel.toLowerCase()).not.toContain("sms");
    expect(panel).toContain("desativad");
  });
});
