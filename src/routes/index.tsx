import { Link } from "@tanstack/react-router";
import { STORE_NAME } from "@/config/store";
import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { Clock, ShieldCheck, Truck, Wallet } from "lucide-react";
import { Header } from "@/components/Header";
import { Footer } from "@/components/Footer";
import { ProductCard } from "@/components/ProductCard";
import { CatalogResults, EMPTY_FILTERS } from "@/components/CatalogResults";
import { CategorySkeleton, ProductGridSkeleton } from "@/components/Skeletons";
import { dietFilters, type DietKey } from "@/data/products";
import { useCatalog } from "@/lib/catalog";
import { hasActiveFilters, type CatalogFilters } from "@/lib/catalog-search";
import hero from "@/assets/hero-mercado.jpg";
import { routeError } from "@/components/RouteError";
import { SectionBoundary } from "@/components/SectionBoundary";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: `${STORE_NAME} | Compre online com entrega rápida` },
      {
        name: "description",
        content: `Compre online na loja ${STORE_NAME}: hortifruti, açougue, padaria, bebidas e mercearia com ofertas especiais e entrega rápida.`,
      },
      { property: "og:title", content: `${STORE_NAME} | Compre online com entrega rápida` },
      {
        property: "og:description",
        content: `Encontre tudo o que você precisa na loja ${STORE_NAME}. Suas compras de forma rápida e prática.`,
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
      { property: "og:url", content: "/" },
    ],
    links: [{ rel: "canonical", href: "/" }],
  }),
  component: Index,
  errorComponent: routeError("catalogo", "o catálogo"),
});

function Index() {
  const { products, categories, ready } = useCatalog();
  const [filters, setFilters] = useState<CatalogFilters>(EMPTY_FILTERS);
  const [browse, setBrowse] = useState(false);
  const query = filters.q;
  const diets = filters.diets;
  const setQuery = (q: string) => setFilters((f) => ({ ...f, q }));
  const toggle = (k: DietKey) =>
    setFilters((f) => ({
      ...f,
      diets: f.diets.includes(k) ? f.diets.filter((d) => d !== k) : [...f.diets, k],
    }));

  const showResults = browse || hasActiveFilters(filters);
  const offers = products.filter((p) => p.oldPrice);

  return (
    <div className="min-h-screen bg-background">
      <Header query={query} onQueryChange={setQuery} />

      <div className="border-b border-border bg-card">
        <div className="mx-auto flex max-w-7xl items-center gap-2 overflow-x-auto px-4 py-3">
          <span className="shrink-0 text-xs font-semibold text-muted-foreground">
            Estilo de vida:
          </span>
          {dietFilters.map((f) => {
            const on = diets.includes(f.key);
            return (
              <button
                key={f.key}
                onClick={() => toggle(f.key)}
                aria-pressed={on}
                className={`shrink-0 rounded-full border px-3 py-1.5 text-xs font-medium transition-[color,background-color,border-color,transform] active:scale-95 ${
                  on
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border bg-background text-foreground hover:border-primary"
                }`}
              >
                {f.label}
              </button>
            );
          })}
          {diets.length > 0 && (
            <button
              onClick={() => setFilters((f) => ({ ...f, diets: [] }))}
              className="shrink-0 px-2 text-xs font-semibold text-primary underline"
            >
              Limpar filtros
            </button>
          )}
          <button
            onClick={() => setBrowse(true)}
            className="ml-auto shrink-0 rounded-full border border-primary px-3 py-1.5 text-xs font-semibold text-primary hover:bg-accent"
          >
            Ver todos os produtos e filtros
          </button>
        </div>
      </div>

      <main>
        {showResults ? (
          <CatalogResults
            filters={filters}
            onChange={setFilters}
            onExit={() => {
              setFilters(EMPTY_FILTERS);
              setBrowse(false);
            }}
          />
        ) : (
          <>
            <section className="relative overflow-hidden bg-ink">
              <img
                src={hero}
                alt={`Cliente fazendo compras na loja ${STORE_NAME}`}
                width={1600}
                height={912}
                className="absolute inset-0 size-full object-cover opacity-60"
              />
              <div className="relative mx-auto max-w-7xl px-4 py-10 sm:py-24">
                <div className="max-w-xl rounded-2xl bg-ink/80 p-5 sm:p-7 backdrop-blur-sm">
                  <span className="inline-block rounded-full bg-primary px-3 py-1 text-xs font-bold uppercase tracking-wide text-primary-foreground">
                    Ofertas especiais da loja {STORE_NAME}
                  </span>
                  <h1 className="mt-4 text-3xl font-extrabold leading-tight text-ink-foreground sm:text-5xl">
                    Compre online na loja {STORE_NAME}
                  </h1>
                  <p className="mt-3 text-base text-ink-foreground/80">
                    Suas compras de forma rápida e prática. Encontre tudo o que você precisa e
                    receba em casa no mesmo dia.
                  </p>
                  <a
                    href="#ofertas"
                    className="mt-6 inline-flex rounded-lg bg-primary px-6 py-3 text-sm font-semibold text-primary-foreground transition-colors hover:bg-primary-dark"
                  >
                    Ver ofertas do dia
                  </a>
                </div>
              </div>
            </section>

            <section className="border-b border-border bg-card">
              <div className="mx-auto grid max-w-7xl grid-cols-2 gap-4 px-4 py-6 lg:grid-cols-4">
                {[
                  {
                    icon: Truck,
                    title: "Entrega rápida",
                    text: "Receba no mesmo dia na sua região",
                  },
                  { icon: Wallet, title: "Preço justo", text: "Economia todos os dias" },
                  {
                    icon: ShieldCheck,
                    title: "Produtos selecionados",
                    text: "Qualidade garantida",
                  },
                  {
                    icon: Clock,
                    title: "Pedido pelo WhatsApp",
                    text: "Simples, rápido e sem complicação",
                  },
                ].map((f) => (
                  <div key={f.title} className="flex items-start gap-3">
                    <f.icon className="mt-0.5 size-6 shrink-0 text-primary" />
                    <div>
                      <p className="text-sm font-semibold text-foreground">{f.title}</p>
                      <p className="text-xs text-muted-foreground">{f.text}</p>
                    </div>
                  </div>
                ))}
              </div>
            </section>

            <section id="departamentos" className="mx-auto max-w-7xl scroll-mt-40 px-4 py-10">
              <h2 className="text-xl font-bold text-foreground">Departamentos</h2>
              {!ready ? (
                <div className="mt-5">
                  <CategorySkeleton />
                </div>
              ) : (
                <div className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-5 xl:grid-cols-10">
                  {categories.map((c) => (
                    <button
                      type="button"
                      key={c.slug}
                      onClick={() => setFilters({ ...EMPTY_FILTERS, cats: [c.slug] })}
                      className="flex flex-col items-center gap-2 rounded-xl border border-border bg-card p-4 text-center transition-colors hover:border-primary hover:bg-accent"
                    >
                      <span className="text-3xl" aria-hidden>
                        {c.emoji}
                      </span>
                      <span className="text-xs font-medium text-foreground">{c.name}</span>
                    </button>
                  ))}
                </div>
              )}
            </section>

            <section
              aria-label="Atalhos"
              className="mx-auto grid max-w-7xl gap-3 px-4 pb-10 sm:grid-cols-2"
            >
              <Link
                to="/receitas"
                className="flex min-h-11 items-center justify-between rounded-xl border border-border bg-card p-4 transition-colors hover:border-primary"
              >
                <span>
                  <span className="block text-sm font-bold text-foreground">Receitas</span>
                  <span className="block text-xs text-muted-foreground">
                    Ingredientes direto para o carrinho
                  </span>
                </span>
                <span aria-hidden className="text-primary">
                  →
                </span>
              </Link>
              <Link
                to="/minha-despensa"
                className="flex min-h-11 items-center justify-between rounded-xl border border-border bg-card p-4 transition-colors hover:border-primary"
              >
                <span>
                  <span className="block text-sm font-bold text-foreground">Minha Despensa</span>
                  <span className="block text-xs text-muted-foreground">
                    Seus itens de sempre em um lugar
                  </span>
                </span>
                <span aria-hidden className="text-primary">
                  →
                </span>
              </Link>
            </section>

            <section id="ofertas" className="scroll-mt-40 bg-accent/60 py-10">
              <div className="mx-auto max-w-7xl px-4">
                <h2 className="text-xl font-bold text-primary">Ofertas do dia</h2>
                <p className="text-sm text-muted-foreground">
                  Preços especiais da loja {STORE_NAME}
                </p>
                {!ready ? (
                  <div className="mt-5">
                    <ProductGridSkeleton />
                  </div>
                ) : (
                  <div className="mt-5 grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-5">
                    {[...offers]
                      .sort((a, b) => b.oldPrice! - b.price - (a.oldPrice! - a.price))
                      .slice(0, 10)
                      .map((p) => (
                        <ProductCard key={p.id} product={p} />
                      ))}
                  </div>
                )}
              </div>
            </section>

            {categories.map((c) => (
              <SectionBoundary
                key={c.slug}
                area={`catalogo_${c.slug}`}
                label={`os produtos de ${c.name}`}
              >
                <CategorySection slug={c.slug} name={c.name} emoji={c.emoji} />
              </SectionBoundary>
            ))}
          </>
        )}
      </main>

      <Footer />
    </div>
  );
}

function CategorySection({ slug, name, emoji }: { slug: string; name: string; emoji: string }) {
  const [all, setAll] = useState(false);
  const { products } = useCatalog();
  const list = products.filter((p) => p.category === slug);
  if (list.length === 0) return null;
  return (
    <section id={slug} className="mx-auto max-w-7xl scroll-mt-40 px-4 py-8">
      <div className="flex items-end justify-between gap-2">
        <h2 className="text-xl font-bold text-foreground">
          <span className="mr-2" aria-hidden>
            {emoji}
          </span>
          {name}
          <span className="ml-2 text-sm font-normal text-muted-foreground">({list.length})</span>
        </h2>
        {list.length > 10 && (
          <button
            onClick={() => setAll((v) => !v)}
            className="text-sm font-semibold text-primary hover:underline"
          >
            {all ? "Ver menos" : `Ver todos (${list.length})`}
          </button>
        )}
      </div>
      <div className="mt-5 grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-5">
        {(all ? list : list.slice(0, 10)).map((p) => (
          <ProductCard key={p.id} product={p} />
        ))}
      </div>
    </section>
  );
}
