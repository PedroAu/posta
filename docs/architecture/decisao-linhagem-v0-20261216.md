# Início da linhagem MAIN após a conversão da V0

Parecer de arquitetura e engenharia de dados de 16/12/2026 para o [AC4 da Story 1.1.2](../stories/1.1.2.story.md). Proposta para decisão de princípio. O [contrato candidato](contrato-candidato-baseline-legado-v0-story-1.1.2-20261204.md) continua aplicável. Story em rascunho, aceite de cópia pendente.

**Pergunta ao Pedro** — Você aceita planejar que o Posta passe a comprovar a integridade dos dados a partir de uma cópia conferida e aprovada por você, mesmo sem poder comprovar todo o histórico anterior?

**Recomendação** — Sim, em princípio. Os dados preservados entram no novo ponto de partida. Lacunas ou alterações anteriores podem ser indetectáveis. A conferência futura exige uma janela com gravações e entradas suspensas, pedidos em trânsito conciliados e recuperação comprovada. Pedro ainda decide sobre aquela cópia específica. Sem essa decisão, a candidata fica isolada. A troca de senha e chave, o novo login e a revisão da custódia em 30 dias sem exclusão automática têm escopo próprio.

## Onde reconhecer a nova origem

O [recibo de laboratório](../../tests/helpers/legacy-v0-admin-contract.mjs) vincula o arquivo convertido à tentativa e conserva `PENDING_OWNER`. Alterar esse arquivo para instalar o checkpoint invalidaria seu digest. A [gênese de troca de geração](../../server/intake/operational-authority-generation-genesis-v2.mjs) incorpora `oldHead` na mensagem autenticada. Ela pressupõe uma linhagem já iniciada. A [verificação do journal](../../server/intake/freshness-journal-verifier.mjs) parte da gênese recebida. Com zero operações, a igualdade entre a cabeça local e essa gênese ainda deixa em aberto quem autorizou a origem.

Propomos uma cerimônia de primeira geração separada, antes da projeção 0019. Preservar a candidata 0018 selada como evidência e preparar **outro arquivo 0018** para a primeira geração V2. Nenhuma modificação nos verificadores de troca de geração ou no compilador.

1. **Aceite específico.** O custodiante atesta a captura contida, as identidades físicas e hashes da fonte, cópia, restauração e candidata, o plano, as exclusões e a conferência das linhas. A testemunha independente confirma a reserva única da tentativa e o registro do recibo. Após revisão do PO, Pedro autoriza em declaração separada o corte identificado, com limites e exceções explícitos. Os recibos de laboratório permanecem intactos. Ausência de cobertura de entradas impede avançar.
2. **Preparação isolada.** Registrar antes dos efeitos a tentativa, a identidade de instalação, tenant, MAIN, geração, época e referência da nova chave de integridade. Em clone verificado, conferir catálogo e ledger completos 0001–0018. Instalar as estruturas V2 de cabeça, log, multiconjuntos e índices, com captura de mudanças, e reconstruir a raiz. Recomparar integralmente linhas, tipos e multiplicidades com a candidata selada.
3. **Primeira gênese.** Definir um formato canônico versionado exclusivo para origem V0 sem predecessor. A autoridade da nova geração autentica o vínculo entre tentativa, recibos, aceite, identidade V2, versão inicial, posição zero e raiz reconstruída. A chave de integridade é independente da chave de login. O compromisso resultante integra a cabeça inicial, com log vazio. Sem preencher manifesto V1 ou simular operações antigas. Selar a identidade e o digest finais do clone em recibo posterior, evitando exigir do arquivo o hash de si mesmo.
4. **Confirmação independente.** A autoridade externa registra condicionalmente a primeira origem apenas sobre ausência comprovada de registro anterior para aquela combinação de `installationId`, `tenantId` e `storeId`. Vincula gênese e recibo final à mesma tentativa. A reserva da testemunha de revisão não comprova essa ausência. Em resposta perdida, consultar a mesma tentativa sob contenção e exigir correspondência integral. Conflito, recuo, perda de exclusão ou incerteza mantêm `UNKNOWN`. Não repetir a emissão nem reabrir a V0.
5. **Reconhecimento.** Em processo novo, conferir assinaturas e autoridade atual por referências independentes do clone, recalcular o compromisso inicial, autenticar a cabeça e auditar integralmente a raiz e as linhas. Só então apresentar a 0018 V2 e a cabeça esperada ao [compilador existente](../../scripts/main-checkpoint-receipt-migration-plan.mjs), que refaz suas verificações. O resultado ainda é uma projeção offline. Seleção, ativação, ACK e envio permanecem fechados.

## Próxima prova proposta

Ensaiar com dados sintéticos a cadeia completa até a projeção. Exigir recusa de cabeça autoconsistente sem aceite, troca de clone ou raiz, recibo de outra tentativa, autoridade anterior, testemunho desatualizado e disputa de duas tentativas. Simular interrupção após cada persistência e perda de resposta. Demonstrar reconciliação única e preservação byte a byte da candidata.

Faltam especificar e revisar os bytes assinados, versão inicial, custódia das chaves, prova independente de ausência e atualidade e recuperação entre fases. Este parecer não autoriza implementação, uso de dados reais ou corte operacional.

## Decisão do titular em 16/12

Pedro aceitou planejar a verificação de integridade a partir de uma cópia conferida e aprovada por ele, ciente de que a V0 não comprova toda a história anterior. A escolha da cópia e a pausa das gravações continuam pendentes. Esta decisão não identifica uma geração, não assina um recibo e não libera o corte.
