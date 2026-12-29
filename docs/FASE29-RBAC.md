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

Estado: migration `0019` **não aplicada** — entra na fila de homologação
`0008`–`0019`. Até lá, admin atual mantém acesso total
(`migrationApplied=false`) e mutações RBAC são erro honesto. Backfill
transforma admin legado em administrador; ninguém vira proprietário
automaticamente. Troca das policies de domínio `has_role(admin)` por
`has_permission` é gradual, recurso a recurso, junto da homologação —
funcionário não-admin ainda não opera todos os painéis, nada simulado.
