import { describe, expect, it } from "vitest";
import { validateAddress, validateProfile } from "./account";
import { isAvailable, type Product } from "@/data/products";

const ok = {
  label: "Casa",
  cep: "01310-100",
  street: "Av. Paulista",
  number: "1000",
  complement: "",
  district: "Bela Vista",
  city: "São Paulo",
  state: "sp",
};

describe("conta do cliente", () => {
  it("aceita endereço completo (UF minúscula vira válida)", () => {
    expect(validateAddress(ok)).toEqual({});
  });
  it("CEP precisa de 8 números", () => {
    expect(validateAddress({ ...ok, cep: "0131" }).cep).toBeDefined();
  });
  it("UF precisa existir", () => {
    expect(validateAddress({ ...ok, state: "XX" }).state).toBeDefined();
  });
  it("telefone opcional, mas com DDD quando informado", () => {
    expect(validateProfile({ full_name: "Ana", phone: "" })).toEqual({});
    expect(validateProfile({ full_name: "Ana", phone: "9999-9999" }).phone).toBeDefined();
    expect(validateProfile({ full_name: "Ana", phone: "(11) 97171-4178" })).toEqual({});
  });
});

describe("estoque", () => {
  const base = {
    id: "1",
    name: "X",
    brand: "Y",
    category: "c",
    price: 1,
    unit: "un",
    emoji: "x",
  } as Product;
  it("sem controle de estoque = disponível; zero = esgotado", () => {
    expect(isAvailable({ ...base, stock: null })).toBe(true);
    expect(isAvailable({ ...base, stock: 3 })).toBe(true);
    expect(isAvailable({ ...base, stock: 0 })).toBe(false);
  });
});
