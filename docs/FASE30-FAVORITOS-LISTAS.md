# Fase 30 — Favoritos e listas de compras

Contrato: favoritos e listas reutilizáveis do cliente, com visitante
guardado no aparelho e merge idempotente ao entrar na conta. Regras puras
em `src/lib/lists-core.ts`, persistência/hook em `src/lib/lists.ts`
(`useFavoritesLists`), botões em `src/components/lists-ui.tsx` e rotas
`/favoritos`, `/listas` e `/lista/$token` (compartilhada, somente leitura;
as três `noindex, nofollow`). Entradas no card/página do produto
(favoritar, adicionar à lista), cabeçalho e navegação mobile. Listas
nascem vazias ou importadas da despensa, do último pedido (item fora do
catálogo atual vira manual, preservando o nome) ou de receita (ingrediente
que a loja não vende vira manual com nota). Item é produto do catálogo
XOR item manual (texto livre), nunca os dois; lista pode ser renomeada,
duplicada, arquivada/desarquivada e excluída, e item marcado concluído,
com quantidade e observação.

## Modelo e segurança (migration `0021`)

`favorite_products` (PK usuário+produto, `price_at_favorite` = preço visto
ao favoritar, nunca inventado), `shopping_lists` (nome 1–80,
`archived_at`, `client_key` única por usuário) e `shopping_list_items`
(produto XOR manual por CHECK, quantidade 1–999, nota ≤280, `client_key`
única por lista). RLS owner-only nas três tabelas: favorito/lista só do
`auth.uid()`, item só dentro de lista do próprio usuário, em leitura e
escrita; `anon` não tem grant nas tabelas. Preço/disponibilidade exibidos
são sempre os atuais do catálogo; `price_at_favorite` só serve para dizer
"baixou/subiu desde que você favoritou".

## Compartilhamento sem PII

Compartilhar exige conta. O token (32 bytes aleatórios, base64url) é
gerado no aparelho e devolvido uma única vez por `enableShare`; no banco
fica só `share_token_hash` (sha256 hex, CHECK de formato, índice único
parcial) e `share_enabled` (CHECK: link ligado exige hash). O cliente
nunca seleciona o hash — só sabe se o link está ligado — e a UI não
reexibe link ativo: gerar novo rotaciona (o anterior morre) e revogar é
`share_enabled=false` + `share_token_hash=NULL`. A leitura pública é só a
RPC `get_shared_list(_token)` (SECURITY DEFINER, `search_path` fixo,
EXECUTE para anon/authenticated): compara o sha256 do token, exige link
ligado e lista não arquivada e devolve apenas nome da lista e itens
(`product_id`/`manual_name`/quantidade/nota/concluído) — sem dono, sem
ids internos, sem `client_key`, sem hash, sem nenhum dado pessoal. Token
inválido, link revogado/desligado e lista arquivada devolvem o mesmo
`null`, sem distinguir o motivo; falha de rede/servidor lança erro e a UI
mostra "não foi possível abrir", sem confundir com link inválido.

## Alertas: consentimento, sem envio

`notify_back_in_stock` / `notify_price_drop` guardam somente o
consentimento do cliente ("avisar quando voltar ao estoque" / "se o preço
baixar"). Esta fase não envia notificação alguma — nenhum e-mail, push ou
WhatsApp, nenhuma linha em `notifications` — e a tela de favoritos diz
isso explicitamente ("nenhum aviso será enviado por enquanto"). Ligar um
alerta de produto ainda não favoritado cria o favorito, para o
consentimento não se perder. Envio futuro exige canal realmente
configurado e respeitar este consentimento; até lá, nada é simulado.

## Merge visitante → conta idempotente

Visitante guarda favoritos/listas em localStorage; ao entrar, o estado
local é mesclado com o da conta e gravado por upsert nas chaves de
idempotência (favorito usuário+produto, lista usuário+`client_key`, item
lista+`client_key`). O aparelho só é limpo depois do merge gravado: se
cair no meio, o próximo carregamento repete o mesmo merge sem duplicar.
Favoritos são união por produto, consentimento de alerta é OR e
preço/criação ficam com o mais antigo. Listas casam por `clientKey`
(nome/arquivamento/compartilhamento da conta vencem; merge nunca liga nem
desliga link) e itens casam por `clientKey` e, na falta, por conteúdo
(produto ou nome manual sem acento/caixa). Quantidade é sempre o maior
valor, nunca a soma — repetir o merge não infla a lista — e concluído só
quando os dois lados concordam.

## Indisponível nunca silencioso

Item/favorito esgotado, inativo ou fora do catálogo continua visível e
rotulado ("esgotado", "fora do catálogo"), nunca some nem é removido por
conta própria; favorito fora do catálogo mantém o botão de remover. O
estimado da lista usa preço atual e declara o que ficou fora: manual sem
preço e fora-de-catálogo são contados à parte ("fora do estimado"), sem
preço inventado. Adicionar ao carrinho (lista, favoritos ou link
compartilhado) só leva o disponível — quantidade limitada ao estoque
conhecido, variação/peso escolhidos na página do produto — e o resto
volta em relatório nomeado com o motivo (manual, esgotado, fora do
catálogo, concluído, opção/peso), inclusive quando nada foi adicionado.
Item indisponível com produto conhecido pode oferecer substitutos da
mesma categoria/marca (ranking do carrinho, só disponíveis); manual ou
fora do catálogo não ganha sugestão inventada.

## Estado

Migration `0021` escrita e **não aplicada** por este commit: aplicar só
em ambiente identificado, com backup e homologação (produção só com
autorização separada). Até lá, visitante usa o aparelho normalmente e
conta/compartilhamento dependem da `0021` no banco — erro de salvamento é
honesto (toast + recarrega o estado do servidor), nada é fingido como
sincronizado. RLS real, RPC com token de verdade e merge sob falha só a
homologação em ambiente identificado prova.
