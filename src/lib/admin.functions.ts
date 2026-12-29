import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, Tables, TablesInsert } from "@/integrations/supabase/types";
import { LOW_STOCK_LIMIT } from "@/lib/admin";
import {
  listOrdersSchema,
  orderIdSchema,
  parseOrThrow,
  saveCategorySchema,
  saveProductSchema,
  updateOrderSchema,
} from "@/lib/admin-schemas";

type Db = SupabaseClient<Database>;

/** Toda função administrativa valida o papel no servidor; o banco reforça via RLS. */
async function assertAdmin(db: Db, userId: string) {
  const { data, error } = await db.rpc("has_role", { _user_id: userId, _role: "admin" });
  if (error || !data) throw new Error("Acesso restrito a administradores.");
}

/** Registra só código e mensagem do banco (sem dados do pedido/cliente) e devolve um texto seguro. */
function dbFail(
  where: string,
  error: { code?: string; message?: string },
  userMessage: string,
): never {
  console.error(`[admin] ${where}`, error.code ?? "", error.message ?? "");
  throw new Error(userMessage);
}

export const checkIsAdmin = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { data } = await context.supabase.rpc("has_role", {
      _user_id: context.userId,
      _role: "admin",
    });
    return { isAdmin: !!data };
  });

export const getAdminDashboard = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const db = context.supabase;
    await assertAdmin(db, context.userId);
    const now = new Date();
    const dayStart = new Date(now);
    dayStart.setHours(0, 0, 0, 0);
    const weekStart = new Date(dayStart);
    weekStart.setDate(weekStart.getDate() - 6);

    const [orders, low] = await Promise.all([
      db
        .from("orders")
        .select("id, status, total, created_at")
        .gte("created_at", weekStart.toISOString())
        .limit(5000),
      db
        .from("products")
        .select("id, name, stock")
        .not("stock", "is", null)
        .lte("stock", LOW_STOCK_LIMIT)
        .eq("active", true)
        .order("stock")
        .limit(20),
    ]);
    if (orders.error) dbFail("dashboard", orders.error, "Não foi possível carregar o resumo.");

    const valid = (orders.data ?? []).filter((o) => o.status !== "cancelled");
    const sum = (list: typeof valid) => list.reduce((s, o) => s + Number(o.total), 0);
    const today = valid.filter((o) => new Date(o.created_at) >= dayStart);

    const { data: statusRows } = await db
      .from("orders")
      .select("status")
      .in("status", [
        "pending_confirmation",
        "confirmed",
        "preparing",
        "ready_for_delivery",
        "out_for_delivery",
      ])
      .limit(5000);
    const counts: Record<string, number> = {};
    for (const r of statusRows ?? []) counts[r.status] = (counts[r.status] ?? 0) + 1;

    const ids = valid.map((o) => o.id);
    const top: Record<string, { name: string; qty: number }> = {};
    if (ids.length) {
      const { data: items } = await db
        .from("order_items")
        .select("product_id, product_name, quantity")
        .in("order_id", ids.slice(0, 1000));
      for (const i of items ?? []) {
        const t = (top[i.product_id] ??= { name: i.product_name, qty: 0 });
        t.qty += i.quantity;
      }
    }

    return {
      salesToday: sum(today),
      ordersToday: today.length,
      salesWeek: sum(valid),
      ordersWeek: valid.length,
      avgTicket: valid.length ? sum(valid) / valid.length : 0,
      counts,
      topProducts: Object.entries(top)
        .map(([id, v]) => ({ id, ...v }))
        .sort((a, b) => b.qty - a.qty)
        .slice(0, 10),
      lowStock: low.data ?? [],
    };
  });

export const listAdminProducts = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    await assertAdmin(context.supabase, context.userId);
    const [p, c] = await Promise.all([
      context.supabase.from("products").select("*").order("name").limit(5000),
      context.supabase.from("categories").select("*").order("sort_order"),
    ]);
    if (p.error) dbFail("listProducts", p.error, "Não foi possível carregar os produtos.");
    return { products: p.data ?? [], categories: c.data ?? [] };
  });

export type ProductInput = Pick<
  Tables<"products">,
  | "id"
  | "name"
  | "brand"
  | "category_slug"
  | "price"
  | "old_price"
  | "unit"
  | "emoji"
  | "image_url"
  | "stock"
  | "active"
  | "featured"
> & Partial<Pick<Tables<"products">,
  "slug" | "sku" | "ean" | "manufacturer" | "subcategory" | "short_description" |
  "description" | "net_content" | "pack_qty" | "min_stock" | "ingredients" |
  "nutrition" | "allergens" | "origin" | "storage_info" | "notes" | "images" |
  "related_ids" | "status"
>>;

export const saveProduct = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { product: ProductInput; isNew: boolean }) =>
    parseOrThrow(saveProductSchema, d),
  )
  .handler(async ({ data, context }) => {
    await assertAdmin(context.supabase, context.userId);
    const row = {
      ...data.product,
      ...(data.product.slug ? {} : data.isNew ? { slug: data.product.id.toLowerCase() } : {}),
      ...(data.product.images ? { image_url: data.product.images[0] ?? null } : {}),
      emoji: data.product.emoji || "🛒",
      image_url: data.product.images ? data.product.images[0] ?? null : data.product.image_url || null,
    };
    const cleanRow = Object.fromEntries(Object.entries(row).filter(([, value]) => value !== undefined)) as TablesInsert<"products">;
    const q = data.isNew
      ? context.supabase.from("products").insert(cleanRow)
      : context.supabase.from("products").update(cleanRow).eq("id", row.id);
    const { error } = await q;
    if (error)
      dbFail(
        "saveProduct",
        error,
        error.code === "23505"
          ? "Já existe um produto com esse código."
          : error.code === "23503"
            ? "Departamento inexistente."
            : "Não foi possível salvar o produto.",
      );
    return { ok: true };
  });

export const saveCategory = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    (d: { slug: string; name: string; emoji: string; sort_order: number; isNew: boolean }) =>
      parseOrThrow(saveCategorySchema, d),
  )
  .handler(async ({ data, context }) => {
    await assertAdmin(context.supabase, context.userId);
    const { isNew, ...row } = data;
    const { error } = isNew
      ? await context.supabase.from("categories").insert(row)
      : await context.supabase.from("categories").update(row).eq("slug", row.slug);
    if (error)
      dbFail(
        "saveCategory",
        error,
        error.code === "23505"
          ? "Já existe um departamento com esse código."
          : "Não foi possível salvar o departamento.",
      );
    return { ok: true };
  });

export const listAdminOrders = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { status?: string; from?: string; to?: string }) =>
    parseOrThrow(listOrdersSchema, d),
  )
  .handler(async ({ data, context }) => {
    await assertAdmin(context.supabase, context.userId);
    let q = context.supabase
      .from("orders")
      .select(
        "id, order_number, customer_name, delivery_date, delivery_slot, total, status, created_at",
      )
      .order("created_at", { ascending: false })
      .limit(300);
    if (data.status) q = q.eq("status", data.status);
    if (data.from) q = q.gte("delivery_date", data.from);
    if (data.to) q = q.lte("delivery_date", data.to);
    const { data: rows, error } = await q;
    if (error) dbFail("listOrders", error, "Não foi possível carregar os pedidos.");
    return rows ?? [];
  });

export const getAdminOrder = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { id: string }) => parseOrThrow(orderIdSchema, d))
  .handler(async ({ data, context }) => {
    await assertAdmin(context.supabase, context.userId);
    const [o, i, n] = await Promise.all([
      context.supabase.from("orders").select("*").eq("id", data.id).single(),
      context.supabase.from("order_items").select("*").eq("order_id", data.id),
      context.supabase
        .from("order_internal_notes")
        .select("notes")
        .eq("order_id", data.id)
        .maybeSingle(),
    ]);
    if (o.error) dbFail("getOrder", o.error, "Pedido não encontrado.");
    return { order: o.data, items: i.data ?? [], internalNotes: n.data?.notes ?? "" };
  });

export const updateAdminOrder = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { id: string; status?: string; internal_notes?: string }) =>
    parseOrThrow(updateOrderSchema, d),
  )
  .handler(async ({ data, context }) => {
    await assertAdmin(context.supabase, context.userId);
    if (data.internal_notes !== undefined) {
      const notes = data.internal_notes.trim();
      const r = notes
        ? await context.supabase.from("order_internal_notes").upsert({
            order_id: data.id,
            notes,
            updated_by: context.userId,
            updated_at: new Date().toISOString(),
          })
        : await context.supabase.from("order_internal_notes").delete().eq("order_id", data.id);
      if (r.error) dbFail("orderNotes", r.error, "Não foi possível salvar as notas.");
    }
    if (!data.status) return { ok: true };
    const { error } = await context.supabase
      .from("orders")
      .update({ status: data.status, updated_at: new Date().toISOString() })
      .eq("id", data.id);
    if (error)
      dbFail(
        "orderStatus",
        error,
        error.message.includes("Transição")
          ? "Essa mudança de status não é permitida."
          : "Não foi possível atualizar o pedido.",
      );
    return { ok: true };
  });

/** Uma única escrita de lote, validada e atômica: não deixa importação pela metade. */
export const importAdminProducts = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { text: string }) => {
    if (typeof d?.text !== "string" || d.text.length > 2_000_000) throw new Error("CSV excede o limite de 2 MB.");
    return { text: d.text };
  })
  .handler(async ({ context, data }) => {
    await assertAdmin(context.supabase, context.userId);
    const existing: Tables<"products">[] = [];
    for (let offset = 0; ; ) {
      const { data: rows, error } = await context.supabase.from("products").select("*").order("id").range(offset, offset + 499);
      if (error) dbFail("import_read", error, "Não foi possível validar o catálogo.");
      if (!rows?.length) break;
      existing.push(...rows); offset += rows.length;
    }
    const { previewCSV } = await import("@/lib/product-csv");
    const preview = previewCSV(data.text, existing);
    if (preview.errors.length) throw new Error(preview.errors.slice(0, 10).join("\n"));
    if (!preview.products.length) throw new Error("CSV sem produtos.");
    const rows = preview.products.map((p) => Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined)) as TablesInsert<"products">);
    const { error } = await context.supabase.from("products").upsert(rows, { onConflict: "id", defaultToNull: false });
    if (error) dbFail("import_write", error, "Importação não realizada: verifique códigos únicos e departamentos.");
    return { count: rows.length };
  });

export const bulkProductStatus = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { ids: string[]; status: "active" | "inactive" | "archived" }) => {
    if (!Array.isArray(d?.ids) || !d.ids.length || d.ids.length > 500 || d.ids.some((id) => typeof id !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(id)) || !["active", "inactive", "archived"].includes(d.status)) throw new Error("Seleção inválida.");
    return d;
  })
  .handler(async ({ context, data }) => {
    await assertAdmin(context.supabase, context.userId);
    const { error } = await context.supabase.from("products").update({ status: data.status, active: data.status === "active" }).in("id", data.ids);
    if (error) dbFail("bulk_status", error, "Não foi possível atualizar a seleção.");
    return { ok: true };
  });
