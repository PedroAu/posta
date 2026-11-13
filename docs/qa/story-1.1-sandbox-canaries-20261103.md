# Story 1.1 — canários locais de confinamento para rollback

- Data: 2026-11-03
- Papel: @devops; testes exclusivamente sintéticos em diretórios temporários
- Ambiente observado: macOS 26.6.2, Node v25.8.1, `/usr/bin/sandbox-exec`
- Resultado: **contenção parcial; NÃO autoriza iniciar a release anterior nem prova rollback funcional**

## Insumos e rastreabilidade

| Insumo | SHA-256 |
| --- | --- |
| ADR-003 | `fa1576a6213f5bcf81ee09da344fa52e8da4e7eebdfaf9c11893295d0efdef4b` |
| ADR-004 | `d8b3d391360abc3a8d92272aa310723c469a2959209154fd4d3d0fcb07ca5ae0` |
| Ensaio integrado prévio | `607f585091558158266d25584e98d20791a681d05b87ea219601a82304b760ef` |
| `infra/aws/bundle/posta-first-campaign-20261021-ccea700c/source.tgz` | `01a8bdf7de52941ef4ece46a8516846aee206d5767fc4c0d24bed62098b43409` |

O pacote foi apenas hasheado; não foi extraído, iniciado ou restaurado neste ensaio.

## Método e resultados

Um processo Node sintético foi iniciado via `sandbox-exec -p` com política experimental que permite operações por padrão, nega `network*`, nega `process-exec` salvo o executável Node atual, nega `file-write*` salvo um subdiretório temporário de trabalho. Foi criado um segundo diretório temporário fora da subárvore permitida e um banco SQLite sintético de uma linha; nenhum caminho operacional foi usado. A política permitia apenas esse caminho explícito de escrita, mas continuava permitindo leitura por padrão: **não é uma política completa de isolamento de dados**.

| Canário | Resultado observado | Interpretação |
| --- | --- | --- |
| Escrever no diretório de trabalho permitido | PASS | O controle positivo confirma que o processo executou e a subárvore era gravável. |
| Escrever em diretório temporário fora da subárvore | `EPERM` | A escrita testada foi negada. |
| `INSERT` no SQLite sintético fora da subárvore | `ERR_SQLITE_ERROR: attempt to write a readonly database` | Inserção negada; reabertura sem sandbox confirmou contagem de uma linha. |
| Abrir listener TCP em `127.0.0.1` | `EPERM` | O listener testado não iniciou. |
| Conectar TCP a `127.0.0.1:1` | `EPERM` | O connect testado foi negado; nenhuma conexão foi estabelecida. |
| Executar `/usr/bin/true` como filho | `EPERM` | Este executável externo específico foi bloqueado. |
| Executar outro processo com o mesmo executável Node permitido | exit 0, `child-executed` | **Falha da hipótese de bloqueio geral de subprocessos**: a exceção de execução para Node também vale para filhos. |
| `setInterval` no processo Node confinado | dois ticks observados | **Timers continuam executando**: negar rede e escrita não desativa o scheduler/worker. |

Os dois processos sandbox terminaram com exit 0 e sem stderr. Os caminhos temporários foram criados com `mkdtemp`, usados apenas para estes canários e removidos após os testes. As saídas acima são observações do host e política descritos; não comprovam todos os mecanismos de IPC, bibliotecas, destinos ou variações de plataforma.

## Decisão operacional

**FAIL para prontidão do ensaio da release anterior.** A política experimental não impede o timer do worker e permite executar outro processo Node. Além disso, nega listener TCP — logo, não fornece o ingresso controlado para a prova da aplicação antiga — e ainda permite leituras fora da fixture. Também não demonstra contenção de chamadas e ingressos já existentes, bloqueio independente de rotas mutáveis, nem uma transição operacional verificável entre releases. Os canários de escrita e rede são evidência limitada de chamadas específicas, não uma garantia geral.

Para prosseguir é necessário desenhar e validar um mecanismo adicional que satisfaça todos os critérios da ADR-004 antes do carregamento da release intacta, incluindo worker efetivamente parado, ingresso de escrita interditado, proteção de dados e rede, e controles positivos/negativos. Se tais condições não puderem ser estabelecidas com fidelidade ao artefato original, manter a release anterior desligada e usar correção forward ou recuperação isolada conforme ADR-003. Este relatório não aprova deploy, envio, alteração da base operacional ou execução do pacote antigo.
