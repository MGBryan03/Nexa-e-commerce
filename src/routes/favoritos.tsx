import { useMemo, useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { BellRing, Heart, Search, ShoppingCart, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { STORE_NAME } from "@/config/store";
import { seoHead } from "@/lib/seo";
import { Footer } from "@/components/Footer";
import { Header } from "@/components/Header";
import { ProductImage } from "@/components/ProductImage";
import { routeError } from "@/components/RouteError";
import { AddToListButton, runListAction } from "@/components/lists-ui";
import { Switch } from "@/components/ui/switch";
import { formatBRL, isAvailable, type Product } from "@/data/products";
import { useCart } from "@/lib/cart";
import { useCatalog, useEnsureProducts } from "@/lib/catalog";
import { useFavoritesLists } from "@/lib/lists";
import { getSaleMode, getVariants } from "@/lib/product-sale";

export const Route = createFileRoute("/favoritos")({
  head: () =>
    seoHead({
      title: `Favoritos | ${STORE_NAME}`,
      description: `Seus produtos favoritos na loja ${STORE_NAME}, com preço e disponibilidade atuais.`,
      noindex: true,
    }),
  component: FavoritosPage,
  errorComponent: routeError("favoritos", "os favoritos"),
});

type Availability = "all" | "available" | "unavailable";

function FavoritosPage() {
  const api = useFavoritesLists();
  const { byId, categories, ready } = useCatalog();
  const { add, setDrawerOpen } = useCart();
  const [q, setQ] = useState("");
  const [availability, setAvailability] = useState<Availability>("all");
  const [category, setCategory] = useState("all");

  useEnsureProducts((api.favorites ?? []).map((f) => f.productId));
  const rows = useMemo(
    () =>
      (api.favorites ?? []).map((fav) => {
        const product = byId(fav.productId);
        return { fav, product, available: !!product && isAvailable(product) };
      }),
    [api.favorites, byId],
  );

  const presentCategories = useMemo(() => {
    const slugs = new Set(rows.map((r) => r.product?.category).filter(Boolean));
    return categories.filter((c) => slugs.has(c.slug));
  }, [rows, categories]);

  const visible = rows.filter(({ product, available }) => {
    if (availability === "available" && !available) return false;
    if (availability === "unavailable" && available) return false;
    if (category !== "all" && product?.category !== category) return false;
    const term = q.trim().toLowerCase();
    if (term && !(product?.name ?? "").toLowerCase().includes(term)) return false;
    return true;
  });

  const addToCart = (product: Product) => {
    if (add(product, { saleMode: getSaleMode(product), silent: true }) === 0) {
      toast.error(`${product.name} não pôde ser adicionado agora.`);
      return;
    }
    toast.success(`${product.name} adicionado ao carrinho.`, {
      action: { label: "Ver carrinho", onClick: () => setDrawerOpen(true) },
    });
  };

  const addAllAvailable = () => {
    let added = 0;
    const skipped: string[] = [];
    for (const { product, available } of visible) {
      if (!product || !available) {
        skipped.push(product?.name ?? "Produto fora do catálogo");
        continue;
      }
      if (getVariants(product).length > 0) {
        skipped.push(`${product.name} (escolha a opção na página do produto)`);
        continue;
      }
      if (add(product, { saleMode: getSaleMode(product), silent: true }) > 0) added++;
      else skipped.push(`${product.name} (limite do carrinho/estoque)`);
    }
    toast[added ? "success" : "info"](
      added
        ? `${added} favorito(s) adicionados ao carrinho.${skipped.length ? ` Fora: ${skipped.join("; ")}.` : ""}`
        : "Nenhum favorito disponível para adicionar.",
      added ? { action: { label: "Ver carrinho", onClick: () => setDrawerOpen(true) } } : undefined,
    );
  };

  const inputCls =
    "min-h-11 rounded-lg border border-input bg-background px-3 text-sm outline-none focus:border-primary";

  return (
    <>
      <Header />
      <main id="conteudo" tabIndex={-1} className="mx-auto max-w-7xl px-4 py-6">
        <h1 className="flex items-center gap-2 text-2xl font-bold text-foreground">
          <Heart className="size-6 text-primary" aria-hidden /> Meus favoritos
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Preço e disponibilidade são os atuais do catálogo — podem ter mudado desde que você
          favoritou.
        </p>

        {!api.loading && !api.signedIn && (
          <p className="mt-4 rounded-xl border border-border bg-card p-4 text-sm text-muted-foreground">
            Como visitante, favoritos e listas ficam salvos neste aparelho.{" "}
            <Link to="/conta" className="font-semibold text-primary hover:underline">
              Entre na sua conta
            </Link>{" "}
            para sincronizar entre aparelhos e compartilhar listas por link.
          </p>
        )}

        {!!api.error && !api.loading && (
          <p className="mt-4 rounded-xl border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
            Não foi possível carregar seus dados salvos agora. Recarregue a página para tentar de
            novo — nada foi apagado.
          </p>
        )}

        <div className="mt-5 flex flex-wrap items-center gap-2">
          <label className="relative min-w-52 flex-1 sm:max-w-xs">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden
            />
            <input
              type="search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Buscar nos favoritos…"
              aria-label="Buscar nos favoritos"
              className={`${inputCls} w-full pl-9`}
            />
          </label>
          <select
            value={availability}
            onChange={(e) => setAvailability(e.target.value as Availability)}
            aria-label="Filtrar por disponibilidade"
            className={inputCls}
          >
            <option value="all">Todos</option>
            <option value="available">Disponíveis</option>
            <option value="unavailable">Esgotados / fora do catálogo</option>
          </select>
          <select
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            aria-label="Filtrar por categoria"
            className={inputCls}
          >
            <option value="all">Todas as categorias</option>
            {presentCategories.map((c) => (
              <option key={c.slug} value={c.slug}>
                {c.name}
              </option>
            ))}
          </select>
          {visible.some((r) => r.available) && (
            <button
              type="button"
              onClick={addAllAvailable}
              className="inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-primary px-4 text-sm font-semibold text-primary-foreground hover:bg-primary-dark"
            >
              <ShoppingCart className="size-4" aria-hidden /> Adicionar disponíveis ao carrinho
            </button>
          )}
        </div>

        <p className="mt-4 flex items-start gap-2 rounded-xl border border-border bg-muted/60 p-3 text-xs text-muted-foreground">
          <BellRing className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span>
            Os alertas abaixo guardam só a sua preferência: o envio de avisos (e-mail/push) ainda
            não está configurado nesta loja, então nenhum aviso será enviado por enquanto.
          </span>
        </p>

        {api.loading || !ready ? (
          <p className="mt-8 text-sm text-muted-foreground" aria-live="polite">
            Carregando seus favoritos…
          </p>
        ) : rows.length === 0 ? (
          <div className="mt-8 rounded-xl border border-border bg-card p-8 text-center">
            <Heart className="mx-auto size-10 text-muted-foreground" aria-hidden />
            <p className="mt-3 font-semibold text-foreground">Nenhum favorito ainda</p>
            <p className="mt-1 text-sm text-muted-foreground">
              Toque no coração de um produto para guardá-lo aqui.
            </p>
            <Link
              to="/"
              className="mt-4 inline-flex min-h-11 items-center rounded-lg bg-primary px-4 text-sm font-semibold text-primary-foreground hover:bg-primary-dark"
            >
              Ver produtos
            </Link>
          </div>
        ) : visible.length === 0 ? (
          <p className="mt-8 text-sm text-muted-foreground">
            Nenhum favorito combina com esses filtros.
          </p>
        ) : (
          <ul className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {visible.map(({ fav, product, available }) => (
              <li
                key={fav.productId}
                className="flex flex-col rounded-xl border border-border bg-card p-4"
              >
                {product ? (
                  <>
                    <div className="flex gap-3">
                      <div className="w-20 shrink-0">
                        {product.slug ? (
                          <Link to="/produto/$slug" params={{ slug: product.slug }}>
                            <ProductImage product={product} compact />
                          </Link>
                        ) : (
                          <ProductImage product={product} compact />
                        )}
                      </div>
                      <div className="min-w-0">
                        <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                          {product.brand}
                          {product.categoryName ? ` · ${product.categoryName}` : ""}
                        </p>
                        <h2 className="line-clamp-2 text-sm font-semibold text-foreground">
                          {product.slug ? (
                            <Link
                              to="/produto/$slug"
                              params={{ slug: product.slug }}
                              className="hover:text-primary"
                            >
                              {product.name}
                            </Link>
                          ) : (
                            product.name
                          )}
                        </h2>
                        <p className="mt-1 text-lg font-bold text-primary">
                          {formatBRL(product.price)}
                          <span className="ml-1 text-xs font-normal text-muted-foreground">
                            /{product.unit} · preço atual
                          </span>
                        </p>
                        {fav.priceAtFavorite != null && fav.priceAtFavorite !== product.price && (
                          <p
                            className={`text-xs font-medium ${
                              product.price < fav.priceAtFavorite
                                ? "text-primary"
                                : "text-muted-foreground"
                            }`}
                          >
                            {product.price < fav.priceAtFavorite ? "Baixou" : "Subiu"}: era{" "}
                            {formatBRL(fav.priceAtFavorite)} quando você favoritou
                          </p>
                        )}
                        <p
                          className={`mt-0.5 text-xs font-semibold ${
                            available ? "text-primary" : "text-destructive"
                          }`}
                        >
                          {available ? "Disponível" : "Esgotado no momento"}
                        </p>
                      </div>
                    </div>

                    <div className="mt-3 space-y-2 border-t border-border pt-3">
                      <label className="flex items-center justify-between gap-3 text-sm text-foreground">
                        Avisar quando voltar ao estoque
                        <Switch
                          checked={!!fav.notifyBackInStock}
                          onCheckedChange={(v) =>
                            void runListAction(
                              () => api.setAlert(fav.productId, { notifyBackInStock: v }),
                              { error: "Não foi possível salvar o alerta. Tente novamente." },
                            )
                          }
                          aria-label={`Avisar quando ${product.name} voltar ao estoque`}
                        />
                      </label>
                      <label className="flex items-center justify-between gap-3 text-sm text-foreground">
                        Avisar se o preço baixar
                        <Switch
                          checked={!!fav.notifyPriceDrop}
                          onCheckedChange={(v) =>
                            void runListAction(
                              () => api.setAlert(fav.productId, { notifyPriceDrop: v }),
                              { error: "Não foi possível salvar o alerta. Tente novamente." },
                            )
                          }
                          aria-label={`Avisar se o preço de ${product.name} baixar`}
                        />
                      </label>
                    </div>

                    <div className="mt-auto flex flex-wrap items-center gap-2 pt-4">
                      {available && getVariants(product).length > 0 && product.slug ? (
                        <Link
                          to="/produto/$slug"
                          params={{ slug: product.slug }}
                          className="inline-flex min-h-11 flex-1 items-center justify-center rounded-lg bg-primary px-3 text-sm font-semibold text-primary-foreground hover:bg-primary-dark"
                        >
                          Escolher opção
                        </Link>
                      ) : (
                        <button
                          type="button"
                          disabled={!available}
                          onClick={() => addToCart(product)}
                          className="inline-flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-lg bg-primary px-3 text-sm font-semibold text-primary-foreground hover:bg-primary-dark disabled:bg-muted disabled:text-muted-foreground"
                        >
                          <ShoppingCart className="size-4" aria-hidden />
                          {available ? "Adicionar ao carrinho" : "Esgotado"}
                        </button>
                      )}
                      <AddToListButton product={product} labeled />
                      <button
                        type="button"
                        onClick={() =>
                          void runListAction(() => api.toggleFavorite(product), {
                            success: "Removido dos favoritos",
                            error: "Não foi possível remover. Tente novamente.",
                          })
                        }
                        aria-label={`Remover ${product.name} dos favoritos`}
                        className="grid size-11 place-items-center rounded-lg border border-border text-muted-foreground hover:border-destructive hover:text-destructive"
                      >
                        <Trash2 className="size-4" aria-hidden />
                      </button>
                    </div>
                  </>
                ) : (
                  <div className="flex flex-1 flex-col">
                    <h2 className="text-sm font-semibold text-foreground">
                      Produto fora do catálogo
                    </h2>
                    <p className="mt-1 text-sm text-muted-foreground">
                      Este favorito não está mais à venda nesta loja.
                    </p>
                    <button
                      type="button"
                      onClick={() =>
                        void runListAction(() => api.toggleFavorite(fav.productId), {
                          success: "Removido dos favoritos",
                          error: "Não foi possível remover. Tente novamente.",
                        })
                      }
                      className="mt-auto inline-flex min-h-11 items-center justify-center gap-1.5 self-start rounded-lg border border-border px-3 text-sm font-medium text-muted-foreground hover:border-destructive hover:text-destructive"
                    >
                      <Trash2 className="size-4" aria-hidden /> Remover favorito
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </main>
      <Footer />
    </>
  );
}
