/**
 * Pagamento presencial do checkout.
 *
 * A fonte da verdade é `payment_methods_config` no banco: o checkout só
 * oferece métodos presenciais habilitados e `placeOrder` relê a mesma
 * configuração no servidor antes de criar o pedido. Métodos online nunca
 * entram aqui enquanto não houver provedor homologado.
 */

export const PRESENCIAL_PAYMENT_METHOD_IDS = ["pix", "card_on_delivery", "cash"] as const;
export type PresencialPaymentMethodId = (typeof PRESENCIAL_PAYMENT_METHOD_IDS)[number];

export interface PaymentMethodConfigRow {
  store_id?: string | null | undefined;
  method: string;
  channel: string;
  label: string;
  enabled: boolean;
  sort_order?: number | null | undefined;
}

export interface CheckoutPaymentMethod {
  id: PresencialPaymentMethodId;
  label: string;
  sortOrder: number;
}

export function isPresencialPaymentMethodId(value: unknown): value is PresencialPaymentMethodId {
  return (
    typeof value === "string" &&
    (PRESENCIAL_PAYMENT_METHOD_IDS as readonly string[]).includes(value)
  );
}

/**
 * Linhas aplicáveis à loja única: configuração global (`store_id` nulo).
 * Se um dia houver linhas da loja informada, elas vencem as globais por
 * método; sem loja informada, linhas de outra loja nunca são usadas.
 */
export function applicablePaymentMethodRows(
  rows: readonly PaymentMethodConfigRow[],
  storeId?: string | null,
): PaymentMethodConfigRow[] {
  const byMethod = new Map<string, PaymentMethodConfigRow>();
  for (const row of rows) {
    if (row.store_id == null) byMethod.set(row.method, row);
  }
  if (storeId) {
    for (const row of rows) {
      if (row.store_id === storeId) byMethod.set(row.method, row);
    }
  }
  return [...byMethod.values()];
}

export function enabledPresencialPaymentMethods(
  rows: readonly PaymentMethodConfigRow[],
  storeId?: string | null,
): CheckoutPaymentMethod[] {
  return applicablePaymentMethodRows(rows, storeId)
    .filter(
      (row): row is PaymentMethodConfigRow & { method: PresencialPaymentMethodId } =>
        row.channel === "presencial" && row.enabled && isPresencialPaymentMethodId(row.method),
    )
    .map((row) => ({
      id: row.method,
      label: row.label.trim(),
      sortOrder: row.sort_order ?? 0,
    }))
    .sort((a, b) => a.sortOrder - b.sortOrder || a.label.localeCompare(b.label, "pt-BR"));
}

export type PresencialPaymentValidation =
  | { ok: true; method: PresencialPaymentMethodId | null }
  | { ok: false; error: "payment_method_unavailable"; message: string };

/**
 * `null` continua significando "combinar com a loja na confirmação".
 * Método escolhido precisa estar habilitado na configuração atual.
 */
export function validatePresencialPaymentMethod(
  method: string | null | undefined,
  rows: readonly PaymentMethodConfigRow[],
  storeId?: string | null,
): PresencialPaymentValidation {
  if (method == null) return { ok: true, method: null };
  const enabled = enabledPresencialPaymentMethods(rows, storeId);
  if (isPresencialPaymentMethodId(method) && enabled.some((item) => item.id === method)) {
    return { ok: true, method };
  }
  return {
    ok: false,
    error: "payment_method_unavailable",
    message:
      enabled.length > 0
        ? "Esta forma de pagamento não está disponível no momento. Escolha outra opção de pagamento na entrega/retirada."
        : "Nenhuma forma de pagamento presencial está habilitada no momento. Fale com a loja para concluir o pedido.",
  };
}
