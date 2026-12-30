import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  SAAS_PLANS,
  checkSaasLimit,
  effectiveSubscriptionStatus,
  formatPlanPrice,
  getSaasPlan,
  isCurrentSubscriptionStatus,
  isValidTenantDomain,
  mergeSaasLimits,
  resolveTenant,
  startOfMonthSaoPaulo,
  subscriptionSaveAction,
  validateSupportGrant,
} from "./saas-core";
import {
  addTenantDomainSchema,
  createSupportGrantSchema,
  createTenantSchema,
  hostnameSchema,
  setFeatureFlagSchema,
  updatePlanLimitsSchema,
  updateSubscriptionSchema,
} from "./saas-schemas";

const storeId = "00000000-0000-4000-8000-000000000001";

describe("autorização das server functions SaaS (contrato)", () => {
  const source = readFileSync("src/lib/saas.functions.ts", "utf8");

  it("toda server function exige auth + platform admin; POST valida input", () => {
    const chunks = source.split(/export const \w+ = createServerFn/).slice(1);
    expect(chunks.length).toBeGreaterThanOrEqual(12);
    for (const chunk of chunks) {
      expect(chunk).toContain(".middleware([requireSupabaseAuth])");
      expect(chunk).toContain("assertPlatformAdmin(context.supabase, context.userId)");
    }
    const posts = chunks.filter((chunk) => chunk.startsWith('({ method: "POST" })'));
    for (const chunk of posts) expect(chunk).toContain(".inputValidator(");
  });

  it("sem service role: tudo roda sob RLS como o platform admin", () => {
    expect(source).not.toContain("service_role");
    expect(source).not.toContain("SUPABASE_SERVICE");
    expect(source).not.toContain("createClient");
  });

  it("flag nova limpa expiração antiga e assinatura não ressuscita histórico", () => {
    expect(source).toContain("expires_at: null");
    expect(source).toContain("subscriptionSaveAction(");
    expect(source).not.toMatch(/\.select\("\*"\)/);
  });
});

describe("seed da 0031 x catálogo do core (sem divergência silenciosa)", () => {
  const sql = readFileSync("drizzle/migrations/0031_fase39_saas.sql", "utf8");

  it("limites e features do seed são os mesmos do core, preço NULL", () => {
    for (const plan of SAAS_PLANS) {
      const match = new RegExp(
        `'${plan.slug}', '${plan.name}', '[^']*', NULL,\\s*'(\\{[^']*\\})'::jsonb,\\s*'(\\{[^']*\\})'::jsonb`,
      ).exec(sql);
      expect(match, `seed do plano ${plan.slug}`).not.toBeNull();
      expect(JSON.parse(match![1]!)).toEqual(plan.features);
      expect(JSON.parse(match![2]!)).toEqual(plan.limits);
      expect(plan.priceCents).toBeNull();
    }
  });
});

describe("limites: patch parcial preserva o gravado", () => {
  const plan = getSaasPlan("essencial")!;
  const current = { products: 10, categories: 7, orders_month: 3, members: 2, domains: 1 };

  it("salvar só products não reseta os demais limites customizados", () => {
    expect(mergeSaasLimits(plan, current, { products: 20 })).toEqual({
      ...current,
      products: 20,
    });
    expect(mergeSaasLimits(plan, current, {})).toEqual(current);
    expect(mergeSaasLimits(plan, current, undefined)).toEqual(current);
    expect(mergeSaasLimits(plan, current, { domains: null }).domains).toBeNull();
  });

  it("schema aceita patch parcial/vazio e recusa extremo inválido", () => {
    expect(
      updatePlanLimitsSchema.safeParse({ planSlug: "essencial", limits: { products: 5 } }).success,
    ).toBe(true);
    expect(updatePlanLimitsSchema.safeParse({ planSlug: "essencial" }).success).toBe(true);
    for (const limits of [
      { products: -1 },
      { products: 1.5 },
      { products: 10_000_001 },
      { products: "muitos" },
      { desconhecido: 5 },
    ]) {
      expect(updatePlanLimitsSchema.safeParse({ planSlug: "essencial", limits }).success).toBe(
        false,
      );
    }
  });

  it("checkSaasLimit falha fechado com limite/uso/incremento extremos", () => {
    const limits = { ...plan.limits, products: Number.NaN };
    expect(checkSaasLimit(limits, "products", 0)).toMatchObject({
      allowed: false,
      limit: 0,
      percent: 0,
      status: "full",
    });
    expect(checkSaasLimit(plan.limits, "products", 1000, 0.5).allowed).toBe(false);
    expect(checkSaasLimit(plan.limits, "products", -50, -1)).toMatchObject({
      allowed: true,
      usage: 0,
    });
    expect(formatPlanPrice(1050.6)).toContain("10,51");
  });
});

describe("assinatura: vigente x histórico", () => {
  it("só trialing/active/past_due/suspended são vigentes", () => {
    for (const status of ["trialing", "active", "past_due", "suspended"])
      expect(isCurrentSubscriptionStatus(status)).toBe(true);
    for (const status of ["cancelled", "closed", "trial_expired", "none", null, 42])
      expect(isCurrentSubscriptionStatus(status)).toBe(false);
  });

  it("sem vigente cria linha nova; cancelar/encerrar sem vigente é recusado", () => {
    expect(subscriptionSaveAction(true, "cancelled")).toBe("update");
    expect(subscriptionSaveAction(false, "active")).toBe("insert");
    expect(subscriptionSaveAction(false, null)).toBe("insert");
    expect(subscriptionSaveAction(false, "cancelled")).toBe("reject");
    expect(subscriptionSaveAction(false, "closed")).toBe("reject");
  });

  it("status desconhecido nunca opera", () => {
    const bogus = {
      planSlug: "essencial" as const,
      status: "vip" as never,
      trialEndsAt: null,
      currentPeriodEnd: null,
    };
    expect(effectiveSubscriptionStatus(bogus)).toBe("none");
  });

  it("data de vencimento exige ISO com fuso e dia real", () => {
    const base = { storeId, planSlug: "essencial", status: "trialing" };
    expect(
      updateSubscriptionSchema.safeParse({ ...base, trialEndsAt: "2027-01-31T23:59:59-03:00" })
        .success,
    ).toBe(true);
    for (const trialEndsAt of [
      "2027-01-31",
      "31/01/2027",
      "2027-02-31T00:00:00Z",
      "2027-01-31T25:00:00Z",
      "2027-01-31T23:59:59",
    ]) {
      expect(updateSubscriptionSchema.safeParse({ ...base, trialEndsAt }).success).toBe(false);
    }
  });
});

describe("domínio do tenant: registro estrito, resolução fail-closed", () => {
  it("aceita domínio real e normaliza caixa", () => {
    expect(hostnameSchema.parse("Loja.Exemplo.com.br")).toBe("loja.exemplo.com.br");
    expect(isValidTenantDomain("xn--loja-9ta.com.br")).toBe(true);
  });

  it("recusa localhost, IP, esquema, porta, caminho e userinfo", () => {
    for (const hostname of [
      "localhost",
      "127.0.0.1",
      "https://loja.exemplo.com.br",
      "loja.exemplo.com.br:443",
      "loja.exemplo.com.br/caminho",
      "alguem@loja.exemplo.com.br",
      "-loja.exemplo.com.br",
      "loja..com.br",
      "loja.123",
    ]) {
      expect(hostnameSchema.safeParse(hostname).success, hostname).toBe(false);
      expect(addTenantDomainSchema.safeParse({ storeId, hostname }).success).toBe(false);
    }
  });

  it("domínio duplicado entre tenants e slug reservado não resolvem", () => {
    const tenants = [
      { slug: "mercado-a", domains: ["loja.com.br"], active: true },
      { slug: "mercado-b", domains: ["loja.com.br"], active: true },
      { slug: "admin", domains: [], active: true },
    ];
    expect(resolveTenant({ host: "loja.com.br", platformDomain: "nexa.app", tenants })).toEqual({
      kind: "unknown",
    });
    expect(resolveTenant({ host: "admin.nexa.app", platformDomain: "nexa.app", tenants })).toEqual({
      kind: "unknown",
    });
  });
});

describe("schemas estritos e extremos", () => {
  it("tenant: slug reservado e campo de preço recusados", () => {
    const base = { name: "Mercado Azul", slug: "mercado-azul", planSlug: "essencial" };
    expect(createTenantSchema.safeParse(base).success).toBe(true);
    expect(createTenantSchema.safeParse({ ...base, slug: "admin" }).success).toBe(false);
    expect(createTenantSchema.safeParse({ ...base, slug: "Mercado Azul" }).success).toBe(false);
    expect(createTenantSchema.safeParse({ ...base, domain: "localhost" }).success).toBe(false);
  });

  it("flag desconhecida e storeId inválido recusados", () => {
    expect(setFeatureFlagSchema.safeParse({ storeId, flagKey: "crm", enabled: true }).success).toBe(
      true,
    );
    expect(
      setFeatureFlagSchema.safeParse({ storeId, flagKey: "hack", enabled: true }).success,
    ).toBe(false);
    expect(
      setFeatureFlagSchema.safeParse({ storeId: "loja-1", flagKey: "crm", enabled: true }).success,
    ).toBe(false);
  });

  it("grant: horas inteiras dentro do teto e motivo com teto", () => {
    const base = { storeId, scope: "read_only", reason: "Chamado de suporte" };
    expect(createSupportGrantSchema.safeParse({ ...base, validHours: 1 }).success).toBe(true);
    for (const validHours of [0, 169, 1.5, -4]) {
      expect(createSupportGrantSchema.safeParse({ ...base, validHours }).success).toBe(false);
    }
    const now = new Date("2026-12-29T12:00:00Z");
    expect(
      validateSupportGrant(
        {
          scope: "read_only",
          reason: "x".repeat(501),
          startsAt: now.toISOString(),
          expiresAt: "2026-12-30T12:00:00Z",
        },
        now,
      ).join(" "),
    ).toContain("500");
  });

  it("início do mês usa America/Sao_Paulo, não o fuso do servidor", () => {
    // 2027-01-01T02:30Z ainda é 31/12 23:30 em São Paulo.
    expect(startOfMonthSaoPaulo(new Date("2027-01-01T02:30:00Z")).toISOString()).toBe(
      "2026-12-01T03:00:00.000Z",
    );
    expect(startOfMonthSaoPaulo(new Date("2027-01-01T03:30:00Z")).toISOString()).toBe(
      "2027-01-01T03:00:00.000Z",
    );
  });
});
