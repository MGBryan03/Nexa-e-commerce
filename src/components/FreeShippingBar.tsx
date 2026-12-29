import { useEffect, useRef, useState } from "react";
import { PartyPopper, Truck } from "lucide-react";
import { formatBRL } from "@/data/products";
import { freeShippingProgress } from "@/lib/shipping";
import { useDeliveryConfig } from "@/lib/catalog";

export function FreeShippingBar({ subtotal }: { subtotal: number }) {
  const { remaining, unlocked, percent, enabled } = freeShippingProgress(
    subtotal,
    useDeliveryConfig(),
  );
  const prev = useRef(unlocked);
  const [celebrate, setCelebrate] = useState(false);

  useEffect(() => {
    if (unlocked && !prev.current) {
      setCelebrate(true);
      const t = window.setTimeout(() => setCelebrate(false), 1200);
      prev.current = unlocked;
      return () => window.clearTimeout(t);
    }
    prev.current = unlocked;
    return undefined;
  }, [unlocked]);

  if (subtotal === 0 || !enabled) return null;

  return (
    <div
      className={`rounded-xl border border-border bg-accent/50 p-3 ${celebrate ? "animate-mm-celebrate" : ""}`}
      aria-live="polite"
    >
      <p className="flex items-center gap-2 text-sm font-medium text-foreground">
        {unlocked ? (
          <>
            <PartyPopper className="size-4 text-primary" /> Parabéns! Você desbloqueou o frete
            grátis!
          </>
        ) : (
          <>
            <Truck className="size-4 text-primary" /> Faltam {formatBRL(remaining)} para ganhar
            frete grátis!
          </>
        )}
      </p>
      <div
        className="mt-2 h-2 overflow-hidden rounded-full bg-muted"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(percent)}
        aria-label="Progresso para frete grátis"
      >
        <div
          className="h-full rounded-full bg-primary transition-[width] duration-500 ease-out motion-reduce:transition-none"
          style={{ width: `${percent}%` }}
        />
      </div>
    </div>
  );
}
