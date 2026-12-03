# Corte e cobertura sintéticos de replay

03/12/2026 · Story 0.2 · Comparador puro restrito a `NODE_ENV=test`, sem acesso a SQLite, rede ou remoção de barreira.

O corte captura por valor a instalação, tenant, geração, época, policy, sessão e identidades físicas declaradas de main/spool; hashes declarados de heads, journals e corte de admissão; lista ordenada de intenções, hashes de envelope e payload e, para SNS, hashes de tópico, mensagem e mapeamento; e a barreira exata. O token opaco protege a cópia em memória contra mutação posterior do objeto fornecido. A comparação exige a mesma identidade, corte de admissão, conjunto, ordem, conteúdo e barreira; cada marcador main declarado deve corresponder ao digest da intenção e estar aplicado. Qualquer conflito adicional ou ausência da barreira é recusado. Heads pós-replay são vinculados ao digest resultante, mas não são autenticados ou comparados a uma transição causal neste comparador.

Esses valores são dados fornecidos pela fixture. O resultado positivo significa apenas igualdade estrutural nesse conjunto declarado: **não prova** que hashes derivam dos bancos reais, ausência de linhas omitidas, fechamento de admissões, journals, heads externos, marcadores realmente commitados, cadeia causal, contenção ou exclusão. A saída mantém `sourceCoverageVerified`, `replayCoverageVerified`, `journalAuthenticated`, `containmentVerified`, `removalPermitted`, `clean`, `ack`, `deletePermitted`, `send` e `production` falsos. Nenhuma capability de remoção é emitida.

Validação: 20/20 testes Node 22.23.5/Linux sem rede; lint direcionado de ambos arquivos passou. Contraprovas incluem divergência de payload/envelope, tópico/mensagem/mapeamento SNS, marcador ausente ou pendente, identidade física, geração/sessão, corte de admissão, ordem/conjunto, barreira ausente/adulterada ou conflito adicional, input com accessor, token falso e produção.

SHA-256 fontes avaliadas:

- `server/intake/fixture-source-cut-coverage.mjs`: `76a3c9b58d3e7aabef5fae8e87a9b0e05c4df60a2ee67750f75e97840bbcd3ee`
- `tests/fixture-source-cut-coverage.test.mjs`: `4912682842df238e434e2b7a282fe70b9bea1f8159b8d73ea279c67a121d95d2`

Faltam issuer e validação de proveniência produtivos, atestação do conjunto completo, vínculo de heads/journals e autoridades antes/depois, contenção real e operação separada de remoção exata/reconciliação sob incerteza. A barreira permanece; nenhum ACK ou envio foi habilitado.
