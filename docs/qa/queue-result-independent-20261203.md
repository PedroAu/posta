# QA independente — queue.result autenticado

03/12/2026 · @qa · Story 1.2

Revisão concluída sem defeito novo identificado. Dez hashes congelados foram conferidos antes/depois dos testes. Nenhuma fonte produtiva foi alterada pela QA.

## Evidência

**11/11 PASS**, zero falhas ou skips, Node 22.23.5/Linux em Docker sem rede, workspace somente leitura, 59,377342277 s. UID root dentro do container foi necessário para a fixture privada operacional. Execução serial de `tests/queue-result-readset-0018.test.mjs` (quatro), `tests/queue-result-operational-0018.test.mjs` (cinco) e `tests/qa-queue-result-readset-0018.test.mjs` (dois próprios). Log: `/tmp/posta-qa-queue-result-0018.log`. Biome direcionado ao arquivo QA passou.

Contraprovas próprias:

- Texto com emoji iniciado no byte2047 e continuado no byte2048, caracteres acentuados/NUL e objeto aninhado. A resposta histórica original foi capturada dos bytes efetivamente persistidos pela operação de pause. Após cancel, chunks lidos em ordem reversa coincidem byte a byte com suas fatias; concatenação, tamanho, SHA256 e texto decodificado coincidem com o original. Status histórico permanece paused, offsets/nextOffset são exatos, repetição é idêntica e leitura além do fim recebe400. `total_changes()` não aumenta nas consultas.
- Runtime publicado foi explicitamente confirmado na fixture. Outro ator autenticado, mesmo com email de owner e tenant válidos, recebe404. Substituir sessão no finish consome a prova anterior e não a reutiliza. Depois do logout da sessão original, ela recebe401; sessão nova do mesmo ator produz evidência nova e retorna bytes iguais, sem escrita.

A regressão do autor executada nesta rodada cobre Unicode/chunks/ordem JSON, runtime ausente e presente, binding de request/geração/root/clone e consumo único, esquema desconhecido, editorial divergente409, digest/ID/campanha404, offsets400, logout/expiração/fence e ausência de escritas. No caminho operacional,0017 mantém auditorias integrais e0018 lê resultados sem integrity_check global; FD6 e expiração durante observe impedem retorno. O teste de HTTP local/FD7 devolve bytes idênticos no retry do UUID, sem novas reservas, journal ou auditorias globais. Não é tráfego público nem envio a provedor.

## Revisão da composição

A autorização de sessão/usuário/tenant é refeita sob a raiz corrente, incluindo owner/demo e expiração final. Operação, entidade, estado de controle e runtime são lidos por índices fixos, com páginas completas, cardinalidade/multiplicidade1, imagens tipadas e conferência primária. Operação pertence ao ator/tenant/campanha e ao digest solicitado. Ausência de operação/entidade exigida retorna404; ausência de runtime é uma prova explícita. Não há fallback baseado em UUID ou objeto plain.

Com runtime presente, o leitor exige header publicado com materialization/tenant/campaign/revision/generation correspondentes e staged_count=total; materialization e intent correspondem pelos IDs, tenant/campanha/revisão/count e modo. A comparação foi cotejada com todas as conjunções de `CAMPAIGN_RUNTIME_SQL.published`; NULL não é equiparado a NULL. O estado de controle precisa existir, conter versão inteira segura e refletir o status efetivo. A versão corrente não substitui a versão histórica do recibo.

Os helpers puros compartilhados conservam a sequência de merges, JSON.stringify e ordem de result_keys: entidade + id/created, sidecar, reconstrução editorial + campos históricos. Digest base, digest do resultado e tamanho precisam coincidir antes de emitir o bloco base64. O transporte preserva bytes; não decodifica cada fatia UTF8 isoladamente para remontar texto.

A marca privada prende conexão/gateway, root, catálogo, identidade operacional, request inteiro, usuário e imagens de todas as linhas/ausências consultadas. Finish consome e reemite a prova. O contexto compara head/version/position/commitment/snapshot antes/depois de observeHead CONFIRMED, revalida FD6 e relê a cabeça ao final. Finally revoga provas restantes e libera exclusão local. Nenhuma reserva, writer, cleanup ou provider é acionado por queue.result.

Somente catálogo0017 exato seleciona o legado integral. Catálogo desconhecido, índice obrigatório ausente, multiplicidade ambígua ou prova inválida fecha. As verificações de integridade dos índices/folhas foram revistas na composição; nenhuma adulteração de checkpoint/captura/ledger foi fabricada nesta rodada. A ação QA anteriormente bloqueada não foi repetida nem adaptada.

## Limites

Não houve benchmark ou suíte geral nesta QA. Cada chunk ainda lê/reconstrói o resultado inteiro: eliminar integrity_check global não demonstra custo proporcional ao bloco, disponibilidade HTTP sob carga ou AC9. queue.report continua integral. A rodada não adiciona índice ou indexCatalogHash; a geração precisa conter os índices exigidos por mudanças anteriores. Plano selado e seleção produtiva continuam fora deste aceite.

Autoridade/supervisor são fixtures; não se comprovam AWS/IAM, exclusão entre processos, ACK externo ou envio. Esta revisão não conclui AC ou story e não substitui gate geral convergido/medição coordenada.

## File List QA

- `tests/qa-queue-result-readset-0018.test.mjs`
- `docs/qa/queue-result-independent-20261203.md`
- `docs/qa/queue-result-independent-20261203-hashes.json`
- Bloco correspondente em `docs/stories/1.2.story.md`
