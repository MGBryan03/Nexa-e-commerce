import { AlertTriangle, CloudOff, Info, Trash2, TrendingDown, TrendingUp } from "lucide-react";
import { formatBRL } from "@/data/products";
import { useCart } from "@/lib/cart";

/** Avisos do carrinho: preço mudou, item esgotado, estoque limitado, item retirado, sincronização. */
export function CartNotices() {
  const {
    notices,
    unavailable,
    removedCount,
    dismissRemoved,
    acknowledgePrices,
    remove,
    syncState,
  } = useCart();
  const prices = notices.filter((n) => n.kind === "price");
  const capped = notices.filter((n) => n.kind === "capped");

  if (
    !prices.length &&
    !capped.length &&
    !unavailable.length &&
    !removedCount &&
    syncState !== "pending"
  )
    return null;

  return (
    <div className="space-y-2" aria-live="polite">
      {prices.length > 0 && (
        <div className="cart-notice">
          <p className="flex items-center gap-1.5 font-semibold">
            <Info className="size-4 text-primary" /> Alguns preços foram atualizados
          </p>
          <ul className="mt-1 space-y-0.5">
            {prices.map((n) => (
              <li key={n.id} className="flex items-center gap-1">
                {n.to < n.from ? (
                  <TrendingDown className="size-3.5 text-success" />
                ) : (
                  <TrendingUp className="size-3.5 text-primary" />
                )}
                <span className="truncate">{n.name}:</span>
                <span className="text-muted-foreground line-through">{formatBRL(n.from)}</span>
                <span className="font-semibold">{formatBRL(n.to)}</span>
              </li>
            ))}
          </ul>
          <button
            onClick={acknowledgePrices}
            className="mt-1.5 text-xs font-semibold text-primary hover:underline"
          >
            Entendi
          </button>
        </div>
      )}
      {capped.map((n) => (
        <p key={n.id} className="cart-notice flex items-center gap-1.5">
          <AlertTriangle className="size-4 shrink-0 text-primary" />
          {n.name}: temos só {n.qty} no estoque, ajustamos a quantidade.
        </p>
      ))}
      {unavailable.length > 0 && (
        <div className="cart-notice">
          <p className="flex items-center gap-1.5 font-semibold">
            <AlertTriangle className="size-4 text-primary" /> Esgotado — não entra no pedido
          </p>
          <ul className="mt-1 space-y-1">
            {unavailable.map(({ product, variant, variantId, saleMode }) => (
              <li
                key={`${product.id}-${variantId ?? ""}-${saleMode}`}
                className="flex items-center justify-between gap-2"
              >
                <span className="truncate text-muted-foreground">
                  {product.name}
                  {variant ? ` · ${variant.name}` : ""}
                </span>
                <button
                  onClick={() => remove(product.id, variantId, saleMode)}
                  className="flex shrink-0 items-center gap-1 text-xs font-semibold text-primary hover:underline"
                >
                  <Trash2 className="size-3.5" /> Remover
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {removedCount > 0 && (
        <p className="cart-notice flex items-center justify-between gap-2">
          <span>
            {removedCount === 1 ? "1 produto saiu" : `${removedCount} produtos saíram`} do catálogo
            e foi retirado do carrinho.
          </span>
          <button
            onClick={dismissRemoved}
            className="text-xs font-semibold text-primary hover:underline"
          >
            Ok
          </button>
        </p>
      )}
      {syncState === "pending" && (
        <p className="cart-notice flex items-center gap-1.5 text-muted-foreground">
          <CloudOff className="size-4 shrink-0" /> Sem conexão com sua conta agora. Seu carrinho
          está salvo neste aparelho e será sincronizado assim que possível.
        </p>
      )}
    </div>
  );
}
