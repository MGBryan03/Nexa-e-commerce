import { useMemo } from "react";
import { STORE_NAME, STORE_TAGLINE } from "@/config/store";
import { Link } from "@tanstack/react-router";
import { Minus, Plus, Trash2 } from "lucide-react";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { formatBRL, type Product } from "@/data/products";
import { complementIds, getComplements } from "@/data/complements";
import { useCart } from "@/lib/cart";
import { useCatalog, useEnsureProducts } from "@/lib/catalog";
import { calcDelivery } from "@/lib/shipping";
import { useDeliveryConfig } from "@/lib/catalog";
import { ProductImage } from "./ProductImage";
import { FreeShippingBar } from "./FreeShippingBar";
import { Complements } from "./Complements";
import {
  CartNotices,
  CartSyncStatus,
  PendingCartItems,
  SavedForLaterList,
  useRemoveWithUndo,
} from "./CartNotices";
import { ShoppingBasket } from "lucide-react";
import { cartLineKey } from "@/lib/cart-core";
import { formatGrams, getWeightConfig } from "@/lib/product-sale";
import { CouponField, PromotionConditions, legacySavings, useCouponEstimate } from "./promo-ui";

export function CartDrawer() {
  const {
    items,
    pendingItems,
    savedForLater,
    saveForLater,
    setQty,
    subtotal,
    count,
    drawerOpen,
    setDrawerOpen,
  } = useCart();
  const removeWithUndo = useRemoveWithUndo();
  const coupon = useCouponEstimate();
  const estimatedDiscount = (coupon.discountCents + coupon.shippingDiscountCents) / 100;
  const offersSavings = legacySavings(items);
  const delivery = calcDelivery(subtotal, useDeliveryConfig());
  const { byId } = useCatalog();
  useEnsureProducts(items.flatMap((i) => complementIds(i.product.id)));

  const suggestions = useMemo(() => {
    const inCart = new Set(items.map((i) => i.product.id));
    const seen = new Map<string, Product>();
    for (const i of items)
      for (const c of getComplements(i.product.id, byId)) if (!inCart.has(c.id)) seen.set(c.id, c);
    return [...seen.values()].slice(0, 3);
  }, [items, byId]);

  return (
    <Sheet open={drawerOpen} onOpenChange={setDrawerOpen}>
      <SheetContent className="flex w-full flex-col gap-0 p-0 sm:max-w-md">
        <SheetHeader className="border-b border-border p-4">
          <SheetTitle>Meu carrinho ({count})</SheetTitle>
          <SheetDescription>
            {STORE_NAME} — {STORE_TAGLINE}
          </SheetDescription>
        </SheetHeader>

        {items.length === 0 && pendingItems.length === 0 && savedForLater.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <div className="w-full text-left">
              <CartNotices />
            </div>
            <span className="grid size-16 place-items-center rounded-full bg-muted">
              <ShoppingBasket className="size-8 text-primary" />
            </span>
            <p className="font-semibold">Seu carrinho está vazio</p>
            <p className="text-sm text-muted-foreground">
              Que tal começar pelas ofertas da semana?
            </p>
            <button
              onClick={() => setDrawerOpen(false)}
              className="rounded-lg bg-primary px-5 py-2.5 text-sm font-semibold text-primary-foreground hover:bg-primary-dark"
            >
              Continuar comprando
            </button>
          </div>
        ) : (
          <>
            <div className="flex-1 space-y-4 overflow-y-auto p-4">
              <FreeShippingBar subtotal={subtotal} />
              <CartNotices />
              <PendingCartItems />
              <SavedForLaterList />
              <PromotionConditions />
              <ul className="space-y-2">
                {items.map((item) => {
                  const { product, qty, variant, variantId, saleMode } = item;
                  const cfg = saleMode === "weight" ? getWeightConfig(product, variant) : null;
                  return (
                    <li
                      key={cartLineKey({ id: product.id, variantId, saleMode })}
                      className="flex items-center gap-3 rounded-xl border border-border p-2"
                    >
                      <div className="size-12 shrink-0">
                        <ProductImage product={product} compact />
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium">
                          {product.name}
                          {variant && (
                            <span className="text-muted-foreground"> · {variant.name}</span>
                          )}
                        </p>
                        <p className="text-sm font-bold text-primary">
                          {formatBRL(item.lineTotal)}
                          {cfg ? (
                            <span className="ml-1 text-xs font-normal text-muted-foreground">
                              ≈{formatGrams(item.estimatedGrams ?? 0)} estimadas ·{" "}
                              {formatBRL(item.unitPrice)}/kg
                            </span>
                          ) : qty > 1 ? (
                            <span className="ml-1 text-xs font-normal text-muted-foreground">
                              {qty} × {formatBRL(item.unitPrice)}
                            </span>
                          ) : null}
                        </p>
                        <div className="mt-1 flex w-fit items-center rounded-md border border-border">
                          <button
                            onClick={() => setQty(product.id, qty - 1, variantId, saleMode)}
                            className="grid size-11 place-items-center hover:text-primary"
                            aria-label={
                              cfg
                                ? `Diminuir ${formatGrams(cfg.stepGrams)} de ${product.name}`
                                : `Diminuir ${product.name}`
                            }
                          >
                            <Minus className="size-4" />
                          </button>
                          <span
                            className="min-w-10 px-1 text-center text-xs font-semibold"
                            aria-live="polite"
                          >
                            {cfg ? `≈${formatGrams(item.estimatedGrams ?? 0)}` : qty}
                          </span>
                          <button
                            onClick={() => setQty(product.id, qty + 1, variantId, saleMode)}
                            className="grid size-11 place-items-center hover:text-primary"
                            aria-label={
                              cfg
                                ? `Adicionar ${formatGrams(cfg.stepGrams)} de ${product.name}`
                                : `Aumentar ${product.name}`
                            }
                          >
                            <Plus className="size-4" />
                          </button>
                        </div>
                      </div>
                      <span className="flex shrink-0 flex-col items-end">
                        <button
                          onClick={() => removeWithUndo(item)}
                          className="grid size-11 place-items-center text-muted-foreground hover:text-primary"
                          aria-label={`Remover ${product.name}${variant ? ` (${variant.name})` : ""}`}
                        >
                          <Trash2 className="size-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => saveForLater(product.id, variantId, saleMode)}
                          className="min-h-11 px-1 text-[11px] font-semibold text-primary hover:underline"
                          aria-label={`Salvar ${product.name} para depois`}
                        >
                          Salvar para depois
                        </button>
                      </span>
                    </li>
                  );
                })}
              </ul>
              <Complements items={suggestions} />
            </div>

            <div className="space-y-2 border-t border-border p-4">
              <CouponField compact />
              <dl className="space-y-1 text-sm">
                <div className="flex justify-between">
                  <dt className="text-muted-foreground">
                    Subtotal{items.some((i) => i.saleMode === "weight") ? " estimado" : ""}
                  </dt>
                  <dd className="font-medium">{formatBRL(subtotal)}</dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-muted-foreground">Entrega</dt>
                  <dd className="font-medium">{delivery === 0 ? "Grátis" : formatBRL(delivery)}</dd>
                </div>
                {offersSavings > 0 && (
                  <div className="flex justify-between">
                    <dt className="text-muted-foreground">Economia nas ofertas (preço “de”)</dt>
                    <dd className="font-medium">−{formatBRL(offersSavings)}</dd>
                  </div>
                )}
                <div className="flex justify-between">
                  <dt className="text-muted-foreground">
                    Desconto
                    {coupon.couponCode
                      ? ` (cupom ${coupon.couponCode}, estimado, confirmado no fechamento)`
                      : ""}
                  </dt>
                  <dd className="font-medium">
                    {estimatedDiscount > 0 ? `−${formatBRL(estimatedDiscount)}` : formatBRL(0)}
                  </dd>
                </div>
                <div className="flex justify-between text-base">
                  <dt className="font-semibold">Total{estimatedDiscount > 0 ? " estimado" : ""}</dt>
                  <dd className="font-bold text-primary">
                    {formatBRL(Math.max(0, subtotal + delivery - estimatedDiscount))}
                  </dd>
                </div>
              </dl>
              <p className="text-xs text-muted-foreground">
                No checkout você pode escolher retirada na loja, sem frete.
              </p>
              <CartSyncStatus />
              {items.some((i) => i.saleMode === "weight") && (
                <p className="text-xs text-muted-foreground">
                  Itens por peso: o valor final é calculado pelo peso efetivamente separado.
                </p>
              )}
              <Link
                to="/carrinho"
                onClick={() => setDrawerOpen(false)}
                className="block rounded-lg bg-primary px-4 py-3 text-center text-sm font-semibold text-primary-foreground hover:bg-primary-dark"
              >
                Ver carrinho e finalizar
              </Link>
              <button
                onClick={() => setDrawerOpen(false)}
                className="w-full rounded-lg border border-border px-4 py-2.5 text-sm text-foreground hover:bg-muted"
              >
                Salvar e continuar comprando
              </button>
            </div>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}
