import { Link } from "@tanstack/react-router";
import { STORE_CONTACT, STORE_NAME, STORE_TAGLINE, formatWhatsappDisplay } from "@/config/store";
import { Clock, Mail, MapPin, MessageCircle, Phone } from "lucide-react";
import { Logo } from "./Logo";
import { usePublishedStorefront } from "@/lib/storefront-config";

export function Footer() {
  const { config: storefront } = usePublishedStorefront();
  return (
    <footer className="mt-16 bg-ink text-ink-foreground">
      <div className="mx-auto grid max-w-7xl gap-10 px-4 py-12 sm:grid-cols-2 lg:grid-cols-4">
        <div className="space-y-4">
          <Logo className="h-10" src={storefront.logoUrl} />
          <p className="text-sm text-ink-foreground/70">
            {storefront.footerText || `${STORE_NAME} — ${STORE_TAGLINE}`}
          </p>
          {storefront.footerLinks.length > 0 && (
            <ul className="space-y-1 text-sm text-ink-foreground/75">
              {storefront.footerLinks.map((link) => (
                <li key={`${link.label}-${link.href}`}>
                  <a href={link.href} className="hover:text-primary">
                    {link.label}
                  </a>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="space-y-3 text-sm">
          <h2 className="text-base font-semibold">Atendimento</h2>
          <p className="flex items-center gap-2 text-ink-foreground/75">
            <MessageCircle className="size-4 text-primary" /> WhatsApp: {formatWhatsappDisplay()}
          </p>
          {STORE_CONTACT.phone && (
            <p className="flex items-center gap-2 text-ink-foreground/75">
              <Phone className="size-4 text-primary" /> Telefone: {STORE_CONTACT.phone}
            </p>
          )}
          {STORE_CONTACT.email && (
            <p className="flex items-center gap-2 text-ink-foreground/75">
              <Mail className="size-4 text-primary" /> {STORE_CONTACT.email}
            </p>
          )}
          {STORE_CONTACT.hours && (
            <p className="flex items-center gap-2 text-ink-foreground/75">
              <Clock className="size-4 text-primary" /> {STORE_CONTACT.hours}
            </p>
          )}
          {STORE_CONTACT.address && (
            <p className="flex items-center gap-2 text-ink-foreground/75">
              <MapPin className="size-4 text-primary" /> {STORE_CONTACT.address}
            </p>
          )}
        </div>

        <div className="space-y-3 text-sm">
          <h2 className="text-base font-semibold">Institucional</h2>
          <ul className="space-y-2 text-ink-foreground/75">
            <li>
              <Link to="/sobre" className="hover:text-primary">
                Sobre nós
              </Link>
            </li>
            <li>
              <Link to="/sobre" hash="como-comprar" className="hover:text-primary">
                Como comprar
              </Link>
            </li>
            <li>
              <Link to="/sobre" hash="pagamento" className="hover:text-primary">
                Formas de pagamento
              </Link>
            </li>
            <li>
              <Link to="/conta" className="hover:text-primary">
                Minha conta
              </Link>
            </li>
            <li>
              <Link to="/ofertas" className="hover:text-primary">
                Ofertas
              </Link>
            </li>
            <li>
              <Link to="/receitas" className="hover:text-primary">
                Receitas
              </Link>
            </li>
          </ul>
        </div>

        <div className="space-y-3 text-sm">
          <h2 className="text-base font-semibold">Ajuda</h2>
          <ul className="space-y-2 text-ink-foreground/75">
            <li>
              <Link to="/sobre" hash="privacidade" className="hover:text-primary">
                Política de privacidade
              </Link>
            </li>
            <li>
              <Link to="/sobre" hash="termos" className="hover:text-primary">
                Termos de uso
              </Link>
            </li>
            <li>
              <Link to="/carrinho" className="hover:text-primary">
                Meu carrinho
              </Link>
            </li>
          </ul>
        </div>
      </div>

      <div className="border-t border-ink-foreground/10">
        <p className="mx-auto max-w-7xl px-4 py-5 text-center text-xs text-ink-foreground/75">
          © {STORE_NAME} — Todos os direitos reservados.
        </p>
      </div>
    </footer>
  );
}
