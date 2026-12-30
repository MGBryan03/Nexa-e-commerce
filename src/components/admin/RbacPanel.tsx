import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Check, Copy, ShieldAlert } from "lucide-react";
import {
  AdminCard,
  AdminEmpty,
  AdminError,
  AdminLoading,
  ConfirmDialog,
} from "@/components/admin/admin-ui";
import { useAuth } from "@/lib/auth";
import {
  ALL_PERMISSIONS,
  RBAC_ACTIONS,
  RBAC_RESOURCES,
  hasPermission,
  type RbacAction,
  type RbacResource,
} from "@/lib/rbac-core";
import {
  acceptEmployeeInvite,
  createRole,
  getMyAccess,
  inviteEmployee,
  listRbac,
  revokeEmployee,
  setEmployeeActive,
  setEmployeeRole,
  updateRolePermissions,
  type ListRbacResult,
  type RbacEmployee,
  type RbacRole,
} from "@/lib/rbac.functions";

/**
 * Fase 29 — painel de Funcionários e permissões + Logs e auditoria.
 *
 * Tudo vem das server functions de `@/lib/rbac.functions` (permissão
 * validada no servidor + RLS/RPCs da migration 0019); a UI só esconde/
 * desabilita o que o acesso efetivo não permite. Sem a migration
 * aplicada, mostra o aviso e a matriz do sistema em leitura — nenhum
 * funcionário, convite ou log é inventado.
 *
 * Token de convite aparece uma única vez, para copiar e entregar à
 * pessoa; ele não fica salvo em lugar nenhum desta tela.
 */

const input =
  "w-full rounded-md border border-input bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";
const btn =
  "inline-flex min-h-9 items-center justify-center gap-1.5 rounded-md bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground hover:bg-primary/90 disabled:pointer-events-none disabled:opacity-50";
const btn2 =
  "inline-flex min-h-9 items-center justify-center gap-1 rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted disabled:pointer-events-none disabled:opacity-50";
const btnDanger =
  "inline-flex min-h-9 items-center justify-center gap-1 rounded-md border border-destructive/50 px-3 py-1.5 text-sm text-destructive hover:bg-destructive/10 disabled:pointer-events-none disabled:opacity-50";
const th = "p-2 text-left font-semibold";
const td = "p-2 align-top";

const RESOURCE_LABELS: Record<RbacResource, string> = {
  dashboard: "Visão geral",
  products: "Produtos",
  categories: "Departamentos e categorias",
  stock: "Estoque",
  costs: "Custos",
  prices: "Preços",
  orders: "Pedidos",
  deliveries: "Entregas",
  customers: "Clientes",
  campaigns: "Promoções e campanhas",
  payments: "Pagamentos",
  refunds: "Reembolsos",
  media: "Mídia",
  integrations: "Integrações",
  employees: "Funcionários",
  audit: "Auditoria",
  settings: "Configurações",
  reports: "Relatórios e BI",
};

const ACTION_LABELS: Record<RbacAction, string> = {
  view: "ver",
  create: "criar",
  edit: "editar",
  archive: "arquivar",
  delete: "apagar",
  export: "exportar",
  approve: "aprovar",
  administer: "administrar",
};

const STATUS_LABELS: Record<RbacEmployee["status"], string> = {
  active: "Ativo",
  inactive: "Inativo",
  revoked: "Revogado",
};

const INVITE_STATUS_LABELS = {
  pending: "Pendente",
  accepted: "Aceito",
  expired: "Expirado",
  revoked: "Substituído",
} as const;

const AUDIT_ACTION_LABELS: Record<string, string> = {
  "rbac.seeded": "RBAC inicializado (migration)",
  "employee_invite.created": "Convite criado",
  "employee_invite.revoked": "Convite revogado",
  "employee_invite.accepted": "Convite aceito",
  "employee_access.updated": "Acesso de funcionário atualizado",
  "role_permission.granted": "Permissão concedida a cargo",
  "role_permission.revoked": "Permissão revogada de cargo",
};

function formatDate(value: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString("pt-BR");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Algo deu errado. Tente de novo.";
}

function useRbacList() {
  const fn = useServerFn(listRbac);
  return useQuery({
    queryKey: ["rbac", "list"],
    queryFn: () => fn(),
  });
}

function useMyAccess() {
  const fn = useServerFn(getMyAccess);
  return useQuery({
    queryKey: ["rbac", "my-access"],
    queryFn: () => fn(),
  });
}

// ---------------------------------------------------------------------------
// Checkboxes de permissões (criar/editar cargo)
// ---------------------------------------------------------------------------

function PermissionCheckboxes({
  selected,
  onChange,
  actorPermissions,
  disabled,
  idPrefix,
}: {
  selected: ReadonlySet<string>;
  onChange: (next: Set<string>) => void;
  /** Só concede o que o ator tem: checkbox fora do acesso fica travado. */
  actorPermissions: readonly string[];
  disabled?: boolean;
  idPrefix: string;
}) {
  const toggle = (permission: string, checked: boolean) => {
    const next = new Set(selected);
    if (checked) next.add(permission);
    else next.delete(permission);
    onChange(next);
  };
  return (
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
      {RBAC_RESOURCES.map((resource) => (
        <fieldset key={resource} className="rounded-lg border border-border p-3">
          <legend className="px-1 text-sm font-semibold">{RESOURCE_LABELS[resource]}</legend>
          <div className="flex flex-wrap gap-x-3 gap-y-1.5">
            {RBAC_ACTIONS.map((action) => {
              const permission = `${resource}.${action}`;
              const allowed = hasPermission(actorPermissions, permission);
              const id = `${idPrefix}-${permission}`;
              return (
                <label
                  key={permission}
                  htmlFor={id}
                  className={`inline-flex items-center gap-1.5 text-sm ${
                    allowed ? "" : "text-muted-foreground opacity-60"
                  }`}
                  title={
                    allowed
                      ? permission
                      : `${permission} — você não tem esta permissão, então não pode concedê-la`
                  }
                >
                  <input
                    id={id}
                    type="checkbox"
                    className="size-4"
                    checked={selected.has(permission)}
                    disabled={disabled || !allowed}
                    onChange={(e) => toggle(permission, e.target.checked)}
                  />
                  {ACTION_LABELS[action]}
                </label>
              );
            })}
          </div>
        </fieldset>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Matriz cargos × permissões (leitura)
// ---------------------------------------------------------------------------

function RoleMatrix({ roles }: { roles: RbacRole[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[720px] text-sm">
        <thead>
          <tr className="border-b border-border">
            <th scope="col" className={th}>
              Recurso
            </th>
            {roles.map((role) => (
              <th scope="col" key={role.slug} className={th}>
                {role.name}
                {!role.isSystem && (
                  <span className="ml-1 rounded-full bg-muted px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                    personalizado
                  </span>
                )}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {RBAC_RESOURCES.map((resource) => (
            <tr key={resource} className="border-b border-border/60">
              <td className={`${td} font-medium`}>{RESOURCE_LABELS[resource]}</td>
              {roles.map((role) => {
                const actions = RBAC_ACTIONS.filter((action) =>
                  role.permissions.includes(`${resource}.${action}`),
                );
                return (
                  <td
                    key={role.slug}
                    className={td}
                    title={
                      actions.length
                        ? actions.map((a) => `${resource}.${a}`).join(", ")
                        : "Sem acesso"
                    }
                  >
                    {actions.length ? (
                      <span className="text-xs">
                        {actions.map((a) => ACTION_LABELS[a]).join(", ")}
                      </span>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Painel principal
// ---------------------------------------------------------------------------

export function RbacPanel() {
  const { user } = useAuth();
  const qc = useQueryClient();
  const list = useRbacList();
  const access = useMyAccess();
  const [feedback, setFeedback] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ["rbac", "list"] });
    void qc.invalidateQueries({ queryKey: ["rbac", "my-access"] });
  };
  const onError = (error: unknown) => setFeedback({ kind: "error", text: errorMessage(error) });
  const onOk = (text: string) => {
    setFeedback({ kind: "ok", text });
    invalidate();
  };

  const inviteFn = useServerFn(inviteEmployee);
  const createRoleFn = useServerFn(createRole);
  const updateRoleFn = useServerFn(updateRolePermissions);
  const setRoleFn = useServerFn(setEmployeeRole);
  const setActiveFn = useServerFn(setEmployeeActive);
  const revokeFn = useServerFn(revokeEmployee);

  // Convite
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState("");
  const [inviteToken, setInviteToken] = useState<{ token: string; email: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const inviteMutation = useMutation({
    mutationFn: () => inviteFn({ data: { email: inviteEmail.trim(), roleSlug: inviteRole } }),
    onSuccess: (result) => {
      setInviteToken({ token: result.token, email: result.email });
      setCopied(false);
      setInviteEmail("");
      onOk(`Convite criado para ${result.email}. Copie o token abaixo — ele não aparece de novo.`);
    },
    onError,
  });

  // Funcionários
  const [roleDrafts, setRoleDrafts] = useState<Record<string, string>>({});
  const [revokeTarget, setRevokeTarget] = useState<RbacEmployee | null>(null);
  const employeeMutation = useMutation({
    mutationFn: async (action: {
      kind: "role" | "active" | "revoke";
      employee: RbacEmployee;
      roleSlug?: string;
      active?: boolean;
    }) => {
      if (action.kind === "role")
        return setRoleFn({
          data: { userId: action.employee.userId, roleSlug: action.roleSlug ?? "" },
        });
      if (action.kind === "active")
        return setActiveFn({
          data: { userId: action.employee.userId, active: action.active ?? false },
        });
      return revokeFn({ data: { userId: action.employee.userId } });
    },
    onSuccess: (_result, action) => {
      const who = action.employee.name ?? action.employee.email ?? "Funcionário";
      onOk(
        action.kind === "role"
          ? `Cargo de ${who} atualizado.`
          : action.kind === "active"
            ? `${who} ${action.active ? "ativado" : "desativado"}.`
            : `Acesso de ${who} revogado.`,
      );
    },
    onError,
  });

  // Editar cargo
  const [editSlug, setEditSlug] = useState("");
  const [editPermissions, setEditPermissions] = useState<Set<string> | null>(null);
  const updateRoleMutation = useMutation({
    mutationFn: () =>
      updateRoleFn({
        data: { roleSlug: editSlug, permissions: [...(editPermissions ?? [])] },
      }),
    onSuccess: (role) => onOk(`Permissões do cargo ${role.name} atualizadas.`),
    onError,
  });

  // Criar cargo personalizado
  const [newRoleName, setNewRoleName] = useState("");
  const [newRolePermissions, setNewRolePermissions] = useState<Set<string>>(new Set());
  const createRoleMutation = useMutation({
    mutationFn: () =>
      createRoleFn({
        data: { name: newRoleName.trim(), permissions: [...newRolePermissions] },
      }),
    onSuccess: (role) => {
      setNewRoleName("");
      setNewRolePermissions(new Set());
      onOk(`Cargo ${role.name} criado.`);
    },
    onError,
  });

  const data: ListRbacResult | undefined = list.data;
  const actorPermissions = useMemo(
    () => access.data?.permissions ?? [],
    [access.data?.permissions],
  );
  const editableRoles = (data?.roles ?? []).filter((r) => r.slug !== "proprietario");
  const editRole = editableRoles.find((r) => r.slug === editSlug) ?? null;
  const busy =
    inviteMutation.isPending ||
    employeeMutation.isPending ||
    updateRoleMutation.isPending ||
    createRoleMutation.isPending;

  if (list.isLoading) return <AdminLoading label="Carregando funcionários e permissões…" />;
  if (list.error || !data)
    return (
      <AdminError
        title="Não foi possível carregar funcionários e permissões"
        message={errorMessage(list.error)}
        onRetry={() => void list.refetch()}
      />
    );

  const canAdminister = data.canAdminister && data.migrationApplied;
  const roleName = (slug: string) => data.roles.find((r) => r.slug === slug)?.name ?? slug;

  return (
    <div className="space-y-4">
      {!data.migrationApplied && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm"
        >
          <ShieldAlert className="mt-0.5 size-5 shrink-0" aria-hidden />
          <p>
            <strong>Migration da Fase 29 (0019) ainda não aplicada neste ambiente.</strong> O acesso
            atual continua sendo o de administrador legado, com todas as permissões. A matriz abaixo
            é a definição dos cargos do sistema; convites, funcionários e auditoria só existem
            depois da migration — nada aqui é simulado.
          </p>
        </div>
      )}
      {data.migrationApplied && !data.canAdminister && (
        <p className="rounded-xl border border-border bg-card px-4 py-3 text-sm text-muted-foreground">
          Você pode ver a equipe e a matriz, mas não administrar funcionários (falta a permissão{" "}
          <code>employees.administer</code>). Convites pendentes também só aparecem para quem
          administra.
        </p>
      )}
      {access.data?.isLegacyAdmin && data.migrationApplied && (
        <p className="rounded-xl border border-border bg-card px-4 py-3 text-sm text-muted-foreground">
          Você entrou como administrador legado
          {access.data.roleSlug ? ` (cargo ${roleName(access.data.roleSlug)})` : ""} e mantém acesso
          total até o dono da loja ser promovido a proprietário.
        </p>
      )}
      {feedback && (
        <p
          role={feedback.kind === "error" ? "alert" : "status"}
          className={`rounded-xl border px-4 py-3 text-sm ${
            feedback.kind === "error"
              ? "border-destructive/40 bg-destructive/10"
              : "border-border bg-card"
          }`}
        >
          {feedback.text}
        </p>
      )}

      {/* Convidar */}
      <AdminCard
        title="Convidar funcionário"
        description="A pessoa entra com o e-mail convidado e aceita com o token. O token vale 72 horas, é de uso único e aparece uma só vez."
      >
        <div className="flex flex-wrap items-end gap-2">
          <label className="min-w-56 flex-1 text-sm">
            E-mail
            <input
              className={`${input} mt-1`}
              type="email"
              autoComplete="off"
              placeholder="pessoa@exemplo.com"
              value={inviteEmail}
              disabled={!canAdminister || busy}
              onChange={(e) => setInviteEmail(e.target.value)}
            />
          </label>
          <label className="min-w-44 text-sm">
            Cargo
            <select
              className={`${input} mt-1`}
              value={inviteRole}
              disabled={!canAdminister || busy}
              onChange={(e) => setInviteRole(e.target.value)}
            >
              <option value="">Escolha…</option>
              {data.roles.map((role) => (
                <option key={role.slug} value={role.slug}>
                  {role.name}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className={btn}
            disabled={!canAdminister || busy || !inviteEmail.trim() || !inviteRole}
            onClick={() => inviteMutation.mutate()}
          >
            Criar convite
          </button>
        </div>
        {inviteToken && (
          <div className="mt-3 rounded-lg border border-border bg-muted/40 p-3 text-sm">
            <p>
              Token para <strong>{inviteToken.email}</strong> — copie e entregue à pessoa agora.
              Depois de sair desta tela, ele não pode ser recuperado (só criando outro convite).
            </p>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <code className="min-w-0 flex-1 break-all rounded bg-background px-2 py-1.5 text-xs">
                {inviteToken.token}
              </code>
              <button
                type="button"
                className={btn2}
                onClick={() => {
                  void navigator.clipboard
                    ?.writeText(inviteToken.token)
                    .then(() => setCopied(true))
                    .catch(() => setCopied(false));
                }}
              >
                {copied ? (
                  <Check className="size-4" aria-hidden />
                ) : (
                  <Copy className="size-4" aria-hidden />
                )}
                {copied ? "Copiado" : "Copiar"}
              </button>
            </div>
          </div>
        )}
      </AdminCard>

      {/* Funcionários */}
      <AdminCard title="Funcionários">
        {data.employees.length === 0 ? (
          <AdminEmpty
            title="Nenhum funcionário ainda"
            description={
              data.migrationApplied
                ? "Convide a primeira pessoa acima; ela vira funcionária ao aceitar o convite."
                : "Funcionários aparecem aqui depois que a migration da Fase 29 for aplicada."
            }
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[680px] text-sm">
              <thead>
                <tr className="border-b border-border">
                  <th scope="col" className={th}>
                    Pessoa
                  </th>
                  <th scope="col" className={th}>
                    Cargo
                  </th>
                  <th scope="col" className={th}>
                    Status
                  </th>
                  <th scope="col" className={th}>
                    Ações
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.employees.map((employee) => {
                  const isSelf = employee.userId === user?.id;
                  const draft = roleDrafts[employee.userId] ?? employee.roleSlug;
                  return (
                    <tr key={employee.userId} className="border-b border-border/60">
                      <td className={td}>
                        <span className="font-medium">
                          {employee.name ?? employee.email ?? employee.userId}
                        </span>
                        {employee.name && employee.email && (
                          <span className="block text-xs text-muted-foreground">
                            {employee.email}
                          </span>
                        )}
                        {isSelf && (
                          <span className="block text-xs text-muted-foreground">você</span>
                        )}
                      </td>
                      <td className={td}>
                        <div className="flex items-center gap-1.5">
                          <select
                            aria-label={`Cargo de ${employee.name ?? employee.email ?? "funcionário"}`}
                            className="rounded-md border border-input bg-background px-2 py-1.5 text-sm disabled:opacity-50"
                            value={draft}
                            disabled={!canAdminister || busy || isSelf}
                            onChange={(e) =>
                              setRoleDrafts((prev) => ({
                                ...prev,
                                [employee.userId]: e.target.value,
                              }))
                            }
                          >
                            {data.roles.map((role) => (
                              <option key={role.slug} value={role.slug}>
                                {role.name}
                              </option>
                            ))}
                          </select>
                          {draft !== employee.roleSlug && (
                            <button
                              type="button"
                              className={btn2}
                              disabled={!canAdminister || busy || isSelf}
                              onClick={() =>
                                employeeMutation.mutate({
                                  kind: "role",
                                  employee,
                                  roleSlug: draft,
                                })
                              }
                            >
                              Salvar
                            </button>
                          )}
                        </div>
                      </td>
                      <td className={td}>
                        <span
                          className={`rounded-full px-2 py-0.5 text-xs font-semibold ${
                            employee.status === "active"
                              ? "bg-primary/15 text-primary"
                              : "bg-muted text-muted-foreground"
                          }`}
                        >
                          {STATUS_LABELS[employee.status]}
                        </span>
                      </td>
                      <td className={td}>
                        {isSelf ? (
                          <span className="text-xs text-muted-foreground">
                            próprio acesso não se altera aqui
                          </span>
                        ) : (
                          <div className="flex flex-wrap gap-1.5">
                            {employee.status !== "active" ? (
                              <button
                                type="button"
                                className={btn2}
                                disabled={!canAdminister || busy}
                                onClick={() =>
                                  employeeMutation.mutate({
                                    kind: "active",
                                    employee,
                                    active: true,
                                  })
                                }
                              >
                                Ativar
                              </button>
                            ) : (
                              <button
                                type="button"
                                className={btn2}
                                disabled={!canAdminister || busy}
                                onClick={() =>
                                  employeeMutation.mutate({
                                    kind: "active",
                                    employee,
                                    active: false,
                                  })
                                }
                              >
                                Desativar
                              </button>
                            )}
                            {employee.status !== "revoked" && (
                              <button
                                type="button"
                                className={btnDanger}
                                disabled={!data.canRevoke || busy}
                                title={
                                  data.canRevoke
                                    ? "Revogar o acesso de funcionário"
                                    : "Revogar exige a permissão employees.delete"
                                }
                                onClick={() => setRevokeTarget(employee)}
                              >
                                Revogar
                              </button>
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </AdminCard>

      {/* Convites */}
      <AdminCard title="Convites">
        {data.invites.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {data.migrationApplied
              ? canAdminister
                ? "Nenhum convite emitido ainda."
                : "Convites pendentes só são visíveis para quem administra funcionários."
              : "Convites aparecem aqui depois que a migration da Fase 29 for aplicada."}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[560px] text-sm">
              <thead>
                <tr className="border-b border-border">
                  <th scope="col" className={th}>
                    E-mail
                  </th>
                  <th scope="col" className={th}>
                    Cargo
                  </th>
                  <th scope="col" className={th}>
                    Status
                  </th>
                  <th scope="col" className={th}>
                    Expira
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.invites.map((invite) => (
                  <tr key={invite.id} className="border-b border-border/60">
                    <td className={td}>{invite.email}</td>
                    <td className={td}>{roleName(invite.roleSlug)}</td>
                    <td className={td}>{INVITE_STATUS_LABELS[invite.status]}</td>
                    <td className={td}>{formatDate(invite.expiresAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </AdminCard>

      {/* Matriz */}
      <AdminCard
        title="Matriz de cargos e permissões"
        description="Menor privilégio: o que não está listado, o cargo não tem. Proprietário tem acesso total e não é editável."
      >
        <RoleMatrix roles={data.roles} />
      </AdminCard>

      {/* Editar cargo */}
      <AdminCard
        title="Editar permissões de um cargo"
        description="Você só concede permissões que você mesmo tem. Cada concessão/revogação é auditada."
      >
        <label className="block max-w-sm text-sm">
          Cargo
          <select
            className={`${input} mt-1`}
            value={editSlug}
            disabled={!canAdminister || busy}
            onChange={(e) => {
              const slug = e.target.value;
              setEditSlug(slug);
              const role = editableRoles.find((r) => r.slug === slug);
              setEditPermissions(role ? new Set(role.permissions) : null);
            }}
          >
            <option value="">Escolha…</option>
            {editableRoles.map((role) => (
              <option key={role.slug} value={role.slug}>
                {role.name}
                {role.isSystem ? "" : " (personalizado)"}
              </option>
            ))}
          </select>
        </label>
        {editRole && editPermissions && (
          <>
            <div className="mt-3">
              <PermissionCheckboxes
                idPrefix="edit-role"
                selected={editPermissions}
                onChange={setEditPermissions}
                actorPermissions={actorPermissions}
                disabled={!canAdminister || busy}
              />
            </div>
            <button
              type="button"
              className={`${btn} mt-3`}
              disabled={!canAdminister || busy}
              onClick={() => updateRoleMutation.mutate()}
            >
              Salvar permissões de {editRole.name}
            </button>
          </>
        )}
      </AdminCard>

      {/* Criar cargo personalizado */}
      <AdminCard
        title="Criar cargo personalizado"
        description="Cargo novo com o recorte exato de permissões que você marcar (dentro do seu próprio acesso)."
      >
        <label className="block max-w-sm text-sm">
          Nome do cargo
          <input
            className={`${input} mt-1`}
            placeholder="Ex.: Conferente noturno"
            value={newRoleName}
            disabled={!canAdminister || busy}
            onChange={(e) => setNewRoleName(e.target.value)}
          />
        </label>
        <div className="mt-3">
          <PermissionCheckboxes
            idPrefix="new-role"
            selected={newRolePermissions}
            onChange={setNewRolePermissions}
            actorPermissions={actorPermissions}
            disabled={!canAdminister || busy}
          />
        </div>
        <button
          type="button"
          className={`${btn} mt-3`}
          disabled={!canAdminister || busy || newRoleName.trim().length < 2}
          onClick={() => createRoleMutation.mutate()}
        >
          Criar cargo
        </button>
        <p className="mt-2 text-xs text-muted-foreground">
          {newRolePermissions.size} de {ALL_PERMISSIONS.length} permissões marcadas.
        </p>
      </AdminCard>

      <ConfirmDialog
        open={revokeTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRevokeTarget(null);
        }}
        title="Revogar acesso de funcionário?"
        description={
          revokeTarget
            ? `${revokeTarget.name ?? revokeTarget.email ?? "Esta pessoa"} perde o acesso ao painel e volta a ser cliente comum. A conta de login não é apagada e o histórico fica na auditoria.`
            : undefined
        }
        confirmLabel="Revogar"
        onConfirm={async () => {
          if (!revokeTarget) return;
          await employeeMutation.mutateAsync({ kind: "revoke", employee: revokeTarget });
        }}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Logs e auditoria
// ---------------------------------------------------------------------------

export function AuditPanel() {
  const list = useRbacList();
  if (list.isLoading) return <AdminLoading label="Carregando auditoria…" />;
  if (list.error || !list.data)
    return (
      <AdminError
        title="Não foi possível carregar a auditoria"
        message={errorMessage(list.error)}
        onRetry={() => void list.refetch()}
      />
    );
  const data = list.data;
  return (
    <div className="space-y-4">
      {!data.migrationApplied && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm"
        >
          <ShieldAlert className="mt-0.5 size-5 shrink-0" aria-hidden />
          <p>
            <strong>Migration da Fase 29 (0019) ainda não aplicada neste ambiente.</strong> A
            auditoria de funcionários, cargos e convites começa a ser gravada depois dela — nenhum
            log é inventado aqui.
          </p>
        </div>
      )}
      <AdminCard
        title="Auditoria de acesso"
        description="Registro imutável de convites, cargos e permissões (mais recentes primeiro)."
      >
        {data.audit.length === 0 ? (
          <AdminEmpty
            title="Nenhum registro ainda"
            description="Convites, trocas de cargo e mudanças de permissão aparecem aqui."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] text-sm">
              <thead>
                <tr className="border-b border-border">
                  <th scope="col" className={th}>
                    Quando
                  </th>
                  <th scope="col" className={th}>
                    Ação
                  </th>
                  <th scope="col" className={th}>
                    Detalhes
                  </th>
                  <th scope="col" className={th}>
                    Autor
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.audit.map((entry) => (
                  <tr key={entry.id} className="border-b border-border/60">
                    <td className={`${td} whitespace-nowrap`}>{formatDate(entry.createdAt)}</td>
                    <td className={td}>
                      {AUDIT_ACTION_LABELS[entry.action] ?? entry.action}
                      <span className="block text-xs text-muted-foreground">{entry.action}</span>
                    </td>
                    <td className={td}>
                      {entry.details ? (
                        <span className="text-xs">
                          {Object.entries(entry.details)
                            .map(([k, v]) => `${k}: ${String(v)}`)
                            .join(" · ")}
                        </span>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className={`${td} text-xs text-muted-foreground`}>
                      {entry.actorUserId ? `${entry.actorUserId.slice(0, 8)}…` : "sistema"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </AdminCard>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Aceite de convite (quem ainda não é funcionário)
// ---------------------------------------------------------------------------

export function AcceptInviteForm({ onAccepted }: { onAccepted?: () => void }) {
  const acceptFn = useServerFn(acceptEmployeeInvite);
  const [token, setToken] = useState("");
  const [feedback, setFeedback] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const mutation = useMutation({
    mutationFn: () => acceptFn({ data: { token: token.trim() } }),
    onSuccess: () => {
      setFeedback({ kind: "ok", text: "Convite aceito. Seu acesso de funcionário está ativo." });
      setToken("");
      onAccepted?.();
    },
    onError: (error) => setFeedback({ kind: "error", text: errorMessage(error) }),
  });
  return (
    <div className="mx-auto max-w-md rounded-xl border border-border bg-card p-4 text-left">
      <h2 className="text-base font-semibold">Recebeu um convite da loja?</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        Cole o token do convite para ativar seu acesso de funcionário. É preciso estar logado com o
        e-mail convidado.
      </p>
      <label className="mt-3 block text-sm">
        Token do convite
        <input
          className={`${input} mt-1`}
          autoComplete="off"
          value={token}
          disabled={mutation.isPending}
          onChange={(e) => setToken(e.target.value)}
        />
      </label>
      <button
        type="button"
        className={`${btn} mt-3`}
        disabled={mutation.isPending || token.trim().length < 16}
        onClick={() => mutation.mutate()}
      >
        Aceitar convite
      </button>
      {feedback && (
        <p
          role={feedback.kind === "error" ? "alert" : "status"}
          className={`mt-3 text-sm ${feedback.kind === "error" ? "text-destructive" : ""}`}
        >
          {feedback.text}
        </p>
      )}
    </div>
  );
}
