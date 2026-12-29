import { ProductCSVPanel } from "@/components/ProductCSVPanel";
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
      { title: "Painel administrativo | Mercado Matos" },
      {
        name: "description",
        content: "Área restrita para a operação do Mercado Matos: vendas, produtos e pedidos.",
      },
      { property: "og:title", content: "Painel administrativo | Mercado Matos" },
      { property: "og:description", content: "Área restrita da operação do Mercado Matos." },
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
  const [tab, setTab] = useState<"dash" | "products" | "orders">("dash");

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
    body = <p className="py-20 text-center">Esta área é restrita à equipe do Mercado Matos.</p>;
  else
    body = (
      <>
        <div className="mb-6 flex gap-2" role="tablist">
          {(
            [
              ["dash", "Visão geral"],
              ["products", "Produtos"],
              ["orders", "Pedidos"],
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
        {tab === "orders" && <Orders />}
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
};

function Products() {
  const router = useRouter();
  const qc = useQueryClient();
  const list = useServerFn(listAdminProducts);
  const { data, isLoading } = useQuery({ queryKey: ["admin", "products"], queryFn: () => list() });
  const [q, setQ] = useState("");
  const [edit, setEdit] = useState<{ p: ProductInput; isNew: boolean } | null>(null);
  const [catEdit, setCatEdit] = useState(false);
  const [csvOpen, setCsvOpen] = useState(false);
  const [department, setDepartment] = useState("");
  const [status, setStatus] = useState("");
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState<string[]>([]);
  const bulk = useServerFn(bulkProductStatus);
  const bulkMutation = useMutation({ mutationFn: (status: "active" | "inactive" | "archived") => bulk({ data: { ids: selected, status } }), onSuccess: () => { setSelected([]); void qc.invalidateQueries({ queryKey: ["admin"] }); void router.invalidate(); } });
  if (isLoading || !data) return <Loading label="Carregando produtos..." />;
  const term = q.trim().toLowerCase();
  const rows = data.products.filter(
    (p) => (!term || `${p.name} ${p.brand} ${p.id} ${p.sku ?? ""} ${p.ean ?? ""}`.toLowerCase().includes(term)) && (!department || p.category_slug === department) && (!status || p.status === status),
  );
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["admin"] });
    void router.invalidate();
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2">
        <input
          className={`${input} max-w-xs`}
          placeholder="Buscar produto..."
          value={q}
          onChange={(e) => { setQ(e.target.value); setPage(0); }}
          aria-label="Buscar produto"
        />
        <button
          className={btn}
          onClick={() =>
            setEdit({ p: { ...EMPTY, category_slug: data.categories[0]?.slug ?? "" }, isNew: true })
          }
        >
          Novo produto
        </button>
        <button className={btn2} onClick={() => setCatEdit((v) => !v)}>
          Departamentos
        </button>
      </div>
      <div className="flex flex-wrap gap-2">
        <label className="text-sm">Departamento<select className={input} value={department} onChange={(e) => { setDepartment(e.target.value); setPage(0); }}><option value="">Todos</option>{data.categories.map((c) => <option key={c.slug} value={c.slug}>{c.name}</option>)}</select></label>
        <label className="text-sm">Situação<select className={input} value={status} onChange={(e) => { setStatus(e.target.value); setPage(0); }}><option value="">Todas</option><option value="active">Ativos</option><option value="inactive">Inativos</option><option value="archived">Arquivados</option></select></label>
        <button type="button" className={btn2} onClick={() => setCsvOpen((v) => !v)}>Importar / exportar CSV</button>
      </div>
      {csvOpen && <ProductCSVPanel products={data.products} onSaved={refresh} />}
      {selected.length > 0 && <div className="flex flex-wrap items-center gap-2"><span className="text-sm">{selected.length} selecionados</span>{(["active", "inactive", "archived"] as const).map((s) => <button key={s} className={btn2} disabled={bulkMutation.isPending} onClick={() => bulkMutation.mutate(s)}>{s === "active" ? "Ativar seleção" : s === "inactive" ? "Desativar seleção" : "Arquivar seleção"}</button>)}</div>}
      {bulkMutation.error && <p role="alert" className="text-sm text-destructive">{bulkMutation.error.message}</p>}
      {catEdit && <Categories cats={data.categories} onSaved={refresh} />}
      {edit && (
        <ProductForm
          key={edit.p.id || "new"}
          initial={edit.p}
          isNew={edit.isNew}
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
            {rows.slice(Math.min(page, Math.max(0, Math.ceil(rows.length / 25) - 1)) * 25, (Math.min(page, Math.max(0, Math.ceil(rows.length / 25) - 1)) + 1) * 25).map((p) => (
              <tr key={p.id} className="border-t border-border">
                <td className="p-2">
                  <label className="inline-flex items-center gap-2"><input type="checkbox" checked={selected.includes(p.id)} onChange={(e) => setSelected((prev) => e.target.checked ? [...prev, p.id] : prev.filter((id) => id !== p.id))} aria-label={`Selecionar ${p.name}`} />{p.name}</label>
                  <div className="text-xs text-muted-foreground">
                    {p.brand} · {p.id}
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
                      })
                    }
                  >
                    Editar
                  </button>
                  <button type="button" className={`${btn2} ml-2`} onClick={() => setEdit({ p: { ...p, id: "", slug: null, sku: null, ean: null, stock: null, active: false, status: "inactive" }, isNew: true })}>Duplicar</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="flex items-center gap-3 text-sm"><button className={btn2} disabled={page <= 0} onClick={() => setPage((v) => Math.max(0, v - 1))}>Anterior</button><span>Página {Math.min(page + 1, Math.max(1, Math.ceil(rows.length / 25)))} de {Math.max(1, Math.ceil(rows.length / 25))}</span><button className={btn2} disabled={(page + 1) * 25 >= rows.length} onClick={() => setPage((v) => v + 1)}>Próxima</button></div>
    </div>
  );
}

function ProductForm({
  initial,
  isNew,
  cats,
  onClose,
  onSaved,
}: {
  initial: ProductInput;
  isNew: boolean;
  cats: { slug: string; name: string }[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [p, setP] = useState({ ...initial, images: initial.images ?? (initial.image_url ? [initial.image_url] : []) });
  const save = useServerFn(saveProduct);
  const m = useMutation({
    mutationFn: () => save({ data: { product: p, isNew } }),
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
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) return setUpErr("Use JPG, PNG ou WebP.");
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
      setP((prev) => ({ ...prev, images: [...prev.images, data.signedUrl].slice(0, 5), image_url: prev.images[0] ?? data.signedUrl }));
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
        m.mutate();
      }}
    >
      <h2 className="font-semibold md:col-span-3">
        {isNew ? "Novo produto" : `Editar ${initial.name}`}
      </h2>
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
        "Departamento",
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
        <p className="text-xs text-muted-foreground">A primeira é a foto principal, exibida em toda a loja. JPG, PNG ou WebP, até 5 MB cada.</p>
        <div className="flex flex-wrap gap-3">
          {p.images.map((url, i) => (
            <div key={url} className="w-28 space-y-1">
              <img src={url} alt={`Foto ${i + 1} de ${p.name}`} className="aspect-square w-full rounded-lg border border-border object-contain" />
              <button type="button" className={`${btn2} w-full`} disabled={i === 0 || uploading} onClick={() => setP((prev) => ({ ...prev, images: [url, ...prev.images.filter((x) => x !== url)], image_url: url }))}>{i === 0 ? "Principal" : "Usar principal"}</button>
              <button type="button" className={`${btn2} w-full`} disabled={uploading} onClick={() => setP((prev) => { const images = prev.images.filter((x) => x !== url); return { ...prev, images, image_url: images[0] ?? null }; })}>Remover foto {i + 1}</button>
            </div>
          ))}
        </div>
        <label className={`${btn2} inline-block cursor-pointer`}>
          {uploading ? "Enviando foto..." : "Enviar imagem"}
          <input type="file" accept="image/png,image/jpeg,image/webp" className="sr-only" disabled={uploading || p.images.length >= 5} onChange={(e) => { const f = e.target.files?.[0]; if (f) void upload(f); e.target.value = ""; }} />
        </label>
        {upErr && <p role="alert" className="text-sm text-destructive">{upErr}</p>}
      </fieldset>
      {([
        ["slug", "URL amigável"], ["sku", "SKU interno"], ["ean", "EAN/GTIN"],
        ["manufacturer", "Fabricante"], ["subcategory", "Categoria / subcategoria"],
        ["short_description", "Descrição curta"], ["description", "Descrição completa"],
        ["net_content", "Peso / volume / tamanho da embalagem"], ["ingredients", "Ingredientes"],
        ["nutrition", "Informação nutricional"], ["allergens", "Alergênicos"], ["origin", "Origem"],
        ["storage_info", "Conservação"], ["notes", "Observações"],
      ] as const).map(([key, label]) => <div key={key}>{field(label, <textarea className={input} rows={key === "description" ? 3 : 1} value={p[key] ?? ""} onChange={(e) => set(key, e.target.value || null)} />)}</div>)}
      {field("Quantidade por embalagem", <input className={input} type="number" min="1" value={p.pack_qty ?? ""} onChange={(e) => set("pack_qty", num(e.target.value))} />)}
      {field("Estoque mínimo", <input className={input} type="number" min="0" value={p.min_stock ?? ""} onChange={(e) => set("min_stock", num(e.target.value))} />)}
      {field("Produtos relacionados (códigos separados por vírgula)", <input className={input} value={(p.related_ids ?? []).join(", ")} onChange={(e) => set("related_ids", e.target.value.split(",").map((v) => v.trim()).filter(Boolean))} />)}
      {field("Situação", <select className={input} value={p.status ?? (p.active ? "active" : "inactive")} onChange={(e) => { const status = e.target.value as "active" | "inactive" | "archived"; set("status", status); set("active", status === "active"); }}><option value="active">Ativo</option><option value="inactive">Inativo</option><option value="archived">Arquivado</option></select>)}
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={p.active}
          onChange={(e) => { set("active", e.target.checked); set("status", e.target.checked ? "active" : "inactive"); }}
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
