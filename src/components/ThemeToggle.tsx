import { Moon, Sun } from "lucide-react";
import { useTheme } from "@/lib/theme";

export function ThemeToggle({ className = "" }: { className?: string }) {
  const { theme, toggle } = useTheme();
  const dark = theme === "dark";
  return (
    <button
      type="button"
      onClick={toggle}
      aria-pressed={theme ? dark : undefined}
      aria-label={dark ? "Usar tema claro" : "Usar tema escuro"}
      title={dark ? "Tema claro" : "Tema escuro"}
      className={`rounded-md p-2 hover:bg-primary-dark ${className}`}
    >
      {/* Antes de carregar, mostra um espaço do mesmo tamanho para não deslocar o cabeçalho. */}
      {theme === null ? (
        <span className="block size-5" aria-hidden />
      ) : dark ? (
        <Sun className="size-5" />
      ) : (
        <Moon className="size-5" />
      )}
    </button>
  );
}
