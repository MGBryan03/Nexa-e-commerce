import { Link } from "@tanstack/react-router";
import { STORE_LOGO_TEXT, STORE_LOGO_URL, STORE_NAME, STORE_TAGLINE } from "@/config/store";

/**
 * Logo white-label: imagem da loja quando VITE_STORE_LOGO_URL está definido;
 * senão, logo textual com a inicial e o nome configurado (sem marca fixa).
 * A cor do texto herda do fundo (cabeçalho/rodapé).
 */
export function Logo({ className = "h-9 sm:h-11" }: { className?: string }) {
  const text = STORE_LOGO_TEXT || STORE_NAME;
  return (
    <Link
      to="/"
      aria-label={`${STORE_NAME} — página inicial`}
      className="inline-flex shrink-0 items-center"
    >
      {STORE_LOGO_URL ? (
        <img
          src={STORE_LOGO_URL}
          alt={`Logo ${STORE_NAME}`}
          className={`${className} w-auto max-w-44 rounded-md object-contain`}
        />
      ) : (
        <span className={`${className} inline-flex items-center gap-2`}>
          <span
            aria-hidden
            className="grid aspect-square h-full max-h-11 min-h-8 place-items-center rounded-lg bg-background px-1 text-lg font-extrabold text-primary shadow-sm"
          >
            {text.trim().charAt(0).toUpperCase() || "N"}
          </span>
          <span className="flex min-w-0 flex-col leading-tight">
            <span className="truncate text-base font-extrabold tracking-tight sm:text-lg">
              {text}
            </span>
            <span className="hidden max-w-44 truncate text-[10px] font-medium opacity-80 sm:block">
              {STORE_TAGLINE}
            </span>
          </span>
        </span>
      )}
    </Link>
  );
}
