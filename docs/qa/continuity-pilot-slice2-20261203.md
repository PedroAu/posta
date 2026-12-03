# Story 1.1.1 — recorte 2: reconstrução e planos CAS

Data 2026-12-03. Implementação @dev em `/private/tmp/posta-witness-local-pilot-20261203`, branch `codex/witness-local-pilot-20261203`, base local `6f9e85b`. A coordenação informou que recorte 1 e correção de budget foram integrados em main `7136658` após re-QA PASS; esta alteração permanece isolada e precisa de QA própria.

## Resultado implementado

`spool-key-continuity-engine.mjs` valida o snapshot capturado, confere hashes de SPKI/anchor, reconstrói a gênese e reaplica eventos em ordem U64. Verifica cada assinatura administrativa e auditora, vínculos de fence declarados, evidência witness, intentos e derivação dos artefatos de origem por meio dos builders/auditores existentes. Compara o conjunto final exato de AUTH/INTENT/COMMAND/MATERIAL/KEY/EVENT/RESULT e a cabeça. Omissões, duplicações, órfãos e diferenças de bytes não são aceitos como histórico completo.

Os planners `planReserve`, `planConfirm` e `planRevoke` geram somente dados: expectedHead completa, ausências exigidas, registros a inserir e próxima cabeça. Uma aplicação futura deve executar o conjunto atomicamente, após conferir a capability privada viva do owner/escopo e sob o mesmo lock. Os campos de fence recebidos pelo engine são documentos; não demonstram posse desse escopo. Reserva produz pendência antes da origem; confirmação exige a mesma tentativa e evidência exata; revogação durante pendência grava latch e a conclusão termina diretamente em REVOKED/RETIRED. Não há reset, abort para CURRENT nem liberação de nonce/material consumido. Replay exato reconhece histórico sem novo plano, inclusive com intervalo de consulta posterior à expiração; comando novo expirado é recusado.

O codec recebe capturadores explícitos dos comandos, evidências e snapshot, conservando tipos/bytes do contrato e o orçamento corrigido. A classificação interna diferencia inclusão histórica de coerência atual dos documentos. Não há I/O, relógio real, aleatoriedade ou execução SQL no engine; a assinatura e o intervalo registrados não recriam um handle vivo de observação.

## O que a prova significa

O helper `tests/helpers/spool-key-continuity-engine-fixture.mjs` gera raízes efêmeras e aplica planos em **cópias em memória**, com comparação de cabeça/ausências. Ele testa a intenção atômica do plano, não durabilidade ou exclusão entre processos. O teste de disputa produz dois planos para a mesma cabeça e recusa a segunda aplicação no modelo; não é ensaio de SQLite concorrente.

`ledgerReconstructed=true` significa coerência criptográfica com o anchor fornecido, não custódia independente desse anchor. `CURRENT_MATCH` exige origem/witness coerentes com a cabeça recebida, mas o engine puro não possui prova de relógio, leitura fresca ou controle do serviço independente. Um clone de **todos** os inputs antigos pode continuar internamente válido; teste explícito conserva esse limite e os gates falsos. A composição futura precisa pinar a raiz fora das cópias, capturar leitura atual, consumir begin/finish original e revalidar o lock. Não chamar esse cenário de antirollback absoluto.

O vínculo de recovery exige mesmo fenceDomainId, predecessorScopeId original e novos owner/scope; isso só valida os documentos. Nenhum processo antigo foi contido neste recorte. Reconciliação entre processos e qualquer adoção de escopo aguardam o adapter e o ensaio seguintes.

## Testes e gates

40 testes dirigidos PASS: 12 novos do engine e 28 testes de codec, observação e contratos de origem. Casos novos: bootstrap/avanço/rotação, determinismo/CAS modelado, replay após expiração, nonce/material reutilizados com nova assinatura, ausência de cada registro e órfãos, assinatura/índices/cabeça/pins adulterados, latch terminal, revogação sem rebase, origem antiga/parcial, fence sucessor, entrada com callback/getter/proxy e limite de rollback integral indistinguível. Todos os resultados candidatos mantêm oito gates falsos.

Lint, typecheck e build separados PASS. Suíte npm integral final: 2.239 testes, 2.145 PASS, zero falhas, 94 skips, 292.824,1255 ms. O primeiro gate (antes dos quatro ajustes CodeRabbit) também passou, mas foi substituído por esta reexecução sobre os bytes finais; os hashes de fontes/logs e comandos estão no [manifesto](continuity-pilot-slice2-20261203.json). Python não foi alterado neste recorte. Gates informados pela coordenação para o main 7136658 (npm 2.132 PASS, Python 777 testes e demais gates) pertencem à base e não são usados como resultado do novo engine.

## Triagem dos quatro apontamentos CodeRabbit

Os quatro apontamentos encaminhados pela coordenação foram confirmados como melhorias pertinentes, sem flexibilizar tipos, bytes ou limites:

- String escapada: o orçamento agora soma UTF-8, aspas e expansão de cada caractere de controle sem criar a string escapada antes da recusa. Contraprova cobre todos os controles, Unicode e expansão de NUL imediatamente abaixo/acima do limite de 8 MiB.
- TTL: a contraprova usa Ed25519 válido sobre bytes canônicos no domínio exato; comprova criptograficamente a assinatura antes de submeter o envelope. Aceita 5.000 ms, recusa 5.001 ms e consome o handle em ambos os casos. Elimina a ambiguidade de assinatura zero.
- Cruzamento de materiais: HEAD e confirmação usam Sets por keyId/materialSha256; o cálculo dos materiais antigos substituídos usa conjunto de bytes canônicos. Elimina o produto cartesiano dessas comparações, mantendo rejeição por qualquer identificador/material já revogado.
- Arrays: length própria é capturada e limitada antes de construir os descritores completos. Array esparso com length 2^32−1 é recusado. Proxies continuam recusados antes de introspecção.

Isso não constitui um limite universal de memória/CPU: o objeto de entrada já existe, objetos com muitas propriedades exigem inspeção e o histórico completo ainda é reconstruído. Captura, validação, auditoria de origem e comparação são repetidas conforme os eventos; benchmark hostil e adapter que limite leitura antes de materializar continuam pendentes.

## Handoff para QA e próximos passos

Revisar especialmente: reconstrução por igualdade do conjunto inteiro; separação entre assinatura histórica e frescor; replay sem sobrescrever evidenceDigest; reservas perdedoras/nonce/material já consumidos; confirmação com latch sem janela CURRENT; índices reconstruídos a partir do registry assinado; árvore de evidências e limite de 8 MiB; ausência de sucesso/capability produtiva a partir de dados caller-supplied.

Riscos/limites: reconstrução completa pode consumir CPU conforme o histórico cresce, mesmo limitada por bytes/contagem; não há benchmark de entrada hostil. O modelo depende das raízes e intervalos de teste e não impede que um administrador restaure tudo. Ainda faltam adapter SQLite sintético com commit/sincronização, captura sob lock comum, emissor autenticado, integração witness, observação fresca e ensaios de morte/reabertura/restore/concorrência com processos reais. Não encerrar AC2–5 nem a story com esses testes em memória. Os módulos do motor/verificador candidato não foram importados pelos entrypoints produtivos de server/infra/scripts; este recorte não altera essa composição. Nenhuma ação AWS/Cloudflare, main/push, ACK ou envio ocorreu nesta worktree.
