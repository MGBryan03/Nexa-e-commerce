import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  isLotExpired,
  pointsExpiryDate,
  redeemCapCents,
  rewardDiscountCents,
  summarize,
  tierForPoints,
  type LoyaltyTier,
  type LoyaltyTx,
} from "./loyalty";
import { recurrenceAvailability } from "./recurrence";
import { LOYALTY } from "@/config/loyalty";

const now = new Date(2026, 10, 1);
const tx = (p: Partial<LoyaltyTx>): LoyaltyTx => ({
  id: Math.random().toString(),
  kind: "earn",
  points: 100,
  status: "confirmed",
  description: "x",
  order_ref: null,
  created_at: "2026-10-01T12:00:00Z",
  ...p,
});

describe("saldo de pontos", () => {
  it("pontos pendentes e cancelados não entram no saldo", () => {
    const s = summarize([tx({ status: "pending" }), tx({ status: "cancelled" }), tx({})], now);
    expect(s.available).toBe(100);
    expect(s.pending).toBe(100);
  });
  it("pontos expiram após 12 meses", () => {
    const s = summarize([tx({ created_at: "2025-09-01T12:00:00Z" }), tx({})], now);
    expect(s.expired).toBe(100);
    expect(s.available).toBe(100);
  });
  it("resgate consome primeiro os pontos mais antigos", () => {
    const s = summarize(
      [tx({ created_at: "2025-09-01T12:00:00Z" }), tx({}), tx({ kind: "redeem", points: -60 })],
      now,
    );
    expect(s.expired).toBe(40);
    expect(s.available).toBe(100);
  });
});

describe("regras do banco iguais à configuração", () => {
  const sql = readFileSync("drizzle/migrations/0023_fase32_fidelidade_recorrencia.sql", "utf8");
  it("seed de loyalty_settings = regras confirmadas, resgate ligado", () => {
    expect(LOYALTY.pointsPerReal).toBe(1);
    expect(sql).toContain("VALUES (true, true, 1, 20, 500, 0.20, 12, true)");
    expect(LOYALTY.redemptionEnabled).toBe(true);
  });
  it("crédito por pedido é único (earn_key) e earn é deferred", () => {
    expect(sql).toContain("ON CONFLICT (earn_key) WHERE earn_key IS NOT NULL");
    expect(sql).toContain("DEFERRABLE INITIALLY DEFERRED");
  });
});

describe("dívida por reversão e lifetime", () => {
  it("reversão de crédito já gasto vira dívida e abate crédito futuro", () => {
    const earn = tx({ id: "e1", points: 100, created_at: "2026-10-01T12:00:00Z" });
    const spend = tx({
      id: "r1",
      kind: "redeem",
      points: -100,
      created_at: "2026-10-02T12:00:00Z",
    });
    const reversal = tx({
      id: "v1",
      kind: "reversal",
      points: -100,
      reversal_of: "e1",
      created_at: "2026-10-03T12:00:00Z",
    });
    const s = summarize([earn, spend, reversal], now);
    expect(s.available).toBe(0);
    expect(s.debt).toBe(100);
    expect(s.lifetimePoints).toBe(0);
    const future = tx({ id: "e2", points: 150, created_at: "2026-10-04T12:00:00Z" });
    const s2 = summarize([earn, spend, reversal, future], now);
    expect(s2.debt).toBe(0);
    expect(s2.available).toBe(50);
    expect(s2.lifetimePoints).toBe(150);
  });
  it("bônus pendente aparece separado e não entra no saldo", () => {
    const s = summarize([tx({ kind: "bonus", status: "pending", points: 50 })], now);
    expect(s.pending).toBe(50);
    expect(s.available).toBe(0);
  });
});

describe("tier, teto de resgate, recompensa e expiração", () => {
  const tier = (p: Partial<LoyaltyTier>): LoyaltyTier => ({
    id: "t",
    name: "Bronze",
    min_lifetime_points: 0,
    multiplier: 1,
    benefit: null,
    active: false,
    sort_order: 1,
    ...p,
  });
  it("tier inativo não vale; ativo vale o maior limiar atingido", () => {
    const tiers = [
      tier({ id: "b", name: "Bronze", active: true }),
      tier({ id: "p", name: "Prata", min_lifetime_points: 2000, active: false }),
      tier({ id: "o", name: "Ouro", min_lifetime_points: 5000, active: true }),
    ];
    expect(tierForPoints(3000, tiers)?.name).toBe("Bronze");
    expect(tierForPoints(6000, tiers)?.name).toBe("Ouro");
    expect(tierForPoints(6000, [tier({})])).toBeNull();
  });
  it("teto de resgate é 20% da base em centavos (piso)", () => {
    expect(redeemCapCents(10_000)).toBe(2000);
    expect(redeemCapCents(999)).toBe(199);
    expect(redeemCapCents(0)).toBe(0);
  });
  it("desconto da recompensa: percent, fixed limitado à base e frete", () => {
    expect(rewardDiscountCents({ discount_type: "percent", value: 10 }, 10_000)).toBe(1000);
    expect(rewardDiscountCents({ discount_type: "fixed", value: 25 }, 1000)).toBe(1000);
    expect(rewardDiscountCents({ discount_type: "free_shipping", value: null }, 1000, 990)).toBe(
      990,
    );
  });
  it("validade do lote = confirmação + 12 meses", () => {
    const confirmed = new Date(2026, 0, 15);
    expect(pointsExpiryDate(confirmed).getFullYear()).toBe(2027);
    expect(
      isLotExpired({ expires_at: "2026-10-01T00:00:00Z", confirmed_at: null, created_at: "" }, now),
    ).toBe(true);
    expect(
      isLotExpired({ expires_at: "2027-10-01T00:00:00Z", confirmed_at: null, created_at: "" }, now),
    ).toBe(false);
  });
});

describe("disponibilidade da recorrência", () => {
  it("bloqueia produto esgotado ou fora do catálogo", () => {
    expect(recurrenceAvailability({ stock: 0 })).toBe("out_of_stock");
    expect(recurrenceAvailability(undefined)).toBe("unavailable");
    expect(recurrenceAvailability({ stock: null })).toBe("ok");
  });
});
