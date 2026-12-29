import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { summarize, type LoyaltyTx } from "./loyalty";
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
  const sql = readFileSync(
    "drizzle/migrations/0002_atualizacao_zip_pedidos_entrega_admin_despensa.sql",
    "utf8",
  );
  it("1 ponto por real, 12 meses e resgate mínimo de 500", () => {
    expect(LOYALTY.pointsPerReal).toBe(1);
    expect(sql).toContain(`floor(NEW.subtotal * ${LOYALTY.pointsPerReal})`);
    expect(sql).toContain(`interval '${LOYALTY.expirationMonths} months'`);
    expect(sql).toContain(`bal < ${LOYALTY.minRedeemPoints}`);
  });
  it("crédito por pedido é único (sem duplicidade)", () => {
    expect(sql).toContain("ON CONFLICT (user_id, order_ref)");
  });
});

describe("disponibilidade da recorrência", () => {
  it("bloqueia produto esgotado ou fora do catálogo", () => {
    expect(recurrenceAvailability({ stock: 0 })).toBe("out_of_stock");
    expect(recurrenceAvailability(undefined)).toBe("unavailable");
    expect(recurrenceAvailability({ stock: null })).toBe("ok");
  });
});
