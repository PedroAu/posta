# Conversão descartável V0 → 0018 · 15/12/2026

**Story 1.1.2 · aceite restrito para implementação.** @qa e @po liberaram tecnicamente o [plano de conversão da amostra](story-1-1-2-v0-conversion-plan-20261215.md) para implementar este ensaio. O status global continua Draft. O JSON selado permanece intacto e descreve o plano anterior à implementação. Cada tentativa vincula separadamente o SHA-256 desse plano e o SHA-256 do materializador utilizado.

## O que foi executado

1. O preparador cria a única variante sintética admitida em diretório privado descartável. Guarda em memória identidade da tentativa, dispositivo, inode e digest da origem. Gera a nova senha, hash, chave e token fora do conversor. Cada processo filho recebe somente as referências necessárias pela entrada padrão. A resposta contém resultado limitado e controles operacionais fechados.
2. O filho confere o selo, abre a origem 0400 apenas para leitura e inicia uma transação de leitura. Exige `checkSource`. Verifica os segredos de reposição. Grava exclusivamente `intent.json`, vinculado à origem, tentativa, plano, código e resumo do material de teste. O arquivo de destino é criado com exclusividade.
3. A base nova recebe apenas o DDL anterior ao primeiro `INSERT` do SQL fixado. A projeção lê as nove tabelas admitidas da conexão de origem, na ordem selada, com inserção por parâmetros e ações do mapa. Os 46 campos preservados vêm dessas linhas. Os quatro campos substituídos recebem nome fixo de chave, chave nova, token local e hash novo. A tabela de sessões fica vazia. A conferência da origem abrange também as sessões históricas.
4. Após confirmar a projeção, o runner executa as migrations 0001–0018. O backup intermediário é da projeção sintética já tratada e permanece no mesmo diretório privado do teste. O processo fecha o destino, restringe a leitura e vincula seu dispositivo, inode e digest a `prepared.json`. Reabre o SQLite em leitura e exige `checkDestination` do auditor selado, separado do código de transformação. Após conferir novamente as identidades, grava `verified.json`. Não há seleção, mudança de linhagem ou autorização de login.

## Comportamento observado

| Caso | Resultado |
| --- | --- |
| Dois processos para a mesma tentativa | Uma criação. Reconsultar ou repetir a criação após a conclusão reencontra a mesma candidata, sem alterar inodes, bytes ou datas de modificação. |
| Saída após a intenção, antes e depois dos dois commits, antes do registro de preparação | Seis interrupções. A presença da intenção sem registro de preparação conserva `partial`. Nenhuma retomada automática ou substituição de arquivos. |
| Saída após a preparação, antes ou depois da confirmação | Três interrupções. Nova auditoria de leitura reconcilia a mesma candidata. Pode completar apenas o registro de confirmação ausente. |
| Consulta sem intenção, arquivo ocupado, origem divergente mesmo com digest atualizado, troca de tentativa ou credenciais | `closed`, sem sobrescrita. |
| Troca de inode com bytes iguais, arquivo auxiliar inesperado em qualquer banco ou confirmação adulterada | `closed`. A evidência divergente permanece para inspeção. |

Os registros são exclusivos e sincronizados com o diretório. Após revisão de QA, a reconciliação exige novamente a sincronização dos registros verificados e do diretório. Se dois processos tentarem confirmar a mesma auditoria, só aceitam o registro existente se os bytes corresponderem à mesma tentativa.

## Primeiro acesso na imagem convertida

O [teste encadeado](../../tests/legacy-v0-converted-login.test.mjs) interrompe a execução após gravar a confirmação, recupera a mesma tentativa em outro processo e verifica os vínculos entre intenção, preparação, confirmação, identidade física e digest. O [verificador de login já ensaiado](story-1-1-2-v0-reactivation-20261215.md) recebe os bytes exatos dessa candidata e grava um clone privado para o ciclo de sessão. O teste fixa o hash do verificador. Digest errado, chave histórica ou senha anterior reprovam os respectivos cenários.

Com a nova credencial, o domínio de autenticação cria uma sessão para o titular sintético. Ao reabrir o SQLite e repetir o pedido, recupera o mesmo token e mantém uma única operação. A senha antiga e o cookie legado não recuperam a sessão. Depois do logout e de outra reabertura, ambos os cookies são recusados. Repetir o identificador da operação revogada, mesmo com a senha nova, produz conflito 409. Nova reconciliação passa com os mesmos bytes, modos, inodes e datas de modificação de origem, candidata, backup e recibos.

**Limites.** Os testes interrompem processos em nove pontos definidos. Não simulam perda de energia, falha de disco, corrupção simultânea das referências, troca e reposição de arquivos entre verificações nem autoridade externa. O pai continua vivo com o material privado da amostra. O primeiro acesso exercita o domínio local do aplicativo, sem servidor HTTP, coordenador ou autoridade de produção. A reversão de seleção, a custódia produtiva e o aceite de uma nova linhagem continuam abertos. Todos os resultados normais mantêm `state=UNKNOWN`, `migrationSourceEligible=false`, `activationPermitted=false`, `selection=false`, `ack=false` e `send=false`.

## Reprodução e registro

Node 26.14.0. Foco V0 com 34 testes, zero falhas e zero skips. Lint dirigido aprovado. Os gates integrados e o parecer independente sobre esta revisão continuam separados do ensaio.

```sh
node --test tests/legacy-v0-*.test.mjs tests/qa-legacy-v0-*.test.mjs
./node_modules/.bin/biome lint tests/helpers/legacy-v0-materializ*.mjs tests/legacy-v0-materializer.test.mjs tests/legacy-v0-converted-login.test.mjs
```

| Artefato | SHA-256 |
| --- | --- |
| [Preparador privado](../../tests/helpers/legacy-v0-materialization-fixture.mjs) | `931bf1183ba16b46dcc98176bbf1505b8c9d81e38265940a8ae101d328000d68` |
| [Materializador](../../tests/helpers/legacy-v0-materializer.mjs) | `b5369c004a3f475347087240ce9be822d13e3d332deea62d07e0755d163dbc13` |
| [Cenários de conversão](../../tests/legacy-v0-materializer.test.mjs) | `f8ce6a8375f64501c7779ec93f5ea59831aab8a51b5567e6e738af1b35290de9` |
| [Acesso após conversão](../../tests/legacy-v0-converted-login.test.mjs) | `0e6a02ae8cde7ad2af96ba552c71a14115b0409fc15181f9f2b1b7820cd6acc5` |

### 16/12 · Reexecução do acesso após conversão

O hash anterior identifica o ensaio de 15/12. A versão de 16/12 do [teste encadeado](../../tests/legacy-v0-converted-login.test.mjs) usa a [entrada assíncrona e a limpeza pelo processo pai](story-1-1-2-v0-reactivation-20261215.md). Seu SHA-256 é `3d0c4eaaccb2e3de65ab255bc2d07cafb4a049d57d5f93f77d6502b7fb8186ed`. O acesso após a conversão passou no macOS e no Linux isolado. A candidata, o conversor e o verificador mantêm as verificações anteriores.
