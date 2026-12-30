import { Link } from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";
import type { Crumb } from "@/lib/seo";

/**
 * Trilha de navegação visível (Fase 37): landmark `nav` rotulado, lista
 * ordenada e `aria-current="page"` no item atual. O JSON-LD equivalente
 * vem de `breadcrumbJsonLd` no head da rota.
 */
export function Breadcrumbs({ crumbs }: { crumbs: Crumb[] }) {
  if (crumbs.length < 2) return null;
  return (
    <nav aria-label="Você está aqui" className="mx-auto max-w-7xl px-4 pt-4">
      <ol className="flex flex-wrap items-center gap-1 text-sm text-muted-foreground">
        {crumbs.map((c, i) => {
          const last = i === crumbs.length - 1;
          return (
            <li key={`${c.name}-${i}`} className="flex items-center gap-1">
              {i > 0 && <ChevronRight className="size-4 shrink-0" aria-hidden />}
              {c.path && !last ? (
                <Link to={c.path as never} className="font-medium text-primary hover:underline">
                  {c.name}
                </Link>
              ) : (
                <span
                  aria-current={last ? "page" : undefined}
                  className={last ? "font-semibold text-foreground" : undefined}
                >
                  {c.name}
                </span>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
