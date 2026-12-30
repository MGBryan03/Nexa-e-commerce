import { useState } from "react";
import { useRouter } from "@tanstack/react-router";
import { RefreshCw } from "lucide-react";
import { useCatalog, useStoreBranding } from "@/lib/catalog";
import type { StoreBranding } from "@/data/products";
import { storeOperationView } from "@/lib/fase24-25-ui-core";

export function StoreOperationBanner({ store }: { store?: StoreBranding | undefined }) {
  const view = storeOperationView(store);
  if (!view) return null;
  return (
    <div
      role={view.acceptsOrders ? "status" : "alert"}
      className={`border-b px-4 py-3 text-sm ${view.className}`}
    >
      <div className="mx-auto max-w-7xl">
        <strong>{view.label}.</strong> {view.message}
        {store?.pauseResponsibleName ? ` Responsável: ${store.pauseResponsibleName}.` : ""}
      </div>
    </div>
  );
}

/** Aviso quando os produtos não puderam ser carregados; a loja continua navegável. */
export function CatalogNotice() {
  const { failed } = useCatalog();
  const store = useStoreBranding();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  if (!failed) return <StoreOperationBanner store={store} />;
  return (
    <>
      <StoreOperationBanner store={store} />
      <div role="alert" className="border-b border-border bg-accent text-accent-foreground">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm">
          <p>Não conseguimos carregar os produtos agora. Seu carrinho continua salvo.</p>
          <button
            type="button"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              await router.invalidate({ sync: true });
              setBusy(false);
            }}
            className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground hover:bg-primary-dark disabled:opacity-60"
          >
            <RefreshCw className={`size-3.5 ${busy ? "animate-spin" : ""}`} /> Tentar novamente
          </button>
        </div>
      </div>
    </>
  );
}
