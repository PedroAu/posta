# Story 0.3 — ensaio sintético de spool e replay

## Rework de isolamento físico — revisão pendente

O gate arquitetural FAIL reproduziu um hardlink entre duas fixtures que compartilhou o mesmo spool. O harness agora registra as fixtures criadas no processo, cria os arquivos com `O_EXCL`/`O_NOFOLLOW`, verifica tipo, número de links e identidade de dispositivo/inode e repete as verificações antes das operações. Testes adicionais recusam arquivos preexistentes, hardlink entre fixtures, symlink e substituição ou hardlink detectável após abertura; a fixture de origem permanece sem alterações.

Resultados após o rework: testes dirigidos **15/15**, lint e typecheck PASS, suíte **162/162**, sem skips, e build PASS. Hashes atuais: helper `cedce577585cf8330e763d2eb60045dd46047b4556625325d4f0693c25173dbd`; testes `e8fa1e687fe365c5bda4ba0740043917e48d66c8bd3d10ff20e398e5c30956e6`. Os hashes e contagens históricos abaixo se referem aos bytes anteriores.

**Limite importante:** `DatabaseSync` não expõe a identidade do descritor SQLite para esta validação. As verificações são por caminho e não provam ausência de substituição concorrente entre a verificação e a abertura ou execução SQL. O harness pressupõe diretório temporário exclusivo controlado pelo teste e nenhum escritor concorrente malicioso; o registro é restrito ao processo. Os handles `spool` e `main` são expostos aos testes e SQL direto não passa pelas verificações das operações públicas. Isso não é fencing nem uma garantia de isolamento para produção. Como o gate exige tratar a substituição entre verificação e abertura, o achado permanece **parcialmente resolvido** e a story fica `InProgress` até decisão/revisão independente. O gate também observou que conflito mantém `clean=false`, mas não bloqueia um replay ou registro idêntico posterior; essa semântica ainda precisa de decisão antes de reutilização na 0.2.

**Data:** 2026-11-03  
**Escopo:** helper isolado e fixtures SQLite temporárias; revisão independente pendente.

## Contrato e decisões

`tests/helpers/synthetic-intake-spool.mjs` expõe `makeFixture`, `openHarness`, `frame` e `unsubscribeKey`. A fixture cria diretório exclusivo no diretório temporário do sistema e dois arquivos SQLite separados, `spool.sqlite` e `main.sqlite`; o helper exige caminhos explícitos e valida diretório e nomes. `dispose` zera a chave efêmera no buffer e remove a fixture. Não importa runtime, `.env` ou adaptadores e não abre listener ou rede.

O frame v1 concatena, para cada campo, comprimento em bytes como **inteiro sem sinal de 32 bits big-endian** seguido pelos bytes exatos. O domínio é o primeiro campo e contém `/v1`. UTF-8 é usado para strings; o token é `Buffer` opaco. A chave de dedup é HMAC-SHA-256 com domínio `posta/unsubscribe-dedup/v1` e chave de 32 bytes. O vetor fixo foi calculado independentemente com OpenSSL. Essa escolha é uma convenção do experimento, não contrato aprovado de produção.

O spool tem `identity`, `intent` e `conflict`: versão/instalação, UUID, tenant e referência de destinatário sintéticos, tipo e subtipo, dedup, digest e estado. Replay rejeita destinatário diferente do vinculado à intenção. SNS usa hash de frame do par exato tópico/MessageId e instalação, independente do subtipo; mesmo digest é duplicata e conteúdo divergente cria conflito sem retorno de aceitação. O banco principal fake mantém `identity`, `applied` e `suppression`, com FKs e chaves únicas. Apenas digest do payload é persistido; o efeito fake é uma supressão sintética, não uma implementação de feedback SNS.

O replay comita marcador e efeito fake no principal e depois comita `applied` no spool, sem `ATTACH`. Se a segunda etapa falha, a repetição verifica o marcador e não duplica o efeito. Digest incompatível leva a quarentena. Pendências, quarentena ou conflitos impedem `clean`. O harness não resolve conflitos nem expira evidência.

## Verificações

| Verificação | Resultado |
| --- | --- |
| `node --test tests/synthetic-intake-spool.test.mjs` | 13/13, exit 0 |
| `npm run lint` | PASS, exit 0, 79 arquivos |
| `npm run typecheck` | PASS, exit 0 |
| `npm test` | PASS, 160/160, 0 skips, exit 0 |
| `npm run build` | PASS, exit 0 |

Os testes incluem vetor fixo, bytes UTF-8 e ambiguidade de frame, dedup/conflicto SNS incluindo subtipos e tópicos, identidade/versão incorreta, integridade/reabertura, falhas antes/depois do commit principal e spool, falha SQLite, digest divergente, isolamento de instalação/tenant, captura de logs sem token/chave/payload e interceptação de `fetch`/`Socket.connect` sem chamadas durante o ensaio. Todos os dados são sintéticos; chaves de teste são efêmeras salvo o vetor público fixo. As falhas são injeções controladas na mesma execução e reabertura dos arquivos; não comprovam crash físico ou perda de energia.

## Hashes nos bytes testados

| Arquivo | SHA-256 |
| --- | --- |
| `tests/helpers/synthetic-intake-spool.mjs` | `a390c13c45e683d7199c059e9f023f98f9e9810a7eb63fc07ce5360d6c6fbd5b` |
| `tests/synthetic-intake-spool.test.mjs` | `9892220bb22c5baa1667859a3d07071019d3b92d0c0815d641972665cd1bc7fe` |

## Limites e DoD

AC1–AC8 foram exercitados dentro do escopo sintético. Código de teste e estrutura usam Node/SQLite já instalados, sem dependências novas; CodeRabbit está desabilitado e houve inspeção manual. Os quatro gates passaram; não há UI aplicável. A remoção futura dos arquivos de teste não altera o banco de negócio. Os testes não oferecem receptor, resposta HTTP `2xx`, autenticação de assinatura SNS, lock de SO ou fencing, criptografia operacional, política de retenção/reinscrição, RPO/RTO, roteamento, cutover, deploy ou envio. WAL e `synchronous=FULL` demonstram apenas o comportamento local testado, não durabilidade após perda de host. Story 0.2 permanece Draft/NO-GO e exige essas decisões e revisão próprias.
