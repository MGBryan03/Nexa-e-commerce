import { Component, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle, RotateCw } from "lucide-react";
import { reportLovableError } from "@/lib/lovable-error-reporting";

type Props = {
  /** Área da loja (catalogo, carrinho, checkout, receitas, despensa, conta…). Vai para o log. */
  area: string;
  /** Nome amigável mostrado ao cliente, ex.: "o carrinho". */
  label: string;
  children: ReactNode;
  compact?: boolean;
};

type State = { error: Error | null; attempt: number };

/**
 * Isola falhas de uma parte da tela: se ela quebrar, só ela mostra o aviso e o resto
 * da loja continua funcionando. O log leva só a área e a mensagem técnica (sem dados do cliente).
 */
export class SectionBoundary extends Component<Props, State> {
  override state: State = { error: null, attempt: 0 };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`[falha isolada] ${this.props.area}:`, error.message);
    reportLovableError(error, {
      boundary: `section_${this.props.area}`,
      componentStack: info.componentStack?.slice(0, 2000),
    });
  }

  retry = () => this.setState((s) => ({ error: null, attempt: s.attempt + 1 }));

  override render() {
    if (!this.state.error) {
      // A chave muda a cada nova tentativa, recriando a parte do zero.
      return <SectionKey key={this.state.attempt}>{this.props.children}</SectionKey>;
    }
    return (
      <div
        role="alert"
        className={`rounded-xl border border-border bg-card text-center ${this.props.compact ? "p-4" : "p-6"}`}
      >
        <AlertTriangle className="mx-auto size-6 text-primary" aria-hidden />
        <p className="mt-2 font-semibold text-foreground">
          Não foi possível mostrar {this.props.label} agora.
        </p>
        <p className="mt-1 text-sm text-muted-foreground">
          O restante da loja continua funcionando normalmente.
        </p>
        <button
          type="button"
          onClick={this.retry}
          className="mt-3 inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground hover:bg-primary-dark"
        >
          <RotateCw className="size-4" /> Tentar novamente
        </button>
      </div>
    );
  }
}

function SectionKey({ children }: { children: ReactNode }) {
  return <>{children}</>;
}
