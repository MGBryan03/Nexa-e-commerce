import { describe, expect, it } from "vitest";
import { resolveOnboardingProgress } from "./saas-core";
import { updateTenantBrandingSchema } from "./saas-schemas";

const storeId = "11111111-1111-4111-8111-111111111111";

describe("personalização do tenant (Fase 39)", () => {
  it("aceita marca válida e limpa campo vazio para null", () => {
    const parsed = updateTenantBrandingSchema.parse({
      storeId,
      name: "Mercado Azul",
      logoUrl: "",
      primaryColor: "#123abc",
      contactWhatsapp: "5511999990000",
      contactEmail: "",
      address: "",
    });
    expect(parsed).toMatchObject({
      logoUrl: null,
      primaryColor: "#123abc",
      contactEmail: null,
      address: null,
    });
  });

  it("recusa cor/logo/whatsapp fora do formato das colunas e campo extra", () => {
    const base = { storeId, name: "Mercado Azul" };
    expect(() => updateTenantBrandingSchema.parse({ ...base, primaryColor: "azul" })).toThrow();
    expect(() =>
      updateTenantBrandingSchema.parse({ ...base, logoUrl: "http://exemplo.com/logo.png" }),
    ).toThrow();
    expect(() =>
      updateTenantBrandingSchema.parse({ ...base, contactWhatsapp: "(11) 99999-0000" }),
    ).toThrow();
    expect(() => updateTenantBrandingSchema.parse({ ...base, slug: "outro" })).toThrow();
  });
});

describe("onboarding do tenant migrado (Fase 39)", () => {
  it("status completed é 100% mesmo com checklist só do backfill (Matos)", () => {
    const progress = resolveOnboardingProgress(
      { loja_operando: true, backfill_fase39: true },
      "completed",
    );
    expect(progress).toMatchObject({ percent: 100, complete: true, nextStep: null });
  });

  it("sem status completed, vale o checklist gravado", () => {
    const progress = resolveOnboardingProgress({ tenant_criado: true }, "in_progress");
    expect(progress.percent).toBe(13);
    expect(progress.complete).toBe(false);
    expect(progress.nextStep).toBe("perfil_marca");
  });
});
