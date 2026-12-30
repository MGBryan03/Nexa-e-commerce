import { useMemo, useState } from "react";
import { STORE_NAME } from "@/config/store";
import { createFileRoute, Link } from "@tanstack/react-router";
import { ChefHat, Clock, Search, Users } from "lucide-react";
import { Header } from "@/components/Header";
import { Footer } from "@/components/Footer";
import { recipeCategories, recipes } from "@/data/recipes";
import { formatBRL } from "@/data/products";
import { useCatalog, useEnsureProducts } from "@/lib/catalog";
import { Breadcrumbs } from "@/components/Breadcrumbs";
import { breadcrumbJsonLd, itemListJsonLd, jsonLdScript, seoHead } from "@/lib/seo";
import { buildRecipeLines, linesTotal } from "@/lib/recipe-core";
import { routeError } from "@/components/RouteError";

export const Route = createFileRoute("/receitas/")({
  head: () => ({
    ...seoHead({
      title: `Receitas | ${STORE_NAME}`,
      description: `Receitas práticas da loja ${STORE_NAME} com ingredientes que você coloca no carrinho em um clique.`,
      path: "/receitas",
    }),
    scripts: [
      jsonLdScript(breadcrumbJsonLd([{ name: "Início", path: "/" }, { name: "Receitas" }])),
      jsonLdScript(
        itemListJsonLd(
          "Receitas",
          recipes.map((r) => ({ name: r.name, path: `/receitas/${r.slug}` })),
        ),
      ),
    ],
  }),
  component: RecipesPage,
  errorComponent: routeError("receitas", "as receitas"),
});

const timeFilters = [
  { label: "Qualquer tempo", max: Infinity },
  { label: "Até 20 min", max: 20 },
  { label: "Até 40 min", max: 40 },
  { label: "Até 60 min", max: 60 },
];

function RecipesPage() {
  const [q, setQ] = useState("");
  const [cat, setCat] = useState<string | null>(null);
  const [time, setTime] = useState(0);
  const { byId, ready } = useCatalog();
  useEnsureProducts(recipes.flatMap((r) => r.ingredients.map((i) => i.productId)));
  const costs = useMemo(
    () => new Map(recipes.map((r) => [r.slug, linesTotal(buildRecipeLines(r, r.servings, byId))])),
    [byId],
  );

  const list = useMemo(() => {
    const n = q.trim().toLowerCase();
    return recipes.filter(
      (r) =>
        (!cat || r.category === cat) &&
        r.minutes <= (timeFilters[time]?.max ?? Infinity) &&
        (!n || `${r.name} ${r.description}`.toLowerCase().includes(n)),
    );
  }, [q, cat, time]);

  const chip = (on: boolean) =>
    `rounded-full border px-3 py-1.5 text-xs font-medium transition-[color,background-color,border-color,transform] active:scale-95 ${
      on
        ? "border-primary bg-primary text-primary-foreground"
        : "border-border bg-card hover:border-primary"
    }`;

  return (
    <div className="min-h-screen bg-background">
      <Header />
      <Breadcrumbs crumbs={[{ name: "Início", path: "/" }, { name: "Receitas" }]} />
      <main id="conteudo" tabIndex={-1} className="mx-auto max-w-7xl px-4 py-8">
        <h1 className="flex items-center gap-2 text-2xl font-bold text-foreground">
          <ChefHat className="size-6 text-primary" /> Receitas {STORE_NAME}
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Escolha uma receita e leve os ingredientes direto para o carrinho.
        </p>

        <div className="mt-6 space-y-3">
          <div className="relative max-w-md">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <label htmlFor="busca-receitas" className="sr-only">
              Buscar receitas
            </label>
            <input
              id="busca-receitas"
              type="search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Buscar receitas"
              className="h-10 w-full rounded-full border border-border bg-card pl-10 pr-4 text-sm outline-none focus:border-primary"
            />
          </div>
          <div className="flex flex-wrap gap-2">
            <button className={chip(cat === null)} onClick={() => setCat(null)}>
              Todas
            </button>
            {recipeCategories.map((c) => (
              <button
                key={c}
                className={chip(cat === c)}
                onClick={() => setCat(c)}
                aria-pressed={cat === c}
              >
                {c}
              </button>
            ))}
          </div>
          <div className="flex flex-wrap gap-2">
            {timeFilters.map((t, i) => (
              <button
                key={t.label}
                className={chip(time === i)}
                onClick={() => setTime(i)}
                aria-pressed={time === i}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>

        {list.length === 0 ? (
          <p className="mt-10 text-center text-sm text-muted-foreground">
            Nenhuma receita encontrada.
          </p>
        ) : (
          <div className="mt-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {list.map((r) => (
              <Link
                key={r.slug}
                to="/receitas/$slug"
                params={{ slug: r.slug }}
                className="group flex flex-col rounded-xl border border-border bg-card p-4 transition-shadow hover:shadow-[var(--shadow-card)]"
              >
                <div
                  className="grid aspect-video place-items-center rounded-lg bg-accent text-6xl"
                  aria-hidden
                >
                  {r.emoji}
                </div>
                <p className="mt-3 text-[11px] font-semibold uppercase tracking-wide text-primary">
                  {r.category}
                </p>
                <h2 className="font-semibold text-foreground group-hover:text-primary">{r.name}</h2>
                <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">{r.description}</p>
                <div className="mt-auto flex gap-3 pt-3 text-xs text-muted-foreground">
                  <span className="flex items-center gap-1">
                    <Clock className="size-3.5" /> {r.minutes} min
                  </span>
                  <span className="flex items-center gap-1">
                    <Users className="size-3.5" /> {r.servings} porções
                  </span>
                  <span>{r.difficulty}</span>
                </div>
                {ready && (costs.get(r.slug) ?? 0) > 0 && (
                  <p className="mt-2 text-xs text-muted-foreground">
                    Ingredientes na loja:{" "}
                    <strong className="text-primary">{formatBRL(costs.get(r.slug) ?? 0)}</strong>
                  </p>
                )}
              </Link>
            ))}
          </div>
        )}
      </main>
      <Footer />
    </div>
  );
}
