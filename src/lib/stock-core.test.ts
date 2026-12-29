import { describe, expect, it } from "vitest";
import {
  availableQty,
  canSell,
  divergence,
  formatStockQty,
  isLowStock,
  isMissingStockMigrationError,
  isReservationExpired,
  lotExpiryStatus,
  movementLabel,
  normalizeReservationTtl,
  parseStockCsv,
  parseStockQuantity,
  reservationExpiresAt,
  reservationRemainingSeconds,
  stockCsvExport,
  stockDivergence,
  stockStatus,
  summarizeStock,
} from "./stock-core";

describe("availableQty — físico − reservado − bloqueado", () => {
  it("calcula com quantidade fracionada (venda por peso)", () => {
    expect(availableQty(2.5, 1.25, 0.25)).toBe(1);
    expect(availableQty(1.005, 0.002)).toBe(1.003);
    expect(availableQty(0.1, 0, 0)).toBe(0.1);
  });

  it("físico desconhecido é null, nunca zero nem infinito", () => {
    expect(availableQty(null)).toBeNull();
    expect(availableQty(undefined, 3, 1)).toBeNull();
    expect(availableQty(Number.NaN)).toBeNull();
  });

  it("reservado/bloqueado ausentes contam como 0; negativo não é escondido", () => {
    expect(availableQty(10)).toBe(10);
    expect(availableQty(10, null, null)).toBe(10);
    expect(availableQty(2, 5)).toBe(-3);
  });
});

describe("canSell — policy × confirmado", () => {
  it("strict/block/unavailable: só com disponível conhecido suficiente", () => {
    expect(canSell("strict", 5, 5)).toBe(true);
    expect(canSell("strict", 5, 5.001)).toBe(false);
    expect(canSell("strict", null)).toBe(false);
    expect(canSell("unavailable", null)).toBe(false);
    expect(canSell("block", 0)).toBe(false);
  });

  it("allow_unknown/allow/warn: vende desconhecido, não vende acima do conhecido", () => {
    expect(canSell("allow_unknown", null)).toBe(true);
    expect(canSell("allow", null, 100)).toBe(true);
    expect(canSell("warn", 1, 2)).toBe(false);
    expect(canSell("allow_unknown", 2.5, 2.5)).toBe(true);
  });

  it("confirm: desconhecido só com confirmação explícita", () => {
    expect(canSell("confirm", true)).toBe(true);
    expect(canSell("confirm", false)).toBe(false);
    expect(canSell("confirm", null)).toBe(false);
    expect(canSell("confirm", 3, 2)).toBe(true);
  });

  it("allow_negative vende acima; pedido inválido nunca vende", () => {
    expect(canSell("allow_negative", 0, 10)).toBe(true);
    expect(canSell("allow_negative", null)).toBe(true);
    expect(canSell("allow_negative", 10, 0)).toBe(false);
    expect(canSell("strict", 10, -1)).toBe(false);
    expect(canSell("strict", 10, Number.NaN)).toBe(false);
  });
});

describe("estoque mínimo e status", () => {
  it("isLowStock: disponível ≤ mínimo, com fração", () => {
    expect(isLowStock(5, 5)).toBe(true);
    expect(isLowStock(4.999, 5)).toBe(true);
    expect(isLowStock(5.001, 5)).toBe(false);
    expect(isLowStock(0, 0)).toBe(true);
  });

  it("sem disponível ou sem mínimo não alerta", () => {
    expect(isLowStock(null, 5)).toBe(false);
    expect(isLowStock(1, null)).toBe(false);
    expect(isLowStock(undefined, undefined)).toBe(false);
  });

  it("stockStatus distingue desconhecido de zerado", () => {
    expect(stockStatus(null)).toBe("unknown");
    expect(stockStatus(0, 5)).toBe("out");
    expect(stockStatus(-1)).toBe("out");
    expect(stockStatus(3, 5)).toBe("low");
    expect(stockStatus(10, 5)).toBe("ok");
    expect(stockStatus(10)).toBe("ok");
  });

  it("summarizeStock soma só o disponível conhecido", () => {
    expect(
      summarizeStock([
        { available_qty: 10, min_stock: 5 },
        { available_qty: 3, min_stock: 5 },
        { available_qty: 0, min_stock: 5 },
        { available_qty: null, min_stock: 5 },
      ]),
    ).toEqual({ total: 4, ok: 1, low: 1, out: 1, unknown: 1, totalAvailable: 13 });
  });
});

describe("lote e validade", () => {
  const now = new Date("2026-12-29T12:00:00Z");
  it("vencido, vencendo em breve, ok e sem validade", () => {
    expect(lotExpiryStatus("2026-12-28", now)).toBe("expired");
    expect(lotExpiryStatus("2026-12-29", now)).toBe("expiring_soon"); // vence hoje: ainda vendável
    expect(lotExpiryStatus("2027-01-15", now)).toBe("expiring_soon");
    expect(lotExpiryStatus("2027-06-01", now)).toBe("ok");
    expect(lotExpiryStatus(null, now)).toBe("unknown");
    expect(lotExpiryStatus("não é data", now)).toBe("unknown");
  });

  it("janela de aviso configurável", () => {
    expect(lotExpiryStatus("2027-01-15", now, 7)).toBe("ok");
    expect(lotExpiryStatus("2027-01-15", now, 30)).toBe("expiring_soon");
  });
});

describe("divergência de inventário", () => {
  it("falta, sobra e sem divergência, com fração e percentual", () => {
    expect(stockDivergence(10, 8)).toMatchObject({
      difference: -2,
      absDifference: 2,
      percent: -20,
      status: "shortage",
    });
    expect(divergence(2.5, 2.75)).toMatchObject({
      difference: 0.25,
      percent: 10,
      status: "surplus",
    });
    expect(stockDivergence(5, 5)).toMatchObject({ difference: 0, percent: 0, status: "ok" });
  });

  it("desconhecido não vira divergência inventada", () => {
    expect(stockDivergence(null, 5)).toMatchObject({
      expected: null,
      counted: 5,
      difference: null,
      status: "unknown",
    });
    expect(stockDivergence(0, 3)).toMatchObject({
      difference: 3,
      percent: null,
      status: "surplus",
    });
  });
});

describe("parseStockQuantity — vírgula, ponto e milhar", () => {
  it("aceita fracionado pt-BR e en", () => {
    expect(parseStockQuantity("1,5")).toBe(1.5);
    expect(parseStockQuantity("1.5")).toBe(1.5);
    expect(parseStockQuantity("1.234,56")).toBe(1234.56);
    expect(parseStockQuantity("-2,25")).toBe(-2.25);
    expect(parseStockQuantity(" 10 ")).toBe(10);
    expect(parseStockQuantity(0.125)).toBe(0.125);
  });

  it("vazio/inválido é null, nunca zero", () => {
    expect(parseStockQuantity("")).toBeNull();
    expect(parseStockQuantity(null)).toBeNull();
    expect(parseStockQuantity("abc")).toBeNull();
    expect(parseStockQuantity("1,2,3")).toBeNull();
  });
});

describe("parseStockCsv — preview com erros e duplicidade", () => {
  it("lê sku/ean/product_id, fracionado com vírgula e modo delta", () => {
    const preview = parseStockCsv(
      [
        "sku;quantity;mode;reason",
        "ARROZ-5KG;10,5;set;contagem",
        "FEIJAO-1KG;-2,25;delta;quebra",
      ].join("\n"),
    );
    expect(preview.ok).toBe(true);
    expect(preview.rows).toEqual([
      expect.objectContaining({ line: 2, sku: "ARROZ-5KG", quantity: 10.5, mode: "set" }),
      expect.objectContaining({ line: 3, sku: "FEIJAO-1KG", quantity: -2.25, mode: "delta" }),
    ]);
  });

  it("aceita delimitador vírgula com decimal em ponto e aspas", () => {
    const preview = parseStockCsv('ean,quantity\n"7891234567890",1.5');
    expect(preview.ok).toBe(true);
    expect(preview.rows[0]).toMatchObject({ ean: "7891234567890", quantity: 1.5, mode: "set" });
  });

  it("acusa duplicidade, quantidade inválida e saldo negativo por linha", () => {
    const preview = parseStockCsv(
      ["product_id;quantity", "arroz;10", "arroz;5", "feijao;abc", "cafe;-1"].join("\n"),
    );
    expect(preview.ok).toBe(false);
    expect(preview.rows).toHaveLength(1);
    expect(preview.duplicates).toEqual([{ line: 3, firstLine: 2, key: "id:arroz" }]);
    expect(preview.errors.map((e) => e.line)).toEqual([3, 4, 5]);
  });

  it("cabeçalho sem identificador ou sem quantidade é erro", () => {
    expect(parseStockCsv("nome;preco\nArroz;10").ok).toBe(false);
    expect(parseStockCsv("sku\nARROZ").errors[0]?.message).toContain("quantity");
    expect(parseStockCsv("").ok).toBe(false);
  });

  it("com catálogo conhecido resolve sku/ean e pega duplicidade cruzada", () => {
    const known = [{ id: "arroz-5kg", sku: "ARROZ-5KG", ean: "7891234567890" }];
    const preview = parseStockCsv("sku;quantity\nARROZ-5KG;10\n7891234567890;5", {
      knownProducts: known,
    });
    // Segunda linha: sku "7891234567890" não existe no catálogo.
    expect(preview.ok).toBe(false);
    expect(preview.rows[0]?.product_id).toBe("arroz-5kg");

    const crossed = parseStockCsv("product_id;sku;quantity\narroz-5kg;;10\n;ARROZ-5KG;5", {
      knownProducts: known,
    });
    expect(crossed.duplicates).toHaveLength(1);
    expect(crossed.rows).toHaveLength(1);
  });

  it("produto inexistente no catálogo conhecido é erro de linha", () => {
    const preview = parseStockCsv("sku;quantity\nINEXISTENTE;10", {
      knownProducts: [{ id: "arroz", sku: "ARROZ" }],
    });
    expect(preview.ok).toBe(false);
    expect(preview.errors[0]?.message).toContain("não encontrado");
  });
});

describe("stockCsvExport — pt-BR e reimportável", () => {
  it("exporta com ; e decimal com vírgula; desconhecido sai vazio", () => {
    const csv = stockCsvExport([
      {
        product_id: "arroz",
        sku: "ARROZ-5KG",
        ean: "7891234567890",
        name: "Arroz; tipo 1",
        physical_qty: 10.5,
        reserved_qty: 1,
        blocked_qty: 0.5,
        min_stock: 5,
      },
      { product_id: "cafe", name: "Café", physical_qty: null },
    ]);
    const lines = csv.trim().split("\n");
    expect(lines[0]).toContain("product_id;sku;ean");
    expect(lines[1]).toContain('"Arroz; tipo 1"');
    expect(lines[1]).toContain("10,5;1;0,5;9;5;10,5;set");
    expect(lines[2]).toContain("cafe;;;Café;;;;;;;set");
  });

  it("aceita aliases do painel (on_hand/reserved/blocked/available)", () => {
    const csv = stockCsvExport([
      { product_id: "leite", on_hand: 3, reserved: 1, blocked: 0, available: 2, min_stock: 1 },
    ]);
    expect(csv).toContain("leite;;;;3;1;0;2;1;3;set");
  });

  it("roundtrip: exportado conhecido reimporta como set", () => {
    const csv = stockCsvExport([{ product_id: "arroz", sku: "ARROZ", physical_qty: 7.25 }]);
    const preview = parseStockCsv(csv);
    expect(preview.ok).toBe(true);
    expect(preview.rows[0]).toMatchObject({ product_id: "arroz", quantity: 7.25, mode: "set" });
  });
});

describe("movimentações, reserva e formatação", () => {
  it("rótulos pt-BR do ledger e fallback para tipo novo", () => {
    expect(movementLabel("entry")).toBe("Entrada");
    expect(movementLabel("block")).toBe("Bloqueio");
    expect(movementLabel("release")).toBe("Liberação de reserva");
    expect(movementLabel("tipo_novo")).toBe("Tipo novo");
    expect(movementLabel(null)).toBe("Movimentação");
  });

  it("TTL preso entre 1 min e 24 h; expiração calculada", () => {
    expect(normalizeReservationTtl(10)).toBe(60);
    expect(normalizeReservationTtl(999999)).toBe(86400);
    expect(normalizeReservationTtl(undefined)).toBe(900);
    expect(reservationExpiresAt("2026-12-29T12:00:00Z", 900)).toBe("2026-12-29T12:15:00.000Z");
    expect(isReservationExpired("2026-12-29T12:15:00Z", new Date("2026-12-29T12:15:01Z"))).toBe(
      true,
    );
    expect(isReservationExpired(null)).toBe(false);
    expect(
      reservationRemainingSeconds("2026-12-29T12:15:00Z", new Date("2026-12-29T12:10:00Z")),
    ).toBe(300);
  });

  it("formatStockQty em pt-BR sem zeros à direita", () => {
    expect(formatStockQty(1.25)).toBe("1,25");
    expect(formatStockQty(10)).toBe("10");
    expect(formatStockQty(null)).toBe("—");
  });
});

describe("isMissingStockMigrationError", () => {
  it("reconhece tabela/função ausente (Postgres e PostgREST)", () => {
    expect(
      isMissingStockMigrationError({ code: "42P01", message: "relation does not exist" }),
    ).toBe(true);
    expect(isMissingStockMigrationError({ code: "42883" })).toBe(true);
    expect(isMissingStockMigrationError({ code: "PGRST202" })).toBe(true);
    expect(isMissingStockMigrationError({ code: "PGRST205" })).toBe(true);
    expect(
      isMissingStockMigrationError({ message: "Could not find the table 'public.stock_lots'" }),
    ).toBe(true);
  });

  it("não confunde erro de negócio com migration ausente", () => {
    expect(isMissingStockMigrationError({ code: "P0001", message: "Estoque insuficiente" })).toBe(
      false,
    );
    expect(isMissingStockMigrationError({ code: "23505", message: "duplicate key" })).toBe(false);
    expect(isMissingStockMigrationError(null)).toBe(false);
  });
});
