/**
 * Branding white-label da loja — fonte única.
 *
 * Cada loja (deploy) configura a própria marca por variáveis de ambiente
 * `VITE_STORE_*` em tempo de build; sem elas, vale a marca padrão Nexxa.
 * Trocar a marca = trocar as variáveis e reconstruir (rebuild/redeploy),
 * sem mexer no código. A seção "Marca" do painel admin mostra os valores
 * atuais e os nomes das variáveis (somente leitura).
 *
 * Ex.: VITE_STORE_NAME="Mercado Exemplo" VITE_STORE_PRIMARY_COLOR="#0a7a42"
 */
const env = (import.meta.env ?? {}) as Record<string, string | undefined>;

const fromEnv = (key: string, fallback: string): string => {
  const v = env[key]?.trim();
  return v ? v : fallback;
};

/** Nome exibido na loja, SEO, mensagens e títulos. */
export const STORE_NAME = fromEnv("VITE_STORE_NAME", "Nexxa e-commerce");
/** Identificador curto (nome de arquivos exportados etc.). */
export const STORE_SLUG = fromEnv("VITE_STORE_SLUG", "nexxa-ecommerce");
export const STORE_TAGLINE = fromEnv(
  "VITE_STORE_TAGLINE",
  "Suas compras de forma rápida e prática.",
);
export const STORE_DESCRIPTION = fromEnv(
  "VITE_STORE_DESCRIPTION",
  `Compre online na ${STORE_NAME}. ${STORE_TAGLINE}`,
);
/** URL https da logo da loja. Vazio = logo textual com o nome da loja. */
export const STORE_LOGO_URL = fromEnv("VITE_STORE_LOGO_URL", "");
/** Texto da logo textual (vazio = usa STORE_NAME). */
export const STORE_LOGO_TEXT = fromEnv("VITE_STORE_LOGO_TEXT", "");

/**
 * Cores da marca (qualquer cor CSS: hex, oklch, rgb...). Aplicadas às
 * variáveis --primary/--primary-dark/--ink na raiz (ver __root.tsx).
 */
export const STORE_COLORS = {
  primary: fromEnv("VITE_STORE_PRIMARY_COLOR", "oklch(0.52 0.23 293)"),
  primaryDark: fromEnv("VITE_STORE_PRIMARY_DARK_COLOR", "oklch(0.44 0.21 293)"),
  ink: fromEnv("VITE_STORE_INK_COLOR", "oklch(0.21 0.03 293)"),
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

/** Título de página/SEO: "Carrinho | Nexxa e-commerce". */
export const storeTitle = (page?: string) => (page ? `${page} | ${STORE_NAME}` : STORE_NAME);

/** Linhas para a seção de marca do admin (somente leitura, via ambiente). */
export const STORE_BRANDING_FIELDS = [
  { env: "VITE_STORE_NAME", label: "Nome da loja", value: STORE_NAME },
  { env: "VITE_STORE_SLUG", label: "Identificador (slug)", value: STORE_SLUG },
  { env: "VITE_STORE_TAGLINE", label: "Slogan", value: STORE_TAGLINE },
  { env: "VITE_STORE_DESCRIPTION", label: "Descrição (SEO)", value: STORE_DESCRIPTION },
  {
    env: "VITE_STORE_LOGO_URL",
    label: "URL da logo (vazio = logo textual)",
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
