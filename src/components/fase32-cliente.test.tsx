import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/cart", () => ({
  useCart: () => ({ subtotal: 0, items: [], add: vi.fn() }),
}));
vi.mock("@/lib/engagement", () => ({
  fetchLoyalty: vi.fn(async () => []),
  fetchLoyaltyBalance: vi.fn(async () => ({
    available: 0,
    pending: 0,
    earnedTotal: 0,
    expired: 0,
  })),
  fetchSubscriptions: vi.fn(async () => []),
  fetchSubscriptionEvents: vi.fn(async () => []),
  updateSubscription: vi.fn(async () => {}),
  createSubscription: vi.fn(async () => {}),
  subscriptionErrorMessage: () => "erro",
}));
vi.mock("@/lib/catalog", () => ({
  useCatalog: () => ({ products: [], byId: () => undefined }),
  useDeliveryConfig: () => ({ slots: [{ id: "08-10", label: "08h às 10h" }] }),
}));
vi.mock("@/lib/auth", () => ({ useAuth: () => ({ user: null }) }));
vi.mock("@/lib/account", () => ({ fetchAddresses: vi.fn(async () => []) }));
vi.mock("@tanstack/react-router", () => ({
  Link: () => null,
  useNavigate: () => vi.fn(),
}));
vi.mock("@/components/PantryButton", () => ({ PantryButton: () => null }));

import {
  activeTier,
  expiringPoints,
  maxRedeemPoints,
  normalizeLoyaltyProgram,
  pointsValueBRL,
  rewardEstimateBRL,
} from "./account/Loyalty";
import {
  fetchProposalsDefensive,
  normalizeProposal,
  subscriptionView,
} from "./account/Subscriptions";
import { frequencyLabel, validateFrequencyDays } from "./RecurrenceDialog";
import { isMissingLoyaltyMigrationError, loyaltyErrorCode } from "@/lib/loyalty-checkout";

const programRaw = {
  settings: {
    active: true,
    redemption_enabled: true,
    points_per_real: 1,
    points_per_real_redeemed: 20,
    min_redeem_points: 500,
    max_redeem_share_of_order: 0.2,
    expiration_months: 12,
  },
  tiers: [
    {
      id: "t1",
      name: "Bronze",
      min_lifetime_points: 0,
      multiplier: 1,
      benefit: null,
      active: true,
    },
    {
      id: "t2",
      name: "Prata",
      min_lifetime_points: 2000,
      multiplier: 1.5,
      benefit: "x",
      active: true,
    },
    { id: "t3", name: "Oculto", min_lifetime_points: 10, multiplier: 9, active: false },
  ],
  rewards: [
    {
      id: "r1",
      name: "R$ 10 off",
      points_cost: 800,
      discount_type: "fixed",
      value: 10,
      active: true,
    },
    {
      id: "r2",
      name: "10% off",
      points_cost: 1000,
      discount_type: "percent",
      value: 10,
      active: true,
    },
    {
      id: "r3",
      name: "Frete grátis",
      points_cost: 600,
      discount_type: "free_shipping",
      value: null,
      active: true,
    },
    { id: "r4", name: "Inativa", points_cost: 1, discount_type: "fixed", value: 99, active: false },
  ],
  campaigns: [
    { id: "c1", name: "Dobro", multiplier: 2, bonus_points: 50, min_subtotal: 100, active: true },
  ],
  balance: {
    available: 1500,
    pending: 100,
    earned_total: 2600,
    expired: 0,
    lifetime_points: 2600,
    debt: 0,
  },
};

describe("Fase 32 cliente — programa de fidelidade", () => {
  it("normaliza settings/tiers/rewards/campaigns do contrato 0023, só ativos", () => {
    const p = normalizeLoyaltyProgram(programRaw)!;
    expect(p.settings).toMatchObject({
      enabled: true,
      redemptionEnabled: true,
      minRedeemPoints: 500,
    });
    expect(p.tiers.map((t) => t.name)).toEqual(["Bronze", "Prata"]);
    expect(p.rewards.map((r) => r.id)).toEqual(["r3", "r1", "r2"]);
    expect(p.rewards.find((r) => r.id === "r1")?.discountCents).toBe(1000);
    expect(p.rewards.find((r) => r.id === "r2")?.discountPercent).toBe(10);
    expect(p.campaigns[0]).toMatchObject({ bonusPoints: 50, minSubtotal: 100 });
    expect(p.balance?.lifetimePoints).toBe(2600);
  });

  it("nível ativo pelo lifetime, sem benefício de tier inativo", () => {
    const p = normalizeLoyaltyProgram(programRaw)!;
    expect(activeTier(p, 2600).current?.name).toBe("Prata");
    expect(activeTier(p, 100).current?.name).toBe("Bronze");
    expect(activeTier(p, 100).next?.name).toBe("Prata");
    expect(activeTier(null, 99999).current).toBeNull();
  });

  it("teto/min de resgate e valor estimado", () => {
    const p = normalizeLoyaltyProgram(programRaw)!;
    // subtotal 200, teto 20% = R$40 = 800 pts; saldo 1500
    expect(maxRedeemPoints(p.settings, 1500, 200)).toBe(800);
    expect(maxRedeemPoints(p.settings, 499, 200)).toBe(0);
    expect(maxRedeemPoints(p.settings, 1500, 100)).toBe(400);
    expect(pointsValueBRL(p.settings, 800)).toBe(40);
    expect(
      rewardEstimateBRL(
        p.rewards.find((r) => r.id === "r2")!,
        200,
      ),
    ).toBe(20);
    expect(
      rewardEstimateBRL(
        p.rewards.find((r) => r.id === "r3")!,
        200,
        12,
      ),
    ).toBe(12);
    expect(
      rewardEstimateBRL(
        p.rewards.find((r) => r.id === "r3")!,
        200,
        0,
      ),
    ).toBeNull();
  });

  it("expirando em 60 dias consome lotes antigos primeiro (FIFO)", () => {
    const now = new Date("2026-12-29T12:00:00");
    const txs = [
      {
        id: "1",
        kind: "earn" as const,
        points: 500,
        status: "confirmed" as const,
        description: "",
        order_ref: null,
        created_at: "2026-01-15T12:00:00",
        confirmed_at: "2026-01-15T12:00:00",
      },
      {
        id: "2",
        kind: "earn" as const,
        points: 500,
        status: "confirmed" as const,
        description: "",
        order_ref: null,
        created_at: "2026-06-15T12:00:00",
        confirmed_at: "2026-06-15T12:00:00",
      },
      {
        id: "3",
        kind: "redeem" as const,
        points: -200,
        status: "confirmed" as const,
        description: "",
        order_ref: null,
        created_at: "2026-12-01T12:00:00",
        confirmed_at: "2026-12-01T12:00:00",
      },
    ];
    const r = expiringPoints(txs, 12, 60, now);
    expect(r.points).toBe(300);
    expect(r.nextAt?.getFullYear()).toBe(2027);
  });
});

describe("Fase 32 cliente — recorrência e propostas", () => {
  it("frequências semanal/quinzenal/mensal/custom 1..90", () => {
    expect(frequencyLabel(7)).toContain("Semanal");
    expect(frequencyLabel(15)).toContain("Quinzenal");
    expect(frequencyLabel(30)).toContain("Mensal");
    expect(frequencyLabel(10)).toContain("personalizada");
    expect(validateFrequencyDays(10)).toBeNull();
    expect(validateFrequencyDays(0)).not.toBeNull();
    expect(validateFrequencyDays(91)).not.toBeNull();
    expect(validateFrequencyDays(7.5)).not.toBeNull();
  });

  it("assinatura multi-item/endereço/horário e legado de item único", () => {
    const multi = subscriptionView({
      id: "s1",
      product_id: "p1",
      quantity: 1,
      frequency_days: 10 as never,
      next_date: "2027-01-05",
      status: "active",
      created_at: "",
      items: [
        { product_id: "p1", quantity: 2 },
        { product_id: "p2", quantity: 3 },
      ],
      cep: "01001000",
      delivery_address: "Rua A, 100 · Centro",
      delivery_slot: "08-10",
      fulfillment_type: "delivery",
      interval_days: 10,
      frequency_type: "custom",
    } as never);
    expect(multi.items).toEqual([
      { productId: "p1", quantity: 2 },
      { productId: "p2", quantity: 3 },
    ]);
    expect(multi.cep).toBe("01001000");
    expect(multi.deliveryAddress).toContain("Rua A");
    expect(multi.fulfillmentType).toBe("delivery");
    expect(multi.deliverySlot).toBe("08-10");
    const legacy = subscriptionView({
      id: "s2",
      product_id: "p9",
      quantity: 4,
      frequency_days: 15,
      next_date: "2027-01-05",
      status: "paused",
      created_at: "",
    });
    expect(legacy.items).toEqual([{ productId: "p9", quantity: 4 }]);
  });

  it("proposta normaliza itens, problemas e preço atual; sem contrato = null", async () => {
    const p = normalizeProposal({
      id: "o1",
      subscription_id: "s1",
      occurrence_date: "2027-01-05",
      total_cents: 5000,
      items_snapshot: [
        { product_id: "p1", name: "Arroz", quantity: 2, unit_price_cents: 2000, problems: [] },
        {
          product_id: "p2",
          name: "Feijão",
          quantity: 1,
          unit_price_cents: 900,
          problems: ["out_of_stock"],
        },
      ],
      problems: [
        { code: "item_problem", product_id: "p2", problems: ["out_of_stock"] },
        { code: "delivery_slot_full" },
      ],
    })!;
    expect(p.items[0]).toMatchObject({ available: true, unitPriceCents: 2000 });
    expect(p.items[1]?.available).toBe(false);
    expect(p.problems).toContain("Estoque insuficiente no momento");
    expect(p.problems).toContain("Faixa de horário lotada nesta data");
    // engagement mockado sem fetchSubscriptionProposals: nada inventado
    await expect(fetchProposalsDefensive()).resolves.toBeNull();
  });
});

describe("Fase 32 cliente — orders.functions loyalty", () => {
  it("schema: campos de resgate no contrato do pedido", () => {
    const src = readFileSync("src/lib/orders.functions.ts", "utf8");
    expect(src).toContain("loyaltyPoints: z.number().int().min(0)");
    expect(src).toContain("rewardId: z.string().uuid()");
  });
  it("erros loyalty_* normalizados e migration ausente detectada", () => {
    expect(loyaltyErrorCode("loyalty_insufficient_balance")).toBe("loyalty_insufficient");
    expect(loyaltyErrorCode("loyalty_reward_out_of_stock")).toBe("loyalty_reward_unavailable");
    expect(loyaltyErrorCode("loyalty_redemption_disabled")).toBe("loyalty_unavailable");
    expect(loyaltyErrorCode("loyalty_cap_exceeded")).toBe("loyalty_invalid");
    expect(loyaltyErrorCode("slot_full")).toBeNull();
    expect(
      isMissingLoyaltyMigrationError({ code: "PGRST202", message: "place_order_loyalty" }),
    ).toBe(true);
    expect(isMissingLoyaltyMigrationError({ message: "loyalty_insufficient_balance" })).toBe(false);
  });

  it("contrato: RPC loyalty só com resgate, sem fallback silencioso", () => {
    const src = readFileSync("src/lib/orders.functions.ts", "utf8");
    expect(src).toContain('rpc("place_order_loyalty"');
    expect(src).toContain("_loyalty_points: loyaltyPoints");
    expect(src).toContain("_reward_id: rewardId");
    expect(src).toContain(
      "if (!loyaltyRequested && error && isMissingCheckoutMigrationError(error))",
    );
    expect(src).toContain('error: "loyalty_unavailable"');
    expect(src).toContain("loyaltyDiscountCents");
  });

  it("checkout: seletor só logado, envia loyaltyPoints/rewardId, visitante não", () => {
    const src = readFileSync("src/components/CheckoutScheduler.tsx", "utf8");
    expect(src).toContain("loyaltyPoints: requestedPoints, rewardId: chosenReward?.id ?? null");
    expect(src).toContain("const loyaltyRequested = !!user &&");
    expect(src).toContain("servidor confirma");
    expect(src).toContain(
      "Comprando como visitante: pontos e recompensas são só para clientes com conta.",
    );
    expect(src).toContain('code.startsWith("loyalty_")');
  });
});
