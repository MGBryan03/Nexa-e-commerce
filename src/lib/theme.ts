import { useEffect, useState } from "react";

/** Tema claro/escuro — usa a classe `dark` no <html> e os tokens de src/styles.css. */
export type Theme = "light" | "dark";
export const THEME_STORAGE_KEY = "mercado-matos-theme";

/**
 * Script executado no <head> antes de a página aparecer: aplica a preferência salva
 * ou a do sistema na primeira visita, evitando piscar o tema errado.
 */
export const THEME_INIT_SCRIPT = `(function(){try{var t=localStorage.getItem("${THEME_STORAGE_KEY}");var d=t?t==="dark":window.matchMedia("(prefers-color-scheme: dark)").matches;document.documentElement.classList.toggle("dark",d);}catch(e){}})();`;

function applyTheme(t: Theme) {
  document.documentElement.classList.toggle("dark", t === "dark");
}

const currentTheme = (): Theme =>
  document.documentElement.classList.contains("dark") ? "dark" : "light";

/** Estado do tema. `theme` é null até a página carregar no navegador. */
export function useTheme() {
  const [theme, setThemeState] = useState<Theme | null>(null);

  useEffect(() => {
    setThemeState(currentTheme());
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    // Sem escolha salva, acompanha mudanças do sistema.
    const onSystem = () => {
      if (localStorage.getItem(THEME_STORAGE_KEY)) return;
      const t: Theme = mq.matches ? "dark" : "light";
      applyTheme(t);
      setThemeState(t);
    };
    // Mantém abas abertas sincronizadas.
    const onStorage = (e: StorageEvent) => {
      if (e.key !== THEME_STORAGE_KEY || (e.newValue !== "dark" && e.newValue !== "light")) return;
      applyTheme(e.newValue);
      setThemeState(e.newValue);
    };
    // Mantém vários botões/componentes da mesma aba sincronizados.
    const onLocal = () => setThemeState(currentTheme());
    mq.addEventListener("change", onSystem);
    window.addEventListener("storage", onStorage);
    window.addEventListener("mm-theme-change", onLocal);
    return () => {
      mq.removeEventListener("change", onSystem);
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("mm-theme-change", onLocal);
    };
  }, []);

  const setTheme = (t: Theme) => {
    applyTheme(t);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, t);
    } catch {
      /* preferência não persiste, mas o tema muda */
    }
    setThemeState(t);
    window.dispatchEvent(new Event("mm-theme-change"));
  };

  return { theme, setTheme, toggle: () => setTheme(currentTheme() === "dark" ? "light" : "dark") };
}
