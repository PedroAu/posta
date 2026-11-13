# Revisão parcial de segurança — Story 0.5

**Data:** 2026-11-04  
**Veredito:** FAIL para integração ou conclusão; a story permanece em implementação.  
**Escopo:** primitivas locais `u64`, envelope AES-GCM e store parcial; SQLite em memória com chaves e dados sintéticos. Esta não é uma decisão de QA final nem prova de exploração por HTTP. O módulo declara explicitamente que ainda não possui replay, factory, fencing ou uso operacional.

## Achados reproduzidos

### HIGH-1 — Identidade de descadastro mistura tenants

A identidade em `server/intake/spool-store.mjs` é `HMAC(dedup, frame("posta/delivery/v1", installationId, ...deliveryFields))`: ela não incorpora o tenant nem um domínio distinto para descadastro. A ADR-011 exige instalação, tenant e bytes do token para descadastro, enquanto SNS tem identidade compartilhada por instalação/tópico/ID e tratamento especial de tenant divergente.

**Reprodução isolada:** duas instâncias lógicas da store, `tenant-a` e `tenant-b`, sobre um SQLite em memória, receberam `kind=unsubscribe`, `deliveryFields=["same-token"]`, mesmo digest e material de teste. A primeira retornou `persisted`; a segunda retornou `conflict` e criou conflito global. A segunda identidade deveria ser separada; diferenças SNS versus descadastro também não devem colidir por ausência de domínio tipado.

**Ação:** construir identidades a partir de contratos tipados específicos do evento: descadastro incorpora instalação, tenant e token autenticado; SNS usa instalação, TopicArn e MessageId independentemente de subtipo e valida vinculação de tenant. Não confiar em campos livres concatenados pelo chamador. Adicionar testes de tenants, domínios e casos SNS entre subtipos.

### HIGH-2 — Rotação de chave de deduplicação causa nova intenção

A store obtém `activeWrite("dedup")` para cada `persist` e calcula identidade/digest com essa chave, sem fixar versão persistida nem busca dual. No mesmo SQLite sintético, após a primeira intenção troquei somente o material ativo da chave de dedup e repeti a entrada: ambas retornaram `persisted`, com dois IDs e duas linhas. A ADR-011 exige busca dual e unicidade atômica na rotação, ou recusar rotação até existir plano testado.

**Ação:** bloquear alteração da chave/época de dedup antes de qualquer nova escrita quando não houver migração segura, inclusive após reinício; ou implementar busca dual e unicidade por transação e lock. Testar recuperação de chaves antigas e crash em ambas as fronteiras. A autoridade de atestado injetada é uma fronteira de confiança; o teste usou verificador sintético permissivo e não avalia autoridade real.

### HIGH-3 — Duplicata aceita envelope corrompido sem autenticação

Depois de persistir uma intenção sintética, alterei a tag AEAD armazenada para bytes inválidos e repeti a mesma entrada. `persist` retornou `{status:"duplicate", id: ...}` e `status().clean` retornou `true`; `read(id)` falhou com `envelope authentication failed`. O caminho de duplicata compara `tenant` e `digest` sem autenticar o envelope, de modo que corrupção pode ser reportada como duplicata válida e reconciliação limpa.

**Ação:** antes de confirmar duplicata ou limpeza, verificar a integridade e a correspondência do registro comprometido com os dados autenticados, bloquear/quarentenar corrupção sem expor plaintext; proteger também os metadados de deduplicação relevantes contra alteração. Testar bit flips em tag, ciphertext, nonce, identidade e digest em reabertura e repetição. Os exemplos são chamadas internas locais; não há receptor nem ACK HTTP implementado.

## Lacunas relevantes identificadas por inspeção

- `createSpoolStore` aceita conexão SQLite aberta por chamador confiável, cria tabelas antes de validar capacidade/política e define `foreign_keys=ON` e `synchronous=FULL`, mas não estabelece nem verifica `journal_mode=WAL` ou `busy_timeout` conforme ADR-011. O teste em memória informou `journal_mode=memory`; isso não prova comportamento de arquivo. Factory opaca, integridade de schema, fencing de diretório/WAL e quotas de bytes/espaço permanecem fora desta primitiva.
- `withIdentityLock` é um callback confiável; a implementação apenas verifica que invocou a função. O fake dos testes não prova exclusão entre processos, fencing, ordenação de locks ou proteção contra callback que não mantenha lock. A implementação de replay e a serialização de conflito/replay permanecem ausentes.
- O estado `poisoned` é local à instância JavaScript; não há protocolo persistente de reconciliação após resultado de commit incerto/reinício. Há teste de falha de insert, mas não prova de falha física, restore/clone ou concorrência multiprocesso.
- A reserva de nonce e a cifragem são operações separadas; a reserva antecipada e o contador BLOB/BigInt são positivos, mas testes independentes de concorrência/atestado de continuidade e recuperação ainda são necessários. A attestation e o keyProvider são injetados por composição confiável, sem implementação de autoridade externa neste recorte; fake positivo não comprova exclusividade do material.
- A API atual recebe `kind`, campos de identidade, digest e plaintext diretamente; não implementa validação de objeto autenticado, parsing SNS, resolução histórica, política de reinscrição ou marcação de efeitos. Isso corresponde ao estado parcial, não a um receptor seguro.

## Verificação executada

`node --test tests/intake-u64.test.mjs tests/intake-envelope.test.mjs tests/intake-spool-store.test.mjs`: **11/11 passaram**, 0 skips. A suíte existente não cobre os três achados acima. As reproduções usaram apenas SQLite `:memory:`, chaves e destinatários sintéticos; nenhum banco operacional, serviço, rede, envio ou configuração de produção foi acessado.

## Proveniência — SHA-256 revisados

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/u64.mjs` | `c9a1c5144e2da35c1c2695df45f604d4655e334cd1b0925ce8ed18dc004b1306` |
| `server/intake/envelope.mjs` | `9eb48c6744a3584844621c236bb07f5e2fc7ace212b9ebed63c42789fb4e1189` |
| `server/intake/spool-store.mjs` | `015827aba1a3d2cd47f1bf62e6fb71853619929483475cfdad5fb70ce659ae3e` |
| `tests/intake-u64.test.mjs` | `aa608954e2f58be88752d222df972a35f09b42dc0fd5d08be3c5a260ff61b54c` |
| `tests/intake-envelope.test.mjs` | `9b513e78773ee615465adc41a4e179da4f0a92d8a75450377c6686941c97bd6f` |
| `tests/intake-spool-store.test.mjs` | `10c21c373143b2df372147f9bd78b25e3e096adb4e33c586f686f2418f45842c` |
| `docs/architecture/decisions/ADR-011-spool-core-contract.md` | `e67bbe9971a702a097e594c8ecf84600335c95f845ab82cd6712b1f5cc4e9bad` |

**Condição de nova revisão:** corrigir as três falhas, concluir as fronteiras de capacidade/política/locks e replay exigidas pela story e repetir testes e gates nos bytes finais. Não alterar status nem alegar prontidão de receptor com base nesta revisão parcial.
