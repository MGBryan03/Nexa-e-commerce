/**
 * REGRAS COMERCIAIS — fonte única para fidelidade e recorrência.
 * Nenhum componente deve ter percentuais ou valores próprios: tudo vem daqui.
 *
 * Valores confirmados pela loja em 01/11/2026.
 */
export const LOYALTY = {
  /** Pontos ganhos por R$ 1,00 do subtotal de um pedido CONFIRMADO (frete não conta). */
  pointsPerReal: 1,
  /** Quantos pontos equivalem a R$ 1,00 no resgate. */
  pointsPerRealRedeemed: 20,
  /** Saldo mínimo para resgatar. */
  minRedeemPoints: 500,
  /** Resgate limitado a esta fração do subtotal do pedido. */
  maxRedeemShareOfOrder: 0.2,
  /** Pontos expiram após N meses. */
  expirationMonths: 12,
  /**
   * Resgate real como desconto no pedido. Fica DESLIGADO até os pedidos serem
   * confirmados e os pontos creditados pelo servidor.
   */
  redemptionEnabled: false,
} as const;

export const RECURRENCE = {
  /** Frequências permitidas (dias). Precisa bater com a regra do banco. */
  frequencies: [7, 15, 30] as const,
  /** Desconto para compra recorrente (ex.: 0.05 = 5%). null = sem regra comercial → não exibe desconto. */
  discount: null as number | null,
  /** Primeira compra: a partir de amanhã, no máximo em N dias. */
  minDaysAhead: 1,
  maxDaysAhead: 60,
  maxQuantity: 99,
} as const;
