import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BiPanel, buildBiRequest, defaultBiFilters, validateBiFilters } from "./BiPanel";

/**
 * Fase 36 — testes do painel BI com bi.functions/bi-export mockados e
 * bi-core real (normalize/format). O mock de recharts só expõe os
 * dados: o drilldown é exercitado pelos botões acessíveis abaixo dos
 * gráficos, que chamam o mesmo handler das barras.
 */

const getBiReportMock = vi.fn();
const exportBiReportMock = vi.fn((..._args: unknown[]) => "bi-relatorio.csv");

vi.mock("@/lib/bi.functions", () => ({
  getBiReport: (...args: unknown[]) => getBiReportMock(...args),
  getBiSearchDemand: async () => ({
    from: "2026-12-23",
    to: "2026-12-29",
    data_since: null,
    totals: {
      searches: 0,
      zero_result_searches: 0,
      unavailable_searches: 0,
      result_known_searches: 0,
    },
    top_terms: [],
    zero_result_terms: [],
    unavailable_terms: [],
    unavailable_products: [],
    legacy_popular_terms: [],
    source_note: "teste",
  }),
}));

vi.mock("@/lib/fase26-29.functions", () => ({
  getBiCommercialExtras: async () => ({
    topCustomers: [],
    repeatRatePercent: null,
    abandonment: null,
    abandonedConsented: null,
    pickingMinutes: { average: null, samples: 0 },
    deliveryMinutes: { average: null, samples: 0 },
    cancellations: [],
    cancelledOrders: 0,
    physicalChannel: { connected: false, note: "Sem integração (teste)." },
  }),
}));

vi.mock("@/lib/bi-export", () => ({
  exportBiReport: (...args: unknown[]) => exportBiReportMock(...args),
}));

vi.mock("@tanstack/react-start", () => ({
  useServerFn: (fn: unknown) => fn,
}));

vi.mock("recharts", () => ({
  ResponsiveContainer: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  BarChart: ({ data, children }: { data: { label: string }[]; children: ReactNode }) => (
    <div data-testid="bar-chart" data-labels={data.map((d) => d.label).join(",")}>
      {children}
    </div>
  ),
  Bar: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CartesianGrid: () => null,
  Cell: () => null,
  Tooltip: () => null,
  XAxis: () => null,
  YAxis: () => null,
}));

const PRODUCT_ID = "123e4567-e89b-12d3-a456-426614174000";

const breakdown = (key: string, label: string, netRevenueCents: number, extra = {}) => ({
  key,
  label,
  orders: 10,
  items: 12,
  quantity: 20,
  grossRevenueCents: netRevenueCents + 5000,
  discountCents: 5000,
  refundCents: 0,
  netRevenueCents,
  costCents: null,
  grossProfitCents: null,
  marginPercent: null,
  sharePercent: null,
  ...extra,
});

const fullReport = {
  period: {
    from: "2026-12-23",
    to: "2026-12-29",
    previousFrom: "2026-12-16",
    previousTo: "2026-12-22",
    timezone: "America/Sao_Paulo",
  },
  summary: {
    orders: 40,
    items: 90,
    quantity: 130,
    grossRevenueCents: 120000,
    discountCents: 20000,
    refundCents: 1000,
    netRevenueCents: 99000,
    deliveryFeeCents: 4000,
    cancelledOrders: 3,
    cancelledRevenueCents: 9000,
    costCents: 60000,
    grossProfitCents: 39000,
    marginPercent: 39.39,
    avgTicketCents: 2475,
  },
  previous: {
    orders: 32,
    items: 70,
    quantity: 100,
    grossRevenueCents: 100000,
    discountCents: 10000,
    refundCents: 0,
    netRevenueCents: 90000,
    deliveryFeeCents: 3000,
    cancelledOrders: 6,
    cancelledRevenueCents: 15000,
    costCents: 55000,
    grossProfitCents: 35000,
    marginPercent: 38.89,
    avgTicketCents: 2813,
  },
  byProduct: [
    breakdown(PRODUCT_ID, "Café 500g", 50000, {
      productId: PRODUCT_ID,
      sku: "CAF-500",
      categoryLabel: "Bebidas",
      departmentLabel: "Mercearia",
      stock: 12,
      quantity: 60,
      orders: 35,
    }),
    breakdown("acucar", "Açúcar 1kg", 20000, { productId: null, quantity: 40, orders: 30 }),
  ],
  byCategory: [breakdown("bebidas", "Bebidas", 60000, { quantity: 80, orders: 38 })],
  byDepartment: [breakdown("mercearia", "Mercearia", 99000)],
  byHour: [breakdown("9", "09h", 40000, { hour: 9 }), breakdown("18", "18h", 59000, { hour: 18 })],
  byWeekday: [
    breakdown("1", "Segunda-feira", 30000, { weekday: 1 }),
    breakdown("6", "Sábado", 69000, { weekday: 6 }),
  ],
  byStatus: [breakdown("confirmed", "Confirmados", 99000)],
  byChannel: [breakdown("web", "Web", 70000), breakdown("whatsapp", "WhatsApp", 29000)],
  byRegion: [breakdown("centro", "Centro", 99000)],
  financial: {
    available: true,
    receivedCents: 95000,
    pendingCents: 4000,
    refundedCents: 1000,
    discountCents: 20000,
    deliveryFeeCents: 4000,
    cancelledCents: 9000,
    byPaymentMethod: [
      {
        method: "pix",
        label: "Pix",
        orders: 30,
        amountCents: 80000,
        refundedCents: 1000,
        netCents: 79000,
      },
    ],
  },
  stock: {
    available: true,
    products: 120,
    outOfStock: 2,
    lowStock: 5,
    unknownStock: 1,
    inventoryValueCents: 500000,
    costValueCents: 300000,
    deadStockCount: 4,
    lowStockItems: [
      {
        productId: PRODUCT_ID,
        label: "Café 500g",
        stock: 2,
        minStock: 6,
        costValueCents: 2000,
        soldQuantity: 60,
        daysWithoutSale: 0,
      },
    ],
    deadStockItems: [],
  },
  logistics: {
    deliveries: 38,
    delivered: 36,
    failed: 1,
    cancelled: 1,
    pickupOrders: 2,
    deliveryOrders: 38,
    avgDeliveryMinutes: 95,
    onTimePercent: 92.1,
    byRegion: [breakdown("centro", "Centro", 99000)],
  },
  customers: {
    total: 35,
    newCustomers: 10,
    returningCustomers: 25,
    repeatRatePercent: 71.4,
    avgOrdersPerCustomer: 1.14,
    avgTicketCents: 2829,
  },
  formulas: [
    {
      key: "net_revenue",
      label: "Receita líquida",
      formula: "receita bruta - descontos - estornos",
      description: null,
    },
  ],
  generatedAt: null,
};

const emptyReport = {
  ...fullReport,
  summary: {
    orders: 0,
    items: 0,
    quantity: 0,
    grossRevenueCents: 0,
    discountCents: 0,
    refundCents: 0,
    netRevenueCents: 0,
    deliveryFeeCents: 0,
    cancelledOrders: 0,
    cancelledRevenueCents: 0,
    costCents: null,
    grossProfitCents: null,
    marginPercent: null,
    avgTicketCents: null,
  },
  previous: null,
  byProduct: [],
  byCategory: [],
  byHour: [],
  byWeekday: [],
  byChannel: [],
  financial: {
    ...fullReport.financial,
    receivedCents: null,
    pendingCents: null,
    byPaymentMethod: [],
  },
};

function renderPanel() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <BiPanel />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  getBiReportMock.mockResolvedValue(fullReport);
  exportBiReportMock.mockReturnValue("bi-relatorio.csv");
});

describe("buildBiRequest / validateBiFilters", () => {
  it("payload strict: sem preset, vazios omitidos, slugs normalizados", () => {
    const filters = {
      ...defaultBiFilters(new Date(2026, 11, 29)),
      categorySlug: " Bebidas ",
      status: "confirmed" as const,
      channel: "delivery" as const,
    };
    expect(buildBiRequest(filters)).toEqual({
      from: "2026-12-23",
      to: "2026-12-29",
      comparePrevious: true,
      limit: 20,
      categorySlug: "bebidas",
      statuses: ["confirmed"],
      channel: "delivery",
    });
  });

  it("valida período e slug (ID de produto é texto)", () => {
    const base = defaultBiFilters(new Date(2026, 11, 29));
    expect(validateBiFilters(base)).toBeNull();
    expect(validateBiFilters({ ...base, from: "2026-12-29", to: "2026-12-23" })).toMatch(
      /período válido/,
    );
    expect(validateBiFilters({ ...base, categorySlug: "bebidas geladas" })).toMatch(/slug/);
    expect(validateBiFilters({ ...base, productId: PRODUCT_ID })).toBeNull();
  });
});

describe("BiPanel", () => {
  it("mostra loading e depois cards com comparação, gráficos, tabelas e fórmulas", async () => {
    renderPanel();
    expect(screen.getByText("Carregando relatório de BI…")).toBeInTheDocument();

    expect(await screen.findByText("Receita bruta")).toBeInTheDocument();
    expect(screen.getByText("R$ 1.200,00")).toBeInTheDocument();
    expect(screen.getByText("Pedidos confirmados")).toBeInTheDocument();
    expect(screen.getByText("40")).toBeInTheDocument();
    expect(screen.getByText(/\+25,00% vs\. período anterior/)).toBeInTheDocument();
    // Gráficos (mock expõe os rótulos das séries; normalize completa hora/semana)
    const labels = screen.getAllByTestId("bar-chart").map((c) => c.getAttribute("data-labels"));
    expect(labels).toEqual(
      expect.arrayContaining(["Café 500g,Açúcar 1kg", "Bebidas", "Web,WhatsApp"]),
    );
    expect(labels.some((l) => l?.includes("Segunda-feira") && l.includes("Sábado"))).toBe(true);
    expect(labels.some((l) => l?.includes("09h") && l.includes("18h"))).toBe(true);
    // Financeiro sem lucro líquido + cobertura + taxas indisponíveis
    expect(screen.getByText(/Não é lucro líquido/)).toBeInTheDocument();
    expect(screen.getByRole("rowheader", { name: "Cobertura de custo" })).toBeInTheDocument();
    expect(screen.getByText("Completa para os itens do recorte")).toBeInTheDocument();
    expect(screen.getByText("Indisponível neste relatório")).toBeInTheDocument();
    expect(screen.getByText("Pix")).toBeInTheDocument();
    // Estoque/logística e aviso de correlação
    expect(screen.getByText("Produtos esgotados")).toBeInTheDocument();
    expect(screen.getByText(/Correlação não é atribuição/)).toBeInTheDocument();
    // Fórmulas visíveis (do relatório + notas locais)
    expect(screen.getByText(/receita bruta - descontos - estornos/)).toBeInTheDocument();
    expect(getBiReportMock).toHaveBeenCalledWith({
      data: expect.objectContaining({ comparePrevious: true, limit: 20 }),
    });
  });

  it("estado vazio quando o relatório vem zerado", async () => {
    getBiReportMock.mockResolvedValue(emptyReport);
    renderPanel();
    expect(await screen.findByText("Sem dados no período")).toBeInTheDocument();
    expect(screen.getByText(/nada é estimado/)).toBeInTheDocument();
    expect(screen.getByText("Incompleta — margem não calculada")).toBeInTheDocument();
  });

  it("estado de erro com tentar de novo", async () => {
    getBiReportMock.mockRejectedValue(new Error("boom"));
    renderPanel();
    expect(
      await screen.findByText("Não foi possível carregar o relatório de BI"),
    ).toBeInTheDocument();
    getBiReportMock.mockResolvedValue(fullReport);
    fireEvent.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByText("Receita bruta")).toBeInTheDocument();
  });

  it("aplica filtros texto/select e preset, e valida período customizado", async () => {
    renderPanel();
    await screen.findByText("Receita bruta");

    fireEvent.change(screen.getByLabelText("Categoria (slug)"), { target: { value: "bebidas" } });
    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "confirmed" } });
    fireEvent.change(screen.getByLabelText("Canal"), { target: { value: "delivery" } });
    fireEvent.change(screen.getByLabelText("Região"), { target: { value: "Centro" } });
    fireEvent.click(screen.getByRole("button", { name: "Aplicar filtros" }));
    await waitFor(() =>
      expect(getBiReportMock).toHaveBeenCalledWith({
        data: expect.objectContaining({
          categorySlug: "bebidas",
          statuses: ["confirmed"],
          channel: "delivery",
          region: "Centro",
        }),
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "30 dias" }));
    await waitFor(() => {
      const calls = getBiReportMock.mock.calls;
      const last = calls[calls.length - 1]?.[0] as { data: { from: string; to: string } };
      const span =
        (new Date(`${last.data.to}T12:00:00`).getTime() -
          new Date(`${last.data.from}T12:00:00`).getTime()) /
        86400000;
      expect(span).toBe(29);
    });

    fireEvent.click(screen.getByRole("button", { name: "Personalizado" }));
    fireEvent.change(screen.getByLabelText("De"), { target: { value: "2026-12-20" } });
    fireEvent.change(screen.getByLabelText("Até"), { target: { value: "2026-12-10" } });
    const callsBefore = getBiReportMock.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Aplicar filtros" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/período válido/);
    expect(getBiReportMock.mock.calls.length).toBe(callsBefore);
  });

  it("drilldown em produto e categoria aplica o filtro e recarrega", async () => {
    renderPanel();
    await screen.findByText("Receita bruta");

    fireEvent.click(screen.getByRole("button", { name: "Filtrar por produto Café 500g" }));
    await waitFor(() =>
      expect(getBiReportMock).toHaveBeenCalledWith({
        data: expect.objectContaining({ productId: PRODUCT_ID }),
      }),
    );
    expect(screen.getByLabelText("Produto (ID)")).toHaveValue(PRODUCT_ID);
    expect(screen.getByText(/produto: Café 500g/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Filtrar por categoria Bebidas" }));
    await waitFor(() =>
      expect(getBiReportMock).toHaveBeenCalledWith({
        data: expect.objectContaining({ productId: PRODUCT_ID, categorySlug: "bebidas" }),
      }),
    );
    expect(screen.getByLabelText("Categoria (slug)")).toHaveValue("bebidas");
  });

  it("exporta CSV, XLS e PDF via exportBiReport com o relatório normalizado", async () => {
    renderPanel();
    await screen.findByText("Receita bruta");

    fireEvent.click(screen.getByRole("button", { name: /Exportar CSV/ }));
    expect(exportBiReportMock).toHaveBeenCalledWith(
      expect.objectContaining({ summary: expect.objectContaining({ orders: 40 }) }),
      "csv",
    );
    fireEvent.click(screen.getByRole("button", { name: /Exportar XLS/ }));
    expect(exportBiReportMock).toHaveBeenCalledWith(expect.anything(), "xls");
    fireEvent.click(screen.getByRole("button", { name: /Exportar PDF/ }));
    expect(exportBiReportMock).toHaveBeenCalledWith(expect.anything(), "pdf");
    expect(exportBiReportMock).toHaveBeenCalledTimes(3);
  });
});
