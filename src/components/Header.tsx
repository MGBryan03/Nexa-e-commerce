import { useEffect, useRef, useState } from "react";
import { STORE_NAME, STORE_TAGLINE, formatWhatsappDisplay } from "@/config/store";
import { Link, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { checkIsAdmin } from "@/lib/admin.functions";
import { addSearchHistory } from "@/lib/search-history";
import { recordSearchTerm } from "@/lib/search.functions";
import {
  Heart,
  LayoutDashboard,
  ListChecks,
  MapPin,
  Menu,
  ShoppingCart,
  User,
  X,
} from "lucide-react";
import { Logo } from "./Logo";
import { SearchBox } from "./SearchBox";
import { useCart } from "@/lib/cart";
import { useCatalog, useDeliveryConfig } from "@/lib/catalog";
import { findZone } from "@/lib/delivery";
import {
  clearStoredCep,
  formatCep,
  isCompleteCep,
  readStoredCep,
  storeCep,
  subscribeStoredCep,
} from "@/lib/cep-storage";
import { formatBRL } from "@/data/products";
import { useAuth } from "@/lib/auth";
import { orderDepartments } from "@/lib/fase26-29-core";
import { usePublishedStorefront } from "@/lib/storefront-config";
import { ThemeToggle } from "./ThemeToggle";

export function Header({
  query,
  onQueryChange,
  onSubmit,
}: {
  query?: string;
  onQueryChange?: (v: string) => void;
  /** Submissão da busca na home (registra o termo e mostra resultados). */
  onSubmit?: (q: string) => void;
}) {
  const { config: storefront } = usePublishedStorefront();
  const navigate = useNavigate();
  const recordTerm = useServerFn(recordSearchTerm);
  const lastRecordedRef = useRef<{ term: string; at: number } | null>(null);
  // Fora da home (sem onQueryChange) o Header guarda o texto localmente e, ao
  // submeter, navega para a home já com a busca na URL.
  const [localQuery, setLocalQuery] = useState("");
  const searchValue = onQueryChange ? (query ?? "") : localQuery;
  const handleQueryChange = onQueryChange ?? setLocalQuery;
  const handleSearchSubmit = (q: string) => {
    if (onSubmit) onSubmit(q);
    else if (onQueryChange) onQueryChange(q);
    else if (q.trim()) {
      const term = q.trim();
      addSearchHistory(term);
      const now = Date.now();
      const last = lastRecordedRef.current;
      if (!last || last.term !== term.toLowerCase() || now - last.at >= 3000) {
        lastRecordedRef.current = { term: term.toLowerCase(), at: now };
        recordTerm({ data: { term } }).catch(() => {
          /* registro de popularidade é best-effort */
        });
      }
      void navigate({ to: "/", search: { q: term } as never });
    } else void navigate({ to: "/" });
  };
  const { count, setDrawerOpen } = useCart();
  const { categories: catalogCategories } = useCatalog();
  const categories = orderDepartments(catalogCategories, storefront);
  const { user } = useAuth();
  const checkAdmin = useServerFn(checkIsAdmin);
  const admin = useQuery({
    queryKey: ["admin", "role", user?.id],
    queryFn: () => checkAdmin(),
    enabled: !!user,
  });
  const firstName = (
    user?.user_metadata?.["full_name"] ??
    user?.user_metadata?.["name"] ??
    ""
  ).split(" ")[0];
  const [open, setOpen] = useState(false);
  const deliveryConfig = useDeliveryConfig();
  const [cep, setCep] = useState(() => formatCep(readStoredCep() ?? ""));
  useEffect(
    () =>
      subscribeStoredCep((stored) => {
        setCep((current) => {
          const next = formatCep(stored ?? "");
          return current === next ? current : next;
        });
      }),
    [],
  );
  const cepComplete = isCompleteCep(cep);
  const cepZone = cepComplete ? findZone(cep, deliveryConfig) : undefined;
  const cepStatus = !cep
    ? "Informe para ver a entrega"
    : !cepComplete
      ? "CEP incompleto"
      : cepZone
        ? `Entrega ${formatBRL(cepZone.feeOverride ?? deliveryConfig.fee)}`
        : "Fora da área de entrega";

  return (
    <header className="sticky top-0 z-50">
      {storefront.announcement && (
        <p className="bg-primary-dark px-4 py-2 text-center text-xs font-semibold text-primary-foreground">
          {storefront.announcement}
        </p>
      )}
      <div className="bg-ink text-ink-foreground">
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-4 px-4 py-1.5 text-xs">
          <p className="truncate">{STORE_TAGLINE}</p>
          <p className="hidden sm:block">Atendimento: {formatWhatsappDisplay()}</p>
        </div>
      </div>

      <div className="bg-primary text-primary-foreground">
        <div className="mx-auto flex max-w-7xl items-center gap-3 px-4 py-3">
          <button
            className="rounded-md p-3 hover:bg-primary-dark sm:p-2 lg:hidden"
            aria-label={open ? "Fechar menu" : "Abrir menu"}
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
          >
            {open ? <X className="size-5" /> : <Menu className="size-5" />}
          </button>

          <Logo className="h-8 sm:h-10" src={storefront.logoUrl} />

          <SearchBox
            value={searchValue}
            onChange={handleQueryChange}
            onSubmit={handleSearchSubmit}
            placeholder={`Buscar produtos — ${STORE_NAME}`}
            className="hidden flex-1 md:block"
            inputClassName="h-11 border border-transparent focus:border-ink"
          />

          <div className="ml-auto flex items-center gap-1">
            <label className="hidden items-center gap-2 rounded-full bg-primary-dark px-3 py-2 text-xs xl:flex">
              <MapPin className="size-4" />
              <span className="flex flex-col">
                <input
                  autoComplete="postal-code"
                  inputMode="numeric"
                  maxLength={9}
                  value={cep}
                  onChange={(e) => {
                    const next = formatCep(e.target.value);
                    setCep(next);
                    if (isCompleteCep(next)) storeCep(next);
                    else if (!next) clearStoredCep();
                  }}
                  placeholder="Informar CEP"
                  aria-label="Informar CEP para entrega"
                  aria-describedby="header-cep-status"
                  className="w-24 bg-transparent outline-none placeholder:text-primary-foreground/70"
                />
                <span id="header-cep-status" className="text-[10px] opacity-90" aria-live="polite">
                  {cepStatus}
                </span>
              </span>
            </label>
            <ThemeToggle />
            {admin.data?.isAdmin && (
              <Link
                to="/admin"
                className="flex items-center gap-1.5 rounded-md p-3 hover:bg-primary-dark sm:p-2"
                aria-label="Painel administrativo"
              >
                <LayoutDashboard className="size-5" />
                <span className="hidden text-xs font-semibold lg:inline">Painel</span>
              </Link>
            )}
            <Link
              to="/favoritos"
              className="flex items-center gap-1.5 rounded-md p-3 hover:bg-primary-dark sm:p-2"
              aria-label="Meus favoritos"
            >
              <Heart className="size-5" />
              <span className="hidden text-xs font-semibold lg:inline">Favoritos</span>
            </Link>
            <Link
              to="/listas"
              className="flex items-center gap-1.5 rounded-md p-3 hover:bg-primary-dark sm:p-2"
              aria-label="Minhas listas"
            >
              <ListChecks className="size-5" />
              <span className="hidden text-xs font-semibold lg:inline">Listas</span>
            </Link>
            <Link
              to="/conta"
              className="flex items-center gap-1.5 rounded-md p-3 hover:bg-primary-dark sm:p-2"
              aria-label={user ? `Minha conta (${user.email})` : "Entrar na minha conta"}
            >
              <User className="size-5" />
              <span className="hidden max-w-24 truncate text-xs font-semibold lg:inline">
                {user ? (firstName ? `Olá, ${firstName}` : "Minha conta") : "Entrar"}
              </span>
            </Link>
            <button
              type="button"
              onClick={() => setDrawerOpen(true)}
              className="relative rounded-md p-3 hover:bg-primary-dark sm:p-2"
              aria-label={`Abrir carrinho (${count} itens)`}
            >
              <ShoppingCart className="size-5" />
              {count > 0 && (
                <span
                  key={count}
                  className="animate-mm-pop absolute -right-0.5 -top-0.5 grid size-5 place-items-center rounded-full bg-ink text-[10px] font-bold text-ink-foreground"
                >
                  {count}
                </span>
              )}
            </button>
          </div>
        </div>

        <div className="px-4 pb-3 md:hidden" data-mobile-search>
          <SearchBox
            value={searchValue}
            onChange={handleQueryChange}
            onSubmit={handleSearchSubmit}
            placeholder="Buscar produtos"
            inputClassName="h-10"
          />
        </div>
      </div>

      <nav
        aria-label="Departamentos e atalhos"
        className="hidden bg-ink text-ink-foreground lg:block"
      >
        <div className="mx-auto flex max-w-7xl items-center gap-1 overflow-x-auto px-4">
          <span className="mr-2 flex items-center gap-2 py-2.5 text-sm font-semibold">
            <Menu className="size-4" /> Departamentos
          </span>
          <Link
            to="/receitas"
            className="whitespace-nowrap rounded-md px-3 py-2.5 text-sm font-semibold text-ink-foreground transition-colors hover:bg-primary hover:text-primary-foreground"
          >
            Receitas
          </Link>
          <Link
            to="/assistente"
            className="whitespace-nowrap rounded-md px-3 py-2.5 text-sm font-semibold text-ink-foreground transition-colors hover:bg-primary hover:text-primary-foreground"
          >
            Assistente
          </Link>
          <Link
            to="/favoritos"
            className="whitespace-nowrap rounded-md px-3 py-2.5 text-sm font-semibold text-ink-foreground transition-colors hover:bg-primary hover:text-primary-foreground"
          >
            Favoritos
          </Link>
          <Link
            to="/listas"
            className="whitespace-nowrap rounded-md px-3 py-2.5 text-sm font-semibold text-ink-foreground transition-colors hover:bg-primary hover:text-primary-foreground"
          >
            Minhas listas
          </Link>
          <Link
            to="/ofertas"
            className="whitespace-nowrap rounded-md px-3 py-2.5 text-sm font-semibold text-ink-foreground transition-colors hover:bg-primary hover:text-primary-foreground"
          >
            Ofertas
          </Link>
          {storefront.menuLinks.map((link) => (
            <a
              key={`${link.label}-${link.href}`}
              href={link.href}
              className="whitespace-nowrap rounded-md px-3 py-2.5 text-sm font-semibold text-ink-foreground transition-colors hover:bg-primary hover:text-primary-foreground"
            >
              {link.label}
            </a>
          ))}
          {categories.map((c) => (
            <Link
              key={c.slug}
              to="/categoria/$slug"
              params={{ slug: c.slug }}
              className="whitespace-nowrap rounded-md px-3 py-2.5 text-sm text-ink-foreground/85 transition-colors hover:bg-primary hover:text-primary-foreground"
            >
              {c.name}
            </Link>
          ))}
        </div>
      </nav>

      {open && (
        <nav aria-label="Menu" className="border-b border-border bg-card lg:hidden">
          <div className="grid grid-cols-2 gap-1 p-3">
            {categories.map((c) => (
              <Link
                key={c.slug}
                to="/categoria/$slug"
                params={{ slug: c.slug }}
                onClick={() => setOpen(false)}
                className="flex min-h-11 items-center rounded-md px-3 py-3 text-sm font-medium text-foreground hover:bg-accent hover:text-accent-foreground"
              >
                <span aria-hidden className="mr-1">
                  {c.emoji}
                </span>{" "}
                {c.name}
              </Link>
            ))}
            <Link
              to="/ofertas"
              onClick={() => setOpen(false)}
              className="flex min-h-11 items-center rounded-md px-3 py-3 text-sm font-medium"
            >
              Ofertas
            </Link>
            <Link
              to="/receitas"
              onClick={() => setOpen(false)}
              className="rounded-md px-3 py-3 text-sm font-medium"
            >
              🍳 Receitas
            </Link>
            <Link
              to="/assistente"
              onClick={() => setOpen(false)}
              className="rounded-md px-3 py-3 text-sm font-medium"
            >
              Assistente de compras
            </Link>
            <Link
              to="/minha-despensa"
              onClick={() => setOpen(false)}
              className="rounded-md px-3 py-3 text-sm font-medium"
            >
              Minha Despensa
            </Link>
            <Link
              to="/favoritos"
              onClick={() => setOpen(false)}
              className="rounded-md px-3 py-3 text-sm font-medium"
            >
              Favoritos
            </Link>
            <Link
              to="/listas"
              onClick={() => setOpen(false)}
              className="rounded-md px-3 py-3 text-sm font-medium"
            >
              Minhas listas
            </Link>
            <Link
              to="/sobre"
              onClick={() => setOpen(false)}
              className="rounded-md px-3 py-3 text-sm font-medium"
            >
              Sobre nós
            </Link>
            <Link
              to="/conta"
              onClick={() => setOpen(false)}
              className="rounded-md px-3 py-3 text-sm font-medium"
            >
              Minha conta
            </Link>
          </div>
        </nav>
      )}
    </header>
  );
}
