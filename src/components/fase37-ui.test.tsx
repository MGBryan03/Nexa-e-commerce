import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => (
    <a href={to}>{children}</a>
  ),
}));

import { Breadcrumbs } from "./Breadcrumbs";
import { productSrcSet } from "./ProductImage";

describe("Breadcrumbs (Fase 37)", () => {
  it("landmark rotulado, lista e aria-current na página atual", () => {
    render(
      <Breadcrumbs
        crumbs={[
          { name: "Início", path: "/" },
          { name: "Mercearia", path: "/categoria/mercearia" },
          { name: "Arroz" },
        ]}
      />,
    );
    expect(screen.getByRole("navigation", { name: "Você está aqui" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Mercearia" })).toHaveAttribute(
      "href",
      "/categoria/mercearia",
    );
    expect(screen.getByText("Arroz")).toHaveAttribute("aria-current", "page");
  });
});

describe("productSrcSet (Fase 37)", () => {
  it("só deriva do padrão real da central de mídia", () => {
    const url =
      "https://x.supabase.co/storage/v1/object/public/media/123e4567-e89b-12d3-a456-426614174000.webp";
    expect(productSrcSet(url)).toContain("-thumb.webp 320w");
    expect(productSrcSet(url)).toContain("1200w");
    expect(productSrcSet("https://cdn.exemplo/foto.webp")).toBeUndefined();
    expect(productSrcSet(undefined)).toBeUndefined();
  });
});
