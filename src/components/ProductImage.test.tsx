import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { Product } from "@/data/products";
import { ProductImage } from "./ProductImage";

const base: Product = {
  id: "p1",
  name: "Banana Prata 1kg",
  brand: "Hortifruti",
  price: 8.99,
  unit: "kg",
  category: "hortifruti",
  emoji: "🍌",
};

describe("ProductImage (Fase 18)", () => {
  it("mostra somente a foto cadastrada, com lazy/sizes", () => {
    render(<ProductImage product={{ ...base, imageUrl: "https://cdn.loja.test/banana.webp" }} />);
    const img = screen.getByRole("img", { name: "Banana Prata 1kg" });
    expect(img).toHaveAttribute("src", "https://cdn.loja.test/banana.webp");
    expect(img).toHaveAttribute("loading", "lazy");
    expect(img).toHaveAttribute("sizes", "(min-width: 1024px) 220px, 45vw");
    expect(img.getAttribute("src")).not.toMatch(/loremflickr/i);
  });

  it("sem foto cadastrada usa o fallback neutro com alt 'Imagem indisponível'", () => {
    render(<ProductImage product={base} />);
    const img = screen.getByRole("img", { name: "Imagem indisponível" });
    expect(img.getAttribute("src")).toMatch(/produto-fallback/);
    expect(img.getAttribute("src")).not.toMatch(/loremflickr/i);
  });

  it("URL placeholder não é tratada como foto cadastrada", () => {
    render(<ProductImage product={{ ...base, imageUrl: "https://x.test/placeholder.png" }} />);
    expect(screen.getByRole("img", { name: "Imagem indisponível" })).toBeInTheDocument();
  });

  it("foto cadastrada quebrada cai para o fallback (sem foto automática)", () => {
    render(<ProductImage product={{ ...base, imageUrl: "https://cdn.loja.test/quebrada.webp" }} />);
    fireEvent.error(screen.getByRole("img", { name: "Banana Prata 1kg" }));
    const img = screen.getByRole("img", { name: "Imagem indisponível" });
    expect(img.getAttribute("src")).toMatch(/produto-fallback/);
    expect(img.getAttribute("src")).not.toMatch(/loremflickr/i);
  });

  it("priority carrega eager", () => {
    render(
      <ProductImage
        product={{ ...base, imageUrl: "https://cdn.loja.test/banana.webp" }}
        priority
      />,
    );
    expect(screen.getByRole("img", { name: "Banana Prata 1kg" })).toHaveAttribute(
      "loading",
      "eager",
    );
  });
});
