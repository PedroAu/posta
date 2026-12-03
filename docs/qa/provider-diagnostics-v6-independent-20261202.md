# QA independente — compatibilidade V6, FD8 e relógio

Data: 2026-12-02. Parecer local atualizado: testes dirigidos e três ensaios integrados conferidos, com limites abaixo. Sem aceite de IAM AWS real, envio ou agenda automática.

## Revisão e regressões

V4 continua com anchor V1 sem handshake de domínio no launcher; V5 conserva exatamente o envelope de modo V1 sem campo adicional. V6 emite envelope V2 de modo com `providerDiagnosticsConfigured` booleano: true apenas no modo normal, false na recuperação. Isso configura o FD8 e não significa SES pronto. Os protocolos restantes de operação não foram promovidos implicitamente para V2.

- Teste Linux real socketpair/SO_PEERCRED do launcher: 5/5 PASS, incluindo V5/V6, identidade, troca de supervisor e seis formatos inválidos de flag/envelope. Identidade systemd é simulada nesse teste.
- Envelope/profile supervisor Python: 3/3 PASS. Valida esquema distinto nos dois modos/fases; diagnóstico permitido na lista exata de unidades; nomes arbitrários recusados antes de invocar systemctl; relógio indisponível não emite observação nem scope.
- Relógio Python: 5/5 PASS.
- Conjunto Node dirigido: 47/47 PASS em `/tmp/posta-qa-v6-directed.log`; matriz runtime V5/V6 acrescentada depois: 1/1 PASS. Quatro casos válidos e seis envelopes inválidos na matriz adicional.
- Dois novos testes de relógio no main cobrem oito formatos inválidos e observação indisponível, além de atraso síncrono de 25 ms cruzando janela de 5 ms.

A revisão identificou que `assertOperationalSupervisorClock` capturava o instante antes de verificar o main e consultar o canal. Infra moveu a medição final para depois dessas verificações. A contraprova temporal passou nos bytes corrigidos; não houve execução de uma versão revertida de produção para demonstrar a falha anterior.

Infra também corrigiu `_properties`, que ainda recusava a unit de diagnóstico. A contraprova mantém aceitação explícita dessa unit e recusa unidades desconhecidas. O campo wire diagnóstico mudou de `binding` para `configuration` para cumprir a política do pacote, sem relaxar o filtro; o teste independente foi atualizado e passou.

## Limites integrados

Ensaios iniciais falharam em preparação, seleção da unit e depois no probe HTTP. Falha do harness/startup não comprova diagnóstico indisponível corretamente. Não houve execução integrada duplicada por QA. A prova com SDK original, em rede bloqueada, precisa mostrar observação `provider-unavailable` e composição viva. Um positivo com fábrica adaptada para endpoint local deve ser identificado como sintético e ter hashes separados. Nenhum desses cenários comprova IAM AWS real, consultas SES reais, envio ou agenda automática.

## Hashes do recorte dirigido

```text
d4856d39ad47cab5475e23aff0f2c62e0fc635139f075b23c74e2f46212a3d55  scripts/posta_intake_coordinator_openat.py
aa54ae00b6323dbc94ec71834125b5673072afca156e140a14ee71097b199064  scripts/posta_supervisor_operation_scope.py
79b62c2e0bf690dfd3ac13184de8d29bc0a3c120eb0d4d10dac7068e86ffb592  scripts/posta_supervisor_role_profile_v2.py
b467b5abd51c4f2ea3355b273bf8863efa469d580a38b0d6a9971d15bae755be  scripts/posta_supervisor_clock.py
930b09480445bee49ee6aea8ff0b7d760a5abbe132acccef9a8f12bfffad0565  server/intake/operational-supervisor-scope.mjs
0bf397aedf8c7cb8f3e7cffc0ee0fecfe9c0e84a35c154dc23c4a25ff758e4c9  server/intake/operational-provider-diagnostics-channel.mjs
88c48e10a48330954c30ef965106956519c37e58513fd7ce28eb62685faa3458  server/operational-provider-diagnostics-engine.mjs
13ee95b867176442fd595d538c0cec017820efbc543b5c3f8ded0ef97d719104  server/intake/provider-diagnostics-contract.mjs
df0bb3880696425001d24cde7335b582f1db744abd92bf8f315da50f18eef7ae  tests/qa_supervisor_mode_launcher_test.py
47d4556332a1bb512d185e1ce6f63f0fd064581394b67128767dddb4e9f64101  tests/qa_supervisor_v6_envelope_test.py
ab0a00358810f1254aaf9ea81b97116777724a950b2d8893d3d07fd44ec2eeb2  tests/operational-main-coordinator-context.test.mjs
6a845c010c1ef7a0352c897d42b6fde356a009c19e384c762b02dccbbc052caa  tests/qa-provider-diagnostics-channel.test.mjs
```

## Conferência final dos três ensaios

Artefato `operational-provider-diagnostics-systemd-20261202.json`, SHA-256 `f21c1941286fce1097b0e481c2e872b0b3fbad03a4423e90fd2aa90d581d62c1`: 28/28 hashes de fontes atuais, 6/6 logs de gates e os seis logs/journals integrados conferidos. Fontes e fragments dos manifestos do ensaio real 10 e da perda de diagnóstico são iguais. Reconstruí a substituição exclusiva dos três endpoints na fábrica e obtive exatamente o hash adaptado registrado (`69bf2e5a09af8181609bb03fcd56fba36946af6f1946e41860a61b2bc3f04f39`).

- Bytes reais, rede none e credenciais sintéticas: composição convergiu, diagnóstico unavailable/ready false; POST/retry/GET idempotentes, audit/epoch/head position 1, reserve 1/confirm 1, 25 segundos de saúde e maior gap observado 2,319071 segundos.
- Fábrica adaptada, SDK real e servidor HTTP local: ready true, exatamente cinco consultas previstas (STS e quatro reads), sendCalls 0; mesmos invariantes idempotentes, gap observado 2,307453 segundos. Esse resultado aprova somente a composição sintética; o bundle adaptado não é release produtiva aprovada.
- Perda explícita de `posta-provider-diagnostics.service`, bytes reais: todos os sete PIDs terminaram e dirty foi preservado; gap observado anterior 2,262100 segundos. O gatilho consta no JSON, sem depender apenas da queda da aplicação.

As medidas são observações amostradas com limite configurado de 3 segundos, não garantia universal de margem. Repeti nos bytes atuais 16/16 testes Node do diagnóstico/clock e 4/4 adversariais em Node22 (10 processos), todos PASS.

**Limite da prova de segredo:** `coordinatorCredentialAccessDenied` no artefato verifica a credencial do coordenador contra outros papéis (DAC ou namespace); não é uma prova de acesso negado à credencial AWS do diagnóstico pelo coordenador. A segregação AWS está estabelecida no desenho dos LoadCredential/UIDs/paths e revisão do loader, mas esse negativo específico ainda não está demonstrado pelo probe integrado atual. Não confundir o campo com isolamento dinâmico completo de credenciais AWS.

O relógio do kernel foi reportado UNSYNC pela infraestrutura e recusado; não foi demonstrada precisão UTC externa nem autorização temporal de materialização. A integração final não altera os limites do checkpoint V2, de AC9 ou do futuro scheduler.
