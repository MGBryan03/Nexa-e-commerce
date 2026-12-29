import { describe, expect, it, vi } from "vitest";
import { normalizeBiReport } from "./bi-core";
import {
  biExportFilename,
  biPdfLines,
  buildBiCsv,
  buildBiPdf,
  buildBiSpreadsheetMl,
  buildBiTables,
  escapePdfText,
  escapeSpreadsheetCell,
  exportBiReport,
} from "./bi-export";

const report = normalizeBiReport({
  period: { from: "2026-12-08", to: "2026-12-14" },
  summary: {
    orders: 3,
    gross_revenue_cents: 30000,
    discount_cents: 1000,
    refund_cents: 500,
    cancelled_orders: 1,
    cancelled_revenue_cents: 4000,
  },
  by_product: [
    {
      name: '=SOMA(A1:A2); "Arroz"',
      orders: 2,
      gross_revenue_cents: 20000,
      customer_email: "cliente@example.com",
    },
    { name: "Feijão <b>1kg</b> & cia", orders: 1, gross_revenue_cents: 10000, cost_cents: 6000 },
  ],
});

describe("bi-export CSV (Fase 36)", () => {
  it("BOM, blocos por seção, dinheiro em reais e escape do admin-export", () => {
    const csv = buildBiCsv(report);
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    expect(csv).toContain("Relatório BI");
    expect(csv).toContain("Período: 2026-12-08 a 2026-12-14");
    expect(csv).toContain("Resumo");
    expect(csv).toContain("Receita líquida (R$);290");
    expect(csv).toContain("Produtos");
    expect(csv).toContain("Fórmulas");
    // Fórmula neutralizada + ; e aspas escapados (RFC 4180).
    expect(csv).toContain(`"'=SOMA(A1:A2); ""Arroz"""`);
    expect(csv).not.toContain("cliente@example.com");
  });

  it("sem custo/sem base vira célula vazia, nunca 0 inventado", () => {
    const tables = buildBiTables(report);
    const resumo = tables[0];
    const margem = resumo?.rows.find((row) => row[0] === "Margem (%)");
    expect(margem?.[1]).toBeNull();
    const produtos = tables.find((table) => table.title === "Produtos");
    const arroz = produtos?.rows[0];
    // Custo (coluna 8) e margem (coluna 10) vazios sem custo.
    expect(arroz?.[8]).toBeNull();
    expect(arroz?.[10]).toBeNull();
  });
});

describe("bi-export XLS SpreadsheetML (não é XLSX)", () => {
  it("XML 2003 com aba por seção, número como número e escape XML/fórmula", () => {
    const xls = buildBiSpreadsheetMl(report);
    expect(xls).toContain('<?mso-application progid="Excel.Sheet"?>');
    expect(xls).toContain('ss:Name="Resumo"');
    expect(xls).toContain('ss:Name="Produtos"');
    expect(xls).toContain('ss:Name="Fórmulas"');
    expect(xls).toContain('<Data ss:Type="Number">290</Data>');
    // <, > e & escapados; fórmula prefixada com apóstrofo.
    expect(xls).toContain("Feijão &lt;b&gt;1kg&lt;/b&gt; &amp; cia");
    expect(xls).toContain("&apos;=SOMA(A1:A2); &quot;Arroz&quot;");
    expect(xls).not.toContain("cliente@example.com");
    expect(biExportFilename(report, "xls")).toBe("bi-relatorio-2026-12-08-a-2026-12-14.xls");
  });

  it("escapeSpreadsheetCell: null vazio, negativo continua número", () => {
    expect(escapeSpreadsheetCell(null)).toContain('ss:Type="String"></Data>');
    expect(escapeSpreadsheetCell(-5)).toBe('<Cell><Data ss:Type="Number">-5</Data></Cell>');
    expect(escapeSpreadsheetCell("@cmd")).toContain("&apos;@cmd");
  });
});

describe("bi-export PDF manual", () => {
  it("linhas trazem resumo com desconto/estorno/cancelado e fórmulas", () => {
    const lines = biPdfLines(report).join("\n");
    expect(lines).toContain(
      "Receita bruta R$ 300,00, descontos R$ 10,00, estornos R$ 5,00, líquida (total confirmado) R$ 290,00",
    );
    expect(lines).toContain("Cancelados: 1 pedidos (R$ 40,00)");
    expect(lines).toContain("margem sem custo");
    expect(lines).toContain("Fórmulas");
    expect(lines).not.toContain("cliente@example.com");
  });

  it("PDF válido: cabeçalho, xref consistente, EOF e escape de parênteses", () => {
    const pdf = buildBiPdf(report);
    const text = new TextDecoder("latin1").decode(pdf);
    expect(text.startsWith("%PDF-1.4\n")).toBe(true);
    expect(text).toContain("/Type /Catalog");
    expect(text).toContain("/BaseFont /Helvetica");
    expect(text.trimEnd().endsWith("%%EOF")).toBe(true);
    // Nome com aspas/parênteses escapado no stream.
    expect(text).toContain("=SOMA\\(A1:A2\\);");
    // startxref aponta para o xref de verdade.
    const startxref = Number(/startxref\n(\d+)/.exec(text)?.[1]);
    expect(text.slice(startxref, startxref + 4)).toBe("xref");
    // Offset do objeto 1 no xref bate com a posição real.
    const firstOffset = Number(/xref\n0 \d+\n0000000000 65535 f \n(\d{10})/.exec(text)?.[1]);
    expect(text.slice(firstOffset, firstOffset + 7)).toBe("1 0 obj");
    expect(escapePdfText("a(b)c\\d\ne")).toBe("a\\(b\\)c\\\\d e");
  });

  it("relatório grande pagina sem quebrar", () => {
    const big = normalizeBiReport({
      period: { from: "2026-01-01", to: "2026-12-31" },
      by_product: Array.from({ length: 100 }, (_, i) => ({
        name: `Produto ${i}`,
        gross_revenue_cents: 1000 * (i + 1),
      })),
    });
    const text = new TextDecoder("latin1").decode(buildBiPdf(big));
    expect(text).toContain("/Count 1");
    expect(text.trimEnd().endsWith("%%EOF")).toBe(true);
  });
});

describe("bi-export download", () => {
  it("nome de arquivo por formato e download no navegador (jsdom)", () => {
    expect(biExportFilename(report, "csv").endsWith(".csv")).toBe(true);
    expect(biExportFilename(report, "pdf").endsWith(".pdf")).toBe(true);
    const created: string[] = [];
    URL.createObjectURL = () => {
      created.push("blob:fake");
      return "blob:fake";
    };
    URL.revokeObjectURL = () => undefined;
    const original = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation((tag: string) => {
      const el = original(tag);
      if (tag === "a") (el as HTMLAnchorElement).click = () => undefined;
      return el;
    });
    expect(exportBiReport(report, "csv")).toBe("bi-relatorio-2026-12-08-a-2026-12-14.csv");
    expect(exportBiReport(report, "xls")?.endsWith(".xls")).toBe(true);
    expect(exportBiReport(report, "pdf")?.endsWith(".pdf")).toBe(true);
    expect(created).toHaveLength(3);
  });
});
