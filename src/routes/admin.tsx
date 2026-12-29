import { ProductCSVPanel } from "@/components/ProductCSVPanel";
import { MediaCenter } from "@/components/admin/MediaCenter";
import { StockPanel } from "@/components/admin/StockPanel";
import { IntegrationsPanel } from "@/components/admin/IntegrationsPanel";
import { PromotionsPanel } from "@/components/admin/PromotionsPanel";
import { PaymentsPanel } from "@/components/admin/PaymentsPanel";
import { STORE_BRANDING_FIELDS, STORE_COLORS, STORE_LOGO_URL, STORE_NAME } from "@/config/store";
import { Logo } from "@/components/Logo";
import { useStoreBranding } from "@/lib/catalog";
import { formatVariantsText, parseVariantsText } from "@/lib/product-sale";
import { createFileRoute, Link, useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Header } from "@/components/Header";
import { Loading } from "@/components/Loading";
import { useAuth } from "@/lib/auth";
import { supabase } from "@/integrations/supabase/client";
import {
  bulkProductStatus,
  checkIsAdmin,
  getAdminDashboard,
  getAdminOrder,
  listAdminOrders,
  listAdminProducts,
  saveCategory,
  saveProduct,
  updateAdminOrder,
  type ProductInput,
  type VariantInput,
} from "@/lib/admin.functions";
import {
  LOW_STOCK_LIMIT,
  ORDER_STATUSES,
  STATUS_LABEL,
  nextStatuses,
  type OrderStatus,
} from "@/lib/admin";

export const Route = createFileRoute("/admin")({
  head: () => ({
    meta: [
      { name: "robots", content: "noindex, nofollow" },
      { title: `Painel administrativo | ${STORE_NAME}` },
      {
        name: "description",
        content: `Área restrita para a operação da loja ${STORE_NAME}: vendas, produtos e pedidos.`,
      },
      { property: "og:title", content: `Painel administrativo | ${STORE_NAME}` },
      { property: "og:description", content: `Área restrita da operação da loja ${STORE_NAME}.` },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
      { name: "robots", content: "noindex" },
    ],
  }),
  component: AdminPage,
});

const brl = (n: number) => n.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const input = "w-full rounded-md border border-input bg-background px-3 py-2 text-sm";
const btn =
  "rounded-md bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-50";
const btn2 = "rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted";
const card = "rounded-xl border border-border bg-card p-4";

function AdminPage() {
  const { user, loading } = useAuth();
  const check = useServerFn(checkIsAdmin);
  const role = useQuery({
    queryKey: ["admin", "role", user?.id],
    queryFn: () => check(),
    enabled: !!user,
  });
  const [tab, setTab] = useState<
    | "dash"
    | "products"
    | "promotions"
    | "payments"
    | "stock"
    | "media"
    | "orders"
    | "integrations"
    | "brand"
  >("dash");

  let body;
  if (loading || (user && role.isLoading))
    body = <Loading label="Verificando acesso..." className="justify-center py-20" />;
  else if (!user)
    body = (
      <p className="py-20 text-center">
        Entre com uma conta de administrador.{" "}
        <Link to="/conta" className="font-semibold text-primary underline">
          Entrar
        </Link>
      </p>
    );
  else if (!role.data?.isAdmin)
    body = <p className="py-20 text-center">Esta área é restrita à equipe da loja {STORE_NAME}.</p>;
  else
    body = (
      <>
        <div className="mb-6 flex flex-wrap gap-2" role="tablist">
          {(
            [
              ["dash", "Visão geral"],
              ["products", "Produtos"],
              ["promotions", "Promoções"],
              ["payments", "Pagamentos"],
              ["stock", "Estoque"],
              ["media", "Mídia"],
              ["orders", "Pedidos"],
              ["integrations", "Integrações"],
              ["brand", "Marca"],
            ] as const
          ).map(([k, l]) => (
            <button
              key={k}
              role="tab"
              aria-selected={tab === k}
              onClick={() => setTab(k)}
              className={`rounded-full px-4 py-2 text-sm font-semibold ${tab === k ? "bg-primary text-primary-foreground" : "bg-muted"}`}
            >
              {l}
            </button>
          ))}
        </div>
        {tab === "dash" && <Dashboard />}
        {tab === "products" && <Products />}
        {tab === "promotions" && <PromotionsPanel />}
        {tab === "payments" && <PaymentsPanel />}
        {tab === "stock" && <StockPanel />}
        {tab === "media" && <MediaCenter />}
        {tab === "orders" && <Orders />}
        {tab === "integrations" && <IntegrationsPanel />}
        {tab === "brand" && <Branding />}
      </>
    );

  return (
    <div className="min-h-screen bg-background">
      <Header />
      <main className="mx-auto max-w-6xl px-4 py-8">
        <h1 className="mb-6 text-2xl font-bold">Painel administrativo</h1>
        {body}
      </main>
    </div>
  );
}

/**
 * Marca da loja (white-label): somente leitura nesta tela. A configuração
 * de build vem das variáveis VITE_STORE_* (src/config/store.ts); quando a
 * loja existe no banco (tabela stores), os dados dela aparecem abaixo.
 * Trocar a marca = ajustar as variáveis e reconstruir/republicar.
 */
function Branding() {
  const store = useStoreBranding();
  return (
    <div className="space-y-4">
      <div className={card}>
        <h2 className="mb-1 font-semibold">Marca atual da vitrine</h2>
        <p className="mb-4 text-sm text-muted-foreground">
          Configuração somente leitura: os valores vêm das variáveis de ambiente{" "}
          <code>VITE_STORE_*</code> do deploy (padrão Nexxa). Para trocar nome, logo, cores ou
          contato de uma loja, ajuste as variáveis e reconstrua/republique — nenhum código muda.
        </p>
        <div className="mb-4 flex items-center gap-4 rounded-lg bg-primary p-4 text-primary-foreground">
          <Logo className="h-10" />
          <div className="flex gap-2" aria-label="Cores da marca">
            {[STORE_COLORS.primary, STORE_COLORS.primaryDark, STORE_COLORS.ink].map((c) => (
              <span
                key={c}
                title={c}
                className="size-8 rounded-md border border-white/40"
                style={{ background: c }}
              />
            ))}
          </div>
          <span className="text-sm">{STORE_LOGO_URL ? "Logo por URL" : "Logo textual"}</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-muted text-left">
              <tr>
                <th className="p-2">Campo</th>
                <th className="p-2">Valor atual</th>
                <th className="p-2">Variável</th>
              </tr>
            </thead>
            <tbody>
              {STORE_BRANDING_FIELDS.map((f) => (
                <tr key={f.env} className="border-t border-border">
                  <td className="p-2">{f.label}</td>
                  <td className="p-2">
                    {f.value || <span className="text-muted-foreground">(vazio)</span>}
                  </td>
                  <td className="p-2">
                    <code className="text-xs">{f.env}</code>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <div className={card}>
        <h2 className="mb-1 font-semibold">Loja no banco (tenant)</h2>
        {store ? (
          <dl className="grid gap-1 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-muted-foreground">Nome</dt>
              <dd>{store.name}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Slug</dt>
              <dd>{store.slug}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Logo</dt>
              <dd>{store.logoUrl ?? "(textual)"}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Cor principal</dt>
              <dd>{store.primaryColor ?? "—"}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">WhatsApp</dt>
              <dd>{store.contactWhatsapp ?? "—"}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">E-mail</dt>
              <dd>{store.contactEmail ?? "—"}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Endereço</dt>
              <dd>{store.address ?? "—"}</dd>
            </div>
          </dl>
        ) : (
          <p className="text-sm text-muted-foreground">
            Nenhuma loja retornada pelo catálogo ainda (antes da migration da Fase 17 a vitrine usa
            só a configuração de build acima).
          </p>
        )}
      </div>
    </div>
  );
}

function Dashboard() {
  const fn = useServerFn(getAdminDashboard);
  const { data, isLoading, error } = useQuery({ queryKey: ["admin", "dash"], queryFn: () => fn() });
  if (isLoading) return <Loading label="Carregando números..." />;
  if (error || !data)
    return <p className="text-destructive">Não foi possível carregar o painel.</p>;
  const stat = (l: string, v: string | number) => (
    <div className={card}>
      <p className="text-xs text-muted-foreground">{l}</p>
      <p className="text-xl font-bold">{v}</p>
    </div>
  );
  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
        {stat("Vendas hoje", `${brl(data.salesToday)} (${data.ordersToday})`)}
        {stat("Vendas 7 dias", `${brl(data.salesWeek)} (${data.ordersWeek})`)}
        {stat("Ticket médio (7 dias)", brl(data.avgTicket))}
        {stat("Pendentes", data.counts["pending_confirmation"] ?? 0)}
        {stat("Confirmados", data.counts["confirmed"] ?? 0)}
        {stat("Em preparação", data.counts["preparing"] ?? 0)}
        {stat(
          "Em entrega",
          (data.counts["out_for_delivery"] ?? 0) + (data.counts["ready_for_delivery"] ?? 0),
        )}
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        <div className={card}>
          <h2 className="mb-2 font-semibold">Mais vendidos (7 dias)</h2>
          {data.topProducts.length ? (
            <ol className="space-y-1 text-sm">
              {data.topProducts.map((p) => (
                <li key={p.id}>
                  {p.name} — {p.qty} un.
                </li>
              ))}
            </ol>
          ) : (
            <p className="text-sm text-muted-foreground">Sem vendas no período.</p>
          )}
        </div>
        <div className={card}>
          <h2 className="mb-2 font-semibold">Estoque baixo (até {LOW_STOCK_LIMIT})</h2>
          {data.lowStock.length ? (
            <ul className="space-y-1 text-sm">
              {data.lowStock.map((p) => (
                <li key={p.id}>
                  {p.name} — {p.stock}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground">
              Nenhum produto com estoque informado abaixo do limite.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

const EMPTY: ProductInput = {
  id: "",
  name: "",
  brand: "",
  category_slug: "",
  price: 0,
  old_price: null,
  unit: "",
  emoji: "🛒",
  image_url: null,
  stock: null,
  active: true,
  featured: false,
  subcategory: null,
  category_name: null,
  weight_value: null,
  weight_unit: null,
  volume_value: null,
  volume_unit: null,
  sale_mode: "unit",
  price_per_kg: null,
  min_increment_grams: null,
  default_grams: null,
  weight_tolerance_percent: 0,
};

function Products() {
  const router = useRouter();
  const qc = useQueryClient();
  const list = useServerFn(listAdminProducts);
  const { data, isLoading } = useQuery({ queryKey: ["admin", "products"], queryFn: () => list() });
  const [q, setQ] = useState("");
  const [edit, setEdit] = useState<{
    p: ProductInput;
    isNew: boolean;
    variantsText: string;
    duplicatedFrom?: string | undefined;
  } | null>(null);
  const [bulkCategory, setBulkCategory] = useState("");
  const [bulkSubcategory, setBulkSubcategory] = useState("");
  const [bulkFeatured, setBulkFeatured] = useState("");
  const [bulkPricePct, setBulkPricePct] = useState("");
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkMsg, setBulkMsg] = useState<string | null>(null);
  const saveOne = useServerFn(saveProduct);
  const [catEdit, setCatEdit] = useState(false);
  const [csvOpen, setCsvOpen] = useState(false);
  const [department, setDepartment] = useState("");
  const [status, setStatus] = useState("");
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState<string[]>([]);
  const bulk = useServerFn(bulkProductStatus);
  const bulkMutation = useMutation({
    mutationFn: (status: "active" | "inactive" | "archived") =>
      bulk({ data: { ids: selected, status } }),
    onSuccess: () => {
      setSelected([]);
      void qc.invalidateQueries({ queryKey: ["admin"] });
      void router.invalidate();
    },
  });
  if (isLoading || !data) return <Loading label="Carregando produtos..." />;
  const term = q.trim().toLowerCase();
  const rows = data.products.filter(
    (p) =>
      (!term ||
        `${p.name} ${p.brand} ${p.id} ${p.sku ?? ""} ${p.ean ?? ""}`
          .toLowerCase()
          .includes(term)) &&
      (!department || p.category_slug === department) &&
      (!status || p.status === status),
  );
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["admin"] });
    void router.invalidate();
  };
  const allVariants = data.variants ?? [];
  const variantsOf = (productId: string) => allVariants.filter((v) => v.product_id === productId);
  const variantsTextOf = (productId: string, stripSku = false) =>
    formatVariantsText(
      variantsOf(productId).map((v) => ({
        id: v.id,
        name: v.name,
        price: Number(v.price),
        stock: v.stock,
        ...(stripSku || !v.sku ? {} : { sku: v.sku }),
      })),
    );
  // Edição em massa além do status, com a função existente (saveProduct por
  // produto, em sequência): categoria, subcategoria, destaque e preço %.
  const applyBulkEdit = async () => {
    const pct = bulkPricePct.trim() ? Number(bulkPricePct.replace(",", ".")) : null;
    if (pct != null && (!Number.isFinite(pct) || pct < -90 || pct > 200)) {
      setBulkMsg("Ajuste de preço deve ficar entre -90% e +200%.");
      return;
    }
    if (!bulkCategory && !bulkSubcategory.trim() && !bulkFeatured && pct == null) {
      setBulkMsg("Escolha ao menos um campo para aplicar na seleção.");
      return;
    }
    setBulkBusy(true);
    setBulkMsg(null);
    let ok = 0;
    const failed: string[] = [];
    for (const row of data.products.filter((r) => selected.includes(r.id))) {
      const price =
        pct == null
          ? Number(row.price)
          : Math.round(Number(row.price) * (1 + pct / 100) * 100) / 100;
      const oldPrice = row.old_price == null ? null : Number(row.old_price);
      try {
        await saveOne({
          data: {
            product: {
              ...row,
              price,
              old_price: oldPrice != null && oldPrice > price ? oldPrice : null,
              ...(bulkCategory
                ? {
                    category_slug: bulkCategory,
                    category_name:
                      data.categories.find((c) => c.slug === bulkCategory)?.name ?? null,
                  }
                : {}),
              ...(bulkSubcategory.trim() ? { subcategory: bulkSubcategory.trim() } : {}),
              ...(bulkFeatured ? { featured: bulkFeatured === "yes" } : {}),
            } as ProductInput,
            isNew: false,
          },
        });
        ok++;
      } catch {
        failed.push(row.name);
      }
    }
    setBulkBusy(false);
    setBulkMsg(
      failed.length
        ? `${ok} produto(s) atualizado(s); falhou em: ${failed.join(", ")}.`
        : `${ok} produto(s) atualizado(s) em massa.`,
    );
    if (!failed.length) setSelected([]);
    refresh();
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2">
        <input
          className={`${input} max-w-xs`}
          placeholder="Buscar produto..."
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setPage(0);
          }}
          aria-label="Buscar produto"
        />
        <button
          className={btn}
          onClick={() =>
            setEdit({
              p: { ...EMPTY, category_slug: data.categories[0]?.slug ?? "" },
              isNew: true,
              variantsText: "",
            })
          }
        >
          Novo produto
        </button>
        <button className={btn2} onClick={() => setCatEdit((v) => !v)}>
          Departamentos
        </button>
      </div>
      <div className="flex flex-wrap gap-2">
        <label className="text-sm">
          Departamento
          <select
            className={input}
            value={department}
            onChange={(e) => {
              setDepartment(e.target.value);
              setPage(0);
            }}
          >
            <option value="">Todos</option>
            {data.categories.map((c) => (
              <option key={c.slug} value={c.slug}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <label className="text-sm">
          Situação
          <select
            className={input}
            value={status}
            onChange={(e) => {
              setStatus(e.target.value);
              setPage(0);
            }}
          >
            <option value="">Todas</option>
            <option value="active">Ativos</option>
            <option value="inactive">Inativos</option>
            <option value="archived">Arquivados</option>
          </select>
        </label>
        <button type="button" className={btn2} onClick={() => setCsvOpen((v) => !v)}>
          Importar / exportar CSV
        </button>
      </div>
      {csvOpen && <ProductCSVPanel products={data.products} onSaved={refresh} />}
      {selected.length > 0 && (
        <div className={`${card} space-y-3`}>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold">{selected.length} selecionados</span>
            {(["active", "inactive", "archived"] as const).map((s) => (
              <button
                key={s}
                className={btn2}
                disabled={bulkMutation.isPending || bulkBusy}
                onClick={() => bulkMutation.mutate(s)}
              >
                {s === "active"
                  ? "Ativar seleção"
                  : s === "inactive"
                    ? "Desativar seleção"
                    : "Arquivar seleção"}
              </button>
            ))}
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <label className="text-sm">
              Categoria
              <select
                className={input}
                value={bulkCategory}
                onChange={(e) => setBulkCategory(e.target.value)}
              >
                <option value="">Não alterar</option>
                {data.categories.map((c) => (
                  <option key={c.slug} value={c.slug}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-sm">
              Subcategoria
              <input
                className={input}
                value={bulkSubcategory}
                onChange={(e) => setBulkSubcategory(e.target.value)}
                placeholder="Não alterar"
              />
            </label>
            <label className="text-sm">
              Destaque
              <select
                className={input}
                value={bulkFeatured}
                onChange={(e) => setBulkFeatured(e.target.value)}
              >
                <option value="">Não alterar</option>
                <option value="yes">Destacar</option>
                <option value="no">Remover destaque</option>
              </select>
            </label>
            <label className="text-sm">
              Ajuste de preço (%)
              <input
                className={`${input} w-28`}
                inputMode="decimal"
                value={bulkPricePct}
                onChange={(e) => setBulkPricePct(e.target.value)}
                placeholder="Ex.: 5 ou -10"
              />
            </label>
            <button
              type="button"
              className={btn}
              disabled={bulkBusy}
              onClick={() => void applyBulkEdit()}
            >
              {bulkBusy ? "Aplicando..." : "Aplicar na seleção"}
            </button>
          </div>
          {bulkMsg && (
            <p role="status" className="text-sm">
              {bulkMsg}
            </p>
          )}
        </div>
      )}
      {bulkMutation.error && (
        <p role="alert" className="text-sm text-destructive">
          {bulkMutation.error.message}
        </p>
      )}
      {catEdit && <Categories cats={data.categories} onSaved={refresh} />}
      {edit && (
        <ProductForm
          key={edit.p.id || "new"}
          initial={edit.p}
          isNew={edit.isNew}
          initialVariantsText={edit.variantsText}
          duplicatedFrom={edit.duplicatedFrom}
          cats={data.categories}
          onClose={() => setEdit(null)}
          onSaved={() => {
            setEdit(null);
            refresh();
          }}
        />
      )}
      <p className="text-sm text-muted-foreground">{rows.length} produtos</p>
      <div className="overflow-x-auto rounded-xl border border-border">
        <table className="w-full text-sm">
          <thead className="bg-muted text-left">
            <tr>
              <th className="p-2">Produto</th>
              <th className="p-2">Preço</th>
              <th className="p-2">Estoque</th>
              <th className="p-2">Situação</th>
              <th className="p-2" />
            </tr>
          </thead>
          <tbody>
            {rows
              .slice(
                Math.min(page, Math.max(0, Math.ceil(rows.length / 25) - 1)) * 25,
                (Math.min(page, Math.max(0, Math.ceil(rows.length / 25) - 1)) + 1) * 25,
              )
              .map((p) => (
                <tr key={p.id} className="border-t border-border">
                  <td className="p-2">
                    <label className="inline-flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={selected.includes(p.id)}
                        onChange={(e) =>
                          setSelected((prev) =>
                            e.target.checked ? [...prev, p.id] : prev.filter((id) => id !== p.id),
                          )
                        }
                        aria-label={`Selecionar ${p.name}`}
                      />
                      {p.name}
                    </label>
                    <div className="text-xs text-muted-foreground">
                      {p.brand} · {p.id}
                      {p.subcategory ? ` · ${p.subcategory}` : ""}
                      {p.sale_mode === "weight" ? " · venda por peso" : ""}
                      {variantsOf(p.id).length ? ` · ${variantsOf(p.id).length} variações` : ""}
                    </div>
                  </td>
                  <td className="p-2">
                    {brl(Number(p.price))}
                    {p.old_price && (
                      <div className="text-xs text-muted-foreground line-through">
                        {brl(Number(p.old_price))}
                      </div>
                    )}
                  </td>
                  <td className="p-2">{p.stock ?? "—"}</td>
                  <td className="p-2">
                    {p.status === "archived" ? "Arquivado" : p.active ? "Ativo" : "Inativo"}
                    {p.featured && " · Destaque"}
                  </td>
                  <td className="p-2">
                    <button
                      className={btn2}
                      onClick={() =>
                        setEdit({
                          p: {
                            ...p,
                            price: Number(p.price),
                            old_price: p.old_price == null ? null : Number(p.old_price),
                          },
                          isNew: false,
                          variantsText: variantsTextOf(p.id),
                        })
                      }
                    >
                      Editar
                    </button>
                    <button
                      type="button"
                      className={`${btn2} ml-2`}
                      onClick={() =>
                        setEdit({
                          p: {
                            ...p,
                            id: "",
                            name: `${p.name} (cópia)`,
                            slug: null,
                            sku: null,
                            ean: null,
                            external_id: null,
                            stock: null,
                            active: false,
                            featured: false,
                            status: "inactive",
                            price: Number(p.price),
                            old_price: p.old_price == null ? null : Number(p.old_price),
                          },
                          isNew: true,
                          variantsText: variantsTextOf(p.id, true),
                          duplicatedFrom: p.name,
                        })
                      }
                    >
                      Duplicar
                    </button>
                  </td>
                </tr>
              ))}
          </tbody>
        </table>
      </div>
      <div className="flex items-center gap-3 text-sm">
        <button
          className={btn2}
          disabled={page <= 0}
          onClick={() => setPage((v) => Math.max(0, v - 1))}
        >
          Anterior
        </button>
        <span>
          Página {Math.min(page + 1, Math.max(1, Math.ceil(rows.length / 25)))} de{" "}
          {Math.max(1, Math.ceil(rows.length / 25))}
        </span>
        <button
          className={btn2}
          disabled={(page + 1) * 25 >= rows.length}
          onClick={() => setPage((v) => v + 1)}
        >
          Próxima
        </button>
      </div>
    </div>
  );
}

function ProductForm({
  initial,
  isNew,
  initialVariantsText,
  duplicatedFrom,
  cats,
  onClose,
  onSaved,
}: {
  initial: ProductInput;
  isNew: boolean;
  initialVariantsText: string;
  duplicatedFrom?: string | undefined;
  cats: { slug: string; name: string }[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [p, setP] = useState({
    ...EMPTY,
    ...initial,
    images: initial.images ?? (initial.image_url ? [initial.image_url] : []),
  });
  const [variantsText, setVariantsText] = useState(initialVariantsText);
  const [variantsErr, setVariantsErr] = useState<string | null>(null);
  const save = useServerFn(saveProduct);
  const m = useMutation({
    mutationFn: () => {
      const parsed = parseVariantsText(variantsText);
      if (parsed.errors.length) throw new Error(parsed.errors.join(" "));
      // ID da variação é único na loja: prefixa com o código do produto
      // (mantém o ID de quem já tem o prefixo, ex.: ao editar).
      const variants: VariantInput[] = parsed.variants.map((v) => ({
        id: v.id.startsWith(`${p.id}-`) || v.id === p.id ? v.id : `${p.id}-${v.id}`.slice(0, 80),
        product_id: p.id,
        name: v.name,
        price: v.price ?? (p.sale_mode === "weight" ? (p.price_per_kg ?? p.price) : p.price),
        stock: v.stock ?? null,
        sku: v.sku ?? null,
        status: "active" as const,
      }));
      const product: ProductInput = {
        ...p,
        category_name:
          cats.find((c) => c.slug === p.category_slug)?.name ?? p.category_name ?? null,
        // Peso/volume: valor e unidade sempre juntos (ou ambos vazios).
        weight_unit:
          p.weight_value == null ? null : ((p.weight_unit ?? "g") as ProductInput["weight_unit"]),
        volume_unit:
          p.volume_value == null ? null : ((p.volume_unit ?? "ml") as ProductInput["volume_unit"]),
        price_per_kg: p.sale_mode === "weight" ? (p.price_per_kg ?? null) : null,
        min_increment_grams: p.sale_mode === "weight" ? (p.min_increment_grams ?? 100) : null,
        default_grams:
          p.sale_mode === "weight" ? (p.default_grams ?? p.min_increment_grams ?? 100) : null,
        weight_tolerance_percent:
          p.sale_mode === "weight" ? (p.weight_tolerance_percent ?? 0) : null,
      } as ProductInput;
      // Antes da migration da Fase 17 as colunas novas não existem: só envia
      // os campos novos quando algum tem valor (ou o modo é peso).
      const fase17 = [
        "category_name",
        "weight_value",
        "weight_unit",
        "volume_value",
        "volume_unit",
        "sale_mode",
        "price_per_kg",
        "min_increment_grams",
        "default_grams",
        "weight_tolerance_percent",
      ] as const;
      if (
        product.sale_mode !== "weight" &&
        fase17.every((k) => product[k] == null || product[k] === "unit")
      ) {
        for (const k of fase17) delete product[k];
      }
      // Sem variações digitadas e sem variações anteriores, omite o campo:
      // o servidor não toca nas variações (e o painel segue salvando antes
      // da migration que cria a tabela de variações).
      const sendVariants = variants.length > 0 || initialVariantsText.trim().length > 0;
      return save({
        data: { product, isNew, ...(sendVariants ? { variants } : {}) },
      });
    },
    onSuccess: onSaved,
  });
  const set = <K extends keyof ProductInput>(k: K, v: ProductInput[K]) =>
    setP((s) => ({ ...s, [k]: v }));
  const num = (v: string) => (v === "" ? null : Number(v.replace(",", ".")));
  const [uploading, setUploading] = useState(false);
  const [upErr, setUpErr] = useState<string | null>(null);
  const upload = async (file: File) => {
    setUpErr(null);
    if (p.images.length >= 5) return setUpErr("Máximo de 5 fotos por produto.");
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type))
      return setUpErr("Use JPG, PNG ou WebP.");
    if (file.size > 5 * 1024 * 1024) return setUpErr("A imagem precisa ter no máximo 5 MB.");
    setUploading(true);
    try {
      const ext = (file.name.split(".").pop() || "jpg").toLowerCase().replace(/[^a-z0-9]/g, "");
      const path = `${(p.id || "novo").replace(/[^a-zA-Z0-9_-]/g, "_")}-${Date.now()}.${ext}`;
      const { error } = await supabase.storage
        .from("product-images")
        .upload(path, file, { contentType: file.type, upsert: true });
      if (error) throw error;
      const { data, error: e2 } = await supabase.storage
        .from("product-images")
        .createSignedUrl(path, 60 * 60 * 24 * 365 * 10);
      if (e2 || !data) throw e2;
      setP((prev) => ({
        ...prev,
        images: [...prev.images, data.signedUrl].slice(0, 5),
        image_url: prev.images[0] ?? data.signedUrl,
      }));
    } catch {
      setUpErr("Não foi possível enviar a imagem. Tente novamente.");
    } finally {
      setUploading(false);
    }
  };
  const field = (label: string, el: React.ReactNode) => (
    <label className="block text-sm">
      <span className="mb-1 block font-medium">{label}</span>
      {el}
    </label>
  );

  return (
    <form
      className={`${card} grid gap-3 md:grid-cols-3`}
      onSubmit={(e) => {
        e.preventDefault();
        const parsed = parseVariantsText(variantsText);
        if (parsed.errors.length) {
          setVariantsErr(parsed.errors.join(" "));
          return;
        }
        if (p.sale_mode === "weight" && !(p.price_per_kg && p.price_per_kg > 0)) {
          setVariantsErr("Venda por peso exige o preço por kg.");
          return;
        }
        m.mutate();
      }}
    >
      <h2 className="font-semibold md:col-span-3">
        {duplicatedFrom
          ? `Duplicar ${duplicatedFrom}`
          : isNew
            ? "Novo produto"
            : `Editar ${initial.name}`}
      </h2>
      {duplicatedFrom && (
        <p className="rounded-lg border border-border bg-muted/60 p-3 text-sm text-muted-foreground md:col-span-3">
          Cópia controlada de <b>{duplicatedFrom}</b>: informe um novo código para salvar. A cópia
          nasce inativa, sem SKU/EAN, sem estoque e sem destaque; fotos, descrições e variações (sem
          SKU) são copiadas para revisão antes de ativar.
        </p>
      )}
      {field(
        "Código",
        <input
          className={input}
          value={p.id}
          disabled={!isNew}
          onChange={(e) => set("id", e.target.value)}
        />,
      )}
      {field(
        "Nome",
        <input className={input} value={p.name} onChange={(e) => set("name", e.target.value)} />,
      )}
      {field(
        "Marca",
        <input className={input} value={p.brand} onChange={(e) => set("brand", e.target.value)} />,
      )}
      {field(
        "Categoria (departamento)",
        <select
          className={input}
          value={p.category_slug}
          onChange={(e) => set("category_slug", e.target.value)}
        >
          {cats.map((c) => (
            <option key={c.slug} value={c.slug}>
              {c.name}
            </option>
          ))}
        </select>,
      )}
      {field(
        "Unidade (ex.: 1 kg)",
        <input className={input} value={p.unit} onChange={(e) => set("unit", e.target.value)} />,
      )}
      {field(
        "Emoji",
        <input className={input} value={p.emoji} onChange={(e) => set("emoji", e.target.value)} />,
      )}
      {field(
        "Preço (R$)",
        <input
          className={input}
          inputMode="decimal"
          defaultValue={p.price || ""}
          onChange={(e) => set("price", num(e.target.value) ?? 0)}
        />,
      )}
      {field(
        "Preço 'de' na promoção (vazio = sem promoção)",
        <input
          className={input}
          inputMode="decimal"
          defaultValue={p.old_price ?? ""}
          onChange={(e) => set("old_price", num(e.target.value))}
        />,
      )}
      {field(
        "Estoque (vazio = não controlado)",
        <input
          className={input}
          inputMode="numeric"
          defaultValue={p.stock ?? ""}
          onChange={(e) => set("stock", num(e.target.value))}
        />,
      )}
      <fieldset className="md:col-span-3 space-y-3 rounded-lg border border-border p-3">
        <legend className="px-2 text-sm font-semibold">Fotos ({p.images.length}/5)</legend>
        <p className="text-xs text-muted-foreground">
          A primeira é a foto principal, exibida em toda a loja. JPG, PNG ou WebP, até 5 MB cada.
        </p>
        <div className="flex flex-wrap gap-3">
          {p.images.map((url, i) => (
            <div key={url} className="w-28 space-y-1">
              <img
                src={url}
                alt={`Foto ${i + 1} de ${p.name}`}
                className="aspect-square w-full rounded-lg border border-border object-contain"
              />
              <button
                type="button"
                className={`${btn2} w-full`}
                disabled={i === 0 || uploading}
                onClick={() =>
                  setP((prev) => ({
                    ...prev,
                    images: [url, ...prev.images.filter((x) => x !== url)],
                    image_url: url,
                  }))
                }
              >
                {i === 0 ? "Principal" : "Usar principal"}
              </button>
              <button
                type="button"
                className={`${btn2} w-full`}
                disabled={uploading}
                onClick={() =>
                  setP((prev) => {
                    const images = prev.images.filter((x) => x !== url);
                    return { ...prev, images, image_url: images[0] ?? null };
                  })
                }
              >
                Remover foto {i + 1}
              </button>
            </div>
          ))}
        </div>
        <label className={`${btn2} inline-block cursor-pointer`}>
          {uploading ? "Enviando foto..." : "Enviar imagem"}
          <input
            type="file"
            accept="image/png,image/jpeg,image/webp"
            className="sr-only"
            disabled={uploading || p.images.length >= 5}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void upload(f);
              e.target.value = "";
            }}
          />
        </label>
        {upErr && (
          <p role="alert" className="text-sm text-destructive">
            {upErr}
          </p>
        )}
      </fieldset>
      {(
        [
          ["slug", "URL amigável"],
          ["sku", "SKU interno"],
          ["ean", "EAN/GTIN"],
          ["manufacturer", "Fabricante"],
          ["short_description", "Descrição curta"],
          ["description", "Descrição completa"],
          ["net_content", "Conteúdo líquido (texto, ex.: 500 g)"],
          ["ingredients", "Ingredientes"],
          ["nutrition", "Informação nutricional"],
          ["allergens", "Alergênicos"],
          ["origin", "Origem"],
          ["storage_info", "Conservação"],
          ["notes", "Observações"],
        ] as const
      ).map(([key, label]) => (
        <div key={key}>
          {field(
            label,
            <textarea
              className={input}
              rows={key === "description" ? 3 : 1}
              value={p[key] ?? ""}
              onChange={(e) => set(key, e.target.value || null)}
            />,
          )}
        </div>
      ))}
      {field(
        "Subcategoria",
        <input
          className={input}
          value={p.subcategory ?? ""}
          onChange={(e) => set("subcategory", e.target.value || null)}
          placeholder="Ex.: Queijos"
        />,
      )}
      {field(
        "Peso da embalagem",
        <span className="flex gap-2">
          <input
            className={input}
            inputMode="decimal"
            value={p.weight_value ?? ""}
            onChange={(e) => set("weight_value", num(e.target.value))}
            placeholder="Ex.: 500"
            aria-label="Peso da embalagem"
          />
          <select
            className={`${input} w-24`}
            value={p.weight_unit ?? "g"}
            onChange={(e) => set("weight_unit", e.target.value as ProductInput["weight_unit"])}
            aria-label="Unidade de peso"
          >
            <option value="mg">mg</option>
            <option value="g">g</option>
            <option value="kg">kg</option>
          </select>
        </span>,
      )}
      {field(
        "Volume da embalagem",
        <span className="flex gap-2">
          <input
            className={input}
            inputMode="decimal"
            value={p.volume_value ?? ""}
            onChange={(e) => set("volume_value", num(e.target.value))}
            placeholder="Ex.: 350"
            aria-label="Volume da embalagem"
          />
          <select
            className={`${input} w-24`}
            value={p.volume_unit ?? "ml"}
            onChange={(e) => set("volume_unit", e.target.value as ProductInput["volume_unit"])}
            aria-label="Unidade de volume"
          >
            <option value="ml">ml</option>
            <option value="l">l</option>
          </select>
        </span>,
      )}
      <fieldset className="md:col-span-3 space-y-3 rounded-lg border border-border p-3">
        <legend className="px-2 text-sm font-semibold">Venda por peso e variações</legend>
        <div className="grid gap-3 md:grid-cols-3">
          {field(
            "Modo de venda",
            <select
              className={input}
              value={p.sale_mode ?? "unit"}
              onChange={(e) => set("sale_mode", e.target.value as ProductInput["sale_mode"])}
            >
              <option value="unit">Por unidade</option>
              <option value="weight">Por peso (fracionado)</option>
            </select>,
          )}
          {p.sale_mode === "weight" && (
            <>
              {field(
                "Preço por kg (R$)",
                <input
                  className={input}
                  inputMode="decimal"
                  value={p.price_per_kg ?? ""}
                  onChange={(e) => set("price_per_kg", num(e.target.value))}
                  placeholder="Ex.: 39,90"
                />,
              )}
              {field(
                "Incremento de peso (g)",
                <input
                  className={input}
                  type="number"
                  min="1"
                  value={p.min_increment_grams ?? ""}
                  onChange={(e) => set("min_increment_grams", num(e.target.value))}
                  placeholder="Ex.: 100"
                />,
              )}
              {field(
                "Peso padrão/mínimo (g)",
                <input
                  className={input}
                  type="number"
                  min="1"
                  value={p.default_grams ?? ""}
                  onChange={(e) => set("default_grams", num(e.target.value))}
                  placeholder="Ex.: 500"
                />,
              )}
              {field(
                "Tolerância de peso (%)",
                <input
                  className={input}
                  inputMode="decimal"
                  value={p.weight_tolerance_percent ?? 0}
                  onChange={(e) => set("weight_tolerance_percent", num(e.target.value) ?? 0)}
                />,
              )}
              <p className="text-xs text-muted-foreground md:col-span-2">
                O cliente pede em incrementos e vê peso/valor estimados. Com tolerância 0, qualquer
                diferença entre o peso pedido e o efetivamente separado é confirmada com o cliente
                antes da cobrança.
              </p>
            </>
          )}
        </div>
        {field(
          "Variações (uma por linha: código | nome | preço | estoque | SKU)",
          <textarea
            className={input}
            rows={4}
            value={variantsText}
            onChange={(e) => {
              setVariantsText(e.target.value);
              setVariantsErr(null);
            }}
            placeholder={"500g | Pacote 500 g | 12,90 | 20 |\n1kg | Pacote 1 kg | 22,90 | 10 |"}
            aria-describedby="variants-help"
          />,
        )}
        <p id="variants-help" className="text-xs text-muted-foreground">
          Código, preço, estoque e SKU podem ficar vazios (preço vazio usa o preço do produto).
          Deixe vazio para produto sem variações. Salvar grava esta lista completa: variação que
          sair da lista é removida.
        </p>
        {variantsErr && (
          <p role="alert" className="text-sm text-destructive">
            {variantsErr}
          </p>
        )}
      </fieldset>
      {field(
        "Quantidade por embalagem",
        <input
          className={input}
          type="number"
          min="1"
          value={p.pack_qty ?? ""}
          onChange={(e) => set("pack_qty", num(e.target.value))}
        />,
      )}
      {field(
        "Estoque mínimo",
        <input
          className={input}
          type="number"
          min="0"
          value={p.min_stock ?? ""}
          onChange={(e) => set("min_stock", num(e.target.value))}
        />,
      )}
      {field(
        "Produtos relacionados (códigos separados por vírgula)",
        <input
          className={input}
          value={(p.related_ids ?? []).join(", ")}
          onChange={(e) =>
            set(
              "related_ids",
              e.target.value
                .split(",")
                .map((v) => v.trim())
                .filter(Boolean),
            )
          }
        />,
      )}
      {field(
        "Situação",
        <select
          className={input}
          value={p.status ?? (p.active ? "active" : "inactive")}
          onChange={(e) => {
            const status = e.target.value as "active" | "inactive" | "archived";
            set("status", status);
            set("active", status === "active");
          }}
        >
          <option value="active">Ativo</option>
          <option value="inactive">Inativo</option>
          <option value="archived">Arquivado</option>
        </select>,
      )}
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={p.active}
          onChange={(e) => {
            set("active", e.target.checked);
            set("status", e.target.checked ? "active" : "inactive");
          }}
        />{" "}
        Disponível na loja
      </label>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={p.featured}
          onChange={(e) => set("featured", e.target.checked)}
        />{" "}
        Destaque
      </label>
      {m.error && (
        <p className="text-sm text-destructive md:col-span-3">{(m.error as Error).message}</p>
      )}
      <div className="flex gap-2 md:col-span-3">
        <button className={btn} disabled={m.isPending || uploading}>
          {m.isPending ? "Salvando..." : "Salvar"}
        </button>
        <button type="button" className={btn2} onClick={onClose}>
          Cancelar
        </button>
      </div>
    </form>
  );
}

function Categories({
  cats,
  onSaved,
}: {
  cats: { slug: string; name: string; emoji: string; sort_order: number }[];
  onSaved: () => void;
}) {
  const save = useServerFn(saveCategory);
  const [draft, setDraft] = useState({
    slug: "",
    name: "",
    emoji: "🛒",
    sort_order: cats.length + 1,
  });
  const m = useMutation({
    mutationFn: (d: typeof draft & { isNew: boolean }) => save({ data: d }),
    onSuccess: onSaved,
  });
  return (
    <div className={`${card} space-y-2`}>
      <h2 className="font-semibold">Departamentos (ordem de exibição)</h2>
      {cats.map((c) => (
        <div key={c.slug} className="flex items-center gap-2 text-sm">
          <span className="w-48">
            {c.emoji} {c.name}
          </span>
          <input
            type="number"
            aria-label={`Ordem de ${c.name}`}
            className={`${input} w-20`}
            defaultValue={c.sort_order}
            onBlur={(e) =>
              Number(e.target.value) !== c.sort_order &&
              m.mutate({ ...c, sort_order: Number(e.target.value), isNew: false })
            }
          />
        </div>
      ))}
      <div className="flex flex-wrap gap-2 pt-2">
        <input
          className={`${input} w-40`}
          placeholder="código (ex.: pet)"
          value={draft.slug}
          onChange={(e) => setDraft({ ...draft, slug: e.target.value })}
        />
        <input
          className={`${input} w-48`}
          placeholder="Nome"
          value={draft.name}
          onChange={(e) => setDraft({ ...draft, name: e.target.value })}
        />
        <input
          className={`${input} w-16`}
          value={draft.emoji}
          onChange={(e) => setDraft({ ...draft, emoji: e.target.value })}
          aria-label="Emoji"
        />
        <button className={btn} onClick={() => m.mutate({ ...draft, isNew: true })}>
          Adicionar
        </button>
      </div>
      {m.error && <p className="text-sm text-destructive">{(m.error as Error).message}</p>}
    </div>
  );
}

function Orders() {
  const [f, setF] = useState({ status: "", from: "", to: "" });
  const [open, setOpen] = useState<string | null>(null);
  const list = useServerFn(listAdminOrders);
  const { data, isLoading } = useQuery({
    queryKey: ["admin", "orders", f],
    queryFn: () => list({ data: f }),
  });
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2">
        <select
          className={`${input} w-48`}
          value={f.status}
          onChange={(e) => setF({ ...f, status: e.target.value })}
          aria-label="Filtrar por status"
        >
          <option value="">Todos os status</option>
          {ORDER_STATUSES.map((s) => (
            <option key={s} value={s}>
              {STATUS_LABEL[s]}
            </option>
          ))}
        </select>
        <label className="flex items-center gap-1 text-sm">
          Entrega de{" "}
          <input
            type="date"
            className={input}
            value={f.from}
            onChange={(e) => setF({ ...f, from: e.target.value })}
          />
        </label>
        <label className="flex items-center gap-1 text-sm">
          até{" "}
          <input
            type="date"
            className={input}
            value={f.to}
            onChange={(e) => setF({ ...f, to: e.target.value })}
          />
        </label>
      </div>
      {isLoading ? (
        <Loading label="Carregando pedidos..." />
      ) : !data?.length ? (
        <p className="text-muted-foreground">Nenhum pedido encontrado.</p>
      ) : (
        <div className="space-y-2">
          {data.map((o) => (
            <div key={o.id} className={card}>
              <button
                className="flex w-full flex-wrap items-center justify-between gap-2 text-left"
                onClick={() => setOpen(open === o.id ? null : o.id)}
              >
                <span className="font-semibold">
                  {o.order_number} · {o.customer_name}
                </span>
                <span className="text-sm">
                  {new Date(o.delivery_date + "T12:00").toLocaleDateString("pt-BR")} ·{" "}
                  {brl(Number(o.total))} ·{" "}
                  <b>{STATUS_LABEL[o.status as OrderStatus] ?? o.status}</b>
                </span>
              </button>
              {open === o.id && <OrderDetail id={o.id} />}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function OrderDetail({ id }: { id: string }) {
  const qc = useQueryClient();
  const get = useServerFn(getAdminOrder);
  const upd = useServerFn(updateAdminOrder);
  const { data } = useQuery({
    queryKey: ["admin", "order", id],
    queryFn: () => get({ data: { id } }),
  });
  const [notes, setNotes] = useState<string | null>(null);
  const m = useMutation({
    mutationFn: (d: { status?: OrderStatus; internal_notes?: string }) =>
      upd({ data: { id, ...d } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["admin"] }),
  });
  if (!data) return <Loading label="Carregando..." />;
  const o = data.order;
  return (
    <div className="mt-3 grid gap-4 border-t border-border pt-3 text-sm md:grid-cols-2">
      <div className="space-y-1">
        <p>
          <b>Telefone:</b> {o.customer_phone}
        </p>
        <p>
          <b>Endereço:</b> {o.delivery_address}
        </p>
        <p>
          <b>Entrega:</b> {new Date(o.delivery_date + "T12:00").toLocaleDateString("pt-BR")} · faixa{" "}
          {o.delivery_slot}
        </p>
        <p>
          <b>Pagamento:</b> {o.payment_method ?? "—"}
        </p>
        {o.notes && (
          <p>
            <b>Obs. do cliente:</b> {o.notes}
          </p>
        )}
        <ul className="mt-2 space-y-0.5">
          {data.items.map((i) => (
            <li key={i.id}>
              {i.quantity}× {i.product_name} ({i.product_unit}) — {brl(Number(i.subtotal))}
            </li>
          ))}
        </ul>
        <p className="pt-1">
          Subtotal {brl(Number(o.subtotal))} · Frete {brl(Number(o.delivery_fee))} · Desconto{" "}
          {brl(Number(o.discount))} · <b>Total {brl(Number(o.total))}</b>
        </p>
      </div>
      <div className="space-y-3">
        <div className="flex flex-wrap gap-2">
          {nextStatuses(o.status).map((s) => (
            <button
              key={s}
              className={s === "cancelled" ? btn2 : btn}
              disabled={m.isPending}
              onClick={() =>
                (s !== "cancelled" || confirm("Cancelar este pedido?")) && m.mutate({ status: s })
              }
            >
              {s === "cancelled" ? "Cancelar pedido" : `Marcar: ${STATUS_LABEL[s]}`}
            </button>
          ))}
        </div>
        <label className="block">
          <span className="mb-1 block font-medium">Observações internas (só a equipe vê)</span>
          <textarea
            className={input}
            rows={3}
            value={notes ?? data.internalNotes}
            onChange={(e) => setNotes(e.target.value)}
          />
        </label>
        <button
          className={btn2}
          disabled={notes === null || m.isPending}
          onClick={() => m.mutate({ internal_notes: notes ?? "" })}
        >
          Salvar observação
        </button>
        {m.error && <p className="text-destructive">{(m.error as Error).message}</p>}
      </div>
    </div>
  );
}
