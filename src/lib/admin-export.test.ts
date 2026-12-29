import { describe, expect, it, vi } from "vitest";
import { buildCsv, escapeCsvCell, exportCsv } from "./admin-export";

describe("admin-export (Fase 28)", () => {
  it("BOM, delimitador ; e decimal com vírgula para Excel pt-BR", () => {
    const csv = buildCsv([{ nome: "Açaí", preco: 12.5, estoque: 3 }]);
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    expect(csv).toBe("\uFEFFnome;preco;estoque\r\nAçaí;12,5;3");
  });

  it("escapa ;, aspas e quebra de linha duplicando aspas", () => {
    expect(escapeCsvCell("a;b")).toBe('"a;b"');
    expect(escapeCsvCell('disse "oi"')).toBe('"disse ""oi"""');
    expect(escapeCsvCell("linha1\nlinha2")).toBe('"linha1\nlinha2"');
    expect(escapeCsvCell(" com espaço ")).toBe('" com espaço "');
    expect(escapeCsvCell("simples")).toBe("simples");
  });

  it("neutraliza fórmula em string, mas não número negativo", () => {
    expect(escapeCsvCell("=SOMA(A1:A2)")).toBe("'=SOMA(A1:A2)");
    expect(escapeCsvCell("@cmd")).toBe("'@cmd");
    expect(escapeCsvCell(-5)).toBe("-5");
  });

  it("null/undefined viram vazio; boolean vira sim/não", () => {
    expect(buildCsv([{ a: null, b: undefined, c: true, d: false }], { bom: false })).toBe(
      "a;b;c;d\r\n;;sim;não",
    );
  });

  it("vazio: sem linhas nem colunas só BOM; com colunas, só cabeçalho", () => {
    expect(buildCsv([])).toBe("\uFEFF");
    expect(buildCsv([], { columns: [{ key: "nome", label: "Nome" }, "preco"] })).toBe(
      "\uFEFFNome;preco",
    );
  });

  it("colunas definem ordem/rótulo e união de chaves preserva ordem vista", () => {
    const csv = buildCsv(
      [
        { b: 1, a: 2 },
        { a: 3, c: 4 },
      ],
      { bom: false },
    );
    expect(csv).toBe("b;a;c\r\n1;2;\r\n;3;4");
    expect(
      buildCsv([{ nome: "x", preco: 1 }], {
        bom: false,
        columns: [
          { key: "preco", label: "Preço (R$)" },
          { key: "nome", label: "Nome" },
        ],
      }),
    ).toBe("Preço (R$);Nome\r\n1;x");
  });

  it("linhas posicionais sem colunas não têm cabeçalho", () => {
    expect(
      buildCsv(
        [
          ["a", 1],
          ["b;c", 2],
        ],
        { bom: false },
      ),
    ).toBe('a;1\r\n"b;c";2');
  });

  it("exportCsv baixa com .csv e devolve o nome usado", () => {
    const click = vi.fn();
    const createObjectURL = vi.fn(() => "blob:fake");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", { ...URL, createObjectURL, revokeObjectURL });
    const original = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation((tag: string) => {
      const el = original(tag);
      if (tag === "a") el.click = click;
      return el;
    });
    try {
      expect(exportCsv("pedidos", [{ id: 1 }])).toBe("pedidos.csv");
      expect(exportCsv("pedidos.csv", [])).toBe("pedidos.csv");
      expect(click).toHaveBeenCalledTimes(2);
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:fake");
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });
});
