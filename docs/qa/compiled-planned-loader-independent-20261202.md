# Revisão funcional independente do plano compilado e loader V3 — 02/12/2026

A revisão não encontrou falha funcional nos casos examinados. O manifesto `compact-refresh-planned-loader-20261202-hashes.json` teve seus 41 hashes de fontes conferidos após os testes. Os componentes de autoridade e supervisor usados nos testes são sintéticos.

## Testes independentes

- **13/13 PASS** em Node 22.23.5/Linux, UID 1000, rede desativada e fontes somente leitura. Foram executados `main-checkpoint-migration-compiled`, `main-checkpoint-v2-migration-plan`, `main-checkpoint-migration-provenance` e `operational-main-migration-source`. Os testes regeneram os bytes compilados, comparam cada SQL e catálogo aos migrations canônicos em dados legados, e conferem os digests e a fonte selada.
- **19/19 PASS** na mesma imagem, rede desativada e fontes somente leitura, como root dentro do contêiner. Foram executados `operational-main-v3-context` e `main-checkpoint-migration-materializer`. A prova cobre materialização planejada 0010–0013, compactação, ticks supervisionados, publicação e recuperação de confirmação incerta com um único efeito.

A primeira tentativa dos dois últimos arquivos usou UID 1000 e falhou porque a preparação administrativa exige root. A repetição como root passou; os arquivos do workspace permaneceram montados somente para leitura.

Os cenários de reabertura examinados conservam o mesmo processo de teste. Eles não demonstram reinício entre processos após commit físico. A prova também não executa o fluxo administrativo completo com AWS ou systemd V3 para o plano compilado. Sessão, descadastro, feedback e controles operacionais permanecem pendentes, assim como AC9 e a validação no servidor.

A contraprova anteriormente interrompida por bloqueio automático não foi repetida.
