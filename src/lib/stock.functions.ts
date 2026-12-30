import { redactForLog } from "@/lib/security-core";
import { createServerFn } from "@tanstack/react-start";
import { assertPermission } from "@/lib/rbac-server";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, Json } from "@/integrations/supabase/types";
import { parseOrThrow } from "@/lib/admin-schemas";
import {
  STOCK_MIGRATION_MESSAGE,
  availableQty,
  daysUntilExpiry,
  isLowStock,
  isMissingStockMigrationError,
  lotExpiryStatus,
  movementLabel,
  parseStockCsv,
  roundStockQty,
  stockDivergence,
  stockStatus,
  summarizeStock,
  type LotExpiryStatus,
  type StockCsvRow,
  type StockStatus,
} from "@/lib/stock-core";
import {
  adjustStockSchema,
  authorizeStockReturnSchema,
  getStockOverviewSchema,
  importStockAdjustmentsSchema,
  listStockLotsSchema,
  listStockMovementsSchema,
  releaseStockReservationSchema,
  reserveStockSchema,
  saveStockLotSchema,
  startInventoryCountSchema,
  submitInventoryCountSchema,
  updateStockSettingsSchema,
  type AdjustStockInput,
  type AuthorizeStockReturnInput,
  type GetStockOverviewInput,
  type ImportStockAdjustmentsInput,
  type ListStockLotsInput,
  type ListStockMovementsInput,
  type ReleaseStockReservationInput,
  type ReserveStockInput,
  type SaveStockLotInput,
  type StartInventoryCountInput,
  type SubmitInventoryCountInput,
  type UpdateStockSettingsInput,
} from "@/lib/stock-schemas";

/**
 * Fase 20 — módulo de estoque (server functions).
 *
 * Contrato de banco: migration 0011 (drizzle/migrations/
 * 0011_fase20_estoque_reservas_inventario.sql, ainda NÃO aplicada).
 * Tabelas inventory_balances/stock_movements/stock_lots/
 * stock_settings (singleton)/inventory_counts(+items) e RPCs:
 *   adjust_stock(_product_id,_variant_id,_qty_delta,_reason,
 *     _idempotency_key,_origin 'manual'|'inventory_count',
 *     _movement_type 'entry'|'exit'|'loss'|'expiry'|'adjustment')
 *   set_stock_blocked(_product_id,_variant_id,_blocked_delta,_reason,
 *     _idempotency_key)
 *   reserve_stock(_items,_idempotency_key,_ttl_minutes,_checkout_key)
 *   release_stock_reservation(_reservation_id,_reason)
 *   authorize_stock_return(_order_id,_order_item_id,_qty,_reason,
 *     _idempotency_key,_restock,_condition)
 * Os tipos gerados ainda não conhecem essas tabelas: acesso por tipos
 * locais com cast controlado (LooseDb), sem `any` espalhado.
 *
 * Antes da migration, TODA função falha com STOCK_MIGRATION_MESSAGE —
 * nunca simula saldo, reserva ou ajuste. Admin: requireSupabaseAuth +
 * has_role(admin) no servidor (RLS reforça), sem service role no painel.
 *
 * Reserva/liberação de checkout: usuário autenticado obrigatório
 * (requireSupabaseAuth) e a RPC roda no servidor via supabaseAdmin
 * (service_role, import dinâmico de client.server dentro do handler,
 * como orders.functions — a chave nunca vai ao cliente), porque
 * assert_stock_operator() só libera admin/service_role no banco. A
 * posse é amarrada aqui: checkout_key (e a chave de idempotência) são
 * gravados com prefixo do user id, e liberar só alcança reserva do
 * próprio checkout_key/id conferido no servidor — admin continua
 * podendo liberar qualquer reserva.
 *
 * Tipo do ajuste e destino da devolução vão como parâmetro real da RPC
 * (_movement_type / _restock+_condition): o ledger grava a natureza do
 * movimento, sem prefixo no motivo e sem simulação.
 */

type Db = SupabaseClient<Database>;

interface DbError {
  code?: string;
  message?: string;
}
interface LooseResult<T = unknown> {
  data: T | null;
  error: DbError | null;
  count?: number | null;
}
/** Query builder mínimo das tabelas novas (fora dos tipos gerados). */
interface LooseQuery<T = unknown> extends PromiseLike<LooseResult<T>> {
  select(columns?: string, options?: { count?: "exact" }): LooseQuery<T>;
  insert(rows: Record<string, unknown> | Record<string, unknown>[]): LooseQuery<T>;
  update(patch: Record<string, unknown>): LooseQuery<T>;
  eq(column: string, value: unknown): LooseQuery<T>;
  like(column: string, pattern: string): LooseQuery<T>;
  is(column: string, value: null): LooseQuery<T>;
  in(column: string, values: unknown[]): LooseQuery<T>;
  gte(column: string, value: unknown): LooseQuery<T>;
  lte(column: string, value: unknown): LooseQuery<T>;
  order(column: string, options?: { ascending?: boolean; nullsFirst?: boolean }): LooseQuery<T>;
  range(from: number, to: number): LooseQuery<T>;
  limit(count: number): LooseQuery<T>;
  maybeSingle(): PromiseLike<LooseResult<T>>;
}
interface LooseDb {
  from<T = unknown>(table: string): LooseQuery<T>;
  rpc(fn: string, args?: Record<string, unknown>): PromiseLike<LooseResult>;
}

const loose = (db: Db): LooseDb => db as unknown as LooseDb;

// ---------------------------------------------------------------------------
// Tipos locais das tabelas da 0011
// ---------------------------------------------------------------------------

export interface StockBalanceRow {
  id: string;
  product_id: string;
  variant_id: string | null;
  store_id: string | null;
  physical_qty: number | null;
  reserved_qty: number;
  blocked_qty: number;
  min_qty: number;
  unit: string;
  version: number;
  created_at: string | null;
  updated_at: string | null;
}

export interface StockMovementRow {
  id: string;
  product_id: string;
  variant_id: string | null;
  store_id: string | null;
  movement_type: string;
  qty_delta: number;
  reserved_delta: number;
  blocked_delta: number;
  physical_after: number | null;
  reserved_after: number | null;
  blocked_after: number | null;
  reason: string | null;
  origin: string;
  actor_id: string | null;
  order_id: string | null;
  order_item_id: string | null;
  reservation_id: string | null;
  lot_id: string | null;
  created_at: string;
}

export interface StockLotRow {
  id: string;
  product_id: string;
  variant_id: string | null;
  store_id: string | null;
  lot_code: string;
  qty: number;
  blocked_qty: number;
  expires_on: string | null;
  received_at: string | null;
  status: string;
  supplier: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface StockSettingsRow {
  id: boolean;
  unknown_stock_policy: "unavailable" | "confirm";
  reservation_ttl_minutes: number;
  erp_source_of_truth: "nexxa" | "nexapdv";
  allow_local_adjustments: boolean;
  updated_by: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface InventoryCountRow {
  id: string;
  store_id: string | null;
  status: string;
  started_by: string | null;
  completed_at: string | null;
  notes: string | null;
  created_at: string | null;
  updated_at: string | null;
}

/** Linha da visão geral p/ UI (canônico + aliases que o painel lê). */
export interface StockBalanceItem {
  id: string | null;
  product_id: string;
  variant_id: string | null;
  store_id: string | null;
  product_name: string | null;
  name: string | null;
  variant_name: string | null;
  sku: string | null;
  ean: string | null;
  unit: string | null;
  sale_mode: string | null;
  active: boolean | null;
  physical_qty: number | null;
  on_hand: number | null;
  reserved_qty: number;
  reserved: number;
  blocked_qty: number;
  blocked: number;
  available_qty: number | null;
  available: number | null;
  min_stock: number | null;
  unknown: boolean;
  status: StockStatus;
  low_stock: boolean;
  updated_at: string | null;
}

export interface StockMovementItem extends StockMovementRow {
  product_name: string | null;
  name: string | null;
  sku: string | null;
  ean: string | null;
  movement_label: string;
  /** Aliases do painel: quantity/delta = qty_delta; balance_after = physical_after. */
  quantity: number;
  delta: number;
  balance_after: number | null;
}

export interface StockLotItem extends StockLotRow {
  product_name: string | null;
  name: string | null;
  sku: string | null;
  ean: string | null;
  /** Aliases do painel. */
  quantity: number;
  expires_at: string | null;
  expiry_status: LotExpiryStatus;
  days_until_expiry: number | null;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Toda função administrativa valida o papel no servidor; o banco reforça via RLS. */
/** Erros levantados de propósito pelas RPCs da 0011, traduzidos. */
const RPC_ERROR_LABELS: Record<string, string> = {
  forbidden: "Sem permissão para esta operação de estoque.",
  invalid_qty_delta: "Quantidade de ajuste inválida.",
  invalid_blocked_delta: "Quantidade de bloqueio inválida.",
  reason_required: "Informe o motivo da movimentação.",
  invalid_origin: "Origem de ajuste inválida.",
  invalid_movement_type: "Tipo de movimentação inválido.",
  movement_sign_mismatch: "Quantidade com sinal incompatível com o tipo de movimentação.",
  invalid_return_condition: "Condição da devolução incompatível com o retorno ao estoque.",
  local_adjustments_disabled:
    "Ajustes locais estão desativados: o ERP/NexaPDV é a fonte oficial do estoque.",
  unknown_stock_adjustment:
    "Estoque desconhecido: informe primeiro o saldo físico (entrada/ajuste positivo).",
  insufficient_stock: "Saldo insuficiente para este ajuste (reservado/bloqueado protegido).",
  blocked_qty_negative: "Não há essa quantidade bloqueada para desbloquear.",
  insufficient_available: "Quantidade maior que o disponível para bloquear.",
  invalid_qty: "Quantidade inválida.",
  order_not_found: "Pedido não encontrado.",
  order_not_delivered: "Só pedido já entregue pode ter devolução autorizada.",
  order_item_not_found: "Item não encontrado neste pedido.",
  return_qty_exceeded: "Quantidade maior que a entregue (descontadas devoluções anteriores).",
  invalid_idempotency_key: "Chave de idempotência inválida.",
  invalid_ttl: "TTL da reserva inválido (1 minuto a 7 dias).",
  product_not_found: "Produto não encontrado.",
  variant_not_found: "Variação não encontrada.",
  variant_product_mismatch: "A variação não pertence a este produto.",
};

/**
 * Registra só código e mensagem do banco e devolve texto seguro.
 * Migration ausente tem mensagem própria e honesta; erro de regra da
 * RPC (P0001) é traduzido pelo mapa acima.
 */
function dbFail(where: string, error: DbError, userMessage: string): never {
  console.error(`[stock] ${where}`, error.code ?? "", redactForLog(error.message ?? ""));
  if (isMissingStockMigrationError(error)) throw new Error(STOCK_MIGRATION_MESSAGE);
  const label = error.message ? RPC_ERROR_LABELS[error.message.trim()] : undefined;
  if (label) throw new Error(label);
  throw new Error(userMessage);
}

/** numeric do PostgREST pode vir string; null continua desconhecido. */
function num(value: unknown): number | null {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

const balanceKey = (productId: string, variantId?: string | null) =>
  `${productId}:${variantId ?? ""}`;

function normalizeBalance(row: StockBalanceRow): StockBalanceRow {
  return {
    ...row,
    physical_qty: num(row.physical_qty),
    reserved_qty: num(row.reserved_qty) ?? 0,
    blocked_qty: num(row.blocked_qty) ?? 0,
    min_qty: num(row.min_qty) ?? 0,
  };
}

interface ProductInfo {
  id: string;
  name: string;
  sku: string | null;
  ean: string | null;
  unit: string;
  sale_mode: string;
  min_stock: number | null;
  stock: number | null;
  active: boolean;
  store_id: string | null;
  stock_tracking?: string | null;
}

interface VariantInfo {
  id: string;
  product_id: string;
  name: string;
  sku: string | null;
  ean: string | null;
  stock: number | null;
  min_stock: number | null;
  status: string;
  store_id: string | null;
}

/**
 * Nome/sku/ean dos produtos (join manual em lotes de 500 ids).
 * Se a leitura falhar, devolve mapa vazio e a UI mostra só o código —
 * fallback registrado no log, sem derrubar a listagem de estoque.
 */
async function fetchProducts(db: Db, ids: readonly string[]): Promise<Map<string, ProductInfo>> {
  const map = new Map<string, ProductInfo>();
  const unique = [...new Set(ids)].filter(Boolean);
  for (let i = 0; i < unique.length; i += 500) {
    const { data, error } = await loose(db)
      .from<ProductInfo[]>("products")
      .select(
        "id, name, sku, ean, unit, sale_mode, min_stock, stock, active, store_id, stock_tracking",
      )
      .in("id", unique.slice(i, i + 500));
    if (error) {
      console.error("[stock] productsJoin", error.code ?? "", redactForLog(error.message ?? ""));
      break;
    }
    for (const p of data ?? []) map.set(p.id, p);
  }
  return map;
}

function storeFilter<T>(query: LooseQuery<T>, storeId: string | null | undefined): LooseQuery<T> {
  if (storeId === undefined) return query;
  return storeId === null ? query.is("store_id", null) : query.eq("store_id", storeId);
}

/** stock_settings é singleton (id=true) na 0011; store_id não se aplica. */
async function fetchSettings(db: Db): Promise<StockSettingsRow | null> {
  const { data, error } = await loose(db)
    .from<StockSettingsRow>("stock_settings")
    .select("*")
    .eq("id", true)
    .maybeSingle();
  if (error) dbFail("settings", error, "Não foi possível carregar as configurações de estoque.");
  return data;
}

type RpcResult = {
  ok?: boolean;
  error?: string;
  problems?: {
    product_id: string;
    variant_id: string | null;
    reason: string;
    available: number | null;
  }[];
} & Record<string, Json>;

/** Chama RPC da 0011 traduzindo erro (migration ausente inclusive). */
async function callRpc(
  db: Db,
  where: string,
  fn: string,
  args: Record<string, unknown>,
  userMessage: string,
): Promise<RpcResult> {
  const { data, error } = await loose(db).rpc(fn, args);
  if (error) dbFail(where, error, userMessage);
  return (data ?? {}) as RpcResult;
}

const newIdempotencyKey = (prefix: string) => `${prefix}-${crypto.randomUUID()}`;

/** Saldo atual de um produto/variação (null = sem linha de saldo). */
async function fetchBalance(
  db: Db,
  productId: string,
  variantId?: string | null,
): Promise<StockBalanceRow | null> {
  let query = loose(db)
    .from<StockBalanceRow>("inventory_balances")
    .select("*")
    .eq("product_id", productId);
  query = variantId ? query.eq("variant_id", variantId) : query.is("variant_id", null);
  const { data, error } = await query.maybeSingle();
  if (error) dbFail("balance", error, "Não foi possível carregar o saldo.");
  return data ? normalizeBalance(data) : null;
}

/**
 * Aplica um delta físico via adjust_stock. `setQuantity` (saldo
 * absoluto) é convertido em delta contra o físico atual; físico
 * desconhecido + set positivo estabelece o saldo (delta = set).
 * Delta zero não movimenta: devolve duplicate sem chamar a RPC.
 */
async function applyPhysicalDelta(
  db: Db,
  input: {
    product_id: string;
    variant_id?: string | null | undefined;
    delta?: number;
    set_quantity?: number;
    reason: string;
    origin?: "manual" | "inventory_count";
    /** Tipo real gravado no ledger; inventário/CSV são 'adjustment'. */
    movement_type?: "entry" | "exit" | "loss" | "expiry" | "adjustment";
    idempotency_key: string;
  },
): Promise<RpcResult> {
  let delta = input.delta;
  if (delta === undefined) {
    const balance = await fetchBalance(db, input.product_id, input.variant_id);
    const physical = balance?.physical_qty ?? null;
    delta =
      physical == null
        ? (input.set_quantity as number)
        : roundStockQty((input.set_quantity as number) - physical);
  }
  if (delta === 0) return { ok: true, duplicate: true, movement_id: null, qty_delta: 0 };
  return callRpc(
    db,
    "adjust",
    "adjust_stock",
    {
      _product_id: input.product_id,
      _variant_id: input.variant_id ?? null,
      _qty_delta: delta,
      _reason: input.reason,
      _idempotency_key: input.idempotency_key,
      _origin: input.origin ?? "manual",
      _movement_type: input.movement_type ?? "adjustment",
    },
    "Não foi possível ajustar o estoque.",
  );
}

// ---------------------------------------------------------------------------
// Visão geral
// ---------------------------------------------------------------------------

/**
 * Saldos paginados + resumo + configurações.
 * Junta catálogo (produtos/variações, até 5000) com inventory_balances:
 * produto sem saldo controlado aparece como desconhecido (physical
 * null), nunca zerado. Resumo/busca/filtro são sobre o conjunto todo
 * (teto explícito, `truncated` avisa); a página respeita limit/offset.
 */
export const getStockOverview = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: GetStockOverviewInput) => parseOrThrow(getStockOverviewSchema, d ?? {}))
  .handler(async ({ context, data }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "stock.view");

    const balanceQuery = storeFilter(
      loose(db).from<StockBalanceRow[]>("inventory_balances").select("*"),
      data.store_id,
    );
    const { data: balanceRows, error: balanceError } = await balanceQuery
      .order("product_id")
      .limit(5000);
    if (balanceError) dbFail("overview", balanceError, "Não foi possível carregar o estoque.");
    const balances = (balanceRows ?? []).map(normalizeBalance);
    const balanceByKey = new Map(balances.map((b) => [balanceKey(b.product_id, b.variant_id), b]));
    const settings = await fetchSettings(db);

    let productQuery = loose(db)
      .from<ProductInfo[]>("products")
      .select(
        "id, name, sku, ean, unit, sale_mode, min_stock, stock, active, store_id, stock_tracking",
      );
    if (data.store_id) productQuery = productQuery.eq("store_id", data.store_id);
    const { data: productRows, error: productError } = await productQuery.order("name").limit(5000);
    if (productError)
      dbFail("overviewProducts", productError, "Não foi possível carregar o estoque.");
    const products = productRows ?? [];

    let variantQuery = loose(db)
      .from<VariantInfo[]>("product_variants")
      .select("id, product_id, name, sku, ean, stock, min_stock, status, store_id");
    if (data.store_id) variantQuery = variantQuery.eq("store_id", data.store_id);
    const { data: variantRows, error: variantError } = await variantQuery.order("name").limit(5000);
    if (variantError)
      console.error(
        "[stock] overviewVariants",
        variantError.code ?? "",
        redactForLog(variantError.message ?? ""),
      );
    const variants = variantRows ?? [];
    const productById = new Map(products.map((p) => [p.id, p]));

    const buildItem = (product: ProductInfo, variant: VariantInfo | null): StockBalanceItem => {
      const balance = balanceByKey.get(balanceKey(product.id, variant?.id));
      const legacyStock = variant ? variant.stock : product.stock;
      const trackingUnknown = !variant && product.stock_tracking === "unknown";
      const physical = balance ? balance.physical_qty : trackingUnknown ? null : num(legacyStock);
      const reserved = balance?.reserved_qty ?? 0;
      const blocked = balance?.blocked_qty ?? 0;
      const available = availableQty(physical, reserved, blocked);
      const catalogMin = variant ? variant.min_stock : product.min_stock;
      const minStock = balance && balance.min_qty > 0 ? balance.min_qty : num(catalogMin);
      return {
        id: balance?.id ?? null,
        product_id: product.id,
        variant_id: variant?.id ?? null,
        store_id: balance?.store_id ?? variant?.store_id ?? product.store_id,
        product_name: product.name,
        name: product.name,
        variant_name: variant?.name ?? null,
        sku: variant?.sku ?? product.sku,
        ean: variant?.ean ?? product.ean,
        unit: balance?.unit ?? product.unit,
        sale_mode: product.sale_mode,
        active: variant ? variant.status === "active" : product.active,
        physical_qty: physical,
        on_hand: physical,
        reserved_qty: reserved,
        reserved,
        blocked_qty: blocked,
        blocked,
        available_qty: available,
        available,
        min_stock: minStock,
        unknown: physical == null,
        status: stockStatus(available, minStock),
        low_stock: isLowStock(available, minStock),
        updated_at: balance?.updated_at ?? null,
      };
    };

    const items: StockBalanceItem[] = [];
    const covered = new Set<string>();
    for (const product of products) {
      items.push(buildItem(product, null));
      covered.add(balanceKey(product.id, null));
    }
    for (const variant of variants) {
      const product = productById.get(variant.product_id);
      if (!product) continue;
      items.push(buildItem(product, variant));
      covered.add(balanceKey(variant.product_id, variant.id));
    }
    // Saldo de produto fora do recorte do catálogo (ex.: outra loja):
    // entra sem nome em vez de sumir do resumo.
    for (const balance of balances) {
      if (covered.has(balanceKey(balance.product_id, balance.variant_id))) continue;
      const available = availableQty(
        balance.physical_qty,
        balance.reserved_qty,
        balance.blocked_qty,
      );
      items.push({
        id: balance.id,
        product_id: balance.product_id,
        variant_id: balance.variant_id,
        store_id: balance.store_id,
        product_name: null,
        name: null,
        variant_name: null,
        sku: null,
        ean: null,
        unit: balance.unit,
        sale_mode: null,
        active: null,
        physical_qty: balance.physical_qty,
        on_hand: balance.physical_qty,
        reserved_qty: balance.reserved_qty,
        reserved: balance.reserved_qty,
        blocked_qty: balance.blocked_qty,
        blocked: balance.blocked_qty,
        available_qty: available,
        available,
        min_stock: balance.min_qty > 0 ? balance.min_qty : null,
        unknown: balance.physical_qty == null,
        status: stockStatus(available, balance.min_qty),
        low_stock: isLowStock(available, balance.min_qty),
        updated_at: balance.updated_at,
      });
    }

    const term = data.search?.trim().toLowerCase();
    const filtered = items.filter((item) => {
      if (data.status !== "all" && item.status !== data.status) return false;
      if (!term) return true;
      return [item.product_id, item.product_name, item.variant_name, item.sku, item.ean]
        .filter(Boolean)
        .some((v) => (v as string).toLowerCase().includes(term));
    });

    return {
      items: filtered.slice(data.offset, data.offset + data.limit),
      total: filtered.length,
      limit: data.limit,
      offset: data.offset,
      summary: summarizeStock(items),
      settings,
      truncated: balances.length >= 5000 || products.length >= 5000 || variants.length >= 5000,
    };
  });

// ---------------------------------------------------------------------------
// Movimentações (ledger)
// ---------------------------------------------------------------------------

export const listStockMovements = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: ListStockMovementsInput) => parseOrThrow(listStockMovementsSchema, d ?? {}))
  .handler(async ({ context, data }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "stock.view");
    let query = storeFilter(
      loose(db).from<StockMovementRow[]>("stock_movements").select("*", { count: "exact" }),
      data.store_id,
    );
    if (data.product_id) query = query.eq("product_id", data.product_id);
    if (data.movement_type) query = query.eq("movement_type", data.movement_type);
    if (data.from)
      query = query.gte(
        "created_at",
        data.from.length === 10 ? `${data.from}T00:00:00Z` : data.from,
      );
    if (data.to)
      query = query.lte("created_at", data.to.length === 10 ? `${data.to}T23:59:59.999Z` : data.to);
    const {
      data: rows,
      error,
      count,
    } = await query
      .order("created_at", { ascending: false })
      .range(data.offset, data.offset + data.limit - 1);
    if (error) dbFail("movements", error, "Não foi possível carregar as movimentações.");
    const movements = rows ?? [];
    const products = await fetchProducts(
      db,
      movements.map((m) => m.product_id),
    );
    const items: StockMovementItem[] = movements.map((m) => {
      const product = products.get(m.product_id);
      const qtyDelta = num(m.qty_delta) ?? 0;
      return {
        ...m,
        qty_delta: qtyDelta,
        reserved_delta: num(m.reserved_delta) ?? 0,
        blocked_delta: num(m.blocked_delta) ?? 0,
        physical_after: num(m.physical_after),
        reserved_after: num(m.reserved_after),
        blocked_after: num(m.blocked_after),
        product_name: product?.name ?? null,
        name: product?.name ?? null,
        sku: product?.sku ?? null,
        ean: product?.ean ?? null,
        movement_label: movementLabel(m.movement_type),
        quantity: qtyDelta,
        delta: qtyDelta,
        balance_after: num(m.physical_after),
      };
    });
    return { items, total: count ?? items.length, limit: data.limit, offset: data.offset };
  });

// ---------------------------------------------------------------------------
// Ajuste manual
// ---------------------------------------------------------------------------

/**
 * Entrada/ajuste/perda/bloqueio do painel. block/unblock vão para
 * set_stock_blocked; os demais viram delta físico em adjust_stock com
 * _movement_type real (entry/exit/loss/expiry/adjustment) e o motivo
 * como o operador escreveu, sem prefixo.
 */
export const adjustStock = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: AdjustStockInput) => parseOrThrow(adjustStockSchema, d))
  .handler(async ({ context, data }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "stock.edit");
    const type = data.movement_type ?? data.type ?? data.kind ?? "adjustment";
    const quantity = (data.quantity ?? data.delta) as number;
    const idempotencyKey = data.idempotency_key ?? newIdempotencyKey("adjust");

    if (type === "block" || type === "unblock") {
      const blockedDelta = type === "block" ? Math.abs(quantity) : -Math.abs(quantity);
      const result = await callRpc(
        db,
        "block",
        "set_stock_blocked",
        {
          _product_id: data.product_id,
          _variant_id: data.variant_id ?? null,
          _blocked_delta: blockedDelta,
          _reason: data.reason,
          _idempotency_key: idempotencyKey,
        },
        "Não foi possível bloquear/desbloquear o estoque.",
      );
      return { ok: true, result };
    }

    const result =
      data.mode === "set"
        ? await applyPhysicalDelta(db, {
            product_id: data.product_id,
            variant_id: data.variant_id,
            set_quantity: quantity,
            reason: data.reason,
            movement_type: "adjustment",
            idempotency_key: idempotencyKey,
          })
        : await applyPhysicalDelta(db, {
            product_id: data.product_id,
            variant_id: data.variant_id,
            delta:
              type === "entry"
                ? Math.abs(data.delta ?? quantity)
                : type === "adjustment"
                  ? (data.delta ?? quantity)
                  : -Math.abs(data.delta ?? quantity),
            reason: data.reason,
            // block/unblock já saíram acima; aqui só os tipos físicos.
            movement_type: type as "entry" | "exit" | "loss" | "expiry" | "adjustment",
            idempotency_key: idempotencyKey,
          });
    return { ok: true, result };
  });

// ---------------------------------------------------------------------------
// Lotes
// ---------------------------------------------------------------------------

export const listStockLots = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: ListStockLotsInput) => parseOrThrow(listStockLotsSchema, d ?? {}))
  .handler(async ({ context, data }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "stock.view");
    let query = storeFilter(
      loose(db).from<StockLotRow[]>("stock_lots").select("*", { count: "exact" }),
      data.store_id,
    );
    if (data.product_id) query = query.eq("product_id", data.product_id);
    if (data.status) query = query.eq("status", data.status);
    if (data.expiring_within_days !== undefined) {
      const limit = new Date(Date.now() + data.expiring_within_days * 86_400_000);
      query = query.lte("expires_on", limit.toISOString().slice(0, 10));
    }
    const {
      data: rows,
      error,
      count,
    } = await query
      .order("expires_on", { ascending: true, nullsFirst: false })
      .range(data.offset, data.offset + data.limit - 1);
    if (error) dbFail("lots", error, "Não foi possível carregar os lotes.");
    const lots = rows ?? [];
    const products = await fetchProducts(
      db,
      lots.map((l) => l.product_id),
    );
    const now = new Date();
    const items: StockLotItem[] = lots.map((lot) => {
      const product = products.get(lot.product_id);
      const days = daysUntilExpiry(lot.expires_on, now);
      const qty = num(lot.qty) ?? 0;
      return {
        ...lot,
        qty,
        blocked_qty: num(lot.blocked_qty) ?? 0,
        product_name: product?.name ?? null,
        name: product?.name ?? null,
        sku: product?.sku ?? null,
        ean: product?.ean ?? null,
        quantity: qty,
        expires_at: lot.expires_on,
        expiry_status: lotExpiryStatus(lot.expires_on, now),
        days_until_expiry: days == null ? null : Math.floor(days),
      };
    });
    return { items, total: count ?? items.length, limit: data.limit, offset: data.offset };
  });

/**
 * Cria/edita lote (registro de validade/rastreio). O físico que manda
 * na venda é inventory_balances; lote não ajusta saldo aqui — entrada
 * de mercadoria é movimentação (adjustStock entry), senão contaria
 * em dobro.
 */
export const saveStockLot = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: SaveStockLotInput) => parseOrThrow(saveStockLotSchema, d))
  .handler(async ({ context, data }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "stock.edit");
    const row: Record<string, unknown> = {
      product_id: data.product_id,
      variant_id: data.variant_id ?? null,
      store_id: data.store_id ?? null,
      lot_code: data.lot_code ?? data.code,
      qty: data.quantity,
      expires_on: data.expires_at ?? data.expiry_date ?? null,
      status: data.status,
      supplier: data.supplier ?? null,
      updated_at: new Date().toISOString(),
    };
    if (data.received_at) row["received_at"] = data.received_at;
    if (data.notes !== undefined) row["metadata"] = { notes: data.notes };
    const query = data.id
      ? loose(db).from<StockLotRow>("stock_lots").update(row).eq("id", data.id).select("*")
      : loose(db).from<StockLotRow>("stock_lots").insert(row).select("*");
    const { data: saved, error } = await query.maybeSingle();
    if (error)
      dbFail(
        "saveLot",
        error,
        error.code === "23505"
          ? "Já existe um lote com esse código para este produto."
          : error.code === "23503"
            ? "Produto ou loja inexistente."
            : "Não foi possível salvar o lote.",
      );
    if (!saved) throw new Error("Lote não encontrado.");
    return {
      lot: {
        ...saved,
        qty: num(saved.qty) ?? 0,
        quantity: num(saved.qty) ?? 0,
        expires_at: saved.expires_on,
        expiry_status: lotExpiryStatus(saved.expires_on),
      },
    };
  });

// ---------------------------------------------------------------------------
// Configurações (singleton)
// ---------------------------------------------------------------------------

export const updateStockSettings = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: UpdateStockSettingsInput) => parseOrThrow(updateStockSettingsSchema, d))
  .handler(async ({ context, data }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "stock.approve");
    const rawPolicy = data.unknown_stock_policy ?? data.unknownStockPolicy;
    const rawErp = data.erp_source_of_truth ?? data.stock_source_of_truth ?? data.source_of_truth;
    const patch: Record<string, unknown> = { updated_by: context.userId };
    if (rawPolicy !== undefined)
      patch["unknown_stock_policy"] =
        rawPolicy === "block"
          ? "unavailable"
          : rawPolicy === "allow" || rawPolicy === "warn"
            ? "confirm"
            : rawPolicy;
    const ttl = data.reservation_ttl_minutes ?? data.reservationTtlMinutes;
    if (ttl !== undefined) patch["reservation_ttl_minutes"] = ttl;
    if (rawErp !== undefined)
      patch["erp_source_of_truth"] = rawErp === "nexapdv" || rawErp === "erp" ? "nexapdv" : "nexxa";
    if (data.allow_local_adjustments !== undefined)
      patch["allow_local_adjustments"] = data.allow_local_adjustments;

    const existing = await fetchSettings(db);
    const query = existing
      ? loose(db).from<StockSettingsRow>("stock_settings").update(patch).eq("id", true).select("*")
      : loose(db)
          .from<StockSettingsRow>("stock_settings")
          .insert({ id: true, ...patch })
          .select("*");
    const { data: saved, error } = await query.maybeSingle();
    if (error)
      dbFail("updateSettings", error, "Não foi possível salvar as configurações de estoque.");
    if (!saved) throw new Error("Não foi possível salvar as configurações de estoque.");
    return { settings: saved };
  });

// ---------------------------------------------------------------------------
// Inventário
// ---------------------------------------------------------------------------

/**
 * Abre a contagem (status in_progress) e devolve o esperado (físico
 * atual) dos itens do escopo para a folha de contagem. O esperado é
 * relido no envio — divergência é contra o saldo daquele momento.
 * Escopo/recorte ficam registrados em notes (a 0011 não tem colunas).
 */
export const startInventoryCount = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: StartInventoryCountInput) => parseOrThrow(startInventoryCountSchema, d ?? {}))
  .handler(async ({ context, data }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "stock.edit");

    let productIds: string[] | null = null;
    if (data.scope === "products") productIds = data.product_ids ?? [];
    if (data.scope === "category") {
      const { data: categoryProducts, error } = await db
        .from("products")
        .select("id")
        .eq("category_slug", data.category_slug as string)
        .limit(5000);
      if (error) dbFail("countCategory", error, "Não foi possível abrir a contagem.");
      productIds = (categoryProducts ?? []).map((p) => p.id);
    }

    let query = storeFilter(
      loose(db).from<StockBalanceRow[]>("inventory_balances").select("*"),
      data.store_id,
    );
    if (productIds) query = query.in("product_id", productIds.slice(0, 5000));
    const { data: rows, error } = await query.order("product_id").limit(5000);
    if (error) dbFail("countExpected", error, "Não foi possível abrir a contagem.");
    const balances = (rows ?? []).map(normalizeBalance);

    const scopeNote =
      data.scope === "category"
        ? `Escopo: departamento ${data.category_slug}`
        : data.scope === "products"
          ? `Escopo: ${productIds?.length ?? 0} produto(s) selecionado(s)`
          : "Escopo: todos os produtos controlados";
    const { data: count, error: insertError } = await loose(db)
      .from<InventoryCountRow>("inventory_counts")
      .insert({
        store_id: data.store_id ?? null,
        status: "in_progress",
        notes: [scopeNote, data.notes].filter(Boolean).join(" — "),
        started_by: context.userId,
      })
      .select("*")
      .maybeSingle();
    if (insertError) dbFail("countStart", insertError, "Não foi possível abrir a contagem.");
    if (!count) throw new Error("Não foi possível abrir a contagem.");

    const products = await fetchProducts(
      db,
      balances.map((b) => b.product_id),
    );
    return {
      id: count.id,
      count_id: count.id,
      count,
      items: balances.map((b) => {
        const product = products.get(b.product_id);
        const available = availableQty(b.physical_qty, b.reserved_qty, b.blocked_qty);
        return {
          product_id: b.product_id,
          variant_id: b.variant_id,
          product_name: product?.name ?? null,
          name: product?.name ?? null,
          sku: product?.sku ?? null,
          ean: product?.ean ?? null,
          unit: b.unit,
          physical_qty: b.physical_qty,
          on_hand: b.physical_qty,
          reserved_qty: b.reserved_qty,
          blocked_qty: b.blocked_qty,
          available_qty: available,
          expected_qty: b.physical_qty,
          expected_quantity: b.physical_qty,
          expected: b.physical_qty,
          min_stock: b.min_qty > 0 ? b.min_qty : (product?.min_stock ?? null),
          unknown: b.physical_qty == null,
        };
      }),
      truncated: balances.length >= 5000,
    };
  });

/**
 * Envia a contagem: grava os itens com esperado × contado (a
 * divergência é coluna gerada na 0011) e, ao finalizar, acerta cada
 * saldo divergente via adjust_stock (origin inventory_count), com
 * idempotência por item — reenviar não movimenta em dobro. Falha em
 * item não derruba os demais: volta em `failed` e a contagem continua
 * aberta. Envio parcial (finalize=false) só grava itens.
 * Sem count_id, abre a contagem neste envio.
 */
export const submitInventoryCount = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: SubmitInventoryCountInput) => parseOrThrow(submitInventoryCountSchema, d))
  .handler(async ({ context, data }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "stock.approve");
    const idempotencyKey = data.idempotency_key ?? newIdempotencyKey("count");

    let count: InventoryCountRow | null = null;
    const countId = data.count_id ?? data.id;
    if (countId) {
      const { data: found, error } = await loose(db)
        .from<InventoryCountRow>("inventory_counts")
        .select("*")
        .eq("id", countId)
        .maybeSingle();
      if (error) dbFail("countRead", error, "Não foi possível enviar a contagem.");
      if (!found) throw new Error("Contagem não encontrada.");
      if (found.status === "completed" || found.status === "cancelled")
        throw new Error("Esta contagem já foi encerrada.");
      count = found;
    } else {
      const { data: created, error } = await loose(db)
        .from<InventoryCountRow>("inventory_counts")
        .insert({
          store_id: data.store_id ?? null,
          status: "in_progress",
          notes: data.reason ?? "Contagem aberta no envio",
          started_by: context.userId,
        })
        .select("*")
        .maybeSingle();
      if (error) dbFail("countCreate", error, "Não foi possível enviar a contagem.");
      if (!created) throw new Error("Não foi possível enviar a contagem.");
      count = created;
    }

    const { data: balanceRows, error: balanceError } = await loose(db)
      .from<StockBalanceRow[]>("inventory_balances")
      .select("*")
      .in(
        "product_id",
        data.items.map((i) => i.product_id),
      )
      .limit(5000);
    if (balanceError) dbFail("countBalances", balanceError, "Não foi possível enviar a contagem.");
    const expectedByKey = new Map<string, StockBalanceRow>();
    for (const row of (balanceRows ?? []).map(normalizeBalance))
      expectedByKey.set(balanceKey(row.product_id, row.variant_id), row);

    const divergences = data.items.map((item) => {
      const counted = (item.counted_qty ?? item.counted_quantity ?? item.counted) as number;
      const expected = expectedByKey.get(balanceKey(item.product_id, item.variant_id));
      return {
        product_id: item.product_id,
        variant_id: item.variant_id ?? null,
        lot_code: item.lot_code ?? null,
        ...stockDivergence(expected?.physical_qty ?? null, counted),
      };
    });

    const { error: itemsError } = await loose(db)
      .from("inventory_count_items")
      .insert(
        divergences.map((d) => ({
          count_id: count.id,
          product_id: d.product_id,
          variant_id: d.variant_id,
          expected_qty: d.expected,
          counted_qty: d.counted,
          notes: d.lot_code ? `Lote ${d.lot_code}` : null,
          counted_by: context.userId,
          counted_at: new Date().toISOString(),
        })),
      )
      .select("id");
    if (itemsError)
      dbFail("countItems", itemsError, "Não foi possível gravar os itens da contagem.");

    const applied: { product_id: string; variant_id: string | null; counted_qty: number }[] = [];
    const failed: { product_id: string; variant_id: string | null; error: string }[] = [];
    if (data.finalize) {
      for (const d of divergences) {
        if (d.difference === 0) continue; // sem divergência, sem movimentação
        try {
          await applyPhysicalDelta(db, {
            product_id: d.product_id,
            variant_id: d.variant_id,
            set_quantity: d.counted ?? 0,
            reason: data.reason ?? `Inventário ${count.id}`,
            origin: "inventory_count",
            idempotency_key: `${idempotencyKey}:${d.product_id}:${d.variant_id ?? "-"}`,
          });
          applied.push({
            product_id: d.product_id,
            variant_id: d.variant_id,
            counted_qty: d.counted ?? 0,
          });
        } catch (e) {
          if (e instanceof Error && e.message === STOCK_MIGRATION_MESSAGE) throw e;
          failed.push({
            product_id: d.product_id,
            variant_id: d.variant_id,
            error: e instanceof Error ? e.message : "Não foi possível acertar o saldo do item.",
          });
        }
      }
    }

    const completed = data.finalize && failed.length === 0;
    if (completed) {
      const { error: closeError } = await loose(db)
        .from("inventory_counts")
        .update({ status: "completed", completed_at: new Date().toISOString() })
        .eq("id", count.id)
        .select("id");
      if (closeError)
        dbFail(
          "countClose",
          closeError,
          "Saldos acertados, mas não foi possível fechar a contagem.",
        );
    }

    return {
      id: count.id,
      count_id: count.id,
      status: completed ? "completed" : "in_progress",
      items: divergences,
      divergences: divergences.filter((d) => d.status !== "ok"),
      applied,
      failed,
      summary: {
        total: divergences.length,
        ok: divergences.filter((d) => d.status === "ok").length,
        shortage: divergences.filter((d) => d.status === "shortage").length,
        surplus: divergences.filter((d) => d.status === "surplus").length,
        unknown: divergences.filter((d) => d.status === "unknown").length,
      },
    };
  });

// ---------------------------------------------------------------------------
// Importação CSV de ajustes
// ---------------------------------------------------------------------------

/**
 * Aplica o CSV de ajuste linha a linha via adjust_stock. Aceita o
 * texto (reparseado aqui com o core) ou as linhas do preview da tela
 * (revalidadas pelo schema). Em ambos os casos o servidor resolve
 * sku/ean contra o catálogo real antes de aplicar qualquer linha:
 * erro de formato/produto inexistente/duplicidade aborta tudo. Falha
 * de RPC numa linha não derruba as outras — volta em `failed`;
 * reenviar com a mesma chave é seguro (idempotência por linha).
 * mode="preview" só valida/resolve, sem aplicar.
 */
export const importStockAdjustments = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: ImportStockAdjustmentsInput) => parseOrThrow(importStockAdjustmentsSchema, d))
  .handler(async ({ context, data }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "stock.edit");
    const idempotencyKey = data.idempotency_key ?? newIdempotencyKey("import");

    let rows: StockCsvRow[];
    if (data.text) {
      const syntax = parseStockCsv(data.text);
      if (!syntax.ok)
        throw new Error(
          syntax.errors
            .slice(0, 10)
            .map((e) => e.message)
            .join("\n"),
        );
      rows = syntax.rows;
    } else {
      rows = (data.rows ?? []).map((r, i) => ({
        line: r.line ?? i + 2,
        product_id: r.product_id ?? null,
        sku: r.sku ?? null,
        ean: r.ean ?? null,
        quantity: r.quantity,
        mode: r.mode,
        reason: r.reason ?? null,
        lot_code: r.lot_code ?? null,
        expires_at: r.expires_at ?? null,
      }));
      const seen = new Set<string>();
      for (const row of rows) {
        const key = row.product_id ?? row.sku?.toLowerCase() ?? row.ean ?? "";
        if (seen.has(key)) throw new Error(`Linha ${row.line}: produto repetido no arquivo.`);
        seen.add(key);
      }
    }

    let productQuery = db.from("products").select("id, sku, ean").order("id").limit(5000);
    if (data.store_id) productQuery = productQuery.eq("store_id", data.store_id);
    const { data: catalog, error: catalogError } = await productQuery;
    if (catalogError) dbFail("importCatalog", catalogError, "Não foi possível validar o CSV.");
    const known = catalog ?? [];
    const byId = new Map(known.map((p) => [p.id, p]));
    const bySku = new Map(
      known.filter((p) => p.sku).map((p) => [(p.sku as string).toLowerCase(), p]),
    );
    const byEan = new Map(known.filter((p) => p.ean).map((p) => [p.ean as string, p]));

    const resolved: (StockCsvRow & { product_id: string })[] = [];
    const resolveErrors: string[] = [];
    const seenResolved = new Set<string>();
    for (const row of rows) {
      const found = [
        row.product_id ? byId.get(row.product_id) : undefined,
        row.sku ? bySku.get(row.sku.toLowerCase()) : undefined,
        row.ean ? byEan.get(row.ean) : undefined,
      ].filter(Boolean) as { id: string }[];
      if (!found.length) {
        resolveErrors.push(
          `Linha ${row.line}: produto não encontrado (${row.product_id ?? row.sku ?? row.ean}).`,
        );
        continue;
      }
      if (new Set(found.map((p) => p.id)).size > 1) {
        resolveErrors.push(
          `Linha ${row.line}: product_id, sku e ean apontam para produtos diferentes.`,
        );
        continue;
      }
      const productId = found[0]?.id as string;
      if (seenResolved.has(productId)) {
        resolveErrors.push(`Linha ${row.line}: produto repetido no arquivo.`);
        continue;
      }
      seenResolved.add(productId);
      resolved.push({ ...row, product_id: productId });
    }
    if (resolveErrors.length) throw new Error(resolveErrors.slice(0, 10).join("\n"));
    if (!resolved.length) throw new Error("CSV sem linhas de ajuste.");

    if (data.mode === "preview")
      return {
        mode: data.mode,
        rows: resolved,
        totalRows: resolved.length,
        applied: [],
        applied_count: 0,
        failed: [],
        errors: [],
      };

    const applied: { line: number; product_id: string; quantity: number; mode: string }[] = [];
    const failed: { line: number; product_id: string; error: string }[] = [];
    for (const row of resolved) {
      try {
        await applyPhysicalDelta(db, {
          product_id: row.product_id,
          ...(row.mode === "set" ? { set_quantity: row.quantity } : { delta: row.quantity }),
          reason: row.reason ?? data.reason,
          idempotency_key: `${idempotencyKey}:${row.line}:${row.product_id}`,
        });
        applied.push({
          line: row.line,
          product_id: row.product_id,
          quantity: row.quantity,
          mode: row.mode,
        });
      } catch (e) {
        if (e instanceof Error && e.message === STOCK_MIGRATION_MESSAGE) throw e;
        failed.push({
          line: row.line,
          product_id: row.product_id,
          error: e instanceof Error ? e.message : "Não foi possível aplicar o ajuste da linha.",
        });
      }
    }
    return {
      mode: data.mode,
      rows: resolved,
      totalRows: resolved.length,
      applied,
      applied_count: applied.length,
      imported: applied.length,
      count: applied.length,
      failed,
      errors: failed,
    };
  });

// ---------------------------------------------------------------------------
// Devolução autorizada
// ---------------------------------------------------------------------------

/**
 * Devolução de pedido entregue via authorize_stock_return (o banco
 * valida status, teto por item e idempotência). Aceita número ou UUID
 * do pedido; itens ausentes = todos os itens do pedido na quantidade
 * entregue. restock=false (danificado/vencido/descarte) registra a
 * devolução sem voltar ao físico: _restock/_condition vão à RPC, que
 * grava movement 'return' qty_delta=0 contando no teto do entregue.
 */
export const authorizeStockReturn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: AuthorizeStockReturnInput) => parseOrThrow(authorizeStockReturnSchema, d))
  .handler(async ({ context, data }) => {
    const db = context.supabase;
    await assertPermission(db, context.userId, "stock.approve");
    const restock =
      (data.restock ?? data.return_to_stock ?? data.condition === undefined)
        ? (data.restock ?? data.return_to_stock ?? true)
        : data.condition === "resellable";
    // Condição coerente com o destino: retorno é 'resellable'; sem
    // retorno preserva damaged/expired do painel (senão 'discarded').
    const condition = restock
      ? "resellable"
      : data.condition && data.condition !== "resellable"
        ? data.condition
        : "discarded";
    const idempotencyKey = data.idempotency_key ?? newIdempotencyKey("return");

    const orderRef = (data.order_id ?? data.order_number) as string;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(orderRef);
    let orderQuery = db.from("orders").select("id, order_number, status").limit(1);
    orderQuery = isUuid ? orderQuery.eq("id", orderRef) : orderQuery.eq("order_number", orderRef);
    const { data: orders, error: orderError } = await orderQuery;
    if (orderError) dbFail("returnOrder", orderError, "Não foi possível autorizar a devolução.");
    const order = orders?.[0];
    if (!order) throw new Error("Pedido não encontrado.");
    if (order.status !== "delivered")
      throw new Error("Só pedido já entregue pode ter devolução autorizada.");

    const { data: orderItems, error: itemsError } = await db
      .from("order_items")
      .select("id, product_id, variant_id, quantity, sale_mode, estimated_grams, actual_grams")
      .eq("order_id", order.id)
      .limit(500);
    if (itemsError) dbFail("returnItems", itemsError, "Não foi possível autorizar a devolução.");
    const items = orderItems ?? [];
    if (!items.length) throw new Error("Pedido sem itens para devolver.");

    const deliveredQty = (item: (typeof items)[number]) =>
      item.sale_mode === "weight"
        ? roundStockQty(((item.actual_grams ?? item.estimated_grams ?? 0) * item.quantity) / 1000)
        : item.quantity;

    const targets: { order_item_id: string; product_id: string; quantity: number }[] = [];
    if (data.order_item_id) {
      const item = items.find((i) => i.id === data.order_item_id);
      if (!item) throw new Error("Item não encontrado neste pedido.");
      targets.push({
        order_item_id: item.id,
        product_id: item.product_id,
        quantity: data.quantity ?? deliveredQty(item),
      });
    } else if (data.items?.length || data.product_id) {
      const wanted = data.items ?? [
        {
          product_id: data.product_id as string,
          variant_id: data.variant_id,
          quantity: data.quantity as number,
        },
      ];
      for (const w of wanted) {
        const item = items.find(
          (i) => i.product_id === w.product_id && (i.variant_id ?? null) === (w.variant_id ?? null),
        );
        if (!item) throw new Error(`Produto ${w.product_id} não está neste pedido.`);
        targets.push({ order_item_id: item.id, product_id: item.product_id, quantity: w.quantity });
      }
    } else {
      for (const item of items)
        targets.push({
          order_item_id: item.id,
          product_id: item.product_id,
          quantity: deliveredQty(item),
        });
    }

    const applied: {
      order_item_id: string;
      product_id: string;
      quantity: number;
      result: RpcResult;
    }[] = [];
    const failed: { order_item_id: string; product_id: string; error: string }[] = [];
    for (const target of targets) {
      try {
        const result = await callRpc(
          db,
          "return",
          "authorize_stock_return",
          {
            _order_id: order.id,
            _order_item_id: target.order_item_id,
            _qty: target.quantity,
            _reason: data.reason,
            _idempotency_key: `${idempotencyKey}:${target.order_item_id}`,
            _restock: restock,
            _condition: condition,
          },
          "Não foi possível autorizar a devolução.",
        );
        applied.push({ ...target, result });
      } catch (e) {
        if (e instanceof Error && e.message === STOCK_MIGRATION_MESSAGE) throw e;
        failed.push({
          order_item_id: target.order_item_id,
          product_id: target.product_id,
          error: e instanceof Error ? e.message : "Não foi possível autorizar a devolução.",
        });
      }
    }
    if (failed.length && !applied.length) throw new Error(failed[0]?.error);
    return { ok: failed.length === 0, order_id: order.id, restock, condition, applied, failed };
  });

// ---------------------------------------------------------------------------
// Reserva de checkout (usuário autenticado; RPC via service_role)
// ---------------------------------------------------------------------------

const RESERVE_PROBLEM_LABELS: Record<string, string> = {
  unavailable: "produto indisponível",
  variant_unavailable: "variação indisponível",
  unknown_stock_unavailable: "estoque desconhecido não vendável nesta loja",
  unknown_stock_confirmation_required: "estoque desconhecido exige confirmação",
  out_of_stock: "estoque insuficiente",
};

/**
 * Cliente service_role SÓ dentro do handler (import dinâmico, como
 * orders.functions): *.functions.ts vai ao bundle do cliente, então a
 * chave nunca é importada no topo nem devolvida na resposta. Quem pode
 * chamar é o requireSupabaseAuth + as conferências de posse abaixo; o
 * banco libera a RPC para service_role (assert_stock_operator).
 */
async function loadSupabaseAdmin(): Promise<Db> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  return supabaseAdmin as Db;
}

/**
 * Vincula uma chave do cliente ao dono: `${userId}:${chave}`. É o que
 * faz checkout_key/idempotência de um usuário nunca colidirem com — nem
 * devolverem — a reserva de outro. Chave longa demais para a coluna
 * (200) mantém o prefixo do dono e ganha hash do valor inteiro, para
 * chaves distintas não virarem a mesma por truncamento.
 */
async function scopedUserKey(userId: string, key: string): Promise<string> {
  const prefix = `${userId}:`;
  if (prefix.length + key.length <= 200) return `${prefix}${key}`;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${prefix}${key.slice(0, 200 - prefix.length - hash.length - 1)}:${hash}`;
}

interface ReservationOwnerRow {
  id: string;
  checkout_key: string | null;
  user_id: string | null;
  status: string;
}

/** Admin continua podendo operar qualquer reserva; cliente, só a sua. */
async function isAdmin(db: Db, userId: string): Promise<boolean> {
  const { data, error } = await db.rpc("has_role", { _user_id: userId, _role: "admin" });
  if (error) console.error("[stock] isAdmin", error.code ?? "", redactForLog(error.message ?? ""));
  return !error && !!data;
}

export const reserveStock = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: ReserveStockInput) => parseOrThrow(reserveStockSchema, d))
  .handler(async ({ context, data }) => {
    // requireSupabaseAuth já exige token válido; sem user id não há dono
    // para vincular a reserva, então não reserva.
    if (!context.userId) throw new Error("Faça login para reservar o estoque do checkout.");
    // Fase 38: endpoint sem uso na UI; reserva direta é operação de
    // funcionário — cliente comum não pode travar o estoque da loja.
    if (!(await isAdmin(context.supabase, context.userId)))
      throw new Error("Reserva direta de estoque é restrita à equipe da loja.");
    const ttlMinutes =
      data.ttl_minutes ?? (data.ttl_seconds ? Math.max(1, Math.ceil(data.ttl_seconds / 60)) : null);
    // Sem checkout_key do cliente, a reserva ainda nasce vinculada ao
    // dono (prefixo) a partir da chave de idempotência desta intenção.
    const checkoutKey = await scopedUserKey(
      context.userId,
      data.checkout_key ?? data.checkout_id ?? `idempotency:${data.idempotency_key}`,
    );
    const result = await callRpc(
      await loadSupabaseAdmin(),
      "reserve",
      "reserve_stock",
      {
        _items: data.items.map((i) => ({
          product_id: i.product_id,
          variant_id: i.variant_id ?? null,
          qty: i.quantity,
          unknown_stock_confirmed: i.unknown_stock_confirmed,
        })),
        _idempotency_key: await scopedUserKey(context.userId, data.idempotency_key),
        _ttl_minutes: ttlMinutes,
        _checkout_key: checkoutKey,
      },
      "Não foi possível reservar o estoque.",
    );
    if (result.ok === false) {
      const problems = (result.problems ?? [])
        .map(
          (p) =>
            `${p.product_id}: ${RESERVE_PROBLEM_LABELS[p.reason] ?? p.reason}${
              p.available != null ? ` (disponível: ${p.available})` : ""
            }`,
        )
        .join("; ");
      throw new Error(
        problems
          ? `Não foi possível reservar o estoque — ${problems}.`
          : "Não foi possível reservar o estoque.",
      );
    }
    return {
      ok: true,
      reservation: result,
      reservation_id: (result["reservation_id"] as string | undefined) ?? null,
      expires_at: (result["expires_at"] as string | undefined) ?? null,
      duplicate: result["duplicate"] === true,
    };
  });

export const releaseStockReservation = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: ReleaseStockReservationInput) =>
    parseOrThrow(releaseStockReservationSchema, d),
  )
  .handler(async ({ context, data }) => {
    if (!context.userId) throw new Error("Faça login para liberar a reserva do checkout.");
    const adminDb = await loadSupabaseAdmin();
    const admin = await isAdmin(context.supabase, context.userId);
    const rawCheckoutKey = data.checkout_key ?? data.checkout_id;
    const scopedCheckoutKey = rawCheckoutKey
      ? await scopedUserKey(context.userId, rawCheckoutKey)
      : null;

    // Localiza a reserva no servidor (service_role enxerga além da RLS
    // admin-only) e confere a posse ANTES de liberar: id/checkout de
    // outro usuário responde como inexistente, sem confirmar a reserva.
    let reservation: ReservationOwnerRow | null = null;
    if (data.reservation_id) {
      const { data: found, error } = await loose(adminDb)
        .from<ReservationOwnerRow>("stock_reservations")
        .select("id, checkout_key, user_id, status")
        .eq("id", data.reservation_id)
        .maybeSingle();
      if (error) dbFail("releaseLookup", error, "Não foi possível liberar a reserva.");
      reservation = found;
      // Id + checkout juntos precisam apontar para a mesma reserva.
      if (
        reservation &&
        scopedCheckoutKey &&
        reservation.checkout_key !== scopedCheckoutKey &&
        !admin
      )
        reservation = null;
    } else if (scopedCheckoutKey && rawCheckoutKey) {
      const { data: found, error } = await loose(adminDb)
        .from<ReservationOwnerRow>("stock_reservations")
        .select("id, checkout_key, user_id, status")
        .eq("checkout_key", scopedCheckoutKey)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) dbFail("releaseLookup", error, "Não foi possível liberar a reserva.");
      reservation = found;
      if (!reservation && admin) {
        // Admin liberando pelo checkout_key "cru" de um cliente: a chave
        // gravada tem prefixo do dono. Sufixo exato, e só se for única —
        // checkout igual de dois clientes pede o reservation_id.
        const escaped = rawCheckoutKey.replace(/[\\%_]/g, "\\$&");
        const { data: matches, error: matchError } = await loose(adminDb)
          .from<ReservationOwnerRow[]>("stock_reservations")
          .select("id, checkout_key, user_id, status")
          .like("checkout_key", `%:${escaped}`)
          .order("created_at", { ascending: false })
          .limit(2);
        if (matchError) dbFail("releaseLookup", matchError, "Não foi possível liberar a reserva.");
        if ((matches ?? []).length > 1)
          throw new Error(
            "Mais de uma reserva com este checkout; informe o reservation_id para liberar.",
          );
        reservation = matches?.[0] ?? null;
      }
    }
    const ownsReservation =
      !!reservation &&
      (admin ||
        reservation.user_id === context.userId ||
        (reservation.checkout_key?.startsWith(`${context.userId}:`) ?? false));
    if (!reservation || !ownsReservation) throw new Error("Reserva não encontrada.");

    const result = await callRpc(
      adminDb,
      "release",
      "release_stock_reservation",
      { _reservation_id: reservation.id, _reason: data.reason ?? null },
      "Não foi possível liberar a reserva.",
    );
    if (result.ok === false)
      throw new Error(
        result.error === "reservation_already_consumed"
          ? "Reserva já virou pedido e não pode ser liberada."
          : "Reserva não encontrada.",
      );
    return { ok: true, reservation_id: reservation.id, result };
  });
