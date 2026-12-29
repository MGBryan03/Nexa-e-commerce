/**
 * REGRAS COMERCIAIS — espelho/fallback de fidelidade e recorrência.
 * Nenhum componente deve ter percentuais ou valores próprios: tudo vem daqui
 * ou, depois da migration 0023 (Fase 32), de `loyalty_settings` no banco,
 * que é a fonte oficial (admin edita sem deploy). Estes valores são o seed
 * confirmado e o fallback honesto enquanto a migration não é aplicada.
 *
 * Valores confirmados pela loja em 01/11/2026.
 */
export const LOYALTY = {
  /** Pontos ganhos por R$ 1,00 de (subtotal - desconto) de pedido confirmado. */
  pointsPerReal: 1,
  /** Quantos pontos equivalem a R$ 1,00 no resgate direto. */
  pointsPerRealRedeemed: 20,
  /** Saldo mínimo para o resgate direto (recompensa tem custo próprio). */
  minRedeemPoints: 500,
  /** Resgate direto limitado a esta fração de (subtotal - desconto promo). */
  maxRedeemShareOfOrder: 0.2,
  /** Pontos expiram após N meses da confirmação. */
  expirationMonths: 12,
  /**
   * Resgate real como desconto no pedido, validado e debitado no servidor
   * (`place_order_loyalty`, Fase 32). Ligado: o servidor é quem manda —
   * `loyalty_settings.redemption_enabled` pode desligar sem deploy.
   */
  redemptionEnabled: true,
} as const;

export const RECURRENCE = {
  /** Frequências preset (dias). Precisa bater com a regra do banco. */
  frequencies: [7, 15, 30] as const,
  /** Tipos de frequência da Fase 32; custom aceita intervalo livre. */
  frequencyTypes: ["weekly", "biweekly", "monthly", "custom"] as const,
  /** Intervalo customizado permitido (dias), igual ao CHECK do banco. */
  minIntervalDays: 1,
  maxIntervalDays: 90,
  /** Desconto para compra recorrente (ex.: 0.05 = 5%). null = sem regra comercial → não exibe desconto. */
  discount: null as number | null,
  /** Primeira compra: a partir de amanhã, no máximo em N dias. */
  minDaysAhead: 1,
  maxDaysAhead: 60,
  maxQuantity: 99,
} as const;
