# Parecer PO — prontidão da Story 0.2 para o corte de ingresso

**Data:** 04/12/2026. **Base:** `007afe5`. **Veredito:** **NO-GO para `Ready`** da Story 0.2; permanece `Draft`. **Pontuação:** 5/10, confiança alta no bloqueio. Revisão documental local de [Story 0.2](../stories/0.2.story.md), [ADR-021](../architecture/decisions/ADR-021-corte-autenticado-ingresso-replay.md), [contrato SourceCut](../architecture/ingress-source-cut-data-contract-20261204.md), [matriz @qa](source-cut-adversarial-matrix-candidate-20261204.md) e [PRD](../product/posta-core-parity-prd.md). Nenhum AWS, host, SQLite real, ACK, exclusão SQS ou envio foi executado.

## Validação do draft

O template essencial está presente: Status, Executor Assignment (`@dev` distinto de `@architect`), Story, ACs, tarefas, Dev Notes, Testing, Change Log, Dev Agent Record e QA Results. Não há placeholder de template. `coderabbit_integration.enabled: false` no `core-config.yaml` do projeto e a Story contém o aviso de revisão manual. Os ACs 1–10 descrevem resultados observáveis e riscos de falha; a dependência da Story 1.1 ainda está `InProgress`.

| AC | Critério e fonte de prova exigida | Situação para `Ready` |
| --- | --- | --- |
| 1–4 | Preflight/CLI, receiver independente, RFC 8058 e SNS autenticado; testes de formato, assinatura, tópico, falha e ausência de segredos. | O receptor operacional ainda devolve `503`. Interfaces FD32/33 e fixtures não demonstram aceite persistido; perfil spool/autoridade continua candidato. |
| 5–6 | Commit de intenção e barreira antes de `2xx`, identidade idempotente, duplicata/crash e quarentena. | Há fixtures de staging/spool/replay, mas falta issuer operacional, autoridade spool independente e lock/fence entre processos sob o perfil real. |
| 7–9 | Replay antes de envio, SourceCut causal, remoção reconciliável da barreira e saída sem ligar envio. | ADR-021, contrato e matriz definem invariantes; faltam schema/wire versionados, migração/handover, autoridade e cobertura causal verificáveis. Fase 6 local ou ausência da linha não bastam. |
| 10 | Backup/restauração, capacidade, privacidade, retenção e procedimento quando `503` não recebe retry. | Política de retenção/custódia e limites de capacidade não foram aprovados; a matriz mostra que `503` de tentativa única deixa cobertura `unknown`. |

## Bloqueios para `Ready`

1. **Fronteira de autoridade:** @architect deve fechar o perfil FD6/spool, FDs 29–31, grant de uso único, revogação, lock/fence global e sua composição com main, witness e worker. A ADR-021 os declara candidatos; o perfil main atual não autoriza spool.
2. **Plano físico e protocolo:** @data-engineer deve fixar migração de nova geração spool, migration main 0019, catálogo/checkpoint, bytes de wire e vetores de referência para `data_seq`, recibos, digests, CAS e reconciliação. O DDL do contrato SourceCut é proposta, sem hash de manifesto aceito; não instalar por alteração ad hoc.
3. **Cobertura de pedidos e falhas:** @architect/@data-engineer/@qa precisam fechar uma fonte de prova causal para todos os aceites até o cut e contraprovas de crash, corrida, restauração, resposta perdida e `503` sem retry. Um pedido que recebeu `503` e não foi repetido não pode virar aceite nem ser declarado inexistente. Sem cobertura, saída de manutenção permanece fechada.
4. **Decisões de produto e proteção:** @po/proprietário e segurança devem validar retenção/acesso/descarte da evidência, custódia de chaves, limites de capacidade e procedimento para o usuário após `503`. A Story proíbe inventar canal de atendimento, RPO/RTO ou armazenamento externo; nenhum valor foi escolhido aqui.
5. **Dependência operacional:** integrar e validar os contratos de contenção/recuperação da Story 1.1. O P1 diagnóstico não prova writers contidos, autoridade ou backup restaurável. Provas host/systemd/AWS permanecem gates separados mesmo após um futuro `Ready` local.

O caminho útil agora é concluir contratos e testes de recusa local sob gates fechados. **Não** implementar o issuer produtivo a partir do comparador de fixture, alterar HTTP `503` para `2xx`, remover a barreira, fazer ACK, `DeleteMessage` ou iniciar envio. Uma fatia posterior pode ser validada para `Ready` quando perfil, schema/wire, oráculos e decisões de produto estiverem fechados; a Story inteira não é promovida por fixtures.

## Verificação desta revisão

Foram lidos os artefatos acima, `docs/stories/README.md`, o template de Story, `core-config.yaml` e a constitution. Links locais e `git diff --check` são os gates desta alteração documental. A base `007afe5` já passou lint, typecheck, build, Python 811 testes sem falhas (93 skips) e Node 2.282 testes/2.188 PASS/zero falhas (94 skips), registrados na Story 1.2; esses testes não exercitam o issuer SourceCut nem tornam a Story 0.2 `Ready`.

### File List

- `docs/qa/story-0-2-po-ready-review-20261204.md`
- `docs/stories/0.2.story.md`
