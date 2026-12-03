# Continuidade da testemunha e projeção autenticada de revisões

Data: 2026-12-03. Responsável pela análise: @architect.

Escopo: decisões de implementação para o goal de envio real e agendamento, vinculadas à Story 1.1 e aos contratos das ADRs 018 e 019. Esta nota registra condições e pendências; não altera o aceite operacional dessas ADRs nem comprova envio, implantação ou independência administrativa. Leitura de código e documentação oficial, sem testes pesados durante o benchmark e sem operações externas.

## 1. Continuidade da testemunha Cloudflare

### Evidência e decisão

O adapter administrativo cria schema para `genesis` quando o catálogo está vazio (`server/intake/experimental-administrative-witness-admin-sqlite.mjs`, função `execute`, condição `candidate.action === "genesis" && objects.length === 0`). O adapter spool-key igualmente provisiona quando o catálogo local está vazio (`server/intake/spool-key-witness-store.mjs`, método `command`). Os registros locais de nonce, operação e consumo desaparecem junto com o armazenamento.

Assim, apagar e recriar o armazenamento permite reapresentar um envelope de bootstrap ainda válido. A validade temporal impede o reaproveitamento expirado como comando novo, mas não impede replay dentro da janela válida nem uma nova emissão assinada sobre estado antigo. O campo `independentFloorSha256` da configuração spool-key é um pin estático; o runtime inspecionado não consulta um registro independente de consumo e continuidade.

A [API SQLite do Durable Object](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/) permite apagar todo o armazenamento com `deleteAll()` e restaurar um bookmark anterior. A [gestão de classes](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/) permite remover o namespace e seus dados. Essas capacidades existem no provedor; esta análise não afirma que endpoints de exclusão estejam expostos pelo protótipo.

**Decisão:** manter a testemunha como candidata fechada. O runtime regular não deve criar schema nem aceitar genesis porque encontrou armazenamento vazio. Ausência, estado parcialmente apagado, identidade divergente ou continuidade desconhecida devem falhar fechados. O bootstrap precisa ser uma operação administrativa explícita e distinta do caminho regular de observação/avanço.

Separar endpoints ou deployments não constitui, sozinho, independência contra quem controla código, secrets e recuperação. Nome estável do objeto, assinatura válida e desafio novo também não provam que o estado observado seja atual.

### Contrato mínimo para implementação

1. Vincular o bootstrap à instalação/domínio, identidade verificável do namespace e sua encarnação, objeto, chaves autorizadas, configuração e digest do genesis. O nome lógico retornado por `getByName` não é prova independente da encarnação.
2. Consumir a autorização com operação condicional durável em registro independente **antes** de provisionar. Registrar identificador da tentativa e os vínculos anteriores. Tentativas concorrentes ou divergentes não podem criar duas instalações válidas.
3. Resultado desconhecido conserva consumo e bloqueio. A reconciliação pode concluir ou reconhecer idempotentemente a mesma tentativa e encarnação; ausência de resposta nunca libera outro genesis. Ausência do armazenamento já provisionado exige recuperação explícita, não repetição automática do bootstrap.
4. O registro independente deve manter também checkpoint monotônico, identidade da geração e revogação. Um simples marcador de bootstrap consumido não detecta restauração posterior do estado do DO.
5. Um consumidor frio precisa obter evidência atual dessa referência independente antes de aceitar a continuidade da testemunha. Essa evidência deve integrar o protocolo de operação/rotação já exigido pela ADR-018: uma consulta isolada anterior não resolve transações em voo nem cria atomicidade entre provedores.
6. Substituição de objeto, namespace ou chave usa transição fechada, retirada da identidade anterior e reconciliação. Não reutilizar a identidade antiga como se a ausência significasse primeira instalação.

O domínio independente deve sobreviver e negar regressão mesmo a quem pode restaurar/apagar/recriar o DO ou substituir seu código/secrets e a quem pode restaurar a autoridade DynamoDB. Outro objeto no mesmo domínio de controle ou outro registro restaurável em conjunto não satisfaz esse requisito. O limite de confiança dos administradores precisa ser explícito; acrescentar testemunhas sem definir custódia não resolve o problema.

### Pendências e evidências exigidas

- Identificar o serviço/registro independente, responsáveis, credenciais efetivas, poderes de recuperação, raiz de verificação e política de revogação. A escolha do serviço ainda não está fechada; esta nota não prescreve nova contratação.
- Implementar consumo condicional, identidade de encarnação e reconciliação; retirar criação automática de schema do runtime regular.
- Verificar com casos sintéticos: replay válido após exclusão, envelope expirado, reemissão sobre estado antigo, PITR após avanço, rollback dos dois lados, consumidor frio sem cache, resposta perdida, bootstrap concorrente e chave revogada. Cada caso deve conservar fechamento ou reconhecer apenas a tentativa válida sem regressão.
- Diferenciar reinício/evicção que preserva armazenamento de destruição/restauração. Um teste de evicção não prova proteção contra recriação.
- Demonstrar a independência no ambiente selecionado e revisar o protocolo antes de promoção. Testes locais não demonstram permissões ou custódia efetivas.

Enquanto essas pendências existirem, conservar `authorityCurrent`, `admission`, `ack` e `send` falsos nos resultados candidatos pertinentes. Não promover um recibo assinado ou um bootstrap local bem-sucedido a prova operacional.

## 2. Projeção autenticada para a FK de campaign_revisions

### Evidência e decisão

`server/intake/schedule-materialization-v2.mjs` ainda chama `read_revisions_id_v1` nos passos `initial` e `batch`. Os comentários junto dessas leituras registram a razão: a FK ainda referencia a revisão histórica, e provar apenas a presença da chave não autentica o payload físico. Em `initial`, o código também lê o propósito de `revision.payload`.

**Decisão:** não remover essas leituras apenas para melhorar o benchmark. Um índice autenticado contendo `(id, tenant, campaign)` não comprova integridade de colunas omitidas nem neutraliza triggers, guards e outras dependências SQL que continuam consultando o payload histórico.

O caminho recomendado é um parent compacto autenticado específico para os dados necessários ao caminho de materialização. A mudança exige migração revisada das dependências relevantes, não somente uma tabela de cache adicional. A projeção compacta já existente para aprovação não dispensa a análise das FKs e leituras físicas restantes.

### Contrato mínimo para implementação

1. Definir uma projeção versionada com identidade da revisão, tenant, campanha, propósito e vínculo criptográfico com a revisão aprovada. Incluir cada campo efetivamente necessário às regras do caminho compacto, com tipos e codificação canônicos. Não derivar o propósito em cada batch a partir do payload histórico.
2. Criar/backfillar a projeção somente após autenticação integral da revisão e das relações de aprovação pertinentes, sob o fence e transação existentes. Projeções ausentes ou divergentes não podem ser preenchidas automaticamente pelo caminho rápido a partir de dados não autenticados.
3. Migrar todas as FKs, triggers e guards alcançados pelos passos compactos para os parents autenticados apropriados. Auditar também dependências transitivas e regras de unicidade; preservar os vínculos tenant/campanha/revisão/aprovação/propósito. Não basta migrar a FK diretamente visível em um INSERT.
4. Incluir projeção, estado e invalidação no catálogo revisado, captura de mudanças, checkpoint e journal autenticados. Atualização de domínio e projeção precisam ocorrer na mesma transação. A raiz usada na leitura deve corresponder ao head atual, à geração, ao schema e ao escopo de operação válidos.
5. Provar a presença ou ausência e os valores compactos pelo gateway autenticado. Revogação/invalidação e mudança de dependências devem impedir o uso de uma validação antiga; nenhuma conclusão pode sobreviver à perda do fence ou ao fim do escopo.
6. O caminho compacto não deve ler nem usar o payload histórico, direta ou indiretamente. Consumidores que ainda dependem dele continuam fazendo autenticação integral. A otimização não declara o histórico íntegro sem verificá-lo.

Sem essa migração, a alternativa exigiria prova real de exclusão física de mutações relevantes no parent histórico durante o escopo. Triggers locais e um índice autenticado separado não fornecem essa prova contra alteração externa de um banco gravável. Esta nota não aprova tal alternativa para a conexão atual.

### Pendências e evidências exigidas

- Inventariar FKs/guards/triggers e consumidores transitivos nos passos `initial` e `batch`; definir o schema exato e a migração correspondente.
- Atualizar catálogo compilado, capturas e reconstrução/migração autenticada, preservando leitores antigos que ainda necessitam do payload completo.
- Testar ausência, duplicação, troca de tenant/campanha/propósito, corrupção da projeção, invalidação entre batches, perda do fence, crash/reabertura e recuperação sem publicação ou jobs duplicados.
- Testar alteração isolada do payload histórico: consumidores históricos devem rejeitar corrupção; o caminho compacto só pode permanecer independente se não consumir esse payload nem alegar sua integridade. Testar também adulteração de schema/trigger que reintroduza essa dependência: deve ser rejeitada.
- Medir bytes e linhas lidos por batch com audiências crescentes. O resultado deve mostrar eliminação da leitura proporcional ao payload histórico sem retirar verificação das dependências restantes. Executar essa medição após implementação, fora do benchmark concorrente atual.

### Compatibilidade com revisões legadas: decisão complementar

Revisões legadas podem não conter propósito ou campos exigidos pela projeção compacta. A migração não deve normalizar esses documentos, inventar propósito nem rejeitar histórico apenas por não atender ao formato materializável atual. Separar as duas responsabilidades abaixo é aprovado para implementação, sujeito aos contratos de autenticação anteriores:

- **Parent de identidade referencial:** representa as identidades históricas de revisão e seus vínculos existentes com tenant/campanha, sem exigir propósito ou aprovação materializável. É uma projeção autenticada de identidade, não uma autorização de envio. Preservar conteúdo e semântica de comparação/tipos do histórico. Inserções futuras e proteção contra UPDATE/DELETE/REPLACE precisam manter a correspondência, no mesmo commit autenticado.
- **Projeção materializável estrita:** existe somente para revisão/aprovação auditada integralmente e compatível com o formato atual. Reutilizar a projeção compacta existente quando seus campos e provas forem suficientes. Vincular identidade, propósito, aprovação, conteúdo necessário e invalidação. Não criar uma projeção permissiva com campos nulos para tornar uma revisão antiga elegível.

A FK de `campaign_job_approvals.revision` pode apontar para o parent de identidade. Seu guard de membership continua distinguindo os caminhos: no compacto, exigir projeção estrita, validação ativa completa, scope privado, estado/invalidação, membership e vínculos de job; no legado, preservar o predicado histórico e a auditoria integral. A existência isolada do parent jamais seleciona o caminho compacto.

**Reuso aprovado:** `campaign_revision_compact` pode cumprir o papel da projeção estrita, com `projection_version`, propósito, `sourcePayloadSha256`, `approvalId`, `versionHash` e `audienceHash` já vinculados pela projeção e pelas provas existentes. Não criar uma segunda tabela equivalente. Sua FK histórica pode permanecer se o inventário confirmar que o caminho `initial`/`batch` apenas lê essa projeção e nenhuma escrita ou trigger alcançada percorre a FK histórica; criação/backfill da projeção continua exigindo auditoria integral. Autenticar também o parent de identidade consultado pela nova FK. Preservar suas linhas/tipos com cópia SQL e demonstrar correspondência por auditoria multiset, sem normalizar chaves ou apagar multiplicidades históricas.

O guard `intake_revision_purpose_insert_guard` precisa de ramo compacto que compare o propósito autenticado da projeção estrita. Usar seleção lazy equivalente ao `CASE` existente na migração 0016: scope compacto presente exige suas provas; se estas faltarem, rejeitar sem fallback. Fora desse scope, conservar a verificação histórica do payload. Projeção persistida ou flag fornecida pelo chamador não substitui o scope privado autenticado.

**Cobertura transitiva obrigatória:** revisar a FK para `jobs`, FK para revisão, `approval_job_membership`, guards de propósito e consentimento, members, aprovação/invalidação, stage/validation/active/scope e guards de colisão/imutabilidade dos jobs. As fontes atuais incluem `server/migrations/0002-campaign-approval.mjs`, `server/campaign-runtime-status-schema.mjs` e `server/consent-ledger.mjs`. FKs e triggers fora da transação compacta podem conservar dependências históricas, desde que seu consumidor mantenha autenticação integral; não é necessário migrar indiscriminadamente todo o histórico. O caminho compacto deve provar todas as dependências que efetivamente acessa, inclusive as indiretas.

**Compatibilidade estrutural:** comparar o domínio de identidades aceito pelo schema anterior antes de adicionar `NOT NULL`, `CHECK`, collation ou normalização. O DDL histórico declara `id TEXT PRIMARY KEY` sem `NOT NULL`; não presumir que a nova projeção pode impor restrições mais fortes a toda linha antiga. Se houver linhas sem identidade referenciável, preservá-las no histórico e definir explicitamente sua representação na projeção sem fabricar identidade ou habilitar materialização. Toda identidade referenciável e todo vínculo legado existente precisam permanecer representáveis; a migração deve demonstrar essa cobertura.

**Alternativa conservadora:** se a separação não conseguir preservar as relações históricas ou eliminar as dependências transitivas do payload no caminho compacto, manter o schema e a leitura integral atuais. Revisões incompatíveis permanecem consultáveis no ramo legado e não ganham elegibilidade compacta. Não trocar compatibilidade por aprovação implícita, fallback permissivo ou ganho de benchmark.

Pendências adicionais: testar revisão histórica sem propósito, projeção estrita ausente, scope presente com prova inválida, vínculo de outro tenant/campanha, invalidação posterior e migração de jobs/aprovações existentes; demonstrar que o ramo compacto não avalia o payload histórico e que o ramo legado continua detectando sua corrupção. Esta decisão complementar é análise de código; esses testes não foram executados aqui.

## Referência para a story

Esta nota pode ser ligada na seção de decisões e no file list da Story 1.1. Marcar os dois blocos como **decisão registrada, implementação e validação pendentes**. Não marcar a testemunha operacional ou a otimização de FK como concluídas com base somente nesta análise. Os arquivos existentes citados acima são evidência inspecionada, não alterações realizadas por esta nota.
