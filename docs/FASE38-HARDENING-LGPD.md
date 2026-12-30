# Fase 38 — Hardening de segurança, privacidade, LGPD e infraestrutura

Auditoria em 29/12/2026 sobre `e356885` (auth/RLS/RPC, app/secrets/deps,
LGPD/operação) e correções aplicadas. **Não afirma conformidade LGPD
automática** — política/termos são rascunho para validação jurídica e
aprovação do estabelecimento.

## Riscos encontrados e correções

| Gravidade  | Achado                                                                                     | Correção                                                                                                                                                                                                                       |
| ---------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Alta       | Revogar funcionário mantinha admin legado total e permitia auto-reativação                 | Trigger `0030`: inactive/revoked apaga `user_roles.admin` e desativa platform/store                                                                                                                                            |
| Alta       | Cliente comum reservava estoque até 7 dias via endpoint sem uso                            | `reserveStock` só equipe; TTL máx. 30 min                                                                                                                                                                                      |
| Alta       | Sem MFA nas contas totais; senhas transitórias                                             | Enrollment TOTP + revogar outras sessões em Minha conta → Segurança e dados; **trocar senhas e ativar MFA nas duas contas antes de publicar**; enforcement AAL2 no servidor fica pendente até ambos enrolarem (evitar lockout) |
| Média-alta | XSS armazenado via JSON-LD (`</script>` em nome de produto importado)                      | Escape `<>&` em `jsonLdScript`                                                                                                                                                                                                 |
| Média-alta | Rate limit com IP forjável e fail-open                                                     | Só `cf-connecting-ip`; erro do antiabuso = fail-closed                                                                                                                                                                         |
| Média      | `validateCoupon` sem limite (enumeração)                                                   | 20/10min por IP confiável                                                                                                                                                                                                      |
| Média      | `getCatalog` completo como endpoint público                                                | Virou função interna do servidor (assistente)                                                                                                                                                                                  |
| Média      | RPCs anon de escrita (quota assistente, termo de busca)                                    | EXECUTE só `service_role` (`0030`)                                                                                                                                                                                             |
| Média      | Sem headers de segurança; sessão em localStorage                                           | CSP/nosniff/frame DENY/referrer/permissions/COOP/HSTS(https) em toda resposta; cookie httpOnly fica como evolução                                                                                                              |
| Média      | Senha mínima 6, sem aceite de termos                                                       | Mín. 10 letras+números (cadastro/reset); aceite versionado 2026-12-29 no cadastro; política/termos expandidos em `/sobre`                                                                                                      |
| Baixa      | Banner `link_url` sem esquema, CSV conciliação sem anti-fórmula, SW push aceitava `//evil` | Validação https/interno, escape de fórmula, caminho interno validado                                                                                                                                                           |
| Baixa      | `.env` versionado (só publishable)                                                         | `.gitignore` cobre `.env*` + `.env.example`; arquivo tracked só com chave pública — remover do índice no próximo push com deleção suportada                                                                                    |

Verificado correto: 97 tabelas com RLS, nenhuma escrita anon, preço/cupom/
estoque recalculados no servidor, CSRF middleware + Bearer, tokens só hash,
bucket só raster ≤8MB, nenhum secret em código/bundle/histórico (só
publishable). Dependências: `bun audit` 403 do registry — nenhuma
vulnerabilidade confirmada nem descartada; rodar audit no CI com rede.

## LGPD entregue (migration 0030, aplicada)

- `privacy_requests`: acesso/correção/exportação/exclusão/revogação,
  RLS dono, fila admin, máx. 5/dia. Exclusão é **assistida** (pedido/
  fiscal podem exigir conservação; snapshot de pedido anonimiza no
  atendimento da solicitação, nunca exclusão ingênua).
- `consent_events` append-only por trigger de `notification_preferences`
  (finalidade, concedido/revogado, versão, fonte, timestamp servidor).
- `export_my_data()`: JSON curado do titular, sem hashes/notas/custo.
- `retention_settings` + `purge_expired_data(dry_run=true)`: expurga
  carrinho abandonado vencido, tentativas/uso, termos de busca e
  notificações lidas antigas; nunca pedidos. Disparo manual/admin até
  haver cron (pg_cron ausente); agendar externamente e registrar.
- UI Minha conta → Segurança e dados: MFA, sessões, exportar, solicitar.

## Monitoramento, backup, ambientes

- `/healthz` liveness sem dados sensíveis; apontar monitor externo de
  uptime com alerta ao dono (canal a definir). `redactForLog` disponível
  em `security-core.ts` para logs novos.
- Backup: **não declarado operacional** — sem evidência de agenda/restore
  neste repo. Antes de publicar: confirmar plano/backup do Supabase,
  fazer backup lógico + restore provado em descartável (incl. Storage e
  auth) e registrar data/evidência; decidir custo PITR.
- Ambientes: descartável PGlite (prova de cadeia), projeto real
  `gslydyfzyzukxkpjzhxx`. Homologação persistente separada não existe;
  criar antes de tráfego real. Config de auth do painel (confirmação de
  e-mail, captcha, redirects, senha vazada, JWT) não está no repo —
  conferir e versionar.

## Evidência

- Cadeia 0000→0030 em Postgres descartável + rerun idempotente + smoke
  (privacy request, consent event, purge dry-run, 0 definers sem
  search_path).
- `0030` aplicada em `gslydyfzyzukxkpjzhxx`; smoke real: 210 produtos,
  tabelas novas vazias, purge dry-run zerado.
- Testes `fase38-contract` + suíte completa, typecheck, lint alterados,
  build (ver commit).

## Pendências obrigatórias antes da publicação

1. Trocar senhas transitórias das duas contas totais e ativar MFA nelas;
   depois exigir AAL2 no servidor para admin.
2. Conferir painel Supabase Auth: confirmação de e-mail, captcha,
   redirects allowlist, proteção senha vazada, expiração JWT.
3. Backup + restore provado com evidência; monitor de uptime com alerta.
4. Validação jurídica de política/termos, encarregado/canal do titular,
   prazos de retenção fiscal/CDC.
5. Domínio final (`VITE_SITE_URL`), homologação em aparelho real,
   audit de dependências com rede, token guest fora da query string.
6. Nunca reaplicar a migration `0028` numa cópia nova antes do dono se
   cadastrar (concede acesso total por e-mail).
