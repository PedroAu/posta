# Supervisor V2: vínculo da release e bootstrap — 02/12/2026

Incremento das Stories 1.1 e 0.2. Produção e envio permanecem fechados. Esta nota sucede, sem substituir seus hashes históricos, o [ensaio de supervisor e egress](supervisor-v2-egress-20261202.md).

## Implementação

- O entry V2 captura o launcher e o novo verificador de release antes de executar código. O perfil recebe o verificador concreto; falhas na construção e a saída do supervisor fecham esse recurso.
- O verificador usa a seleção administrativa já existente, sem novo seletor por ambiente. Compara manifesto, hashes e identidades dos arquivos da release com os descritores Node 19–22, o executável, o pin no FD25 e o argv esperado. Revalida seleção e processo; um resultado ausente ou divergente recusa a observação.
- A fase Python do launcher e os dois helpers têm contratos distintos de argv e FDs. O processo Node usa os argumentos restritos reais, incluindo `--permission`; sua identidade não é inferida apenas do nome do processo.
- `prepare-supervisor-integrity.py --v2-policy` gera a policy 4 a partir das identidades fixas e dos arquivos instalados; `--v2` gera o manifesto correspondente. Nenhum dos comandos instala ou inicia serviços. A admissão continua dependendo dos outros controles.
- O ensaio completo revelou duas dependências indevidas da ordem de chaves JSON: a identidade da tabela no plano e o head da observação assinada. Ambos agora são reconstruídos na ordem canônica existente, após validação estrita. As regressões preservam a assinatura com JSON reordenado e recusam adulteração do conteúdo.

## Validação e limites

O runner de integridade Linux passou sobre 12 fontes e 13 units, com arquivos root reais. Gerou a policy 4 e verificou shape/pins, recusando alteração de fonte, symlink e hardlink. Não iniciou serviços: `policyOperational:false` e `productionReady:false`.

Os gates gerais desta rodada usam o Node suportado **22.23.5**. Seis testes que antes exigiam stderr vazio passaram a aceitar exclusivamente o aviso completo conhecido de `node:sqlite`; qualquer saída adicional continua falhando. Nenhum aviso é suprimido globalmente. Isso corrige a portabilidade dos testes, sem alterar o comportamento da aplicação.

O runner `npm run test:linux:coordinator-full-launcher` passou: executa o `_exec_contract` real, os dois helpers e o entrypoint Node, incluindo a validação do contexto fechado do spool e encerramento limpo. O canal de autoridade é carregado, mas não realiza operações de dados; o canal de testemunhos recebe duas respostas. O ensaio injeta falhas depois de iniciar um e dois helpers e comprova `kill`/`wait` sem processos remanescentes. Seleção, materiais e backend de autoridade são sintéticos, incompatíveis com seleção produtiva; o supervisor systemd não é executado.

O runner `npm run test:linux:supervisor-v2-release` exercita oito testes em Linux, incluindo FDs reais por `/proc`, hash, modo, proprietário e hardlink. A matriz do processo principal usa fixtures/mocks para seleção, identidades, argv, PID e revalidação final; não deve ser confundida com a observação do verificador sobre um coordenador produtivo. A revisão corrigiu um falso positivo no teste de executável e removeu um mock que ignorava a comparação de argv; os testes finais afirmam o ponto efetivamente alcançado.

## Gates finais

| Verificação | Resultado |
|---|---|
| `npm test`, Node 22.23.5 | 1.709 testes: 1.691 PASS, 18 skips, zero falhas |
| `npm run test:python`, Python 3.14.6 | 516 testes: 509 PASS, sete skips, zero falhas |
| Lint | PASS, quatro informações preexistentes |
| Typecheck e build | PASS |
| Release/proc Linux | 8/8 PASS; mesma suíte no macOS: 7 PASS, um skip |
| Integridade Linux | PASS, 12 fontes/13 units, policy shape/pins; serviços não iniciados |
| Launcher completo Linux/Node 22.23.5 | PASS, autoridade sintética, sem supervisor systemd |

Os testes gerais Python em macOS emitiram avisos de depreciação de `fork` em processo com threads; não houve falha. Os skips permanecem discriminados pelos runners e não contam como provas positivas.

A imagem do launcher é `node:22.23.5-bookworm`, ID `sha256:7c400d78797d8cbe3f6bb21d2227b86af4cd24b0014cc9f62ff989cc16de988e`. Integridade/proc usam `posta-systemd-fixture:20261202`, ID `sha256:2112f316cbc398294094df1850c75d4b70a0c50f4fb9a4b495f7a2c521b42d29`. Contêineres são descartáveis, sem rede e com workspace somente leitura; apenas o launcher recebe `SYS_PTRACE` dentro do contêiner para ler `/proc` entre UIDs distintos. Não há PID/network do host nem acesso AWS.

[Hashes e resultados capturados](supervisor-v2-release-binding-20261202-final.json) vinculam estas evidências aos arquivos finais. Logs em `/tmp` são temporários. A execução local não comprova autoridade externa, contenção de banco/SES, ingestão de mensagens reais, recuperação AWS ou permissão para o corte.

## Trabalho necessário antes do corte

1. Executar e observar a composição simultânea sob systemd, com política, identidades, credenciais e cgroups reais.
2. Provisionar e revalidar a autoridade externa; comprovar contenção da geração antiga e das credenciais SES.
3. Conectar os ingressos duráveis e o consumidor à composição validada; provar reconciliação e recuperação completa.
4. Revalidar o servidor e os serviços AWS e reunir evidências vinculadas à release para o corte. Saída de manutenção não habilita envio.
