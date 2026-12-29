import { describe, expect, it } from "vitest";
import {
  adjustStockSchema,
  authorizeStockReturnSchema,
  getStockOverviewSchema,
  importStockAdjustmentsSchema,
  listStockLotsSchema,
  listStockMovementsSchema,
  releaseStockReservationSchema,
  reserveStockSchema,
  saveStockLotSchema,
  startInventoryCountSchema,
  submitInventoryCountSchema,
  updateStockSettingsSchema,
} from "./stock-schemas";

const uuid = "00000000-0000-4000-8000-000000000001";

describe("consultas — padrões e limites", () => {
  it("overview/movements/lots aplicam padrões paginados", () => {
    expect(getStockOverviewSchema.parse({})).toMatchObject({
      status: "all",
      limit: 500,
      offset: 0,
    });
    expect(listStockMovementsSchema.parse({ limit: 100 })).toMatchObject({ limit: 100, offset: 0 });
    expect(listStockLotsSchema.parse({ limit: 500 })).toMatchObject({ limit: 500 });
  });

  it("recusa campo desconhecido (strict) e limite fora do teto", () => {
    expect(() => getStockOverviewSchema.parse({ tabela: "x" })).toThrow();
    expect(() => listStockMovementsSchema.parse({ limit: 501 })).toThrow();
    expect(() => listStockLotsSchema.parse({ status: "consumed" })).toThrow(); // 0011 usa depleted
  });

  it("período de movimentações invertido é erro", () => {
    expect(() =>
      listStockMovementsSchema.parse({ from: "2026-12-29", to: "2026-12-01" }),
    ).toThrow();
    expect(listStockMovementsSchema.parse({ movement_type: "block" }).movement_type).toBe("block");
  });
});

describe("adjustStock — tipos manuais e fração", () => {
  it("aceita payload do painel (type/kind/delta) sem idempotência", () => {
    const parsed = adjustStockSchema.parse({
      product_id: "arroz",
      type: "loss",
      kind: "loss",
      movement_type: "loss",
      quantity: 1.5,
      delta: -1.5,
      reason: "Quebra na prateleira",
    });
    expect(parsed.quantity).toBe(1.5);
  });

  it("ajuste com sinal e saldo absoluto (set)", () => {
    expect(
      adjustStockSchema.parse({
        product_id: "cafe",
        quantity: -0.25,
        reason: "Diferença de contagem",
      }).quantity,
    ).toBe(-0.25);
    expect(
      adjustStockSchema.parse({
        product_id: "cafe",
        mode: "set",
        quantity: 7.125,
        reason: "Inventário",
        idempotency_key: "ajuste-12345678",
      }).mode,
    ).toBe("set");
  });

  it("recusa zero, set negativo, set fora de adjustment e >3 casas", () => {
    expect(() =>
      adjustStockSchema.parse({ product_id: "a", quantity: 0, reason: "motivo ok" }),
    ).toThrow();
    expect(() =>
      adjustStockSchema.parse({ product_id: "a", mode: "set", quantity: -1, reason: "motivo ok" }),
    ).toThrow();
    expect(() =>
      adjustStockSchema.parse({
        product_id: "a",
        type: "entry",
        mode: "set",
        quantity: 1,
        reason: "motivo ok",
      }),
    ).toThrow();
    expect(() =>
      adjustStockSchema.parse({ product_id: "a", quantity: 1.0001, reason: "motivo ok" }),
    ).toThrow();
    expect(() =>
      adjustStockSchema.parse({
        product_id: "a",
        type: "entry",
        quantity: -1,
        reason: "motivo ok",
      }),
    ).toThrow();
  });

  it("motivo é obrigatório e campo extra é erro", () => {
    expect(() => adjustStockSchema.parse({ product_id: "a", quantity: 1 })).toThrow();
    expect(() =>
      adjustStockSchema.parse({ product_id: "a", quantity: 1, reason: "motivo ok", custo: 10 }),
    ).toThrow();
  });
});

describe("lotes", () => {
  it("aceita aliases do painel (code/expiry_date) e status padrão", () => {
    const parsed = saveStockLotSchema.parse({
      product_id: "leite",
      lot_code: "L123",
      code: "L123",
      quantity: 12.5,
      expires_at: "2027-01-31",
      expiry_date: "2027-01-31",
      received_at: "2026-12-29",
    });
    expect(parsed.status).toBe("active");
  });

  it("exige código, quantidade ≥ 0 e validade ≥ recebimento", () => {
    expect(() => saveStockLotSchema.parse({ product_id: "leite", quantity: 1 })).toThrow();
    expect(() =>
      saveStockLotSchema.parse({ product_id: "leite", lot_code: "L1", quantity: -1 }),
    ).toThrow();
    expect(() =>
      saveStockLotSchema.parse({
        product_id: "leite",
        lot_code: "L1",
        quantity: 1,
        received_at: "2027-02-01",
        expires_at: "2027-01-01",
      }),
    ).toThrow();
  });
});

describe("configurações (stock_settings da 0011)", () => {
  it("aceita payload do painel com aliases e policy allow/warn/block", () => {
    const parsed = updateStockSettingsSchema.parse({
      unknown_stock_policy: "warn",
      unknownStockPolicy: "warn",
      reservation_ttl_minutes: 120,
      reservationTtlMinutes: 120,
      erp_source_of_truth: "nexapdv",
      stock_source_of_truth: "nexapdv",
      source_of_truth: "nexapdv",
    });
    expect(parsed.reservation_ttl_minutes).toBe(120);
  });

  it("aceita valores do banco e recusa vazio/TTL fora da faixa", () => {
    expect(updateStockSettingsSchema.parse({ unknown_stock_policy: "confirm" })).toBeTruthy();
    expect(updateStockSettingsSchema.parse({ allow_local_adjustments: false })).toBeTruthy();
    expect(() => updateStockSettingsSchema.parse({})).toThrow();
    expect(() => updateStockSettingsSchema.parse({ reservation_ttl_minutes: 10081 })).toThrow();
    expect(() => updateStockSettingsSchema.parse({ sell_policy: "strict" })).toThrow();
  });
});

describe("inventário", () => {
  it("start: escopo padrão all; category/products exigem o recorte", () => {
    expect(startInventoryCountSchema.parse({}).scope).toBe("all");
    expect(() => startInventoryCountSchema.parse({ scope: "category" })).toThrow();
    expect(() => startInventoryCountSchema.parse({ scope: "products" })).toThrow();
    expect(
      startInventoryCountSchema.parse({ scope: "products", product_ids: ["arroz"] }).product_ids,
    ).toEqual(["arroz"]);
  });

  it("submit: aceita aliases do painel (id/counted_quantity) sem idempotência", () => {
    const parsed = submitInventoryCountSchema.parse({
      count_id: uuid,
      id: uuid,
      items: [{ product_id: "arroz", counted_quantity: 8.5, counted: 8.5, expected_quantity: 10 }],
      reason: "Contagem mensal",
    });
    expect(parsed.finalize).toBe(true);
    expect(parsed.items[0]?.counted_quantity).toBe(8.5);
  });

  it("submit: item repetido e contado ausente são erro", () => {
    expect(() =>
      submitInventoryCountSchema.parse({
        items: [
          { product_id: "arroz", counted_qty: 1 },
          { product_id: "arroz", counted_qty: 2 },
        ],
      }),
    ).toThrow();
    expect(() => submitInventoryCountSchema.parse({ items: [{ product_id: "arroz" }] })).toThrow();
  });
});

describe("importação CSV", () => {
  it("aceita texto ou linhas do preview; padrão é confirm", () => {
    expect(importStockAdjustmentsSchema.parse({ text: "sku;quantity\nA;1" }).mode).toBe("confirm");
    const parsed = importStockAdjustmentsSchema.parse({
      rows: [{ line: 2, sku: "ARROZ", quantity: 10.5, mode: "set", reason: null }],
      reason: "Contagem de dezembro",
    });
    expect(parsed.rows).toHaveLength(1);
  });

  it("sem texto nem linhas é erro; linha sem identificador é erro", () => {
    expect(() => importStockAdjustmentsSchema.parse({})).toThrow();
    expect(() => importStockAdjustmentsSchema.parse({ rows: [{ quantity: 1 }] })).toThrow();
    expect(() =>
      importStockAdjustmentsSchema.parse({ rows: [{ sku: "A", quantity: -1, mode: "set" }] }),
    ).toThrow();
  });
});

describe("devolução autorizada", () => {
  it("aceita payload do painel (número do pedido, restock, items)", () => {
    const parsed = authorizeStockReturnSchema.parse({
      order_id: "1042",
      order_number: "1042",
      reason: "Cliente devolveu lacrado",
      restock: true,
      return_to_stock: true,
      items: [{ product_id: "arroz", quantity: 1 }],
    });
    expect(parsed.restock).toBe(true);
  });

  it("exige pedido e produto+quantidade juntos", () => {
    expect(() => authorizeStockReturnSchema.parse({ reason: "motivo ok" })).toThrow();
    expect(() =>
      authorizeStockReturnSchema.parse({
        order_id: uuid,
        product_id: "arroz",
        reason: "motivo ok",
      }),
    ).toThrow();
  });
});

describe("reserva de checkout", () => {
  it("exige idempotência, aceita confirmação de desconhecido e TTL", () => {
    const parsed = reserveStockSchema.parse({
      items: [{ product_id: "arroz", quantity: 1.5, unknown_stock_confirmed: true }],
      checkout_id: "checkout-abc",
      ttl_minutes: 30,
      idempotency_key: "reserva-12345678",
    });
    expect(parsed.items[0]?.unknown_stock_confirmed).toBe(true);
    expect(() =>
      reserveStockSchema.parse({ items: [{ product_id: "arroz", quantity: 1 }] }),
    ).toThrow();
  });

  it("produto repetido na reserva é erro; liberação exige reserva ou checkout", () => {
    expect(() =>
      reserveStockSchema.parse({
        items: [
          { product_id: "arroz", quantity: 1 },
          { product_id: "arroz", quantity: 2 },
        ],
        idempotency_key: "reserva-12345678",
      }),
    ).toThrow();
    expect(releaseStockReservationSchema.parse({ checkout_key: "checkout-abc" })).toBeTruthy();
    expect(() => releaseStockReservationSchema.parse({})).toThrow();
  });
});
