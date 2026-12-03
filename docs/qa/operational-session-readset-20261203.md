# Consulta autenticada de sessão por índices — 03/12/2026

A rota normal `/api/session` deixa de reconstruir todas as linhas do banco a cada consulta quando há um gateway V2 e os três índices necessários. O caminho de login/logout, suas reservas, KDF, scopes e journal de escrita permanecem com a verificação completa. Nenhum arquivo de gateway, verifier ou fast path compacto foi alterado neste recorte.

## Prova usada

O coordenador continua dono exclusivo da conexão e da fila. Em `auth.inspect`, autentica journal/head e raiz incremental antes da consulta remota; após `observeHead` confirmado, revalida a mesma cabeça/raiz/fence numa nova transação. O novo leitor utiliza os índices existentes `read_sessions_token_v1` (chave de consulta HMAC), `read_users_id_v1` e `read_tenants_id_v1`.

Cada consulta exata exige página inicial completa, sem cursor sucessor, cardinalidade zero ou um e multiplicidade física unitária. A enumeração vem da árvore autenticada; a API do gateway valida folha primária e bytes físicos. Ausência de índice é diferente de ausência de registro e seleciona o fallback de auditoria completa. Usuário/tenant ausentes e sessões expiradas preservam o resultado nulo legado. Sessões duplicadas, inclusive linhas idênticas, não concedem autorização. Proprietário/tenant/demo divergentes são recusados.

O resultado expõe somente a projeção pública. Tokens legados mantêm a mesma gramática de `session-identity.mjs`; campos não públicos, como password/settings, não são decodificados pelo domínio. Expiração é conferida também ao concluir a leitura. Receipt, raiz e fence são revalidados sincronamente; o contexto reconfirma journal/head antes de sair. Não há capability de leitura persistida entre transações, callback externo, credencial devolvida ou autorização de escrita.

A prova não representa auditoria global de todas as linhas a cada GET: a auditoria integral no bootstrap/recovery e a contenção física contínua continuam necessárias. Consultas incompletamente portadas e mutações usam seu caminho completo anterior. Não há aceite AC9 global.

## Testes e baseline

- Quatro testes dirigidos de paridade, ausência, expiração, órfão, token legado, dados não públicos binários, duplicidade sessão/usuário/tenant, revogação/root antigo, rollback, owner/demo/cross tenant e catálogo incompleto.
- Seis testes HTTP de autenticação passaram em Node22 após a integração; a suíte dirigida final inclui o novo cenário de GET concorrente ao logout, com inspeções posteriores obrigatoriamente nulas e nenhuma reserva extra.
- O workload usa subprocesso externo e probes HTTP reais. `session` agora é marcado como implementado; descadastro/feedback/controle permanecem explicitamente não implementados e seus status não são aceitos como evidência de funcionalidade.
- Controle comparável: mesma árvore e harness, único overlay temporário de arquivo força `indexedSession=false`. Não existe flag de produção para desligar provas. A execução otimizada usa a fonte real sem overlay. Contagens3/129 e resultados finais serão registrados após o término, com hashes.


## Resultado comparável observado

Node22.23.5, containers sem rede, fontes somente leitura, nenhum outro teste/benchmark iniciado durante as duas medições. Mesmo harness/árvore; overlay de controle desliga somente a leitura indexada de sessão. Autoridade e supervisor são fixtures; aplicação/coordenador compartilham processo, driver HTTP é subprocesso externo. Não representa prova systemd de desempenho.

| 129 contatos | Controle full audit | Índices de sessão |
| --- | ---: | ---: |
| Tempo total do workload | 109,113 s | 111,363 s |
| Heartbeat máximo | 27,420 s | 31,473 s |
| Heartbeat p95 | 10,464 s | 1,027 s |
| Sessão HTTP p95 | 27,280 s | 31,328 s |
| Amostras HTTP por probe | 5 | 8 |
| Reservas / head final | 7 / 7 | 7 / 7 |

O tempo total piorou aproximadamente2,06%, e o pico de bloqueio também piorou. Não há ganho geral demonstrado nem aceiteAC9. Mudou a distribuição de tempo e a quantidade de sondas concluídas; percentis de tamanhos amostrais tão pequenos não são SLA nem prova estatística.

Para isolar o custo do GET da espera atrás dos commits, uma segunda medição usou o mesmo fixture/contexto, sem scheduler, com cinco leituras e zero reservas/head0. Medianas: três contatos248,336→152,998ms;129contatos3344,518→189,384ms. Esse resultado mostra redução do custo da consulta portadora das provas; não elimina o gargalo das escritas e de outras consultas que conservam full audit. Os JSONL brutos e a descrição exata do overlay são preservados ao lado deste relatório.


## Fechamento do recorte

16/16 testes dirigidos Node22 Linux PASS (36,854s), pacotes25/25 PASS, lint PASS com seis informações preexistentes, typecheck e diff-check PASS. QA independente comunicou9/9 (teste deste recorte + readset existente) e2/2 próprios (expiração durante leitura e root/owner divergentes), hashes coincidentes, sem falha confirmada. A suíte geral final será coordenada após estabilização do conjunto, com owner ativo; não reaproveitar a rodada geral intermediária68813 como PASS.

Limite específico de cobertura: continua necessário testar no contexto a revogação do supervisor FD6 durante o await de observeHead. O resolveMode faz poll no início; os checks posteriores do contexto repinam main/cliente. Não há falha reproduzida reportada neste recorte e não foi alterado o módulo de scopes congelado. A evidência de readset local não substitui essa contraprova remota.
