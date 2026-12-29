import { useMemo, useState } from "react";
import { STORE_NAME } from "@/config/store";
import { ProductImage } from "@/components/ProductImage";
import { PantrySkeleton } from "@/components/Skeletons";
import { createFileRoute, Link } from "@tanstack/react-router";
import {
  AlertTriangle,
  Archive,
  ArrowDown,
  ArrowUp,
  Clock,
  Minus,
  Plus,
  RotateCcw,
  ShoppingCart,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { Header } from "@/components/Header";
import { Footer } from "@/components/Footer";
import { formatBRL, isAvailable, type Product } from "@/data/products";
import { useCart } from "@/lib/cart";
import { useCatalog } from "@/lib/catalog";
import { compareWithCatalog, type RepurchaseLine } from "@/lib/orders";
import { usePantry, usePantryOrders } from "@/lib/pantry";
import { LOW_STOCK_ALERT, runningOut, type PantryOrder } from "@/lib/pantry-core";
import { routeError } from "@/components/RouteError";

export const Route = createFileRoute("/minha-despensa")({
  head: () => ({
    meta: [
      { name: "robots", content: "noindex, nofollow" },
      { title: `Minha Despensa | ${STORE_NAME}` },
      {
        name: "description",
        content: `Seus produtos de sempre e a recompra dos pedidos anteriores na loja ${STORE_NAME}.`,
      },
      { property: "og:title", content: `Minha Despensa | ${STORE_NAME}` },
      {
        property: "og:description",
        content: "Seus produtos de sempre, prontos para comprar de novo.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: DespensaPage,
  errorComponent: routeError("despensa", "a Minha Despensa"),
});

const SOURCE_LABEL = {
  catalog: "Catálogo",
  order: "Pedido",
  recipe: "Receita",
  subscription: "Recorrência",
} as const;

function DespensaPage() {
  const { add, setDrawerOpen } = useCart();
  const { byId } = useCatalog();
  const pantry = usePantry();
  const orders = usePantryOrders();
  const [review, setReview] = useState<{ title: string; lines: RepurchaseLine[] } | null>(null);

  const list = orders.data ?? [];
  const alerts = useMemo(() => runningOut(list).filter((r) => byId(r.productId)), [list, byId]);
  const lowStock = pantry.entries
    .map((e) => byId(e.productId))
    .filter(
      (p): p is Product => !!p && p.stock != null && p.stock > 0 && p.stock <= LOW_STOCK_ALERT,
    );

  const startReview = (title: string, items: PantryOrder["items"]) =>
    setReview({ title, lines: compareWithCatalog(items, byId) });

  const pantryReview = () =>
    startReview(
      "Itens da despensa",
      pantry.entries.map((e) => {
        const p = byId(e.productId);
        return {
          productId: e.productId,
          name: p?.name ?? "Produto fora do catálogo",
          price: p?.price ?? 0,
          qty: e.qty,
        };
      }),
    );

  const confirm = () => {
    if (!review) return;
    let n = 0;
    for (const l of review.lines) {
      const p = byId(l.item.productId);
      if (!p || l.status === "unavailable" || !isAvailable(p)) continue;
      for (let k = 0; k < l.item.qty; k++) add(p);
      n++;
    }
    setReview(null);
    toast.success(`${n} produto(s) adicionados ao carrinho.`, {
      action: { label: "Ver carrinho", onClick: () => setDrawerOpen(true) },
    });
  };

  const setReviewQty = (id: string, qty: number) =>
    setReview(
      (r) =>
        r && {
          ...r,
          lines: r.lines.map((l) =>
            l.item.productId === id
              ? { ...l, item: { ...l.item, qty: Math.max(1, Math.min(99, qty)) } }
              : l,
          ),
        },
    );

  const box = "mt-6 rounded-xl border border-border bg-card p-5";
  const primaryBtn =
    "inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground hover:bg-primary-dark disabled:opacity-50";
  const outlineBtn =
    "inline-flex items-center gap-1 rounded-lg border border-input px-3 py-1.5 text-xs font-semibold hover:bg-accent";
  const last = list[0];

  return (
    <div className="min-h-screen bg-background">
      <Header />
      <main className="mx-auto max-w-3xl px-4 py-8">
        <h1 className="flex items-center gap-2 text-2xl font-bold">
          <Archive className="size-6 text-primary" /> Minha Despensa
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          {pantry.signedIn ? (
            "Sua despensa fica salva na sua conta e aparece em qualquer aparelho."
          ) : (
            <>
              Como visitante, sua despensa fica só neste aparelho.{" "}
              <Link to="/conta" className="font-semibold text-primary underline">
                Entre na sua conta
              </Link>{" "}
              para guardá-la e ver seus pedidos.
            </>
          )}
        </p>

        {pantry.loading || orders.isLoading ? (
          <PantrySkeleton />
        ) : (
          <>
            {(alerts.length > 0 || lowStock.length > 0) && (
              <section className={box} aria-label="Alertas">
                <h2 className="font-semibold">Alertas</h2>
                <ul className="mt-2 space-y-1.5 text-sm">
                  {alerts.map((a) => (
                    <li key={a.productId} className="flex items-center gap-2">
                      <Clock className="size-4 text-primary" />
                      <span className="flex-1">
                        <b>{a.name}</b> pode estar acabando — você costuma comprar a cada{" "}
                        {a.avgDays} dias e a última foi há {a.daysSince}.
                      </span>
                      <button
                        className={outlineBtn}
                        onClick={() => {
                          const p = byId(a.productId);
                          if (p) add(p);
                        }}
                      >
                        Comprar
                      </button>
                    </li>
                  ))}
                  {lowStock.map((p) => (
                    <li key={p.id} className="flex items-center gap-2">
                      <AlertTriangle className="size-4 text-destructive" />
                      <span className="flex-1">
                        <b>{p.name}</b>: restam só {p.stock} na loja.
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            <section className={box}>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h2 className="font-semibold">Meus produtos de sempre ({pantry.entries.length})</h2>
                <button
                  className={primaryBtn}
                  disabled={!pantry.entries.length}
                  onClick={pantryReview}
                >
                  <ShoppingCart className="size-4" /> Adicionar todos ao carrinho
                </button>
              </div>
              {!pantry.entries.length ? (
                <p className="mt-3 text-sm text-muted-foreground">
                  Use "Salvar na despensa" nos produtos, nas receitas, nas recorrências ou nos
                  pedidos abaixo.
                </p>
              ) : (
                <ul className="mt-3 divide-y divide-border">
                  {pantry.entries.map((e) => {
                    const p = byId(e.productId);
                    const off = !p || !isAvailable(p);
                    return (
                      <li key={e.productId} className="flex items-center gap-3 py-2.5 text-sm">
                        {p ? (
                          <span className="size-10 shrink-0 overflow-hidden rounded-md" aria-hidden>
                            <ProductImage product={p} compact />
                          </span>
                        ) : (
                          <span className="text-xl" aria-hidden>
                            📦
                          </span>
                        )}
                        <span className="min-w-0 flex-1">
                          <span className="block truncate">
                            {p?.name ?? "Produto fora do catálogo"}
                          </span>
                          <span className="text-xs text-muted-foreground">
                            {off ? "Indisponível no momento" : formatBRL(p.price)} ·{" "}
                            {SOURCE_LABEL[e.source]}
                          </span>
                        </span>
                        <div className="flex items-center rounded-lg border border-border">
                          <button
                            aria-label="Diminuir"
                            className="p-1.5"
                            onClick={() => pantry.setQty(e, e.qty - 1)}
                          >
                            <Minus className="size-3.5" />
                          </button>
                          <span className="w-6 text-center">{e.qty}</span>
                          <button
                            aria-label="Aumentar"
                            className="p-1.5"
                            onClick={() => pantry.setQty(e, e.qty + 1)}
                          >
                            <Plus className="size-3.5" />
                          </button>
                        </div>
                        <button
                          aria-label={`Tirar ${p?.name ?? "produto"} da despensa`}
                          className="p-1.5 text-muted-foreground hover:text-destructive"
                          onClick={() => pantry.remove(e.productId)}
                        >
                          <Trash2 className="size-4" />
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>

            <section className={box}>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h2 className="font-semibold">Pedidos anteriores</h2>
                {last && (
                  <button
                    className={primaryBtn}
                    onClick={() => startReview("Última compra", last.items)}
                  >
                    <RotateCcw className="size-4" /> Repetir última compra
                  </button>
                )}
              </div>
              {!list.length ? (
                <div className="mt-3 text-sm text-muted-foreground">
                  Você ainda não tem compras anteriores.{" "}
                  <Link to="/" className="font-semibold text-primary underline">
                    Começar a comprar
                  </Link>
                </div>
              ) : (
                <ul className="mt-3 space-y-3">
                  {list.map((o) => (
                    <li key={o.id} className="rounded-lg border border-border p-3 text-sm">
                      <p>
                        <b>{o.label}</b> · {new Date(o.createdAt).toLocaleDateString("pt-BR")} ·{" "}
                        {formatBRL(o.total)} · {o.items.length} itens
                      </p>
                      <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">
                        {o.items.map((i) => `${i.qty}x ${i.name}`).join(", ")}
                      </p>
                      <div className="mt-2 flex flex-wrap gap-2">
                        <button
                          className={outlineBtn}
                          onClick={() => startReview(o.label, o.items)}
                        >
                          <RotateCcw className="size-3.5" /> Comprar de novo
                        </button>
                        <button
                          className={outlineBtn}
                          onClick={() =>
                            pantry.addMany(
                              o.items.map((i) => ({ productId: i.productId, qty: i.qty })),
                              "order",
                            )
                          }
                        >
                          <Archive className="size-3.5" /> Salvar itens na despensa
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>
            <p className="mt-4 text-xs text-muted-foreground">
              Avisos de validade aparecerão aqui quando a loja informar a validade dos produtos.
            </p>
          </>
        )}

        {review && (
          <section
            className="mt-6 rounded-xl border border-primary/40 bg-card p-5"
            aria-live="polite"
          >
            <h2 className="font-semibold">Confira antes de adicionar — {review.title}</h2>
            <ul className="mt-3 space-y-2 text-sm">
              {review.lines.map((l) => (
                <li key={l.item.productId} className="flex items-center gap-2">
                  {l.status === "unavailable" ? (
                    <AlertTriangle className="size-4 text-destructive" />
                  ) : l.status === "price-up" ? (
                    <ArrowUp className="size-4 text-destructive" />
                  ) : l.status === "price-down" ? (
                    <ArrowDown className="size-4 text-primary" />
                  ) : (
                    <span className="size-4" />
                  )}
                  {l.status !== "unavailable" && (
                    <input
                      type="number"
                      min={1}
                      max={99}
                      aria-label={`Quantidade de ${l.item.name}`}
                      value={l.item.qty}
                      onChange={(e) => setReviewQty(l.item.productId, Number(e.target.value))}
                      className="w-14 rounded border border-input bg-background px-1 py-0.5"
                    />
                  )}
                  <span className="flex-1">{l.item.name}</span>
                  <span className="text-xs text-muted-foreground">
                    {l.status === "unavailable"
                      ? "Indisponível — não será adicionado"
                      : l.status === "ok"
                        ? formatBRL(l.currentPrice!)
                        : `${l.status === "price-up" ? "Subiu" : "Baixou"}: ${formatBRL(l.item.price)} → ${formatBRL(l.currentPrice!)}`}
                  </span>
                </li>
              ))}
            </ul>
            <div className="mt-4 flex gap-2">
              <button
                onClick={confirm}
                disabled={review.lines.every((l) => l.status === "unavailable")}
                className="flex-1 rounded-lg bg-primary px-4 py-2.5 text-sm font-semibold text-primary-foreground hover:bg-primary-dark disabled:opacity-50"
              >
                Confirmar e adicionar ao carrinho
              </button>
              <button
                onClick={() => setReview(null)}
                className="rounded-lg border border-border px-4 py-2.5 text-sm hover:bg-muted"
              >
                Cancelar
              </button>
            </div>
          </section>
        )}
      </main>
      <Footer />
    </div>
  );
}
