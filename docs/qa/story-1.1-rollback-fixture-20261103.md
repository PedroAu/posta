# Story 1.1 — verificação parcial do rollback em fixture

**Data:** 2026-11-03  
**Resultado:** parcial; rollback funcional com binário anterior não comprovado.

## Identificação da release anterior

O pacote local `infra/aws/bundle/posta-first-campaign-20261021-ccea700c/source.tgz` possui SHA-256 `01a8bdf7de52941ef4ece46a8516846aee206d5767fc4c0d24bed62098b43409`. O registro histórico `docs/evidence/production-deploy-20261021.json` indica `Status: Success` e verificação `source.tgz: OK` na publicação de 21/10/2026. Isso identifica um candidato real anterior; não verifica o estado atual da produção.

A listagem detalhada do tar contém apenas arquivos regulares e diretórios, com caminhos relativos, sem links. O pacote não foi extraído nem executado nesta verificação.

O `server/index.mjs` do pacote cria a aplicação, abre a escuta HTTP e inicia `setInterval` chamando `tick` a cada dois segundos. A inspeção de `server/app.mjs` encontrou rotas mutáveis e inicialização de provedor. Não foi demonstrado um modo do artefato original que suspenda worker e rotas mutáveis. Negar rede ou usar flags de envio, isoladamente, não comprova esses controles. Por isso **o artefato antigo não foi iniciado**, nem mesmo sobre a fixture. Um wrapper que importe partes da aplicação não provaria o comportamento da release original. Compatibilidade e contenção do processo anterior permanecem sem prova.

## Backup com manifesto e restauração sintética

Uma fixture temporária `legacy-v0.sql` recebeu `0001` e `0002` pelo runner. Em seguida foram inseridos uma revisão, uma aprovação e um vínculo de job sintéticos. Sob `BEGIN IMMEDIATE`, foi criado backup consistente pelo mecanismo `createPreMutationBackup`, com manifesto; o backup foi restaurado em outro arquivo temporário por SQLite backup API.

Resultados observados, exit 0:

- SHA-256 dos bytes do backup correspondeu ao manifesto; versão registrada `0002` e `integrity_check` do backup `ok`.
- `integrity_check` da restauração `ok`; `captureProtectedState` idêntico antes/depois; ledger completo com checksum idêntico.
- Contagens no banco restaurado: uma revisão, uma aprovação e um vínculo; fixture continha ainda tenant, usuário, contato, supressão, campanha, job e eventos sintéticos.
- Contagens do manifesto: tenant 1, usuário 1, contato 1, supressão 1, campanha 1, job 1, feedback 2 e configurações 1.

A verificação compara os grupos protegidos por hash, ledger por conteúdo e as três tabelas de histórico por contagem; **não compara por conteúdo todas as linhas das três tabelas de histórico**, nem prova durabilidade de diretório/manifesto após falha de energia. Os arquivos temporários foram removidos. O cenário não exercita renomeação/substituição concorrente; permanece a exigência operacional de quiescência da Story 0.1.

## Leitor de auditoria

`node --test tests/approval-audit-readonly.test.mjs` passou **1/1**. O teste existente cobre sessão, isolamento de tenant, leitura após reabertura, recusa de escrita SQLite read-only e cópia sintética. A prova acima usa manifesto, mas não executou o leitor sobre essa mesma restauração com histórico válido; são evidências distintas, não um ensaio integrado de rollback.

## Identidade dos artefatos testados

| Arquivo | SHA-256 |
| --- | --- |
| `server/migrations/runner.mjs` | `4dd30b094c31a6455c9fc211bfe657f34b36e47bacc39790eb09899fa28a03fa` |
| `server/migrations/0002-campaign-approval.mjs` | `1f7a8915a4cb066658737b3a30d5eb3878372fa62b7e8e19f91e969c5330c7bf` |
| `scripts/backup-sqlite.py` | `f50f573779c753d8cd4fd37d3bf932e6b7820f43253101d2ec159d0ba911f4a5` |
| `scripts/approval-audit-readonly.mjs` | `8db5c91d0563ca66972624413c06f0c7c12d8fec33bda820dab4b2394e89b2a3` |
| `tests/approval-audit-readonly.test.mjs` | `f20ca1b87362a2a3b662d8f3d0af203ca69ba38009e8d800479eb18ce547c285` |

Os arquivos podem mudar durante o desenvolvimento; repetir a evidência para os bytes finais. Não foram acessados banco operacional, `.env`, provedor, servidor publicado ou rede externa. Nenhum envio ou deploy ocorreu.

**Conclusão:** backup/manifesto/restauração e leitor possuem evidências locais separadas, mas a condição do PO que exige release anterior efetivamente contida, compatível e iniciada permanece aberta. Não anunciar rollback funcional aprovado nem iniciar a release anterior contra dados operacionais.
