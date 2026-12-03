# QA independente — multiprova e read-set V2, 02/12/2026

Recorte da Story 1.2/ADR019. **19/19 testes dirigidos PASS no Node 22.23.5**, incluindo oito contraprovas novas. Aceite restrito às primitivas e às correções abaixo; não aprova V3 operacional, agenda automática de produção ou AC9. [Hashes capturados](multiproof-readset-v2-independent-20261202-hashes.json).

## Achados corrigidos por dados

1. **Completude não podia significar apenas última página.** A API retornava `complete:true` na última página com cursor e cardinalidade local, embora páginas anteriores contivessem outras linhas. Um consumidor poderia interpretar cardinalidade 1 como unicidade. Agora `complete` exige consulta sem cursor e sem próxima página; `rangeExhausted` indica apenas fim da enumeração. Contraprova percorre três linhas de sessão com a mesma chave em páginas de um item.
2. **Cursor precisava vincular multiplicidade.** Inserir/remover uma duplicata idêntica preserva a raiz do índice de linhas distintas, mas altera a contagem primária. Agora o binding do cursor inclui `primaryRoot`, retornada explicitamente. Continuação após mudança só da contagem falha; mudança em outra tabela continua permitida com raiz global atual. A soma entre páginas exige mesma raiz primária e enumeração completa; `cardinality` permanece local à página.
3. **Igualdade tipada não podia emitir ausência ignorando afinidade SQLite.** Em coluna TEXT, valor `'42'` corresponde ao parâmetro INTEGER `42n` no SQL. O reader emitia conjunto vazio completo. A correção recusa tipo de pedido sujeito à conversão: INTEGER em coluna TEXT; TEXT em INTEGER/NUMERIC; coluna REAL. BLOB e coluna sem afinidade mantêm igualdade tipada. A contraprova aceita recusa explícita ou resultado equivalente ao SQLite, nunca falsa ausência. O domínio ainda deve fornecer tipos contratuais.

Nenhuma destas correções foi feita por QA em produção. O kernel da multiprova permaneceu no SHA `c044bd4e616734787a167504f4cb9d8b1e879d7453670ab1897dda1bd99458ed` fornecido no handoff. Os hashes anteriores do catálogo/gateway foram superados pelas correções acima; a implementação de captura também avançou em paralelo.

## Cobertura independente

- Multiprova conjunta com mais de um lote SQL, teto observado/verificado de 512 prefixos por IN, pedidos repetidos e ausentes, contagens comparadas ao conjunto original e raiz comparada à implementação em memória.
- Omissão de uma fronteira não vazia, adulteração de contagem, revogação do fence durante leitura, substituição da linha primária, raiz antiga e rollback: todos recusados ou restaurados conforme o caso.
- REPLACE com exclusão implícita e triggers de fanout altera os índices derivados; linha com ID NULL permanece representada. Rebuild independente e rollback recompõem a mesma raiz.
- Tuplas com NUL, Unicode composto/decomposto, emoji e componentes vazios sem colisão nas 64 combinações ensaiadas; tags NULL/TEXT/INTEGER distintas. Isso testa o codec, sem alegar prova empírica de resistência criptográfica universal.
- HMAC da chave de sessão muda com chave/scope; chave e cursor não contêm token legível nem sua codificação hexadecimal. A linha original continua contendo o token dentro da leitura privada, conforme ADR; não se afirma que o banco ou o objeto de resultado inteiro oculte o token.
- Índice/tabela ausente é indisponível, não conjunto vazio autenticado. As seis contraprovas anteriores dos índices foram repetidas, incluindo omissão de ramo/sentinela e substituição física.

## Conferência do catálogo de 26 índices

Comparados os campos com ADR019 e os statements efetivos de `session-identity.mjs`, `operational-schedule-statements.mjs` e `operational-schedule-staging-statements.mjs`:

| Grupo | Quantidade | Cobertura estrutural |
| --- | ---: | --- |
| Sessão, usuário, tenant | 3 | Token por igualdade, IDs para JOIN autenticado posterior |
| Entidade/campanha, revisão | 2 | ID seguido de validação de tenant/kind/campaign |
| Contatos, supressões, épocas, finalidade | 4 | Prefixos de tenant/contato/finalidade, NOCASE e estado current |
| Aprovações | 2 | Por revisão e por campanha/approved_at/id |
| Intenções | 2 | Por ID e por tenant/campanha |
| Auditoria, materialização, tentativas, staging e vínculos de jobs | 7 | Prefixos das consultas de presença/ausência e enumeração de membros |
| Jobs | 3 | Por campanha/modo, modo/status e ID |
| Operações e meta | 3 | UUID de agenda/consentimento e chave meta |

O catálogo fornece chaves para estas leituras, **não equivalência pronta do domínio inteiro**. Continuam necessários: JOIN da sessão com expiração/owner/demo; validação de ownership; filtros e ordem descendente de aprovação; enumeração ordenada por created onde ainda usada; regras de NOT EXISTS/publicação; contador autenticado de jobs visíveis e revalidação incremental. Nenhum teste deste recorte demonstra que todos esses leitores operacionais já usam a API V2.

## Comando, evidência e limites

`docker run --rm --network none --pids-limit 32 -v /Users/pedroaugusto/Documents/Pedro/Emails:/workspace:ro -w /workspace node:22.23.5-bookworm node --test --test-concurrency=1 tests/qa-primary-row-multiproof-v2.test.mjs tests/qa-main-readset-v2.test.mjs tests/primary-row-multiproof-v2.test.mjs tests/main-checkpoint-v2-readset.test.mjs tests/qa-ordered-index-v2.test.mjs tests/qa-main-checkpoint-v2-indexes.test.mjs`

Log `/tmp/posta-qa-multiproof-readset-v2.log`: 19 PASS, zero falhas/skips, duração do runner aproximadamente 2,85 s. Biome nos dois novos testes PASS. Suíte geral/lint/typecheck de dados são evidência separada do handoff; não foram duplicados aqui nem promovidos a verificação dos bytes posteriores às correções.

Captura SQL pura para `trusted_schema=OFF` está em edição paralela: estes testes atravessaram os bytes presentes do gateway, mas não substituem a revisão específica de issuer, ledger, fences e transações da nova captura. O hash desse arquivo é somente registro do snapshot. Migração selada, loader V3, domínio incremental completo e admissão operacional seguem pendentes.

IN limitado evita uma consulta com número arbitrário de parâmetros, porém o número total de fronteiras e o trabalho síncrono crescem com linhas/profundidade. Este recorte não mede p99, lock wait, 10k/15k ou concorrência de descadastro/webhook/fila e não aceita AC9. Nenhum AWS/IAM real, envio ou alteração de seleção produtiva foi executado.
