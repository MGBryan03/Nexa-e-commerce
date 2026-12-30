import { Link } from "@tanstack/react-router";
import { STORE_LOGO_TEXT, STORE_LOGO_URL, STORE_NAME, STORE_TAGLINE } from "@/config/store";
import logoMercadoMatos from "@/assets/logo-mercado-matos.png";

/**
 * Logo oficial do Mercado Matos (vermelha, com carrinho). Uma URL de
 * ambiente só substitui numa futura cópia do código para outro mercado.
 */
export function Logo({
  className = "h-9 sm:h-11",
  src,
}: {
  className?: string;
  /** Logo publicada no editor visual; ausente = logo oficial Matos. */
  src?: string | null;
}) {
  const text = STORE_LOGO_TEXT || STORE_NAME;
  return (
    <Link
      to="/"
      aria-label={`${STORE_NAME} — página inicial`}
      className="inline-flex shrink-0 items-center"
    >
      {src || STORE_LOGO_URL || !STORE_LOGO_TEXT ? (
        <img
          src={src || STORE_LOGO_URL || logoMercadoMatos}
          alt={`Logo ${STORE_NAME}`}
          className={`${className} aspect-[3/1] w-auto max-w-44 rounded-md object-cover object-center`}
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
