import { Plus } from "lucide-react";
import { toast } from "sonner";
import { ProductImage } from "@/components/ProductImage";
import { formatBRL, type Product } from "@/data/products";
import { getSaleMode, getWeightConfig } from "@/lib/product-sale";
import { useCart } from "@/lib/cart";

export function Complements({
  items,
  title = "Complete sua compra",
}: {
  items: Product[];
  title?: string;
}) {
  const { add } = useCart();
  if (items.length === 0) return null;
  return (
    <div>
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs font-semibold text-foreground">{title}</p>
        {items.length > 1 && (
          <button
            type="button"
            onClick={() => {
              const added = items.filter((item) => add(item, { silent: true }) > 0).length;
              if (added > 0) toast.success(`${added} produto(s) adicionados ao carrinho.`);
              else toast.error("Nenhum item pôde ser adicionado agora.");
            }}
            className="text-xs font-semibold text-primary hover:underline"
          >
            Adicionar todos
          </button>
        )}
      </div>
      <ul className="mt-2 space-y-1.5">
        {items.map((p) => (
          <li key={p.id} className="flex items-center gap-2 rounded-lg bg-muted/60 p-1.5">
            <span className="size-10 shrink-0 overflow-hidden rounded-md" aria-hidden>
              <ProductImage product={p} compact />
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-xs font-medium text-foreground">{p.name}</p>
              <p className="text-xs font-bold text-primary">
                {getSaleMode(p) === "weight"
                  ? `${formatBRL(getWeightConfig(p).pricePerKg)}/kg`
                  : formatBRL(p.price)}
              </p>
            </div>
            <button
              type="button"
              onClick={() => add(p)}
              aria-label={`Adicionar ${p.name}`}
              className="grid size-7 place-items-center rounded-md bg-primary text-primary-foreground hover:bg-primary-dark"
            >
              <Plus className="size-4" />
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
