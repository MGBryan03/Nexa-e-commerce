import { useEffect, useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import { Minus, Plus } from "lucide-react";
import { formatBRL, isAvailable, type Product, type ProductVariant } from "@/data/products";
import { useCart } from "@/lib/cart";
import { validOldPrice } from "@/lib/home-sections";
import {
  defaultVariant,
  estimatedGrams,
  formatGrams,
  getSaleMode,
  getVariants,
  getWeightConfig,
  isVariantAvailable,
  maxWeightQty,
  minWeightQty,
  weightLineTotal,
  weightNotice,
} from "@/lib/product-sale";
import { useIsMobile } from "@/hooks/use-mobile";
import { ProductImage } from "./ProductImage";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";

/**
 * Rótulo de estoque honesto: saldo desconhecido (null) é "Estoque a
 * confirmar" — nunca "disponível" garantido nem "esgotado".
 */
export function stockLabel(product: Product, variant?: ProductVariant): string {
  const stock = variant ? variant.stock : product.stock;
  if (stock === 0 || (variant && !isVariantAvailable(variant))) return "Esgotado";
  if (stock == null) return "Estoque a confirmar";
  return "Disponível";
}

/**
 * Seleção de variação/peso/quantidade compartilhada entre a janela rápida
 * do cartão e a página completa do produto (mesma regra, um lugar só).
 * qty = unidades, ou incrementos de peso no modo "weight".
 */
export function useProductSelection(product: Product) {
  const { items } = useCart();
  const saleMode = getSaleMode(product);
  const variants = useMemo(() => getVariants(product), [product]);
  const [variantId, setVariantId] = useState<string | undefined>(() => defaultVariant(product)?.id);
  const variant = variants.find((v) => v.id === variantId) ?? defaultVariant(product);
  const weightCfg = saleMode === "weight" ? getWeightConfig(product, variant) : null;
  const minQty = weightCfg ? minWeightQty(weightCfg) : 1;
  const maxQty = weightCfg ? maxWeightQty(weightCfg) : (variant?.stock ?? product.stock ?? null);
  const [qty, setQtyState] = useState(() => minQty);

  // Trocar de produto (mesma rota/janela reaproveitada) reinicia a seleção.
  useEffect(() => {
    setVariantId(defaultVariant(product)?.id);
    const cfg = getSaleMode(product) === "weight" ? getWeightConfig(product) : null;
    setQtyState(cfg ? minWeightQty(cfg) : 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [product.id]);

  const clampQty = (n: number) =>
    Math.min(Math.max(minQty, Math.floor(n) || minQty), maxQty ?? 999);
  const setQty = (n: number) => setQtyState(clampQty(n));

  const cartLine = items.find(
    (i) =>
      i.product.id === product.id &&
      (i.variantId ?? undefined) === (variant?.id ?? undefined) &&
      i.saleMode === saleMode,
  );
  const available = isAvailable(product) && (!variant || isVariantAvailable(variant));
  const unitPrice = weightCfg ? weightCfg.pricePerKg : (variant?.price ?? product.price);
  const selectionTotal = weightCfg ? weightLineTotal(qty, weightCfg) : qty * unitPrice;

  return {
    saleMode,
    variants,
    variantId,
    setVariantId,
    variant,
    weightCfg,
    minQty,
    maxQty,
    qty,
    setQty,
    clampQty,
    inCart: cartLine?.qty ?? 0,
    available,
    unitPrice,
    selectionTotal,
  };
}

/**
 * Janela rápida (Etapa 08): variação/peso sem sair da grade — bottom-sheet
 * no celular, diálogo no desktop, com foco controlado e fechamento por Esc
 * (Radix devolve o foco ao botão que abriu). A seleção é a mesma da página
 * do produto e fica guardada ao fechar/reabrir o cartão.
 */
export function ProductQuickView({
  product,
  open,
  onOpenChange,
}: {
  product: Product;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const isMobile = useIsMobile();
  const { add, setDrawerOpen } = useCart();
  const sel = useProductSelection(product);
  const { variants, variant, weightCfg } = sel;
  const oldPrice = weightCfg
    ? null
    : validOldPrice(sel.unitPrice, variant?.oldPrice ?? product.oldPrice);

  const body = (
    <div className="space-y-4">
      <div className="flex gap-3">
        <div className="size-20 shrink-0 overflow-hidden rounded-lg" aria-hidden>
          <ProductImage product={product} compact />
        </div>
        <div className="min-w-0">
          <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {product.brand}
          </p>
          <p className="text-sm text-muted-foreground">{stockLabel(product, variant)}</p>
          {oldPrice != null && (
            <p className="text-xs text-muted-foreground line-through">{formatBRL(oldPrice)}</p>
          )}
          <p className="text-lg font-bold text-primary">
            {formatBRL(sel.unitPrice)}
            <span className="ml-1 text-xs font-normal text-muted-foreground">
              /{weightCfg ? "kg" : product.unit}
            </span>
          </p>
          {sel.inCart > 0 && (
            <p className="text-xs text-muted-foreground">
              {weightCfg
                ? `≈${formatGrams(estimatedGrams(sel.inCart, weightCfg))} no carrinho`
                : `${sel.inCart} no carrinho`}
            </p>
          )}
        </div>
      </div>

      {variants.length > 0 && (
        <fieldset>
          <legend className="mb-2 text-sm font-medium">
            Opção{variant ? `: ${variant.name}` : ""}
          </legend>
          <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Variações">
            {variants.map((v) => {
              const ok = isVariantAvailable(v);
              const selected = variant?.id === v.id;
              return (
                <button
                  key={v.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={!ok}
                  onClick={() => sel.setVariantId(v.id)}
                  className={`min-h-11 rounded-lg border px-3 py-2 text-left text-sm ${
                    selected
                      ? "border-primary bg-accent font-semibold text-accent-foreground"
                      : "border-border hover:border-primary"
                  } disabled:cursor-not-allowed disabled:opacity-50`}
                >
                  {v.name}
                  <span className="block text-xs font-normal text-muted-foreground">
                    {!ok
                      ? "Esgotado"
                      : weightCfg
                        ? `${formatBRL(getWeightConfig(product, v).pricePerKg)}/kg`
                        : formatBRL(v.price ?? product.price)}
                    {ok && v.stock == null ? " · Estoque a confirmar" : ""}
                  </span>
                </button>
              );
            })}
          </div>
        </fieldset>
      )}

      <div className="flex flex-wrap items-end gap-3">
        <div>
          <span className="text-sm font-medium" id={`quick-qty-${product.id}`}>
            {weightCfg ? "Peso aproximado" : "Quantidade"}
          </span>
          <div
            className="mt-1 flex items-center rounded-lg border border-input"
            role="group"
            aria-labelledby={`quick-qty-${product.id}`}
          >
            <button
              type="button"
              aria-label={
                weightCfg ? `Diminuir ${formatGrams(weightCfg.stepGrams)}` : "Diminuir quantidade"
              }
              disabled={sel.qty <= sel.minQty}
              onClick={() => sel.setQty(sel.qty - 1)}
              className="grid size-11 place-items-center hover:text-primary disabled:opacity-40"
            >
              <Minus className="size-4" />
            </button>
            <span className="min-w-20 text-center text-sm font-bold" aria-live="polite">
              {weightCfg ? `≈${formatGrams(estimatedGrams(sel.qty, weightCfg))}` : sel.qty}
            </span>
            <button
              type="button"
              aria-label={
                weightCfg ? `Adicionar ${formatGrams(weightCfg.stepGrams)}` : "Aumentar quantidade"
              }
              disabled={sel.maxQty != null && sel.qty >= sel.maxQty}
              onClick={() => sel.setQty(sel.qty + 1)}
              className="grid size-11 place-items-center hover:text-primary disabled:opacity-40"
            >
              <Plus className="size-4" />
            </button>
          </div>
        </div>
        <button
          type="button"
          disabled={!sel.available}
          onClick={() => {
            add(product, {
              ...(variant ? { variantId: variant.id } : {}),
              saleMode: sel.saleMode,
              qty: sel.qty,
            });
            onOpenChange(false);
            setDrawerOpen(true);
          }}
          className="min-h-11 flex-1 rounded-lg bg-primary px-4 font-semibold text-primary-foreground hover:bg-primary-dark disabled:bg-muted disabled:text-muted-foreground"
        >
          {sel.available
            ? `Adicionar ao carrinho · ${formatBRL(sel.selectionTotal)}${weightCfg ? " (estimado)" : ""}`
            : "Esgotado"}
        </button>
      </div>

      {weightCfg && <p className="text-xs text-muted-foreground">{weightNotice(weightCfg)}</p>}
      {product.slug && (
        <Link
          to="/produto/$slug"
          params={{ slug: product.slug }}
          onClick={() => onOpenChange(false)}
          className="inline-flex min-h-11 items-center text-sm font-semibold text-primary underline"
        >
          Ver página completa do produto
        </Link>
      )}
    </div>
  );

  if (isMobile) {
    return (
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent side="bottom" className="max-h-[88dvh] overflow-y-auto rounded-t-2xl">
          <SheetHeader className="text-left">
            <SheetTitle>{product.name}</SheetTitle>
            <SheetDescription>Escolha a opção e a quantidade.</SheetDescription>
          </SheetHeader>
          <div className="mt-4">{body}</div>
        </SheetContent>
      </Sheet>
    );
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[88dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{product.name}</DialogTitle>
          <DialogDescription>Escolha a opção e a quantidade.</DialogDescription>
        </DialogHeader>
        {body}
      </DialogContent>
    </Dialog>
  );
}
