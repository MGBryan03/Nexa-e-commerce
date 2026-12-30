import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SAAS_PLANS, onboardingProgress } from "@/lib/saas-core";

const mocks = vi.hoisted(() => ({
  overview: null as unknown,
  updateBranding: vi.fn(async () => ({ ok: true })),
  updatePlanLimits: vi.fn(async () => ({ ok: true })),
  setFeatureFlag: vi.fn(async () => ({ ok: true })),
  setTenantActive: vi.fn(async () => ({ ok: true })),
}));

vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: mocks.overview, isLoading: false, isError: false }),
  useQueryClient: () => ({ invalidateQueries: vi.fn(async () => undefined) }),
}));
vi.mock("@tanstack/react-start", () => ({
  useServerFn: (fn: unknown) => fn,
}));
vi.mock("@/lib/saas.functions", () => ({
  addSaasTenantDomain: vi.fn(async () => ({ ok: true })),
  createSaasSupportGrant: vi.fn(async () => ({ ok: true, grantId: "g1" })),
  createSaasTenant: vi.fn(async () => ({ storeId: "t2", slug: "novo" })),
  exportSaasTenants: vi.fn(async () => ({ rows: [] })),
  getSaasOverview: vi.fn(async () => mocks.overview),
  revokeSaasSupportGrant: vi.fn(async () => ({ ok: true })),
  setSaasFeatureFlag: mocks.setFeatureFlag,
  setSaasOnboardingStep: vi.fn(async () => ({ ok: true })),
  setSaasTenantActive: mocks.setTenantActive,
  updateSaasPlanLimits: mocks.updatePlanLimits,
  updateSaasSubscription: vi.fn(async () => ({ ok: true })),
  updateSaasTenantBranding: mocks.updateBranding,
  updateSaasTenantPlan: vi.fn(async () => ({ ok: true })),
}));

import { SaasPanel } from "./SaasPanel";

function tenantFixture(overrides: Record<string, unknown> = {}) {
  return {
    storeId: "11111111-1111-4111-8111-111111111111",
    slug: "mercado-azul",
    name: "Mercado Azul",
    active: false,
    tenantStatus: "provisioning",
    createdAt: null,
    planSlug: null,
    planName: null,
    priceCents: null,
    limits: null,
    features: null,
    flagOverrides: {},
    subscriptionStatus: "none",
    billingStatus: null,
    trialEndsAt: null,
    currentPeriodEnd: null,
    domains: [],
    usage: { products: 0, categories: 0, orders_month: 0, members: 0, domains: 0 },
    limitChecks: null,
    onboarding: onboardingProgress(["tenant_criado"]),
    onboardingStatus: "in_progress",
    branding: {
      logoUrl: null,
      primaryColor: "#123456",
      contactWhatsapp: null,
      contactEmail: null,
      address: null,
    },
    supportGrants: [],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.overview = {
    migrationApplied: true,
    migrationMessage: null,
    plans: SAAS_PLANS,
    tenants: [tenantFixture()],
  };
});

describe("SaasPanel (Fase 39)", () => {
  it("não publica antes do go-live e flag sem plano não finge efeito", () => {
    render(<SaasPanel />);
    expect(screen.getByRole("button", { name: "Ativar tenant" })).toBeDisabled();
    expect(screen.getByText(/Sem plano atribuído, flag não tem efeito/)).toBeInTheDocument();
    for (const button of screen.getAllByRole("button", { name: "Desligada" }))
      expect(button).toBeDisabled();
    expect(mocks.setFeatureFlag).not.toHaveBeenCalled();
    expect(mocks.setTenantActive).not.toHaveBeenCalled();
  });

  it("salva marca/contato do tenant pela server function (persistência real)", async () => {
    render(<SaasPanel />);
    fireEvent.change(screen.getByLabelText("Nome"), { target: { value: "Mercado Azul Novo" } });
    fireEvent.change(screen.getByLabelText("WhatsApp (só dígitos)"), {
      target: { value: "(11) 99999-0000" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Salvar marca" }));
    await waitFor(() => expect(mocks.updateBranding).toHaveBeenCalledOnce());
    expect(mocks.updateBranding).toHaveBeenCalledWith({
      data: expect.objectContaining({
        name: "Mercado Azul Novo",
        primaryColor: "#123456",
        contactWhatsapp: "11999990000",
      }),
    });
    expect(await screen.findByText("Marca do tenant salva.")).toBeInTheDocument();
  });

  it("limite inválido não vira ilimitado em silêncio", async () => {
    const { container } = render(<SaasPanel />);
    const input = container.querySelector<HTMLInputElement>("#plan-essencial-products");
    expect(input).not.toBeNull();
    fireEvent.change(input!, { target: { value: "abc" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Salvar limites do plano" })[0]!);
    expect(await screen.findByRole("alert")).toHaveTextContent(/Limite "Produtos" inválido/);
    expect(mocks.updatePlanLimits).not.toHaveBeenCalled();
  });
});
