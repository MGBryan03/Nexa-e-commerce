import { Link } from "@tanstack/react-router";
import { STORE_NAME } from "@/config/store";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useServerFn } from "@tanstack/react-start";
import { createFileRoute } from "@tanstack/react-router";
import { Clock, ShieldCheck, Truck, Wallet } from "lucide-react";
import { Header } from "@/components/Header";
import { Footer } from "@/components/Footer";
import { ProductCard } from "@/components/ProductCard";
import { CatalogResults, EMPTY_FILTERS, type CatalogChangeMeta } from "@/components/CatalogResults";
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
import { seoHead } from "@/lib/seo";
import { buildHomeSections } from "@/lib/home-sections";
import { orderDepartments, type StorefrontSectionKey } from "@/lib/fase26-29-core";
import { usePublishedStorefront } from "@/lib/storefront-config";
import type { Product } from "@/data/products";
import { historyModeForChange } from "@/lib/fase24-25-ui-core";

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
  const { highlights, categories, categoryCounts, ready } = useCatalog();
  const urlSearch = Route.useSearch();
  const navigate = Route.useNavigate();
  const recordTerm = useServerFn(recordSearchTerm);
  const [filters, setFilters] = useState<CatalogFilters>(() => toFilters(urlSearch));
  const [browse, setBrowse] = useState(() => hasUrlFilters(toFilters(urlSearch)));
  // Último search que NÓS escrevemos na URL: distingue eco da própria escrita
  // (ignorar) de voltar/avançar ou link externo (aplicar aos filtros).
  const lastUrlKeyRef = useRef(searchKey(toFilters(urlSearch)));
  const lastRecordedRef = useRef<{ term: string; at: number } | null>(null);
  const pendingHistoryRef = useRef<"push" | "replace">("replace");
  const previousFiltersRef = useRef<CatalogFilters>(filters);
  const applyFilters = (next: CatalogFilters, meta?: CatalogChangeMeta) => {
    pendingHistoryRef.current = historyModeForChange(
      previousFiltersRef.current,
      next,
      meta?.history,
    );
    previousFiltersRef.current = next;
    setFilters(next);
  };
  const query = filters.q;
  const diets = filters.diets;
  const setQuery = (q: string) => applyFilters({ ...filters, q, page: 1 }, { history: "replace" });
  const toggle = (k: DietKey) =>
    applyFilters(
      {
        ...filters,
        page: 1,
        diets: filters.diets.includes(k)
          ? filters.diets.filter((d) => d !== k)
          : [...filters.diets, k],
      },
      { history: "push" },
    );

  // Filtros -> URL: digitação substitui a entrada (debounce); página e
  // filtro explícitos empilham, p/ Voltar percorrer 5→4→3→2→1.
  useEffect(() => {
    const key = searchKey(filters);
    if (key === lastUrlKeyRef.current) return;
    const mode = pendingHistoryRef.current;
    const write = () => {
      lastUrlKeyRef.current = key;
      void navigate({
        search: filtersToSearch(filters) as never,
        replace: mode === "replace",
        resetScroll: false,
      });
    };
    if (mode === "push") {
      write();
      return undefined;
    }
    const timer = window.setTimeout(write, 400);
    return () => window.clearTimeout(timer);
  }, [filters, navigate]);

  // URL -> filtros (voltar/avançar, link compartilhado, busca vinda de outra rota).
  useEffect(() => {
    const incoming = toFilters(urlSearch);
    const key = searchKey(incoming);
    if (key === lastUrlKeyRef.current) return;
    lastUrlKeyRef.current = key;
    previousFiltersRef.current = incoming;
    setFilters(incoming);
    setBrowse(hasUrlFilters(incoming));
  }, [urlSearch]);

  // Retorno do produto: restaura posição e foco no cartão de origem.
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem("mm-product-origin");
      if (!raw) return;
      const origin = JSON.parse(raw) as { path?: string; productId?: string; scrollY?: number };
      if (origin.path !== `${window.location.pathname}${window.location.search}`) return;
      sessionStorage.removeItem("mm-product-origin");
      const timer = window.setTimeout(() => {
        if (typeof origin.scrollY === "number") window.scrollTo({ top: origin.scrollY });
        const card = origin.productId
          ? document.querySelector<HTMLElement>(
              `[data-product-card="${CSS.escape(origin.productId)}"]`,
            )
          : null;
        card?.querySelector<HTMLElement>("a,button")?.focus({ preventScroll: true });
      }, 150);
      return () => window.clearTimeout(timer);
    } catch {
      return undefined;
    }
  }, []);

  // Submissão real da busca (Enter/termo): registra uma vez, sem duplicar por tecla.
  const submitSearch = (raw: string) => {
    const term = raw.trim();
    applyFilters({ ...filters, q: term, page: 1 }, { history: "push" });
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
  // Home curta (Etapa 05): até 3 seções dos destaques da raiz, sem
  // percorrer categorias e sem repetir SKU entre seções.
  const { config: storefront } = usePublishedStorefront();
  // Destaques escolhidos no editor abrem a fila (sem repetir SKU entre
  // seções — buildHomeSections continua dono dessa regra).
  const featuredRank = new Map(storefront.featuredProductIds.map((id, i) => [id, i]));
  const sections = buildHomeSections(
    [...highlights].sort(
      (a, b) => (featuredRank.get(a.id) ?? 1000) - (featuredRank.get(b.id) ?? 1000),
    ),
  );
  const orderedCategories = orderDepartments(categories, storefront);
  const sectionTitle = (key: StorefrontSectionKey, fallback: string) =>
    storefront.sections.find((sec) => sec.key === key)?.title || fallback;
  const openBrowse = () => {
    applyFilters({ ...filters, page: 1 }, { history: "push" });
    setBrowse(true);
  };

  const sectionNodes: Record<StorefrontSectionKey, ReactNode> = {
    hero: (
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
              Monte seu pedido pelo site e confira, no fechamento, as opções de entrega ou retirada,
              prazos e formas de pagamento disponíveis.
            </p>
            {sections.offers.length > 0 ? (
              <a
                href="#ofertas"
                className="mt-6 inline-flex rounded-lg bg-primary px-6 py-3 text-sm font-semibold text-primary-foreground transition-colors hover:bg-primary-dark"
              >
                Ver ofertas do dia
              </a>
            ) : (
              <a
                href="#departamentos"
                className="mt-6 inline-flex rounded-lg bg-primary px-6 py-3 text-sm font-semibold text-primary-foreground transition-colors hover:bg-primary-dark"
              >
                Ver departamentos
              </a>
            )}
          </div>
        </div>
      </section>
    ),
    benefits: (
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
    ),
    departments: (
      <section id="departamentos" className="mx-auto max-w-7xl scroll-mt-40 px-4 py-8">
        <div className="flex items-end justify-between gap-2">
          <h2 className="text-xl font-bold text-foreground">
            {sectionTitle("departments", "Departamentos")}
          </h2>
          <button
            type="button"
            onClick={openBrowse}
            className="text-sm font-semibold text-primary hover:underline"
          >
            Ver todos os produtos
          </button>
        </div>
        {!ready ? (
          <div className="mt-5">
            <CategorySkeleton />
          </div>
        ) : (
          // Atalhos compactos em rolagem horizontal: 40 departamentos
          // não viram 40 blocos empurrando os produtos para baixo.
          <div className="mt-4 flex gap-2 overflow-x-auto pb-2">
            {orderedCategories.map((c) => (
              <Link
                key={c.slug}
                to="/categoria/$slug"
                params={{ slug: c.slug }}
                className="flex min-h-11 shrink-0 items-center gap-2 rounded-full border border-border bg-card px-4 py-2 transition-colors hover:border-primary hover:bg-accent"
              >
                <span aria-hidden>{c.emoji}</span>
                <span className="whitespace-nowrap text-sm font-medium text-foreground">
                  {c.name}
                </span>
                {categoryCounts?.[c.slug] != null && (
                  <span className="text-[11px] text-muted-foreground">
                    {categoryCounts[c.slug]}
                  </span>
                )}
              </Link>
            ))}
          </div>
        )}
      </section>
    ),
    shortcuts: (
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
    ),
    offers: !ready ? (
      <section aria-label="Carregando produtos" className="mx-auto max-w-7xl px-4 py-8">
        <ProductGridSkeleton />
      </section>
    ) : sections.offers.length > 0 ? (
      <HomeProductSection
        id="ofertas"
        title={sectionTitle("offers", "Ofertas do dia")}
        subtitle={`Preços especiais da loja ${STORE_NAME}`}
        products={sections.offers}
        accent
        action={
          <Link to="/ofertas" className="text-sm font-semibold text-primary hover:underline">
            Ver todas as ofertas
          </Link>
        }
      />
    ) : null,
    highlights: ready ? (
      sections.highlights.length > 0 ? (
        <HomeProductSection
          id="destaques"
          title={sectionTitle("highlights", "Destaques")}
          products={sections.highlights}
          action={
            <button
              type="button"
              onClick={openBrowse}
              className="text-sm font-semibold text-primary hover:underline"
            >
              Ver todos
            </button>
          }
        />
      ) : null
    ) : null,
    news: ready ? (
      sections.news.length > 0 ? (
        <HomeProductSection
          id="novidades"
          title={sectionTitle("news", "Novidades")}
          products={sections.news}
          action={
            <button
              type="button"
              onClick={openBrowse}
              className="text-sm font-semibold text-primary hover:underline"
            >
              Ver todas
            </button>
          }
        />
      ) : null
    ) : null,
  };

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
              onClick={() => applyFilters({ ...filters, diets: [], page: 1 }, { history: "push" })}
              className="shrink-0 px-2 text-xs font-semibold text-primary underline"
            >
              Limpar filtros
            </button>
          )}
          <button
            onClick={openBrowse}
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
            onChange={applyFilters}
            onExit={() => {
              applyFilters(
                { ...EMPTY_FILTERS, pageSize: filters.pageSize, view: filters.view },
                { history: "push" },
              );
              setBrowse(false);
            }}
          />
        ) : (
          <>
            {storefront.banners
              .filter((banner) => banner.active && banner.title)
              .map((banner) => (
                <section key={banner.id} className="bg-primary text-primary-foreground">
                  <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-4 px-4 py-5">
                    <div className="min-w-0 flex-1">
                      <h2 className="text-xl font-extrabold">{banner.title}</h2>
                      {banner.subtitle && <p className="text-sm opacity-90">{banner.subtitle}</p>}
                    </div>
                    {banner.imageUrl && (
                      <img
                        src={banner.imageUrl}
                        alt=""
                        className="max-h-28 w-auto rounded-lg object-cover"
                      />
                    )}
                    {banner.href && (
                      <a
                        href={banner.href}
                        className="rounded-lg bg-background px-4 py-2 text-sm font-semibold text-foreground"
                      >
                        Ver campanha
                      </a>
                    )}
                  </div>
                </section>
              ))}
            {storefront.sections
              .filter((section) => section.visible)
              .map((section) => (
                <div key={section.key}>{sectionNodes[section.key]}</div>
              ))}
          </>
        )}
      </main>

      <Footer />
    </div>
  );
}

/**
 * Seção de produtos da home: até 8 cartões, 4 visíveis no celular e 8 no
 * desktop (o excedente é escondido via CSS, sem montar seção por categoria).
 */
function HomeProductSection({
  id,
  title,
  subtitle,
  products,
  action,
  accent = false,
}: {
  id: string;
  title: string;
  subtitle?: string;
  products: Product[];
  action: ReactNode;
  accent?: boolean;
}) {
  return (
    <section id={id} className={`scroll-mt-40 py-8 ${accent ? "bg-accent/60" : ""}`}>
      <div className="mx-auto max-w-7xl px-4">
        <div className="flex items-end justify-between gap-2">
          <h2 className={`text-xl font-bold ${accent ? "text-primary" : "text-foreground"}`}>
            {title}
          </h2>
          {action}
        </div>
        {subtitle && <p className="text-sm text-muted-foreground">{subtitle}</p>}
        <div className="mt-5 grid grid-cols-2 gap-4 sm:grid-cols-4">
          {products.slice(0, 8).map((p, i) => (
            <div key={p.id} className={i >= 4 ? "hidden lg:block" : undefined}>
              <ProductCard product={p} />
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
