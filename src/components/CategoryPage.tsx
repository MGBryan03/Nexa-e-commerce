import { useEffect } from "react";
import { Link } from "@tanstack/react-router";
import { Header } from "@/components/Header";
import { Footer } from "@/components/Footer";
import { Breadcrumbs } from "@/components/Breadcrumbs";
import { ProductCard } from "@/components/ProductCard";
import { registerProducts } from "@/lib/catalog";
import { SORTS, type SortId } from "@/lib/catalog-search";
import type { Product } from "@/data/products";
import { clampPage, totalPages } from "@/lib/pagination";

export type CategoryPageData = {
  slug: string;
  name: string;
  emoji?: string;
  products: Product[];
  total: number;
  page: number;
  pageSize: number;
  sort: SortId;
  offersOnly?: boolean;
};

/**
 * Página de categoria/ofertas (Fase 37): grade paginada no servidor,
 * renderizada no SSR (conteúdo no HTML), com breadcrumb visível,
 * ordenação e paginação por links (funciona sem JS e é rastreável).
 */
export function CategoryPage({ data, basePath }: { data: CategoryPageData; basePath: string }) {
  const pages = totalPages(data.total, data.pageSize);
  const page = clampPage(data.page, data.total, data.pageSize);
  useEffect(() => registerProducts(data.products), [data.products]);
  const href = (page: number, sort: SortId = data.sort) => {
    const params = new URLSearchParams();
    if (page > 1) params.set("pagina", String(page));
    if (sort !== "relevance") params.set("ordem", sort);
    const qs = params.toString();
    return qs ? `${basePath}?${qs}` : basePath;
  };
  return (
    <div className="min-h-screen bg-background">
      <Header />
      <Breadcrumbs
        crumbs={[
          { name: "Início", path: "/" },
          ...(data.offersOnly
            ? [{ name: data.name }]
            : [{ name: "Departamentos", path: "/#departamentos" }, { name: data.name }]),
        ]}
      />
      <main id="conteudo" tabIndex={-1} className="mx-auto max-w-7xl px-4 py-8">
        <h1 className="text-2xl font-extrabold text-foreground">
          {data.emoji ? (
            <span className="mr-2" aria-hidden>
              {data.emoji}
            </span>
          ) : null}
          {data.name}
        </h1>
        <p className="mt-1 text-sm text-muted-foreground" role="status">
          {data.total === 0
            ? "Nenhum produto nesta página no momento."
            : `${data.total} ${data.total === 1 ? "produto" : "produtos"} — página ${page} de ${pages}`}
        </p>

        <form method="get" action={basePath} className="mt-5 flex flex-wrap items-end gap-2">
          <label className="text-sm font-medium text-foreground">
            Ordenar por
            <select
              name="ordem"
              defaultValue={data.sort}
              className="ml-2 min-h-11 rounded-md border border-input bg-background px-2 text-sm text-foreground"
            >
              {SORTS.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </select>
          </label>
          <button
            type="submit"
            className="min-h-11 rounded-md bg-primary px-4 text-sm font-semibold text-primary-foreground hover:bg-primary-dark"
          >
            Aplicar
          </button>
        </form>

        {data.products.length > 0 ? (
          <div className="mt-6 grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-5">
            {data.products.map((p) => (
              <ProductCard key={p.id} product={p} />
            ))}
          </div>
        ) : (
          <p className="mt-8 text-muted-foreground">
            Volte para a{" "}
            <Link to="/" className="font-semibold text-primary hover:underline">
              página inicial
            </Link>{" "}
            e veja os departamentos.
          </p>
        )}

        {pages > 1 && (
          <nav aria-label="Paginação" className="mt-8 flex flex-wrap items-center gap-2">
            {page > 1 && (
              <a
                href={href(page - 1)}
                rel="prev"
                className="min-h-11 rounded-md border border-input px-4 py-2 text-sm font-semibold text-foreground hover:bg-accent"
              >
                ← Anterior
              </a>
            )}
            <span className="text-sm text-muted-foreground">
              Página {page} de {pages}
            </span>
            {page < pages && (
              <a
                href={href(page + 1)}
                rel="next"
                className="min-h-11 rounded-md border border-input px-4 py-2 text-sm font-semibold text-foreground hover:bg-accent"
              >
                Próxima →
              </a>
            )}
          </nav>
        )}
      </main>
      <Footer />
    </div>
  );
}
