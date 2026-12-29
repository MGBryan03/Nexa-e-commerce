/**
 * Carrinho salvo na conta (protegido pelas regras de acesso: cada cliente só
 * vê o seu).
 *
 * Fase 23 — variação e peso no sync autenticado, sem colidir com o legado:
 *
 * A tabela atual (`cart_items`) só tem `product_id` + `qty`, com unicidade
 * (user_id, product_id). Gravar uma linha com variação ou por peso nela
 * colidiria com a linha simples do mesmo produto e, ao ler em outro aparelho,
 * ressuscitaria como produto simples — dado errado, não só incompleto.
 *
 * Por isso este módulo TENTA primeiro o esquema novo da migration 0014
 * (Fase 23, unidade B):
 *   cart_items(id uuid PK, variant_id text NULL FK product_variants,
 *              sale_mode text default 'unit', estimated_grams int NULL,
 *              CHECK peso <=> gramas, índice único de identidade
 *              (user_id, product_id, coalesce(variant_id,''), sale_mode,
 *               coalesce(estimated_grams,0)))
 * O índice é por EXPRESSÃO, então `upsert(onConflict)` do PostgREST não o
 * alcança: o push novo lê as linhas da conta e faz update/insert/delete
 * pelo `id`, casando a linha por (produto, variação, modo). Mudar a
 * quantidade do peso muda as gramas na MESMA linha (não cria outra).
 * No modo peso, `qty` continua sendo o nº de incrementos e
 * `estimated_grams` o total estimado; linha por peso sem gramas conhecidas
 * não é gravada (o CHECK recusaria) e volta em `unsyncedLines`.
 *
 * Se as colunas/índice ainda não existem (erro de coluna ausente ou de
 * conflito sem índice único), cai para o FALLBACK LEGADO HONESTO: só linhas
 * simples por unidade são sincronizadas; linhas com variação/peso ficam
 * neste aparelho, são devolvidas em `unsyncedLines` e a UI deve mostrar
 * sincronização parcial — nunca "salvo na conta" para o que não foi salvo.
 * No legado, apagar só acontece para linha simples removida: remover uma
 * variação jamais apaga a linha simples do mesmo produto na conta.
 *
 * O modo descoberto é cacheado na sessão para não repetir a tentativa que
 * falha a cada mudança de quantidade; recarregar a página tenta de novo
 * (é assim que a migration, quando aplicada, passa a ser usada).
 */
import { supabase } from "@/integrations/supabase/client";
import { cartLineKey, type CartLine } from "@/lib/cart-core";

export type CartSyncMode = "extended" | "legacy";

export type CartSyncResult = {
  mode: CartSyncMode;
  /** Linhas que de fato estão gravadas na conta depois do push. */
  syncedLines: CartLine[];
  /** Linhas que ficaram só neste aparelho (fallback legado). */
  unsyncedLines: CartLine[];
};

export type AccountCartFetch = { lines: CartLine[]; mode: CartSyncMode };

type Row = {
  id?: string;
  product_id: string;
  qty: number;
  variant_id?: string | null;
  sale_mode?: string | null;
  estimated_grams?: number | null;
};

type DbError = { code?: string; message?: string } | null;

/**
 * Cliente "solto" de propósito: `variant_id`/`sale_mode` ainda não estão nos
 * tipos gerados (migration pendente). O formato é o mínimo usado aqui.
 */
type LooseQuery = PromiseLike<{ data: Row[] | null; error: DbError }> & {
  eq: (col: string, value: string) => LooseQuery;
  in: (col: string, values: string[]) => PromiseLike<{ error: DbError }>;
};
type LooseTable = {
  select: (cols: string) => LooseQuery;
  insert: (rows: Record<string, unknown>[]) => PromiseLike<{ error: DbError }>;
  update: (patch: Record<string, unknown>) => LooseQuery;
  upsert: (
    rows: Record<string, unknown>[],
    opts: { onConflict: string },
  ) => PromiseLike<{ error: DbError }>;
  delete: () => LooseQuery;
};
const cartItems = () =>
  (supabase as unknown as { from: (table: string) => LooseTable }).from("cart_items");

let knownMode: CartSyncMode | null = null;

/** Esquece o modo cacheado (ex.: após aplicar a migration sem recarregar). */
export const resetCartSyncModeCache = () => {
  knownMode = null;
};

/**
 * O erro é "esquema novo ainda não existe"? Coluna ausente (42703),
 * PostgREST sem a coluna no cache (PGRST204), ou upsert sem índice único
 * para o alvo do conflito (42P10). Qualquer outro erro é erro de verdade
 * (rede, RLS, etc.) e NÃO pode virar fallback silencioso.
 */
export function isMissingExtendedCartSchema(error: DbError): boolean {
  if (!error) return false;
  if (error.code === "42703" || error.code === "42P10" || error.code === "PGRST204") return true;
  const msg = (error.message ?? "").toLowerCase();
  return (
    (msg.includes("variant_id") || msg.includes("sale_mode")) &&
    (msg.includes("does not exist") ||
      msg.includes("schema cache") ||
      msg.includes("could not find"))
  );
}

/** Linha que o esquema legado representa sem perda/colisão. */
export const isLegacySyncableLine = (l: CartLine) => !l.variantId && l.saleMode !== "weight";

export type CartSyncPlan = {
  upsertLines: CartLine[];
  /** Linhas removidas cuja exclusão é segura neste modo. */
  deleteLines: CartLine[];
  unsyncedLines: CartLine[];
};

/** Linha gravável no esquema novo: peso precisa das gramas estimadas. */
export const isExtendedSyncableLine = (l: CartLine) =>
  l.saleMode !== "weight" || (l.estimatedGrams != null && l.estimatedGrams > 0);

/**
 * Plano puro do push em cada modo (testável sem rede):
 * - extended: tudo sobe (peso só com gramas) e tudo que saiu é apagado
 *   pela chave completa;
 * - legacy: só linha simples sobe/apaga; variação/peso fica local e a
 *   remoção dela nunca apaga a linha simples do mesmo produto.
 */
export function planAccountCartSync(
  lines: CartLine[],
  removedLines: CartLine[],
  mode: CartSyncMode,
): CartSyncPlan {
  if (mode === "extended")
    return {
      upsertLines: lines.filter(isExtendedSyncableLine),
      deleteLines: removedLines,
      unsyncedLines: lines.filter((l) => !isExtendedSyncableLine(l)),
    };
  return {
    upsertLines: lines.filter(isLegacySyncableLine),
    deleteLines: removedLines.filter(isLegacySyncableLine),
    unsyncedLines: lines.filter((l) => !isLegacySyncableLine(l)),
  };
}

const rowToLine = (r: Row): CartLine => ({
  id: r.product_id,
  qty: r.qty,
  ...(r.variant_id ? { variantId: r.variant_id } : {}),
  ...(r.sale_mode === "weight" ? { saleMode: "weight" as const } : {}),
  ...(r.sale_mode === "weight" && r.estimated_grams ? { estimatedGrams: r.estimated_grams } : {}),
});

const EXTENDED_COLS = "id, product_id, qty, variant_id, sale_mode, estimated_grams";

export async function fetchAccountCartDetailed(): Promise<AccountCartFetch> {
  if (knownMode !== "legacy") {
    const { data, error } = await cartItems().select(EXTENDED_COLS);
    if (!error) {
      knownMode = "extended";
      return { lines: (data ?? []).map(rowToLine), mode: "extended" };
    }
    if (!isMissingExtendedCartSchema(error)) throw error;
    knownMode = "legacy";
  }
  const { data, error } = await cartItems().select("product_id, qty");
  if (error) throw error;
  return { lines: (data ?? []).map(rowToLine), mode: "legacy" };
}

export async function fetchAccountCart(): Promise<CartLine[]> {
  return (await fetchAccountCartDetailed()).lines;
}

async function pushExtended(
  userId: string,
  lines: CartLine[],
  removedLines: CartLine[],
): Promise<CartSyncResult> {
  const plan = planAccountCartSync(lines, removedLines, "extended");
  const { data: existing, error: readError } = await cartItems()
    .select(EXTENDED_COLS)
    .eq("user_id", userId);
  if (readError) throw readError;
  const rowsByKey = new Map<string, Row[]>();
  for (const row of existing ?? []) {
    const key = cartLineKey(rowToLine(row));
    rowsByKey.set(key, [...(rowsByKey.get(key) ?? []), row]);
  }

  const payload = (l: CartLine) => ({
    user_id: userId,
    product_id: l.id,
    qty: l.qty,
    variant_id: l.variantId ?? null,
    sale_mode: l.saleMode ?? "unit",
    estimated_grams: l.saleMode === "weight" ? (l.estimatedGrams ?? null) : null,
  });

  const deleteRowIds: string[] = [];
  for (const l of plan.upsertLines) {
    const rows = rowsByKey.get(cartLineKey(l)) ?? [];
    const [first, ...extras] = rows;
    // Linhas repetidas da mesma chave (ex.: pesos diferentes de outro
    // aparelho) convergem para uma só: o modelo do carrinho é 1 linha/chave.
    for (const extra of extras) if (extra.id) deleteRowIds.push(extra.id);
    if (first?.id) {
      const { error } = await cartItems()
        .update(payload(l))
        .eq("id", first.id)
        .eq("user_id", userId);
      if (error) throw error;
    } else {
      const { error } = await cartItems().insert([payload(l)]);
      if (error) throw error;
    }
  }
  // Apaga pela chave completa: sair a variação não apaga a linha simples.
  for (const l of plan.deleteLines) {
    for (const row of rowsByKey.get(cartLineKey(l)) ?? []) if (row.id) deleteRowIds.push(row.id);
  }
  const uniqueDeleteIds = [...new Set(deleteRowIds)];
  if (uniqueDeleteIds.length) {
    const { error } = await cartItems().delete().eq("user_id", userId).in("id", uniqueDeleteIds);
    if (error) throw error;
  }
  return {
    mode: "extended",
    syncedLines: plan.upsertLines,
    unsyncedLines: plan.unsyncedLines,
  };
}

async function pushLegacy(
  userId: string,
  lines: CartLine[],
  removedLines: CartLine[],
): Promise<CartSyncResult> {
  const plan = planAccountCartSync(lines, removedLines, "legacy");
  if (plan.upsertLines.length) {
    const { error } = await cartItems().upsert(
      plan.upsertLines.map((l) => ({ user_id: userId, product_id: l.id, qty: l.qty })),
      { onConflict: "user_id,product_id" },
    );
    if (error) throw error;
  }
  const deleteIds = [...new Set(plan.deleteLines.map((l) => l.id))];
  if (deleteIds.length) {
    const { error } = await cartItems().delete().eq("user_id", userId).in("product_id", deleteIds);
    if (error) throw error;
  }
  return { mode: "legacy", syncedLines: plan.upsertLines, unsyncedLines: plan.unsyncedLines };
}

/**
 * Grava o estado completo: atualiza/insere as linhas atuais e apaga as que
 * saíram (`removedLines` são as linhas que estavam na conta e não estão
 * mais no carrinho; ids simples antigos também são aceitos e tratados como
 * linha simples removida).
 *
 * Tenta o esquema novo (variação/peso) e só cai para o legado se ele ainda
 * não existir — o resultado diz em qual modo gravou e o que ficou local.
 */
export async function pushAccountCart(
  userId: string,
  lines: CartLine[],
  removed: (CartLine | string)[],
): Promise<CartSyncResult> {
  const removedLines: CartLine[] = removed.map((r) =>
    typeof r === "string" ? { id: r, qty: 1 } : r,
  );
  // Não apagar o que voltou a estar no carrinho (corrida entre aparelhos).
  const currentKeys = new Set(lines.map(cartLineKey));
  const trulyRemoved = removedLines.filter((l) => !currentKeys.has(cartLineKey(l)));

  if (knownMode === "legacy") return pushLegacy(userId, lines, trulyRemoved);
  try {
    const result = await pushExtended(userId, lines, trulyRemoved);
    knownMode = "extended";
    return result;
  } catch (error) {
    if (!isMissingExtendedCartSchema(error as DbError)) throw error;
    knownMode = "legacy";
    return pushLegacy(userId, lines, trulyRemoved);
  }
}
