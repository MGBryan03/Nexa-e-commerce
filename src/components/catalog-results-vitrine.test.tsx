import { useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CatalogFilters } from "@/lib/catalog-search";

const mocks = vi.hoisted(() => ({
  search: vi.fn(),
  onChange: vi.fn(),
}));

vi.mock("@tanstack/react-start", () => ({
  useServerFn: (fn: unknown) => fn,
}));
vi.mock("@/lib/search.functions", () => ({
  searchCatalogPage: (args: { data: { page: number; pageSize: number } }) => mocks.search(args),
}));
vi.mock("@/lib/catalog.functions", () => ({
  getCatalogFacets: async () => ({ brands: ["Marca"], subcats: [], units: ["un"] }),
  getProductsByIds: async () => ({ products: [] }),
}));
vi.mock("@/lib/lists", () => ({
  useFavoritesLists: () => ({ favorites: [] }),
}));
vi.mock("@/lib/catalog", () => ({
  useCatalog: () => ({
    products: [],
    categories: [{ slug: "mercearia", name: "Mercearia", emoji: "🛒" }],
  }),
  registerProducts: () => undefined,
}));
vi.mock("@/components/ProductCard", () => ({
  ProductCard: ({ product }: { product: { name: string } }) => <div>{product.name}</div>,
}));

import { CatalogResults, EMPTY_FILTERS } from "./CatalogResults";

function Harness({ initial }: { initial: CatalogFilters }) {
  const [filters, setFilters] = useState(initial);
  return (
    <CatalogResults
      filters={filters}
      onChange={(f, meta) => {
        mocks.onChange(f, meta);
        setFilters(f);
      }}
      onExit={() => undefined}
    />
  );
}

function renderResults(initial: CatalogFilters = EMPTY_FILTERS) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <Harness initial={initial} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.search.mockImplementation(
    async ({ data }: { data: { page: number; pageSize: number } }) => ({
      products: Array.from({ length: data.pageSize }, (_, i) => ({
        id: `p${data.page}-${i}`,
        name: `Produto página ${data.page} item ${i + 1}`,
      })),
      total: 30,
      page: data.page,
      pageSize: data.pageSize,
      source: "fallback",
    }),
  );
});

describe("busca paginada (Etapas 06–07)", () => {
  it(
    "uma página por vez: Anterior/posição/Próxima, aria-current e foco no título",
    { timeout: 20_000 },
    async () => {
      renderResults();
      expect(await screen.findByText("Produto página 1 item 1")).toBeInTheDocument();
      expect(screen.getByText("Página 1 de 3")).toHaveAttribute("aria-current", "page");
      expect(screen.getByRole("button", { name: "Anterior" })).toBeDisabled();

      fireEvent.click(screen.getByRole("button", { name: "Próxima" }));
      expect(await screen.findByText("Produto página 2 item 1")).toBeInTheDocument();
      // Sem concatenação: itens da página 1 saíram da grade.
      expect(screen.queryByText("Produto página 1 item 1")).not.toBeInTheDocument();
      expect(screen.getByText("Página 2 de 3")).toHaveAttribute("aria-current", "page");
      expect(mocks.onChange).toHaveBeenCalledWith(
        expect.objectContaining({ page: 2, pageSize: 12 }),
        { history: "push" },
      );
      await waitFor(() =>
        expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1 })),
      );
    },
  );

  it("tamanho 24 volta à página 1 e entra na consulta", { timeout: 20_000 }, async () => {
    renderResults({ ...EMPTY_FILTERS, page: 2 });
    expect(await screen.findByText("Produto página 2 item 1")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Produtos por página"), { target: { value: "24" } });
    expect(await screen.findByText("Produto página 1 item 24")).toBeInTheDocument();
    expect(mocks.search).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ page: 1, pageSize: 24 }) }),
    );
  });

  it(
    "filtros mobile: seleção temporária, fechar reverte, Mostrar resultados aplica",
    { timeout: 20_000 },
    async () => {
      renderResults();
      expect(await screen.findByText("Produto página 1 item 1")).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: /Filtros/ }));
      const chip = await screen.findByRole("button", { name: /Mercearia/ });
      fireEvent.click(chip);
      expect(chip).toHaveAttribute("aria-pressed", "true");
      // Ainda não aplicou.
      expect(mocks.onChange).not.toHaveBeenCalledWith(
        expect.objectContaining({ cats: ["mercearia"] }),
        expect.anything(),
      );

      fireEvent.keyDown(document, { key: "Escape" });
      await waitFor(() =>
        expect(
          screen.queryByRole("button", { name: "Mostrar resultados" }),
        ).not.toBeInTheDocument(),
      );
      expect(mocks.onChange).not.toHaveBeenCalledWith(
        expect.objectContaining({ cats: ["mercearia"] }),
        expect.anything(),
      );

      fireEvent.click(screen.getByRole("button", { name: /Filtros/ }));
      const chip2 = await screen.findByRole("button", { name: /Mercearia/ });
      // Reverteu: seleção anterior não ficou marcada.
      expect(chip2).toHaveAttribute("aria-pressed", "false");
      fireEvent.click(chip2);
      fireEvent.click(screen.getByRole("button", { name: "Mostrar resultados" }));
      expect(mocks.onChange).toHaveBeenCalledWith(
        expect.objectContaining({ cats: ["mercearia"], page: 1 }),
        { history: "push" },
      );
    },
  );
});
