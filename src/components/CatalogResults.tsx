import { useEffect, useMemo, useState } from "react";
import { SlidersHorizontal, X } from "lucide-react";
import { ProductCard } from "@/components/ProductCard";
import { ProductGridSkeleton } from "@/components/Skeletons";
import { dietFilters } from "@/data/products";
import { useCatalog } from "@/lib/catalog";
import {
  SORTS,
  applyFilters,
  hasActiveFilters,
  suggestTerms,
  type CatalogFilters,
  type SortId,
} from "@/lib/catalog-search";

/** Quantos produtos aparecem por vez (carregamento progressivo). */
export const PAGE_SIZE = 20;

export const EMPTY_FILTERS: CatalogFilters = {
  q: "",
  cats: [],
  brands: [],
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

export function CatalogResults({
  filters,
  onChange,
  onExit,
}: {
  filters: CatalogFilters;
  onChange: (f: CatalogFilters) => void;
  onExit: () => void;
}) {
  const { products, categories, ready } = useCatalog();
  const [shown, setShown] = useState(PAGE_SIZE);
  const [panel, setPanel] = useState(false);
  const set = (patch: Partial<CatalogFilters>) => onChange({ ...filters, ...patch });

  const list = useMemo(
    () => applyFilters(products, filters, categories),
    [products, filters, categories],
  );
  useEffect(() => setShown(PAGE_SIZE), [filters]);

  const brands = useMemo(
    () => [...new Set(products.map((p) => p.brand))].sort((a, b) => a.localeCompare(b, "pt-BR")),
    [products],
  );
  const terms = useMemo(
    () => suggestTerms(products, categories, filters.q, 6),
    [products, categories, filters.q],
  );
  const q = filters.q.trim();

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
    <section className="mx-auto max-w-7xl px-4 py-8">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-foreground">
            {ready ? `${list.length} produto(s)` : "Carregando produtos..."}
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

      {hasActiveFilters(filters) && (
        <button
          type="button"
          onClick={() => onChange({ ...EMPTY_FILTERS, sort: filters.sort })}
          className="mt-3 inline-flex items-center gap-1 text-xs font-semibold text-primary hover:underline"
        >
          <X className="size-3.5" /> Limpar busca e filtros
        </button>
      )}

      <div className="mt-6 grid gap-6 lg:grid-cols-[240px_1fr]">
        <aside
          className={`${panel ? "block" : "hidden"} rounded-xl border border-border bg-card p-4 lg:block lg:self-start`}
        >
          {panelBody}
        </aside>

        <div>
          {!ready ? (
            <ProductGridSkeleton count={10} />
          ) : list.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border bg-card p-8 text-center">
              <p className="font-semibold text-foreground">Nenhum produto encontrado.</p>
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
              <button
                type="button"
                onClick={() => onChange({ ...EMPTY_FILTERS, sort: filters.sort })}
                className="mt-5 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground hover:bg-primary-dark"
              >
                Limpar busca e filtros
              </button>
            </div>
          ) : (
            <>
              <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 xl:grid-cols-4">
                {list.slice(0, shown).map((p) => (
                  <ProductCard key={p.id} product={p} />
                ))}
              </div>
              {shown < list.length && (
                <div className="mt-8 text-center">
                  <p className="text-xs text-muted-foreground">
                    Mostrando {shown} de {list.length}
                  </p>
                  <button
                    type="button"
                    onClick={() => setShown((n) => n + PAGE_SIZE)}
                    className="mt-2 rounded-lg border border-primary px-5 py-2 text-sm font-semibold text-primary hover:bg-accent"
                  >
                    Carregar mais produtos
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
