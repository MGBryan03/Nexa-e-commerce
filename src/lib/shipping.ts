/** Frete — usa a configuração de entrega (do banco) via `src/lib/delivery.ts`. */
import { DEFAULT_DELIVERY, deliveryFee, type DeliveryConfig } from "./delivery";

export function calcDelivery(
  subtotal: number,
  cfg: DeliveryConfig = DEFAULT_DELIVERY,
  cep?: string,
) {
  return deliveryFee(subtotal, cfg, cep);
}

export function freeShippingProgress(subtotal: number, cfg: DeliveryConfig = DEFAULT_DELIVERY) {
  const t = cfg.freeThreshold;
  if (t == null) return { remaining: 0, unlocked: false, percent: 0, enabled: false };
  return {
    remaining: Math.max(0, t - subtotal),
    unlocked: subtotal >= t,
    percent: t === 0 ? 100 : Math.min(100, (subtotal / t) * 100),
    enabled: true,
  };
}
