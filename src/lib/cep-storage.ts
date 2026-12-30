/**
 * CEP informado pelo cliente (cabeçalho/checkout).
 *
 * Persistido só no navegador para preencher o checkout e estimar
 * cobertura/frete. Não é endereço salvo na conta nem prova de entrega:
 * o servidor continua validando zona e frete no fechamento.
 */

export const CEP_STORAGE_KEY = "mercado-matos-cep";
const CEP_EVENT = "mercado-matos-cep-change";

export function cepDigits(value: string | null | undefined): string {
  return (value ?? "").replace(/\D/g, "").slice(0, 8);
}

export function formatCep(value: string | null | undefined): string {
  const digits = cepDigits(value);
  return digits.length > 5 ? `${digits.slice(0, 5)}-${digits.slice(5)}` : digits;
}

export function isCompleteCep(value: string | null | undefined): boolean {
  const digits = cepDigits(value);
  return digits.length === 8 && !/^(\d)\1{7}$/.test(digits);
}

export function readStoredCep(): string {
  if (typeof window === "undefined") return "";
  try {
    const stored = window.localStorage.getItem(CEP_STORAGE_KEY);
    return isCompleteCep(stored) ? formatCep(stored) : "";
  } catch {
    return "";
  }
}

export function storeCep(value: string | null | undefined): string {
  const formatted = isCompleteCep(value) ? formatCep(value) : "";
  if (typeof window !== "undefined") {
    try {
      if (formatted) window.localStorage.setItem(CEP_STORAGE_KEY, formatted);
      else window.localStorage.removeItem(CEP_STORAGE_KEY);
    } catch {
      /* armazenamento indisponível: CEP vale só nesta tela */
    }
    window.dispatchEvent(new CustomEvent(CEP_EVENT, { detail: formatted }));
  }
  return formatted;
}

export function subscribeStoredCep(listener: (cep: string) => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const onEvent = (event: Event) => {
    const detail = (event as CustomEvent<string>).detail;
    listener(typeof detail === "string" ? detail : readStoredCep());
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key === CEP_STORAGE_KEY) listener(readStoredCep());
  };
  window.addEventListener(CEP_EVENT, onEvent);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(CEP_EVENT, onEvent);
    window.removeEventListener("storage", onStorage);
  };
}

/** Remove o CEP guardado (campo apagado pelo cliente). */
export function clearStoredCep(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(CEP_STORAGE_KEY);
  } catch {
    /* armazenamento indisponível */
  }
  window.dispatchEvent(new CustomEvent(CEP_EVENT, { detail: "" }));
}
