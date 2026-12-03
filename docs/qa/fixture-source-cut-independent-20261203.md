# QA independente — comparador SourceCut de fixture

03/12/2026 · @qa · Story 0.2

Revisão concluída sem defeito novo identificado neste recorte. O comparador fornece igualdade de dados declarados; não fornece cobertura autenticada nem capability de remoção. Os dois hashes congelados pelo autor permanecem iguais. Nenhuma fonte de produção foi alterada pela QA.

## Evidência executada

Node 22.23.5, Linux, UID 1000, Docker sem rede e workspace somente leitura: **24/24 PASS**, zero falhas ou skips, duração TAP 112,600917 ms. Foram repetidos os 20 testes do autor e acrescentados quatro testes independentes em `tests/qa-fixture-source-cut-coverage.test.mjs`. Log: `/tmp/posta-qa-source-cut-coverage.log`. Biome direcionado ao teste QA passou. Não houve execução de suíte geral ou benchmark neste recorte.

Os testes existentes verificam divergência de envelope/payload e campos SNS, marcadores ausentes/pendentes, identidade e corte de admissão, ordem/conjunto e barreira ausente, divergente ou acompanhada de conflito adicional. As contraprovas independentes confirmam:

- Quatro heads pós-replay declarados podem mudar para outros hashes bem formados; isso muda o digest de cobertura, mas não autentica uma transição causal. Mesmo um conjunto declarado vazio mantém todos os indicadores operacionais falsos.
- Alterar o objeto original depois da captura não altera o corte guardado; uma cópia estrutural do token não herda a marca privada. Comparações repetidas são permitidas, sem produzir autorização de remoção.
- O limite de 100 entradas é aceito, 101 é recusado; duplicatas, arrays esparsos, símbolos extras e accessors são recusados sem executar getters.
- Captura e comparação recusam ambiente diferente de test e ambiente Lambda, inclusive quando o token foi criado anteriormente em test.

## Leitura e limites

O módulo importa apenas funções de hash, detecção de tipos e captura de dados. Não contém SQL, acesso a arquivos, rede ou operação de remoção. A busca em `server/` e `scripts/` encontrou somente as duas definições exportadas, sem ingresso produtivo desse comparador no snapshot revisado.

A barreira deve ser a única declaração de conflito, com tag exata e digest derivado da instalação e tenant. Marcadores são comparados, em ordem, aos IDs e digests declarados e precisam declarar estado aplicado. Isso não comprova que os marcadores existem ou foram commitados em um banco. As identidades físicas e os hashes são fornecidos pelo chamador; nenhum deles é lido ou autenticado contra o sistema real.

O token opaco protege a cópia local contra mutação do objeto fornecido; ele não atesta origem, contenção, exclusão ou completude. O resultado é congelado, não contém funções e conserva falsos `sourceCoverageVerified`, `replayCoverageVerified`, `journalAuthenticated`, `containmentVerified`, `removalPermitted`, `clean`, `ack`, `deletePermitted`, `send` e `production`.

Faltam prova de origem e conjunto completo, fechamento de admissões, vínculo causal de heads/journals e autoridades, contenção real e uma operação separada e autorizada de reconciliação/remoção. Não foi removida barreira nem executado ACK ou envio. Este resultado não conclui AC, story ou prontidão produtiva. A ação QA anteriormente bloqueada não foi repetida nem adaptada.

## Arquivos QA

- `tests/qa-fixture-source-cut-coverage.test.mjs`
- `docs/qa/fixture-source-cut-independent-20261203.md`
- `docs/qa/fixture-source-cut-independent-20261203-hashes.json`
- Bloco QA correspondente em `docs/stories/0.2.story.md`
