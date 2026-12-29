import { useMemo } from "react";
import {
  AlertTriangle,
  Check,
  CloudOff,
  Info,
  Loader2,
  Plus,
  Trash2,
  TrendingDown,
  TrendingUp,
} from "lucide-react";
import { toast } from "sonner";
import { formatBRL, isAvailable, type Product } from "@/data/products";
import { useCart, type CartItem } from "@/lib/cart";
import { useCatalog } from "@/lib/catalog";
import { ProductImage } from "./ProductImage";

/**
 * Remover com desfazer (Fase 23): remove de verdade e oferece "Desfazer" no
 * toast, que readiciona a mesma linha (produto/variação/modo/quantidade) pelo
 * `add` existente. Não há `undoRemove` no contrato do carrinho — se um dia
 * existir, trocar aqui vale para carrinho, drawer e avisos de uma vez.
 * Item esgotado: o desfazer tenta readicionar e o `add` avisa que está
 * esgotado (não fingimos que voltou).
 */
export function useRemoveWithUndo() {
  const { remove, add } = useCart();
  return (item: CartItem) => {
    remove(item.product.id, item.variantId, item.saleMode);
    toast(`${item.product.name} removido do carrinho`, {
      duration: 6000,
      action: {
        label: "Desfazer",
        onClick: () =>
          add(item.product, {
            ...(item.variantId ? { variantId: item.variantId } : {}),
            saleMode: item.saleMode,
            qty: item.qty,
          }),
      },
    });
  };
}

/** Texto honesto de salvamento/sincronização do carrinho (salvar e continuar depois). */
export function CartSyncStatus({ className = "" }: { className?: string }) {
  const { syncState } = useCart();
  const text =
    syncState === "synced"
      ? "Carrinho salvo na sua conta — pode continuar depois, em qualquer aparelho."
      : syncState === "syncing"
        ? "Salvando seu carrinho…"
        : syncState === "pending"
          ? "Carrinho salvo neste aparelho; sincroniza com sua conta assim que a conexão voltar. Pode continuar depois."
          : "Carrinho salvo neste aparelho — pode continuar depois.";
  return (
    <p
      className={`flex items-center gap-1.5 text-xs text-muted-foreground ${className}`}
      aria-live="polite"
    >
      {syncState === "syncing" ? (
        <Loader2 className="size-3.5 shrink-0 animate-spin" aria-hidden />
      ) : syncState === "pending" ? (
        <CloudOff className="size-3.5 shrink-0" aria-hidden />
      ) : (
        <Check className="size-3.5 shrink-0 text-success" aria-hidden />
      )}
      {text}
    </p>
  );
}

/**
 * Sugestões simples de substituição: mesmo catálogo, mesma categoria
 * (subcategoria igual primeiro), disponível, fora do carrinho, preço próximo.
 */
function useSubstitutes(item: CartItem, excludeIds: Set<string>): Product[] {
  const { products } = useCatalog();
  const excludeKey = [...excludeIds].sort().join(",");
  return useMemo(() => {
    const base = item.product;
    return products
      .filter(
        (p) =>
          p.id !== base.id &&
          !excludeIds.has(p.id) &&
          p.category === base.category &&
          p.status !== "inactive" &&
          p.status !== "archived" &&
          isAvailable(p),
      )
      .sort((a, b) => {
        const sub = (p: Product) =>
          base.subcategory && p.subcategory === base.subcategory ? 0 : 1;
        return sub(a) - sub(b) || Math.abs(a.price - base.price) - Math.abs(b.price - base.price);
      })
      .slice(0, 2);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [products, item.product, excludeKey]);
}

function UnavailableRow({ item, excludeIds }: { item: CartItem; excludeIds: Set<string> }) {
  const { add } = useCart();
  const removeWithUndo = useRemoveWithUndo();
  const substitutes = useSubstitutes(item, excludeIds);
  const { product, variant } = item;
  return (
    <li className="rounded-lg border border-border/70 bg-background/60 p-2">
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0">
          <span className="block truncate text-muted-foreground line-through">
            {product.name}
            {variant ? ` · ${variant.name}` : ""}
          </span>
          <span className="text-[11px] font-semibold text-destructive">
            Esgotado — não entra no pedido nem no total
          </span>
        </span>
        <button
          type="button"
          onClick={() => removeWithUndo(item)}
          className="flex min-h-11 shrink-0 items-center gap-1 px-1 text-xs font-semibold text-primary hover:underline"
          aria-label={`Remover ${product.name} esgotado do carrinho`}
        >
          <Trash2 className="size-3.5" aria-hidden /> Remover
        </button>
      </div>
      {substitutes.length > 0 && (
        <div className="mt-1.5">
          <p className="text-[11px] text-muted-foreground">
            Substituir por um similar da mesma categoria:
          </p>
          <ul className="mt-1 space-y-1">
            {substitutes.map((p) => (
              <li key={p.id} className="flex items-center gap-2">
                <span className="size-9 shrink-0 overflow-hidden rounded-md" aria-hidden>
                  <ProductImage product={p} compact />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-xs font-medium text-foreground">
                    {p.name}
                  </span>
                  <span className="text-[11px] text-muted-foreground">
                    {formatBRL(p.price)}/{p.unit}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => add(p)}
                  className="flex min-h-11 shrink-0 items-center gap-1 rounded-md border border-primary px-2 text-xs font-semibold text-primary hover:bg-primary hover:text-primary-foreground"
                  aria-label={`Adicionar ${p.name} como substituto de ${product.name}`}
                >
                  <Plus className="size-3.5" aria-hidden /> Adicionar
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </li>
  );
}

/** Itens esgotados visíveis no carrinho, com substitutos. Usado em avisos, página e drawer. */
export function UnavailableItems() {
  const { items, unavailable } = useCart();
  if (!unavailable.length) return null;
  const excludeIds = new Set([
    ...items.map((i) => i.product.id),
    ...unavailable.map((i) => i.product.id),
  ]);
  return (
    <div className="cart-notice" role="group" aria-label="Itens esgotados no carrinho">
      <p className="flex items-center gap-1.5 font-semibold">
        <AlertTriangle className="size-4 shrink-0 text-primary" aria-hidden /> Esgotado — não entra
        no pedido
      </p>
      <ul className="mt-2 space-y-2 text-sm">
        {unavailable.map((item) => (
          <UnavailableRow
            key={`${item.product.id}-${item.variantId ?? ""}-${item.saleMode}`}
            item={item}
            excludeIds={excludeIds}
          />
        ))}
      </ul>
    </div>
  );
}

/** Avisos do carrinho: preço mudou, item esgotado, estoque limitado, item retirado, sincronização. */
export function CartNotices({ hideUnavailable = false }: { hideUnavailable?: boolean } = {}) {
  const { notices, unavailable, removedCount, dismissRemoved, acknowledgePrices, syncState } =
    useCart();
  const prices = notices.filter((n) => n.kind === "price");
  const capped = notices.filter((n) => n.kind === "capped");

  if (
    !prices.length &&
    !capped.length &&
    (hideUnavailable || !unavailable.length) &&
    !removedCount &&
    syncState !== "pending"
  )
    return null;

  return (
    <div className="space-y-2" aria-live="polite">
      {prices.length > 0 && (
        <div className="cart-notice">
          <p className="flex items-center gap-1.5 font-semibold">
            <Info className="size-4 shrink-0 text-primary" aria-hidden /> Alguns preços foram
            atualizados
          </p>
          <ul className="mt-1 space-y-0.5">
            {prices.map((n) => (
              <li key={n.id} className="flex flex-wrap items-center gap-1">
                {n.to < n.from ? (
                  <TrendingDown className="size-3.5 text-success" aria-hidden />
                ) : (
                  <TrendingUp className="size-3.5 text-primary" aria-hidden />
                )}
                <span className="truncate">{n.name}:</span>
                <span className="text-muted-foreground line-through">{formatBRL(n.from)}</span>
                <span className="font-semibold">{formatBRL(n.to)}</span>
              </li>
            ))}
          </ul>
          <button
            type="button"
            onClick={acknowledgePrices}
            className="mt-1 flex min-h-11 items-center text-xs font-semibold text-primary hover:underline"
          >
            Entendi, continuar com os novos preços
          </button>
        </div>
      )}
      {capped.map((n) => (
        <p key={n.id} className="cart-notice flex items-center gap-1.5">
          <AlertTriangle className="size-4 shrink-0 text-primary" aria-hidden />
          {n.name}: temos só {n.qty} no estoque, ajustamos a quantidade.
        </p>
      ))}
      {!hideUnavailable && <UnavailableItems />}
      {removedCount > 0 && (
        <p className="cart-notice flex items-center justify-between gap-2">
          <span>
            {removedCount === 1 ? "1 produto saiu" : `${removedCount} produtos saíram`} do catálogo
            e foi retirado do carrinho.
          </span>
          <button
            type="button"
            onClick={dismissRemoved}
            className="flex min-h-11 shrink-0 items-center text-xs font-semibold text-primary hover:underline"
          >
            Ok
          </button>
        </p>
      )}
      {syncState === "pending" && (
        <p className="cart-notice flex items-center gap-1.5 text-muted-foreground">
          <CloudOff className="size-4 shrink-0" aria-hidden /> Sem conexão com sua conta agora. Seu
          carrinho está salvo neste aparelho e será sincronizado assim que possível.
        </p>
      )}
    </div>
  );
}
