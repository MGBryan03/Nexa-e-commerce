import { useMemo, useState } from "react";
import { STORE_NAME } from "@/config/store";
import { createFileRoute, Link, notFound } from "@tanstack/react-router";
import { ChevronLeft, ChevronRight, Minus, Plus, Share2 } from "lucide-react";
import { toast } from "sonner";
import { Header } from "@/components/Header";
import { Footer } from "@/components/Footer";
import { ProductImage } from "@/components/ProductImage";
import { ProductCard } from "@/components/ProductCard";
import { AddToListButton, FavoriteButton } from "@/components/lists-ui";
import { PromotionConditions } from "@/components/promo-ui";
import { routeError } from "@/components/RouteError";
import { registerProducts, useCatalog, useEnsureProducts } from "@/lib/catalog";
import { getProductBySlug } from "@/lib/catalog.functions";
import { Breadcrumbs } from "@/components/Breadcrumbs";
import { breadcrumbJsonLd, jsonLdScript, productJsonLd, seoHead } from "@/lib/seo";
import { useEffect } from "react";
import { useCart } from "@/lib/cart";
import { formatBRL, isAvailable } from "@/data/products";
import {
  defaultVariant,
  estimatedGrams,
  formatGrams,
  getSaleMode,
  getSubcategory,
  getVariants,
  getVolumeMl,
  getWeightConfig,
  getWeightGrams,
  isVariantAvailable,
  maxWeightQty,
  minWeightQty,
  weightLineTotal,
  weightNotice,
} from "@/lib/product-sale";

export const Route = createFileRoute("/produto/$slug")({
  // Fase 37: busca só este produto (+ relacionados) no servidor — SSR com
  // preço/estoque reais no HTML, sem depender do catálogo inteiro no root.
  loader: async ({ params, parentMatchPromise }) => {
    const parent = await parentMatchPromise;
    const catalog = parent?.loaderData as
      { categories?: { slug: string; name: string }[]; error?: boolean } | undefined;
    const { product, related } = await getProductBySlug({ data: { slug: params.slug } });
    if (!product) {
      if (catalog?.error) throw new Error("Não foi possível carregar o catálogo.");
      throw notFound();
    }
    const categoryName = catalog?.categories?.find((c) => c.slug === product.category)?.name;
    return { product, related, ...(categoryName ? { categoryName } : {}) };
  },
  head: ({ loaderData: d }) => {
    const p = d?.product;
    if (!p)
      return seoHead({
        title: `Produto | ${STORE_NAME}`,
        description: `Veja preço e disponibilidade: ${STORE_NAME}.`,
        noindex: true,
      });
    return {
      ...seoHead({
        title: `${p.name} | ${STORE_NAME}`,
        description:
          p.details?.short_description ??
          p.details?.description ??
          `Compre ${p.name} na ${STORE_NAME} por ${formatBRL(p.price)}.`,
        path: `/produto/${p.slug ?? ""}`,
        type: "product",
        ...(p.images?.[0] || p.imageUrl ? { image: p.images?.[0] ?? p.imageUrl! } : {}),
      }),
      scripts: [
        jsonLdScript(productJsonLd(p, d?.categoryName)),
        jsonLdScript(
          breadcrumbJsonLd([
            { name: "Início", path: "/" },
            ...(d?.categoryName
              ? [{ name: d.categoryName, path: `/categoria/${p.category}` }]
              : []),
            { name: p.name },
          ]),
        ),
      ],
    };
  },
  errorComponent: routeError("produto", "o produto"),
  notFoundComponent: () => (
    <main id="conteudo" tabIndex={-1} className="mx-auto max-w-xl px-4 py-16 text-center">
      <h1 className="text-xl font-bold text-foreground">Produto não disponível</h1>
      <p className="mt-2 text-sm text-muted-foreground">
        Ele pode ter saído do catálogo ou mudado de endereço.
      </p>
      <div className="mt-6 flex flex-wrap justify-center gap-2">
        <Link
          to="/"
          className="inline-flex min-h-11 items-center rounded-md bg-primary px-4 text-sm font-semibold text-primary-foreground"
        >
          Voltar à loja
        </Link>
        <Link
          to="/ofertas"
          className="inline-flex min-h-11 items-center rounded-md border border-input px-4 text-sm font-semibold text-foreground"
        >
          Ver ofertas
        </Link>
      </div>
    </main>
  ),
  component: ProductPage,
});

function ProductPage() {
  const { product: p, related: loaderRelated } = Route.useLoaderData();
  useEffect(() => registerProducts([p, ...loaderRelated]), [p, loaderRelated]);
  useEnsureProducts(p.relatedIds ?? []);
  const { products, categories } = useCatalog();
  const { add, items, setQty, setDrawerOpen } = useCart();
  const [photo, setPhoto] = useState(0);

  const saleMode = getSaleMode(p);
  const variants = useMemo(() => getVariants(p), [p]);
  const [variantId, setVariantId] = useState<string | undefined>(() => defaultVariant(p)?.id);
  const variant = variants.find((v) => v.id === variantId) ?? defaultVariant(p);
  const weightCfg = saleMode === "weight" ? getWeightConfig(p, variant) : null;
  const minQty = weightCfg ? minWeightQty(weightCfg) : 1;
  const maxQty = weightCfg ? maxWeightQty(weightCfg) : (variant?.stock ?? p.stock ?? null);
  // qty = unidades, ou incrementos de peso no modo peso.
  const [qty, setQuantity] = useState(() => (weightCfg ? minWeightQty(weightCfg) : 1));
  const clampQty = (n: number) =>
    Math.min(Math.max(minQty, Math.floor(n) || minQty), maxQty ?? 999);

  const gallery = p.images?.length ? p.images : p.imageUrl ? [p.imageUrl] : [];
  const currentImage = gallery[Math.min(photo, Math.max(0, gallery.length - 1))];
  const subcategory = getSubcategory(p);
  const categoryName = categories.find((c) => c.slug === p.category)?.name;
  const weightGrams = variant?.weightGrams ?? getWeightGrams(p);
  const volumeMl = variant?.volumeMl ?? getVolumeMl(p);

  const related = useMemo(() => {
    const pool = [...loaderRelated, ...products];
    const byRelated = pool.filter(
      (r) => r.id !== p.id && p.relatedIds?.includes(r.id) && isAvailable(r),
    );
    const seen = new Set(byRelated.map((r) => r.id));
    const fallback = pool.filter(
      (r) =>
        r.id !== p.id &&
        !seen.has(r.id) &&
        isAvailable(r) &&
        ((subcategory && getSubcategory(r) === subcategory) || r.category === p.category),
    );
    return [...byRelated, ...fallback].slice(0, 4);
  }, [products, loaderRelated, p, subcategory]);

  const cartLine = items.find(
    (i) =>
      i.product.id === p.id &&
      (i.variantId ?? undefined) === (variant?.id ?? undefined) &&
      i.saleMode === saleMode,
  );
  const inCart = cartLine?.qty ?? 0;
  const available = isAvailable(p) && (!variant || isVariantAvailable(variant));
  const unitPrice = weightCfg ? weightCfg.pricePerKg : (variant?.price ?? p.price);
  const selectionTotal = weightCfg ? weightLineTotal(qty, weightCfg) : qty * unitPrice;

  const share = async () => {
    const url = window.location.href;
    const data = {
      title: `${p.name} | ${STORE_NAME}`,
      text: `Veja ${p.name} na ${STORE_NAME}`,
      url,
    };
    try {
      if (navigator.share) {
        await navigator.share(data);
        return;
      }
      throw new Error("sem compartilhamento nativo");
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") return;
      try {
        await navigator.clipboard.writeText(url);
        toast.success("Link do produto copiado.");
      } catch {
        toast.error("Não foi possível compartilhar o link.");
      }
    }
  };

  return (
    <>
      <Header />
      <main id="conteudo" tabIndex={-1} className="mx-auto max-w-7xl space-y-8 px-4 py-8">
        <Breadcrumbs
          crumbs={[
            { name: "Início", path: "/" },
            ...(categoryName ? [{ name: categoryName, path: `/categoria/${p.category}` }] : []),
            ...(subcategory ? [{ name: subcategory }] : []),
            { name: p.name },
          ]}
        />

        <section className="grid gap-8 md:grid-cols-2">
          <div className="min-w-0">
            <div className="relative">
              <ProductImage
                product={currentImage ? { ...p, imageUrl: currentImage } : p}
                priority
              />
              {gallery.length > 1 && (
                <>
                  <button
                    type="button"
                    aria-label="Foto anterior"
                    onClick={() => setPhoto((i) => (i - 1 + gallery.length) % gallery.length)}
                    className="absolute left-2 top-1/2 grid size-11 -translate-y-1/2 place-items-center rounded-full border border-border bg-background/90 hover:text-primary"
                  >
                    <ChevronLeft className="size-5" />
                  </button>
                  <button
                    type="button"
                    aria-label="Próxima foto"
                    onClick={() => setPhoto((i) => (i + 1) % gallery.length)}
                    className="absolute right-2 top-1/2 grid size-11 -translate-y-1/2 place-items-center rounded-full border border-border bg-background/90 hover:text-primary"
                  >
                    <ChevronRight className="size-5" />
                  </button>
                  <span className="absolute bottom-2 right-2 rounded-full bg-ink/80 px-2 py-0.5 text-xs text-ink-foreground">
                    {Math.min(photo, gallery.length - 1) + 1}/{gallery.length}
                  </span>
                </>
              )}
            </div>
            {gallery.length > 1 && (
              <div className="mt-3 grid grid-cols-5 gap-2" aria-label="Galeria de fotos">
                {gallery.map((url, i) => (
                  <button
                    type="button"
                    key={`${url}-${i}`}
                    aria-label={`Ver foto ${i + 1}`}
                    aria-pressed={i === photo}
                    onClick={() => setPhoto(i)}
                    className={`rounded-lg border p-1 ${i === photo ? "border-primary" : "border-border"}`}
                  >
                    <ProductImage product={{ ...p, imageUrl: url }} compact />
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="space-y-5">
            <p className="text-sm font-medium text-muted-foreground">
              {p.brand}
              {subcategory ? ` · ${subcategory}` : ""}
            </p>
            <h1 className="text-2xl font-bold sm:text-3xl">{p.name}</h1>
            <p className="text-sm text-muted-foreground">
              {[
                p.details?.net_content ?? (weightCfg ? "Venda por peso" : p.unit),
                weightGrams ? formatGrams(weightGrams) : null,
                volumeMl ? `${volumeMl.toLocaleString("pt-BR")} ml` : null,
                p.packQty ? `${p.packQty} por embalagem` : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
            {p.details?.short_description && <p>{p.details.short_description}</p>}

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
                        onClick={() => setVariantId(v.id)}
                        className={`min-h-11 rounded-lg border px-3 py-2 text-left text-sm ${
                          selected
                            ? "border-primary bg-accent font-semibold text-accent-foreground"
                            : "border-border hover:border-primary"
                        } disabled:cursor-not-allowed disabled:opacity-50`}
                      >
                        {v.name}
                        <span className="block text-xs font-normal text-muted-foreground">
                          {ok
                            ? weightCfg
                              ? `${formatBRL(getWeightConfig(p, v).pricePerKg)}/kg`
                              : formatBRL(v.price ?? p.price)
                            : "Esgotado"}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </fieldset>
            )}

            <div>
              {p.oldPrice && !variant?.price && (
                <p className="text-sm text-muted-foreground line-through">
                  {formatBRL(p.oldPrice)}
                </p>
              )}
              <p className="text-3xl font-bold text-primary">
                {formatBRL(unitPrice)}{" "}
                <span className="text-sm font-normal">/{weightCfg ? "kg" : p.unit}</span>
              </p>
              {weightCfg && (
                <p className="mt-1 text-sm text-muted-foreground">
                  Incrementos de {formatGrams(weightCfg.stepGrams)}
                  {weightCfg.maxGrams ? ` · até ${formatGrams(weightCfg.maxGrams)}` : ""} ·{" "}
                  {formatBRL(weightCfg.pricePerKg)}/kg
                </p>
              )}
            </div>

            <PromotionConditions product={{ ...p, subcategory: getSubcategory(p) ?? undefined }} />

            <p className="text-sm">
              {available ? "Disponível" : "Esgotado"}
              {inCart > 0 &&
                (weightCfg
                  ? ` · ≈${formatGrams(estimatedGrams(inCart, weightCfg))} no carrinho`
                  : ` · ${inCart} no carrinho`)}
            </p>

            <div className="flex flex-wrap items-end gap-3">
              <div>
                <span className="text-sm font-medium" id="qty-label">
                  {weightCfg ? "Peso aproximado" : "Quantidade"}
                </span>
                <div
                  className="mt-1 flex items-center rounded-lg border border-input"
                  role="group"
                  aria-labelledby="qty-label"
                >
                  <button
                    type="button"
                    aria-label={
                      weightCfg
                        ? `Diminuir ${formatGrams(weightCfg.stepGrams)}`
                        : "Diminuir quantidade"
                    }
                    disabled={qty <= minQty}
                    onClick={() => setQuantity((q) => clampQty(q - 1))}
                    className="grid size-11 place-items-center hover:text-primary disabled:opacity-40"
                  >
                    <Minus className="size-4" />
                  </button>
                  <span className="min-w-20 text-center text-sm font-bold" aria-live="polite">
                    {weightCfg ? `≈${formatGrams(estimatedGrams(qty, weightCfg))}` : qty}
                  </span>
                  <button
                    type="button"
                    aria-label={
                      weightCfg
                        ? `Adicionar ${formatGrams(weightCfg.stepGrams)}`
                        : "Aumentar quantidade"
                    }
                    disabled={maxQty != null && qty >= maxQty}
                    onClick={() => setQuantity((q) => clampQty(q + 1))}
                    className="grid size-11 place-items-center hover:text-primary disabled:opacity-40"
                  >
                    <Plus className="size-4" />
                  </button>
                </div>
                {weightCfg && (
                  <p className="mt-1 text-xs text-muted-foreground">
                    {qty} × {formatGrams(weightCfg.stepGrams)} · valor estimado{" "}
                    {formatBRL(selectionTotal)}
                  </p>
                )}
              </div>
              <button
                disabled={!available}
                onClick={() => {
                  add(p, { ...(variant ? { variantId: variant.id } : {}), saleMode, qty });
                  setDrawerOpen(true);
                }}
                className="min-h-11 rounded-lg bg-primary px-6 font-semibold text-primary-foreground hover:bg-primary-dark disabled:bg-muted disabled:text-muted-foreground"
              >
                Adicionar ao carrinho · {formatBRL(selectionTotal)}
                {weightCfg ? " (estimado)" : ""}
              </button>
              {inCart > 0 && (
                <button
                  onClick={() => setQty(p.id, 0, variant?.id, saleMode)}
                  className="min-h-11 rounded-lg border border-border px-4 text-sm"
                >
                  Remover do carrinho
                </button>
              )}
            </div>

            {weightCfg && (
              <p className="rounded-lg border border-border bg-muted/60 p-3 text-sm text-muted-foreground">
                {weightNotice(weightCfg)}
              </p>
            )}

            <div className="flex flex-wrap gap-2">
              <FavoriteButton product={p} labeled />
              <AddToListButton product={p} labeled />
            </div>

            <div className="flex flex-wrap gap-4">
              <button
                type="button"
                className="inline-flex min-h-11 items-center gap-1.5 text-sm text-primary underline"
                onClick={share}
              >
                <Share2 className="size-4" /> Compartilhar produto
              </button>
              <a
                className="inline-flex min-h-11 items-center text-sm text-primary underline"
                target="_blank"
                rel="noopener noreferrer"
                href={`https://wa.me/?text=${encodeURIComponent(`${p.name} na ${STORE_NAME}`)}`}
                onClick={(e) => {
                  e.currentTarget.href = `https://wa.me/?text=${encodeURIComponent(`${p.name} na ${STORE_NAME}: ${window.location.href}`)}`;
                }}
              >
                Compartilhar no WhatsApp
              </a>
            </div>
          </div>
        </section>

        <section className="grid gap-4 sm:grid-cols-2">
          {(
            [
              ["description", "Descrição"],
              ["manufacturer", "Fabricante"],
              ["ingredients", "Ingredientes"],
              ["nutrition", "Informação nutricional"],
              ["allergens", "Alergênicos"],
              ["origin", "Origem"],
              ["storage_info", "Conservação"],
              ["notes", "Observações"],
            ] as const
          ).map(
            ([k, label]) =>
              p.details?.[k] && (
                <div key={k} className="rounded-xl border border-border bg-card p-5">
                  <h2 className="mb-2 font-semibold">{label}</h2>
                  <p className="whitespace-pre-wrap text-sm leading-relaxed text-muted-foreground">
                    {p.details[k]}
                  </p>
                </div>
              ),
          )}
        </section>

        {related.length > 0 && (
          <section>
            <h2 className="mb-4 text-xl font-bold">Produtos relacionados</h2>
            <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
              {related.map((r) => (
                <ProductCard key={r.id} product={r} />
              ))}
            </div>
          </section>
        )}
      </main>
      <Footer />
    </>
  );
}
