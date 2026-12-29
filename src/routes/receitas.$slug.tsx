import { useMemo, useState } from "react";
import { STORE_NAME } from "@/config/store";
import { ProductImage } from "@/components/ProductImage";
import { createFileRoute, Link, notFound } from "@tanstack/react-router";
import { routeError } from "@/components/RouteError";
import { SectionBoundary } from "@/components/SectionBoundary";
import {
  AlertTriangle,
  Archive,
  ArrowLeft,
  Check,
  ChefHat,
  Clock,
  Gauge,
  Minus,
  Plus,
  ShoppingBasket,
  Users,
} from "lucide-react";
import { toast } from "sonner";
import { Header } from "@/components/Header";
import { Footer } from "@/components/Footer";
import { ProductCard } from "@/components/ProductCard";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { formatBRL, type Product } from "@/data/products";
import { findRecipe, recipes } from "@/data/recipes";
import { useCart } from "@/lib/cart";
import { useCatalog } from "@/lib/catalog";
import { usePantry } from "@/lib/pantry";
import {
  buildRecipeLines,
  canBuy,
  linesTotal,
  recommendProducts,
  similarRecipes,
  type RecipeLine,
} from "@/lib/recipe-core";

export const Route = createFileRoute("/receitas/$slug")({
  loader: ({ params }) => {
    const recipe = findRecipe(params.slug);
    if (!recipe) throw notFound();
    return {
      slug: recipe.slug,
      name: recipe.name,
      description: recipe.description,
      minutes: recipe.minutes,
      servings: recipe.servings,
      category: recipe.category,
      ingredients: recipe.ingredients.map((i) => i.name),
      steps: recipe.steps,
    };
  },
  head: ({ loaderData }) => {
    const title = loaderData
      ? `${loaderData.name} | Receitas ${STORE_NAME}`
      : `Receita | ${STORE_NAME}`;
    const description = loaderData?.description ?? `Receitas da loja ${STORE_NAME}.`;
    return {
      meta: [
        { title },
        { name: "description", content: description },
        { property: "og:title", content: title },
        { property: "og:description", content: description },
        { property: "og:type", content: "article" },
        { name: "twitter:card", content: "summary_large_image" },
        ...(loaderData ? [{ property: "og:url", content: `/receitas/${loaderData.slug}` }] : []),
      ],
      links: loaderData ? [{ rel: "canonical", href: `/receitas/${loaderData.slug}` }] : [],
      scripts: loaderData
        ? [
            {
              type: "application/ld+json",
              children: JSON.stringify({
                "@context": "https://schema.org",
                "@type": "Recipe",
                name: loaderData.name,
                description: loaderData.description,
                recipeCategory: loaderData.category,
                totalTime: `PT${loaderData.minutes}M`,
                recipeYield: `${loaderData.servings} porções`,
                recipeIngredient: loaderData.ingredients,
                recipeInstructions: loaderData.steps.map((text) => ({
                  "@type": "HowToStep",
                  text,
                })),
                author: { "@type": "Organization", name: `${STORE_NAME}` },
              }),
            },
            {
              type: "application/ld+json",
              children: JSON.stringify({
                "@context": "https://schema.org",
                "@type": "BreadcrumbList",
                itemListElement: [
                  { "@type": "ListItem", position: 1, name: "Início", item: "/" },
                  { "@type": "ListItem", position: 2, name: "Receitas", item: "/receitas" },
                  { "@type": "ListItem", position: 3, name: loaderData.name },
                ],
              }),
            },
          ]
        : [],
    };
  },
  component: RecipePage,
  notFoundComponent: () => (
    <Shell>
      <p className="text-muted-foreground">Receita não encontrada.</p>
      <Link to="/receitas" className="mt-4 inline-block font-semibold text-primary">
        Ver todas as receitas
      </Link>
    </Shell>
  ),
  errorComponent: routeError("receita", "esta receita"),
});

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-screen bg-background">
      <Header />
      <main className="mx-auto max-w-7xl px-4 py-12 text-center">{children}</main>
      <Footer />
    </div>
  );
}

const STATUS_TEXT: Record<RecipeLine["status"], string> = {
  ok: "",
  limited: "Estoque menor que o necessário",
  soldout: "Esgotado no momento",
  unavailable: "Indisponível no momento",
  "not-sold": "Não vendemos este item",
};

function RecipePage() {
  const { slug } = Route.useLoaderData();
  const recipe = findRecipe(slug)!;
  const { add, setQty, items, setDrawerOpen } = useCart();
  const { byId, ready } = useCatalog();
  const pantry = usePantry();
  const [servings, setServings] = useState(recipe.servings);
  // Guardamos só o que o cliente desmarcou: novos itens do catálogo já entram marcados.
  const [skipped, setSkipped] = useState<Set<string>>(new Set());
  const [doneSteps, setDoneSteps] = useState<Set<number>>(new Set());
  const [open, setOpen] = useState(false);

  const lines = useMemo(() => buildRecipeLines(recipe, servings, byId), [recipe, servings, byId]);
  const buyable = lines.filter(canBuy);
  const chosen = buyable.filter((l) => !skipped.has(l.key));
  const chosenTotal = linesTotal(chosen);
  const fullTotal = linesTotal(buyable);
  const missing = lines.filter((l) => !canBuy(l));

  const related = useMemo(() => recommendProducts(recipe, byId), [recipe, byId]);
  const similar = useMemo(() => similarRecipes(recipe, recipes), [recipe]);

  const toggle = <T,>(set: Set<T>, v: T) => {
    const next = new Set(set);
    if (next.has(v)) next.delete(v);
    else next.add(v);
    return next;
  };

  const openAll = () => {
    setSkipped(new Set());
    setOpen(true);
  };

  const addLine = (product: Product, packs: number) => {
    const inCart = items.find((i) => i.product.id === product.id)?.qty ?? 0;
    add(product);
    if (packs > 1) setQty(product.id, inCart + packs);
  };

  const confirm = () => {
    for (const l of chosen) if (l.product) addLine(l.product, l.packs);
    setOpen(false);
    toast.success(`${chosen.length} produto(s) da receita adicionados ao carrinho.`, {
      action: { label: "Ver carrinho", onClick: () => setDrawerOpen(true) },
    });
  };

  return (
    <div className="min-h-screen bg-background">
      <Header />
      <main className="mx-auto max-w-7xl px-4 py-8">
        <Link
          to="/receitas"
          className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-primary"
        >
          <ArrowLeft className="size-4" /> Todas as receitas
        </Link>

        <div className="mt-4 grid gap-6 md:grid-cols-[280px_1fr]">
          <div
            className="grid aspect-square place-items-center rounded-2xl bg-accent text-8xl"
            aria-hidden
          >
            {recipe.emoji}
          </div>
          <div>
            <p className="text-xs font-semibold uppercase tracking-wide text-primary">
              {recipe.category}
            </p>
            <h1 className="text-3xl font-extrabold text-foreground">{recipe.name}</h1>
            <p className="mt-2 text-muted-foreground">{recipe.description}</p>
            <dl className="mt-4 grid max-w-md grid-cols-3 gap-2 text-sm">
              <Fact
                icon={<Clock className="size-4" />}
                label="Preparo"
                value={`${recipe.minutes} min`}
              />
              <Fact
                icon={<Gauge className="size-4" />}
                label="Dificuldade"
                value={recipe.difficulty}
              />
              <Fact
                icon={<Users className="size-4" />}
                label="Rendimento"
                value={`${recipe.servings} porções`}
              />
            </dl>
            <div className="mt-4 flex items-center gap-3">
              <span className="text-sm font-medium">Fazer para</span>
              <div className="flex items-center rounded-lg border border-border">
                <button
                  onClick={() => setServings((s) => Math.max(1, s - 1))}
                  className="p-2 hover:text-primary"
                  aria-label="Diminuir porções"
                >
                  <Minus className="size-4" />
                </button>
                <span className="w-8 text-center font-semibold" aria-live="polite">
                  {servings}
                </span>
                <button
                  onClick={() => setServings((s) => Math.min(50, s + 1))}
                  className="p-2 hover:text-primary"
                  aria-label="Aumentar porções"
                >
                  <Plus className="size-4" />
                </button>
              </div>
              <span className="text-sm text-muted-foreground">porções</span>
            </div>
            <p className="mt-4 text-sm text-muted-foreground">
              {ready ? (
                <>
                  Ingredientes da loja para {servings} porções:{" "}
                  <strong className="text-foreground">{formatBRL(fullTotal)}</strong> (preços de
                  hoje)
                </>
              ) : (
                "Carregando preços…"
              )}
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                onClick={openAll}
                disabled={!buyable.length}
                className="inline-flex items-center gap-2 rounded-lg bg-primary px-5 py-3 text-sm font-semibold text-primary-foreground hover:bg-primary-dark disabled:opacity-50"
              >
                <ShoppingBasket className="size-4" /> Adicionar todos os ingredientes
              </button>
              <button
                onClick={() =>
                  pantry.addMany(
                    buyable.map((l) => ({ productId: l.product!.id, qty: l.packs })),
                    "recipe",
                  )
                }
                disabled={!buyable.length}
                className="inline-flex items-center gap-2 rounded-lg border border-primary px-5 py-3 text-sm font-semibold text-primary hover:bg-accent disabled:opacity-50"
              >
                <Archive className="size-4" /> Salvar ingredientes na despensa
              </button>
            </div>
          </div>
        </div>

        <div className="mt-8 grid gap-6 lg:grid-cols-2">
          <section className="rounded-xl border border-border bg-card p-5" aria-labelledby="ing">
            <h2 id="ing" className="text-lg font-bold">
              Ingredientes
            </h2>
            <p className="text-xs text-muted-foreground">
              Marque o que quer levar. Desmarque o que você já tem em casa.
            </p>
            <ul className="mt-3 divide-y divide-border">
              {lines.map((l) => {
                const buy = canBuy(l);
                const on = buy && !skipped.has(l.key);
                return (
                  <li key={l.key} className="py-2.5">
                    <label
                      className={`flex items-start gap-3 text-sm ${buy ? "cursor-pointer" : "opacity-70"}`}
                    >
                      <input
                        type="checkbox"
                        checked={on}
                        disabled={!buy}
                        onChange={() => setSkipped((s) => toggle(s, l.key))}
                        className="mt-0.5 size-4 accent-[var(--color-primary)]"
                        aria-label={`Levar ${l.name}`}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block">
                          <strong>{l.needed}</strong> {l.name}
                        </span>
                        {l.product && buy && (
                          <span className="block text-xs text-muted-foreground">
                            {l.product.name} · leva {l.packs} {l.product.unit}
                            {l.product.oldPrice && l.product.oldPrice > l.product.price && (
                              <span className="ml-1 font-semibold text-primary">em oferta</span>
                            )}
                          </span>
                        )}
                        {l.status !== "ok" && ready && (
                          <span className="mt-0.5 flex items-center gap-1 text-xs font-medium text-primary">
                            <AlertTriangle className="size-3.5" /> {STATUS_TEXT[l.status]}
                            {l.status === "limited" && ` (só ${l.packs} disponível)`}
                          </span>
                        )}
                      </span>
                      {buy && (
                        <span
                          className={`shrink-0 font-bold ${on ? "text-primary" : "text-muted-foreground"}`}
                        >
                          {formatBRL(l.total)}
                        </span>
                      )}
                    </label>
                  </li>
                );
              })}
            </ul>
            <div className="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3">
              <p className="text-sm">
                {chosen.length} de {buyable.length} selecionado(s):{" "}
                <strong className="text-primary">{formatBRL(chosenTotal)}</strong>
              </p>
              <button
                onClick={() => setOpen(true)}
                disabled={!chosen.length}
                className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2.5 text-sm font-semibold text-primary-foreground hover:bg-primary-dark disabled:opacity-50"
              >
                <ShoppingBasket className="size-4" /> Adicionar selecionados
              </button>
            </div>
          </section>

          <section className="rounded-xl border border-border bg-card p-5" aria-labelledby="prep">
            <h2 id="prep" className="text-lg font-bold">
              Modo de preparo
            </h2>
            <p className="text-xs text-muted-foreground">Toque num passo para marcar como feito.</p>
            <ol className="mt-3 space-y-3">
              {recipe.steps.map((s, i) => {
                const done = doneSteps.has(i);
                return (
                  <li key={i}>
                    <button
                      type="button"
                      onClick={() => setDoneSteps((d) => toggle(d, i))}
                      aria-pressed={done}
                      className="flex w-full gap-3 text-left text-sm"
                    >
                      <span
                        className={`grid size-6 shrink-0 place-items-center rounded-full text-xs font-bold ${
                          done
                            ? "bg-muted text-muted-foreground"
                            : "bg-primary text-primary-foreground"
                        }`}
                      >
                        {done ? <Check className="size-3.5" /> : i + 1}
                      </span>
                      <span className={done ? "text-muted-foreground line-through" : ""}>{s}</span>
                    </button>
                  </li>
                );
              })}
            </ol>
          </section>
        </div>

        <SectionBoundary area="receita_recomendacoes" label="as sugestões">
          {related.length > 0 && (
            <section className="mt-10">
              <h2 className="text-xl font-bold">Combina com esta receita</h2>
              <div className="mt-4 grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
                {related.map((p) => (
                  <ProductCard key={p.id} product={p} />
                ))}
              </div>
            </section>
          )}

          {similar.length > 0 && (
            <section className="mt-10">
              <h2 className="text-xl font-bold">Receitas com ingredientes parecidos</h2>
              <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {similar.map((r) => (
                  <Link
                    key={r.slug}
                    to="/receitas/$slug"
                    params={{ slug: r.slug }}
                    className="flex items-center gap-3 rounded-xl border border-border bg-card p-3 hover:border-primary"
                  >
                    <span
                      className="grid size-12 place-items-center rounded-lg bg-accent text-3xl"
                      aria-hidden
                    >
                      {r.emoji}
                    </span>
                    <span className="min-w-0">
                      <span className="block truncate font-semibold">{r.name}</span>
                      <span className="flex items-center gap-1 text-xs text-muted-foreground">
                        <ChefHat className="size-3.5" /> {r.minutes} min · {r.difficulty}
                      </span>
                    </span>
                  </Link>
                ))}
              </div>
            </section>
          )}
        </SectionBoundary>
      </main>
      <Footer />

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Ingredientes para {servings} porções</DialogTitle>
            <DialogDescription>
              Confira e escolha o que deseja adicionar ao carrinho.
            </DialogDescription>
          </DialogHeader>
          <ul className="space-y-2">
            {buyable.map((l) => (
              <li key={l.key}>
                <label className="flex cursor-pointer items-center gap-3 rounded-lg border border-border p-2 text-sm">
                  <input
                    type="checkbox"
                    checked={!skipped.has(l.key)}
                    onChange={() => setSkipped((s) => toggle(s, l.key))}
                    className="size-4 accent-[var(--color-primary)]"
                  />
                  <span className="size-10 shrink-0 overflow-hidden rounded-md" aria-hidden>
                    <ProductImage product={l.product!} compact />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{l.product!.name}</span>
                    <span className="block text-xs text-muted-foreground">
                      Precisa de {l.needed} · leva {l.packs} {l.product!.unit}
                    </span>
                  </span>
                  <span className="font-bold text-primary">{formatBRL(l.total)}</span>
                </label>
              </li>
            ))}
          </ul>
          {missing.length > 0 && (
            <div className="rounded-lg border border-border bg-muted/60 p-3 text-xs">
              <p className="flex items-center gap-1 font-semibold">
                <AlertTriangle className="size-4 text-primary" /> Fora desta compra:
              </p>
              <ul className="mt-1 list-disc pl-5 text-muted-foreground">
                {missing.map((m) => (
                  <li key={m.key}>
                    {m.name} ({m.needed}) — {STATUS_TEXT[m.status].toLowerCase()}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <DialogFooter className="items-center gap-2 sm:justify-between">
            <p className="text-sm">
              Total estimado: <strong className="text-primary">{formatBRL(chosenTotal)}</strong>
            </p>
            <button
              onClick={confirm}
              disabled={chosen.length === 0}
              className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2.5 text-sm font-semibold text-primary-foreground hover:bg-primary-dark disabled:opacity-50"
            >
              <Check className="size-4" /> Confirmar e adicionar
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function Fact({ icon, label, value }: { icon: React.ReactNode; label: string; value: string }) {
  return (
    <div className="rounded-lg border border-border bg-card p-2">
      <dt className="flex items-center gap-1 text-xs text-muted-foreground">
        {icon} {label}
      </dt>
      <dd className="font-semibold text-foreground">{value}</dd>
    </div>
  );
}
