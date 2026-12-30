/**
 * Estoque desconhecido no checkout.
 *
 * `stock == null` significa "não controlado/desconhecido", não "garantido".
 * Quando a política do banco é `confirm`, o cliente precisa confirmar
 * explicitamente que a loja ainda vai conferir a disponibilidade. Este
 * módulo só identifica essas linhas e a assinatura da confirmação; quem
 * impõe a regra continua sendo o banco (`unknown_stock_confirmed`).
 */

export interface StockKnownItem {
  product: { id: string; name: string; stock?: number | null | undefined };
  variantId?: string | undefined;
  variant?:
    | { id?: string | undefined; name?: string | undefined; stock?: number | null | undefined }
    | undefined;
  saleMode?: string | undefined;
  estimatedGrams?: number | undefined;
  qty?: number | undefined;
}

/** Estoque efetivo da linha: variação escolhida manda sobre o produto. */
export function effectiveStock(item: StockKnownItem): number | null | undefined {
  return item.variantId || item.variant ? item.variant?.stock : item.product.stock;
}

export function hasUnknownStock(item: StockKnownItem): boolean {
  return effectiveStock(item) == null;
}

export function unknownStockItems<T extends StockKnownItem>(items: readonly T[]): T[] {
  return items.filter(hasUnknownStock);
}

/**
 * Assinatura do conjunto confirmado. Se entrar/sair item desconhecido, ou
 * mudar quantidade/peso/variação, a confirmação anterior não vale para o
 * novo conjunto e a UI deve pedir de novo.
 */
export function unknownStockSignature(items: readonly StockKnownItem[]): string {
  return JSON.stringify(
    unknownStockItems(items)
      .map((item) => [
        item.product.id,
        item.variantId ?? item.variant?.id ?? "",
        item.saleMode ?? "unit",
        item.qty ?? 1,
        item.estimatedGrams ?? 0,
      ])
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
  );
}

export interface CheckoutItemProblem {
  product_id?: string | undefined;
  variant_id?: string | undefined;
  reason?: string | undefined;
}

export function unknownStockProblem(
  problems: readonly CheckoutItemProblem[] | null | undefined,
): CheckoutItemProblem | null {
  return (
    problems?.find(
      (problem) =>
        problem.reason === "unknown_stock_confirmation_required" ||
        problem.reason === "unknown_stock_unavailable",
    ) ?? null
  );
}

export function unknownStockProblemMessage(
  problems: readonly CheckoutItemProblem[] | null | undefined,
): string | null {
  const problem = unknownStockProblem(problems);
  if (!problem) return null;
  return problem.reason === "unknown_stock_unavailable"
    ? "A loja não consegue confirmar o estoque de um ou mais itens agora. Revise a conferência ou fale com a loja antes de finalizar."
    : "Um ou mais itens estão com estoque a confirmar. Confirme na conferência que a loja vai verificar a disponibilidade antes de finalizar.";
}
