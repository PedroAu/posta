# Composição V2: canal supervisionado, pacote e recuperação principal

> Incremento histórico. A [etapa seguinte](coordinator-restricted-runtime-20261202.md)
> resolve a recusa do bundle completo do coordenador sem ampliar a allowlist;
> a ligação da identidade/autoridade ao executor e a validação AWS continuam pendentes.

Data: 02/12/2026. Stories 1.1 e 0.2. Estado: recorte local validado; composição operacional e produção não liberadas.

## Banco principal e recuperação

O ensaio `tests/helpers/operational-v2-executor-dispatch-fixture.mjs` agora usa
`resourceKind=main`, banco `main.sqlite` e mutações permitidas de replay: supressão,
contato descadastrado, job suprimido e recibo de aplicação na mesma transação.
O SQLite é fechado e reaberto antes das duas recuperações. Foram observados dois
contatos suprimidos e dois recibos persistidos, sem repetir a confirmação que já
havia sido aplicada remotamente. A confirmação omitida antes do dispatcher foi
despachada uma única vez durante a recuperação.

Uma cópia consistente anterior, produzida por `VACUUM INTO`, foi aberta em caminho
isolado. A reserva contra o head remoto avançado foi recusada antes do callback de
mutação local; a cópia conservou zero supressões e zero entradas novas no journal.
O head remoto simulado permaneceu `CONFIRMED`, na versão original mais seis e
posição três. O ensaio observou 14 pedidos ao mediador, incluindo o ciclo inicial
de preparação e a reserva recusada da cópia antiga.

O simulador anterior ignorava condições de escrita e devolvia o último registro
para qualquer chave `OP#`. O ensaio novo interpreta as condições exatas de igualdade
e ausência, aplica a transação em cópia e publica o resultado apenas se todas as
condições passarem. Registros são indexados por `pk/sk`. A versão do início do
executor deriva da gênese assinada; o valor anterior fixo `2` era incompatível com
a gênese `42` e só passava no simulador permissivo. Por isso, os resultados do
[ensaio anterior](executor-dispatch-recovery-20261202.md) não são prova de recusa
condicional de uma cópia antiga.

Validação dirigida já executada: Linux isolado, Node 22.23.5, mTLS localhost,
dispatcher real e DynamoDB **simulado**, sem rede externa. Todos os cenários
acima passaram. Também passaram 26 testes Node de checkpoint principal e
fronteiras de transação no host. Isso não comprova recuperação operacional na AWS,
contenção física, integração do spool ou retomada de envio. O snapshot inicial
local é calculado separadamente da gênese remota sintética; a cerimônia real que
vincula esses bytes continua fora deste ensaio.

## Canal e pacote

Validação dirigida concluída em container Linux isolado, sem AWS:

```text
image: node:24-bookworm (Python 3.11.2)
network: none
service UID: 1001
coordinator/launcher UID: 1000
```

Comando executado:

```bash
docker run --rm -i --network none --workdir /workspace \
  -v "$PWD/scripts:/workspace/scripts:ro" \
  -v "$PWD/tests:/workspace/tests:ro" \
  node:24-bookworm python3 -m unittest -v \
  tests/linux/authority-v2-dispatch-unix-process-fixture.py
```

Resultado: `2/2 PASS`. O primeiro caso comprovou duas conexões Unix autenticadas,
dois frames, half-close e EOF. O segundo manteve o canal persistente FD23/stdio
aberto no processo coordenador, com o endpoint do launcher em `O_NONBLOCK`, e
comprovou que cada frame originou uma nova conexão autenticada ao serviço; o
serviço não reutilizou um socket já encerrado.
O fixture é `tests/linux/authority-v2-dispatch-unix-process-fixture.py` e usa
somente paths temporários.

No Node 22.23.5, a suíte dirigida do adaptador passou `5/5`:

```bash
node --test tests/operational-v2-dispatch-client.test.mjs
```

Os testes cobrem loader de FD fixo, contrato reserve/observe/confirm, perda de
transporte com canal quebrado até cold reopen, fases de cancelamento delegadas ao
peer Python e gates fechados. O ensaio não comprova AWS, systemd instalado ou
produção.

A revisão encontrou e corrigiu EOF acompanhado de `SCM_CREDENTIALS` terminal
zerado no Linux. O teste de canal antigo agora é pulado quando roda como root;
o ensaio com UIDs separados mantém a cobertura real. O cliente Node não replica
o ledger Python: valida o contrato e mantém uma chamada por vez. Falha de
framing/transporte quebra o canal até nova inicialização; nenhuma resposta eleva
um gate operacional.

O launcher abre um socketpair não bloqueante, valida o hash do helper e o executa
pelos descritores pinados. O Node recebe FD23 e permissão de leitura de seu
`fdinfo`. Uma contraprova corrigiu a exigência de `process.argv.length`: a invocação
por `--eval` tem um argumento, não dois. O probe dirigido em Linux/Node 22.23.5,
usuário não-root e permission model ativo passou a abrir e fechar esse canal.
Isso testa o loader isolado; não comprova o release completo ou systemd.

A unit candidata bloqueia explicitamente endpoints IMDS/ECS IPv4/IPv6. A
configuração não é prova da efetividade de BPF/systemd no servidor.

### Pacote Lambda

`package-operational-v2-mediator-lambda.py` produz ZIP separado e determinístico.
Antes de escrevê-lo, valida três chaves públicas Ed25519 distintas, o vínculo da
chave administrativa com o handover, assinatura/digest do handover e os digests
esperados dos bindings, roots e bytes de pins. As quatro funções de teste do
pacote passaram, incluindo casos de assinatura, digest, pins, raiz, chave inválida,
X25519 e chaves duplicadas; recusas não deixam um ZIP.

O arquiteto executou o ZIP em container sem rede, Linux/Node 22.23.5, com as duas
testemunhas sintéticas assinadas correspondentes ao mesmo pacote: duas consultas,
seguindo até a autenticação do runtime e resposta `403` ao evento inválido.
O resultado distingue inicialização bem-sucedida do runtime de um `503` precoce.
Não houve upload, IAM novo, implantação Lambda ou chamada DynamoDB real.

### Bloqueio encontrado no bundle completo

Ao tentar empacotar `scripts/posta-intake-coordinator-context.mjs`, o verificador
recusou imports transitivos fora da allowlist: entre eles `child_process`, HTTP,
streams e `fs/promises`. O grafo existente do contexto traz essas dependências;
a política não foi ampliada. O import novo de `perf_hooks` foi removido em favor
do relógio global, mas isso não resolve o grafo anterior.

O próximo trabalho é separar o contexto gravável de dependências amplas e
comprovar seu bundle pelo empacotador restrito. Só depois é possível vincular as
capabilities de handover/bindings ao cliente e ao executor. Hoje o código do
entrypoint abre/fecha o canal, mas o release completo não é empacotável e o cliente
não está ligado ao executor. As credenciais novas, instalação, supervisor e
contenção do host continuam pendentes.

Nenhum resultado parcial libera produção.

## Pendências para o corte

- Reduzir o grafo do bundle do coordenador e vinculá-lo aos loaders, autoridade e supervisor efetivos.
- Integrar autoridade própria do spool; o V2 atual é exclusivo do principal.
- Integrar receptor de descadastro, consumidor SQS e reconciliação sem ACK ou
  exclusão prematuros.
- Validar autoridade, contenção contínua de banco/SES e recuperação completa no
  servidor; revalidar os recursos e alertas AWS.
- Manter `SEND_ENABLED=false` e `TEST_SEND_ENABLED=false`; a saída de manutenção
  não autoriza uma campanha.

## Gates finais e arquivos

Sobre os arquivos finais: Node **1.679 testes** (1.661 aprovados, 18 skips), Python
**421 testes** (416 aprovados, cinco skips), zero falhas. Lint passou com quatro
informações preexistentes, typecheck e build passaram. `git diff --check` passou.
A suíte geral usou Node 25.8.1 no host, fora de `engines`; as verificações Linux
em Node 22.23.5 acima são evidências separadas e dirigidas.

Os logs temporários usam `/tmp/posta-v2-channel-final-*-20261202.log`.
A [lista de fontes e SHA-256](v2-supervised-channel-package-20261202-final.json)
vincula este incremento aos arquivos verificados. Não houve consulta ou alteração
AWS, deploy, commit, recebimento/exclusão de mensagens reais ou envio nesta rodada.
