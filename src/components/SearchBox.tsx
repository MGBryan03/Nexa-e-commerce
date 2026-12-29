import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Check, Plus, Search, X } from "lucide-react";
import { formatBRL, isAvailable } from "@/data/products";
import { useCart } from "@/lib/cart";
import { useCatalog } from "@/lib/catalog";
import { searchProducts as searchCatalog, suggestTerms } from "@/lib/catalog-search";

/** Mantido por compatibilidade: delega para a busca do catálogo (nome, marca e departamento). */
export { searchCatalog as searchProducts };

export function SearchBox({
  value,
  onChange,
  placeholder,
  className = "",
  inputClassName = "",
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  className?: string;
  inputClassName?: string;
}) {
  const { add } = useCart();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [added, setAdded] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  const { products, categories } = useCatalog();
  const results = useMemo(
    () => (value.trim().length >= 2 ? searchCatalog(products, value, categories).slice(0, 6) : []),
    [value, products, categories],
  );
  const terms = useMemo(
    () => suggestTerms(products, categories, value, 4),
    [products, categories, value],
  );
  const show = open && value.trim().length >= 2;

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, []);

  useEffect(() => setActive(-1), [value]);

  const handleAdd = (i: number) => {
    const p = results[i];
    if (!p || !isAvailable(p)) return;
    add(p);
    setAdded(p.id);
    window.setTimeout(() => setAdded((cur) => (cur === p.id ? null : cur)), 1200);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      setOpen(false);
      return;
    }
    if (!show || results.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((a) => (a + 1) % results.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => (a <= 0 ? results.length - 1 : a - 1));
    } else if (e.key === "Enter" && active >= 0) {
      e.preventDefault();
      handleAdd(active);
    }
  };

  return (
    <div ref={wrapRef} className={`relative ${className}`}>
      <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
      <input
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onKeyDown={onKeyDown}
        placeholder={placeholder}
        role="combobox"
        aria-expanded={show}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={active >= 0 ? `${listId}-${active}` : undefined}
        className={`w-full rounded-full bg-background pl-10 pr-10 text-sm text-foreground outline-none placeholder:text-muted-foreground ${inputClassName}`}
      />
      {value && (
        <button
          type="button"
          onClick={() => {
            onChange("");
            setOpen(false);
          }}
          aria-label="Limpar busca"
          className="absolute right-3 top-1/2 grid size-6 -translate-y-1/2 place-items-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <X className="size-4" />
        </button>
      )}
      {show && (
        <div className="absolute left-0 right-0 top-full z-50 mt-2 overflow-hidden rounded-xl border border-border bg-card text-foreground shadow-[var(--shadow-card)]">
          {terms.length > 0 && (
            <div className="flex flex-wrap gap-2 border-b border-border px-3 py-2.5">
              {terms.map((t) => (
                <button
                  key={`${t.kind}-${t.value}`}
                  type="button"
                  onClick={() => onChange(t.label)}
                  className="rounded-full border border-border px-2.5 py-1 text-xs hover:border-primary"
                >
                  {t.kind === "category" ? "Departamento" : "Marca"}: <strong>{t.label}</strong>
                </button>
              ))}
            </div>
          )}
          {results.length === 0 ? (
            <p className="px-4 py-6 text-center text-sm text-muted-foreground">
              Nenhum produto encontrado para “{value}”.
            </p>
          ) : (
            <ul
              id={listId}
              role="listbox"
              className="max-h-[70vh] divide-y divide-border overflow-y-auto"
            >
              {results.map((p, i) => (
                <li
                  key={p.id}
                  id={`${listId}-${i}`}
                  role="option"
                  aria-selected={i === active}
                  onMouseEnter={() => setActive(i)}
                  className={`flex items-center gap-3 px-3 py-2.5 ${i === active ? "bg-accent" : ""}`}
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
                    onClick={() => handleAdd(i)}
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
        </div>
      )}
    </div>
  );
}
