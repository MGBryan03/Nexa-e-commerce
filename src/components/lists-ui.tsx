import { useEffect, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { Check, Heart, ListPlus, Plus } from "lucide-react";
import { toast } from "sonner";
import type { Product } from "@/data/products";
import { useFavoritesLists } from "@/lib/lists";

/**
 * Fase 30 — botões de favoritos/listas reutilizados no card, na página do
 * produto e nas páginas /favoritos e /listas. Toda a persistência é do hook
 * `useFavoritesLists` (`@/lib/lists`); aqui é só UI.
 */

type ListsApi = ReturnType<typeof useFavoritesLists>;

/** Executa uma ação do hook (síncrona ou Promise) com erro honesto em toast. */
export async function runListAction(
  fn: () => unknown,
  opts: { success?: string | undefined; error?: string | undefined } = {},
): Promise<boolean> {
  try {
    await fn();
    if (opts.success) toast.success(opts.success, { duration: 2200 });
    return true;
  } catch (e) {
    const msg = e instanceof Error && e.message ? e.message : undefined;
    toast.error(opts.error ?? msg ?? "Não foi possível concluir. Tente novamente.");
    return false;
  }
}

export function FavoriteButton({
  product,
  labeled = false,
  className = "",
}: {
  product: Product;
  labeled?: boolean;
  className?: string;
}) {
  const api: ListsApi = useFavoritesLists();
  const [busy, setBusy] = useState(false);
  const fav = api.isFavorite(product.id);

  const onClick = async () => {
    if (busy) return;
    setBusy(true);
    const ok = await runListAction(() => api.toggleFavorite(product), {
      success: fav ? "Removido dos favoritos" : "Salvo nos favoritos",
      error: "Não foi possível atualizar seus favoritos. Tente novamente.",
    });
    setBusy(false);
    void ok;
  };

  if (labeled) {
    return (
      <button
        type="button"
        onClick={onClick}
        disabled={busy || api.loading}
        aria-pressed={fav}
        className={`inline-flex min-h-11 items-center gap-1.5 rounded-lg border px-4 text-sm font-medium disabled:opacity-50 ${
          fav
            ? "border-primary bg-primary/10 text-primary"
            : "border-border text-foreground hover:border-primary hover:text-primary"
        } ${className}`}
      >
        <Heart className={`size-4 ${fav ? "fill-current" : ""}`} aria-hidden />
        {fav ? "Nos favoritos" : "Favoritar"}
      </button>
    );
  }
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy || api.loading}
      aria-pressed={fav}
      aria-label={fav ? `Remover ${product.name} dos favoritos` : `Favoritar ${product.name}`}
      title={fav ? "Remover dos favoritos" : "Favoritar"}
      className={`grid size-9 place-items-center rounded-full border shadow-sm transition-colors disabled:opacity-50 ${
        fav
          ? "border-primary bg-primary text-primary-foreground"
          : "border-border bg-card/95 text-muted-foreground hover:text-primary"
      } ${className}`}
    >
      <Heart className={`size-4 ${fav ? "fill-current" : ""}`} aria-hidden />
    </button>
  );
}

export function AddToListButton({
  product,
  qty = 1,
  labeled = false,
  className = "",
}: {
  product: Product;
  qty?: number;
  labeled?: boolean;
  className?: string;
}) {
  const api: ListsApi = useFavoritesLists();
  const [open, setOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const activeLists = (api.lists ?? []).filter((l) => !l.archivedAt);
  const inSomeList = activeLists.some((l) =>
    (l.items ?? []).some((i) => i.productId === product.id),
  );

  const addTo = async (listId: string, listName: string) => {
    if (busy) return;
    setBusy(true);
    const ok = await runListAction(
      () => api.addItem(listId, { productId: product.id, quantity: qty }),
      {
        success: `Adicionado à lista “${listName}”`,
        error: "Não foi possível adicionar à lista. Tente novamente.",
      },
    );
    setBusy(false);
    if (ok) setOpen(false);
  };

  const createAndAdd = async () => {
    const name = newName.trim();
    if (!name || busy) return;
    setBusy(true);
    const ok = await runListAction(
      () => api.createList(name, [{ productId: product.id, quantity: qty }]),
      {
        success: `Lista “${name}” criada com este produto`,
        error: "Não foi possível criar a lista. Tente novamente.",
      },
    );
    setBusy(false);
    if (ok) {
      setNewName("");
      setOpen(false);
    }
  };

  return (
    <div ref={ref} className={`relative ${className}`}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        disabled={api.loading}
        aria-expanded={open}
        aria-haspopup="true"
        aria-label={`Adicionar ${product.name} a uma lista`}
        className={
          labeled
            ? "inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-border px-4 text-sm font-medium text-foreground hover:border-primary hover:text-primary disabled:opacity-50"
            : "inline-flex items-center justify-center gap-1 text-xs font-medium text-muted-foreground hover:text-primary disabled:opacity-50"
        }
      >
        {inSomeList ? (
          <Check className="size-3.5" aria-hidden />
        ) : (
          <ListPlus className="size-3.5" aria-hidden />
        )}
        {inSomeList ? "Em uma lista" : "Adicionar à lista"}
      </button>

      {open && (
        <div
          role="menu"
          aria-label="Escolher lista"
          className="absolute right-0 z-30 mt-1 w-64 max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-card p-2 text-left shadow-[var(--shadow-card)]"
        >
          <p className="px-2 pb-1 pt-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Adicionar à lista
          </p>
          {activeLists.length === 0 ? (
            <p className="px-2 py-1 text-sm text-muted-foreground">
              Você ainda não tem listas. Crie a primeira abaixo.
            </p>
          ) : (
            <ul className="max-h-48 overflow-y-auto">
              {activeLists.map((l) => {
                const already = (l.items ?? []).some((i) => i.productId === product.id);
                return (
                  <li key={l.id}>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void addTo(l.id, l.name)}
                      className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-2 text-sm text-foreground hover:bg-accent disabled:opacity-50"
                    >
                      <span className="truncate">{l.name}</span>
                      {already && (
                        <span className="inline-flex shrink-0 items-center gap-0.5 text-xs text-primary">
                          <Check className="size-3.5" aria-hidden /> já está
                        </span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          <form
            className="mt-1 flex gap-1 border-t border-border pt-2"
            onSubmit={(e) => {
              e.preventDefault();
              void createAndAdd();
            }}
          >
            <input
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="Nova lista…"
              aria-label="Nome da nova lista"
              maxLength={80}
              className="min-w-0 flex-1 rounded-lg border border-input bg-background px-2 py-1.5 text-sm outline-none focus:border-primary"
            />
            <button
              type="submit"
              disabled={busy || !newName.trim()}
              className="inline-flex items-center gap-0.5 rounded-lg bg-primary px-2.5 py-1.5 text-sm font-semibold text-primary-foreground hover:bg-primary-dark disabled:opacity-50"
            >
              <Plus className="size-4" aria-hidden /> Criar
            </button>
          </form>
          <Link
            to="/listas"
            onClick={() => setOpen(false)}
            className="mt-1 block rounded-lg px-2 py-1.5 text-xs font-medium text-primary hover:underline"
          >
            Ver minhas listas
          </Link>
        </div>
      )}
    </div>
  );
}
