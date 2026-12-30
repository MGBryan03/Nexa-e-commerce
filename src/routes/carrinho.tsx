import { useState } from "react";
import { STORE_NAME } from "@/config/store";
import { seoHead } from "@/lib/seo";
import { ProductImage } from "@/components/ProductImage";
import {
  CartNotices,
  CartSyncStatus,
  PendingCartItems,
  SavedForLaterList,
  UnavailableItems,
  useRemoveWithUndo,
} from "@/components/CartNotices";
import { toast } from "sonner";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Minus, Plus, Trash2 } from "lucide-react";
import { Header } from "@/components/Header";
import { Footer } from "@/components/Footer";
import { formatBRL } from "@/data/products";
import { calcDelivery } from "@/lib/shipping";
import { useDeliveryConfig } from "@/lib/catalog";
import { FreeShippingBar } from "@/components/FreeShippingBar";
import { useCart } from "@/lib/cart";
import {
  CheckoutScheduler,
  type Fulfillment,
  type PlacedOrder,
} from "@/components/CheckoutScheduler";
import { cartLineKey } from "@/lib/cart-core";
import { formatGrams, getWeightConfig } from "@/lib/product-sale";
import { routeError } from "@/components/RouteError";
import { SectionBoundary } from "@/components/SectionBoundary";
import { PromotionConditions, legacySavings, useCouponEstimate } from "@/components/promo-ui";
import { CartEnhancements } from "@/components/CartEnhancements";

export const Route = createFileRoute("/carrinho")({
  head: () =>
    seoHead({
      title: `Carrinho e checkout | ${STORE_NAME}`,
      description: `Confira seus produtos e finalize o pedido na loja ${STORE_NAME}.`,
      noindex: true,
    }),
  component: CarrinhoPage,
  errorComponent: routeError("carrinho", "o carrinho"),
});

function CarrinhoPage() {
  const {
    items,
    unavailable,
    pendingItems,
    savedForLater,
    saveForLater,
    setQty,
    add,
    subtotal,
    clearOrdered,
  } = useCart();
  const removeWithUndo = useRemoveWithUndo();
  const [sent, setSent] = useState<PlacedOrder | null>(null);
  const [fulfillment, setFulfillment] = useState<Fulfillment>("delivery");
  const cfg = useDeliveryConfig();
  const delivery = fulfillment === "pickup" ? 0 : calcDelivery(subtotal, cfg);

  const clearWithUndo = () => {
    const snapshot = items;
    // Indisponíveis ficam: o desfazer não conseguiria readicioná-los.
    clearOrdered(
      items.map((i) =>
        cartLineKey({ id: i.product.id, variantId: i.variantId, saleMode: i.saleMode }),
      ),
    );
    toast(
      unavailable.length ? "Itens disponíveis removidos (esgotados mantidos)" : "Carrinho limpo",
      {
        duration: 6000,
        action: {
          label: "Desfazer",
          onClick: () =>
            snapshot.forEach((i) =>
              add(i.product, {
                ...(i.variantId ? { variantId: i.variantId } : {}),
                saleMode: i.saleMode,
                qty: i.qty,
              }),
            ),
        },
      },
    );
  };
  const total = subtotal + delivery;
  const coupon = useCouponEstimate();
  const estimatedDiscount = (coupon.discountCents + coupon.shippingDiscountCents) / 100;
  const offersSavings = legacySavings(items);

  return (
    <div className="min-h-screen bg-background">
      <Header />
      <main id="conteudo" tabIndex={-1} className="mx-auto max-w-7xl px-4 py-8">
        <h1 className="text-2xl font-bold text-foreground">Meu carrinho</h1>
        <CartSyncStatus className="mt-1" />

        {sent && (
          <section
            aria-label="Comprovante do pedido"
            className="mt-4 rounded-xl border border-primary/30 bg-accent p-4 text-sm text-accent-foreground"
          >
            <p className="text-xs font-medium">Etapa 6 de 6 — Comprovante</p>
            <p className="mt-1">
              <strong>Pedido {sent.orderNumber} registrado</strong> — total {formatBRL(sent.total)}.
              Ele aguarda a confirmação da loja, que vai conferir o estoque, o horário de{" "}
              {sent.fulfillment === "pickup" ? "retirada" : "entrega"} e o pagamento
              {sent.paymentLabel ? ` (${sent.paymentLabel})` : ""}. Nenhum valor foi cobrado agora.
            </p>
            {sent.dateLabel && (
              <p className="mt-1">
                {sent.fulfillment === "pickup" ? "Retirada" : "Entrega"} solicitada:{" "}
                {sent.dateLabel}
                {sent.slotLabel ? `, das ${sent.slotLabel}` : ""}.
              </p>
            )}
            {sent.guestToken && (
              <p className="mt-2 rounded-lg border border-primary/30 bg-background p-3 text-foreground">
                Guarde seu código de acompanhamento:{" "}
                <strong className="break-all">{sent.guestToken}</strong>{" "}
                <a
                  className="font-semibold underline"
                  href={`/meus-pedidos?token=${encodeURIComponent(sent.guestToken)}`}
                >
                  Acompanhar pedido
                </a>
              </p>
            )}
            <div className="mt-3 flex flex-wrap gap-2">
              <a
                href={sent.whatsappUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex min-h-11 items-center rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground hover:bg-primary-dark"
              >
                Enviar resumo pelo WhatsApp
              </a>
              <Link
                to="/"
                className="inline-flex min-h-11 items-center rounded-lg border border-primary/40 px-4 py-2 text-sm font-semibold hover:bg-background"
              >
                Continuar comprando
              </Link>
              <button
                type="button"
                onClick={() => setSent(null)}
                className="inline-flex min-h-11 items-center px-2 text-sm font-semibold hover:underline"
              >
                Fechar comprovante
              </button>
            </div>
          </section>
        )}

        <div className="mt-4">
          <CartNotices hideUnavailable />
        </div>

        {items.length === 0 &&
        unavailable.length === 0 &&
        pendingItems.length === 0 &&
        savedForLater.length === 0 ? (
          sent ? null : (
            <div className="mt-8 rounded-xl border border-border bg-card p-10 text-center">
              <p className="text-muted-foreground">Seu carrinho está vazio.</p>
              <Link
                to="/"
                className="mt-4 inline-flex rounded-lg bg-primary px-5 py-2.5 text-sm font-semibold text-primary-foreground hover:bg-primary-dark"
              >
                Continuar comprando
              </Link>
            </div>
          )
        ) : (
          <div className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_380px]">
            <div className="min-w-0 space-y-3">
              {fulfillment === "delivery" && <FreeShippingBar subtotal={subtotal} />}
              <PromotionConditions />
              <UnavailableItems />
              <PendingCartItems />
              <SavedForLaterList />
              <CartEnhancements offersSavings={offersSavings} couponSavings={estimatedDiscount} />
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
                        type="button"
                        onClick={() => saveForLater(product.id, variantId, saleMode)}
                        className="min-h-11 px-1 text-xs font-semibold text-primary hover:underline"
                        aria-label={`Salvar ${product.name} para depois`}
                      >
                        Salvar para depois
                      </button>
                      <button
                        onClick={() => removeWithUndo(item)}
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
                {fulfillment === "pickup"
                  ? "Retirada na loja: sem frete. "
                  : cfg.freeThreshold != null &&
                    `Entrega grátis em pedidos acima de ${formatBRL(cfg.freeThreshold)}. `}
                {cfg.minOrder > 0 && `Pedido mínimo: ${formatBRL(cfg.minOrder)}.`}
              </p>
              <SectionBoundary area="checkout" label="a finalização do pedido" compact>
                <CheckoutScheduler
                  delivery={delivery}
                  onSent={setSent}
                  onFulfillmentChange={setFulfillment}
                />
              </SectionBoundary>

              <Link
                to="/"
                className="mt-4 block rounded-lg border border-border px-4 py-2.5 text-center text-sm font-medium text-foreground hover:bg-muted"
              >
                Salvar e continuar comprando
              </Link>
              <CartSyncStatus className="mt-2" />
              <button
                onClick={clearWithUndo}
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
