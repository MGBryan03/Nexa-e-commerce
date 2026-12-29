/**
 * Regras puras de venda por peso e variação (Fase 17) — sem React, sem rede.
 * Usadas na validação do servidor (schemas do admin e pedido) e testáveis
 * isoladamente. O banco reforça as mesmas regras em checks e em `place_order`:
 * preço do item de peso = price_per_kg * gramas/1000, arredondado a centavos.
 */

export type WeightSaleConfig = {
  saleMode?: "unit" | "weight" | string | null;
  pricePerKg?: number | null;
  minIncrementGrams?: number | null;
  defaultGrams?: number | null;
  weightTolerancePercent?: number | null;
};

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Preço estimado (R$) de `grams` gramas a `pricePerKg` R$/kg, em centavos. */
export function weightPrice(pricePerKg: number, grams: number): number {
  return round2((pricePerKg * grams) / 1000);
}

/**
 * Valida a configuração de venda por peso de um produto.
 * Retorna a mensagem do primeiro problema, ou null se estiver válida.
 * Produto por unidade não exige nenhum campo de peso.
 */
export function validateWeightConfig(cfg: WeightSaleConfig): string | null {
  if (cfg.saleMode != null && cfg.saleMode !== "unit" && cfg.saleMode !== "weight")
    return "Modo de venda deve ser unit ou weight.";
  const pos = (v: number | null | undefined) => v == null || (Number.isFinite(v) && v > 0);
  if (!pos(cfg.pricePerKg)) return "Preço por kg deve ser maior que zero.";
  if (
    !pos(cfg.minIncrementGrams) ||
    (cfg.minIncrementGrams != null && !Number.isInteger(cfg.minIncrementGrams))
  )
    return "Incremento mínimo (g) deve ser um inteiro maior que zero.";
  if (!pos(cfg.defaultGrams) || (cfg.defaultGrams != null && !Number.isInteger(cfg.defaultGrams)))
    return "Peso padrão (g) deve ser um inteiro maior que zero.";
  if (
    cfg.weightTolerancePercent != null &&
    (!Number.isFinite(cfg.weightTolerancePercent) ||
      cfg.weightTolerancePercent < 0 ||
      cfg.weightTolerancePercent > 100)
  )
    return "Tolerância de peso deve ficar entre 0% e 100%.";
  if (cfg.saleMode !== "weight") return null;
  if (cfg.pricePerKg == null) return "Produto por peso precisa do preço por kg.";
  if (cfg.minIncrementGrams == null) return "Produto por peso precisa do incremento mínimo (g).";
  if (cfg.defaultGrams == null) return "Produto por peso precisa do peso padrão (g).";
  if (cfg.defaultGrams < cfg.minIncrementGrams)
    return "Peso padrão não pode ser menor que o incremento mínimo.";
  if (cfg.defaultGrams % cfg.minIncrementGrams !== 0)
    return "Peso padrão deve ser múltiplo do incremento mínimo.";
  return null;
}

/**
 * Valida as gramas pedidas de um item de peso contra a configuração.
 * `grams` ausente usa o peso padrão. Retorna as gramas efetivas ou o erro.
 */
export function resolveRequestedGrams(
  cfg: WeightSaleConfig,
  grams: number | null | undefined,
): { grams: number } | { error: string } {
  const effective = grams ?? cfg.defaultGrams ?? null;
  if (effective == null) return { error: "Informe o peso desejado (g)." };
  if (!Number.isInteger(effective) || effective < 1)
    return { error: "Peso desejado deve ser um inteiro de gramas maior que zero." };
  const step = cfg.minIncrementGrams ?? null;
  if (step != null && effective % step !== 0)
    return { error: `Peso deve ser múltiplo de ${step} g.` };
  return { grams: effective };
}

/**
 * O peso real separado está dentro da tolerância do peso estimado?
 * Tolerância ausente/0 = qualquer diferença exige aprovação do cliente.
 */
export function withinWeightTolerance(
  estimatedGrams: number,
  actualGrams: number,
  tolerancePercent: number | null | undefined,
): boolean {
  if (actualGrams === estimatedGrams) return true;
  const tol = tolerancePercent ?? 0;
  if (tol <= 0 || estimatedGrams <= 0) return false;
  return Math.abs(actualGrams - estimatedGrams) <= (estimatedGrams * tol) / 100;
}

/** Variação pode ser vendida? Ativa e com estoque (null = não controlado). */
export function isVariantSellable(v: { status?: string | null; stock?: number | null }): boolean {
  return (v.status == null || v.status === "active") && (v.stock == null || v.stock > 0);
}
