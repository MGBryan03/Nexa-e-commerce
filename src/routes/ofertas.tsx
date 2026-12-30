import { createFileRoute } from "@tanstack/react-router";
import { STORE_NAME } from "@/config/store";
import { CategoryPage } from "@/components/CategoryPage";
import { routeError } from "@/components/RouteError";
import { searchCatalogPage } from "@/lib/search.functions";
import { breadcrumbJsonLd, itemListJsonLd, jsonLdScript, seoHead } from "@/lib/seo";
import { pageSearchParams, parsePageSearch } from "./categoria.$slug";

export const Route = createFileRoute("/ofertas")({
  validateSearch: (search: Record<string, unknown>) => pageSearchParams(search),
  loaderDeps: ({ search }) => parsePageSearch(search as Record<string, unknown>),
  loader: async ({ deps }) => {
    const page = await searchCatalogPage({
      data: {
        q: "",
        cats: [],
        subcats: [],
        brands: [],
        units: [],
        offers: true,
        available: deps.semEsgotados,
        diets: [],
        sort: deps.ordem === "relevance" ? "discount" : deps.ordem,
        page: deps.pagina,
        pageSize: deps.tamanho,
      },
    });
    return {
      slug: "ofertas",
      name: "Ofertas",
      products: page.products,
      total: page.total,
      page: page.page,
      pageSize: deps.tamanho,
      sort: deps.ordem,
      view: deps.visao,
      hideOutOfStock: deps.semEsgotados,
      offersOnly: true,
    };
  },
  head: ({ loaderData: d }) => ({
    ...seoHead({
      title: `Ofertas | ${STORE_NAME}`,
      description: `Ofertas reais da ${STORE_NAME}: produtos com preço promocional e disponibilidade atualizados.`,
      path: "/ofertas",
    }),
    scripts: [
      jsonLdScript(breadcrumbJsonLd([{ name: "Início", path: "/" }, { name: "Ofertas" }])),
      ...(d
        ? [
            jsonLdScript(
              itemListJsonLd(
                "Ofertas",
                d.products
                  .filter((p) => p.slug)
                  .map((p) => ({ name: p.name, path: `/produto/${p.slug}` })),
              ),
            ),
          ]
        : []),
    ],
  }),
  component: function OfertasRoute() {
    const data = Route.useLoaderData();
    return <CategoryPage data={data} basePath="/ofertas" />;
  },
  errorComponent: routeError("ofertas", "as ofertas"),
});
