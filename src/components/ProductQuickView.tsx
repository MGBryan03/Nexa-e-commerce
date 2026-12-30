import { useEffect, useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import { Minus, Plus, Share2, ZoomIn, ZoomOut } from "lucide-react";
import { toast } from "sonner";
import {
  formatBRL,
  isAvailable,
  stockStateOf,
  type Product,
  type ProductVariant,
} from "@/data/products";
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
import { FavoriteButton } from "./lists-ui";
import { useCatalog, useEnsureProducts } from "@/lib/catalog";
import { productSavings, recordRecentProduct, unitPriceOf } from "@/lib/fase24-25-ui-core";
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
  const state = stockStateOf(variant ?? product);
  if (state === "out_of_stock" || (variant && !isVariantAvailable(variant))) return "Esgotado";
  if (state === "unknown") return "Estoque a confirmar";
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
  const [photo, setPhoto] = useState(0);
  const [zoom, setZoom] = useState(false);
  const gallery = product.images?.length
    ? product.images
    : product.imageUrl
      ? [product.imageUrl]
      : [];
  const currentImage = gallery[Math.min(photo, Math.max(0, gallery.length - 1))];
  const savings = oldPrice != null ? oldPrice - sel.unitPrice : productSavings(product);
  const { products } = useCatalog();
  useEnsureProducts(product.relatedIds ?? []);
  const similar = (products ?? [])
    .filter(
      (p) =>
        p.id !== product.id &&
        isAvailable(p) &&
        (product.relatedIds?.includes(p.id) ||
          (product.subcategory && p.subcategory === product.subcategory) ||
          p.category === product.category),
    )
    .slice(0, 4);
  useEffect(() => {
    if (open) recordRecentProduct(product.id);
  }, [open, product.id]);
  const share = async () => {
    const url = product.slug
      ? `${window.location.origin}/produto/${product.slug}`
      : window.location.href;
    try {
      if (navigator.share) await navigator.share({ title: product.name, url });
      else {
        await navigator.clipboard.writeText(url);
        toast.success("Link do produto copiado.");
      }
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "AbortError"))
        toast.error("Não foi possível compartilhar.");
    }
  };

  const body = (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-[180px_1fr]">
        <div>
          <div
            className={`overflow-hidden rounded-lg ${zoom ? "cursor-zoom-out" : "cursor-zoom-in"}`}
            onClick={() => gallery.length > 0 && setZoom((v) => !v)}
          >
            <div className={zoom ? "scale-150 transition-transform" : "transition-transform"}>
              <ProductImage
                product={currentImage ? { ...product, imageUrl: currentImage } : product}
              />
            </div>
          </div>
          {gallery.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-2">
              {gallery.map((url, i) => (
                <button
                  key={`${url}-${i}`}
                  type="button"
                  aria-label={`Ver foto ${i + 1}`}
                  aria-pressed={i === photo}
                  onClick={() => {
                    setPhoto(i);
                    setZoom(false);
                  }}
                  className={`w-12 rounded-md border p-0.5 ${i === photo ? "border-primary" : "border-border"}`}
                >
                  <ProductImage product={{ ...product, imageUrl: url }} compact />
                </button>
              ))}
              <button
                type="button"
                aria-pressed={zoom}
                onClick={() => setZoom((v) => !v)}
                className="inline-flex min-h-11 items-center gap-1 rounded-md border border-border px-2 text-xs font-medium"
              >
                {zoom ? <ZoomOut className="size-4" /> : <ZoomIn className="size-4" />}
                {zoom ? "Reduzir" : "Ampliar"}
              </button>
            </div>
          )}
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
          {savings > 0 && (
            <p className="mt-1 text-sm font-semibold text-primary">
              Você economiza {formatBRL(savings * sel.qty)} nesta seleção
            </p>
          )}
          {unitPriceOf(product) && (
            <p className="text-xs text-muted-foreground">
              Comparação: {unitPriceOf(product)?.label}
            </p>
          )}
          <div className="mt-2 flex flex-wrap gap-2">
            <FavoriteButton product={product} labeled />
            <button
              type="button"
              onClick={() => void share()}
              className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-border px-4 text-sm font-medium hover:border-primary"
            >
              <Share2 className="size-4" /> Compartilhar
            </button>
          </div>
        </div>
      </div>

      {product.details?.nutrition?.trim() && (
        <details className="rounded-lg border border-border p-3">
          <summary className="min-h-11 cursor-pointer font-medium">
            Informação nutricional cadastrada
          </summary>
          <p className="whitespace-pre-line text-sm text-muted-foreground">
            {product.details.nutrition}
          </p>
        </details>
      )}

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

      <div className="sticky bottom-0 z-10 flex flex-wrap items-end gap-3 border-t border-border bg-background/95 py-3 backdrop-blur">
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
      {similar.length > 0 && (
        <section aria-label="Produtos semelhantes">
          <h3 className="mb-2 text-sm font-semibold">Semelhantes</h3>
          <ul className="grid grid-cols-2 gap-2 text-sm">
            {similar.map((p) => (
              <li key={p.id} className="rounded-lg border border-border p-2">
                {p.slug ? (
                  <Link
                    to="/produto/$slug"
                    params={{ slug: p.slug }}
                    onClick={() => onOpenChange(false)}
                    className="font-medium hover:text-primary"
                  >
                    {p.name}
                  </Link>
                ) : (
                  <span className="font-medium">{p.name}</span>
                )}
                <span className="block text-muted-foreground">
                  {formatBRL(p.price)}/{p.unit}
                  {unitPriceOf(p) ? ` · ${unitPriceOf(p)?.label}` : ""}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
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
