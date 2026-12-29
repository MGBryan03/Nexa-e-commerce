/** Indicador de carregamento acessível (anunciado por leitores de tela). */
export function Loading({
  label = "Carregando...",
  className = "",
}: {
  label?: string;
  className?: string;
}) {
  return (
    <p
      role="status"
      className={`flex items-center gap-2 text-sm text-muted-foreground ${className}`}
    >
      <span className="size-2 animate-pulse rounded-full bg-primary" aria-hidden />
      <span className="animate-pulse">{label}</span>
    </p>
  );
}
