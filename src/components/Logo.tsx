import { Link } from "@tanstack/react-router";
import logo from "@/assets/logo-mercado-matos.png";

export function Logo({ className = "h-9 sm:h-11" }: { className?: string }) {
  return (
    <Link to="/" aria-label="Mercado Matos — página inicial" className="inline-flex shrink-0">
      <img
        src={logo}
        alt="Logo Mercado Matos"
        width={1024}
        height={1024}
        className={`${className} w-auto rounded-md object-cover`}
        style={{ aspectRatio: "1024 / 460", objectPosition: "center" }}
      />
    </Link>
  );
}
