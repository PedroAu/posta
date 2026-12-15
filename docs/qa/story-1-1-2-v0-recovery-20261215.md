# V0 → 0018 · Custódia e recuperação da amostra de 15/12/2026

**Story 1.1.2 em Draft.** Aceite do PO restrito ao contrato de dados da amostra fechada. Pedro já decidiu preservar a conta e o histórico, invalidar sessões e exigir nova senha, novo login e nova chave. O [contrato administrativo](../architecture/contrato-candidato-baseline-legado-v0-story-1.1.2-20261204.md) continua separado. Pedro aprovou planejar uma cópia criptografada fora do aplicativo, acessível somente por Pedro e pelo processo autorizado de recuperação, com revisão em 30 dias e sem exclusão automática. A demonstração usa dois bancos preparados independentemente com o SQL sintético. Não há conversor nem seleção.

## Decisão do PO para esta amostra

@po aprovou as regras abaixo **somente para a fixture fixada**, com recusa para qualquer outra combinação até existir regra e prova. Isso permite revisar a especificação local antes de tratar a origem real. O [CSV anterior](story-1-1-2-v0-column-map-candidate-20261204.csv) permanece intacto. Os 30 campos `P` e 16 dos 20 campos `D` são comparados por tipo, bytes, linha e multiplicidade. Quatro campos `D` e os três `H?` têm verificações próprias.

| Grupo | Regra candidata para os 20 campos D e os três H? |
| --- | --- |
| tenants.demo, settings | Manter 0 e o JSON local da amostra. A comparação não ativa remetente. |
| entities.kind, data | Preservar a campanha pausada em modo local, sem agendamento ou aprovação. |
| contacts.status, consent | Manter o descadastro e o bit histórico 1 com a supressão exata. Nenhum consentimento operacional nasce do bit. |
| jobs.status, mode, html, provider_id, error | Manter o job suprimido local, HTML sem link e os dois NULL. Um job ativo, incerto ou com outro conteúdo requer política própria. |
| job_feedback.status e quatro campos de provider_events | Preservar os marcadores de reclamação como história. Não criar identidade de entrega nem deduzir correspondência entre evento e job. |
| jobs.token | Substituir por sentinela nova apenas neste job local suprimido, cujo HTML não contém link. A coluna é obrigatória. Recusar reutilização. |
| users.password | Hash novo vinculado à conta preservada. Rejeitar a senha antiga mesmo com outro sal e testar a senha nova contra os dois hashes. |
| meta.key, value | Exatamente uma chave de assinatura, nova e conferida byte a byte com a referência privada. Recusar qualquer outra entrada. |
| sessions.token, user, expires | Zero linhas, inclusive expiradas. A sessão ativa na V0 precisa falhar após reabertura. Exigir novo login. |

**Limite de descadastro.** O token de sessão e o de descadastro têm funções distintas. O [leitor público](../../server/intake/operational-public-token-domain.mjs) consulta jobs SMTP, SES e SES de teste. Substituir indiscriminadamente seus tokens pode interromper pedidos recebidos pelos links antigos. O contrato da amostra exclui esses casos. Antes de admiti-los, @architect e a frente 0.2 precisam demonstrar continuidade dos pedidos e das supressões sem reativar credenciais V0.

## Como recuperar sem reativar credenciais

1. **Separar a evidência.** Antes de preparar a candidata, vincular a tentativa à cópia contida, identidade física, digest, geração pretendida e versão do plano. A cópia histórica tem acesso restrito e fica fora do serviço. Mesmo restaurada, pode autenticar a senha e o cookie antigos. Não reabrir o serviço apontando para ela.
2. **Preparar em privado.** Proposta para o titular definir a senha diretamente em canal administrativo privado, sem repasse por chat, logs, argumento ou email. Rejeitar a nova senha se autenticar no hash anterior. Não pedir a senha antiga. Gerar o novo hash e uma chave aleatória de 32 bytes uma vez por tentativa. Um custodiante separado do banco mantém referência protegida à geração e ao material esperado. Fora do ensaio, não guardar a senha em claro. Exigir confirmação do titular pelo novo login antes de liberar uso.
3. **Conferir em processo novo.** Confrontar a candidata fechada com o recibo de tentativa, a referência independente e os dados históricos. Emitir somente resultados de verificação. Verificar restauração em outra identidade física, com registro próprio da restauração. Ausência de referência, divergência de bytes, estado incerto ou resposta perdida mantém tudo fechado. Consultar a mesma tentativa antes de qualquer ação. Não usar a geração automática de `createStore` para recuperar chave.
4. **Recuar antes da seleção.** Descartar a candidata da avaliação, manter a evidência e restaurar cópia isolada para conferência. Depois da seleção, suspender escritores e envios, reconciliar os efeitos posteriores ao corte e exigir prova da geração recuperável e da autoridade vigente antes de decidir. Este ensaio não testa a troca de serviço nem a recuperação posterior à seleção.

## Evidência reproduzível

Em Node 26.14.0, os 23 testes passaram sem skips e o lint dos dois novos arquivos passou.

```sh
node --test tests/legacy-v0-*.test.mjs tests/qa-legacy-v0-*.test.mjs
./node_modules/.bin/biome lint tests/helpers/legacy-v0-recovery-oracle.mjs tests/legacy-v0-recovery.test.mjs
shasum -a 256 tests/helpers/legacy-v0-recovery-oracle.mjs tests/legacy-v0-recovery.test.mjs
```

| Artefato | SHA-256 |
| --- | --- |
| [Preparação e contraprovas](../../tests/legacy-v0-recovery.test.mjs) | `019d29b6ca65eed1a1b9fc32f8cea6e69ea0bb93e3e6b757087bddaff3fc0b59` |
| [Comparador em processo filho](../../tests/helpers/legacy-v0-recovery-oracle.mjs) | `f68bc4a4d96e9404c607f6b28618b0e8f9f3d1f647c98620ab2758d826ef41a5` |

A [referência dos insumos](story-1-1-2-v0-synthetic-evidence-manifest-20261204.json) fixa SQL, CSV e inventário. O teste dá à origem uma senha sintética válida, sessão futura e chave sintética. O processo pai simula a custódia em memória e fornece os valores de teste por entrada privada. O primeiro `restore()` reutiliza o recibo original, sem emitir recibo de restauração. A contraprova reapresenta a senha antiga com sal novo, senha, hash e digest do destino coerentes entre si. A comparação da origem com a amostra rejeita alteração de dados e sessão adicional mesmo com digest atualizado. Essa simulação não resiste à perda do pai ou à adulteração conjunta das referências. O filho abre somente os dois arquivos temporários para leitura e devolve código limitado com `state=UNKNOWN`, `planSealed=false`, `migrationSourceEligible=false`, `activationPermitted=false`, `ack=false` e `send=false`.

- **AC1–3, parciais.** Catálogo, comparação das 53 colunas conforme o quadro, populações das 52 tabelas e três projeções da fila. A campanha continua pausada, com um job local suprimido e contadores de pendências zerados. Mutações na conta, consentimento, supressão, job, feedback, evento, chave, senha e contadores são recusadas. A [rota de login](story-1-1-2-v0-credential-continuity-20261215.md#complemento-v04-na-rota-de-login) foi ensaiada separadamente. Aqui são verificadas as funções de senha e sessão.
- **AC4–5, parciais.** Repetição sem aproveitar a primeira resposta, restauração em outros inodes e rejeição de V0 no lugar da candidata. Recusa de referência ausente ou trocada, alteração de bytes e presença inesperada de WAL, SHM ou journal. Isso não cobre replay de WAL válido, concorrência, crash durante escrita, assinatura, seleção, reversão operacional ou testemunho externo.
- **AC6, parcial.** Faltam revisão independente de QA e gates integrados desta revisão. Outro processo não substitui um segundo revisor.

## Pendências para decisão

- **Técnicas.** @architect e @data-engineer devem fechar o formato selado e o protocolo para ausência de predecessor, incluindo prova de custódia durável, restauração e autorização da nova linhagem. @po decide o recorte permitido. A implementação do conversor e as provas de concorrência e reversão dependem dessa liberação.
- **Do proprietário antes do corte real.** Aceitar explicitamente o início da nova linhagem a partir da cópia identificada, com as lacunas históricas declaradas. O titular precisará definir a nova senha em privado e confirmar o acesso na janela de troca. Nenhuma dessas ações é necessária para revisar a amostra.
