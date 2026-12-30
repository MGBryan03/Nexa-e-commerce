import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Fase 34 (unidade 3) — UI do assistente e painel de insights.
 *
 * As server functions (`assistant.functions.ts`, unidade do servidor)
 * são mockadas: o teste prova o contrato que a UI usa —
 * `getAssistantStatus()`, `requestAssistantPlan({ data })` e
 * `getAssistantAdminInsights({ data: {} })` —, a confirmação antes do
 * carrinho com relatório de indisponíveis, o salvar lista e o painel
 * somente leitura. Nenhum caminho finaliza compra ou paga.
 */

const mocks = vi.hoisted(() => ({
  getAssistantStatus: vi.fn(),
  requestAssistantPlan: vi.fn(),
  getAssistantAdminInsights: vi.fn(),
  add: vi.fn((_product: unknown, opts?: { qty?: number }) => opts?.qty ?? 1),
  setDrawerOpen: vi.fn(),
  createList: vi.fn(),
}));

vi.mock("@/lib/assistant.functions", () => ({
  getAssistantStatus: mocks.getAssistantStatus,
  requestAssistantPlan: mocks.requestAssistantPlan,
  getAssistantAdminInsights: mocks.getAssistantAdminInsights,
}));
vi.mock("@tanstack/react-start", () => ({
  useServerFn: (fn: unknown) => fn,
}));
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => options,
  Link: ({ to, children, ...props }: { to: string; children: ReactNode }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
}));
vi.mock("@/components/Header", () => ({ Header: () => null }));
vi.mock("@/components/Footer", () => ({ Footer: () => null }));
vi.mock("@/components/RouteError", () => ({ routeError: () => () => null }));
vi.mock("@/lib/auth", () => ({ useAuth: () => ({ user: null, loading: false }) }));
vi.mock("@/lib/cart", () => ({
  useCart: () => ({ add: mocks.add, setDrawerOpen: mocks.setDrawerOpen }),
}));
vi.mock("@/lib/catalog", () => {
  const products = [
    { id: "p-arroz", name: "Arroz 5kg", brand: "Marca", unit: "pct", price: 20, stock: 9 },
    { id: "p-leite", name: "Leite 1L", brand: "Marca", unit: "un", price: 5, stock: 0 },
  ];
  return {
    useEnsureProducts: () => undefined,
    useCatalog: () => ({
      products,
      categories: [],
      byId: (id: string) => products.find((p) => p.id === id),
      ready: true,
      failed: false,
    }),
  };
});
vi.mock("@/lib/lists", () => ({
  useFavoritesLists: () => ({
    favorites: [{ productId: "p-fav" }],
    lists: [],
    createList: mocks.createList,
    loading: false,
    signedIn: false,
    error: null,
  }),
}));
vi.mock("@/lib/pantry", () => ({
  usePantry: () => ({
    entries: [{ productId: "p-despensa", qty: 1, archivedAt: null }],
    loading: false,
  }),
  usePantryOrders: () => ({
    data: [{ id: "o1", items: [{ productId: "p-historico", name: "X", price: 1, qty: 1 }] }],
  }),
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

import { AssistantInsightsPanel } from "./admin/AssistantInsightsPanel";
import {
  AssistentePage,
  normalizeAssistantPlan,
  parseAssistantListInput,
} from "@/routes/assistente";

const wrap = (node: ReactNode) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
};

const PLAN = {
  mode: "deterministic",
  providerEnabled: false,
  goal: "weekly",
  title: "Compra semanal",
  items: [
    {
      productId: "p-arroz",
      name: "Arroz 5kg",
      brand: "Marca",
      unit: "pct",
      quantity: 2,
      unitPriceCents: 2000,
      totalCents: 4000,
      reason: 'item "Arroz" da lista; está nos seus favoritos.',
      stock: 9,
      promotional: false,
    },
    {
      productId: "p-leite",
      name: "Leite 1L",
      brand: "Marca",
      unit: "un",
      quantity: 1,
      unitPriceCents: 500,
      totalCents: 500,
      reason: 'item "Leite" da lista.',
      stock: 0,
      promotional: true,
    },
  ],
  totalCents: 4500,
  budgetCents: 20000,
  withinBudget: true,
  missing: ["Queijo ou presunto"],
  warnings: ["Quantidade menor que a sugerida para respeitar o orçamento."],
  explanation: "Plano determinístico montado a partir do catálogo atual.",
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getAssistantStatus.mockResolvedValue({ mode: "deterministic", providerEnabled: false });
  mocks.requestAssistantPlan.mockResolvedValue(PLAN);
  mocks.createList.mockResolvedValue({ id: "l1", name: "Assistente — Compra semanal" });
  mocks.getAssistantAdminInsights.mockResolvedValue({
    lowStock: [
      {
        productId: "p-arroz",
        name: "Arroz 5kg",
        brand: "Marca",
        category: "Mercearia",
        stock: 2,
        priceCents: 2000,
        promotional: false,
        popularity: 12,
        reason: "estoque cadastrado baixo (2).",
      },
    ],
    outOfStock: [
      {
        productId: "p-leite",
        name: "Leite 1L",
        brand: "Marca",
        category: "Frios",
        stock: 0,
        priceCents: 500,
        promotional: true,
        popularity: null,
        reason: "estoque cadastrado zerado.",
      },
    ],
    promo: [],
    popular: [],
    suggestions: ["Avalie repor ou ocultar temporariamente 1 produto(s) ativo(s) sem estoque."],
    disclaimer:
      "Sinais determinísticos do cadastro e dos agregados informados; são hipóteses para avaliação, não certezas de demanda ou resultado.",
  });
});

describe("assistente de compras (UI)", () => {
  it("banner honesto: determinístico, IA desativada, sem finalizar/pagar", async () => {
    wrap(<AssistentePage />);
    expect(
      await screen.findByText(/Recomendações determinísticas, sem IA generativa ativa/),
    ).toBeTruthy();
    expect(screen.getByText(/Nenhum provedor de IA está habilitado/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /finalizar|pagar/i })).toBeNull();
  });

  it("exemplo semanal R$ 200 chama o servidor só com ids do toggle ligado e mostra o plano", async () => {
    wrap(<AssistentePage />);
    fireEvent.click(screen.getByRole("button", { name: "Compra semanal até R$ 200" }));

    await waitFor(() => expect(mocks.requestAssistantPlan).toHaveBeenCalledTimes(1));
    expect(mocks.requestAssistantPlan).toHaveBeenCalledWith({
      data: {
        request: { goal: "weekly", budgetReais: 200 },
        // Favoritos ligados por padrão; histórico/despensa desligados não vazam ids.
        personalization: { favoriteIds: ["p-fav"] },
      },
    });

    expect(await screen.findByRole("heading", { name: "Compra semanal" })).toBeTruthy();
    expect(screen.getByText(/dentro do orçamento/)).toBeTruthy();
    expect(screen.getByText("Arroz 5kg")).toBeTruthy();
    expect(screen.getByText("Leite 1L")).toBeTruthy();
    expect(screen.getByText("Indisponível no catálogo atual")).toBeTruthy();
    expect(screen.getByText("Queijo ou presunto")).toBeTruthy();
    expect(
      screen.getByText("Quantidade menor que a sugerida para respeitar o orçamento."),
    ).toBeTruthy();
  });

  it("carrinho só depois da confirmação, com relatório do indisponível", async () => {
    wrap(<AssistentePage />);
    fireEvent.click(screen.getByRole("button", { name: "Compra semanal até R$ 200" }));
    await screen.findByRole("heading", { name: "Compra semanal" });

    fireEvent.click(screen.getByRole("button", { name: /Adicionar selecionados ao carrinho/ }));
    expect(mocks.add).not.toHaveBeenCalled();
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    expect(screen.getByText(/Nenhum pedido é criado e nenhum pagamento é feito/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Confirmar e adicionar" }));
    expect(mocks.add).toHaveBeenCalledTimes(1);
    expect(mocks.add).toHaveBeenCalledWith(
      expect.objectContaining({ id: "p-arroz" }),
      expect.objectContaining({ qty: 2 }),
    );
    expect(await screen.findByText(/Não adicionados: Leite 1L \(esgotado/)).toBeTruthy();
  });

  it("salva lista a partir da sugestão, com faltantes como itens manuais", async () => {
    wrap(<AssistentePage />);
    fireEvent.click(screen.getByRole("button", { name: "Compra semanal até R$ 200" }));
    await screen.findByRole("heading", { name: "Compra semanal" });

    fireEvent.click(screen.getByRole("button", { name: /Salvar lista/ }));
    await waitFor(() => expect(mocks.createList).toHaveBeenCalledTimes(1));
    expect(mocks.createList).toHaveBeenCalledWith("Assistente — Compra semanal", [
      { productId: "p-arroz", quantity: 2 },
      { productId: "p-leite", quantity: 1 },
      { manualName: "Queijo ou presunto", quantity: 1 },
    ]);
    expect(await screen.findByText(/Lista “Assistente — Compra semanal” salva/)).toBeTruthy();
  });

  it("alternativas sem descrição não chama o servidor e pede o produto em falta", async () => {
    wrap(<AssistentePage />);
    fireEvent.click(screen.getByRole("button", { name: "Alternativas para um item em falta" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByText(/Descreva o produto em falta/)).toBeTruthy();
    expect(mocks.requestAssistantPlan).not.toHaveBeenCalled();
  });

  it("normalizadores aceitam resposta direta ou embrulhada e rejeitam lixo", () => {
    expect(normalizeAssistantPlan(PLAN)?.items).toHaveLength(2);
    expect(normalizeAssistantPlan({ plan: PLAN })?.title).toBe("Compra semanal");
    expect(normalizeAssistantPlan({ items: "não" })).toBeNull();
    expect(normalizeAssistantPlan(null)).toBeNull();
    expect(parseAssistantListInput("sem lactose, vegano; sem lactose")).toEqual([
      "sem lactose",
      "vegano",
    ]);
  });
});

describe("painel de insights do admin (Relatórios)", () => {
  it("mostra baixa/esgotado/promo/popular, sugestões e disclaimer, sem alterar nada", async () => {
    wrap(<AssistantInsightsPanel />);
    expect(await screen.findByText("Estoque baixo")).toBeTruthy();
    expect(mocks.getAssistantAdminInsights).toHaveBeenCalledWith({ data: {} });
    expect(screen.getByText("Esgotados")).toBeTruthy();
    expect(screen.getByText("Promoções cadastradas")).toBeTruthy();
    expect(screen.getByText("Populares nas vendas registradas")).toBeTruthy();
    expect(screen.getByText("Sem dados de vendas registrados")).toBeTruthy();
    expect(screen.getByText(/Avalie repor ou ocultar/)).toBeTruthy();
    expect(screen.getByText(/hipóteses para avaliação, não certezas/)).toBeTruthy();
    expect(screen.getByText(/não altera preço, estoque nem promoção/)).toBeTruthy();
    // Somente leitura: o único botão é atualizar.
    const buttons = screen.getAllByRole("button");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]?.textContent).toMatch(/Atualizar/);
  });
});
