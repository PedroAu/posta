# Projeção compacta, validação renovável e loader planejado — 02/12/2026

Recorte de desenvolvimento da Story1.2, sob ADR-019. Funcionalidade local testada; **sem aceite AC9, ativação automática, envio ou AWS**. O status da story permanece Draft. O snapshot de fontes acompanha este relatório; resultados anteriores em outros relatórios não são recertificados por este documento.

## Mudança funcional

A migration0013 instala a projeção imutável, sidecar de estado sincronizado e tabelas append-only de validação, páginas, tip e ponteiro ativo. O backfill offline recompõe independentemente a revisão pelo contrato legado, incluindo membros, conteúdo, configurações e hashes. Preserva payloads e aprovações; candidatos divergentes ficam sem projeção. Antes da gênese, as raízes da projeção ficam NULL: não se fabrica uma raiz V2 a partir do head V1. O backfill não publica jobs nem cria uma validação operacional ativa.

O scheduler V2 autentica projeção, sidecar e aprovação pequena, abre uma validação ligada à fotografia atual, percorre páginas de até128 membros e publica seu ponteiro por CAS somente após completude e reconferência das mesmas dependências. Drift cria outro registro, conserva o histórico e exige nova validação; alteração em outro tenant ainda pode causar bloqueio conservador. Uma alteração de contato que invalida a revisão não é desfeita por restaurar seu valor. Os lotes de jobs e o marcador de visibilidade permanecem sob gateway/journal. A publicação atualiza status com JSON SQL preservando o restante do documento legado.

O handler compacto deixa de carregar o payload integral de revisão/campanha para decidir cada página. Isso **não** elimina todas as leituras integrais: o verifier mantém full readset físico e outras verificações de bootstrap. O teste que espiona queries do handler não é uma afirmação de ausência de leituras do payload pelo sistema inteiro. Atualizar o JSON da campanha ainda regrava uma linha de tamanho variável.

O gateway também fixa total_changes após abrir o escopo de mutação e recusa read-batch iniciado depois de qualquer escrita, inclusive escrita desfeita em savepoint. Mantém despacho interno fixo, vinculação à transação/fence e revogação do token ao retornar.

## Plano compilado e proveniência

O plano versionado0010/0011/0012→0013 conserva o projetor V1 anterior. O compilador administrativo executa as migrations canônicas em SQLite isolado, registra SQL exato de cada etapa e catálogos e fixa seus checksums. Recusa mutações por prepared.run que não saiba representar. O artefato runtime é regenerável e testado contra execução canônica em base não vazia, incluindo jobs legados e contadores. O loader importa a representação estática, sem a cadeia preflight histórica e sem alterar a política restrita do empacotador ou os bytes das migrations antigas.

O plano semântico inclui compiledPlanSha256 e planSha256. O arquivo é JSON canônico com LF. A evidência externa POSTA_MAIN_CHECKPOINT_REBUILD_EVIDENCE_V2 mantém os campos V1 e acrescenta migrationPlanSha256 **dos bytes do arquivo com LF**, distinto do digest semântico interno. O selo prende a evidência, que prende o plano. O leitor abre somente migration-plan.json no diretório fixo, owner/modo/inode repinados, rederiva integralmente o plano compilado e exige a mesma lineage/anchor verificada antes de reconstruir a projeção. Um plano alternativo bem formado não satisfaz o selo original.

O materializer aceita migrationPlanBytes e emite os materiais V2 após verificar origem e destino. Ainda exige destino previamente construído e handover assinado correspondente. **A CLI root build-candidate anterior à assinatura e o publisher/selection para o plano continuam com infraestrutura**; o teste local não demonstra que esse fluxo administrativo inteiro já esteja composto.

## Verificação

- **25/25 PASS**, Linux Node22.23.5 sem rede: materializer físico, proveniência, compilação/equivalência e V3 normal/recovery. Caso novo usa fonte real schema0010, aplica plano na cópia destino, gera compact antes da gênese, carrega pelo reader V3, executa cinco operações supervisionadas, publica três jobs e reabre head5 preservando os bytes da fonte. Fixtures de autoridade/FD6 são sintéticas.
- **17/17 PASS**, Linux Node22.23.5 sem rede: refresh/offline/read-batch/plano. Inclui página final129, drift entre páginas/antes do CAS, invalidação monotônica, histórico e write-before-batch. Não é ensaio15k.
- Recovery do CAS de ponteiro com confirmação perdida atravessa recovery-only/reopen sem repetir reserva nem criar validação, página, marcador ou jobs duplicados. Cenários V3 PREPARED causais anteriores seguem passando.
- **19/19 PASS** empacotador real com política e builtins inalterados. Lint e typecheck PASS; lint registra somente seis sugestões informativas preexistentes, sem warnings ou erros.
- Compatibilidade migration/readers/validated store:44/44 PASS no recorte0013 anterior à compilação; essa compilação não altera migrations ou readers de aplicação. A suíte geral compartilhada60741 é **inconclusiva**: o log não contém sumário final e o processo não estava presente na conferência. Não é PASS; nova execução integral será necessária após estabilizar as fontes.

Logs deste recorte: `/tmp/posta-compact-planned-v3-final.log`, `/tmp/posta-compact-refresh-final.log`, `/tmp/posta-compact-planned-package.log`, `/tmp/posta-compact-final-lint.log`, `/tmp/posta-compact-final-typecheck.log`.

## Medição e trabalho necessário

O driver HTTP roda em processo separado; app e coordenador compartilham um processo de fixture, com autoridade e supervisor sintéticos. Os resultados comparáveis de dados estão em [deltas líquidos](main-checkpoint-v2-net-delta-20261202.md), com JSONL e hashes próprios. Para129 contatos, antes/depois registraram141,506s/137,787s e pior pausa de heartbeat24,027s/22,806s; sete reservas e head7 em ambas. O ganho global foi pequeno. Não houve medição15k nem prova de AC9 ou supervisão root/systemd neste ensaio.

As sondas negativas de sessão, descadastro, feedback e controle não são testes de funcionalidade concluída. O adapter operacional atual implementa somente consent/schedule. A inspeção de UUID inexistente retorna404; isto testa resposta do caminho autenticado, não mutação útil. Além disso, o harness diagnóstico usou placeholders `/api/webhooks/ses` e GET queue, não as rotas legadas efetivas. Nenhuma dessas respostas503/404 conta para aceite.

Integrações indispensáveis restantes, preservando isolamento do DB:

1. Sessão/login/logout: `server/operational-application.mjs` e FD7/main; `experimental-session-app.mjs` é referência de leitura, não implementação operacional completa.
2. Descadastro manual e one-click: `/u/:token` e `/u/:token/one-click`, a partir de token autenticado e commit durável no intake; `intake/receiver.mjs` ainda responde503 por contrato.
3. Feedback SNS: `/webhooks/ses`, verificação de envelope/assinatura e persistência/ACK causal; o receiver continua fechado.
4. Controles: POST `/api/campaigns/:id/pause`, `/resume`, `/cancel` hoje em app-core com DB legado. Portar revalidações, revisão de fila e resultado idempotente para main supervisionado; não reutilizar o app legado com DB compartilhado como prova da arquitetura V3.
5. Completar provas/readsets para remover varreduras somente onde equivalentes, depois repetir carga com operações válidas concorrentes e sondas bem-sucedidas. Worker/transmissão ainda devem revalidar consentimento, supressão, janela e autoridade antes de cada envio.

Essas pendências continuam parte do goal; esta entrega não o encerra.
