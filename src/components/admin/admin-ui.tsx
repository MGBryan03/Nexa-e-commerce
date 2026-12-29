/**
 * Primitivas compartilhadas do admin (Fase 28).
 *
 * Mesmos tokens/classes dos painéis (`border-border`, `bg-card`,
 * `text-muted-foreground`, `bg-primary`), responsivas e acessíveis:
 * foco visível, `aria-current`/`aria-live`, alvo de toque ≥ 36px e
 * confirmação destrutiva com foco inicial em Cancelar (nunca no botão
 * que apaga) — Enter/Espaço por reflexo não confirma nada.
 */
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, ChevronLeft, ChevronRight, Inbox, X } from "lucide-react";

import { cn } from "@/lib/utils";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

const btnPrimary =
  "inline-flex min-h-9 items-center justify-center gap-1.5 rounded-md bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-50";
const btnGhost =
  "inline-flex min-h-9 items-center justify-center gap-1 rounded-md border border-border px-3 py-1.5 text-sm transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-50";
const btnDestructive =
  "inline-flex min-h-9 items-center justify-center gap-1.5 rounded-md bg-destructive px-4 py-2 text-sm font-semibold text-destructive-foreground transition-colors hover:bg-destructive/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-50";

// ---------------------------------------------------------------------------
// AdminCard
// ---------------------------------------------------------------------------

export interface AdminCardProps {
  title?: ReactNode;
  description?: ReactNode;
  /** Ações no canto do cabeçalho (botões, exportar…). */
  actions?: ReactNode;
  className?: string;
  children: ReactNode;
}

export function AdminCard({ title, description, actions, className, children }: AdminCardProps) {
  return (
    <section className={cn("rounded-xl border border-border bg-card p-4", className)}>
      {(title || actions) && (
        <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            {title && <h2 className="text-base font-semibold">{title}</h2>}
            {description && <p className="mt-0.5 text-sm text-muted-foreground">{description}</p>}
          </div>
          {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Estados: vazio, erro, carregando
// ---------------------------------------------------------------------------

export interface AdminEmptyProps {
  title?: string;
  description?: ReactNode;
  action?: ReactNode;
  icon?: ReactNode;
  className?: string;
}

export function AdminEmpty({
  title = "Nada por aqui",
  description,
  action,
  icon,
  className,
}: AdminEmptyProps) {
  return (
    <div
      className={cn(
        "flex flex-col items-center gap-2 rounded-xl border border-dashed border-border bg-card px-4 py-10 text-center",
        className,
      )}
    >
      <span className="text-muted-foreground" aria-hidden>
        {icon ?? <Inbox className="size-8" />}
      </span>
      <p className="font-medium">{title}</p>
      {description && <p className="max-w-md text-sm text-muted-foreground">{description}</p>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}

export interface AdminErrorProps {
  title?: string;
  /** Mensagem real do servidor, quando houver. */
  message?: ReactNode;
  onRetry?: () => void;
  retryLabel?: string;
  className?: string;
}

export function AdminError({
  title = "Algo deu errado",
  message,
  onRetry,
  retryLabel = "Tentar de novo",
  className,
}: AdminErrorProps) {
  return (
    <div
      role="alert"
      className={cn(
        "flex flex-col items-start gap-2 rounded-xl border border-destructive/40 bg-destructive/10 px-4 py-4 sm:flex-row sm:items-center",
        className,
      )}
    >
      <AlertTriangle className="size-5 shrink-0 text-destructive" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="font-medium">{title}</p>
        {message && <p className="text-sm text-muted-foreground">{message}</p>}
      </div>
      {onRetry && (
        <button type="button" className={btnGhost} onClick={onRetry}>
          {retryLabel}
        </button>
      )}
    </div>
  );
}

export interface AdminLoadingProps {
  label?: string;
  /** Linhas do esqueleto visual. */
  rows?: number;
  className?: string;
}

export function AdminLoading({ label = "Carregando…", rows = 3, className }: AdminLoadingProps) {
  return (
    <div role="status" aria-busy="true" className={cn("space-y-2", className)}>
      <span className="sr-only">{label}</span>
      <div aria-hidden className="space-y-2">
        {Array.from({ length: Math.max(1, rows) }, (_, i) => (
          <div
            key={i}
            className="h-10 rounded-md bg-muted motion-safe:animate-pulse"
            style={{ width: `${100 - i * 12}%` }}
          />
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Paginação
// ---------------------------------------------------------------------------

/** Prende `page` em [1, total]; total inválido vira 1. */
// eslint-disable-next-line react-refresh/only-export-components -- helper puro testado, co-localizado com Pagination
export function clampPage(page: number, total: number): number {
  const last = Number.isFinite(total) ? Math.max(1, Math.floor(total)) : 1;
  if (!Number.isFinite(page)) return 1;
  return Math.min(last, Math.max(1, Math.floor(page)));
}

export type PageWindowItem = number | "ellipsis";

/**
 * Janela de páginas com reticências: sempre primeira, última e vizinhas da
 * atual. `pageWindow(10, 20)` → [1, "ellipsis", 9, 10, 11, "ellipsis", 20].
 */
// eslint-disable-next-line react-refresh/only-export-components -- helper puro testado, co-localizado com Pagination
export function pageWindow(page: number, total: number, siblings = 1): PageWindowItem[] {
  const last = Number.isFinite(total) ? Math.max(1, Math.floor(total)) : 1;
  const current = clampPage(page, last);
  const span = Math.max(0, Math.floor(siblings));
  const pages = new Set<number>([1, last]);
  for (let p = current - span; p <= current + span; p += 1) {
    if (p >= 1 && p <= last) pages.add(p);
  }
  const sorted = [...pages].sort((a, b) => a - b);
  const out: PageWindowItem[] = [];
  let previous = 0;
  for (const p of sorted) {
    if (previous && p - previous === 2) out.push(previous + 1);
    else if (previous && p - previous > 2) out.push("ellipsis");
    out.push(p);
    previous = p;
  }
  return out;
}

export interface PaginationProps {
  /** Página atual, 1-based. Fora do intervalo é presa nos limites. */
  page: number;
  /** Total de páginas. Com ≤ 1 a paginação não renderiza. */
  total: number;
  onChange: (page: number) => void;
  /** Opcionais, para o resumo "1–20 de 57". */
  totalItems?: number;
  pageSize?: number;
  disabled?: boolean;
  className?: string;
}

export function Pagination({
  page,
  total,
  onChange,
  totalItems,
  pageSize,
  disabled = false,
  className,
}: PaginationProps) {
  const last = Number.isFinite(total) ? Math.floor(total) : 0;
  if (last <= 1) return null;
  const current = clampPage(page, last);
  const go = (target: number) => {
    const next = clampPage(target, last);
    if (!disabled && next !== current) onChange(next);
  };
  const range =
    totalItems != null && pageSize != null && pageSize > 0
      ? `${(current - 1) * pageSize + 1}–${Math.min(current * pageSize, totalItems)} de ${totalItems} · `
      : "";
  const pageBtn =
    "hidden min-h-9 min-w-9 items-center justify-center rounded-md border border-border px-2 text-sm transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 sm:inline-flex";

  return (
    <nav
      aria-label="Paginação"
      className={cn("flex flex-wrap items-center justify-between gap-2", className)}
    >
      <p aria-live="polite" className="text-sm text-muted-foreground">
        {range}Página {current} de {last}
      </p>
      <div className="flex items-center gap-1">
        <button
          type="button"
          className={cn(btnGhost, "px-2")}
          aria-label="Página anterior"
          disabled={disabled || current <= 1}
          onClick={() => go(current - 1)}
        >
          <ChevronLeft className="size-4" aria-hidden />
          <span className="hidden sm:inline">Anterior</span>
        </button>
        {pageWindow(current, last).map((item, i) =>
          item === "ellipsis" ? (
            <span key={`e${i}`} aria-hidden className="hidden px-1 text-muted-foreground sm:inline">
              …
            </span>
          ) : (
            <button
              key={item}
              type="button"
              className={cn(
                pageBtn,
                item === current &&
                  "border-primary bg-primary font-semibold text-primary-foreground hover:bg-primary/90",
              )}
              aria-label={`Página ${item}`}
              aria-current={item === current ? "page" : undefined}
              disabled={disabled}
              onClick={() => go(item)}
            >
              {item}
            </button>
          ),
        )}
        <button
          type="button"
          className={cn(btnGhost, "px-2")}
          aria-label="Próxima página"
          disabled={disabled || current >= last}
          onClick={() => go(current + 1)}
        >
          <span className="hidden sm:inline">Próxima</span>
          <ChevronRight className="size-4" aria-hidden />
        </button>
      </div>
    </nav>
  );
}

// ---------------------------------------------------------------------------
// ConfirmDialog (ação destrutiva)
// ---------------------------------------------------------------------------

export interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  /**
   * Pode ser async: o diálogo só fecha quando resolve. Se lançar, fica
   * aberto (o chamador mostra o erro, ex. toast) e dá para tentar de novo.
   */
  onConfirm: () => void | Promise<void>;
  /** Padrão `true` (vermelho). `false` usa o botão primário. */
  destructive?: boolean;
  /**
   * Frase exata que precisa ser digitada para liberar o confirmar
   * (ex.: nome do produto). Para exclusões irreversíveis.
   */
  requireText?: string;
}

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel = "Confirmar",
  cancelLabel = "Cancelar",
  onConfirm,
  destructive = true,
  requireText,
}: ConfirmDialogProps) {
  const [busy, setBusy] = useState(false);
  const [typed, setTyped] = useState("");
  const cancelRef = useRef<HTMLButtonElement>(null);
  const inputId = useId();

  useEffect(() => {
    if (open) setTyped("");
  }, [open]);

  const blocked = busy || (requireText != null && typed.trim() !== requireText.trim());

  const confirm = async () => {
    if (blocked) return;
    setBusy(true);
    try {
      await onConfirm();
      onOpenChange(false);
    } catch {
      // Mantém aberto: erro é do chamador exibir; aqui só destrava.
    } finally {
      setBusy(false);
    }
  };

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
    >
      <AlertDialogContent
        className="max-w-[calc(100vw-2rem)] sm:max-w-lg"
        onOpenAutoFocus={(event) => {
          // Foco inicial no Cancelar: Enter/Espaço por reflexo não apaga.
          event.preventDefault();
          cancelRef.current?.focus();
        }}
        onEscapeKeyDown={(event) => {
          if (busy) event.preventDefault();
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          {description && <AlertDialogDescription>{description}</AlertDialogDescription>}
        </AlertDialogHeader>
        {requireText != null && (
          <div className="space-y-1.5">
            <label htmlFor={inputId} className="text-sm text-muted-foreground">
              Digite <strong className="text-foreground">{requireText}</strong> para confirmar
            </label>
            <input
              id={inputId}
              className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              value={typed}
              disabled={busy}
              autoComplete="off"
              onChange={(event) => setTyped(event.target.value)}
            />
          </div>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel ref={cancelRef} className={cn(btnGhost, "mt-2 sm:mt-0")}>
            {cancelLabel}
          </AlertDialogCancel>
          <AlertDialogAction
            className={destructive ? btnDestructive : btnPrimary}
            disabled={blocked}
            aria-busy={busy}
            onClick={(event) => {
              event.preventDefault();
              void confirm();
            }}
          >
            {busy ? "Aguarde…" : confirmLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

// ---------------------------------------------------------------------------
// BulkBar e FilterBar
// ---------------------------------------------------------------------------

export interface BulkBarProps {
  /** Itens selecionados. Com 0 não renderiza. */
  count: number;
  onClear: () => void;
  clearLabel?: string;
  /** Ações em massa (botões). */
  children?: ReactNode;
  className?: string;
}

export function BulkBar({
  count,
  onClear,
  clearLabel = "Limpar seleção",
  children,
  className,
}: BulkBarProps) {
  if (count <= 0) return null;
  return (
    <div
      role="region"
      aria-label="Ações em massa"
      className={cn(
        "sticky bottom-2 z-10 flex flex-wrap items-center gap-2 rounded-xl border border-border bg-card p-3 shadow-lg",
        className,
      )}
    >
      <p aria-live="polite" className="text-sm font-medium">
        {count} {count === 1 ? "item selecionado" : "itens selecionados"}
      </p>
      <div className="flex flex-wrap items-center gap-2">{children}</div>
      <button type="button" className={cn(btnGhost, "ml-auto")} onClick={onClear}>
        <X className="size-4" aria-hidden />
        {clearLabel}
      </button>
    </div>
  );
}

export interface FilterBarProps {
  /** Campos de filtro (busca, selects…). Empilham no mobile. */
  children: ReactNode;
  onClear?: () => void;
  clearLabel?: string;
  /** Filtros ativos: mostra contador e desabilita limpar quando 0. */
  activeCount?: number;
  label?: string;
  className?: string;
}

export function FilterBar({
  children,
  onClear,
  clearLabel = "Limpar filtros",
  activeCount,
  label = "Filtros",
  className,
}: FilterBarProps) {
  return (
    <section
      aria-label={label}
      className={cn(
        "flex flex-col gap-2 rounded-xl border border-border bg-card p-3 sm:flex-row sm:flex-wrap sm:items-end",
        className,
      )}
    >
      {children}
      {onClear && (
        <button
          type="button"
          className={cn(btnGhost, "sm:ml-auto")}
          disabled={activeCount != null && activeCount <= 0}
          onClick={onClear}
        >
          <X className="size-4" aria-hidden />
          {clearLabel}
          {activeCount != null && activeCount > 0 && (
            <span className="rounded-full bg-primary px-1.5 text-xs font-semibold text-primary-foreground">
              {activeCount}
            </span>
          )}
        </button>
      )}
    </section>
  );
}
