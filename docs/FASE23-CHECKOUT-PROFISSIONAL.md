# Fase 23 — Checkout profissional, carrinho e finalização

Contrato de aceite. Código entregue; migration `0014` **não aplicada** em ambiente real.

## Carrinho

- Quantidade, remover com desfazer (10s, posição original), indisponíveis visíveis fora do total, substituições da mesma categoria/marca disponíveis, preço atualizado com aviso, economia só de `oldPrice` real, subtotal/desconto/frete/total.
- Salvar e continuar depois no aparelho (`savedAt`); autenticado sincroniza entre dispositivos incluindo variação/peso quando a `0014` existe; sem ela, fallback legado honesto sincroniza só linha simples e variação/peso fica local (`partial`), sem colidir.

## Checkout em etapas

Conferência → identificação → entrega/retirada → pagamento → revisão → comprovante. Avançar/voltar/editar sem perder dados. Visitante: nome+telefone; token de acesso ao pedido emitido uma vez, só hash no banco (com `0014`). Antiabuso: rate limit por hash IP+telefone, sem PII na tabela de tentativas.
Entrega: CEP com ViaCEP (sem chave, timeout/cache), endereços salvos, número/complemento, frete/horários das tabelas existentes, instruções e preferência de substituição (`contact_me|replace_similar|remove_item`). Retirada: sem CEP/endereço/frete, com data/horário na agenda existente; sem `0014` o servidor responde `pickup_unavailable` — nunca simula.

## Integridade

Servidor recalcula preço/estoque/frete/desconto (`place_order`/`place_order_promo`); preço esperado por item divergente sem `confirmChanges` ⇒ `price_changed` sem criar pedido. Idempotência persistente por chave+fingerprint; clique duplicado/falha de conexão reaproveita a chave. WhatsApp montado dos itens/valores persistidos, com rótulo de retirada quando aplicável. Pagamento segue o fluxo atual (na entrega/retirada); nada é marcado como pago/confirmado.

## Recuperação

`abandoned_carts` com consentimento explícito: sem consentimento, contato é descartado; opt-out vence; elegibilidade com idle/cooldown/teto em `checkout-core`. Nenhum envio externo é feito por esta fase.

## Pendente de ambiente

Aplicar `0008`–`0014` em ordem em ambiente identificado, backup/restore provado, homologação (concorrência último horário, pickup, token visitante, RLS, sync variação/peso) e autorização separada para produção. SQL não executado nesta VM (sem Postgres local).
