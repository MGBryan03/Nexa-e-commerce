import { Link } from "@tanstack/react-router";
import { STORE_NAME } from "@/config/store";
import { useEffect, useRef, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { createFileRoute } from "@tanstack/react-router";
import { Clock, ShieldCheck, Truck, Wallet } from "lucide-react";
import { Header } from "@/components/Header";
import { Footer } from "@/components/Footer";
import { ProductCard } from "@/components/ProductCard";
import { CatalogResults, EMPTY_FILTERS } from "@/components/CatalogResults";
import { CategorySkeleton, ProductGridSkeleton } from "@/components/Skeletons";
import { dietFilters, type DietKey } from "@/data/products";
import { useCatalog } from "@/lib/catalog";
import {
  filtersToSearch,
  hasActiveFilters,
  parseCatalogSearch,
  type CatalogFilters,
} from "@/lib/catalog-search";
import { addSearchHistory } from "@/lib/search-history";
import { recordSearchTerm } from "@/lib/search.functions";
import hero from "@/assets/hero-mercado.jpg";
import { routeError } from "@/components/RouteError";
import { SectionBoundary } from "@/components/SectionBoundary";
import { seoHead } from "@/lib/seo";

export const Route = createFileRoute("/")({
  // Busca/filtros vivem na URL (compartilhável, voltar/avançar funciona).
  // parseCatalogSearch valida; filtersToSearch re-serializa só o não-padrão,
  // para a URL não ganhar cats=[]&offers=false etc. a cada navegação.
  validateSearch: (search: Record<string, unknown>) => filtersToSearch(parseCatalogSearch(search)),
  head: () =>
    seoHead({
      title: `${STORE_NAME} | Compre online`,
      description: `Compre online na loja ${STORE_NAME}: hortifruti, açougue, padaria, bebidas e mercearia. Prazos e formas de pagamento são confirmados no fechamento do pedido no site.`,
      path: "/",
    }),
  component: Index,
  errorComponent: routeError("catalogo", "o catálogo"),
});

/** Search da URL (já validado) -> filtros completos. */
function toFilters(search: unknown): CatalogFilters {
  return parseCatalogSearch(
    search && typeof search === "object" ? (search as Record<string, unknown>) : {},
  );
}

const searchKey = (f: CatalogFilters) => JSON.stringify(filtersToSearch(f));
const hasUrlFilters = (f: CatalogFilters) =>
  hasActiveFilters(f) || Object.keys(filtersToSearch(f)).length > 0;

function Index() {
  const { products, categories, categoryCounts, ready } = useCatalog();
  const urlSearch = Route.useSearch();
  const navigate = Route.useNavigate();
  const recordTerm = useServerFn(recordSearchTerm);
  const [filters, setFilters] = useState<CatalogFilters>(() => toFilters(urlSearch));
  const [browse, setBrowse] = useState(() => hasUrlFilters(toFilters(urlSearch)));
  // Último search que NÓS escrevemos na URL: distingue eco da própria escrita
  // (ignorar) de voltar/avançar ou link externo (aplicar aos filtros).
  const lastUrlKeyRef = useRef(searchKey(toFilters(urlSearch)));
  const lastRecordedRef = useRef<{ term: string; at: number } | null>(null);
  const query = filters.q;
  const diets = filters.diets;
  const setQuery = (q: string) => setFilters((f) => ({ ...f, q }));
  const toggle = (k: DietKey) =>
    setFilters((f) => ({
      ...f,
      diets: f.diets.includes(k) ? f.diets.filter((d) => d !== k) : [...f.diets, k],
    }));

  // Filtros -> URL (replace, com debounce p/ não gravar a cada tecla).
  useEffect(() => {
    const key = searchKey(filters);
    if (key === lastUrlKeyRef.current) return;
    const timer = window.setTimeout(() => {
      lastUrlKeyRef.current = key;
      void navigate({
        search: filtersToSearch(filters) as never,
        replace: true,
        resetScroll: false,
      });
    }, 400);
    return () => window.clearTimeout(timer);
  }, [filters, navigate]);

  // URL -> filtros (voltar/avançar, link compartilhado, busca vinda de outra rota).
  useEffect(() => {
    const incoming = toFilters(urlSearch);
    const key = searchKey(incoming);
    if (key === lastUrlKeyRef.current) return;
    lastUrlKeyRef.current = key;
    setFilters(incoming);
    setBrowse(hasUrlFilters(incoming));
  }, [urlSearch]);

  // Submissão real da busca (Enter/termo): registra uma vez, sem duplicar por tecla.
  const submitSearch = (raw: string) => {
    const term = raw.trim();
    setFilters((f) => ({ ...f, q: term }));
    setBrowse(term.length > 0);
    if (!term) return;
    addSearchHistory(term);
    const now = Date.now();
    const last = lastRecordedRef.current;
    if (last && last.term === term.toLowerCase() && now - last.at < 3000) return;
    lastRecordedRef.current = { term: term.toLowerCase(), at: now };
    recordTerm({ data: { term } }).catch(() => {
      /* registro de popularidade é best-effort */
    });
  };

  const showResults = browse || hasActiveFilters(filters);
  const offers = products.filter((p) => p.oldPrice);

  return (
    <div className="min-h-screen bg-background">
      <Header query={query} onQueryChange={setQuery} onSubmit={submitSearch} />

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

      <main id="conteudo" tabIndex={-1}>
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
                fetchPriority="high"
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
                    Monte seu pedido pelo site e confira, no fechamento, as opções de entrega ou
                    retirada, prazos e formas de pagamento disponíveis.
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
                    title: "Entrega ou retirada",
                    text: "Opções e prazos confirmados no fechamento",
                  },
                  {
                    icon: Wallet,
                    title: "Preços da loja",
                    text: "Valores conferidos no fechamento do pedido",
                  },
                  {
                    icon: ShieldCheck,
                    title: "Produtos selecionados",
                    text: "Confira os itens ao receber",
                  },
                  {
                    icon: Clock,
                    title: "Pedido pelo site",
                    text: "Finalize e acompanhe pelo site",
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
                    <Link
                      key={c.slug}
                      to="/categoria/$slug"
                      params={{ slug: c.slug }}
                      className="flex min-h-11 flex-col items-center gap-2 rounded-xl border border-border bg-card p-4 text-center transition-colors hover:border-primary hover:bg-accent"
                    >
                      <span className="text-3xl" aria-hidden>
                        {c.emoji}
                      </span>
                      <span className="text-xs font-medium text-foreground">{c.name}</span>
                      {categoryCounts?.[c.slug] != null && (
                        <span className="text-[11px] text-muted-foreground">
                          {categoryCounts[c.slug]} itens
                        </span>
                      )}
                    </Link>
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
                <div className="flex items-end justify-between gap-2">
                  <h2 className="text-xl font-bold text-primary">Ofertas do dia</h2>
                  <Link
                    to="/ofertas"
                    className="text-sm font-semibold text-primary hover:underline"
                  >
                    Ver todas as ofertas
                  </Link>
                </div>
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
  const { highlights, categoryCounts } = useCatalog();
  const list = highlights.filter((p) => p.category === slug);
  const total = categoryCounts?.[slug];
  if (list.length === 0) return null;
  return (
    <section id={slug} className="mx-auto max-w-7xl scroll-mt-40 px-4 py-8">
      <div className="flex items-end justify-between gap-2">
        <h2 className="text-xl font-bold text-foreground">
          <span className="mr-2" aria-hidden>
            {emoji}
          </span>
          {name}
          {total != null && (
            <span className="ml-2 text-sm font-normal text-muted-foreground">({total})</span>
          )}
        </h2>
        <Link
          to="/categoria/$slug"
          params={{ slug }}
          className="text-sm font-semibold text-primary hover:underline"
        >
          Ver todos{total != null ? ` (${total})` : ""}
        </Link>
      </div>
      <div className="mt-5 grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-5">
        {list.slice(0, 10).map((p) => (
          <ProductCard key={p.id} product={p} />
        ))}
      </div>
    </section>
  );
}
