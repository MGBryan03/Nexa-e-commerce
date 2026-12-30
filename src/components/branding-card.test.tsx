import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Product } from "@/data/products";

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
vi.mock("@/lib/catalog", () => ({
  useCatalog: () => ({ byId: () => undefined }),
  useEnsureProducts: () => undefined,
}));
vi.mock("@/lib/cart", () => ({
  useCart: () => ({ add: vi.fn(), setDrawerOpen: vi.fn(), items: [], setQty: vi.fn() }),
}));
vi.mock("./promo-ui", () => ({
  useActivePromotions: () => ({ promotions: [] }),
  promotionAppliesTo: () => false,
  describePromotion: () => "",
  validityLabel: () => undefined,
}));

import { Logo } from "./Logo";
import { ProductCard } from "./ProductCard";

const product = (extra: Partial<Product>): Product => ({
  id: "1",
  name: "Queijo minas",
  brand: "B",
  price: 40,
  unit: "kg",
  category: "c",
  emoji: "x",
  slug: "queijo-minas",
  ...extra,
});

describe("branding e card (Fase 17)", () => {
  it("logo oficial Mercado Matos", () => {
    render(<Logo />);
    expect(screen.getByAltText("Logo Mercado Matos")).toBeInTheDocument();
    expect(screen.queryByText(/Nexxa/i)).not.toBeInTheDocument();
  });

  it("card por peso mostra preço/kg e gramas estimadas", () => {
    render(
      <ProductCard
        product={product({
          saleMode: "weight",
          pricePerKg: 40,
          weightStepGrams: 100,
          defaultGrams: 500,
        })}
      />,
    );
    expect(screen.getByText(/\/kg/)).toBeInTheDocument();
    expect(screen.getByText(/a partir de 500 g/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Escolher peso/ })).toBeInTheDocument();
  });

  it("card com variações abre a janela rápida de opção (Etapa 08)", () => {
    render(
      <ProductCard
        product={product({
          variants: [
            { id: "1-250", name: "250 g", price: 14 },
            { id: "1-500", name: "500 g", price: 25 },
          ],
        })}
      />,
    );
    expect(screen.getByRole("button", { name: /Escolher opção/ })).toBeInTheDocument();
    expect(screen.getByText(/a partir de/)).toBeInTheDocument();
  });
});
