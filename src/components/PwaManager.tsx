import { useEffect, useRef, useState } from "react";
import { Download, RefreshCw, WifiOff, X } from "lucide-react";
import {
  PWA_INSTALL_DISMISSED_KEY,
  PWA_LAST_ONLINE_KEY,
  installInstructions,
  isStandalone,
  shouldShowInstall,
  staleLabel,
} from "@/lib/pwa-core";
type BIP = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: string }> };
/** Registro do SW, banner discreto de instalação, offline e atualização. */
export function PwaManager() {
  const [offline, setOffline] = useState(false);
  const [installEvt, setInstallEvt] = useState<BIP | null>(null);
  const [showInstall, setShowInstall] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  const [updateReady, setUpdateReady] = useState(false);
  const regRef = useRef<ServiceWorkerRegistration | null>(null);
  useEffect(() => {
    const on = () => {
      setOffline(false);
      try {
        localStorage.setItem(PWA_LAST_ONLINE_KEY, new Date().toISOString());
      } catch {
        /* aparelho */
      }
    };
    const off = () => setOffline(true);
    setOffline(!navigator.onLine);
    if (navigator.onLine) on();
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    const standalone = isStandalone(
      window.matchMedia("(display-mode: standalone)").matches,
      (navigator as { standalone?: boolean }).standalone,
    );
    let dismissed: number | null = null;
    try {
      dismissed = Number(localStorage.getItem(PWA_INSTALL_DISMISSED_KEY)) || null;
    } catch {
      /* */
    }
    if (shouldShowInstall({ standalone, dismissedAt: dismissed, now: Date.now() }))
      setShowInstall(true);
    const bip = (e: Event) => {
      e.preventDefault();
      setInstallEvt(e as BIP);
    };
    window.addEventListener("beforeinstallprompt", bip);
    if ("serviceWorker" in navigator && import.meta.env.PROD) {
      navigator.serviceWorker
        .register("/sw.js")
        .then((reg) => {
          regRef.current = reg;
          // Worker já esperando de uma visita anterior: oferece atualizar.
          if (reg.waiting && navigator.serviceWorker.controller) setUpdateReady(true);
          reg.addEventListener("updatefound", () => {
            const sw = reg.installing;
            if (!sw) return;
            sw.addEventListener("statechange", () => {
              if (
                sw.state === "installed" &&
                navigator.serviceWorker.controller &&
                (reg.waiting || sw)
              )
                setUpdateReady(true);
            });
          });
        })
        .catch(() => {
          /* sem SW: loja segue online */
        });
    }
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
      window.removeEventListener("beforeinstallprompt", bip);
    };
  }, []);
  const dismiss = () => {
    setShowInstall(false);
    try {
      localStorage.setItem(PWA_INSTALL_DISMISSED_KEY, String(Date.now()));
    } catch {
      /* */
    }
  };
  const applyUpdate = () => {
    // Não interrompe checkout: só troca quando o cliente confirma aqui.
    regRef.current?.waiting?.postMessage("SKIP_WAITING");
    navigator.serviceWorker?.addEventListener("controllerchange", () => location.reload(), {
      once: true,
    });
    setUpdateReady(false);
  };
  const help = installInstructions(navigator.userAgent);
  return (
    <div
      className="pointer-events-none fixed inset-x-0 bottom-16 z-50 flex flex-col items-center gap-2 px-3 md:bottom-4"
      style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
    >
      {offline && (
        <p
          role="status"
          className="pointer-events-auto flex max-w-md items-center gap-2 rounded-xl bg-foreground px-4 py-3 text-sm text-background shadow-lg"
        >
          <WifiOff className="size-4 shrink-0" />
          {staleLabel(localStorage.getItem(PWA_LAST_ONLINE_KEY), new Date())}
        </p>
      )}
      {updateReady && (
        <div className="pointer-events-auto flex max-w-md items-center gap-3 rounded-xl border bg-card px-4 py-3 text-sm shadow-lg">
          <RefreshCw className="size-4 text-primary" />
          <span>Nova versão disponível. Suas listas e carrinho ficam salvos.</span>
          <button
            className="min-h-11 min-w-11 px-2 font-semibold text-primary"
            onClick={applyUpdate}
          >
            Atualizar
          </button>
          <button
            aria-label="Depois"
            className="flex min-h-11 min-w-11 items-center justify-center"
            onClick={() => setUpdateReady(false)}
          >
            <X className="size-4" />
          </button>
        </div>
      )}
      {showInstall && !offline && (
        <div className="pointer-events-auto w-full max-w-md rounded-xl border bg-card px-4 py-3 text-sm shadow-lg">
          <div className="flex items-center gap-3">
            <Download className="size-5 text-primary" />
            <span className="flex-1">Instale a loja no aparelho para abrir mais rápido.</span>
            {installEvt ? (
              <button
                className="min-h-11 min-w-11 px-2 font-semibold text-primary"
                onClick={async () => {
                  await installEvt.prompt();
                  const c = await installEvt.userChoice;
                  if (c.outcome === "accepted") setShowInstall(false);
                  else dismiss();
                }}
              >
                Instalar
              </button>
            ) : (
              <button
                aria-expanded={showHelp}
                aria-controls="pwa-install-help"
                className="min-h-11 min-w-11 px-2 font-semibold text-primary"
                onClick={() => setShowHelp(!showHelp)}
              >
                Como instalar
              </button>
            )}
            <button
              aria-label="Agora não"
              className="flex min-h-11 min-w-11 items-center justify-center"
              onClick={dismiss}
            >
              <X className="size-4" />
            </button>
          </div>
          {showHelp && (
            <ol
              id="pwa-install-help"
              className="mt-2 list-decimal space-y-1 pl-5 text-muted-foreground"
            >
              <li className="list-none font-medium text-foreground">{help.platform}</li>
              {help.steps.map((s) => (
                <li key={s}>{s}</li>
              ))}
            </ol>
          )}
        </div>
      )}
    </div>
  );
}
