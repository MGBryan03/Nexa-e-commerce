import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { Check, Clock, Loader2, Plus, Search, TrendingUp, X } from "lucide-react";
import { formatBRL, isAvailable, type Product } from "@/data/products";
import { useCart } from "@/lib/cart";
import { registerProducts, useCatalog } from "@/lib/catalog";
import {
  searchProducts as searchCatalog,
  suggestTerms,
  type CatalogFilters,
} from "@/lib/catalog-search";
import {
  clearSearchHistory,
  listSearchHistory,
  popularLocalSearches,
  removeSearchHistory,
} from "@/lib/search-history";
import { getPopularSearches, searchCatalogPage } from "@/lib/search.functions";

/** Mantido por compatibilidade: delega para a busca do catálogo (nome, marca e departamento). */
export { searchCatalog as searchProducts };

const DEBOUNCE_MS = 250;
const MAX_RESULTS = 6;

/** Normaliza respostas de "populares" (strings ou objetos {term}) para lista de termos. */
function toTerms(raw: unknown): string[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { terms?: unknown }).terms)
      ? ((raw as { terms: unknown[] }).terms as unknown[])
      : [];
  const out: string[] = [];
  for (const item of list) {
    const term =
      typeof item === "string"
        ? item
        : item && typeof item === "object" && typeof (item as { term?: unknown }).term === "string"
          ? (item as { term: string }).term
          : null;
    if (term?.trim() && !out.includes(term.trim())) out.push(term.trim());
  }
  return out;
}

export function SearchBox({
  value,
  onChange,
  onSubmit,
  placeholder,
  className = "",
  inputClassName = "",
}: {
  value: string;
  onChange: (v: string) => void;
  /** Enter sem item ativo / clique em termo: submete a busca (ex.: navegar p/ resultados). */
  onSubmit?: (q: string) => void;
  placeholder: string;
  className?: string;
  inputClassName?: string;
}) {
  const { add } = useCart();
  const navigate = useNavigate();
  const searchPage = useServerFn(searchCatalogPage);
  const fetchPopular = useServerFn(getPopularSearches);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [added, setAdded] = useState<string | null>(null);
  const [results, setResults] = useState<Product[]>([]);
  const [loading, setLoading] = useState(false);
  const [searchFailed, setSearchFailed] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const [history, setHistory] = useState<string[]>([]);
  const [popular, setPopular] = useState<string[]>([]);
  const wrapRef = useRef<HTMLDivElement>(null);
  const seqRef = useRef(0);
  const popularLoadedRef = useRef(false);
  const listId = useId();

  const { products, categories } = useCatalog();
  const query = value.trim();
  const searching = query.length >= 2;
  const terms = useMemo(
    () => suggestTerms(products, categories, value, 4),
    [products, categories, value],
  );
  // Painel: resultados ao digitar (>= 2 letras); histórico/populares ao focar vazio.
  const showResults = open && searching;
  const showShortcuts = open && query.length === 0 && (history.length > 0 || popular.length > 0);
  const show = showResults || showShortcuts;
  const shortcutTerms = useMemo(
    () => [
      ...history.map((term) => ({ term, kind: "history" as const })),
      ...popular
        .filter((term) => !history.includes(term))
        .map((term) => ({ term, kind: "popular" as const })),
    ],
    [history, popular],
  );

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, []);

  useEffect(() => setActive(-1), [value]);

  // Autocomplete em tempo real: debounce + sequência (resposta obsoleta é
  // descartada); falha do servidor mostra erro + retry, nunca 0 resultados.
  useEffect(() => {
    if (!searching) {
      seqRef.current += 1;
      setResults([]);
      setLoading(false);
      setSearchFailed(false);
      return;
    }
    const seq = ++seqRef.current;
    setLoading(true);
    const timer = window.setTimeout(() => {
      const filters: Omit<CatalogFilters, "min" | "max"> = {
        q: query,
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
      searchPage({ data: { ...filters, page: 1, pageSize: MAX_RESULTS } })
        .then((page) => {
          if (seqRef.current !== seq) return;
          // source "fallback" também traz página real do servidor.
          registerProducts(page.products);
          setSearchFailed(false);
          setResults(page.products.slice(0, MAX_RESULTS));
        })
        .catch(() => {
          if (seqRef.current !== seq) return;
          // Falha de busca não é "nenhum produto": mostra erro + retry.
          setResults([]);
          setSearchFailed(true);
        })
        .finally(() => {
          if (seqRef.current === seq) setLoading(false);
        });
    }, DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [query, searching, searchPage, retryNonce]);

  const loadShortcuts = () => {
    setHistory(listSearchHistory());
    if (popularLoadedRef.current) return;
    popularLoadedRef.current = true;
    fetchPopular()
      .then((raw) => {
        const terms = toTerms(raw);
        setPopular(terms.length > 0 ? terms : toTerms(popularLocalSearches()));
      })
      .catch(() => setPopular(toTerms(popularLocalSearches())));
  };

  const submit = (raw: string) => {
    const term = raw.trim();
    setOpen(false);
    setActive(-1);
    onChange(term);
    onSubmit?.(term);
  };

  const openProduct = (p: Product) => {
    if (p.slug) {
      setOpen(false);
      void navigate({ to: "/produto/$slug", params: { slug: p.slug } });
    } else {
      submit(p.name);
    }
  };

  const handleAdd = (i: number) => {
    const p = results[i];
    if (!p || !isAvailable(p)) return;
    if (add(p) === 0) return;
    setAdded(p.id);
    window.setTimeout(() => setAdded((cur) => (cur === p.id ? null : cur)), 1200);
  };

  const optionCount = showResults ? results.length : showShortcuts ? shortcutTerms.length : 0;

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      setOpen(false);
      setActive(-1);
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (!show) {
        setOpen(true);
        if (!searching) loadShortcuts();
        return;
      }
      if (optionCount === 0) return;
      e.preventDefault();
      setActive((a) =>
        e.key === "ArrowDown" ? (a + 1) % optionCount : a <= 0 ? optionCount - 1 : a - 1,
      );
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      if (showResults && active >= 0 && results[active]) openProduct(results[active]);
      else if (showShortcuts && active >= 0 && shortcutTerms[active])
        submit(shortcutTerms[active].term);
      else submit(value);
    }
  };

  const statusText = loading
    ? "Buscando produtos…"
    : showResults
      ? searchFailed
        ? "Falha na busca. Tente de novo."
        : results.length === 0
          ? `Nenhum produto encontrado para “${query}”.`
          : `${results.length} produto(s) sugerido(s).`
      : "";

  return (
    <div ref={wrapRef} className={`relative ${className}`}>
      <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
      <input
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
          setOpen(true);
        }}
        onFocus={() => {
          setOpen(true);
          if (!searching) loadShortcuts();
        }}
        onKeyDown={onKeyDown}
        placeholder={placeholder}
        aria-label={placeholder}
        type="search"
        role="combobox"
        aria-expanded={show}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-busy={loading}
        aria-activedescendant={show && active >= 0 ? `${listId}-${active}` : undefined}
        className={`w-full rounded-full bg-background pl-10 pr-10 text-sm text-foreground outline-none placeholder:text-muted-foreground ${inputClassName}`}
      />
      {loading ? (
        <Loader2
          className="absolute right-3 top-1/2 size-4 -translate-y-1/2 animate-spin text-muted-foreground"
          aria-hidden
        />
      ) : (
        value && (
          <button
            type="button"
            onClick={() => {
              onChange("");
              setOpen(true);
              loadShortcuts();
            }}
            aria-label="Limpar busca"
            className="absolute right-3 top-1/2 grid size-6 -translate-y-1/2 place-items-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <X className="size-4" />
          </button>
        )
      )}
      <span role="status" aria-live="polite" className="sr-only">
        {statusText}
      </span>
      {show && (
        <div
          aria-busy={loading}
          className="absolute left-0 right-0 top-full z-50 mt-2 overflow-hidden rounded-xl border border-border bg-card text-foreground shadow-[var(--shadow-card)]"
        >
          {showShortcuts ? (
            <div className="max-h-[70vh] overflow-y-auto py-2">
              {history.length > 0 && (
                <div className="flex items-center justify-between px-3 pb-1">
                  <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                    Buscas recentes
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      clearSearchHistory();
                      setHistory([]);
                      setActive(-1);
                    }}
                    className="text-[11px] font-semibold text-primary hover:underline"
                  >
                    Limpar histórico
                  </button>
                </div>
              )}
              <ul id={listId} role="listbox" aria-label="Buscas recentes e populares">
                {shortcutTerms.map((item, i) => (
                  <li
                    key={`${item.kind}-${item.term}`}
                    id={`${listId}-${i}`}
                    role="option"
                    aria-selected={i === active}
                    onMouseEnter={() => setActive(i)}
                    className={`flex items-center gap-2 px-3 py-2 ${i === active ? "bg-accent" : ""}`}
                  >
                    {item.kind === "history" ? (
                      <Clock className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                    ) : (
                      <TrendingUp className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                    )}
                    <button
                      type="button"
                      onClick={() => submit(item.term)}
                      className="min-w-0 flex-1 truncate text-left text-sm"
                    >
                      {item.term}
                      {item.kind === "popular" && (
                        <span className="ml-2 text-[11px] uppercase tracking-wide text-muted-foreground">
                          Popular
                        </span>
                      )}
                    </button>
                    {item.kind === "history" && (
                      <button
                        type="button"
                        aria-label={`Remover “${item.term}” do histórico`}
                        onClick={() => {
                          removeSearchHistory(item.term);
                          setHistory(listSearchHistory());
                          setActive(-1);
                        }}
                        className="grid size-6 shrink-0 place-items-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
                      >
                        <X className="size-3.5" />
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <>
              {terms.length > 0 && (
                <div className="flex flex-wrap gap-2 border-b border-border px-3 py-2.5">
                  {terms.map((t) => (
                    <button
                      key={`${t.kind}-${t.value}`}
                      type="button"
                      onClick={() => submit(t.label)}
                      className="rounded-full border border-border px-2.5 py-1 text-xs hover:border-primary"
                    >
                      {t.kind === "category" ? "Departamento" : "Marca"}: <strong>{t.label}</strong>
                    </button>
                  ))}
                </div>
              )}
              {searchFailed && !loading ? (
                <div role="alert" className="px-4 py-6 text-center text-sm">
                  <p className="text-muted-foreground">
                    Não conseguimos buscar agora — não é falta de produtos.
                  </p>
                  <button
                    type="button"
                    onClick={() => setRetryNonce((n) => n + 1)}
                    className="mt-2 font-semibold text-primary underline"
                  >
                    Tentar de novo
                  </button>
                </div>
              ) : results.length === 0 && !loading ? (
                <p className="px-4 py-6 text-center text-sm text-muted-foreground">
                  Nenhum produto encontrado para “{query}”.
                </p>
              ) : (
                <ul
                  id={listId}
                  role="listbox"
                  aria-label="Produtos sugeridos"
                  className="max-h-[70vh] divide-y divide-border overflow-y-auto"
                >
                  {results.map((p, i) => (
                    <li
                      key={p.id}
                      id={`${listId}-${i}`}
                      role="option"
                      aria-selected={i === active}
                      onMouseEnter={() => setActive(i)}
                      onClick={() => openProduct(p)}
                      className={`flex cursor-pointer items-center gap-3 px-3 py-2.5 ${i === active ? "bg-accent" : ""}`}
                    >
                      <span
                        className="grid size-12 shrink-0 place-items-center rounded-lg bg-muted text-2xl"
                        aria-hidden
                      >
                        {p.emoji}
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium">{p.name}</p>
                        <p className="truncate text-[11px] uppercase tracking-wide text-muted-foreground">
                          {p.brand}
                        </p>
                        <p className="text-sm">
                          <span className="font-bold text-primary">{formatBRL(p.price)}</span>
                          <span className="text-xs text-muted-foreground">/{p.unit}</span>
                          {p.oldPrice && (
                            <span className="ml-2 text-xs text-muted-foreground line-through">
                              {formatBRL(p.oldPrice)}
                            </span>
                          )}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleAdd(i);
                        }}
                        disabled={!isAvailable(p)}
                        className="flex shrink-0 items-center gap-1 rounded-lg bg-primary px-3 py-2 text-xs font-semibold text-primary-foreground transition-colors hover:bg-primary-dark disabled:cursor-not-allowed disabled:bg-muted disabled:text-muted-foreground"
                      >
                        {!isAvailable(p) ? (
                          "Esgotado"
                        ) : added === p.id ? (
                          <>
                            <Check className="size-4" /> Adicionado
                          </>
                        ) : (
                          <>
                            <Plus className="size-4" /> Adicionar
                          </>
                        )}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
