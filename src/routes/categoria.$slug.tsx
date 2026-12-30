import { createFileRoute, notFound } from "@tanstack/react-router";
import { STORE_NAME } from "@/config/store";
import { CategoryPage } from "@/components/CategoryPage";
import { routeError } from "@/components/RouteError";
import type { Catalog } from "@/lib/catalog.functions";
import { SORTS, type SortId } from "@/lib/catalog-search";
import { searchCatalogPage } from "@/lib/search.functions";
import { breadcrumbJsonLd, itemListJsonLd, jsonLdScript, seoHead } from "@/lib/seo";

export const CATEGORY_PAGE_SIZE = 24;

export function parsePageSearch(search: Record<string, unknown>): {
  pagina: number;
  ordem: SortId;
  tamanho: 12 | 24;
  visao: "grid" | "list";
  semEsgotados: boolean;
} {
  const pagina = Math.max(1, Math.min(1000, Math.floor(Number(search["pagina"]) || 1)));
  const ordem = SORTS.some((s) => s.id === search["ordem"])
    ? (search["ordem"] as SortId)
    : "relevance";
  return {
    pagina,
    ordem,
    tamanho: Number(search["tamanho"]) === 12 ? 12 : 24,
    visao: search["visao"] === "lista" ? "list" : "grid",
    semEsgotados: search["sem-esgotados"] === "1" || search["sem-esgotados"] === 1,
  };
}

export function pageSearchParams(search: Record<string, unknown>) {
  const d = parsePageSearch(search);
  return {
    ...(d.pagina > 1 ? { pagina: d.pagina } : {}),
    ...(d.ordem !== "relevance" ? { ordem: d.ordem } : {}),
    ...(d.tamanho === 12 ? { tamanho: 12 } : {}),
    ...(d.visao === "list" ? { visao: "lista" } : {}),
    ...(d.semEsgotados ? { "sem-esgotados": "1" } : {}),
  };
}

export const Route = createFileRoute("/categoria/$slug")({
  validateSearch: (search: Record<string, unknown>) => pageSearchParams(search),
  loaderDeps: ({ search }) => parsePageSearch(search as Record<string, unknown>),
  loader: async ({ params, deps, parentMatchPromise }) => {
    const parent = await parentMatchPromise;
    const catalog = parent?.loaderData as Catalog | undefined;
    const category = catalog?.categories.find((c) => c.slug === params.slug);
    if (catalog && !catalog.error && !category) throw notFound();
    const page = await searchCatalogPage({
      data: {
        q: "",
        cats: [params.slug],
        subcats: [],
        brands: [],
        units: [],
        offers: false,
        available: deps.semEsgotados,
        diets: [],
        sort: deps.ordem,
        page: deps.pagina,
        pageSize: deps.tamanho,
      },
    });
    return {
      slug: params.slug,
      name: category?.name ?? params.slug,
      ...(category?.emoji ? { emoji: category.emoji } : {}),
      products: page.products,
      total: page.total,
      page: page.page,
      pageSize: deps.tamanho,
      sort: deps.ordem,
      view: deps.visao,
      hideOutOfStock: deps.semEsgotados,
    };
  },
  head: ({ loaderData: d }) =>
    d
      ? {
          ...seoHead({
            title: `${d.name} | ${STORE_NAME}`,
            description: `Compre ${d.name.toLowerCase()} online na ${STORE_NAME}: preços e disponibilidade atualizados, com entrega rápida.`,
            path: `/categoria/${d.slug}`,
          }),
          scripts: [
            jsonLdScript(
              breadcrumbJsonLd([
                { name: "Início", path: "/" },
                { name: "Departamentos", path: "/#departamentos" },
                { name: d.name },
              ]),
            ),
            jsonLdScript(
              itemListJsonLd(
                d.name,
                d.products
                  .filter((p) => p.slug)
                  .map((p) => ({ name: p.name, path: `/produto/${p.slug}` })),
              ),
            ),
          ],
        }
      : seoHead({
          title: `Categoria | ${STORE_NAME}`,
          description: `Departamentos da ${STORE_NAME}.`,
          path: "/categoria",
        }),
  component: function CategoriaRoute() {
    const data = Route.useLoaderData();
    return <CategoryPage data={data} basePath={`/categoria/${data.slug}`} />;
  },
  errorComponent: routeError("categoria", "a categoria"),
  notFoundComponent: () => (
    <main id="conteudo" tabIndex={-1} className="mx-auto max-w-xl px-4 py-16 text-center">
      <h1 className="text-xl font-bold text-foreground">Departamento não encontrado</h1>
      <p className="mt-2 text-sm text-muted-foreground">
        Ele pode ter mudado de nome ou saído da loja.
      </p>
      <a
        href="/"
        className="mt-6 inline-flex min-h-11 items-center rounded-md bg-primary px-4 text-sm font-semibold text-primary-foreground"
      >
        Voltar ao início
      </a>
    </main>
  ),
});
