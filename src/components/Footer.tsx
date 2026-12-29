import { Link } from "@tanstack/react-router";
import { Clock, MapPin, MessageCircle, Phone } from "lucide-react";
import { Logo } from "./Logo";

export function Footer() {
  return (
    <footer className="mt-16 bg-ink text-ink-foreground">
      <div className="mx-auto grid max-w-7xl gap-10 px-4 py-12 sm:grid-cols-2 lg:grid-cols-4">
        <div className="space-y-4">
          <Logo className="h-10" />
          <p className="text-sm text-ink-foreground/70">
            Mercado Matos — suas compras de forma rápida e prática, com o preço justo do bairro.
          </p>
        </div>

        <div className="space-y-3 text-sm">
          <h3 className="text-base font-semibold">Atendimento</h3>
          <p className="flex items-center gap-2 text-ink-foreground/75">
            <MessageCircle className="size-4 text-primary" /> WhatsApp: (11) 9 7171-4178
          </p>
          <p className="flex items-center gap-2 text-ink-foreground/75">
            <Phone className="size-4 text-primary" /> Telefone: (11){"\u00a0"} 4554-3386
          </p>
          <p className="flex items-center gap-2 text-ink-foreground/75">
            <Clock className="size-4 text-primary" /> Seg a Sáb 6h–20h · Dom 7h–15h
          </p>
          <p className="flex items-center gap-2 text-ink-foreground/75">
            <MapPin className="size-4 text-primary" /> Nossas lojas
          </p>
        </div>

        <div className="space-y-3 text-sm">
          <h3 className="text-base font-semibold">Institucional</h3>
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
          </ul>
        </div>

        <div className="space-y-3 text-sm">
          <h3 className="text-base font-semibold">Ajuda</h3>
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
        <p className="mx-auto max-w-7xl px-4 py-5 text-center text-xs text-ink-foreground/60">
          © Mercado Matos — Todos os direitos reservados.
        </p>
      </div>
    </footer>
  );
}
