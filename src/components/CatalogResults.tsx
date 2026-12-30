import { useEffect, useMemo, useState } from "react";
import { keepPreviousData, useInfiniteQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { SlidersHorizontal, X } from "lucide-react";
import { ProductCard } from "@/components/ProductCard";
import { ProductGridSkeleton } from "@/components/Skeletons";
import { dietFilters } from "@/data/products";
import { registerProducts, useCatalog } from "@/lib/catalog";
import { getCatalogFacets } from "@/lib/catalog.functions";
import { useQuery } from "@tanstack/react-query";
import {
  SORTS,
  didYouMean,
  filtersToSearch,
  hasActiveFilters,
  suggestTerms,
  type CatalogFilters,
  type SortId,
} from "@/lib/catalog-search";
import { searchCatalogPage } from "@/lib/search.functions";

/** Quantos produtos aparecem por vez (carregamento progressivo). */
export const PAGE_SIZE = 20;

export const EMPTY_FILTERS: CatalogFilters = {
  q: "",
  cats: [],
  subcats: [],
  brands: [],
  units: [],
  offers: false,
  available: false,
  diets: [],
  sort: "relevance",
};

const chip = (on: boolean) =>
  `rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ${
    on
      ? "border-primary bg-primary text-primary-foreground"
      : "border-border bg-background text-foreground hover:border-primary"
  }`;

const toggleIn = <T,>(list: T[], v: T) =>
  list.includes(v) ? list.filter((x) => x !== v) : [...list, v];

const sortedUnique = (values: (string | undefined)[]) =>
  [...new Set(values.filter((v): v is string => !!v?.trim()))].sort((a, b) =>
    a.localeCompare(b, "pt-BR"),
  );

/** Normaliza o retorno de didYouMean (string, lista de strings ou de {label/term}). */
function toSuggestions(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const out: string[] = [];
  for (const item of list) {
    const term =
      typeof item === "string"
        ? item
        : item && typeof item === "object"
          ? ((item as { label?: unknown; term?: unknown }).label ??
            (item as { term?: unknown }).term)
          : null;
    if (typeof term === "string" && term.trim() && !out.includes(term.trim()))
      out.push(term.trim());
  }
  return out;
}

export function CatalogResults({
  filters,
  onChange,
  onExit,
}: {
  filters: CatalogFilters;
  onChange: (f: CatalogFilters) => void;
  onExit: () => void;
}) {
  const { products, categories } = useCatalog();
  const searchPage = useServerFn(searchCatalogPage);
  const [panel, setPanel] = useState(false);
  const set = (patch: Partial<CatalogFilters>) => onChange({ ...filters, ...patch });

  // Busca paginada no servidor; trocar filtros muda a chave e volta à página 1.
  // keepPreviousData mantém a grade anterior visível enquanto a nova página chega.
  const filtersKey = useMemo(() => JSON.stringify(filtersToSearch(filters)), [filters]);
  const serverQuery = useInfiniteQuery({
    queryKey: ["catalog-search", filtersKey],
    queryFn: ({ pageParam }) => {
      // exactOptionalPropertyTypes: min/max ausentes, nunca undefined.
      const { min, max, ...rest } = filters;
      return searchPage({
        data: {
          ...rest,
          ...(min != null ? { min } : {}),
          ...(max != null ? { max } : {}),
          page: pageParam,
          pageSize: PAGE_SIZE,
        },
      });
    },
    initialPageParam: 1,
    getNextPageParam: (last) =>
      last.page * last.pageSize < last.total ? last.page + 1 : undefined,
    placeholderData: keepPreviousData,
    retry: false,
    staleTime: 30_000,
  });

  const firstPage = serverQuery.data?.pages[0];
  // Erro da busca (RPC e fallback) NÃO vira "0 resultados" nem grade local
  // disfarçada: a UI mostra a falha com botão de tentar de novo.
  const searchFailed = serverQuery.isError && !serverQuery.data;

  const serverProducts = useMemo(() => {
    const seen = new Set<string>();
    return (serverQuery.data?.pages ?? [])
      .flatMap((page) => page.products)
      .filter((p) => (seen.has(p.id) ? false : (seen.add(p.id), true)));
  }, [serverQuery.data]);

  const total = firstPage?.total ?? 0;
  const visible = serverProducts;
  const loading = serverQuery.isPending;
  const hasMore = !!serverQuery.hasNextPage;

  // Facetas vêm do servidor (Fase 37), sem carregar o catálogo inteiro;
  // enquanto carregam, usa o que já está no cache local.
  const facetsFn = useServerFn(getCatalogFacets);
  const facets = useQuery({
    queryKey: ["catalog-facets"],
    queryFn: () => facetsFn(),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const brands = facets.data?.brands ?? sortedUnique(products.map((p) => p.brand));
  const subcats =
    facets.data?.subcats ??
    sortedUnique(products.map((p) => p.subcategory ?? p.details?.subcategory));
  const units = facets.data?.units ?? sortedUnique(products.map((p) => p.unit));
  useEffect(() => registerProducts(serverProducts), [serverProducts]);
  const terms = useMemo(
    () => suggestTerms(products, categories, filters.q, 6),
    [products, categories, filters.q],
  );
  const suggestions = useMemo(
    () =>
      total === 0 && filters.q.trim()
        ? toSuggestions(didYouMean(products, categories, filters.q))
        : [],
    [total, products, categories, filters.q],
  );
  const q = filters.q.trim();
  const clearAll = () => onChange({ ...EMPTY_FILTERS, sort: filters.sort });

  // Chips dos filtros ativos, removíveis um a um.
  const activeChips: { key: string; label: string; remove: () => void }[] = [
    ...(q ? [{ key: "q", label: `Busca: “${q}”`, remove: () => set({ q: "" }) }] : []),
    ...filters.cats.map((slug) => ({
      key: `cat-${slug}`,
      label: categories.find((c) => c.slug === slug)?.name ?? slug,
      remove: () => set({ cats: filters.cats.filter((c) => c !== slug) }),
    })),
    ...filters.subcats.map((sub) => ({
      key: `sub-${sub}`,
      label: sub,
      remove: () => set({ subcats: filters.subcats.filter((s) => s !== sub) }),
    })),
    ...filters.brands.map((brand) => ({
      key: `brand-${brand}`,
      label: brand,
      remove: () => set({ brands: filters.brands.filter((b) => b !== brand) }),
    })),
    ...filters.units.map((unit) => ({
      key: `unit-${unit}`,
      label: `Unidade: ${unit}`,
      remove: () => set({ units: filters.units.filter((u) => u !== unit) }),
    })),
    ...(filters.min != null
      ? [
          {
            key: "min",
            label: `A partir de R$ ${filters.min}`,
            remove: () => set({ min: undefined }),
          },
        ]
      : []),
    ...(filters.max != null
      ? [
          {
            key: "max",
            label: `Até R$ ${filters.max}`,
            remove: () => set({ max: undefined }),
          },
        ]
      : []),
    ...(filters.offers
      ? [{ key: "offers", label: "Só ofertas", remove: () => set({ offers: false }) }]
      : []),
    ...(filters.available
      ? [
          {
            key: "available",
            label: "Só disponíveis",
            remove: () => set({ available: false }),
          },
        ]
      : []),
    ...filters.diets.map((key) => ({
      key: `diet-${key}`,
      label: dietFilters.find((d) => d.key === key)?.label ?? key,
      remove: () => set({ diets: filters.diets.filter((d) => d !== key) }),
    })),
  ];

  const panelBody = (
    <div className="space-y-5 text-sm">
      <fieldset>
        <legend className="mb-2 font-semibold text-foreground">Departamentos</legend>
        <div className="flex flex-wrap gap-2">
          {categories.map((c) => (
            <button
              key={c.slug}
              type="button"
              aria-pressed={filters.cats.includes(c.slug)}
              className={chip(filters.cats.includes(c.slug))}
              onClick={() => set({ cats: toggleIn(filters.cats, c.slug) })}
            >
              {c.emoji} {c.name}
            </button>
          ))}
        </div>
      </fieldset>
      {subcats.length > 0 && (
        <fieldset>
          <legend className="mb-2 font-semibold text-foreground">Subcategorias</legend>
          <div className="flex flex-wrap gap-2">
            {subcats.map((sub) => (
              <button
                key={sub}
                type="button"
                aria-pressed={filters.subcats.includes(sub)}
                className={chip(filters.subcats.includes(sub))}
                onClick={() => set({ subcats: toggleIn(filters.subcats, sub) })}
              >
                {sub}
              </button>
            ))}
          </div>
        </fieldset>
      )}
      <fieldset>
        <legend className="mb-2 font-semibold text-foreground">Faixa de preço (R$)</legend>
        <div className="flex items-center gap-2">
          <input
            type="number"
            min={0}
            inputMode="decimal"
            aria-label="Preço mínimo"
            placeholder="Mín."
            value={filters.min ?? ""}
            onChange={(e) =>
              set({ min: e.target.value === "" ? undefined : Number(e.target.value) })
            }
            className="w-full min-w-0 rounded-lg border border-input bg-background px-3 py-2"
          />
          <span className="text-muted-foreground">até</span>
          <input
            type="number"
            min={0}
            inputMode="decimal"
            aria-label="Preço máximo"
            placeholder="Máx."
            value={filters.max ?? ""}
            onChange={(e) =>
              set({ max: e.target.value === "" ? undefined : Number(e.target.value) })
            }
            className="w-full min-w-0 rounded-lg border border-input bg-background px-3 py-2"
          />
        </div>
      </fieldset>
      <fieldset>
        <legend className="mb-2 font-semibold text-foreground">Mostrar</legend>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            aria-pressed={filters.offers}
            className={chip(filters.offers)}
            onClick={() => set({ offers: !filters.offers })}
          >
            Só ofertas
          </button>
          <button
            type="button"
            aria-pressed={filters.available}
            className={chip(filters.available)}
            onClick={() => set({ available: !filters.available })}
          >
            Só disponíveis
          </button>
          {dietFilters.map((d) => (
            <button
              key={d.key}
              type="button"
              aria-pressed={filters.diets.includes(d.key)}
              className={chip(filters.diets.includes(d.key))}
              onClick={() => set({ diets: toggleIn(filters.diets, d.key) })}
            >
              {d.label}
            </button>
          ))}
        </div>
      </fieldset>
      {units.length > 0 && (
        <fieldset>
          <legend className="mb-2 font-semibold text-foreground">Unidade de venda</legend>
          <div className="flex flex-wrap gap-2">
            {units.map((unit) => (
              <button
                key={unit}
                type="button"
                aria-pressed={filters.units.includes(unit)}
                className={chip(filters.units.includes(unit))}
                onClick={() => set({ units: toggleIn(filters.units, unit) })}
              >
                {unit}
              </button>
            ))}
          </div>
        </fieldset>
      )}
      <fieldset>
        <legend className="mb-2 font-semibold text-foreground">Marcas</legend>
        <div className="max-h-56 space-y-1 overflow-y-auto pr-1">
          {brands.map((b) => (
            <label
              key={b}
              className="flex cursor-pointer items-center gap-2 rounded px-1 py-0.5 hover:bg-accent"
            >
              <input
                type="checkbox"
                checked={filters.brands.includes(b)}
                onChange={() => set({ brands: toggleIn(filters.brands, b) })}
                className="accent-primary"
              />
              <span>{b}</span>
            </label>
          ))}
        </div>
      </fieldset>
    </div>
  );

  return (
    <section className="mx-auto max-w-7xl px-4 py-8" aria-busy={serverQuery.isFetching}>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-foreground">
            {loading
              ? "Carregando produtos..."
              : searchFailed
                ? "Busca indisponível"
                : `${total} produto(s)`}
            {q && <> para “{q}”</>}
          </h1>
          <button
            type="button"
            onClick={onExit}
            className="mt-1 text-xs font-semibold text-primary hover:underline"
          >
            ← Voltar para a vitrine
          </button>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setPanel((v) => !v)}
            aria-expanded={panel}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-3 py-2 text-sm font-medium lg:hidden"
          >
            <SlidersHorizontal className="size-4" /> Filtros
          </button>
          <label className="flex items-center gap-2 text-sm">
            <span className="text-muted-foreground">Ordenar por</span>
            <select
              value={filters.sort}
              onChange={(e) => set({ sort: e.target.value as SortId })}
              className="rounded-lg border border-input bg-background px-3 py-2"
            >
              {SORTS.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>

      {activeChips.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-2" aria-label="Filtros ativos">
          {activeChips.map((c) => (
            <button
              key={c.key}
              type="button"
              onClick={c.remove}
              aria-label={`Remover filtro ${c.label}`}
              className="inline-flex items-center gap-1 rounded-full border border-primary bg-accent px-2.5 py-1 text-xs font-medium text-foreground hover:border-primary-dark"
            >
              {c.label} <X className="size-3.5" aria-hidden />
            </button>
          ))}
          <button
            type="button"
            onClick={clearAll}
            className="inline-flex items-center gap-1 text-xs font-semibold text-primary hover:underline"
          >
            <X className="size-3.5" /> Limpar todos
          </button>
        </div>
      )}

      <div className="mt-6 grid gap-6 lg:grid-cols-[240px_1fr]">
        <aside
          className={`${panel ? "block" : "hidden"} rounded-xl border border-border bg-card p-4 lg:block lg:self-start`}
        >
          {panelBody}
        </aside>

        <div>
          {loading ? (
            <ProductGridSkeleton count={10} />
          ) : searchFailed ? (
            <div
              role="alert"
              className="rounded-xl border border-dashed border-border bg-card p-8 text-center"
            >
              <p className="font-semibold text-foreground">
                Não conseguimos buscar os produtos agora.
              </p>
              <p className="mt-1 text-sm text-muted-foreground">
                Isso não quer dizer que não há produtos — foi uma falha de conexão/servidor.
              </p>
              <button
                type="button"
                disabled={serverQuery.isFetching}
                onClick={() => void serverQuery.refetch()}
                className="mt-5 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground hover:bg-primary-dark disabled:opacity-60"
              >
                {serverQuery.isFetching ? "Tentando…" : "Tentar de novo"}
              </button>
            </div>
          ) : total === 0 ? (
            <div className="rounded-xl border border-dashed border-border bg-card p-8 text-center">
              <p className="font-semibold text-foreground">Nenhum produto encontrado.</p>
              {suggestions.length > 0 && (
                <p className="mt-2 text-sm text-muted-foreground">
                  Você quis dizer{" "}
                  {suggestions.map((s, i) => (
                    <span key={s}>
                      {i > 0 && " ou "}
                      <button
                        type="button"
                        onClick={() => set({ q: s })}
                        className="font-semibold text-primary hover:underline"
                      >
                        “{s}”
                      </button>
                    </span>
                  ))}
                  ?
                </p>
              )}
              <p className="mt-1 text-sm text-muted-foreground">
                Tente outra palavra ou remova alguns filtros
                {terms.length > 0 ? ". Veja estas sugestões:" : "."}
              </p>
              {terms.length > 0 && (
                <div className="mt-4 flex flex-wrap justify-center gap-2">
                  {terms.map((t) => (
                    <button
                      key={`${t.kind}-${t.value}`}
                      type="button"
                      className={chip(false)}
                      onClick={() =>
                        onChange({
                          ...EMPTY_FILTERS,
                          sort: filters.sort,
                          ...(t.kind === "category" ? { cats: [t.value] } : { brands: [t.value] }),
                        })
                      }
                    >
                      {t.label}
                    </button>
                  ))}
                </div>
              )}
              {hasActiveFilters(filters) && (
                <button
                  type="button"
                  onClick={clearAll}
                  className="mt-5 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground hover:bg-primary-dark"
                >
                  Limpar busca e filtros
                </button>
              )}
            </div>
          ) : (
            <>
              <div
                className={`grid grid-cols-2 gap-4 sm:grid-cols-3 xl:grid-cols-4 ${
                  serverQuery.isFetching && !serverQuery.isFetchingNextPage ? "opacity-60" : ""
                }`}
              >
                {visible.map((p) => (
                  <ProductCard key={p.id} product={p} />
                ))}
              </div>
              {serverQuery.isError && (
                <p role="alert" className="mt-4 text-center text-sm text-destructive">
                  Falha ao carregar mais produtos.{" "}
                  <button
                    type="button"
                    className="font-semibold underline"
                    onClick={() => void serverQuery.fetchNextPage()}
                  >
                    Tentar de novo
                  </button>
                </p>
              )}
              <div className="mt-8 text-center">
                <p role="status" className="text-xs text-muted-foreground">
                  Mostrando {visible.length} de {total}
                </p>
                {hasMore && (
                  <button
                    type="button"
                    disabled={serverQuery.isFetchingNextPage}
                    aria-busy={serverQuery.isFetchingNextPage}
                    onClick={() => void serverQuery.fetchNextPage()}
                    className="mt-2 rounded-lg border border-primary px-5 py-2 text-sm font-semibold text-primary hover:bg-accent disabled:cursor-wait disabled:opacity-60"
                  >
                    {serverQuery.isFetchingNextPage ? "Carregando…" : "Carregar mais produtos"}
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
