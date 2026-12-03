# QA independente — consulta de sessão indexada

Data: 03/12/2026. Escopo limitado à consulta de sessão no checkpoint V2.

Em Node 22.23.5/Linux, com rede desativada e fontes montadas somente para leitura, passaram 9 testes de consulta de sessão e read-set, 2 testes independentes e 10 testes do adapter de autenticação e do verificador de head. Os dois primeiros grupos rodaram com UID 1000. O terceiro rodou como root em contêiner isolado, pois a fixture usa o materializador administrativo que exige esse UID. O lint do teste independente passou.

As verificações cobrem paridade com sessão legada, sessão expirada ou inexistente, duplicidade, alteração de proprietário e tenant de demonstração, revogação, rollback e recusa de raiz antiga. Os novos testes cobrem expiração no decorrer da leitura, raiz divergente e proprietário divergente, preservando a sessão. O teste HTTP existente exercita inspeção e logout concorrentes sem reserva extra ou autorização obsoleta. A ausência do catálogo usa fallback de auditoria integral em vez de concluir que a sessão está ausente.

O contexto examinado autentica o head antes da consulta remota, revalida após a resposta e volta a verificar o head depois da leitura. Não houve falha funcional confirmada nos cenários executados. Autoridade, supervisor e FD7 foram simulados. Este parecer não comprova concorrência com um escritor externo no host, integração AWS, desempenho sob carga ou AC9. Nenhuma contraprova anteriormente bloqueada pela ferramenta foi repetida.

## Hashes do snapshot

- `server/intake/operational-session-readset.mjs`: `75b5c1c2ed6c1f961818b0833c09777056f241c3b4ce8d111a743411b734abba`
- `server/intake/operational-main-coordinator-context-engine.mjs`: `11f6561c1309b0cf53b9d31c673a7dae9056c3b6337e56e98c0957ecc09f1595`
- `tests/operational-session-readset.test.mjs`: `c35af312f1d176f3fce0935c614beeba49241203a52d6b70fa7266e42e2c21d8`
- `tests/qa-operational-session-readset.test.mjs`: `e08d901f7a30bf88279cf9736c5cb7f717b06d8993970bbd367c83a4e443be24`
- `tests/operational-auth-api.test.mjs`: `6de0cf814a568085d879fd17d2c9fb2769ba3cfb4ffd4f116d73e1560de489f0`
- `tests/main-checkpoint-v2-indexed-selection.test.mjs`: `edafd312749838f0042a6318acdf4d24838d27fbc075476c51b0dffb1c72a502`

Logs temporários: `/tmp/posta-qa-session-index.log` e `/tmp/posta-qa-session-index-context.log`.

## Achado posterior — revogação durante consulta remota

Uma contraprova funcional em Node 22/Linux pausou a resposta `observeHead` durante `auth.inspect`, encerrou a sessão simulada do supervisor e então liberou a resposta. A consulta retornou normalmente, embora a sessão já estivesse encerrada. Nenhuma reserva foi feita. O teste `tests/qa-session-supervisor-revocation.test.mjs` falha enquanto o resultado for aceito; o hook de pausa é restrito à fixture `tests/helpers/operational-main-v3-fixture.mjs`. A correção e revalidação independente ficam pendentes. A prova usa supervisor e autoridade simulados e não reproduz uma falha do host AWS.

**Re-QA após correção.** Em Node 22.23.5/Linux, contêiner isolado sem rede e com fontes somente leitura, passaram 6/6 testes. A contraprova original agora recusa o resultado, assim como as operações de login e logout quando o supervisor é encerrado durante `observeHead`. Um quarto cenário simula EOF nesse intervalo e verifica que o canal permanece fechado mesmo após a remoção da falha. Os outros dois testes cobrem capacidades inválidas e modo de recuperação. Nenhuma reserva ocorreu nas contraprovas. O lint dos arquivos QA passou.

Hashes revisados: `server/intake/operational-supervisor-scope.mjs` = `98762bc02c025e61a36505c1589cae68850fbc38bb59b3a2185882979c0151a0`; `server/intake/operational-main-coordinator-context-engine.mjs` = `0633a3a78365f7d85400772a14ce30ec12de3ff11de852acffc82fcb309836df`; `tests/qa-session-supervisor-revocation.test.mjs` = `6851446a911d073d023a256c43587332670802a0577413851f04b49988c11bfa`; `tests/helpers/operational-main-v3-fixture.mjs` = `ff9afc38ee0936e3cd8ad6c2d4052eae07dd8041895605fd70444f338003be9f`.

**Fallback por catálogo parcial.** Um ensaio adicional criou uma fixture sintética em que `sessions` é uma view, preservando a consulta legada e deixando ausente o índice de sessão no catálogo. A consulta retornou o usuário pelo fallback de auditoria integral. Na repetição, um EOF simulado foi detectado no primeiro poll após a auditoria e impediu a resposta. Nenhuma reserva ocorreu. O teste completo passou 5/5 em Node 22/Linux isolado e o lint dirigido passou. A auditoria V2 executada nessa fixture é síncrona; o ensaio observa a verificação imediatamente posterior, sem alegar interrupção no meio da varredura.

Hashes finais da fixture e do teste: `tests/qa-session-supervisor-revocation.test.mjs` = `82ff2436cac793d59119b1fe10bbd8cef54964a37d321016c8db05f1ee6bc135`; `tests/helpers/operational-main-v3-fixture.mjs` = `e6f6585f6a46a137891501cf8fc5664869cd28620e371d1ccded3af1ac9f277f`. Os hashes anteriores identificam a rodada anterior. A autoridade e o supervisor continuam simulados nesta re-QA; ela não comprova operação no host AWS. Logs temporários: `/tmp/posta-qa-session-supervisor-recheck.log` e `/tmp/posta-qa-session-fallback-final.log`.
