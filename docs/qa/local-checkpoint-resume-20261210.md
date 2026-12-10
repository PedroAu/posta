# Checkpoint local da integração Posta — 10/12/2026

**Branch:** `codex/posta-resume-20261210`, recuperada de `0c8693b` em worktree durável. O checkout principal permanece em `7407304` e seus arquivos não rastreados anteriores não foram incluídos. Não houve push, merge, AWS API, SSM, SES, ACK externo, `DeleteMessage` externo ou envio real neste checkpoint.

## Estado conferido

- Story 0.2.1: o pin do grafo V5 é de fixture, com `candidateV5:false` e `selectionAllowed:false`. O launcher Posta é importado, sem executar `main()` ou bootstrap. A variante V5 selecionada, cinco processos, handoff monitorado e aceite AC1–6 seguem abertos.
- Story 1.1.2: V07 é um oráculo apenas sintético de consentimento e supressão. A story continua `Draft`, `planSealed:false`; P1 real não é elegível para migração.
- Story 1.2.2: as marcas de fase AC2 e a perda diagnóstica FD7 são exercitadas em fixture multiprocesso. AC2 é parcial e AC9 não foi aceito; não há tick produtivo nem ingressos duráveis comprovados.
- A tentativa não commitada de bootstrap V5 na antiga worktree temporária não está nesta branch: `codex/posta-v5-real-bootstrap-20261204` permanece em `0c8693b`. O próximo incremento deve partir da [decisão arquitetural](../architecture/spool-v5-real-launcher-handoff-next-cut-20261204.md) e passar por revisão própria.

## Gates repetidos na worktree recuperada

| Gate | Resultado | SHA-256 do log |
| --- | --- | --- |
| `npm run lint` | exit 0; seis infos existentes | `623191944d6a22224d462fe1aa0f2b7c42eec4a38942dae981bc6b8041e06656` |
| `npm run typecheck` | exit 0 | `809ef3abe4a6d21938a073d6e19ae7a489347937b99131a3ee1ed12ce36dadb5` |
| `npm run build` | exit 0 | `b3f081b453d6acef3df1442b2ee0c4bc411978f7c83f7301a42c3e92808f31eb` |
| `npm test` | 2.359 testes; 2.213 PASS, 146 skips, zero falhas | `d6a37958bb2414642e6d3a4730c3be54d3715277e19d69531c81f8347c762f5b` |
| `TMPDIR=/Users/pedroaugusto/t npm run test:python` | 920 testes; 163 skips, zero falhas | `3b7bcecf71b412482d7a7d493046b518c73fb4e9755b75e48a107a8f47c8796d` |
| V5 Linux sem rede | fixture PASS; 8/8 negativos QA PASS | `c3e81d8c23c690201e5b1cc8c6c8d008746161a9914a73e7f8d996b76e744317` / `5e4e0c07c5e613bc60f4a4135dd5938f4456f323492b23fb0400047735ce07bf` |
| V07 Linux sem rede | 18/18 PASS | `4e21c1cc8de3f77e9f0218d4d859adacbd7ad13be93a8ae3adba25db1ed37449` |
| AC2 Linux multiprocesso sem rede | 3/3 PASS | `57f8dfe8182f4c54f381f602dd00c884c164ae1acc7c5b5e38642f99d6210620` |

Logs completos: `/Users/pedroaugusto/Documents/Pedro/posta-gates-20261210/`, fora do repositório. O Docker Desktop estava desligado na primeira tentativa de foco Linux; nenhum teste iniciou naquela tentativa. Após iniciar o daemon, os focos acima passaram. Estes gates demonstram o código local e as fixtures indicadas; não demonstram implantação, autoridade do host real, entrega por SES ou agendamento operacional.

## File List

- `docs/qa/local-checkpoint-resume-20261210.md`
- `docs/estado-do-projeto.md`
- `docs/stories/0.2.1.story.md`
- `docs/stories/1.1.2.story.md`
- `docs/stories/1.2.2.story.md`
