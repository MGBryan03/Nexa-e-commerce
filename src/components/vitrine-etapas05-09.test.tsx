import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Product } from "@/data/products";

const mocks = vi.hoisted(() => ({ add: vi.fn(), setDrawerOpen: vi.fn(), setQty: vi.fn() }));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, params, ...props }: Record<string, unknown>) => (
    <a href={`/produto/${(params as { slug?: string } | undefined)?.slug ?? ""}`} {...props}>
      {children as never}
    </a>
  ),
}));
vi.mock("./PantryButton", () => ({ PantryButton: () => null }));
vi.mock("./RecurrenceDialog", () => ({ RecurrenceButton: () => null }));
vi.mock("./lists-ui", () => ({ FavoriteButton: () => null, AddToListButton: () => null }));
vi.mock("./promo-ui", () => ({
  useActivePromotions: () => ({ promotions: [] }),
  promotionAppliesTo: () => false,
  describePromotion: () => "",
  validityLabel: () => undefined,
}));
vi.mock("@/lib/catalog", () => ({
  useCatalog: () => ({ byId: () => undefined }),
  useEnsureProducts: () => undefined,
}));
vi.mock("@/lib/cart", () => ({
  useCart: () => ({
    add: mocks.add,
    setDrawerOpen: mocks.setDrawerOpen,
    items: [],
    setQty: mocks.setQty,
  }),
}));

import { ProductCard } from "./ProductCard";

const product = (extra: Partial<Product>): Product => ({
  id: "1",
  name: "Leite integral",
  brand: "Marca",
  price: 10,
  unit: "un",
  category: "laticinios",
  emoji: "🥛",
  slug: "leite-integral",
  stock: 5,
  ...extra,
});

beforeEach(() => vi.clearAllMocks());

describe("ProductCard (Etapa 08)", () => {
  it("preço 'de' só aparece em oferta válida", () => {
    const { rerender } = render(<ProductCard product={product({ oldPrice: 10 })} />);
    // Só o preço vigente; sem preço "de" riscado.
    expect(screen.getAllByText(/R\$\s*10,00/)).toHaveLength(1);
    expect(screen.queryByText(/-\d+%/)).not.toBeInTheDocument();

    rerender(<ProductCard product={product({ oldPrice: 8 })} />);
    expect(screen.queryByText(/-\d+%/)).not.toBeInTheDocument();

    rerender(<ProductCard product={product({ oldPrice: 20 })} />);
    expect(screen.getByText(/R\$\s*20,00/)).toBeInTheDocument();
    expect(screen.getByText("-50%")).toBeInTheDocument();
  });

  it("estoque desconhecido é 'Estoque a confirmar'; zero é esgotado", () => {
    const { rerender } = render(<ProductCard product={product({ stock: null })} />);
    expect(screen.getByText("Estoque a confirmar")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Adicionar Leite/ })).toBeEnabled();

    rerender(<ProductCard product={product({ stock: 0 })} />);
    expect(screen.getAllByText("Esgotado").length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: /esgotado/ })).toBeDisabled();
  });

  it("variação abre janela rápida, seleciona e adiciona; Esc fecha", async () => {
    render(
      <ProductCard
        product={product({
          variants: [
            { id: "v1", name: "1 L", price: 6, stock: 3 },
            { id: "v2", name: "2 L", price: 11, stock: null },
          ],
        })}
      />,
    );
    const trigger = screen.getByRole("button", { name: /Escolher opção de Leite/ });
    fireEvent.click(trigger);
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toBeInTheDocument();
    expect(screen.getByText(/Estoque a confirmar/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: /2 L/ }));
    fireEvent.click(screen.getByRole("button", { name: /Adicionar ao carrinho/ }));
    expect(mocks.add).toHaveBeenCalledWith(
      expect.objectContaining({ id: "1" }),
      expect.objectContaining({ variantId: "v2", qty: 1 }),
    );

    fireEvent.click(trigger);
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("peso abre janela rápida com stepper de gramas", async () => {
    render(
      <ProductCard
        product={product({
          name: "Queijo minas",
          saleMode: "weight",
          pricePerKg: 40,
          weightStepGrams: 100,
          defaultGrams: 500,
          oldPrice: 99,
        })}
      />,
    );
    // oldPrice por unidade não vira preço "de" do kg.
    expect(screen.queryByText(/R\$\s*99,00/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Escolher peso de Queijo/ }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(screen.getByText("≈500 g")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Adicionar 100 g/ }));
    expect(screen.getByText("≈600 g")).toBeInTheDocument();
  });
});
