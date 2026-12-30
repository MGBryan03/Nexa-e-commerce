import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  isMissingLoyaltyMigrationError,
  listRecurrencesAdminSchema,
  saveLoyaltyCampaignSchema,
  saveLoyaltyRewardSchema,
  saveLoyaltySettingsSchema,
  saveLoyaltyTierSchema,
} from "./loyalty-admin-schemas";

const settings = {
  enabled: true,
  points_per_real: 1,
  points_per_real_redeemed: 20,
  min_redeem_points: 500,
  max_redeem_share_of_order: 0.2,
  expiration_months: 12,
  redemption_enabled: false,
};

describe("regras de fidelidade (loyalty_settings)", () => {
  it("aceita as regras vigentes da loja", () => {
    expect(saveLoyaltySettingsSchema.parse(settings)).toEqual(settings);
  });

  it("rejeita teto de resgate acima de 100%, acúmulo zero e campo extra (.strict)", () => {
    expect(
      saveLoyaltySettingsSchema.safeParse({ ...settings, max_redeem_share_of_order: 1.5 }).success,
    ).toBe(false);
    expect(saveLoyaltySettingsSchema.safeParse({ ...settings, points_per_real: 0 }).success).toBe(
      false,
    );
    expect(saveLoyaltySettingsSchema.safeParse({ ...settings, desconto_secreto: 50 }).success).toBe(
      false,
    );
    expect(saveLoyaltySettingsSchema.safeParse({ ...settings, expiration_months: 0 }).success).toBe(
      false,
    );
  });
});

describe("níveis sem benefício fictício", () => {
  it("nível sem benefício é válido (só classifica)", () => {
    const tier = saveLoyaltyTierSchema.parse({
      name: "Ouro",
      min_points: 5000,
      sort_order: 2,
      active: true,
      benefit_description: null,
    });
    expect(tier.benefit_description).toBeNull();
  });

  it("rejeita limiar negativo e campo de desconto inventado", () => {
    expect(
      saveLoyaltyTierSchema.safeParse({ name: "Ouro", min_points: -1, active: true }).success,
    ).toBe(false);
    expect(
      saveLoyaltyTierSchema.safeParse({
        name: "Ouro",
        min_points: 5000,
        active: true,
        discount_percent: 10,
      }).success,
    ).toBe(false);
  });
});

describe("recompensas", () => {
  const reward = {
    name: "R$ 10 de desconto",
    points_cost: 200,
    reward_type: "discount" as const,
    discount_cents: 1000,
    active: true,
  };

  it("desconto exige valor em centavos; outros tipos não aceitam valor", () => {
    expect(saveLoyaltyRewardSchema.parse(reward).discount_cents).toBe(1000);
    expect(saveLoyaltyRewardSchema.safeParse({ ...reward, discount_cents: null }).success).toBe(
      false,
    );
    expect(
      saveLoyaltyRewardSchema.safeParse({
        ...reward,
        reward_type: "free_shipping",
      }).success,
    ).toBe(false);
    expect(
      saveLoyaltyRewardSchema.safeParse({
        ...reward,
        reward_type: "free_shipping",
        discount_cents: null,
      }).success,
    ).toBe(true);
  });

  it("produto exige product_id e janela invertida é erro", () => {
    expect(
      saveLoyaltyRewardSchema.safeParse({
        ...reward,
        reward_type: "product",
        discount_cents: null,
      }).success,
    ).toBe(false);
    expect(
      saveLoyaltyRewardSchema.safeParse({
        ...reward,
        starts_at: "2027-01-02T00:00:00.000Z",
        ends_at: "2027-01-01T00:00:00.000Z",
      }).success,
    ).toBe(false);
  });
});

describe("campanhas de pontos", () => {
  it("multiplicador só na multiplicadora; bônus só na de bônus", () => {
    expect(
      saveLoyaltyCampaignSchema.safeParse({
        name: "Pontos em dobro",
        campaign_type: "points_multiplier",
        multiplier: 2,
        active: true,
      }).success,
    ).toBe(true);
    expect(
      saveLoyaltyCampaignSchema.safeParse({
        name: "Pontos em dobro",
        campaign_type: "points_multiplier",
        multiplier: 1,
        active: true,
      }).success,
    ).toBe(false);
    expect(
      saveLoyaltyCampaignSchema.safeParse({
        name: "Bônus",
        campaign_type: "bonus_points",
        bonus_points: 100,
        multiplier: 2,
        active: true,
      }).success,
    ).toBe(false);
  });
});

describe("leituras e migration ausente", () => {
  it("filtro de recorrência é strict e limitado", () => {
    expect(listRecurrencesAdminSchema.parse({ status: "active", limit: 50 })).toEqual({
      status: "active",
      limit: 50,
    });
    expect(listRecurrencesAdminSchema.safeParse({ limit: 100000 }).success).toBe(false);
    expect(listRecurrencesAdminSchema.safeParse({ user_id: "x" }).success).toBe(false);
  });

  it("detecta tabela/RPC ausente como migration não aplicada", () => {
    expect(isMissingLoyaltyMigrationError({ code: "42P01" })).toBe(true);
    expect(isMissingLoyaltyMigrationError({ code: "PGRST202" })).toBe(true);
    expect(
      isMissingLoyaltyMigrationError({ message: 'relation "loyalty_tiers" does not exist' }),
    ).toBe(true);
    expect(isMissingLoyaltyMigrationError({ code: "23505", message: "duplicate" })).toBe(false);
    expect(isMissingLoyaltyMigrationError(null)).toBe(false);
  });
});

describe("contrato do servidor/painel (Fase 32 admin)", () => {
  const functions = readFileSync("src/lib/loyalty-admin.functions.ts", "utf8");
  const panel = readFileSync("src/components/admin/LoyaltyPanel.tsx", "utf8");

  it("toda server function exige autenticação + permissão granular", () => {
    const handlers = functions.match(/createServerFn\(/g) ?? [];
    const middlewares = functions.match(/\.middleware\(\[requireSupabaseAuth\]\)/g) ?? [];
    expect(middlewares.length).toBe(handlers.length);
    expect(functions).not.toContain("await assertAdmin(");
    expect(
      functions.match(/await assertPermission\(db, context\.userId, "/g)?.length,
    ).toBeGreaterThanOrEqual(8);
  });

  it("service role só no scheduler, depois de settings.administer", () => {
    const occurrences = functions.match(/supabaseAdmin/g) ?? [];
    // import dinâmico + uso na RPC (e menções em comentário).
    expect(functions).toContain('rpc("process_due_subscriptions")');
    expect(
      functions.lastIndexOf('assertPermission(db, context.userId, "settings.administer")'),
    ).toBeLessThan(functions.indexOf('import("@/integrations/supabase/client.server")'));
    expect(functions).toContain('assertPermission(db, context.userId, "settings.administer")');
    expect(occurrences.length).toBeLessThanOrEqual(4);
  });

  it("relatórios vêm das RPCs e scheduler não é presumido", () => {
    expect(functions).toContain('"loyalty_admin_report"');
    expect(functions).toContain('"recurrence_admin_report"');
    expect(panel).toContain("não confirmado neste ambiente");
    expect(panel).toContain("nunca pedido nem cobrança");
    expect(panel).toContain("Sem benefício cadastrado.");
  });
});
