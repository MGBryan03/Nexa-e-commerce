import { Archive, Check } from "lucide-react";
import { usePantry } from "@/lib/pantry";
import type { PantrySource } from "@/lib/pantry-core";

/** Botão "Salvar na despensa" usado no catálogo, receitas e recorrências. */
export function PantryButton({
  productId,
  qty = 1,
  source,
  className = "",
}: {
  productId: string;
  qty?: number;
  source: PantrySource;
  className?: string;
}) {
  const { has, addMany, loading } = usePantry();
  const saved = has(productId);
  return (
    <button
      type="button"
      disabled={loading}
      onClick={() => addMany([{ productId, qty }], source)}
      aria-label={saved ? "Já está na Minha Despensa" : "Salvar na Minha Despensa"}
      className={`inline-flex items-center justify-center gap-1 text-xs font-medium text-muted-foreground hover:text-primary disabled:opacity-50 ${className}`}
    >
      {saved ? <Check className="size-3.5" /> : <Archive className="size-3.5" />}
      {saved ? "Na despensa" : "Salvar na despensa"}
    </button>
  );
}
