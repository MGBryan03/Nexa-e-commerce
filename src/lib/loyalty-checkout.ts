/**
 * Base de fidelidade no checkout: subtotal menos o desconto promocional
 * de MERCADORIA. Desconto de frete não reduz a base, espelhando a RPC
 * `place_order_loyalty`; o servidor continua sendo a fonte final.
 */
export function loyaltyBaseCents(subtotalCents: number, merchandiseDiscountCents: number): number {
  return Math.max(
    0,
    Math.round(subtotalCents || 0) - Math.max(0, Math.round(merchandiseDiscountCents || 0)),
  );
}

export function loyaltyBaseBRL(subtotal: number, merchandiseDiscountCents: number): number {
  return loyaltyBaseCents(Math.round((subtotal || 0) * 100), merchandiseDiscountCents) / 100;
}

/** Fase 32: mensagens/erros de resgate (puro, sem server). */
export const LOYALTY_UNAVAILABLE_MESSAGE =
  "Pontos/recompensa indisponíveis: o resgate ainda não foi ativado nesta loja. Remova o resgate para concluir ou tente mais tarde.";
export const LOYALTY_INSUFFICIENT_MESSAGE =
  "Seu saldo de pontos não cobre este resgate. Ajuste os pontos/recompensa e tente novamente.";

/** RPC place_order_loyalty ainda não existe (migration Fase 32 não aplicada). */
export function isMissingLoyaltyMigrationError(
  error: { code?: string; message?: string } | null | undefined,
): boolean {
  if (!error) return false;
  const m = (error.message ?? "").toLowerCase();
  return (
    error.code === "PGRST202" ||
    error.code === "42883" ||
    m.includes("place_order_loyalty") ||
    (m.includes("could not find the function") && m.includes("loyalty"))
  );
}

/** Código loyalty_* vindo da RPC (exceção ou campo error), normalizado. */
export function loyaltyErrorCode(
  raw: string | null | undefined,
):
  | "loyalty_unavailable"
  | "loyalty_insufficient"
  | "loyalty_reward_unavailable"
  | "loyalty_invalid"
  | null {
  if (!raw) return null;
  const m = raw.toLowerCase();
  if (!m.includes("loyalty")) return null;
  if (m.includes("insufficient") || m.includes("insuficiente") || m.includes("balance"))
    return "loyalty_insufficient";
  if (m.includes("reward")) return "loyalty_reward_unavailable";
  if (
    m.includes("unavailable") ||
    m.includes("disabled") ||
    m.includes("not_enabled") ||
    m.includes("inactive")
  )
    return "loyalty_unavailable";
  return "loyalty_invalid";
}

export function loyaltyErrorMessage(code: string): string {
  switch (code) {
    case "loyalty_unavailable":
      return LOYALTY_UNAVAILABLE_MESSAGE;
    case "loyalty_insufficient":
      return LOYALTY_INSUFFICIENT_MESSAGE;
    case "loyalty_reward_unavailable":
      return "Esta recompensa não está mais disponível. Escolha outra ou finalize sem recompensa.";
    default:
      return "Não foi possível aplicar o resgate de pontos neste pedido. Confira saldo, mínimo e limite, ou finalize sem resgate.";
  }
}
