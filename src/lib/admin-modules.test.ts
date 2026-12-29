import { describe, expect, it } from "vitest";
import {
  ADMIN_MODULES,
  DEFAULT_ADMIN_MODULE,
  getAdminModule,
  isAdminModuleKey,
  resolveAdminModule,
} from "./admin-modules";

const EXPECTED_ORDER = [
  "visao-geral",
  "pedidos",
  "produtos",
  "departamentos-categorias",
  "estoque",
  "clientes",
  "promocoes",
  "entregas",
  "financeiro",
  "fidelidade-recorrencias",
  "midia",
  "notificacoes",
  "relatorios",
  "integracoes",
  "funcionarios-permissoes",
  "logs-auditoria",
  "configuracoes",
];

const UNAVAILABLE = [
  "clientes",
  "fidelidade-recorrencias",
  "notificacoes",
  "relatorios",
  "funcionarios-permissoes",
  "logs-auditoria",
];

describe("registry de módulos do admin", () => {
  it("mantém a ordem combinada da navegação", () => {
    expect(ADMIN_MODULES.map((m) => m.key)).toEqual(EXPECTED_ORDER);
  });

  it("não repete chave e todo módulo tem rótulo", () => {
    expect(new Set(ADMIN_MODULES.map((m) => m.key)).size).toBe(ADMIN_MODULES.length);
    for (const m of ADMIN_MODULES) expect(m.label.trim().length).toBeGreaterThan(0);
  });

  it("indisponíveis não têm painel/componente e explicam o motivo", () => {
    const unavailable = ADMIN_MODULES.filter((m) => !m.available);
    expect(unavailable.map((m) => m.key)).toEqual(UNAVAILABLE);
    for (const m of unavailable) {
      expect(m.panel).toBeNull();
      expect(m.unavailableReason?.trim().length).toBeGreaterThan(0);
    }
  });

  it("disponíveis apontam para painel real, sem motivo de indisponibilidade", () => {
    for (const m of ADMIN_MODULES.filter((x) => x.available)) {
      expect(m.panel).not.toBeNull();
      expect(m.unavailableReason).toBeUndefined();
    }
  });

  it("produtos e departamentos compartilham o painel, com seção inicial distinta", () => {
    expect(getAdminModule("produtos").panel).toBe("products");
    expect(getAdminModule("produtos").initialSection).toBe("products");
    expect(getAdminModule("departamentos-categorias").panel).toBe("products");
    expect(getAdminModule("departamentos-categorias").initialSection).toBe("categories");
  });

  it("chave válida disponível resolve para ela mesma", () => {
    expect(resolveAdminModule("pedidos")).toBe("pedidos");
    expect(resolveAdminModule("configuracoes")).toBe("configuracoes");
    expect(isAdminModuleKey("estoque")).toBe(true);
  });

  it("chave inválida cai no módulo padrão", () => {
    for (const bad of ["", "dash", "produtos ", "PRODUTOS", null, undefined, 42, {}, []]) {
      expect(resolveAdminModule(bad)).toBe(DEFAULT_ADMIN_MODULE);
      expect(isAdminModuleKey(bad)).toBe(false);
    }
  });

  it("módulo indisponível também cai no padrão (sem tela falsa)", () => {
    for (const key of UNAVAILABLE) {
      expect(isAdminModuleKey(key)).toBe(true);
      expect(resolveAdminModule(key)).toBe(DEFAULT_ADMIN_MODULE);
    }
  });
});
