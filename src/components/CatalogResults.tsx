import { useEffect, useMemo, useRef, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { SlidersHorizontal, X } from "lucide-react";
import { ProductCard } from "@/components/ProductCard";
import { ProductGridSkeleton } from "@/components/Skeletons";
import { dietFilters } from "@/data/products";
import { registerProducts, useCatalog } from "@/lib/catalog";
import { getCatalogFacets } from "@/lib/catalog.functions";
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
import { totalPages } from "@/lib/pagination";
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from "@/components/ui/drawer";

/** Tamanho padrão da página de busca (Etapa 06: 12, com opção de 24). */
export const PAGE_SIZE = 12;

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
  page: 1,
  pageSize: 12,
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
  const [panelOpen, setPanelOpen] = useState(false);
  // Seleção temporária do bottom-sheet mobile: só vira filtro aplicado em
  // "Mostrar resultados"; fechar (X/overlay/Esc) descarta e reverte.
  const [draft, setDraft] = useState<CatalogFilters | null>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const focusTitleRef = useRef(false);
  // Trocar filtro/ordenação/tamanho volta à página 1; só a paginação
  // explícita (patch com page) mantém/avança a página.
  const set = (patch: Partial<CatalogFilters>) =>
    onChange({ ...filters, ...patch, page: patch.page ?? 1 });

  // Uma página por vez (Etapa 06): página e tamanho vivem nos filtros
  // (URL) e na queryKey — nada de concatenar páginas anteriores.
  // keepPreviousData mantém a grade anterior enquanto a nova página chega.
  const filtersKey = useMemo(() => JSON.stringify(filtersToSearch(filters)), [filters]);
  const serverQuery = useQuery({
    queryKey: ["catalog-search", filtersKey, filters.page, filters.pageSize],
    queryFn: () => {
      // exactOptionalPropertyTypes: min/max ausentes, nunca undefined.
      const { min, max, ...rest } = filters;
      return searchPage({
        data: {
          ...rest,
          ...(min != null ? { min } : {}),
          ...(max != null ? { max } : {}),
          page: filters.page,
          pageSize: filters.pageSize,
        },
      });
    },
    placeholderData: keepPreviousData,
    retry: false,
    staleTime: 30_000,
  });

  // Erro da busca (RPC e fallback) NÃO vira "0 resultados" nem grade local
  // disfarçada: a UI mostra a falha com botão de tentar de novo.
  const searchFailed = serverQuery.isError && !serverQuery.data;
  const serverProducts = useMemo(() => serverQuery.data?.products ?? [], [serverQuery.data]);
  const total = serverQuery.data?.total ?? 0;
  const visible = serverProducts;
  const loading = serverQuery.isPending;
  const pages = totalPages(total, filters.pageSize);
  const currentPage = Math.min(filters.page, pages);

  // Página pedida além do total: o servidor devolve a última válida e a
  // URL é corrigida para ela (sem loop: só quando difere da pedida).
  const effectivePage = serverQuery.data?.page;
  useEffect(() => {
    if (effectivePage != null && effectivePage !== filters.page && !serverQuery.isFetching)
      onChange({ ...filters, page: effectivePage });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectivePage, serverQuery.isFetching]);

  // Ao trocar de página, o foco vai para o título da lista.
  useEffect(() => {
    if (focusTitleRef.current && !serverQuery.isFetching && serverQuery.data) {
      focusTitleRef.current = false;
      titleRef.current?.focus();
    }
  }, [serverQuery.isFetching, serverQuery.data]);

  const goToPage = (page: number) => {
    focusTitleRef.current = true;
    set({ page: Math.min(Math.max(1, page), pages) });
  };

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
  const clearAll = () =>
    onChange({ ...EMPTY_FILTERS, sort: filters.sort, pageSize: filters.pageSize });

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

  const renderPanel = (values: CatalogFilters, apply: (patch: Partial<CatalogFilters>) => void) => (
    <div className="space-y-5 text-sm">
      <fieldset>
        <legend className="mb-2 font-semibold text-foreground">Departamentos</legend>
        <div className="flex flex-wrap gap-2">
          {categories.map((c) => (
            <button
              key={c.slug}
              type="button"
              aria-pressed={values.cats.includes(c.slug)}
              className={chip(values.cats.includes(c.slug))}
              onClick={() => apply({ cats: toggleIn(values.cats, c.slug) })}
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
                aria-pressed={values.subcats.includes(sub)}
                className={chip(values.subcats.includes(sub))}
                onClick={() => apply({ subcats: toggleIn(values.subcats, sub) })}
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
            value={values.min ?? ""}
            onChange={(e) =>
              apply({ min: e.target.value === "" ? undefined : Number(e.target.value) })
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
            value={values.max ?? ""}
            onChange={(e) =>
              apply({ max: e.target.value === "" ? undefined : Number(e.target.value) })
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
            aria-pressed={values.offers}
            className={chip(values.offers)}
            onClick={() => apply({ offers: !values.offers })}
          >
            Só ofertas
          </button>
          <button
            type="button"
            aria-pressed={values.available}
            className={chip(values.available)}
            onClick={() => apply({ available: !values.available })}
          >
            Só disponíveis
          </button>
          {dietFilters.map((d) => (
            <button
              key={d.key}
              type="button"
              aria-pressed={values.diets.includes(d.key)}
              className={chip(values.diets.includes(d.key))}
              onClick={() => apply({ diets: toggleIn(values.diets, d.key) })}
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
                aria-pressed={values.units.includes(unit)}
                className={chip(values.units.includes(unit))}
                onClick={() => apply({ units: toggleIn(values.units, unit) })}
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
                checked={values.brands.includes(b)}
                onChange={() => apply({ brands: toggleIn(values.brands, b) })}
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
          <h1
            ref={titleRef}
            tabIndex={-1}
            className="text-xl font-bold text-foreground focus:outline-none"
          >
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
            onClick={() => {
              setDraft(filters);
              setPanelOpen(true);
            }}
            aria-haspopup="dialog"
            aria-expanded={panelOpen}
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
          <label className="flex items-center gap-2 text-sm">
            <span className="text-muted-foreground">Por página</span>
            <select
              aria-label="Produtos por página"
              value={filters.pageSize}
              onChange={(e) => set({ pageSize: Number(e.target.value) === 24 ? 24 : 12 })}
              className="rounded-lg border border-input bg-background px-3 py-2"
            >
              <option value={12}>12</option>
              <option value={24}>24</option>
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
        <aside className="hidden rounded-xl border border-border bg-card p-4 lg:block lg:self-start">
          {renderPanel(filters, set)}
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
                          pageSize: filters.pageSize,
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
                  serverQuery.isFetching ? "opacity-60" : ""
                }`}
              >
                {visible.map((p) => (
                  <ProductCard key={p.id} product={p} />
                ))}
              </div>
              {serverQuery.isError && (
                <p role="alert" className="mt-4 text-center text-sm text-destructive">
                  Falha ao carregar esta página.{" "}
                  <button
                    type="button"
                    className="font-semibold underline"
                    onClick={() => void serverQuery.refetch()}
                  >
                    Tentar de novo
                  </button>
                </p>
              )}
              <nav
                aria-label="Paginação dos resultados"
                className="mt-8 flex flex-wrap items-center justify-center gap-3"
              >
                <button
                  type="button"
                  disabled={currentPage <= 1 || serverQuery.isFetching}
                  onClick={() => goToPage(currentPage - 1)}
                  className="min-h-11 rounded-lg border border-primary px-4 py-2 text-sm font-semibold text-primary hover:bg-accent disabled:cursor-not-allowed disabled:opacity-40"
                >
                  Anterior
                </button>
                <span aria-current="page" className="text-sm font-medium text-foreground">
                  Página {currentPage} de {pages}
                </span>
                <button
                  type="button"
                  disabled={currentPage >= pages || serverQuery.isFetching}
                  onClick={() => goToPage(currentPage + 1)}
                  className="min-h-11 rounded-lg border border-primary px-4 py-2 text-sm font-semibold text-primary hover:bg-accent disabled:cursor-not-allowed disabled:opacity-40"
                >
                  Próxima
                </button>
                <p role="status" className="w-full text-center text-xs text-muted-foreground">
                  Mostrando{" "}
                  {visible.length
                    ? `${(currentPage - 1) * filters.pageSize + 1}–${(currentPage - 1) * filters.pageSize + visible.length}`
                    : 0}{" "}
                  de {total}
                </p>
              </nav>
            </>
          )}
        </div>
      </div>

      {/* Filtros no celular: bottom-sheet com seleção temporária. */}
      <Drawer
        open={panelOpen}
        onOpenChange={(open) => {
          setPanelOpen(open);
          if (!open) setDraft(null); // fechar sem aplicar reverte a seleção
        }}
      >
        <DrawerContent className="max-h-[88dvh] lg:hidden">
          <DrawerHeader className="text-left">
            <DrawerTitle>Filtros</DrawerTitle>
            <DrawerDescription>
              Ajuste e toque em “Mostrar resultados”. Fechar sem aplicar mantém os filtros atuais.
            </DrawerDescription>
          </DrawerHeader>
          <div className="overflow-y-auto px-4 pb-2">
            {draft &&
              renderPanel(draft, (patch) => setDraft((d) => (d ? { ...d, ...patch, page: 1 } : d)))}
          </div>
          <DrawerFooter className="flex-row gap-2 border-t border-border">
            <button
              type="button"
              onClick={() =>
                setDraft((d) =>
                  d ? { ...EMPTY_FILTERS, q: d.q, sort: d.sort, pageSize: d.pageSize } : d,
                )
              }
              className="min-h-11 flex-1 rounded-lg border border-border px-4 py-2 text-sm font-semibold text-foreground hover:bg-accent"
            >
              Limpar
            </button>
            <button
              type="button"
              onClick={() => {
                if (draft) onChange({ ...draft, page: 1 });
                setPanelOpen(false);
                setDraft(null);
              }}
              className="min-h-11 flex-1 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground hover:bg-primary-dark"
            >
              Mostrar resultados
            </button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>
    </section>
  );
}
