# Story 0.3 — revisão arquitetural do rework de isolamento

- **Data:** 2026-11-03
- **Estado da story:** `InProgress`
- **Revisor:** @architect, independente do implementador
- **Veredito do gate arquitetural anterior:** **FAIL — ainda não demonstrado o isolamento por fixture exigido pelo gate**
- **Âmbito:** exclusivamente fixtures sintéticas; não é parecer sobre a segurança de produção ou sobre a Story 0.2.

## O que foi verificado

Os bytes do helper, testes e canário correspondem aos registrados na evidência de rework. Executei os 16 testes locais: **16/16, sem skips**. Executei também a imagem local `sha256:47a880e8137862c3683df3d878e76924ffd6bcef4e50a23c7fbbb30772004efa` com rede desligada, raiz somente leitura, sem capacidades adicionais, `no-new-privileges` e tmpfs para `/tmp`: canários passaram e **16/16 testes** passaram. Os três hashes dos arquivos dentro da imagem coincidiram com os arquivos atuais do workspace.

O rework elimina a exposição direta das conexões SQLite na interface retornada pelo harness: inspeções e falhas são operações nomeadas. Testes de arquivos preexistentes, hardlink, symlink, substituição observada e limpeza segura passaram. `fixturePaths` ainda fornece caminhos para os testes controlados; capacidade/registry são proteção contra uso acidental, não uma barreira contra código hostil no mesmo processo.

A identidade SNS em conflito fica bloqueada para nova aceitação e replay, inclusive após reabertura. Uma identidade sem conflito pode prosseguir, enquanto `clean()` permanece falso. Esse comportamento está testado e é uma interpretação conservadora por identidade para este ensaio sintético; não constitui decisão de política de produção da 0.2.

## Lacuna impeditiva para o gate proposto

O [parecer arquitetural de rework](story-0.3-spool-race-design-20261103.md) exige explicitamente isolamento adversarial **por fixture**, com outro diretório de execução inacessível, canários no mesmo contexto e controle dos participantes. A execução entregue isola **uma suíte inteira por contêiner**, contendo várias fixtures no mesmo processo e tmpfs. Dois contêineres distintos comprovam separação entre duas execuções, não entre as fixtures simultâneas dentro da mesma execução. O próprio relatório de rework declara essa diferença.

Prova controlada adicional neste review: criei duas fixtures temporárias, abri seus dois pares de bancos e, pelo processo de teste que tinha acesso a `fixturePaths`, escrevi um arquivo de prova no diretório da segunda fixture. O resultado foi `crossFixtureWrite=true`; o arquivo e as fixtures foram removidos pelo cleanup da prova. Isso **não demonstra alteração cruzada via API do harness**, nem exploração contra o Posta: demonstra que o teste atual não estabelece a barreira por fixture exigida pelo gate.

`lstat`/inode por caminho, `O_EXCL` e `O_NOFOLLOW` detectam os aliases e substituições observáveis testados, mas não demonstram o descritor SQLite efetivamente aberto nem eliminam toda janela entre verificação e uso. O canário de raiz read-only prova que `/opt/spool-test` não é gravável; não demonstra que uma fixture no tmpfs é inacessível a outra no mesmo namespace. O teste controlado é confiável no modelo proposto, mas o controle adicional por fixture ainda não foi demonstrado. Não se atribui esta limitação à produção: o helper não é receptor operacional.

## Ações para novo gate

1. Executar cada prova de fixture em namespace/processo com tmpfs próprio e sem mounts de workspace/segredos, ou apresentar desenho equivalente que comprove a inacessibilidade entre fixtures. Incluir canário negativo explícito de escrita fora da fixture e tentativa de acesso à fixture de outra execução, além de comprovar que somente processos controlados participam no trecho crítico.
2. Manter separadamente o teste controlado de hardlink entre duas fixtures e comprovar que a recusa não altera o spool de origem. Os dois bancos de cada fixture devem continuar sendo arquivos distintos e reabríveis.
3. Reexecutar falhas entre commits e reabertura sob o mesmo isolamento; manter canários e registrar imagem, comando, hashes e exit codes dos bytes finais. O host/daemon e o próprio código de teste continuam sendo pressupostos confiáveis.
4. Registrar a escolha de conflito por identidade na story/evidência e submetê-la ao PO/arquitetura antes da integração da 0.2; não tratá-la como ACK HTTP ou política operacional já aprovada.
5. Reexecutar lint, typecheck, suíte e build sobre os bytes finais. A execução dos quatro gates mencionada na evidência de rework antecedeu as últimas alterações do teste/canário. Resultados do coordenador posteriores podem ser usados após conferir seus hashes e logs.

## Proveniência

| Artefato | SHA-256 |
| --- | --- |
| `tests/helpers/synthetic-intake-spool.mjs` | `38c018f8c57a3563b75cd92a6af1e9711269675fd0c7693e8a71aed2b6b40aa6` |
| `tests/synthetic-intake-spool.test.mjs` | `57c7ee4cd294d0ce98483ad7dc42095594b29f191a57cd03f3dc1d0a86e156e7` |
| `tests/helpers/spool-isolation-canary.mjs` | `8d954719f13f6f985c7250dd97209057615c7efdf7f161c08721845e0e2d4bc0` |
| `tests/fixtures/spool-isolation.Dockerfile` | `b7dc607de293a849923294e90871932ad1802061036e543ed69ddedb01dc71b4` |
| `docs/qa/story-0.3-isolation-rework-20261103.md` | `d2058935457d696681ca8fd1bb37f3af1d630fc7cd05baddd6c18c6eeb2aedad` |

CodeRabbit está desabilitado na configuração local; a revisão foi manual. Nenhum código, story, banco operacional, variável de ambiente, provedor, envio ou implantação foi alterado. O veredito acima mantém a pendência do gate arquitetural; não é um gate formal de QA nem uma declaração de que o AC1, isoladamente, exige defesa contra código hostil no mesmo processo.
