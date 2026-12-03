# Witness do registro global de chaves spool — candidato local

Este pacote usa Worker e Durable Object SQLite próprios. Não reutiliza o objeto,
estado, chave ou protocolo de MAIN/DLQ. O template não possui rota, endpoint,
Access ativo, segredo ou vínculo de conta provisionado. Sem os materiais
administrativos válidos, todas as requisições recebem503.

O Worker verifica uma configuração canônica assinada pelo administrador e
pinada por SHA. Ela vincula domínio, objeto, witness, chave do observador,
chave de assinatura do witness, tabela física, piso inicial, digest do piso
independente, principal esperado do auditor, origem HTTPS e duas identidades
Access distintas. A chave administrativa pública tem pin próprio. O digest
do piso independente é somente vínculo histórico, não prova de sua atualidade.

- `/spool-key/v1/observe`: token observador e pedido exato com desafio. Lê e
  assina a cabeça persistida; não recebe snapshot, não avança e não cria gênese.
- `/spool-key/v1/admin`: token administrativo distinto, comando Ed25519 e
  evidência Ed25519 do observador administrativo. O comando vincula UUID,
  nonce, config, piso esperado, digest do snapshot completo e validade. A
  evidência vincula principal/tabela/cabeça/snapshot/instante. O DO reconstrói
  cadeia e índices antes do CAS; aceita somente `advance`, não `provision`, e não aceita `audited:true` do emissor.
- `/spool-key/v1/bootstrap`: existe somente no entry/config de cerimônia
  `bootstrap-index.mjs`/`wrangler.bootstrap.jsonc`; aceita exclusivamente
  `provision`. O runtime normal não expõe essa rota.

Estado e recibo do comando usam uma única `transactionSync`; `storage.sync()`
termina antes da resposta. O recibo é assinado e idempotente para os mesmos
bytes. Outro comando com nonce repetido, piso anterior ou cadeia divergente
falha sem avanço. A leitura pública não emite `materialUnique`, autorização
de spool, ACK ou permissão de envio.

A chave privada do witness pertence ao secret do Worker candidato. O Worker
recebe apenas as chaves públicas administrativa e do auditor. Os segredos de
service token pertencem aos clientes das duas rotas; o Worker valida o JWT
Access contra issuer/audience/client ID/JWKS pinados. Não há chave AWS no
Worker. O relógio do runtime e a custódia/independência reais ainda precisam
de comprovação operacional.

Testes locais usam Workerd, tokens/assinaturas sintéticos e storage real do DO.
O wrapper de teste ajusta somente a origem do servidor local e remove a linha
interna `__miniflare_do_name` das consultas de catálogo. O código produtivo
continua recusando schema extra; não há endpoint de manipulação do storage.

## Pendência de bootstrap e recriação

Observação de estado ausente falha. O comando administrativo `provision`
existe somente como candidato de cerimônia explícita, mas um DO apagado não
consegue reconhecer sozinho um comando de primeira instalação já consumido.
Enquanto a assinatura ainda for válida, reapresentar esse comando a um objeto
recriado não pode ser distinguido de primeira instalação apenas pelo estado
local. Esse limite **não está resolvido** por nonce, SHA ou SQLite.

A cerimônia já está separada do runtime normal, que nunca provisiona. Antes
de operação, falta confrontar um piso administrativo independente fresco e
autenticado **fora dos domínios de restauração do DO e do DynamoDB**, comprovar a identidade/continuidade do namespace e impedir que
restore simultâneo de Dynamo e DO autorize emissão. Divergência deve bloquear
e exigir reconciliação. Separar a cerimônia, por si só, também não resolve esse
risco. O candidato continua fechado para ativação produtiva. O auditor real ainda deve obter STS, DescribeTable,
consulta consistente e auditoria antes/depois, usando credenciais próprias.
O emissor não pode fabricar essa evidência nem tratá-la como prova de chamadas
AWS enquanto essa composição estiver ausente. Nenhuma implantação é autorizada
por sucesso destes testes.

O contrato pendente exige consumir por CAS a autorização de primeira
instalação nesse registro independente **antes** do provisionamento. Resultado
desconhecido permanece bloqueado até reconciliação idempotente da mesma
tentativa, sem emitir nova autorização. O cold start também precisa consultar
checkpoint monotônico atual e revogação: um DO restaurado com cabeça antiga
não pode ser admitido apenas por possuir estado válido, pin ou assinatura
ainda dentro do TTL. Esse mecanismo externo não foi implementado nem
provisionado neste recorte.

Decisão e limites: [nota de continuidade da testemunha](../../../docs/architecture/nota-continuidade-testemunha-projecao-revisoes.md). Eviction nos testes não equivale a restauração/PITR. A contraprova de estado ausente valida a recusa do runtime normal, sem simular uma implantação ou resolver o registro independente.
