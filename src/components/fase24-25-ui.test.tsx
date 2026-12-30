import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Product } from "@/data/products";

const mocks = vi.hoisted(() => ({
  productsPage: vi.fn(async ({ data }: { data: { page: number; exportAll: boolean } }) => ({
    rows: [
      {
        id: `p${data.page}`,
        name: `Produto ${data.page}`,
        brand: "Marca",
        category_slug: "mercearia",
        price: 10,
        status: "active",
        stock_state: "available",
        available_qty: 5,
        physical_qty: 10,
        reserved_qty: 3,
        blocked_qty: 2,
        availability_min_qty: 1,
      },
    ],
    total: 30,
    page: data.page,
    pageSize: 25,
    totalPages: 2,
    truncated: false,
  })),
  importBatches: vi.fn(async () => ({
    rows: [
      {
        id: "b1",
        status: "completed",
        created_at: "2026-12-30T12:00:00Z",
        total_rows: 2,
        created_count: 1,
        updated_count: 1,
        file_name: "produtos.csv",
        ignored_columns: ["coluna_x"],
        warnings: ["estoque de produto existente ignorado"],
        errors: [],
      },
    ],
    total: 1,
    page: 1,
    pageSize: 10,
  })),
}));

vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, ...props }: { children: React.ReactNode }) => <a {...props}>{children}</a>,
  useRouter: () => ({ invalidate: vi.fn() }),
}));
vi.mock("@/lib/admin.functions", () => ({
  listAdminProductsPage: mocks.productsPage,
  listAdminVariantsPage: vi.fn(),
  listAdminOrdersPage: vi.fn(),
  importAdminProducts: vi.fn(),
  listProductImportBatches: mocks.importBatches,
}));
vi.mock("@/lib/cart", () => ({
  useCart: () => ({ items: [], add: vi.fn(), setDrawerOpen: vi.fn() }),
}));
vi.mock("@/lib/catalog", () => ({
  useCatalog: () => ({ products: [], categories: [], byId: () => undefined }),
  useEnsureProducts: () => undefined,
  useStoreBranding: () => undefined,
}));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("./lists-ui", () => ({
  FavoriteButton: () => <button type="button">Favoritar</button>,
}));

import { AdminProductsPaged } from "./admin/AdminPagedLists";
import { StoreOperationBanner } from "./CatalogNotice";
import { ProductCSVPanel } from "./ProductCSVPanel";
import { ProductQuickView } from "./ProductQuickView";

const wrap = (ui: React.ReactNode) =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      {ui}
    </QueryClientProvider>,
  );

describe("Fase 24 UI", () => {
  it("banner de pausa preserva carrinho e compras anteriores", () => {
    render(
      <StoreOperationBanner
        store={{
          id: "s",
          slug: "mercado-matos",
          name: "Mercado Matos",
          operationState: "temporarily_closed",
          ordersPausedMessage: "Alto volume de entregas.",
          pauseResponsibleName: "Equipe Matos",
        }}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Temporariamente fechada");
    expect(screen.getByRole("alert")).toHaveTextContent("continuar montando seu carrinho");
    expect(screen.getByRole("alert")).toHaveTextContent("Equipe Matos");
  });

  it("produtos paginam no servidor, mostram total/quebra e seleção entre páginas", async () => {
    const onSelected = vi.fn();
    wrap(
      <AdminProductsPaged
        categories={[{ slug: "mercearia", name: "Mercearia" }]}
        selected={[]}
        onSelectedChange={onSelected}
        onEdit={() => undefined}
      />,
    );
    expect(await screen.findByText("Produto 1")).toBeInTheDocument();
    expect(screen.getByText(/30 registro/)).toBeInTheDocument();
    expect(screen.getByText(/disp\. 5 · fís\. 10 · res\. 3 · bloq\. 2/)).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Selecionar Produto 1"));
    expect(onSelected).toHaveBeenCalledWith(["p1"]);
    fireEvent.click(screen.getByRole("button", { name: "Próxima" }));
    expect(await screen.findByText("Produto 2")).toBeInTheDocument();
    expect(mocks.productsPage).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ page: 2 }) }),
    );
  });

  it("CSV mostra histórico com colunas ignoradas e estoque descartado", async () => {
    wrap(<ProductCSVPanel products={[]} onSaved={() => undefined} />);
    expect(await screen.findByText(/Histórico de lotes/)).toBeInTheDocument();
    expect(await screen.findByText(/Colunas ignoradas: coluna_x/)).toBeInTheDocument();
    expect(screen.getByText(/estoque de produto existente ignorado/)).toBeInTheDocument();
  });
});

describe("Fase 25 quickview", () => {
  it("galeria/zoom, nutrição só cadastrada, economia, favoritar/compartilhar e botão fixo", async () => {
    const product = {
      id: "p1",
      name: "Leite Integral",
      brand: "Marca",
      category: "laticinios",
      price: 5,
      oldPrice: 7,
      unit: "un",
      emoji: "🥛",
      stock: 10,
      slug: "leite-integral",
      images: ["https://example.com/a.jpg", "https://example.com/b.jpg"],
      volumeMl: 1000,
      details: { nutrition: "Energia: 60 kcal por 100 ml (cadastro da loja)." },
    } as Product;
    wrap(<ProductQuickView product={product} open onOpenChange={() => undefined} />);
    expect(await screen.findByText(/Você economiza/)).toBeInTheDocument();
    expect(screen.getByText(/Comparação:.*\/L/)).toBeInTheDocument();
    expect(screen.getByText("Informação nutricional cadastrada")).toBeInTheDocument();
    expect(screen.getByText(/60 kcal/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Ver foto 2" }));
    fireEvent.click(screen.getByRole("button", { name: /Ampliar/ }));
    expect(screen.getByRole("button", { name: /Reduzir/ })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Favoritar" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Compartilhar/ })).toBeInTheDocument();
    const add = screen.getByRole("button", { name: /Adicionar ao carrinho/ });
    expect(add.parentElement?.className).toContain("sticky");
    await waitFor(() =>
      expect(localStorage.getItem("mercado-matos-recent-products")).toContain("p1"),
    );
  });

  it("sem nutrição cadastrada, não inventa tabela", async () => {
    const product = {
      id: "p2",
      name: "Arroz",
      brand: "Marca",
      category: "mercearia",
      price: 10,
      unit: "un",
      emoji: "🍚",
      stock: null,
    } as Product;
    wrap(<ProductQuickView product={product} open onOpenChange={() => undefined} />);
    expect(await screen.findByText("Arroz")).toBeInTheDocument();
    expect(screen.queryByText(/Informação nutricional/)).not.toBeInTheDocument();
  });
});
