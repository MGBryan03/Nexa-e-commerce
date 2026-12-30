import { useMemo, useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import {
  Archive,
  ArchiveRestore,
  Check,
  ChefHat,
  Copy,
  Link2,
  ListChecks,
  Minus,
  PackageOpen,
  Pencil,
  Plus,
  ReceiptText,
  Share2,
  ShoppingCart,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { STORE_NAME } from "@/config/store";
import { seoHead } from "@/lib/seo";
import { Footer } from "@/components/Footer";
import { Header } from "@/components/Header";
import { routeError } from "@/components/RouteError";
import { runListAction } from "@/components/lists-ui";
import { formatBRL, isAvailable, type Product } from "@/data/products";
import { findRecipe, recipes } from "@/data/recipes";
import { useCart } from "@/lib/cart";
import { useCatalog, useEnsureProducts, useProductSearch } from "@/lib/catalog";
import { useFavoritesLists, type ItemPatch } from "@/lib/lists";
import { estimateList, substitutesFor } from "@/lib/lists-core";
import { usePantry, usePantryOrders } from "@/lib/pantry";
import { getSaleMode, getVariants } from "@/lib/product-sale";
import { buildRecipeLines } from "@/lib/recipe-core";

export const Route = createFileRoute("/listas")({
  validateSearch: (search: Record<string, unknown>): { receita?: string } =>
    typeof search["receita"] === "string" ? { receita: search["receita"] } : {},
  head: () =>
    seoHead({
      title: `Minhas listas | ${STORE_NAME}`,
      description: `Listas de compras reutilizáveis na loja ${STORE_NAME}: monte, compartilhe e jogue no carrinho.`,
      noindex: true,
    }),
  component: ListasPage,
  errorComponent: routeError("listas", "as listas"),
});

type ListsApi = ReturnType<typeof useFavoritesLists>;
type ShoppingList = ListsApi["lists"][number];
type ListItem = ShoppingList["items"][number];
type NewItem = { productId?: string; manualName?: string; quantity: number; note?: string };
type CartReport = { added: string[]; skipped: { name: string; reason: string }[] };

const btn =
  "inline-flex min-h-10 items-center gap-1.5 rounded-lg border border-border px-3 text-sm font-medium text-foreground hover:border-primary hover:text-primary disabled:opacity-50";
const primaryBtn =
  "inline-flex min-h-10 items-center gap-1.5 rounded-lg bg-primary px-3 text-sm font-semibold text-primary-foreground hover:bg-primary-dark disabled:opacity-50";
const inputCls =
  "min-h-10 rounded-lg border border-input bg-background px-3 text-sm outline-none focus:border-primary";

function ListasPage() {
  const api = useFavoritesLists();
  const { receita } = Route.useSearch();
  const { byId } = useCatalog();
  const pantry = usePantry();
  const orders = usePantryOrders();
  const [newName, setNewName] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [recipeSlug, setRecipeSlug] = useState(receita ?? "");
  const [busy, setBusy] = useState(false);

  const lists = api.lists ?? [];
  useEnsureProducts([
    ...lists.flatMap((l) => l.items.map((i) => i.productId)),
    ...(api.favorites ?? []).map((f) => f.productId),
    ...pantry.entries.map((e) => e.productId),
    ...(orders.data ?? []).flatMap((o) => o.items.map((i) => i.productId)),
  ]);
  const active = lists.filter((l) => !l.archivedAt);
  const archived = lists.filter((l) => !!l.archivedAt);
  const queryRecipe = receita ? findRecipe(receita) : undefined;
  const lastOrder = (orders.data ?? [])[0];

  const create = async (name: string, items?: NewItem[], success?: string) => {
    if (busy) return false;
    setBusy(true);
    const ok = await runListAction(() => api.createList(name, items), {
      success: success ?? `Lista “${name}” criada`,
      error: "Não foi possível criar a lista. Tente novamente.",
    });
    setBusy(false);
    return ok;
  };

  const importPantry = () =>
    void create(
      "Minha despensa",
      pantry.entries
        .filter((e) => !e.archivedAt)
        .map((e) =>
          e.productId
            ? { productId: e.productId, quantity: Math.max(1, Math.ceil(e.qty)) }
            : {
                manualName: e.manualName ?? e.nameSnapshot ?? "Item da despensa",
                quantity: Math.max(1, Math.ceil(e.qty)),
              },
        ),
      `Lista criada a partir da despensa (${pantry.entries.length} itens)`,
    );

  const importLastOrder = () => {
    if (!lastOrder) return;
    const byProduct = new Map<string, NewItem>();
    for (const i of lastOrder.items) {
      const cur = byProduct.get(i.productId);
      if (cur) cur.quantity += i.qty;
      // Item é produto XOR manual: fora do catálogo atual vira manual
      // (preserva o nome do pedido em vez de virar "fora do catálogo").
      else if (byId(i.productId))
        byProduct.set(i.productId, { productId: i.productId, quantity: i.qty });
      else byProduct.set(i.productId, { manualName: i.name, quantity: i.qty });
    }
    void create(
      `Repetir ${lastOrder.label.toLowerCase()}`,
      [...byProduct.values()],
      `Lista criada a partir do último pedido (${byProduct.size} itens)`,
    );
  };

  return (
    <>
      <Header />
      <main id="conteudo" tabIndex={-1} className="mx-auto max-w-7xl px-4 py-6">
        <h1 className="flex items-center gap-2 text-2xl font-bold text-foreground">
          <ListChecks className="size-6 text-primary" aria-hidden /> Minhas listas
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Listas reutilizáveis de compras: monte uma vez, confira o estimado com os preços atuais e
          jogue os itens disponíveis no carrinho.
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

        {queryRecipe && (
          <div className="mt-4 flex flex-wrap items-center gap-3 rounded-xl border border-primary/40 bg-primary/5 p-4">
            <ChefHat className="size-5 text-primary" aria-hidden />
            <p className="min-w-52 flex-1 text-sm text-foreground">
              Gerar uma lista com os ingredientes de <strong>{queryRecipe.name}</strong>?
            </p>
            <RecipeImportButton
              slug={queryRecipe.slug}
              create={create}
              label="Gerar lista da receita"
            />
            <Link to="/receitas/$slug" params={{ slug: queryRecipe.slug }} className={btn}>
              Ver receita
            </Link>
          </div>
        )}

        <section className="mt-5 rounded-xl border border-border bg-card p-4">
          <h2 className="font-semibold text-foreground">Nova lista</h2>
          <form
            className="mt-3 flex flex-wrap gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              const name = newName.trim();
              if (!name) return;
              void create(name).then((ok) => ok && setNewName(""));
            }}
          >
            <input
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="Ex.: Compra do mês, Churrasco…"
              aria-label="Nome da nova lista"
              maxLength={80}
              className={`${inputCls} min-w-56 flex-1 sm:max-w-sm`}
            />
            <button type="submit" disabled={busy || !newName.trim()} className={primaryBtn}>
              <Plus className="size-4" aria-hidden /> Criar lista
            </button>
          </form>

          <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-border pt-4">
            <span className="text-sm font-medium text-muted-foreground">Importar de:</span>
            <button
              type="button"
              disabled={busy || pantry.loading || pantry.entries.length === 0}
              onClick={importPantry}
              className={btn}
              title={pantry.entries.length === 0 ? "Sua despensa está vazia" : undefined}
            >
              <PackageOpen className="size-4" aria-hidden /> Minha despensa
              {pantry.entries.length > 0 && ` (${pantry.entries.length})`}
            </button>
            <button
              type="button"
              disabled={busy || orders.isLoading || !lastOrder}
              onClick={importLastOrder}
              className={btn}
              title={!lastOrder ? "Nenhum pedido encontrado nesta conta" : undefined}
            >
              <ReceiptText className="size-4" aria-hidden /> Último pedido
              {lastOrder && ` (${lastOrder.label})`}
            </button>
            <label className="inline-flex items-center gap-2">
              <select
                value={recipeSlug}
                onChange={(e) => setRecipeSlug(e.target.value)}
                aria-label="Escolher receita para gerar lista"
                className={inputCls}
              >
                <option value="">Receita…</option>
                {recipes.map((r) => (
                  <option key={r.slug} value={r.slug}>
                    {r.name}
                  </option>
                ))}
              </select>
              <RecipeImportButton slug={recipeSlug} create={create} label="Gerar da receita" />
            </label>
            <Link to="/receitas" className="text-sm font-medium text-primary hover:underline">
              Ver receitas
            </Link>
            <Link to="/minha-despensa" className="text-sm font-medium text-primary hover:underline">
              Minha despensa
            </Link>
            <Link to="/meus-pedidos" className="text-sm font-medium text-primary hover:underline">
              Meus pedidos
            </Link>
          </div>
        </section>

        {api.loading ? (
          <p className="mt-8 text-sm text-muted-foreground" aria-live="polite">
            Carregando suas listas…
          </p>
        ) : lists.length === 0 ? (
          <div className="mt-8 rounded-xl border border-border bg-card p-8 text-center">
            <ListChecks className="mx-auto size-10 text-muted-foreground" aria-hidden />
            <p className="mt-3 font-semibold text-foreground">Nenhuma lista ainda</p>
            <p className="mt-1 text-sm text-muted-foreground">
              Crie uma lista acima ou importe da despensa, do último pedido ou de uma receita.
            </p>
          </div>
        ) : (
          <>
            <div className="mt-6 space-y-4">
              {active.map((list) => (
                <ListCard key={list.id} list={list} api={api} />
              ))}
              {active.length === 0 && (
                <p className="text-sm text-muted-foreground">
                  Todas as suas listas estão arquivadas.
                </p>
              )}
            </div>
            {archived.length > 0 && (
              <section className="mt-8">
                <button
                  type="button"
                  onClick={() => setShowArchived((v) => !v)}
                  aria-expanded={showArchived}
                  className={btn}
                >
                  <Archive className="size-4" aria-hidden />
                  {showArchived ? "Ocultar" : "Mostrar"} arquivadas ({archived.length})
                </button>
                {showArchived && (
                  <div className="mt-4 space-y-4 opacity-80">
                    {archived.map((list) => (
                      <ListCard key={list.id} list={list} api={api} />
                    ))}
                  </div>
                )}
              </section>
            )}
          </>
        )}
      </main>
      <Footer />
    </>
  );
}

function RecipeImportButton({
  slug,
  create,
  label,
}: {
  slug: string;
  create: (name: string, items?: NewItem[], success?: string) => Promise<boolean>;
  label: string;
}) {
  const { byId } = useCatalog();
  const recipe = slug ? findRecipe(slug) : undefined;
  return (
    <button
      type="button"
      disabled={!recipe}
      onClick={() => {
        if (!recipe) return;
        const lines = buildRecipeLines(recipe, recipe.servings, byId);
        const items: NewItem[] = lines.map((l) =>
          l.product
            ? {
                productId: l.product.id,
                quantity: Math.max(1, l.packs),
                note: `Receita: ${l.needed}`,
              }
            : { manualName: l.name, quantity: 1, note: `Receita: ${l.needed} (loja não vende)` },
        );
        void create(
          `Receita: ${recipe.name}`,
          items,
          `Lista da receita “${recipe.name}” criada (${items.length} itens)`,
        );
      }}
      className={btn}
    >
      <ChefHat className="size-4" aria-hidden /> {label}
    </button>
  );
}

function ListCard({ list, api }: { list: ShoppingList; api: ListsApi }) {
  const { byId, products } = useCatalog();
  const { add, setDrawerOpen } = useCart();
  const [renaming, setRenaming] = useState(false);
  const [draftName, setDraftName] = useState(list.name);
  const [shareLink, setShareLink] = useState<string | null>(null);
  const [report, setReport] = useState<CartReport | null>(null);
  const [productQuery, setProductQuery] = useState("");
  const [manualName, setManualName] = useState("");
  const [manualQty, setManualQty] = useState(1);
  const [manualNote, setManualNote] = useState("");

  const items = list.items ?? [];
  const pending = items.filter((i) => !i.completed);
  const estimate = estimateList(items, byId);
  const soldOutCount = pending.filter((i) => {
    const p = i.productId ? byId(i.productId) : undefined;
    return !!p && !isAvailable(p);
  }).length;

  const searchResults = useProductSearch(productQuery, 6);

  const itemLabel = (i: ListItem) =>
    (i.productId ? byId(i.productId)?.name : undefined) ??
    i.manualName ??
    "Produto fora do catálogo";

  /** Adiciona itens ao carrinho (só disponíveis) e devolve o relatório. */
  const addItemsToCart = (targets: ListItem[]): CartReport => {
    const rep: CartReport = { added: [], skipped: [] };
    for (const i of targets) {
      const name = itemLabel(i);
      if (i.completed) {
        rep.skipped.push({ name, reason: "já concluído na lista" });
        continue;
      }
      if (!i.productId) {
        rep.skipped.push({ name, reason: "item manual, sem produto da loja" });
        continue;
      }
      const p = byId(i.productId);
      if (!p) {
        rep.skipped.push({ name, reason: "fora do catálogo" });
        continue;
      }
      if (!isAvailable(p)) {
        rep.skipped.push({ name, reason: "esgotado no momento" });
        continue;
      }
      if (getVariants(p).length > 0 || getSaleMode(p) === "weight") {
        rep.skipped.push({ name, reason: "escolha opção/peso na página do produto" });
        continue;
      }
      const qty = p.stock == null ? i.quantity : Math.min(i.quantity, p.stock);
      const addedQty = add(p, { qty, silent: true });
      if (addedQty > 0)
        rep.added.push(
          addedQty < i.quantity ? `${name} (${addedQty} de ${i.quantity}, estoque)` : name,
        );
      else rep.skipped.push({ name, reason: "limite do carrinho/estoque" });
    }
    return rep;
  };

  const showReport = (rep: CartReport) => {
    setReport(rep);
    toast[rep.added.length ? "success" : "info"](
      rep.added.length
        ? `${rep.added.length} item(ns) da lista no carrinho${rep.skipped.length ? `; ${rep.skipped.length} fora (veja o relatório)` : ""}.`
        : "Nenhum item disponível para adicionar.",
      rep.added.length
        ? { action: { label: "Ver carrinho", onClick: () => setDrawerOpen(true) } }
        : undefined,
    );
  };

  const share = async () => {
    try {
      const result: unknown = await api.enableShare(list.id);
      const token =
        typeof result === "string"
          ? result
          : ((result as { token?: string; shareToken?: string } | null)?.token ??
            (result as { shareToken?: string } | null)?.shareToken);
      if (!token) throw new Error("sem token");
      const url = `${window.location.origin}/lista/${token}`;
      setShareLink(url);
      try {
        await navigator.clipboard.writeText(url);
        toast.success("Link de compartilhamento copiado.");
      } catch {
        toast.success("Link de compartilhamento gerado abaixo.");
      }
    } catch (e) {
      toast.error(
        e instanceof Error && e.message
          ? e.message
          : "Não foi possível gerar o link. Tente novamente.",
      );
    }
  };

  return (
    <article className="rounded-xl border border-border bg-card p-4">
      <header className="flex flex-wrap items-center gap-2">
        {renaming ? (
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              const name = draftName.trim();
              if (!name) return;
              void runListAction(() => api.renameList(list.id, name), {
                success: "Lista renomeada",
                error: "Não foi possível renomear. Tente novamente.",
              }).then((ok) => ok && setRenaming(false));
            }}
          >
            <input
              value={draftName}
              onChange={(e) => setDraftName(e.target.value)}
              aria-label="Novo nome da lista"
              maxLength={80}
              autoFocus
              className={inputCls}
            />
            <button type="submit" className={primaryBtn}>
              <Check className="size-4" aria-hidden /> Salvar
            </button>
            <button
              type="button"
              onClick={() => {
                setDraftName(list.name);
                setRenaming(false);
              }}
              className={btn}
            >
              <X className="size-4" aria-hidden /> Cancelar
            </button>
          </form>
        ) : (
          <>
            <h2 className="text-lg font-bold text-foreground">{list.name}</h2>
            {list.archivedAt && (
              <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
                Arquivada
              </span>
            )}
            {list.shareEnabled && (
              <span className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">
                <Link2 className="size-3" aria-hidden /> Link ativo
              </span>
            )}
          </>
        )}
        <div className="ml-auto flex flex-wrap gap-1.5">
          {!renaming && (
            <button
              type="button"
              onClick={() => {
                setDraftName(list.name);
                setRenaming(true);
              }}
              className={btn}
            >
              <Pencil className="size-4" aria-hidden /> Renomear
            </button>
          )}
          <button
            type="button"
            onClick={() =>
              void runListAction(() => api.duplicateList(list.id), {
                success: `Lista “${list.name}” duplicada`,
                error: "Não foi possível duplicar. Tente novamente.",
              })
            }
            className={btn}
          >
            <Copy className="size-4" aria-hidden /> Duplicar
          </button>
          <button
            type="button"
            onClick={() =>
              void runListAction(() => api.archiveList(list.id, !list.archivedAt), {
                success: list.archivedAt ? "Lista desarquivada" : "Lista arquivada",
                error: "Não foi possível arquivar/desarquivar. Tente novamente.",
              })
            }
            className={btn}
          >
            {list.archivedAt ? (
              <>
                <ArchiveRestore className="size-4" aria-hidden /> Desarquivar
              </>
            ) : (
              <>
                <Archive className="size-4" aria-hidden /> Arquivar
              </>
            )}
          </button>
          <button
            type="button"
            onClick={() => {
              if (!window.confirm(`Excluir a lista “${list.name}” e todos os itens?`)) return;
              void runListAction(() => api.deleteList(list.id), {
                success: "Lista excluída",
                error: "Não foi possível excluir. Tente novamente.",
              });
            }}
            className={`${btn} hover:border-destructive hover:text-destructive`}
          >
            <Trash2 className="size-4" aria-hidden /> Excluir
          </button>
        </div>
      </header>

      <p className="mt-2 text-sm text-muted-foreground">
        {items.length} item(ns) · {pending.length} pendente(s) · Estimado dos pendentes (preços
        atuais): <strong className="text-foreground">{formatBRL(estimate.pendingTotal)}</strong>
        {estimate.total !== estimate.pendingTotal &&
          ` · total da lista ${formatBRL(estimate.total)}`}
        {soldOutCount > 0 && ` · ${soldOutCount} esgotado(s) (preço entra no estimado)`}
        {estimate.unavailableCount > 0 &&
          ` · ${estimate.unavailableCount} fora do catálogo, fora do estimado`}
        {estimate.manualCount > 0 && ` · ${estimate.manualCount} manual(is) sem preço`}
      </p>

      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          disabled={pending.length === 0}
          onClick={() => showReport(addItemsToCart(items))}
          className={primaryBtn}
        >
          <ShoppingCart className="size-4" aria-hidden /> Adicionar lista ao carrinho (só
          disponíveis)
        </button>
        <button
          type="button"
          onClick={() => void share()}
          className={btn}
          title={api.signedIn ? undefined : "Compartilhar exige conta"}
        >
          <Share2 className="size-4" aria-hidden />
          {list.shareEnabled ? "Gerar novo link" : "Compartilhar"}
        </button>
        {list.shareEnabled && (
          <button
            type="button"
            onClick={() =>
              void runListAction(() => api.revokeShare(list.id), {
                success: "Link de compartilhamento revogado",
                error: "Não foi possível revogar. Tente novamente.",
              }).then((ok) => ok && setShareLink(null))
            }
            className={`${btn} hover:border-destructive hover:text-destructive`}
          >
            <X className="size-4" aria-hidden /> Revogar link
          </button>
        )}
      </div>
      {shareLink && (
        <p className="mt-2 flex flex-wrap items-center gap-2 rounded-lg bg-muted/60 p-2 text-sm">
          <Link2 className="size-4 shrink-0 text-primary" aria-hidden />
          <a
            href={shareLink}
            className="min-w-0 flex-1 truncate font-medium text-primary hover:underline"
          >
            {shareLink}
          </a>
          <button
            type="button"
            className={btn}
            onClick={() =>
              void navigator.clipboard
                .writeText(shareLink)
                .then(() => toast.success("Link copiado."))
                .catch(() => toast.error("Não foi possível copiar; copie o link acima."))
            }
          >
            <Copy className="size-4" aria-hidden /> Copiar
          </button>
        </p>
      )}
      {list.shareEnabled && !shareLink && (
        <p className="mt-2 text-xs text-muted-foreground">
          Esta lista tem um link de compartilhamento ativo. Por segurança o link não é exibido de
          novo aqui: gere um novo (o anterior para de valer) ou revogue.
        </p>
      )}

      {report && (
        <div
          className="mt-3 rounded-lg border border-border bg-muted/50 p-3 text-sm"
          aria-live="polite"
        >
          <p className="font-semibold text-foreground">Relatório do carrinho</p>
          {report.added.length > 0 && (
            <p className="mt-1 text-muted-foreground">Adicionados: {report.added.join("; ")}.</p>
          )}
          {report.skipped.length > 0 && (
            <ul className="mt-1 list-disc pl-5 text-muted-foreground">
              {report.skipped.map((s, idx) => (
                <li key={idx}>
                  {s.name} — {s.reason}
                </li>
              ))}
            </ul>
          )}
          <button type="button" onClick={() => setReport(null)} className={`${btn} mt-2`}>
            Fechar relatório
          </button>
        </div>
      )}

      {items.length === 0 ? (
        <p className="mt-4 text-sm text-muted-foreground">
          Lista vazia. Adicione produtos da loja ou itens manuais abaixo.
        </p>
      ) : (
        <ul className="mt-4 divide-y divide-border">
          {items.map((item) => (
            <ListItemRow
              key={item.id}
              list={list}
              item={item}
              api={api}
              onAddToCart={() => showReport(addItemsToCart([item]))}
            />
          ))}
        </ul>
      )}

      <div className="mt-4 grid gap-3 border-t border-border pt-4 lg:grid-cols-2">
        <div>
          <label className="text-sm font-medium text-foreground" htmlFor={`add-${list.id}`}>
            Adicionar produto da loja
          </label>
          <input
            id={`add-${list.id}`}
            value={productQuery}
            onChange={(e) => setProductQuery(e.target.value)}
            aria-label="Buscar produto para a lista"
            placeholder="Buscar pelo nome…"
            className={`${inputCls} mt-1 w-full`}
          />
          {searchResults.length > 0 && (
            <ul className="mt-1 overflow-hidden rounded-lg border border-border">
              {searchResults.map((p) => (
                <li key={p.id}>
                  <button
                    type="button"
                    onClick={() =>
                      void runListAction(
                        () => api.addItem(list.id, { productId: p.id, quantity: 1 }),
                        {
                          success: `${p.name} adicionado à lista`,
                          error: "Não foi possível adicionar. Tente novamente.",
                        },
                      ).then((ok) => ok && setProductQuery(""))
                    }
                    className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-sm hover:bg-accent"
                  >
                    <span className="min-w-0 truncate">{p.name}</span>
                    <span className="shrink-0 text-muted-foreground">
                      {formatBRL(p.price)}
                      {isAvailable(p) ? "" : " · esgotado"}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const name = manualName.trim();
            if (!name) return;
            void runListAction(
              () =>
                api.addItem(list.id, {
                  manualName: name,
                  quantity: Math.max(1, Math.min(99, manualQty || 1)),
                  note: manualNote.trim() || undefined,
                }),
              {
                success: `Item manual “${name}” adicionado`,
                error: "Não foi possível adicionar. Tente novamente.",
              },
            ).then((ok) => {
              if (ok) {
                setManualName("");
                setManualQty(1);
                setManualNote("");
              }
            });
          }}
        >
          <span className="text-sm font-medium text-foreground">Adicionar item manual</span>
          <div className="mt-1 flex flex-wrap gap-2">
            <input
              value={manualName}
              onChange={(e) => setManualName(e.target.value)}
              placeholder="Ex.: vela de aniversário"
              aria-label="Nome do item manual"
              maxLength={120}
              className={`${inputCls} min-w-44 flex-1`}
            />
            <input
              type="number"
              min={1}
              max={99}
              value={manualQty}
              onChange={(e) => setManualQty(Number(e.target.value))}
              aria-label="Quantidade do item manual"
              className={`${inputCls} w-20`}
            />
            <input
              value={manualNote}
              onChange={(e) => setManualNote(e.target.value)}
              placeholder="Observação (opcional)"
              aria-label="Observação do item manual"
              maxLength={200}
              className={`${inputCls} min-w-44 flex-1`}
            />
            <button type="submit" disabled={!manualName.trim()} className={primaryBtn}>
              <Plus className="size-4" aria-hidden /> Adicionar
            </button>
          </div>
        </form>
      </div>
    </article>
  );
}

function ListItemRow({
  list,
  item,
  api,
  onAddToCart,
}: {
  list: ShoppingList;
  item: ListItem;
  api: ListsApi;
  onAddToCart: () => void;
}) {
  const { byId, products } = useCatalog();
  const product: Product | undefined = item.productId ? byId(item.productId) : undefined;
  const available = !!product && isAvailable(product);
  const name = product?.name ?? item.manualName ?? "Produto fora do catálogo";

  const substitutes = useMemo(() => {
    if (!product || available) return [];
    return substitutesFor(item, products, {
      limit: 3,
      excludeIds: list.items.map((i) => i.productId).filter((id): id is string => !!id),
    });
  }, [product, available, products, item, list.items]);

  const patch = (p: ItemPatch, success?: string) =>
    void runListAction(() => api.updateItem(list.id, item.id, p), {
      success,
      error: "Não foi possível atualizar o item. Tente novamente.",
    });

  return (
    <li className="py-3">
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex min-w-52 flex-1 items-center gap-2">
          <input
            type="checkbox"
            checked={!!item.completed}
            onChange={(e) => patch({ completed: e.target.checked })}
            aria-label={`Marcar ${name} como concluído`}
            className="size-5 shrink-0 accent-[var(--primary)]"
          />
          <span className={item.completed ? "text-muted-foreground line-through" : ""}>
            {product?.slug ? (
              <Link
                to="/produto/$slug"
                params={{ slug: product.slug }}
                className="font-medium text-foreground hover:text-primary"
              >
                {name}
              </Link>
            ) : (
              <span className="font-medium text-foreground">{name}</span>
            )}
            {!item.productId && (
              <span className="ml-2 rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                manual
              </span>
            )}
            {item.productId && !product && (
              <span className="ml-2 rounded-full bg-destructive/10 px-2 py-0.5 text-[11px] font-semibold text-destructive">
                fora do catálogo
              </span>
            )}
            {product && !available && (
              <span className="ml-2 rounded-full bg-destructive/10 px-2 py-0.5 text-[11px] font-semibold text-destructive">
                esgotado
              </span>
            )}
          </span>
        </label>

        <span className="text-sm text-muted-foreground">
          {product
            ? `${formatBRL(product.price)} × ${item.quantity} = ${formatBRL(product.price * item.quantity)}`
            : "sem preço"}
        </span>

        <span className="inline-flex items-center rounded-lg border border-input">
          <button
            type="button"
            aria-label={`Diminuir quantidade de ${name}`}
            disabled={item.quantity <= 1}
            onClick={() => patch({ quantity: Math.max(1, item.quantity - 1) })}
            className="grid size-10 place-items-center hover:text-primary disabled:opacity-40"
          >
            <Minus className="size-4" aria-hidden />
          </button>
          <span className="min-w-8 text-center text-sm font-bold" aria-live="polite">
            {item.quantity}
          </span>
          <button
            type="button"
            aria-label={`Aumentar quantidade de ${name}`}
            disabled={item.quantity >= 99}
            onClick={() => patch({ quantity: Math.min(99, item.quantity + 1) })}
            className="grid size-10 place-items-center hover:text-primary disabled:opacity-40"
          >
            <Plus className="size-4" aria-hidden />
          </button>
        </span>

        <button
          type="button"
          onClick={onAddToCart}
          disabled={!!item.completed}
          className={btn}
          title="Adicionar só este item ao carrinho"
        >
          <ShoppingCart className="size-4" aria-hidden /> Carrinho
        </button>
        <button
          type="button"
          onClick={() =>
            void runListAction(() => api.removeItem(list.id, item.id), {
              success: "Item removido da lista",
              error: "Não foi possível remover. Tente novamente.",
            })
          }
          aria-label={`Remover ${name} da lista`}
          className="grid size-10 place-items-center rounded-lg border border-border text-muted-foreground hover:border-destructive hover:text-destructive"
        >
          <Trash2 className="size-4" aria-hidden />
        </button>
      </div>

      <div className="mt-2 flex flex-wrap gap-2 pl-7">
        {!item.productId && (
          <input
            defaultValue={item.manualName ?? ""}
            key={`name-${item.manualName ?? ""}`}
            aria-label={`Nome do item manual ${name}`}
            maxLength={120}
            className={`${inputCls} min-w-44 flex-1 sm:max-w-xs`}
            onBlur={(e) => {
              const v = e.target.value.trim();
              if (v && v !== item.manualName) patch({ manualName: v }, "Item renomeado");
              else e.target.value = item.manualName ?? "";
            }}
          />
        )}
        <input
          defaultValue={item.note ?? ""}
          key={`note-${item.note ?? ""}`}
          placeholder="Observação…"
          aria-label={`Observação de ${name}`}
          maxLength={200}
          className={`${inputCls} min-w-44 flex-1 sm:max-w-sm`}
          onBlur={(e) => {
            const v = e.target.value.trim();
            if (v !== (item.note ?? "")) patch({ note: v || null }, "Observação salva");
          }}
        />
      </div>

      {substitutes.length > 0 && (
        <div className="mt-2 pl-7 text-sm">
          <p className="text-muted-foreground">
            Indisponível agora. Substitutos da mesma categoria:
          </p>
          <ul className="mt-1 flex flex-wrap gap-2">
            {substitutes.map(({ product: s, priceDifference }) => (
              <li key={s.id}>
                <button
                  type="button"
                  onClick={() => patch({ productId: s.id }, `Item trocado por ${s.name}`)}
                  className={btn}
                  title={`Trocar este item por ${s.name}`}
                >
                  Trocar por {s.name} · {formatBRL(s.price)}
                  {priceDifference !== 0 &&
                    ` (${priceDifference > 0 ? "+" : "−"}${formatBRL(Math.abs(priceDifference))})`}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </li>
  );
}
