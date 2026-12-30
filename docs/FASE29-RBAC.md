# Fase 29 — RBAC, funcionários e controle de acesso

Contrato: permissões `recurso.ação` (17 recursos × 8 ações) em
`src/lib/rbac-core.ts`, matriz de menor privilégio para proprietário,
gerente, administrador, estoquista, separador, financeiro, atendimento,
entregador e marketing, mais cargos personalizados. Custo só
proprietário/administrador/financeiro; `employees.administer` só
proprietário (admin legado é exceção de migração, não cargo).

Camadas: UI filtra módulos por permissão (rota direta sem permissão cai
no primeiro módulo permitido), servidor valida com `assertPermission`
(fallback admin legado) e anti-elevação por subconjunto, migration
`0019` traz tabelas/RPCs/RLS/guards/auditoria imutável e storage de mídia
por `media.create/edit/delete` ou admin legado. Convite por token
(SHA-256, expira, uso único, e-mail confere), sem autoatribuição pública;
ninguém altera o próprio cargo/status; último proprietário ativo
protegido.

Estado: migration `0019` **aplicada** (cadeia `0000`–`0034` aplicada;
`main` `e7c7132` na auditoria final de 30/12/2026). Admin legado mantém
acesso total como exceção de migração; backfill transformou admin legado
em administrador e ninguém virou proprietário automaticamente. Troca
das policies de domínio `has_role(admin)` por `has_permission` segue
gradual, recurso a recurso — funcionário não-admin ainda não opera todos
os painéis, nada simulado. A `0035` (não aplicada) adiciona gate AAL2
em `has_role`/`has_permission`/`is_platform_admin` **só** com rollout
`enforce` (nasce `report`, sem travar contas atuais) e o helper de
servidor `MFA_ENFORCEMENT=off|report|enforce` (padrão `report`) em
`assertPermission`/`assertPlatformAdmin`.
