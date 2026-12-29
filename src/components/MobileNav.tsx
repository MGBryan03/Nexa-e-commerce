import { Link } from "@tanstack/react-router";
import { ClipboardList, Heart, Home, ListChecks, ShoppingCart, User } from "lucide-react";
import { useCart } from "@/lib/cart";

/** Navegação inferior só no celular: início, favoritos, listas, assistente, carrinho e conta. (Departamentos/busca ficam no cabeçalho.) */
export function MobileNav() {
  const { count, setDrawerOpen } = useCart();
  const item =
    "flex min-h-14 flex-1 flex-col items-center justify-center gap-0.5 text-[11px] font-medium text-muted-foreground hover:text-primary focus-visible:text-primary";
  return (
    <>
      <div aria-hidden className="h-16 md:hidden" />
      <nav
        aria-label="Navegação principal"
        className="fixed inset-x-0 bottom-0 z-40 flex border-t border-border bg-card pb-[env(safe-area-inset-bottom)] md:hidden"
      >
        <Link
          to="/"
          className={item}
          activeProps={{ className: "text-primary" }}
          activeOptions={{ exact: true, includeHash: false }}
        >
          <Home className="size-5" aria-hidden /> Início
        </Link>
        <Link to="/favoritos" className={item} activeProps={{ className: "text-primary" }}>
          <Heart className="size-5" aria-hidden /> Favoritos
        </Link>
        <Link to="/listas" className={item} activeProps={{ className: "text-primary" }}>
          <ListChecks className="size-5" aria-hidden /> Listas
        </Link>
        <Link to="/assistente" className={item} activeProps={{ className: "text-primary" }}>
          <ClipboardList className="size-5" aria-hidden /> Assistente
        </Link>
        <button
          type="button"
          onClick={() => setDrawerOpen(true)}
          className={`${item} relative`}
          aria-label={`Carrinho, ${count} ${count === 1 ? "item" : "itens"}`}
        >
          <ShoppingCart className="size-5" aria-hidden />
          {count > 0 && (
            <span className="absolute right-1/2 top-1.5 translate-x-4 rounded-full bg-primary px-1.5 text-[10px] font-bold text-primary-foreground">
              {count}
            </span>
          )}
          Carrinho
        </button>
        <Link to="/conta" className={item} activeProps={{ className: "text-primary" }}>
          <User className="size-5" aria-hidden /> Conta
        </Link>
      </nav>
    </>
  );
}
