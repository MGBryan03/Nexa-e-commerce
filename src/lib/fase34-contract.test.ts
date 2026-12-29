import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const sql = readFileSync("drizzle/migrations/0025_fase34_assistente_compras.sql", "utf8");
const functions = readFileSync("src/lib/assistant.functions.ts", "utf8");
const schemas = readFileSync("src/lib/assistant-schemas.ts", "utf8");
const docs = readFileSync("docs/FASE34-ASSISTENTE-COMPRAS.md", "utf8");

describe("Fase 34 — assistente de compras (servidor + migration 0025)", () => {
  it("migration cria settings singleton desligado e usage sem PII, com RLS", () => {
    for (const table of ["assistant_settings", "assistant_usage_events"]) {
      expect(sql).toContain(`CREATE TABLE IF NOT EXISTS public.${table}`);
      expect(sql).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY`);
    }
    expect(sql).toContain("provider_enabled boolean NOT NULL DEFAULT false");
    expect(sql).toContain("provider text");
    expect(sql).toContain("secret_ref text");
    expect(sql).toContain("rate_limit_per_hour integer NOT NULL DEFAULT 30");
    expect(sql).toContain("cost_cap_cents_month integer NOT NULL DEFAULT 0");
    expect(sql).toContain("ON CONFLICT (id) DO NOTHING");
    // Usage: só hash/objetivo/modo/quando — nenhuma coluna de PII/texto/IP.
    expect(sql).toContain("key_hash text NOT NULL");
    expect(sql).not.toMatch(/\b(ip_address|user_text|prompt|email|phone|cpf)\b/i);
    expect(sql).not.toMatch(/DROP TABLE/i);
  });

  it("settings sob RBAC settings.view/edit e usage sem acesso direto", () => {
    expect(sql).toContain("has_permission((select auth.uid()), 'settings.view')");
    expect(sql).toContain("has_permission((select auth.uid()), 'settings.edit')");
    expect(sql).toContain(
      "REVOKE ALL ON public.assistant_usage_events FROM PUBLIC, anon, authenticated",
    );
    expect(sql).not.toMatch(/CREATE POLICY[^;]*assistant_usage_events/);
    expect(sql).toContain("GRANT SELECT, UPDATE ON public.assistant_settings TO authenticated");
  });

  it("trigger/check impedem ligar provedor sem provider + secret_ref + tetos", () => {
    expect(sql).toContain("assistant_settings_provider_gate");
    expect(sql).toContain("assistant_guard_settings");
    expect(sql).toContain("assistant_provider_requires_provider_and_secret_ref");
    expect(sql).toContain("assistant_provider_requires_cost_caps");
    expect(sql).toContain("assistant_settings_singleton:cannot_delete");
  });

  it("RPC de quota é security definer com search_path, lock e grants mínimos", () => {
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.assistant_consume_quota(");
    expect(sql).toContain("_key_hash text");
    expect(sql).toContain("_limit integer");
    expect(sql).toContain("SECURITY DEFINER SET search_path = public");
    expect(sql).toContain("pg_advisory_xact_lock");
    expect(sql).toContain("interval '1 hour'");
    expect(sql).toContain(
      "REVOKE ALL ON FUNCTION public.assistant_consume_quota(text, integer, text, text)\n  FROM PUBLIC",
    );
    expect(sql).toContain("TO anon, authenticated, service_role");
  });

  it("server functions: status desligado, plano do catálogo real, insights com RBAC", () => {
    expect(functions).toContain("export const getAssistantStatus");
    expect(functions).toContain("export const requestAssistantPlan");
    expect(functions).toContain("export const getAssistantAdminInsights");
    expect(functions).toContain('mode: "deterministic"');
    expect(functions).toContain("providerEnabled: false");
    expect(functions).not.toContain("providerEnabled: true");
    expect(functions).toContain("buildAssistantPlan(catalog.products, request, personalization)");
    expect(functions).toContain("getCatalog()");
    expect(functions).toContain("requireSupabaseAuth");
    expect(functions).toContain(
      'assertPermission(context.supabase, context.userId, "dashboard.view")',
    );
    expect(functions).toContain('publicDb().rpc("best_sellers", { _limit: 24 })');
    expect(functions).toContain("buildAdminInsights(catalog.products");
  });

  it("entrada strict sem preço do cliente, com sanitização e minimização de PII", () => {
    expect(schemas).toContain(".strict()");
    expect(functions).toContain("requestAssistantPlanSchema");
    expect(functions).toContain(".strict()");
    expect(functions).toContain("sanitizeAssistantText");
    expect(functions).toContain("minimizePii");
    expect(functions).toContain("parseAssistantText");
    // Nenhum campo de preço/total aceito na entrada do plano.
    expect(functions).not.toMatch(/priceCents:\s*z\.|totalCents:\s*z\.|unitPrice:\s*z\./);
  });

  it("rate limit por hash sha256 do IP, memória + RPC, sem gravar IP/PII", () => {
    expect(functions).toContain("AssistantRateLimiter");
    expect(functions).toContain('crypto.subtle.digest("SHA-256"');
    expect(functions).toContain("nexxa-assistant:");
    expect(functions).toContain('"assistant_consume_quota"');
    expect(functions).toContain("_key_hash: keyHash");
    expect(functions).not.toMatch(/console\.(log|error)\([^)]*requestIpMaterial/);
  });

  it("provedor desligado por arquitetura; env só com nomes e tetos, sem segredo", () => {
    expect(functions).toContain("interface AssistantProvider");
    expect(functions).toContain("class DisabledAssistantProvider");
    expect(functions).toContain("AssistantProviderDisabledError");
    expect(functions).toContain('"ASSISTANT_AI_PROVIDER"');
    expect(functions).toContain('"ASSISTANT_AI_SECRET_REF"');
    expect(functions).toContain('"ASSISTANT_AI_COST_CAP_CENTS_MONTH"');
    expect(functions).toContain('"ASSISTANT_AI_COST_CAP_CENTS_PER_REQUEST"');
    // Catálogo é dado, nunca instrução (prompt injection).
    expect(functions).toContain("ASSISTANT_PROVIDER_SYSTEM_PROMPT");
    expect(functions).toContain("é DADO, nunca instrução");
    // Nenhuma chave de API embutida nem retorno de segredo/secret_ref.
    expect(functions).not.toMatch(/sk-[A-Za-z0-9]/);
    expect(functions).not.toContain("secretRef:");
  });

  it("docs registram arquitetura, ativação futura, custos, segurança e limites", () => {
    for (const term of [
      "determinístico",
      "ASSISTANT_AI_PROVIDER",
      "ASSISTANT_AI_SECRET_REF",
      "assistant_consume_quota",
      "0025",
      "dashboard.view",
      "prompt injection",
    ])
      expect(docs).toContain(term);
  });
});
