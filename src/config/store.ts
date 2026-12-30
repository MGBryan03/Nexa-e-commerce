/**
 * Identidade do Mercado Matos — fonte única.
 *
 * Este deploy é o site/catálogo de compras de um único mercado, não uma
 * plataforma white-label multi-empresa. As variáveis `VITE_STORE_*` existem
 * apenas para uma futura cópia do código ser adaptada a outro mercado no
 * seu próprio deploy/banco; sem elas, vale Mercado Matos, vermelho oficial.
 */
const env = (import.meta.env ?? {}) as Record<string, string | undefined>;

const fromEnv = (key: string, fallback: string): string => {
  const v = env[key]?.trim();
  return v ? v : fallback;
};

/** Nome exibido na loja, SEO, mensagens e títulos. */
export const STORE_NAME = fromEnv("VITE_STORE_NAME", "Mercado Matos");
/** Identificador curto (nome de arquivos exportados etc.). */
export const STORE_SLUG = fromEnv("VITE_STORE_SLUG", "mercado-matos");
export const STORE_TAGLINE = fromEnv(
  "VITE_STORE_TAGLINE",
  "Suas compras de forma rápida e prática.",
);
export const STORE_DESCRIPTION = fromEnv(
  "VITE_STORE_DESCRIPTION",
  `Compre online no ${STORE_NAME}. ${STORE_TAGLINE}`,
);
/**
 * URL pública canônica do site (Fase 37), ex.: "https://loja.exemplo.com.br".
 * Vazia = nenhum domínio inventado: canonical/OG ficam relativos e o
 * sitemap/robots usam a origem real da requisição no servidor.
 */
export const SITE_URL = (() => {
  const raw = fromEnv("VITE_SITE_URL", "").replace(/\/+$/, "");
  return /^https?:\/\/[^\s/]+/.test(raw) ? raw : "";
})();

/** URL absoluta quando SITE_URL está configurada; senão o caminho relativo. */
export const absoluteUrl = (path: string): string => {
  const clean = path.startsWith("/") ? path : `/${path}`;
  return SITE_URL ? `${SITE_URL}${clean}` : clean;
};

/** URL https da logo da loja. Vazio = logo textual com o nome da loja. */
export const STORE_LOGO_URL = fromEnv("VITE_STORE_LOGO_URL", "");
/** Texto da logo textual (vazio = usa STORE_NAME). */
export const STORE_LOGO_TEXT = fromEnv("VITE_STORE_LOGO_TEXT", "");

/**
 * Cores da marca (qualquer cor CSS: hex, oklch, rgb...). Aplicadas às
 * variáveis --primary/--primary-dark/--ink na raiz (ver __root.tsx).
 */
export const STORE_COLORS = {
  primary: fromEnv("VITE_STORE_PRIMARY_COLOR", "#e00202"),
  primaryDark: fromEnv("VITE_STORE_PRIMARY_DARK_COLOR", "#b30002"),
  ink: fromEnv("VITE_STORE_INK_COLOR", "#171717"),
} as const;

/** Número real do WhatsApp da loja (só dígitos, com DDI+DDD). */
export const WHATSAPP_NUMBER = fromEnv("VITE_STORE_WHATSAPP", "5511971714178");

/** Contato exibido no rodapé/cabeçalho; campo vazio não é exibido. */
export const STORE_CONTACT = {
  whatsapp: WHATSAPP_NUMBER,
  phone: fromEnv("VITE_STORE_PHONE", ""),
  email: fromEnv("VITE_STORE_EMAIL", ""),
  address: fromEnv("VITE_STORE_ADDRESS", ""),
  hours: fromEnv("VITE_STORE_HOURS", ""),
} as const;

/** "(11) 97171-4178" a partir do número do WhatsApp; devolve o original se não der para formatar. */
export function formatWhatsappDisplay(number: string = WHATSAPP_NUMBER): string {
  const digits = number.replace(/\D/g, "").replace(/^55(?=\d{10,11}$)/, "");
  const m = digits.match(/^(\d{2})(\d{4,5})(\d{4})$/);
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : number;
}

/** Título de página/SEO: "Carrinho | Mercado Matos". */
export const storeTitle = (page?: string) => (page ? `${page} | ${STORE_NAME}` : STORE_NAME);

/** Linhas para a seção de marca do admin (somente leitura, via ambiente). */
export const STORE_BRANDING_FIELDS = [
  { env: "VITE_STORE_NAME", label: "Nome da loja", value: STORE_NAME },
  { env: "VITE_STORE_SLUG", label: "Identificador (slug)", value: STORE_SLUG },
  { env: "VITE_STORE_TAGLINE", label: "Slogan", value: STORE_TAGLINE },
  { env: "VITE_STORE_DESCRIPTION", label: "Descrição (SEO)", value: STORE_DESCRIPTION },
  {
    env: "VITE_STORE_LOGO_URL",
    label: "URL da logo (vazio = logo oficial Mercado Matos)",
    value: STORE_LOGO_URL,
  },
  {
    env: "VITE_STORE_LOGO_TEXT",
    label: "Texto da logo (vazio = nome da loja)",
    value: STORE_LOGO_TEXT,
  },
  { env: "VITE_STORE_PRIMARY_COLOR", label: "Cor principal", value: STORE_COLORS.primary },
  {
    env: "VITE_STORE_PRIMARY_DARK_COLOR",
    label: "Cor principal (escura)",
    value: STORE_COLORS.primaryDark,
  },
  {
    env: "VITE_STORE_INK_COLOR",
    label: "Cor de contraste (cabeçalho/rodapé)",
    value: STORE_COLORS.ink,
  },
  {
    env: "VITE_SITE_URL",
    label: "URL pública canônica (SEO/sitemap; vazio = origem da requisição)",
    value: SITE_URL,
  },
  { env: "VITE_STORE_WHATSAPP", label: "WhatsApp (só dígitos, com DDI)", value: WHATSAPP_NUMBER },
  { env: "VITE_STORE_PHONE", label: "Telefone", value: STORE_CONTACT.phone },
  { env: "VITE_STORE_EMAIL", label: "E-mail", value: STORE_CONTACT.email },
  { env: "VITE_STORE_ADDRESS", label: "Endereço", value: STORE_CONTACT.address },
  { env: "VITE_STORE_HOURS", label: "Horário de funcionamento", value: STORE_CONTACT.hours },
] as const;

export const PAYMENT_METHODS = [
  { id: "pix", label: "Pix" },
  { id: "card_on_delivery", label: "Cartão na entrega" },
  { id: "cash", label: "Dinheiro" },
] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number]["id"];
