import { useState } from "react";
import { createFileRoute, Link, notFound } from "@tanstack/react-router";
import { toast } from "sonner";
import { Header } from "@/components/Header";
import { Footer } from "@/components/Footer";
import { ProductImage } from "@/components/ProductImage";
import { ProductCard } from "@/components/ProductCard";
import { routeError } from "@/components/RouteError";
import { useCatalog } from "@/lib/catalog";
import { useCart } from "@/lib/cart";
import type { Catalog } from "@/lib/catalog.functions";
import { formatBRL, isAvailable } from "@/data/products";

export const Route = createFileRoute("/produto/$slug")({
  loader: async ({ params, parentMatchPromise }) => {
    const parent = await parentMatchPromise;
    const catalog = parent?.loaderData as Catalog | undefined;
    if (catalog?.error) throw new Error("Não foi possível carregar o catálogo.");
    const product = catalog?.products.find((p) => p.slug === params.slug);
    if (!product) throw notFound();
    return product;
  },
  head: ({ loaderData: p }) => ({
    meta: [
      { title: p ? `${p.name} | Mercado Matos` : "Produto | Mercado Matos" },
      { name: "description", content: p?.details?.short_description ?? "Veja preço e disponibilidade no Mercado Matos." },
      { property: "og:title", content: p?.name ?? "Mercado Matos" },
      { property: "og:description", content: p?.details?.short_description ?? "Compre no Mercado Matos." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
      ...(p?.imageUrl ? [{ property: "og:image", content: p.imageUrl }] : []),
    ],
  }),
  errorComponent: routeError("produto", "o produto"),
  notFoundComponent: () => <div className="mx-auto max-w-xl p-8"><h1 className="text-xl font-bold">Produto não disponível</h1><Link to="/" className="mt-4 inline-block text-primary">Voltar à loja</Link></div>,
  component: ProductPage,
});

function ProductPage() {
  const p = Route.useLoaderData();
  const { products } = useCatalog();
  const { add, items, setQty } = useCart();
  const [photo, setPhoto] = useState(0);
  const [qty, setQuantity] = useState(1);
  const gallery = p.images?.length ? p.images : p.imageUrl ? [p.imageUrl] : [];
  const currentImage = gallery[photo];
  const related = products.filter((r) => r.id !== p.id && p.relatedIds?.includes(r.id) && isAvailable(r)).slice(0, 4);
  const inCart = items.find((i) => i.product.id === p.id)?.qty ?? 0;
  return <>
    <Header />
    <main className="mx-auto max-w-7xl space-y-8 px-4 py-8">
      <nav aria-label="Caminho de navegação" className="text-sm text-muted-foreground"><Link to="/" className="hover:text-primary">Início</Link> / {p.name}</nav>
      <section className="grid gap-8 md:grid-cols-2">
        <div className="min-w-0">
          <ProductImage product={currentImage ? { ...p, imageUrl: currentImage } : p} priority />
          {gallery.length > 1 && <div className="mt-3 grid grid-cols-5 gap-2" aria-label="Galeria de fotos">
            {gallery.map((url, i) => <button type="button" key={url} aria-label={`Ver foto ${i + 1}`} aria-pressed={i === photo} onClick={() => setPhoto(i)} className={`rounded-lg border p-1 ${i === photo ? "border-primary" : "border-border"}`}><ProductImage product={{ ...p, imageUrl: url }} compact /></button>)}
          </div>}
        </div>
        <div className="space-y-5">
          <p className="text-sm font-medium text-muted-foreground">{p.brand}</p>
          <h1 className="text-2xl font-bold sm:text-3xl">{p.name}</h1>
          <p className="text-sm text-muted-foreground">{p.details?.net_content ?? p.unit}{p.packQty ? ` · ${p.packQty} por embalagem` : ""}</p>
          {p.details?.short_description && <p>{p.details.short_description}</p>}
          <div>{p.oldPrice && <p className="text-sm text-muted-foreground line-through">{formatBRL(p.oldPrice)}</p>}<p className="text-3xl font-bold text-primary">{formatBRL(p.price)} <span className="text-sm font-normal">/{p.unit}</span></p></div>
          <p className="text-sm">{isAvailable(p) ? "Disponível" : "Esgotado"}{inCart ? ` · ${inCart} no carrinho` : ""}</p>
          <div className="flex flex-wrap items-end gap-3">
            <label className="text-sm font-medium">Quantidade<input type="number" min="1" max={Math.max(1, (p.stock ?? 99) - inCart)} value={qty} onChange={(e) => setQuantity(Math.max(1, Math.floor(Number(e.target.value) || 1)))} className="mt-1 block h-11 w-24 rounded-lg border border-input bg-background px-3" /></label>
            <button disabled={!isAvailable(p)} onClick={() => { if (!inCart) add(p); setQty(p.id, inCart + qty); }} className="min-h-11 rounded-lg bg-primary px-6 font-semibold text-primary-foreground disabled:bg-muted disabled:text-muted-foreground">Adicionar ao carrinho</button>
            {inCart > 0 && <button onClick={() => setQty(p.id, 0)} className="min-h-11 rounded-lg border border-border px-4 text-sm">Remover do carrinho</button>}
          </div>
          <button type="button" className="min-h-11 text-sm text-primary underline" onClick={async () => { try { await navigator.clipboard.writeText(window.location.href); toast.success("Link do produto copiado."); } catch { toast.error("Não foi possível copiar o link."); } }}>Copiar link para compartilhar</button>
        </div>
      </section>
      <section className="grid gap-4 sm:grid-cols-2">
        {([
          ["description", "Descrição"], ["manufacturer", "Fabricante"], ["ingredients", "Ingredientes"], ["nutrition", "Informação nutricional"], ["allergens", "Alergênicos"], ["origin", "Origem"], ["storage_info", "Conservação"], ["notes", "Observações"],
        ] as const).map(([k, label]) => p.details?.[k] && <div key={k} className="rounded-xl border border-border bg-card p-5"><h2 className="mb-2 font-semibold">{label}</h2><p className="whitespace-pre-wrap text-sm leading-relaxed text-muted-foreground">{p.details[k]}</p></div>)}
      </section>
      {related.length > 0 && <section><h2 className="mb-4 text-xl font-bold">Produtos relacionados</h2><div className="grid grid-cols-2 gap-4 md:grid-cols-4">{related.map((r) => <ProductCard key={r.id} product={r} />)}</div></section>}
    </main>
    <Footer />
  </>;
}
