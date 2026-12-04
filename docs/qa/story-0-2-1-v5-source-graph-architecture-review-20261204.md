# Revisão arquitetural — grafo de fontes V5 em fixture fechada

**Base:** `9c76662`, Story 0.2.1. **Decisão:** GO para integrar somente a fixture diagnóstica local; BLOCK para considerá-la o primeiro gate completo de composição, autenticar uma release V5, selecionar runtime, aceitar AC1–6 ou operar no host. `candidateV5:false` e `selectionAllowed:false` permanecem obrigatórios.

## Evidência examinada

Reexecutei `tests/linux/run-spool-v5-source-graph-fixture.py` em `node:22.23.5-bookworm` com `--init`, `--network none`, 64 PIDs e worktree montada somente leitura. Exit 0; a saída informou sete arquivos, seis fontes carregadas por FDs 40–45 e filho no FD35; recusas para âncora errada, processo errado, bytes alterados, entrada extra e symlink. O SHA-256 da fonte do ensaio é `c2fcf1118e6c65d65307a93ea6d0fbfdcbd94ac4998aba6750689d62235bf39e`, igual ao handoff. `git diff 9c76662^ 9c76662 -- server packages bin scripts infra .aiox-core` foi vazio e `git diff --check` passou. Os gates gerais documentados pelo @devops passaram; esta revisão não os repetiu porque só acrescenta documentação.

A fixture usa `O_NOFOLLOW`, owner/mode/nlink, digest e identidade de arquivos antes/depois; o pai observa cmdline, executável, FDs, inodes, hash, startTick e pidfd do filho cooperativo. Isso é uma contraprova útil do mecanismo de pin de arquivo/processo **nesse ensaio**. As seis fontes são importadas por um filho sintético; nenhum caminho de operação da Posta é invocado.

## Fronteira de confiança e TOCTOU

O próprio ensaio copia as fontes, gera o manifesto e calcula a âncora que entrega ao verificador. Uma árvore substituída pode gerar um novo manifesto/âncora coerente; não existe seleção externa que estabeleça quais bytes devem ser confiados. O pin de sete arquivos também não cobre todo o bundle de uma futura release ou a cadeia de serviço/loader. Logo, `verify_graph` não autentica código de produção.

O `pidfd` e o startTick limitam confusão de PID; as verificações de `/proc/<pid>/fd/N` por pathname observam um filho cooperativo em instantes distintos. Elas não formam snapshot atômico de todos os FDs, nem excluem troca/ABA por processo adversarial entre `stat`, leitura e última inspeção. O diretório privado root:root 0700 reduz a superfície da fixture; a conclusão não deve ser extrapolada para a topologia systemd real. O caso de restauração dos mesmos bytes com metadados alterados demonstra que `expected_pins` detecta aquele drift local, não uma exclusão geral de race.

## Próximo gate da Story

O contrato arquitetural exige launcher Python Posta com bootstrap original `acquire → offer → ack → accepted → fork/exec`, transferência A29/A30 ao monitor sem lacuna, cinco processos sob systemd, inventário completo de FDs por fase, probes autenticados pós-exec e policy fixa revisada. Nenhum deles aparece neste commit. `AuthenticatedStartingOwner` segue sem call site selecionado, e o manifesto V5 confiado/loader positivo não existe. Manter `mode(runtime)` sem resposta positiva, sem scope/grant, ACK, 2xx, `DeleteMessage` ou envio.

**Conclusão:** integrar como teste estrutural parcial e preservar o bloqueio da Story 0.2.1 para release. QA deve revisar o próprio oráculo e os negativos antes do cherry-pick.

## File List

- `docs/qa/story-0-2-1-v5-source-graph-architecture-review-20261204.md`
- `docs/stories/0.2.1.story.md`
