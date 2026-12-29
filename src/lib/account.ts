import { supabase } from "@/integrations/supabase/client";

/** Dados da conta do cliente. Todo acesso passa pelas políticas do banco (cada cliente só vê o que é seu). */
export type Profile = { full_name: string | null; phone: string | null };

export type Address = {
  id: string;
  label: string;
  cep: string;
  street: string;
  number: string;
  complement: string | null;
  district: string;
  city: string;
  state: string;
  is_default: boolean;
};

export type AddressInput = Omit<Address, "id" | "is_default">;

export const onlyDigits = (s: string) => s.replace(/\D/g, "");

export const UF = [
  "AC",
  "AL",
  "AP",
  "AM",
  "BA",
  "CE",
  "DF",
  "ES",
  "GO",
  "MA",
  "MT",
  "MS",
  "MG",
  "PA",
  "PB",
  "PR",
  "PE",
  "PI",
  "RJ",
  "RN",
  "RS",
  "RO",
  "RR",
  "SC",
  "SP",
  "SE",
  "TO",
] as const;

export function validateProfile(p: { full_name: string; phone: string }) {
  const e: Partial<Record<"full_name" | "phone", string>> = {};
  if (p.full_name.trim().length < 2) e.full_name = "Informe seu nome.";
  if (p.full_name.trim().length > 120) e.full_name = "Nome muito longo.";
  const d = onlyDigits(p.phone);
  if (d && (d.length < 10 || d.length > 11)) e.phone = "Telefone com DDD (10 ou 11 números).";
  return e;
}

export function validateAddress(a: AddressInput) {
  const e: Partial<Record<keyof AddressInput, string>> = {};
  if (!a.label.trim() || a.label.trim().length > 40) e.label = "Dê um nome (ex.: Casa).";
  if (onlyDigits(a.cep).length !== 8) e.cep = "CEP deve ter 8 números.";
  if (a.street.trim().length < 3) e.street = "Informe a rua.";
  if (!a.number.trim()) e.number = "Informe o número.";
  if (a.district.trim().length < 2) e.district = "Informe o bairro.";
  if (a.city.trim().length < 2) e.city = "Informe a cidade.";
  if (!(UF as readonly string[]).includes(a.state.trim().toUpperCase())) e.state = "UF inválida.";
  return e;
}

const clean = (a: AddressInput) => ({
  label: a.label.trim(),
  cep: onlyDigits(a.cep),
  street: a.street.trim(),
  number: a.number.trim(),
  complement: a.complement?.trim() || null,
  district: a.district.trim(),
  city: a.city.trim(),
  state: a.state.trim().toUpperCase(),
});

export async function fetchProfile(userId: string): Promise<Profile | null> {
  const { data, error } = await supabase
    .from("profiles")
    .select("full_name, phone")
    .eq("id", userId)
    .maybeSingle();
  if (error) throw error;
  return data;
}

export async function saveProfile(userId: string, p: { full_name: string; phone: string }) {
  const phone = onlyDigits(p.phone) || null;
  const { error } = await supabase
    .from("profiles")
    .upsert({ id: userId, full_name: p.full_name.trim(), phone }, { onConflict: "id" });
  if (error) throw error;
}

export async function fetchAddresses(): Promise<Address[]> {
  const { data, error } = await supabase
    .from("addresses")
    .select("id, label, cep, street, number, complement, district, city, state, is_default")
    .order("is_default", { ascending: false })
    .order("created_at");
  if (error) throw error;
  return data;
}

export async function createAddress(userId: string, a: AddressInput, makeDefault: boolean) {
  const { data, error } = await supabase
    .from("addresses")
    .insert({ ...clean(a), user_id: userId, is_default: false })
    .select("id")
    .single();
  if (error) throw error;
  if (makeDefault) await setDefaultAddress(userId, data.id);
}

export async function updateAddress(id: string, a: AddressInput) {
  const { error } = await supabase.from("addresses").update(clean(a)).eq("id", id);
  if (error) throw error;
}

export async function deleteAddress(id: string) {
  const { error } = await supabase.from("addresses").delete().eq("id", id);
  if (error) throw error;
}

export async function setDefaultAddress(userId: string, id: string) {
  // Só pode haver um endereço principal por cliente (regra garantida também no banco).
  const off = await supabase
    .from("addresses")
    .update({ is_default: false })
    .eq("user_id", userId)
    .eq("is_default", true);
  if (off.error) throw off.error;
  const on = await supabase.from("addresses").update({ is_default: true }).eq("id", id);
  if (on.error) throw on.error;
}

/** Preenche rua/bairro/cidade/UF pelo CEP (serviço público ViaCEP). Retorna null se não encontrar. */
export async function lookupCep(cep: string) {
  const d = onlyDigits(cep);
  if (d.length !== 8) return null;
  try {
    const r = await fetch(`https://viacep.com.br/ws/${d}/json/`);
    if (!r.ok) return null;
    const j = (await r.json()) as {
      erro?: boolean;
      logradouro?: string;
      bairro?: string;
      localidade?: string;
      uf?: string;
    };
    if (j.erro) return null;
    return {
      street: j.logradouro ?? "",
      district: j.bairro ?? "",
      city: j.localidade ?? "",
      state: j.uf ?? "",
    };
  } catch {
    return null;
  }
}

/** Traduz mensagens de erro de login para português. */
export function authErrorMessage(err: { message?: string } | null | undefined) {
  const m = (err?.message ?? "").toLowerCase();
  if (m.includes("invalid login")) return "E-mail ou senha incorretos.";
  if (m.includes("email not confirmed"))
    return "Confirme seu e-mail antes de entrar. Veja sua caixa de entrada.";
  if (m.includes("already registered") || m.includes("already been registered"))
    return "Este e-mail já tem conta. Tente entrar.";
  if (m.includes("password") && (m.includes("weak") || m.includes("pwned") || m.includes("leaked")))
    return "Senha fraca ou já exposta em vazamentos. Escolha outra.";
  if (m.includes("at least")) return "A senha deve ter pelo menos 6 caracteres.";
  if (m.includes("rate limit") || m.includes("too many"))
    return "Muitas tentativas. Aguarde alguns minutos.";
  return "Não foi possível concluir. Tente novamente.";
}
