import { Link } from "@tanstack/react-router";
import { PantryButton } from "./PantryButton";
import { AddToListButton, FavoriteButton } from "./lists-ui";
import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, Eye, Minus, Plus } from "lucide-react";
import { complementIds, getComplements } from "@/data/complements";
import { Complements } from "./Complements";
import { ProductImage } from "./ProductImage";
import { ProductQuickView, stockLabel } from "./ProductQuickView";
import { validOldPrice } from "@/lib/home-sections";
import { RecurrenceButton } from "./RecurrenceDialog";
import { dietFilters, formatBRL, isAvailable, type Product } from "@/data/products";
import { useCart } from "@/lib/cart";
import { useCatalog, useEnsureProducts } from "@/lib/catalog";
import {
  describePromotion,
  promotionAppliesTo,
  useActivePromotions,
  validityLabel,
} from "./promo-ui";
import {
  estimatedGrams,
  formatGrams,
  getSaleMode,
  getSubcategory,
  getVariants,
  getWeightConfig,
  minWeightQty,
  weightLineTotal,
} from "@/lib/product-sale";
import { recordRecentProduct, unitPriceOf } from "@/lib/fase24-25-ui-core";

export function ProductCard({
  product,
  layout = "grid",
}: {
  product: Product;
  layout?: "grid" | "list";
}) {
  const { add, setDrawerOpen, items, setQty } = useCart();
  const saleMode = getSaleMode(product);
  const variants = getVariants(product);
  const hasVariants = variants.length > 0;
  const weightCfg = saleMode === "weight" ? getWeightConfig(product) : null;
  // Linha "do card": sem variação escolhida (com variação, a escolha é na página).
  const cartLine = items.find(
    (i) => i.product.id === product.id && !i.variantId && i.saleMode === saleMode,
  );
  const inCart = cartLine?.qty ?? 0;
  const variantLines = items.filter((i) => i.product.id === product.id && i.variantId);
  const subcategory = getSubcategory(product);
  const [showMore, setShowMore] = useState(false);
  const [quickOpen, setQuickOpen] = useState(false);
  const [added, setAdded] = useState(0);
  const quickTriggerRef = useRef<HTMLButtonElement>(null);
  const originRef = useRef<{ scrollY: number } | null>(null);
  const openQuick = () => {
    originRef.current = { scrollY: window.scrollY };
    recordRecentProduct(product.id);
    setQuickOpen(true);
  };
  const closeQuick = (open: boolean) => {
    setQuickOpen(open);
    if (!open) {
      const y = originRef.current?.scrollY;
      window.setTimeout(() => {
        if (y != null) window.scrollTo({ top: y });
        quickTriggerRef.current?.focus({ preventScroll: true });
      }, 50);
    }
  };
  const rememberOrigin = () => {
    recordRecentProduct(product.id);
    try {
      sessionStorage.setItem(
        "mm-product-origin",
        JSON.stringify({
          path: `${window.location.pathname}${window.location.search}`,
          productId: product.id,
          scrollY: window.scrollY,
        }),
      );
    } catch {
      /* origem é melhoria de navegação, não bloqueia abrir o produto */
    }
  };
  useEffect(() => {
    if (!added) return;
    const t = window.setTimeout(() => setAdded(0), 1200);
    return () => window.clearTimeout(t);
  }, [added]);
  const { byId } = useCatalog();
  useEnsureProducts(complementIds(product.id));
  const complements = getComplements(product.id, byId);
  const available =
    isAvailable(product) &&
    (!hasVariants || variants.some((v) => v.active !== false && v.stock !== 0));
  const { promotions } = useActivePromotions();
  const promo = promotions.find((x) =>
    promotionAppliesTo(x, { ...product, subcategory: subcategory ?? undefined }),
  );
  // Preço "de" só quando é oferta válida na mesma base do preço exibido:
  // variação mais barata com seu oldPrice; peso não usa oldPrice por unidade.
  const cheapestVariant = hasVariants
    ? [...variants].sort((a, b) => (a.price ?? product.price) - (b.price ?? product.price))[0]
    : undefined;
  const displayPrice = weightCfg ? weightCfg.pricePerKg : (cheapestVariant?.price ?? product.price);
  const displayOldPrice = weightCfg
    ? null
    : validOldPrice(displayPrice, cheapestVariant?.oldPrice ?? product.oldPrice);
  const discount =
    displayOldPrice != null
      ? Math.round(((displayOldPrice - displayPrice) / displayOldPrice) * 100)
      : 0;
  const cardStockLabel = !available
    ? "Esgotado"
    : hasVariants
      ? variants.every((v) => v.stock == null)
        ? "Estoque a confirmar"
        : null
      : stockLabel(product) === "Estoque a confirmar"
        ? "Estoque a confirmar"
        : null;

  return (
    <article
      data-product-card={product.id}
      className={`group relative flex rounded-xl border border-border bg-card p-3 transition-shadow hover:shadow-[var(--shadow-card)] ${
        layout === "list" ? "flex-row gap-4" : "flex-col"
      }`}
    >
      {discount > 0 && (
        <span className="absolute left-3 top-3 z-10 rounded-full bg-primary px-2 py-0.5 text-xs font-bold text-primary-foreground shadow-sm">
          -{discount}%
        </span>
      )}
      {discount <= 0 && promo && (
        <span className="absolute left-3 top-3 z-10 max-w-[80%] truncate rounded-full bg-primary px-2 py-0.5 text-xs font-bold text-primary-foreground shadow-sm">
          {promo.bannerTitle ?? promo.name}
        </span>
      )}
      <FavoriteButton product={product} className="absolute right-3 top-3 z-10" />
      <div className={layout === "list" ? "w-28 shrink-0 sm:w-40" : undefined}>
        {product.slug ? (
          <Link
            to="/produto/$slug"
            params={{ slug: product.slug }}
            aria-label={`Ver ${product.name}`}
            onClick={rememberOrigin}
          >
            <ProductImage product={product} />
          </Link>
        ) : (
          <ProductImage product={product} />
        )}
      </div>
      <div className={layout === "list" ? "flex min-w-0 flex-1 flex-col" : "contents"}>
        <p className="mt-3 text-xs font-medium uppercase tracking-wide text-muted-foreground">
          {product.brand}
        </p>
        <h3 className="line-clamp-2 min-h-[2.5rem] text-sm font-semibold leading-snug text-foreground">
          {product.slug ? (
            <Link
              to="/produto/$slug"
              params={{ slug: product.slug }}
              onClick={rememberOrigin}
              className="hover:text-primary"
            >
              {product.name}
            </Link>
          ) : (
            product.name
          )}
        </h3>
        {(subcategory || hasVariants || weightCfg) && (
          <p className="mt-1 text-xs text-muted-foreground">
            {[
              subcategory,
              hasVariants ? `${variants.length} opções` : null,
              weightCfg ? "Venda por peso" : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
        )}
        {cardStockLabel && (
          <p
            className={`mt-1 text-xs font-medium ${cardStockLabel === "Esgotado" ? "text-destructive" : "text-muted-foreground"}`}
          >
            {cardStockLabel}
          </p>
        )}
        {dietFilters.some((f) => product[f.key] === true) && (
          <div className="mt-1.5 flex flex-wrap gap-1">
            {dietFilters
              .filter((f) => product[f.key] === true)
              .map((f) => (
                <span
                  key={f.key}
                  className="rounded-full border border-border px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground"
                >
                  {f.short}
                </span>
              ))}
          </div>
        )}
        <div className="mt-auto pt-3">
          {displayOldPrice != null && (
            <p className="text-xs text-muted-foreground line-through">
              {formatBRL(displayOldPrice)}
            </p>
          )}
          {weightCfg ? (
            <>
              <p className="text-lg font-bold text-primary">
                {formatBRL(weightCfg.pricePerKg)}
                <span className="ml-1 text-xs font-normal text-muted-foreground">/kg</span>
              </p>
              <p className="text-xs text-muted-foreground">
                a partir de {formatGrams(weightCfg.minGrams)} ≈{" "}
                {formatBRL(weightLineTotal(minWeightQty(weightCfg), weightCfg))} (peso estimado)
              </p>
            </>
          ) : (
            <p className="text-lg font-bold text-primary">
              {hasVariants && (
                <span className="mr-1 text-xs font-normal text-muted-foreground">a partir de</span>
              )}
              {formatBRL(displayPrice)}
              <span className="ml-1 text-xs font-normal text-muted-foreground">
                /{product.unit}
              </span>
            </p>
          )}
          {/* Peso: o preço principal já é /kg; repetir como "comparação"
              duplicaria o mesmo valor no card. */}
          {!weightCfg && unitPriceOf(product) && (
            <p className="text-xs text-muted-foreground">
              Comparação: {unitPriceOf(product)?.label}
            </p>
          )}
          {promo && (
            <p className="mt-1 text-[11px] font-medium text-primary">
              {describePromotion(promo)}
              {validityLabel(promo) ? ` · ${validityLabel(promo)}` : ""} · desconto confirmado no
              fechamento
            </p>
          )}
          {hasVariants || weightCfg ? (
            <button
              type="button"
              disabled={!available}
              ref={quickTriggerRef}
              onClick={openQuick}
              aria-haspopup="dialog"
              aria-label={
                available
                  ? `${hasVariants ? "Escolher opção" : "Escolher peso"} de ${product.name}`
                  : `${product.name} esgotado`
              }
              className="mt-2 flex min-h-11 w-full items-center justify-center gap-1.5 rounded-lg bg-primary px-3 py-2 text-sm font-semibold text-primary-foreground transition-colors hover:bg-primary-dark disabled:cursor-not-allowed disabled:bg-muted disabled:text-muted-foreground"
            >
              {available ? (hasVariants ? "Escolher opção" : "Escolher peso") : "Esgotado"}
              {available && variantLines.length > 0 && (
                <span className="text-xs font-normal opacity-90">
                  ({variantLines.reduce((sum, i) => sum + i.qty, 0)} no carrinho)
                </span>
              )}
              {available && weightCfg && inCart > 0 && (
                <span className="text-xs font-normal opacity-90">
                  (≈{formatGrams(estimatedGrams(inCart, weightCfg))} no carrinho)
                </span>
              )}
            </button>
          ) : available && inCart > 0 ? (
            <div className="mt-2 grid min-h-11 grid-cols-[auto_minmax(0,1fr)_auto] items-center rounded-lg border border-primary">
              <button
                type="button"
                onClick={() => setQty(product.id, inCart - 1, undefined, saleMode)}
                aria-label={`Diminuir ${product.name}`}
                className="flex size-11 items-center justify-center rounded-l-lg text-primary hover:bg-accent"
              >
                <Minus className="size-4" />
              </button>
              <span className="text-center text-sm font-bold text-foreground" aria-live="polite">
                {`${inCart} no carrinho`}
              </span>
              <button
                type="button"
                onClick={() => add(product, { saleMode })}
                aria-label={`Aumentar ${product.name}`}
                className="flex size-11 items-center justify-center rounded-r-lg text-primary hover:bg-accent"
              >
                <Plus className="size-4" />
              </button>
            </div>
          ) : (
            <button
              onClick={() => {
                add(product, { saleMode });
                setAdded((n) => n + 1);
                setDrawerOpen(true);
              }}
              disabled={!available}
              aria-label={
                available ? `Adicionar ${product.name} ao carrinho` : `${product.name} esgotado`
              }
              className="mt-2 flex min-h-11 w-full items-center justify-center gap-1.5 rounded-lg bg-primary px-3 py-2 text-sm font-semibold text-primary-foreground transition-[background-color,transform] hover:bg-primary-dark active:scale-95 disabled:cursor-not-allowed disabled:bg-muted disabled:text-muted-foreground disabled:active:scale-100"
            >
              {available ? (
                added ? (
                  <span key={added} className="animate-mm-pop flex items-center gap-1.5">
                    <Check className="size-4" /> Adicionado
                  </span>
                ) : (
                  <>
                    <Plus className="size-4" /> Adicionar
                  </>
                )
              ) : (
                "Esgotado"
              )}
            </button>
          )}
          {!(hasVariants || weightCfg) && (
            <button
              type="button"
              ref={quickTriggerRef}
              onClick={openQuick}
              aria-haspopup="dialog"
              className="mt-2 flex min-h-11 w-full items-center justify-center gap-1.5 rounded-lg border border-border px-3 py-2 text-sm font-medium hover:border-primary"
            >
              <Eye className="size-4" /> Ver rápido
            </button>
          )}
          {available && <RecurrenceButton product={product} />}
          <div className="mt-1.5 flex items-center justify-center gap-3">
            <PantryButton productId={product.id} source="catalog" />
            <AddToListButton product={product} />
          </div>
          {complements.length > 0 && (
            <>
              <button
                type="button"
                onClick={() => setShowMore((v) => !v)}
                aria-expanded={showMore}
                className="mt-2 flex w-full items-center justify-center gap-1 text-xs font-medium text-muted-foreground hover:text-primary"
              >
                Combina com
                <ChevronDown
                  className={`size-3.5 transition-transform motion-reduce:transition-none ${showMore ? "rotate-180" : ""}`}
                />
              </button>
              {showMore && (
                <div className="mt-2 border-t border-border pt-2">
                  <Complements items={complements} title="Complete sua compra" />
                </div>
              )}
            </>
          )}
        </div>
      </div>
      <ProductQuickView product={product} open={quickOpen} onOpenChange={closeQuick} />
    </article>
  );
}
