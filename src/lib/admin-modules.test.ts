import { describe, expect, it } from "vitest";
import {
  ADMIN_MODULES,
  DEFAULT_ADMIN_MODULE,
  accessibleAdminModules,
  canAccessAdminModule,
  getAdminModule,
  isAdminModuleKey,
  resolveAdminModule,
  type AdminModuleKey,
} from "./admin-modules";
import { isPermission, permissionsForRole } from "./rbac-core";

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
  "saas-superadmin",
  "configuracoes",
];

// Fase 29: funcionários/permissões e logs/auditoria ganharam painel real.
// Fase 32: fidelidade e recorrências ganhou painel real (LoyaltyPanel).
// Fase 33: clientes e notificações ganharam o painel CRM (CrmPanel).
// Fase 34: relatórios ganhou o painel de inteligência do assistente.
const UNAVAILABLE: string[] = [];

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

  it("funcionários e logs estão disponíveis nos painéis rbac/audit (Fase 29)", () => {
    expect(getAdminModule("funcionarios-permissoes")).toMatchObject({
      available: true,
      panel: "rbac",
      requiredPermission: "employees.view",
    });
    expect(getAdminModule("logs-auditoria")).toMatchObject({
      available: true,
      panel: "audit",
      requiredPermission: "audit.view",
    });
    expect(resolveAdminModule("funcionarios-permissoes")).toBe("funcionarios-permissoes");
    expect(resolveAdminModule("logs-auditoria")).toBe("logs-auditoria");
  });

  it("clientes e notificações compartilham o painel crm, com seção inicial distinta (Fase 33)", () => {
    expect(getAdminModule("clientes")).toMatchObject({
      available: true,
      panel: "crm",
      requiredPermission: "customers.view",
      initialSection: "customers",
    });
    expect(getAdminModule("notificacoes")).toMatchObject({
      available: true,
      panel: "crm",
      requiredPermission: "campaigns.view",
      initialSection: "notifications",
    });
    expect(resolveAdminModule("clientes")).toBe("clientes");
    expect(resolveAdminModule("notificacoes")).toBe("notificacoes");
    // Marketing abre notificações (campaigns.view), mas não clientes (PII).
    expect(canAccessAdminModule("notificacoes", permissionsForRole("marketing"))).toBe(true);
    expect(canAccessAdminModule("clientes", permissionsForRole("marketing"))).toBe(false);
    expect(canAccessAdminModule("clientes", permissionsForRole("atendimento"))).toBe(true);
    expect(canAccessAdminModule("notificacoes", permissionsForRole("atendimento"))).toBe(false);
  });

  it("fidelidade e recorrências está disponível no painel loyalty (Fase 32)", () => {
    expect(getAdminModule("fidelidade-recorrencias")).toMatchObject({
      available: true,
      panel: "loyalty",
      requiredPermission: "customers.view",
    });
    expect(resolveAdminModule("fidelidade-recorrencias")).toBe("fidelidade-recorrencias");
    expect(canAccessAdminModule("fidelidade-recorrencias", permissionsForRole("gerente"))).toBe(
      true,
    );
    expect(canAccessAdminModule("fidelidade-recorrencias", permissionsForRole("entregador"))).toBe(
      false,
    );
  });

  it("todo módulo declara requiredPermission válida do RBAC", () => {
    const expected: Partial<Record<AdminModuleKey, string>> = {
      "visao-geral": "dashboard.view",
      pedidos: "orders.view",
      produtos: "products.view",
      "departamentos-categorias": "categories.view",
      estoque: "stock.view",
      clientes: "customers.view",
      promocoes: "campaigns.view",
      entregas: "deliveries.approve",
      financeiro: "payments.view",
      "fidelidade-recorrencias": "customers.view",
      midia: "media.view",
      notificacoes: "campaigns.view",
      relatorios: "reports.view",
      integracoes: "integrations.view",
      "funcionarios-permissoes": "employees.view",
      "logs-auditoria": "audit.view",
      "saas-superadmin": "settings.administer",
      configuracoes: "settings.view",
    };
    for (const m of ADMIN_MODULES) {
      expect(isPermission(m.requiredPermission), m.key).toBe(true);
      if (expected[m.key]) expect(m.requiredPermission).toBe(expected[m.key]);
    }
  });

  it("chave válida disponível resolve para ela mesma (legado, sem permissões)", () => {
    expect(resolveAdminModule("pedidos")).toBe("pedidos");
    expect(resolveAdminModule("configuracoes")).toBe("configuracoes");
    expect(isAdminModuleKey("estoque")).toBe(true);
  });

  it("chave inválida cai no módulo padrão (legado, sem permissões)", () => {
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

describe("acesso por permissão (Fase 29)", () => {
  it("canAccessAdminModule exige módulo disponível + requiredPermission", () => {
    const gerente = permissionsForRole("gerente");
    expect(canAccessAdminModule("pedidos", gerente)).toBe(true);
    expect(canAccessAdminModule(getAdminModule("financeiro"), gerente)).toBe(true);
    expect(canAccessAdminModule("integracoes", gerente)).toBe(true);
    // Indisponível não abre nem com a permissão (sem tela falsa).
    expect(canAccessAdminModule("clientes", permissionsForRole("proprietario"))).toBe(true);
    expect(canAccessAdminModule("relatorios", permissionsForRole("proprietario"))).toBe(true);
  });

  it("canAccessAdminModule é fail-closed sem permissão", () => {
    expect(canAccessAdminModule("visao-geral", [])).toBe(false);
    expect(canAccessAdminModule("visao-geral", null)).toBe(false);
    expect(canAccessAdminModule("visao-geral", undefined)).toBe(false);
    expect(canAccessAdminModule("financeiro", permissionsForRole("entregador"))).toBe(false);
    expect(canAccessAdminModule("funcionarios-permissoes", permissionsForRole("marketing"))).toBe(
      false,
    );
    expect(canAccessAdminModule("logs-auditoria", permissionsForRole("atendimento"))).toBe(false);
  });

  it("accessibleAdminModules lista só o que o cargo abre, na ordem da navegação", () => {
    // Entregador usa /entregador (próprias entregas), não o painel admin:
    // deliveries.view/edit não abre fila/config/entregadores da loja.
    expect(accessibleAdminModules(permissionsForRole("entregador"))).toEqual([]);
    expect(accessibleAdminModules(permissionsForRole("estoquista")).map((m) => m.key)).toEqual([
      "produtos",
      "estoque",
    ]);
    expect(accessibleAdminModules([])).toEqual([]);
    const proprietario = accessibleAdminModules(permissionsForRole("proprietario")).map(
      (m) => m.key,
    );
    expect(proprietario).toContain("funcionarios-permissoes");
    expect(proprietario).toContain("logs-auditoria");
    expect(proprietario).toContain("clientes");
    expect(proprietario).toContain("notificacoes");
    expect(proprietario).toContain("relatorios");
  });

  it("rota permitida resolve para ela mesma com permissões", () => {
    expect(resolveAdminModule("entregas", permissionsForRole("gerente"))).toBe("entregas");
    expect(resolveAdminModule("financeiro", permissionsForRole("financeiro"))).toBe("financeiro");
    expect(resolveAdminModule("promocoes", permissionsForRole("marketing"))).toBe("promocoes");
    expect(resolveAdminModule("funcionarios-permissoes", permissionsForRole("gerente"))).toBe(
      "funcionarios-permissoes",
    );
    expect(resolveAdminModule("logs-auditoria", permissionsForRole("administrador"))).toBe(
      "logs-auditoria",
    );
  });

  it("rota sem permissão cai no primeiro módulo permitido, não no padrão cego", () => {
    // Entregador não abre módulo admin; cai no padrão negado, sem vazar fila.
    expect(resolveAdminModule("financeiro", permissionsForRole("entregador"))).toBe(
      DEFAULT_ADMIN_MODULE,
    );
    expect(canAccessAdminModule("entregas", permissionsForRole("entregador"))).toBe(false);
    expect(resolveAdminModule("configuracoes", permissionsForRole("estoquista"))).toBe("produtos");
    expect(resolveAdminModule("funcionarios-permissoes", permissionsForRole("separador"))).toBe(
      "pedidos",
    );
    expect(resolveAdminModule("logs-auditoria", permissionsForRole("marketing"))).toBe(
      "visao-geral",
    );
  });

  it("chave inválida ou indisponível com permissões cai no primeiro permitido", () => {
    expect(resolveAdminModule("nao-existe", permissionsForRole("entregador"))).toBe(
      DEFAULT_ADMIN_MODULE,
    );
    expect(resolveAdminModule(null, permissionsForRole("estoquista"))).toBe("produtos");
    expect(resolveAdminModule("clientes", permissionsForRole("proprietario"))).toBe("clientes");
    expect(resolveAdminModule("clientes", permissionsForRole("marketing"))).toBe("visao-geral");
    expect(resolveAdminModule("relatorios", permissionsForRole("financeiro"))).toBe("relatorios");
  });

  it("sem nenhum módulo permitido cai no padrão, mas o acesso continua negado", () => {
    expect(resolveAdminModule("pedidos", [])).toBe(DEFAULT_ADMIN_MODULE);
    expect(resolveAdminModule("pedidos", null)).toBe(DEFAULT_ADMIN_MODULE);
    expect(canAccessAdminModule(DEFAULT_ADMIN_MODULE, [])).toBe(false);
  });
});
