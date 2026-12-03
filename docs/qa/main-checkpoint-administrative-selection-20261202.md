# Publicação administrativa V3 — 02/12/2026

Resultado local: candidato empacotado, instalação root por digest independente e fluxo `prepare`/`select` passaram no laboratório Linux sem rede. O artefato [JSON](main-checkpoint-administrative-selection-20261202.json) fixa fontes e logs. Nenhuma chamada AWS real, envio, início de serviço ou ativação foi efetuado.

## Implementação

- `prepare` prende lock exclusivo e boot, exige contenção, conserva `generation.dirty`, sela backup SQLite com WAL incorporado, cria destino em inode novo e verifica journal V1/cópia/rebuild. Worker Node root usa caminhos e ações fixos, chaves separadas e materiais protegidos; não recebe SQL, endpoint ou chave via CLI.
- Transição assinada usa CAS fixos `close-predecessor` → `handover` → `finalize`. O fechamento altera atomicamente apenas a fase dos dois roots; os outros 19/20 itens são os guards do handover, incluindo STATE confirmado, ledgers, GENV2, ausência de receipt/owners e DLQ. Cada chamada exige intenção durável com digest dos bytes e token determinístico, STS e identidade física da tabela antes/depois. Perda de resposta preserva intenção; consulta ACTIVE nunca significa que a primeira chamada não poderá chegar. Retry aceita somente mesmos bytes/token/material. Handover consumindo CLOSED serve de barreira a close tardio.
- `select` relê materiais, consulta autoridade atual, preserva predecessor/sidecars, instala o mesmo inode da cópia auditada, faz CAS das credenciais, consulta novamente e publica `selection.json` por último com fsync. Retry verifica novamente credenciais instaladas e audit da cópia, sem reabrir V1. Não inicia serviços.
- Seleção administrativa independente vincula material, handover, banco, release, unit, policy e manifesto do supervisor sem ciclo de hashes. Launcher V3 exige seleção; supervisor segura fd e repina identidade/bytes/caminho. V1/V2 mantêm a seleção anterior. Pin do launcher no instalador foi atualizado.
- Pacote administrativo é construído por UID não root; instalador exige digest aprovado em arquivo root, runtime Node22 confiável, arquivos exatos e publicação do manifesto por último. Worker executa por descritores autenticados. Guard de entrada foi corrigido para resolver caminho real do FD.

## Evidência

- **8/8 workflow**, Node22/Linux root/Docker `--network none`, pacote/loader/worker reais. Build não root, instalação idempotente, pin divergente recusado, prepare/select/replay, respostas CAS perdidas, quedas via `os._exit` após sete fases, disputa entre dois processos, falha de publicação antes/depois rename, materiais/autoridade divergentes e chave histórica trocada. Último log `/tmp/posta-migration-packaged5.log`, 24,771 s. AWS e contenção systemd são limites simulados nesse teste; a composição `FixedHost.__init__` não foi exercitada integralmente.
- **18 testes de autoridade, 17 PASS/1 skip**: leitura STS/tabela, seis itens current, close dos dois roots, cada precondição negada atomicamente, DLQ usado com operação não reconhecida recusada, aliases sem tokens ociosos, ordem divergente, concorrência idêntica e close tardio depois do handover. O teste DynamoDB Local existente permaneceu skip por endpoint ausente; isso não é prova IAM/Dynamo real.
- **9/9 Linux root** para fonte FD9/seleção: substituição de seleção e geração divergente recusadas.
- **119 supervisor host, 118 PASS/1 skip**, **19/19 packager**, lint PASS (6 informações preexistentes), typecheck PASS.
- Full Python anterior terminou sem resumo e continha F; não é reportado como PASS. O pin antigo do launcher foi corrigido e packager dirigido repetido; não há prova de que fosse a única causa. Npm geral final será consolidado pelo agente dev após as alterações concorrentes de schema/agenda.

## Limites e próxima integração

O handover deste recorte já está assinado antes do build e usa projeção de schema idêntico. O plano de migração 0011–0013/backfill versionado está sendo integrado em frente separada; será necessário construir root candidato antes da assinatura e qualificar novamente depois, preservando fonte V1. Os hashes aqui não antecipam essa integração.

A seleção não contorna `generation.dirty` nem consome claim operacional. Ledger de sucessão já existe separadamente; falta ligar bootstrap à pré-autorização live por processo administrativo one-shot autenticado (nonce, PID/starttime/pidfd, unit/InvocationID/release) fora da sandbox AF_UNIX. O loader deverá repetir sua prova live antes de scopes. Nova prova systemd da seleção, composição root completa, peer de sucessão, permissões AWS efetivas e QA independente ainda são necessários. Evidência systemd FD9 anterior é histórica e não é promovida aos bytes novos.
