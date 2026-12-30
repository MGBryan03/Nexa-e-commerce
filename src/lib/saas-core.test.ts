import { describe, expect, it } from "vitest";
import {
  SAAS_PLANS,
  canTenantOperate,
  checkSaasLimit,
  effectiveSubscriptionStatus,
  formatPlanPrice,
  getSaasPlan,
  isSaasFeatureEnabled,
  isSupportGrantActive,
  isValidTenantSlug,
  normalizeHostname,
  normalizeSaasLimits,
  onboardingProgress,
  parseTenantSlugFromPath,
  resolveSaasFeatures,
  resolveTenant,
  slugifyTenantName,
  supportGrantStatus,
  tenantExportRow,
  validateSupportGrant,
} from "./saas-core";
import {
  createSupportGrantSchema,
  createTenantSchema,
  isMissingSaasMigrationError,
  updateSubscriptionSchema,
} from "./saas-schemas";

describe("planos, limites e features (Fase 39)", () => {
  it("nenhum plano tem preço inventado", () => {
    for (const plan of SAAS_PLANS) expect(plan.priceCents).toBeNull();
    expect(formatPlanPrice(null)).toBe("Preço não definido");
    expect(formatPlanPrice(undefined)).toBe("Preço não definido");
    expect(formatPlanPrice(0)).toContain("0,00");
  });

  it("limite: cabe, avisa em 80%, barra no teto, ilimitado nunca barra", () => {
    const essencial = getSaasPlan("essencial")!;
    expect(checkSaasLimit(essencial.limits, "products", 100)).toMatchObject({
      allowed: true,
      status: "ok",
      remaining: 899,
    });
    expect(checkSaasLimit(essencial.limits, "products", 800).status).toBe("warning");
    expect(checkSaasLimit(essencial.limits, "products", 1000)).toMatchObject({
      allowed: false,
      status: "full",
      remaining: 0,
    });
    const enterprise = getSaasPlan("empresarial")!;
    expect(checkSaasLimit(enterprise.limits, "products", 999_999)).toMatchObject({
      allowed: true,
      status: "unlimited",
      remaining: null,
    });
  });

  it("limites do banco: só chave conhecida e inteiro válido sobrescrevem", () => {
    const plan = getSaasPlan("essencial")!;
    const limits = normalizeSaasLimits(plan, {
      products: 10,
      domains: null,
      categories: -1,
      members: "muitos",
      desconhecido: 5,
    });
    expect(limits.products).toBe(10);
    expect(limits.domains).toBeNull();
    expect(limits.categories).toBe(plan.limits.categories);
    expect(limits.members).toBe(plan.limits.members);
  });

  it("flags por tenant sobrescrevem o plano; desconhecida não liga nada", () => {
    const plan = getSaasPlan("essencial")!;
    expect(isSaasFeatureEnabled(plan, "crm")).toBe(false);
    expect(isSaasFeatureEnabled(plan, "crm", { crm: true })).toBe(true);
    expect(isSaasFeatureEnabled(plan, "catalogo", { catalogo: false })).toBe(false);
    const features = resolveSaasFeatures(plan, { crm: "sim", hack: true });
    expect(features.crm).toBe(false);
    expect(features).not.toHaveProperty("hack");
  });
});

describe("assinatura sem preço presumido", () => {
  const now = new Date("2026-12-29T12:00:00Z");
  it("sem assinatura é 'none' e não opera", () => {
    expect(effectiveSubscriptionStatus(null, now)).toBe("none");
    expect(canTenantOperate(null, now)).toBe(false);
  });
  it("teste vencido e período vencido derivam status", () => {
    expect(
      effectiveSubscriptionStatus(
        {
          planSlug: "essencial",
          status: "trialing",
          trialEndsAt: "2026-12-01T00:00:00Z",
          currentPeriodEnd: null,
        },
        now,
      ),
    ).toBe("trial_expired");
    expect(
      effectiveSubscriptionStatus(
        {
          planSlug: "essencial",
          status: "active",
          trialEndsAt: null,
          currentPeriodEnd: "2026-12-01T00:00:00Z",
        },
        now,
      ),
    ).toBe("past_due");
    expect(
      canTenantOperate(
        { planSlug: "essencial", status: "suspended", trialEndsAt: null, currentPeriodEnd: null },
        now,
      ),
    ).toBe(false);
  });
});

describe("onboarding", () => {
  it("progresso ignora desconhecida/duplicada e aponta a próxima etapa", () => {
    const progress = onboardingProgress(["tenant_criado", "tenant_criado", "dominio", "xpto"]);
    expect(progress).toMatchObject({ done: 2, total: 8, percent: 25, complete: false });
    expect(progress.nextStep).toBe("perfil_marca");
    expect(onboardingProgress([]).nextStep).toBe("tenant_criado");
  });
});

describe("slug e resolução de tenant por host/slug", () => {
  const tenants = [
    { slug: "mercado-matos", domains: ["mercadomatos.com.br"], active: true },
    { slug: "mercado-azul", domains: [], active: true },
    { slug: "loja-fechada", domains: ["fechada.com.br"], active: false },
  ];
  it("slug: válido, reservado e formato", () => {
    expect(isValidTenantSlug("mercado-azul")).toBe(true);
    expect(isValidTenantSlug("admin")).toBe(false);
    expect(isValidTenantSlug("ab")).toBe(false);
    expect(isValidTenantSlug("-mercado")).toBe(false);
    expect(slugifyTenantName("Mercado São José & Filhos")).toBe("mercado-sao-jose-filhos");
  });
  it("host: normaliza esquema/porta/caixa e recusa inválido", () => {
    expect(normalizeHostname("https://Loja.Exemplo.com.br:443/caminho")).toBe(
      "loja.exemplo.com.br",
    );
    expect(normalizeHostname("host_invalido")).toBeNull();
    expect(normalizeHostname("-a.com")).toBeNull();
    expect(normalizeHostname("")).toBeNull();
  });
  it("domínio próprio vence; subdomínio resolve; apex é plataforma", () => {
    expect(
      resolveTenant({ host: "mercadomatos.com.br", platformDomain: "nexa.app", tenants }),
    ).toEqual({ kind: "tenant", slug: "mercado-matos", source: "custom-domain" });
    expect(
      resolveTenant({ host: "mercado-azul.nexa.app", platformDomain: "nexa.app", tenants }),
    ).toEqual({ kind: "tenant", slug: "mercado-azul", source: "subdomain" });
    expect(resolveTenant({ host: "www.nexa.app", platformDomain: "nexa.app", tenants })).toEqual({
      kind: "platform",
    });
    expect(
      resolveTenant({ host: "desconhecido.com.br", platformDomain: "nexa.app", tenants }),
    ).toEqual({ kind: "unknown" });
  });
  it("slug no caminho resolve; host x caminho divergentes é conflito", () => {
    expect(parseTenantSlugFromPath("/loja/mercado-azul/produtos")).toBe("mercado-azul");
    expect(parseTenantSlugFromPath("/admin")).toBeNull();
    expect(
      resolveTenant({ path: "/loja/mercado-azul", platformDomain: "nexa.app", tenants }),
    ).toEqual({ kind: "tenant", slug: "mercado-azul", source: "path-slug" });
    expect(
      resolveTenant({
        host: "mercadomatos.com.br",
        path: "/loja/mercado-azul",
        platformDomain: "nexa.app",
        tenants,
      }),
    ).toEqual({ kind: "conflict", hostSlug: "mercado-matos", pathSlug: "mercado-azul" });
  });
  it("tenant inativo não resolve nem por domínio nem por slug", () => {
    expect(resolveTenant({ host: "fechada.com.br", path: "/loja/loja-fechada", tenants })).toEqual({
      kind: "unknown",
    });
  });
});

describe("concessão de suporte com validade", () => {
  const now = new Date("2026-12-29T12:00:00Z");
  const grant = {
    scope: "read_only" as const,
    reason: "Chamado de suporte do tenant",
    startsAt: "2026-12-29T11:00:00Z",
    expiresAt: "2026-12-30T11:00:00Z",
  };
  it("status por janela e revogação", () => {
    expect(supportGrantStatus(grant, now)).toBe("active");
    expect(isSupportGrantActive(grant, now)).toBe(true);
    expect(supportGrantStatus({ ...grant, startsAt: "2026-12-30T00:00:00Z" }, now)).toBe(
      "scheduled",
    );
    expect(supportGrantStatus(grant, new Date("2026-12-31T00:00:00Z"))).toBe("expired");
    expect(supportGrantStatus({ ...grant, revokedAt: now.toISOString() }, now)).toBe("revoked");
    expect(supportGrantStatus({ ...grant, expiresAt: grant.startsAt }, now)).toBe("invalid");
  });
  it("validação: motivo, escopo e teto de 168h", () => {
    expect(validateSupportGrant(grant, now)).toEqual([]);
    expect(validateSupportGrant({ ...grant, reason: "oi" }, now).length).toBeGreaterThan(0);
    expect(
      validateSupportGrant({ ...grant, expiresAt: "2027-01-10T00:00:00Z" }, now).join(" "),
    ).toContain("168 horas");
    expect(validateSupportGrant({ ...grant, scope: "total" }, now).length).toBeGreaterThan(0);
  });
});

describe("exportação sem PII e schemas estritos", () => {
  it("linha de exportação só tem tenant/plano/contagens", () => {
    const row = tenantExportRow({
      slug: "mercado-azul",
      name: "Mercado Azul",
      active: true,
      planSlug: "essencial",
      subscriptionStatus: "trialing",
      domains: ["mercadoazul.com.br"],
      usage: { products: 10 },
      onboardingPercent: 25,
    });
    expect(Object.keys(row)).not.toContain("email");
    expect(Object.keys(row)).not.toContain("whatsapp");
    expect(row).toMatchObject({ slug: "mercado-azul", plano: "essencial", produtos: 10 });
  });
  it("schema recusa campo desconhecido (preço/PII não entram)", () => {
    expect(
      createTenantSchema.safeParse({
        name: "Mercado Azul",
        slug: "mercado-azul",
        planSlug: "essencial",
        priceCents: 9900,
      }).success,
    ).toBe(false);
    expect(
      updateSubscriptionSchema.safeParse({
        storeId: "00000000-0000-4000-8000-000000000001",
        planSlug: "essencial",
        status: "active",
        contactEmail: "a@b.com",
      }).success,
    ).toBe(false);
  });
  it("grant schema impõe teto de validade e motivo", () => {
    const base = {
      storeId: "00000000-0000-4000-8000-000000000001",
      scope: "read_only",
      reason: "Chamado de suporte",
    };
    expect(createSupportGrantSchema.safeParse({ ...base, validHours: 168 }).success).toBe(true);
    expect(createSupportGrantSchema.safeParse({ ...base, validHours: 169 }).success).toBe(false);
    expect(
      createSupportGrantSchema.safeParse({ ...base, reason: "oi", validHours: 4 }).success,
    ).toBe(false);
  });
  it("erro de migration ausente é reconhecido", () => {
    expect(isMissingSaasMigrationError({ code: "42P01", message: "relation saas_x" })).toBe(true);
    expect(
      isMissingSaasMigrationError({
        code: "PGRST205",
        message: "Could not find the table 'public.saas_feature_flags' in the schema cache",
      }),
    ).toBe(true);
    expect(isMissingSaasMigrationError({ code: "42501", message: "permission denied" })).toBe(
      false,
    );
  });
});
