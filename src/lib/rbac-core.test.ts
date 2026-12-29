import { describe, expect, it } from "vitest";
import {
  ALL_PERMISSIONS,
  RBAC_ACTIONS,
  RBAC_RESOURCES,
  RBAC_ROLES,
  ROLE_PERMISSIONS,
  canManageRole,
  hasPermission,
  isPermission,
  isRbacRoleSlug,
  permissionsForRole,
  type Permission,
  type RbacRoleSlug,
} from "./rbac-core";

function allowed(role: RbacRoleSlug, permissions: Permission[]) {
  for (const permission of permissions) {
    expect(hasPermission(permissionsForRole(role), permission), `${role} ${permission}`).toBe(true);
  }
}

function denied(role: RbacRoleSlug, permissions: Permission[]) {
  for (const permission of permissions) {
    expect(hasPermission(permissionsForRole(role), permission), `${role} ${permission}`).toBe(
      false,
    );
  }
}

describe("catálogo RBAC", () => {
  it("tem os recursos, ações e cargos da Fase 29, sem duplicatas", () => {
    expect(RBAC_RESOURCES).toEqual([
      "dashboard",
      "products",
      "categories",
      "stock",
      "costs",
      "prices",
      "orders",
      "deliveries",
      "customers",
      "campaigns",
      "payments",
      "refunds",
      "media",
      "integrations",
      "employees",
      "audit",
      "settings",
      "reports",
    ]);
    expect(RBAC_ACTIONS).toEqual([
      "view",
      "create",
      "edit",
      "archive",
      "delete",
      "export",
      "approve",
      "administer",
    ]);
    expect(RBAC_ROLES).toEqual([
      "proprietario",
      "gerente",
      "administrador",
      "estoquista",
      "separador",
      "financeiro",
      "atendimento",
      "entregador",
      "marketing",
    ]);
    expect(new Set(ALL_PERMISSIONS).size).toBe(RBAC_RESOURCES.length * RBAC_ACTIONS.length);
  });

  it("isPermission aceita só resource.action do catálogo", () => {
    expect(isPermission("orders.view")).toBe(true);
    expect(isPermission("employees.administer")).toBe(true);
    for (const bad of [
      "",
      "orders",
      "orders.fly",
      "unknown.view",
      "orders.view.extra",
      "ORDERS.VIEW",
      " orders.view",
      null,
      undefined,
      42,
      {},
    ]) {
      expect(isPermission(bad)).toBe(false);
    }
  });

  it("toda permissão da matriz é válida e sem duplicatas por cargo", () => {
    for (const role of RBAC_ROLES) {
      const permissions = ROLE_PERMISSIONS[role];
      expect(permissions.length).toBeGreaterThan(0);
      expect(new Set(permissions).size).toBe(permissions.length);
      for (const permission of permissions) expect(isPermission(permission)).toBe(true);
    }
  });

  it("cargo desconhecido não ganha permissão nenhuma (fail-closed)", () => {
    for (const bad of ["admin", "proprietário", "", null, undefined, 42]) {
      expect(isRbacRoleSlug(bad)).toBe(false);
      expect(permissionsForRole(bad)).toEqual([]);
    }
    expect(isRbacRoleSlug("gerente")).toBe(true);
  });

  it("hasPermission é fail-closed para conjunto ausente ou permissão inválida", () => {
    expect(hasPermission(null, "orders.view")).toBe(false);
    expect(hasPermission(undefined, "orders.view")).toBe(false);
    expect(hasPermission([], "orders.view")).toBe(false);
    expect(hasPermission(["orders.view"], "orders.fly")).toBe(false);
    expect(hasPermission(new Set(["orders.view"]), "orders.view")).toBe(true);
  });
});

describe("matriz de cargos (menor privilégio)", () => {
  it("proprietário tem tudo", () => {
    expect(permissionsForRole("proprietario")).toEqual(ALL_PERMISSIONS);
    allowed("proprietario", ["costs.view", "employees.administer", "settings.administer"]);
  });

  it("administrador tem quase tudo, mas não administra nem exclui funcionários", () => {
    allowed("administrador", [
      "dashboard.view",
      "costs.view",
      "costs.edit",
      "payments.approve",
      "refunds.approve",
      "integrations.administer",
      "settings.administer",
      "employees.view",
      "employees.create",
      "employees.edit",
      "audit.view",
    ]);
    denied("administrador", ["employees.administer", "employees.delete"]);
    expect(permissionsForRole("administrador")).toHaveLength(ALL_PERMISSIONS.length - 2);
  });

  it("gerente opera a loja sem custo, sem delete/administer e sem aprovar financeiro", () => {
    allowed("gerente", [
      "dashboard.view",
      "products.create",
      "products.edit",
      "categories.edit",
      "stock.edit",
      "stock.approve",
      "prices.view",
      "prices.edit",
      "orders.edit",
      "orders.approve",
      "deliveries.edit",
      "customers.edit",
      "campaigns.edit",
      "payments.view",
      "refunds.view",
      "media.edit",
      "employees.view",
      "audit.view",
      "settings.view",
    ]);
    denied("gerente", [
      "costs.view",
      "costs.export",
      "payments.approve",
      "refunds.approve",
      "employees.create",
      "employees.edit",
      "employees.administer",
      "settings.edit",
      "integrations.edit",
    ]);
    for (const permission of permissionsForRole("gerente")) {
      expect(permission.endsWith(".delete")).toBe(false);
      expect(permission.endsWith(".administer")).toBe(false);
    }
  });

  it("financeiro vê/exporta/aprova payments, refunds e costs — sem operar a loja", () => {
    allowed("financeiro", [
      "dashboard.view",
      "orders.view",
      "orders.export",
      "costs.view",
      "costs.export",
      "costs.approve",
      "payments.view",
      "payments.export",
      "payments.approve",
      "refunds.view",
      "refunds.export",
      "refunds.approve",
    ]);
    denied("financeiro", [
      "payments.create",
      "payments.edit",
      "payments.delete",
      "refunds.edit",
      "costs.edit",
      "products.edit",
      "stock.view",
      "employees.view",
      "settings.view",
      "campaigns.view",
    ]);
  });

  it("estoquista só vê produtos e estoque", () => {
    expect(permissionsForRole("estoquista")).toEqual(["products.view", "stock.view"]);
    denied("estoquista", ["stock.edit", "costs.view", "orders.view", "dashboard.view"]);
  });

  it("separador vê/edita pedidos (com produtos/estoque de apoio)", () => {
    allowed("separador", ["orders.view", "orders.edit", "products.view", "stock.view"]);
    denied("separador", [
      "orders.create",
      "orders.archive",
      "orders.export",
      "orders.approve",
      "customers.view",
      "payments.view",
      "costs.view",
      "stock.edit",
    ]);
  });

  it("atendimento cuida de pedidos e clientes, sem financeiro de aprovação", () => {
    allowed("atendimento", [
      "dashboard.view",
      "orders.view",
      "orders.create",
      "orders.edit",
      "customers.view",
      "customers.create",
      "customers.edit",
      "deliveries.view",
      "payments.view",
      "refunds.create",
    ]);
    denied("atendimento", [
      "orders.export",
      "orders.approve",
      "customers.export",
      "customers.delete",
      "payments.approve",
      "refunds.approve",
      "costs.view",
      "stock.view",
      "employees.view",
    ]);
  });

  it("entregador só vê/edita entregas", () => {
    expect(permissionsForRole("entregador")).toEqual(["deliveries.view", "deliveries.edit"]);
    denied("entregador", ["orders.view", "customers.view", "dashboard.view", "deliveries.export"]);
  });

  it("marketing gerencia campanhas e mídia e vê produtos, sem PII nem custo", () => {
    allowed("marketing", [
      "dashboard.view",
      "products.view",
      "categories.view",
      "campaigns.view",
      "campaigns.create",
      "campaigns.edit",
      "campaigns.archive",
      "media.view",
      "media.create",
      "media.edit",
    ]);
    denied("marketing", [
      "products.edit",
      "prices.edit",
      "customers.view",
      "customers.export",
      "orders.view",
      "costs.view",
      "campaigns.delete",
      "campaigns.approve",
      "media.delete",
    ]);
  });

  it("custo, employees.administer e settings.administer ficam restritos", () => {
    const withCosts = RBAC_ROLES.filter((role) =>
      hasPermission(permissionsForRole(role), "costs.view"),
    );
    expect(withCosts).toEqual(["proprietario", "administrador", "financeiro"]);
    const withEmployeesAdminister = RBAC_ROLES.filter((role) =>
      hasPermission(permissionsForRole(role), "employees.administer"),
    );
    expect(withEmployeesAdminister).toEqual(["proprietario"]);
    const withSettingsAdminister = RBAC_ROLES.filter((role) =>
      hasPermission(permissionsForRole(role), "settings.administer"),
    );
    expect(withSettingsAdminister).toEqual(["proprietario", "administrador"]);
  });
});

describe("canManageRole (anti-elevação)", () => {
  it("proprietário concede qualquer conjunto válido, inclusive outro proprietário", () => {
    expect(canManageRole(permissionsForRole("proprietario"), "proprietario", ALL_PERMISSIONS)).toBe(
      true,
    );
    expect(canManageRole([], "proprietario", ["employees.administer"])).toBe(true);
    expect(canManageRole(null, "proprietario", [])).toBe(true);
  });

  it("ninguém concede permissão inválida, nem o proprietário", () => {
    expect(canManageRole(ALL_PERMISSIONS, "proprietario", ["orders.fly"])).toBe(false);
    expect(canManageRole(ALL_PERMISSIONS, "administrador", ["unknown.view"])).toBe(false);
  });

  it("não-proprietário só concede subconjunto do que tem", () => {
    const gerente = permissionsForRole("gerente");
    expect(canManageRole(gerente, "gerente", permissionsForRole("separador"))).toBe(true);
    expect(canManageRole(gerente, "gerente", gerente)).toBe(true);
    expect(canManageRole(gerente, "gerente", [])).toBe(true);
    // Elevação: gerente não tem custo nem employees.administer para conceder.
    expect(canManageRole(gerente, "gerente", ["costs.view"])).toBe(false);
    expect(canManageRole(gerente, "gerente", permissionsForRole("financeiro"))).toBe(false);
    expect(canManageRole(gerente, "gerente", permissionsForRole("proprietario"))).toBe(false);
  });

  it("administrador não cria proprietário nem concede employees.administer", () => {
    const administrador = permissionsForRole("administrador");
    expect(canManageRole(administrador, "administrador", permissionsForRole("gerente"))).toBe(true);
    expect(canManageRole(administrador, "administrador", permissionsForRole("proprietario"))).toBe(
      false,
    );
    expect(canManageRole(administrador, "administrador", ["employees.administer"])).toBe(false);
    expect(canManageRole(administrador, "administrador", ["employees.delete"])).toBe(false);
  });

  it("ator sem permissões (ou slug desconhecido) não concede nada", () => {
    expect(canManageRole([], "entregador", ["deliveries.view"])).toBe(false);
    expect(canManageRole(null, null, ["deliveries.view"])).toBe(false);
    expect(canManageRole(undefined, "desconhecido", ["orders.view"])).toBe(false);
    // Conjunto vazio é subconjunto de qualquer um: não eleva ninguém.
    expect(canManageRole([], "entregador", [])).toBe(true);
  });

  it("cargo operacional não concede cargo acima do seu recorte", () => {
    expect(
      canManageRole(
        permissionsForRole("atendimento"),
        "atendimento",
        permissionsForRole("financeiro"),
      ),
    ).toBe(false);
    expect(
      canManageRole(
        permissionsForRole("financeiro"),
        "financeiro",
        permissionsForRole("atendimento"),
      ),
    ).toBe(false);
    expect(
      canManageRole(permissionsForRole("marketing"), "marketing", permissionsForRole("entregador")),
    ).toBe(false);
  });
});
