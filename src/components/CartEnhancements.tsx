import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import { formatBRL, isAvailable } from "@/data/products";
import { useAuth } from "@/lib/auth";
import { useCart } from "@/lib/cart";
import { useCatalog, useDeliveryConfig, useEnsureProducts } from "@/lib/catalog";
import { getProductsByIds } from "@/lib/catalog.functions";
import { freeShippingProgress } from "@/lib/shipping";
import { useFavoritesLists } from "@/lib/lists";
import { runListAction } from "@/components/lists-ui";
import { usePantryOrders } from "@/lib/pantry";
import { searchCatalogPage } from "@/lib/search.functions";
import { compareCartWithLastOrder, freeShippingSuggestions } from "@/lib/fase24-25-ui-core";

/**
 * Fase 25 no carrinho: salvar/compartilhar lista, adicionar favoritos
 * disponíveis, economia estimada, sugestão p/ frete grátis só com regra
 * real carregada do banco e comparação com a última compra da conta.
 * Desfazer exclusão já vive em CartNotices/useRemoveWithUndo.
 */
export function CartEnhancements({
  offersSavings,
  couponSavings,
}: {
  offersSavings: number;
  couponSavings: number;
}) {
  const { items, add, subtotal } = useCart();
  const { user } = useAuth();
  const api = useFavoritesLists();
  const { ready } = useCatalog();
  const cfg = useDeliveryConfig();
  const [listName, setListName] = useState("");
  const [busy, setBusy] = useState(false);
  const [shareLink, setShareLink] = useState<string | null>(null);
  const byIds = useServerFn(getProductsByIds);
  const search = useServerFn(searchCatalogPage);
  const orders = usePantryOrders();

  const favoriteIds = useMemo(() => (api.favorites ?? []).map((f) => f.productId), [api.favorites]);
  useEnsureProducts(favoriteIds);
  const { byId } = useCatalog();
  const progress = freeShippingProgress(subtotal, cfg);
  const remaining = ready && progress.enabled ? progress.remaining : 0;

  const suggestionsQuery = useQuery({
    queryKey: ["cart-free-shipping-suggestions", remaining],
    enabled: remaining > 0,
    queryFn: async () => {
      const page = await search({
        data: {
          q: "",
          cats: [],
          subcats: [],
          brands: [],
          units: [],
          offers: false,
          available: true,
          diets: [],
          sort: "price-asc",
          page: 1,
          pageSize: 24,
        },
      });
      return page.products;
    },
    staleTime: 60_000,
    retry: false,
  });
  const suggestions = freeShippingSuggestions(
    suggestionsQuery.data ?? [],
    remaining,
    new Set(items.map((i) => i.product.id)),
  );

  const cartListItems = () => {
    const byProduct = new Map<string, number>();
    for (const item of items)
      byProduct.set(item.product.id, (byProduct.get(item.product.id) ?? 0) + item.qty);
    return [...byProduct].map(([productId, quantity]) => ({ productId, quantity }));
  };

  const saveAsList = async () => {
    if (!items.length || busy) return;
    setBusy(true);
    const name = listName.trim() || `Carrinho de ${new Date().toLocaleDateString("pt-BR")}`;
    const ok = await runListAction(() => api.createList(name, cartListItems()), {
      success: `Lista “${name}” salva.`,
      error: "Não foi possível salvar a lista.",
    });
    if (ok) setListName("");
    setBusy(false);
  };

  const shareList = async () => {
    if (!items.length || busy) return;
    setBusy(true);
    try {
      const name = listName.trim() || `Lista de compras ${new Date().toLocaleDateString("pt-BR")}`;
      const list = await api.createList(name, cartListItems());
      if (api.signedIn) {
        const token = await api.enableShare(list.id);
        const url = `${window.location.origin}/lista/${token}`;
        setShareLink(url);
        if (navigator.share) await navigator.share({ title: name, url });
        else {
          await navigator.clipboard.writeText(url);
          toast.success("Link da lista copiado.");
        }
      } else {
        const text = `${name}\n${items
          .map((i) => `${i.qty} × ${i.product.name} — ${formatBRL(i.lineTotal)}`)
          .join("\n")}`;
        if (navigator.share) await navigator.share({ title: name, text });
        else {
          await navigator.clipboard.writeText(text);
          toast.success("Lista copiada. Entre na conta para gerar link compartilhável.");
        }
      }
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "AbortError"))
        toast.error("Não foi possível compartilhar a lista.");
    } finally {
      setBusy(false);
    }
  };

  const addFavorites = async () => {
    if (busy || favoriteIds.length === 0) return;
    setBusy(true);
    try {
      const products = [];
      for (let i = 0; i < favoriteIds.length; i += 200) {
        const chunk = await byIds({ data: { ids: favoriteIds.slice(i, i + 200) } });
        products.push(...chunk.products);
      }
      const found = new Set(products.map((p) => p.id));
      let added = 0;
      let skipped = favoriteIds.filter((id) => !found.has(id) && !byId(id)).length;
      for (const product of products) {
        if (!isAvailable(product) || (product.variants?.length ?? 0) > 0) {
          skipped++;
          continue;
        }
        if (add(product, { silent: true }) > 0) added++;
        else skipped++;
      }
      toast.success(
        added
          ? `${added} favorito(s) disponível(is) adicionado(s)${skipped ? `; ${skipped} pulado(s) por indisponibilidade/variação` : ""}.`
          : "Nenhum favorito disponível para adicionar agora.",
      );
    } catch {
      toast.error("Não foi possível carregar os favoritos.");
    } finally {
      setBusy(false);
    }
  };

  const lastOrder = user ? (orders.data ?? [])[0] : undefined;
  const comparison = lastOrder
    ? compareCartWithLastOrder(
        items.map((i) => ({ productId: i.product.id, total: i.lineTotal })),
        lastOrder,
      )
    : null;
  const totalSavings = offersSavings + couponSavings;

  return (
    <section
      className="space-y-3 rounded-xl border border-border bg-card p-4"
      aria-label="Ferramentas do carrinho"
    >
      <h2 className="font-semibold">Sua compra</h2>
      {totalSavings > 0 && (
        <p role="status" className="text-sm">
          Economia estimada: <strong>{formatBRL(totalSavings)}</strong>
          {offersSavings > 0 ? ` (${formatBRL(offersSavings)} nas ofertas)` : ""}
          {couponSavings > 0 ? ` (${formatBRL(couponSavings)} em cupom/frete)` : ""}. Valor
          confirmado no fechamento.
        </p>
      )}

      {remaining > 0 && (
        <div className="rounded-lg border border-border p-3 text-sm">
          <p>
            Faltam <strong>{formatBRL(remaining)}</strong> para o frete grátis da regra atual da
            loja.
          </p>
          {suggestions.length > 0 ? (
            <ul className="mt-2 space-y-2">
              {suggestions.map((p) => (
                <li key={p.id} className="flex flex-wrap items-center gap-2">
                  <span className="min-w-0 flex-1">
                    {p.name} · {formatBRL(p.price)}
                  </span>
                  <button
                    type="button"
                    className="min-h-11 rounded-lg border border-primary px-3 font-semibold text-primary hover:bg-accent"
                    onClick={() => add(p)}
                  >
                    Adicionar
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-1 text-muted-foreground">
              {suggestionsQuery.isLoading
                ? "Procurando sugestões reais…"
                : "Sem sugestão disponível que cubra esse valor agora."}
            </p>
          )}
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        <input
          className="min-h-11 min-w-52 flex-1 rounded-lg border border-input bg-background px-3 text-sm"
          value={listName}
          onChange={(e) => setListName(e.target.value)}
          placeholder="Nome da lista (opcional)"
          aria-label="Nome da lista do carrinho"
        />
        <button
          type="button"
          disabled={busy || items.length === 0}
          onClick={() => void saveAsList()}
          className="min-h-11 rounded-lg bg-primary px-4 text-sm font-semibold text-primary-foreground disabled:opacity-50"
        >
          Salvar compra como lista
        </button>
        <button
          type="button"
          disabled={busy || items.length === 0}
          onClick={() => void shareList()}
          className="min-h-11 rounded-lg border border-border px-4 text-sm font-semibold disabled:opacity-50"
        >
          Compartilhar lista
        </button>
        <button
          type="button"
          disabled={busy || favoriteIds.length === 0}
          onClick={() => void addFavorites()}
          className="min-h-11 rounded-lg border border-border px-4 text-sm font-semibold disabled:opacity-50"
        >
          Adicionar favoritos disponíveis ({favoriteIds.length})
        </button>
      </div>
      {shareLink && (
        <p className="break-all text-sm">
          Link da lista:{" "}
          <a className="font-semibold text-primary underline" href={shareLink}>
            {shareLink}
          </a>
        </p>
      )}

      {user && comparison && lastOrder && (
        <div className="rounded-lg border border-border p-3 text-sm">
          <h3 className="font-semibold">Comparando com sua última compra</h3>
          <p className="mt-1 text-muted-foreground">
            {lastOrder.label}: {formatBRL(comparison.lastTotal)}. Cesta atual:{" "}
            {formatBRL(comparison.currentTotal)} (
            {comparison.difference === 0
              ? "mesmo valor"
              : `${comparison.difference > 0 ? "+" : "−"}${formatBRL(Math.abs(comparison.difference))}`}
            ). {comparison.common} item(ns) em comum, {comparison.onlyCurrent} só nesta cesta e{" "}
            {comparison.onlyLast} só na última compra.
          </p>
        </div>
      )}
      {user && !lastOrder && !orders.isLoading && (
        <p className="text-sm text-muted-foreground">
          Sem compra anterior nesta conta para comparar.
        </p>
      )}
    </section>
  );
}
