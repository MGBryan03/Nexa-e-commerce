import { useState } from "react";
import { STORE_NAME } from "@/config/store";
import { ProductImage } from "@/components/ProductImage";
import { CartNotices } from "@/components/CartNotices";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Minus, Plus, Trash2 } from "lucide-react";
import { Header } from "@/components/Header";
import { Footer } from "@/components/Footer";
import { formatBRL } from "@/data/products";
import { calcDelivery } from "@/lib/shipping";
import { useDeliveryConfig } from "@/lib/catalog";
import { FreeShippingBar } from "@/components/FreeShippingBar";
import { useCart } from "@/lib/cart";
import { CheckoutScheduler, type PlacedOrder } from "@/components/CheckoutScheduler";
import { cartLineKey } from "@/lib/cart-core";
import { formatGrams, getWeightConfig } from "@/lib/product-sale";
import { routeError } from "@/components/RouteError";
import { SectionBoundary } from "@/components/SectionBoundary";
import { PromotionConditions, legacySavings, useCouponEstimate } from "@/components/promo-ui";

export const Route = createFileRoute("/carrinho")({
  head: () => ({
    meta: [
      { name: "robots", content: "noindex, nofollow" },
      { title: `Carrinho e checkout | ${STORE_NAME}` },
      {
        name: "description",
        content: `Confira seus produtos e finalize o pedido pelo WhatsApp na loja ${STORE_NAME}.`,
      },
      { property: "og:title", content: `Carrinho e checkout | ${STORE_NAME}` },
      {
        property: "og:description",
        content: `Finalize suas compras da loja ${STORE_NAME} em poucos cliques.`,
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: CarrinhoPage,
  errorComponent: routeError("carrinho", "o carrinho"),
});

function CarrinhoPage() {
  const { items, setQty, remove, subtotal, clear } = useCart();
  const [sent, setSent] = useState<PlacedOrder | null>(null);
  const cfg = useDeliveryConfig();
  const delivery = calcDelivery(subtotal, cfg);
  const total = subtotal + delivery;
  const coupon = useCouponEstimate();
  const estimatedDiscount = (coupon.discountCents + coupon.shippingDiscountCents) / 100;
  const offersSavings = legacySavings(items);

  return (
    <div className="min-h-screen bg-background">
      <Header />
      <main className="mx-auto max-w-7xl px-4 py-8">
        <h1 className="text-2xl font-bold text-foreground">Meu carrinho</h1>

        {sent && (
          <div className="mt-4 rounded-xl border border-primary/30 bg-accent p-4 text-sm text-accent-foreground">
            <p>
              <strong>Pedido {sent.orderNumber} registrado</strong> — total {formatBRL(sent.total)}.
              Ele aguarda a confirmação da loja, que vai conferir o horário de entrega e o
              pagamento.
            </p>
            <a
              href={sent.whatsappUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="mt-3 inline-flex rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground hover:bg-primary-dark"
            >
              Enviar resumo pelo WhatsApp
            </a>
          </div>
        )}

        <div className="mt-4">
          <CartNotices />
        </div>

        {items.length === 0 ? (
          <div className="mt-8 rounded-xl border border-border bg-card p-10 text-center">
            <p className="text-muted-foreground">Seu carrinho está vazio.</p>
            <Link
              to="/"
              className="mt-4 inline-flex rounded-lg bg-primary px-5 py-2.5 text-sm font-semibold text-primary-foreground hover:bg-primary-dark"
            >
              Continuar comprando
            </Link>
          </div>
        ) : (
          <div className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_380px]">
            <div className="min-w-0 space-y-3">
              <FreeShippingBar subtotal={subtotal} />
              <PromotionConditions />
              <ul className="space-y-3">
                {items.map((item) => {
                  const { product, qty, variant, variantId, saleMode } = item;
                  const cfg = saleMode === "weight" ? getWeightConfig(product, variant) : null;
                  return (
                    <li
                      key={cartLineKey({ id: product.id, variantId, saleMode })}
                      className="flex flex-wrap items-center gap-3 rounded-xl sm:flex-nowrap sm:gap-4 border border-border bg-card p-3"
                    >
                      <div className="size-16 shrink-0 overflow-hidden rounded-lg" aria-hidden>
                        <ProductImage product={product} compact />
                      </div>
                      <div className="min-w-0 flex-1 basis-[calc(100%-5rem)] sm:basis-auto">
                        <p className="truncate text-sm font-medium text-foreground">
                          {product.name}
                          {variant && (
                            <span className="text-muted-foreground"> · {variant.name}</span>
                          )}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {cfg
                            ? `${product.brand} · ${formatBRL(item.unitPrice)}/kg · peso estimado, valor final pelo peso separado`
                            : `${product.brand} · ${formatBRL(item.unitPrice)}/${product.unit}`}
                        </p>
                      </div>
                      <div className="ml-auto flex items-center gap-2 rounded-lg border border-border sm:ml-0">
                        <button
                          onClick={() => setQty(product.id, qty - 1, variantId, saleMode)}
                          className="grid size-11 place-items-center text-foreground hover:text-primary sm:size-9"
                          aria-label={
                            cfg ? `Diminuir ${formatGrams(cfg.stepGrams)}` : "Diminuir quantidade"
                          }
                        >
                          <Minus className="size-4" />
                        </button>
                        <span
                          className="min-w-12 text-center text-sm font-semibold"
                          aria-live="polite"
                        >
                          {cfg ? `≈${formatGrams(item.estimatedGrams ?? 0)}` : qty}
                        </span>
                        <button
                          onClick={() => setQty(product.id, qty + 1, variantId, saleMode)}
                          className="grid size-11 place-items-center text-foreground hover:text-primary sm:size-9"
                          aria-label={
                            cfg ? `Adicionar ${formatGrams(cfg.stepGrams)}` : "Aumentar quantidade"
                          }
                        >
                          <Plus className="size-4" />
                        </button>
                      </div>
                      <p className="w-24 text-right text-sm font-bold text-primary">
                        {formatBRL(item.lineTotal)}
                        {cfg && (
                          <span className="block text-[10px] font-normal text-muted-foreground">
                            estimado
                          </span>
                        )}
                      </p>
                      <button
                        onClick={() => remove(product.id, variantId, saleMode)}
                        className="grid size-11 place-items-center text-muted-foreground hover:text-primary sm:size-9"
                        aria-label={`Remover ${product.name}${variant ? ` (${variant.name})` : ""}`}
                      >
                        <Trash2 className="size-4" />
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>

            <aside className="h-fit min-w-0 rounded-xl border border-border bg-card p-5">
              <h2 className="text-base font-semibold text-foreground">Resumo do pedido</h2>
              <dl className="mt-4 space-y-2 text-sm">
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
                {estimatedDiscount > 0 && (
                  <div className="flex justify-between">
                    <dt className="text-muted-foreground">
                      Cupom {coupon.couponCode} (estimado, confirmado no fechamento)
                    </dt>
                    <dd className="font-medium">−{formatBRL(estimatedDiscount)}</dd>
                  </div>
                )}
                <div className="flex justify-between border-t border-border pt-3 text-base">
                  <dt className="font-semibold">Total{estimatedDiscount > 0 ? " estimado" : ""}</dt>
                  <dd className="font-bold text-primary">
                    {formatBRL(Math.max(0, total - estimatedDiscount))}
                  </dd>
                </div>
              </dl>
              {items.some((i) => i.saleMode === "weight") && (
                <p className="mt-2 text-xs text-muted-foreground">
                  Itens por peso entram pelo valor estimado; o total final é calculado pelo peso
                  efetivamente separado e qualquer diferença é confirmada com você.
                </p>
              )}
              <p className="mt-2 text-xs text-muted-foreground">
                {cfg.freeThreshold != null &&
                  `Entrega grátis em pedidos acima de ${formatBRL(cfg.freeThreshold)}. `}
                {cfg.minOrder > 0 && `Pedido mínimo: ${formatBRL(cfg.minOrder)}.`}
              </p>
              <SectionBoundary area="checkout" label="a finalização do pedido" compact>
                <CheckoutScheduler delivery={delivery} onSent={setSent} />
              </SectionBoundary>

              <button
                onClick={clear}
                className="mt-2 w-full rounded-lg border border-border px-4 py-2.5 text-sm text-muted-foreground hover:text-foreground"
              >
                Limpar carrinho
              </button>
            </aside>
          </div>
        )}
      </main>
      <Footer />
    </div>
  );
}
