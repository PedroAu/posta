# Supervisor V2 e egress de testemunhos — 02/12/2026

Stories 1.1 e 0.2. Implementação local; produção e envio permanecem fechados.

## Mudanças implementadas

- Entry V2 fixa `RoleProfileV2` e policy 4. Captura e verifica todos os sources, fragments, policy e interpretador antes de executar código. Revalida os caminhos e vincula a configuração à captura inicial: regenerar o manifesto durante a execução também fecha a geração.
- `prepare-supervisor-integrity.py --v2` mede arquivos já instalados e produz o manifesto específico. Não instala nem inicia serviços. O entrypoint operacional continua recebendo zero argumentos.
- Correção no entry legado: aceita e verifica `fragments`, como o preparador já produzia, e executa somente os bytes do bootstrap cujo hash foi conferido. Um arquivo trocado entre verificação e carregamento é recusado.
- Guard V2 independente do V1, com tabelas e arquivos de estado fixos por main/DLQ. Startup/falha/parada invalidam o estado e aplicam deny-all somente ao kind correspondente. A publicação exige observação nft bem-sucedida e deadline ainda válido.
- Ensaio nft real identificou um erro que mocks não detectavam: identificadores de table e set pertencem a namespaces diferentes e podem coincidir. O parser foi corrigido; identificadores de sets/chains/rules continuam conferidos no escopo apropriado.
- Candidato supervisor V2 separado do legado; guards root fora da slice dos quatro papéis, dialers dependem do guard respectivo. Dependências duplicadas do coordenador removidas e pin do installer atualizado.

## Evidência local

| Verificação | O que comprova | O que não comprova |
|---|---|---|
| Entry V2, 7 testes dirigidos | Manifesto exato, duplicação de chave recusada, metadados, captura, drift e carregamento dos bytes verificados | Processo completo sob systemd |
| Entry legado, 4 testes | Compatibilidade com fragments e rejeição de bootstrap substituído | Implantação da correção |
| Preparador, 4 testes | Shape V1/V2 e vínculo do entry usado para provisionar | Aprovação administrativa do manifesto |
| `test:linux:supervisor-v2-integrity` | Proprietário root e caminhos reais; captura de 11 sources/13 units; recusa alteração, symlink e hardlink | Policy operacional: a fixture usa policy deliberadamente inválida para admissão |
| `test:linux:supervisor-v2-units` | Parse e ordenação das 13 units sem warnings pelo systemd-analyze | Start, cgroups, credenciais, watchdog ou recuperação |
| Guard, 17 testes dirigidos | Validação, stop, prazo, ordem de publicação e escopo da limpeza | Efeito de pacotes na rede |
| `test:linux:witness-nft` | Tabelas/sets nft reais, regra extra rejeitada, mutação main preservando DLQ | Isolamento contra root comprometido, tráfego, UID por pacote, TTL temporal, DNS ou systemd |

As fixtures rodam em contêineres descartáveis com workspace somente leitura e `--network none`. Somente a fixture nft recebe `CAP_NET_ADMIN`, dentro do namespace do contêiner. Não usam dados, credenciais ou recursos AWS; nenhum serviço do host é iniciado. A tag de imagem local não é uma identidade imutável; seu ID será registrado junto às evidências finais.

## Integração ainda em validação

**Atualização de 14/12/2026.** O P1 descrito abaixo retrata 02/12. O verificador atual confere individualmente os FDs 19 a 22 com as identidades e hashes da release. Os [ensaios offline com policy 6](story-1-1-role-profile-v2-20261214.json) observaram o Node e os dois auxiliares simultaneamente no systemd com a linha de comando verificada. A comprovação vale para a autoridade sintética. A ativação 0019 no serviço selecionado, o host AWS, os ingressos reais e a recuperação seguem pendentes.

O adaptador RoleProfileV2 está integrado ao bootstrap sem selecionar perfil por ambiente/argv. A cadeia V2 usa seu ledger, faz preflight antes da gravação e retira a slice somente após aquisição; o caminho legado preserva seu comportamento anterior. Contraprovas cobrem FD arbitrário, helper não pinado, GID errado, UID misto/fora do cgroup e preflight sem gravação/retirada. As 79 verificações Python dirigidas passaram.

**P1 aberto:** FDs 19–22 do Node ainda não são comparados individualmente aos hashes da seleção/release; propriedade root, inode relativo ao exe e argv não substituem esse vínculo. Falta também executar a transição Python launcher → Node com os dois helpers e a composição completa sob systemd. A janela de bootstrap e as propriedades efetivas das units precisam dessa prova; parse/ordenação não as resolve. O perfil permanece candidato, sem promoção.

Continuam necessários: policy operacional provisionada, prova simultânea dos helpers/coordenador com argumentos reais, composição sob systemd, autoridade externa real, contenção de banco e credenciais SES, ingressos/SQS, reconciliação e recuperação completas na AWS. Nenhum resultado desta nota habilita admissão, ACK, exclusão, envio ou corte.

## Gates finais deste incremento

- `npm test`: 1.706 testes, 1.688 PASS, 18 skips, zero falhas.
- `npm run test:python`: 504 testes, 498 PASS, seis skips, zero falhas; repetido após o último ajuste de GID.
- `npm run lint`: PASS, quatro informações preexistentes; `npm run typecheck` e `npm run build`: PASS.
- 79 testes Python dirigidos do supervisor: PASS; re-QA independente dos fixes confirmou 64 testes no subconjunto revisado.
- Os três runners Linux versionados passaram sobre os arquivos finais; `git diff --check` passou.

**Ambiente dos gates gerais:** Node local `v25.8.1` e Python `3.14.6`. Esse Node não está no intervalo declarado em `package.json`; estes resultados não substituem a validação da release no Node suportado. As fixtures Linux usam a imagem local `posta-systemd-fixture:20261202`, ID `sha256:2112f316cbc398294094df1850c75d4b70a0c50f4fb9a4b495f7a2c521b42d29`, com Python do Debian. Não se verificou nesta rodada o runtime instalado na AWS.

Os [hashes e resultados capturados](supervisor-v2-egress-20261202-final.json) vinculam esta nota aos arquivos testados. Os logs completos em `/tmp` são temporários; o JSON mantém suas contagens, hashes e resultados das fixtures.
