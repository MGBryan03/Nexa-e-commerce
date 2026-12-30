import { Logo } from "@/components/Logo";
import { STORE_BRANDING_FIELDS, STORE_COLORS, STORE_LOGO_URL } from "@/config/store";
import { useStoreBranding } from "@/lib/catalog";
import { StoreOperationPanel } from "@/components/admin/StoreOperationPanel";
import { StoreEditorPanel } from "@/components/admin/StoreEditorPanel";

/**
 * Configurações (Fase 28): marca/loja somente leitura (antiga aba Marca)
 * + atalhos para a fonte oficial de cada configuração. Nada é duplicado
 * aqui: entrega se configura em Entregas, pagamento em Financeiro e
 * banners em Promoções/Mídia — este painel só aponta para lá.
 */

const card = "rounded-xl border border-border bg-card p-4";
const btn2 = "rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted";

const SHORTCUTS: { module: string; label: string; description: string }[] = [
  {
    module: "entregas",
    label: "Entregas",
    description: "Taxas, prazos, regiões atendidas e entregadores.",
  },
  {
    module: "financeiro",
    label: "Financeiro",
    description: "Formas de pagamento e conciliação.",
  },
  {
    module: "promocoes",
    label: "Promoções",
    description: "Cupons, ofertas e banners promocionais.",
  },
  {
    module: "midia",
    label: "Mídia",
    description: "Imagens e banners da loja.",
  },
];

export function ConfigPanel({
  onNavigate,
}: {
  onNavigate: (module: string, focus?: string) => void;
}) {
  return (
    <div className="space-y-4">
      <div className={card}>
        <h2 className="mb-1 font-semibold">Onde cada coisa é configurada</h2>
        <p className="mb-4 text-sm text-muted-foreground">
          Cada área tem uma única fonte oficial de configuração, no seu próprio módulo. Aqui não há
          cópia das opções — use os atalhos para ir direto ao lugar certo.
        </p>
        <ul className="divide-y divide-border">
          {SHORTCUTS.map((s) => (
            <li key={s.module} className="flex flex-wrap items-center gap-3 py-3">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold">{s.label}</p>
                <p className="text-sm text-muted-foreground">{s.description}</p>
              </div>
              <button type="button" className={btn2} onClick={() => onNavigate(s.module)}>
                Abrir {s.label}
              </button>
            </li>
          ))}
        </ul>
      </div>
      <StoreEditorPanel />
      <StoreOperationPanel />
      <Branding />
    </div>
  );
}

/**
 * Identidade do Mercado Matos: somente leitura nesta tela. Este deploy é
 * de um único mercado; as variáveis VITE_STORE_* só servem para adaptar uma
 * futura cópia do código a outro mercado, no deploy/banco dele.
 */
function Branding() {
  const store = useStoreBranding();
  return (
    <div className="space-y-4">
      <div className={card}>
        <h2 className="mb-1 font-semibold">Marca atual da vitrine</h2>
        <p className="mb-4 text-sm text-muted-foreground">
          Identidade oficial do Mercado Matos (vermelho e logo Matos), somente leitura. As variáveis{" "}
          <code>VITE_STORE_*</code> ficam apenas para uma futura cópia deste código ser adaptada a
          outro mercado, no deploy dele — aqui não há troca de empresa/marca.
        </p>
        <div className="mb-4 flex items-center gap-4 rounded-lg bg-primary p-4 text-primary-foreground">
          <Logo className="h-10" />
          <div className="flex gap-2" aria-label="Cores da marca">
            {[STORE_COLORS.primary, STORE_COLORS.primaryDark, STORE_COLORS.ink].map((c) => (
              <span
                key={c}
                title={c}
                className="size-8 rounded-md border border-white/40"
                style={{ background: c }}
              />
            ))}
          </div>
          <span className="text-sm">
            {STORE_LOGO_URL ? "Logo por URL" : "Logo oficial Mercado Matos"}
          </span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-muted text-left">
              <tr>
                <th scope="col" className="p-2">
                  Campo
                </th>
                <th scope="col" className="p-2">
                  Valor atual
                </th>
                <th scope="col" className="p-2">
                  Variável
                </th>
              </tr>
            </thead>
            <tbody>
              {STORE_BRANDING_FIELDS.map((f) => (
                <tr key={f.env} className="border-t border-border">
                  <td className="p-2">{f.label}</td>
                  <td className="p-2">
                    {f.value || <span className="text-muted-foreground">(vazio)</span>}
                  </td>
                  <td className="p-2">
                    <code className="text-xs">{f.env}</code>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <div className={card}>
        <h2 className="mb-1 font-semibold">Mercado Matos no banco</h2>
        {store ? (
          <dl className="grid gap-1 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-muted-foreground">Nome</dt>
              <dd>{store.name}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Slug</dt>
              <dd>{store.slug}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Logo</dt>
              <dd>{store.logoUrl ?? "(logo oficial do site)"}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Cor principal</dt>
              <dd>{store.primaryColor ?? "—"}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">WhatsApp</dt>
              <dd>{store.contactWhatsapp ?? "—"}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">E-mail</dt>
              <dd>{store.contactEmail ?? "—"}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Endereço</dt>
              <dd>{store.address ?? "—"}</dd>
            </div>
          </dl>
        ) : (
          <p className="text-sm text-muted-foreground">
            Registro do Mercado Matos ainda não retornado pelo catálogo; a vitrine usa a identidade
            oficial acima.
          </p>
        )}
      </div>
    </div>
  );
}
