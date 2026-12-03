# Witness global spool em Durable Object — 03/12/2026

O candidato agora tem Worker, binding e classe DO próprios. Reaproveita o
verificador JWT Access e o motor de auditoria do registry sem transformar o
protocolo MAIN/DLQ em um protocolo de store arbitrário. Chaves, objeto, domínio,
rotas e capacidades Access spool são distintos. O template não contém endpoint,
rota implantada, segredo, conta ou recurso ativo.

O adapter usa `ctx.storage.sql`, `transactionSync` e `sync` reais. A referência
Node continua com transação SQLite e synchronousFULL; a adaptação DO não finge
que PRAGMA ou BEGIN SQL controlam a durabilidade Cloudflare. Estado, avanço e
recibo idempotente são gravados juntos. A resposta só sai após sync. O observer
recebe apenas desafio/identidade, lê e assina a cabeça; não aceita snapshot,
não cria gênese e não avança.

A rota admin exige outro token/audience, comando Ed25519 e evidência assinada
por chave separada do observador administrativo. Configuração bootstrap
canônica assinada vincula identidade, tabela física, principal do auditor,
pins, origem HTTPS e Access. A evidência vincula snapshot completo/cabeça,
tabela, principal e instante; não é um boolean fornecido pelo emissor. O DO
reconstrói cadeia OP/RECORD e índices MATERIAL/KEY antes do avanço. Corpo possui
teto explícito de 8 MiB e prazo de 5 s no candidato; envelopes exatos, digest/validade,
nonce e head esperado são conferidos antes da transação.

Os cenários Workerd usam storage real com assinaturas e tokens sintéticos: gênese
explícita, observação sem escrita, avanço, resposta descartada, eviction e
repetição do mesmo comando sem novo avanço. As contraprovas exigem recusar token de outra
rota, principal divergente mesmo com assinatura válida, snapshot incompleto,
nonce reaproveitado, comando expirado, tentativa de rollback/reprovision,
bootstrap sem assinatura válida e rotas MAIN. A disputa de dois advances com
mesmo predecessor deve produzir um único vencedor. O wrapper local ajusta
somente a origem do servidor de teste e filtra o registro interno
`__miniflare_do_name` das consultas de catálogo; não adiciona endpoint para
manipulação de storage nem relaxa o catálogo produtivo.

Workerd final: **4/4 PASS**. O quarto caso inicia storage ausente no runtime
normal e prova recusa tanto de um comando genesis válido quanto da rota
bootstrap. Gênese fica exclusivamente no entry/config de cerimônia; admin
normal aceita apenas advance. Eviction conserva estado e não é prova de PITR
ou recriação após exclusão.

Gates finais e hashes estão no JSON adjacente. A suíte npm integral é
coordenada pela raiz e não é substituída pelos testes dirigidos. Nenhum recurso
Cloudflare/AWS foi criado, nenhuma credencial real foi usada e nenhum envio,
ACK ou exclusão SQS foi liberado.

## Risco de bootstrap confirmado pela arquitetura

Apagar/recriar o DO apaga também o consumo local do comando genesis. Um comando
ainda válido pode ser apresentado novamente; `independentFloorSha256` é apenas
pin estático. Assinatura, nonce local, TTL, SQLite ou separar a cerimônia não
resolvem esse problema isoladamente. O candidato permanece fechado para
ativação produtiva; os resultados mantêm authorityCurrent/materialUnique/ACK/
enviofalse.

O contrato exige registro monotônico independente **fora dos domínios de
restauração DO e DynamoDB**. A autorização de primeira instalação deve ser
consumida por CAS nesse registro antes de provisionar. Resultado desconhecido
bloqueia até reconciliação idempotente da mesma tentativa; não emite nova
autorização. No cold start, consultar também checkpoint atual e revogação para
recusar um DO restaurado com head velho. Esse mecanismo externo e sua origem
confiável não estão implementados/provisionados neste recorte.

A separação da cerimônia está implementada e testada localmente. Próximos
passos: bootstrap/piso externo e cold-start gate; auditor restrito que realmente execute STS/DescribeTable e
leituras consistentes da mesma cabeça antes/depois; cliente fixo do issuer e
journal das observações. A chave de auditor usada pela fixture só prova o
contrato de assinatura, não chamadas AWS. Query por partições permite auditar
o conjunto transitivo das instalações registradas; ausência de partições
órfãs fora desse conjunto ainda precisa de decisão explícita, sem ampliar IAM
para Scan silenciosamente. Só depois disso cabem a factory privada de material,
gênese/GENV2 spool, persist/recovery e barreira global de ACK.

A [nota arquitetural de continuidade](../architecture/nota-continuidade-testemunha-projecao-revisoes.md) registra a decisão e os testes externos restantes. Nenhum pin estático ou assinatura desta fixture substitui esse contrato.

## Correção documental após revisão independente

A [revisão arquitetural independente](../architecture/revisao-spool-key-witness-do-20261203.md) conferiu os 30 hashes de fontes e oito logs **antes** desta correção. O comentário inicial de `bootstrap-index.mjs` afirmava indisponibilidade sem a composição independente, embora o candidato aceite provisionamento com materiais válidos sem esse gate. O comentário agora declara a pendência corretamente; nenhum controle fictício foi acrescentado e o comportamento não mudou.

O JSON registra o hash anterior revisado e o novo hash do arquivo. Logs funcionais e dry-runs continuam sendo evidências anteriores à alteração exclusivamente de comentário; não foram reapresentados como novas execuções. As pendências da revisão permanecem: continuidade independente, encarnação do namespace, auditor AWS real e reconciliação após expiração. A restrição documental de promoção não equivale a bloqueio técnico do entry de cerimônia.
