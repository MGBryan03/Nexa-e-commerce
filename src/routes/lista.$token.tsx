import { useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { Check, ListChecks, ShoppingCart } from "lucide-react";
import { toast } from "sonner";
import { STORE_NAME } from "@/config/store";
import { seoHead } from "@/lib/seo";
import { Footer } from "@/components/Footer";
import { Header } from "@/components/Header";
import { routeError } from "@/components/RouteError";
import { formatBRL, isAvailable } from "@/data/products";
import { useCart } from "@/lib/cart";
import { useCatalog, useEnsureProducts } from "@/lib/catalog";
import { getSaleMode, getVariants } from "@/lib/product-sale";
import { getSharedList } from "@/lib/lists";

export const Route = createFileRoute("/lista/$token")({
  head: () =>
    seoHead({
      title: `Lista compartilhada | ${STORE_NAME}`,
      description: `Uma lista de compras compartilhada da loja ${STORE_NAME}.`,
      noindex: true,
    }),
  component: SharedListPage,
  errorComponent: routeError("lista_compartilhada", "a lista compartilhada"),
});

function SharedListPage() {
  const { token } = Route.useParams();
  const { byId, ready } = useCatalog();
  const { add, setDrawerOpen } = useCart();
  const [report, setReport] = useState<string | null>(null);
  const q = useQuery({
    queryKey: ["shared-list", token],
    queryFn: () => getSharedList(token),
    retry: false,
  });
  const list = q.data;
  useEnsureProducts((list?.items ?? []).map((i) => i.productId));

  const estimated = (list?.items ?? []).reduce((sum, i) => {
    if (i.completed || !i.productId) return sum;
    const p = byId(i.productId);
    return p && isAvailable(p) ? sum + p.price * i.quantity : sum;
  }, 0);

  const addAll = () => {
    if (!list) return;
    const added: string[] = [];
    const skipped: string[] = [];
    for (const i of list.items) {
      const p = i.productId ? byId(i.productId) : undefined;
      const name = p?.name ?? i.manualName ?? "Produto fora do catálogo";
      if (i.completed) skipped.push(`${name} (concluído)`);
      else if (!i.productId) skipped.push(`${name} (item manual)`);
      else if (!p) skipped.push(`${name} (fora do catálogo)`);
      else if (!isAvailable(p)) skipped.push(`${name} (esgotado)`);
      else if (getVariants(p).length > 0 || getSaleMode(p) === "weight")
        skipped.push(`${name} (escolha opção/peso na página do produto)`);
      else {
        if (
          add(p, {
            qty: p.stock == null ? i.quantity : Math.min(i.quantity, p.stock),
            silent: true,
          }) > 0
        )
          added.push(name);
        else skipped.push(`${name} (limite do carrinho/estoque)`);
      }
    }
    setReport(
      [
        added.length ? `Adicionados: ${added.join("; ")}.` : "Nada foi adicionado.",
        skipped.length ? `Fora: ${skipped.join("; ")}.` : "",
      ]
        .filter(Boolean)
        .join(" "),
    );
    toast[added.length ? "success" : "info"](
      added.length
        ? `${added.length} item(ns) no carrinho${skipped.length ? `; ${skipped.length} fora (veja o relatório)` : ""}.`
        : "Nenhum item disponível para adicionar.",
      added.length
        ? { action: { label: "Ver carrinho", onClick: () => setDrawerOpen(true) } }
        : undefined,
    );
  };

  return (
    <>
      <Header />
      <main id="conteudo" tabIndex={-1} className="mx-auto max-w-3xl px-4 py-6">
        {q.isLoading || !ready ? (
          <p className="text-sm text-muted-foreground" aria-live="polite">
            Abrindo a lista compartilhada…
          </p>
        ) : q.isError ? (
          <div className="rounded-xl border border-border bg-card p-8 text-center">
            <ListChecks className="mx-auto size-10 text-muted-foreground" aria-hidden />
            <h1 className="mt-3 text-lg font-bold text-foreground">
              Não foi possível abrir esta lista
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              O link pode ter sido revogado ou o compartilhamento ainda não está ativo nesta loja.
              Peça um link novo para quem compartilhou.
            </p>
            <Link
              to="/"
              className="mt-4 inline-flex min-h-11 items-center rounded-lg bg-primary px-4 text-sm font-semibold text-primary-foreground hover:bg-primary-dark"
            >
              Ir para a loja
            </Link>
          </div>
        ) : !list ? (
          <div className="rounded-xl border border-border bg-card p-8 text-center">
            <ListChecks className="mx-auto size-10 text-muted-foreground" aria-hidden />
            <h1 className="mt-3 text-lg font-bold text-foreground">Lista não encontrada</h1>
            <p className="mt-1 text-sm text-muted-foreground">
              Este link não corresponde a nenhuma lista compartilhada (pode ter sido revogado).
            </p>
            <Link
              to="/"
              className="mt-4 inline-flex min-h-11 items-center rounded-lg bg-primary px-4 text-sm font-semibold text-primary-foreground hover:bg-primary-dark"
            >
              Ir para a loja
            </Link>
          </div>
        ) : (
          <>
            <h1 className="flex items-center gap-2 text-2xl font-bold text-foreground">
              <ListChecks className="size-6 text-primary" aria-hidden /> {list.name}
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              Lista compartilhada (somente leitura). Estimado dos itens pendentes disponíveis, com
              preços atuais: <strong className="text-foreground">{formatBRL(estimated)}</strong>
            </p>
            <button
              type="button"
              onClick={addAll}
              disabled={list.items.length === 0}
              className="mt-4 inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-primary px-4 text-sm font-semibold text-primary-foreground hover:bg-primary-dark disabled:opacity-50"
            >
              <ShoppingCart className="size-4" aria-hidden /> Adicionar disponíveis ao carrinho
            </button>
            {report && (
              <p
                className="mt-3 rounded-lg border border-border bg-muted/50 p-3 text-sm text-muted-foreground"
                aria-live="polite"
              >
                {report}
              </p>
            )}
            {list.items.length === 0 ? (
              <p className="mt-6 text-sm text-muted-foreground">Esta lista está vazia.</p>
            ) : (
              <ul className="mt-5 divide-y divide-border rounded-xl border border-border bg-card px-4">
                {list.items.map((i, idx) => {
                  const p = i.productId ? byId(i.productId) : undefined;
                  const name = p?.name ?? i.manualName ?? "Produto fora do catálogo";
                  const available = !!p && isAvailable(p);
                  return (
                    <li key={idx} className="flex flex-wrap items-center gap-2 py-3">
                      <span className="flex min-w-52 flex-1 items-center gap-2">
                        {i.completed && (
                          <Check className="size-4 shrink-0 text-primary" aria-hidden />
                        )}
                        <span
                          className={
                            i.completed
                              ? "text-muted-foreground line-through"
                              : "font-medium text-foreground"
                          }
                        >
                          {p?.slug ? (
                            <Link
                              to="/produto/$slug"
                              params={{ slug: p.slug }}
                              className="hover:text-primary"
                            >
                              {name}
                            </Link>
                          ) : (
                            name
                          )}
                        </span>
                        {!i.productId && (
                          <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                            manual
                          </span>
                        )}
                        {i.productId && !available && (
                          <span className="rounded-full bg-destructive/10 px-2 py-0.5 text-[11px] font-semibold text-destructive">
                            {p ? "esgotado" : "fora do catálogo"}
                          </span>
                        )}
                      </span>
                      <span className="text-sm text-muted-foreground">
                        {i.quantity}×
                        {p ? ` ${formatBRL(p.price)} = ${formatBRL(p.price * i.quantity)}` : ""}
                      </span>
                      {i.note && (
                        <span className="w-full text-sm text-muted-foreground">{i.note}</span>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            <p className="mt-4 text-sm text-muted-foreground">
              Quer suas próprias listas?{" "}
              <Link to="/listas" className="font-semibold text-primary hover:underline">
                Criar em Minhas listas
              </Link>
              .
            </p>
          </>
        )}
      </main>
      <Footer />
    </>
  );
}
