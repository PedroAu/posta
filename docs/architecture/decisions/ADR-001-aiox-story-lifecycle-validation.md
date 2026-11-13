# ADR-001 — Validação do ciclo de vida de stories no AIOX

- **Status:** Aceito para o projeto (decisão local)
- **Data:** 2026-10-25
- **Escopo:** validação `Draft → Ready`, gates de conclusão e compatibilidade com o AIOX Core instalado
- **AIOX Core observado:** `aiox-core@5.4.1`
- **Decisor:** @architect

## Contexto

A validação formal da Story 0.1 registrou `NO-GO` e quatro erros críticos em `.ai/story-0.1-formal-validation-2026-10-25.json`:

1. aviso de CodeRabbit desatualizado;
2. ausência dos scripts `lint` e `typecheck` no `package.json`;
3. ausência de `validation-engine.js` e `run-validation.js`, referenciados pela task;
4. conflito entre o estado `Approved`, aceito pelo template, e o estado `Ready`, exigido pelo fluxo executável.

Três desses pontos misturam condições de prontidão da story com inconsistências internas ou gates posteriores do framework. Sem uma regra de precedência, uma story de fundação pode ficar impedida de iniciar justamente por ainda não existir o mecanismo que ela ou uma story inicial deve estabelecer. Esta ADR separa:

- defeitos reais do draft;
- compatibilidade de representação do estado;
- disponibilidade do adaptador de execução da validação;
- qualidade exigida para concluir e publicar código.

Esta decisão não altera a story, seu status, código, configuração ou arquivos protegidos do AIOX.

## Evidência observada

| Fonte | Evidência | Leitura arquitetural |
| --- | --- | --- |
| `.aiox-core/development/skills/validate-story-draft/SKILL.md` | Declara a task como source of truth, manda ler e seguir a task, validar contra template/checklist e aplicar `Draft → Ready` em GO; NO-GO mantém `Draft`. | A saída canônica do validador de draft é `Ready`, não `Approved`. |
| `.aiox-core/development/tasks/validate-next-story.md` | Define entradas, precondições, checklist executável, relatório persistido e avaliação GO/NO-GO. O passo 12 torna imperativa a transição `Draft → Ready` e o handoff para desenvolvimento exige `Ready`. | A regra procedural completa e mais específica prevalece para o fluxo de validação. |
| `.aiox-core/development/tasks/validate-next-story.md` | Lista `.aiox-core/utils/validation-engine.js` e `.aiox-core/scripts/run-validation.js`, mas também contém as próprias regras de validação. A referência contextual `.claude/rules/story-lifecycle.md` está ausente, enquanto o passo 12 diz explicitamente que internaliza e torna imperativa essa regra. | Runner e metadado contextual são meios/adaptadores; não substituem a semântica que já está materializada na task. |
| `.aiox-core/product/templates/story-tmpl.yaml` | A lista de escolha contém `Approved` e não `Ready`. O mesmo template exige o aviso canônico quando CodeRabbit está desabilitado. | Há drift no template de status; o requisito do aviso de CodeRabbit continua inequívoco. |
| `.aiox-core/core/sdc/story-meta.js` | `normalizeStatus()` converte tanto `Ready` quanto qualquer valor contendo `approved` para o token `Ready`. | `Approved` é compatibilidade de entrada, não um estado canônico distinto. |
| `.aiox-core/development/tasks/dev-develop-story.md` | O início do desenvolvimento exige `Ready` ou `InProgress`; a transição normal é `Ready → InProgress → InReview`. | Emitir `Approved` criaria atrito com o consumidor seguinte, enquanto `Ready` mantém o fluxo contínuo. |
| `.aiox-core/development/tasks/project-status.md` | Normaliza `Ready`, `Ready for Dev` e `Ready to Start` como `Ready`; `Approved` não é apresentado como estado de relatório. | A taxonomia operacional corrente usa `Ready`. |
| `.aiox-core/constitution.md`, Artigo V | Exige `lint`, `typecheck`, testes e build aprovados e associa o bloqueio ao gate de pre-push. | O requisito é sobre código concluído antes de merge/push, não sobre a existência prévia dos comandos no momento de validar um draft. |
| `.aiox-core/core/quality-gates/quality-gate-config.yaml` e `layer1-precommit.js` | A camada 1 executa `npm run lint`, `npm test` e `npm run typecheck` com fail-fast. | O ponto técnico de enforcement é pre-commit/conclusão e, novamente, pre-push. |
| `.aiox-core/development/tasks/github-devops-pre-push-quality-gate.md` | Marca o Artigo V como `BLOCK` antes de push e exige `lint`, `typecheck`, testes e build. | A ausência ou falha desses comandos deve bloquear publicação, não a elaboração inicial da story. |
| `.aiox-core/.installed-manifest.yaml` | Identifica a instalação `5.4.1`; os hashes atuais de `story-meta.js`, da skill, da task e do template coincidem com o ledger. Os dois runners citados não aparecem no ledger e não existem em disco. | Não há indício de exclusão local desses runners; a distribuição instalada contém uma referência legada/incompleta. |
| Validador de manifestos AIOX | A validação direta espera `agents.csv`, `workers.csv` e `tasks.csv` na raiz; os três estão ausentes. | Esse resultado mede registries CSV, não a integridade semântica do ciclo de vida nem a prontidão da Story 0.1. |
| `docs/stories/0.1.story.md` | O aviso afirma que `.aiox-core/core-config.yaml` e o repositório Git não existem, embora ambos existam. | É uma afirmação factual obsoleta e um defeito mecânico do draft. |

## Decisão

### 1. `Ready` é o estado canônico; `Approved` é apenas alias de entrada

Para este projeto, o ciclo canônico é:

```text
Draft --GO/@po--> Ready --start/@dev--> InProgress --complete/@dev--> InReview --gate/@qa--> Done
```

A precedência para resolver divergências de status é:

1. transição procedural da skill/task ativa;
2. contrato do consumidor seguinte (`dev-develop-story.md`);
3. normalização do runtime (`story-meta.js`);
4. opções de apresentação do template.

Portanto:

- validadores e agentes locais **devem escrever `Ready`** após GO;
- `Approved` **pode ser lido**, mas deve ser normalizado para `Ready` na fronteira de ingestão;
- `Approved` não representa uma etapa adicional de aprovação e não deve ser emitido em novos registros locais;
- a ausência de `Ready` na lista do template é dívida do framework e gera `WARN`, não `NO-GO`, porque a task, o consumidor e o parser convergem semanticamente em `Ready`.

Essa regra não autoriza editar o template protegido. Uma correção upstream deve reconciliar a lista de escolhas em atualização futura do AIOX.

### 2. Ausência dos runners e metadados legados não bloqueia por si só

`validation-engine.js`, `run-validation.js` e `.claude/rules/story-lifecycle.md` não existem na projeção instalada. Sua ausência é classificada como **inconsistência de empacotamento/documentação do framework**, e não como defeito da story, porque:

- a skill vigente aponta para a task instalada;
- a task contém precondições, regras, critérios, formato de saída e transição de estado suficientes para execução sequencial;
- o manifesto instalado não declara os runners, afastando a hipótese de remoção local acidental;
- o passo 12 da própria task internaliza a regra de lifecycle antes atribuída ao metadado contextual ausente.

A execução sequencial pelo agente é válida quando preserva a semântica da task. Ela deve produzir, no mínimo:

- identificação e hash dos insumos;
- cobertura explícita dos itens da task/template;
- resultado e score reproduzíveis;
- lista de erros acionáveis;
- relatório persistido no local definido pela task;
- registro explícito das limitações e dos recursos indisponíveis.

A ausência de adaptador passa a ser **BLOCK** somente se qualquer uma destas condições ocorrer:

1. as regras não puderem ser carregadas ou interpretadas;
2. a validação não puder ser executada integralmente na ordem prescrita;
3. não for possível gerar evidência suficiente para auditar o resultado;
4. um upgrade passar a declarar o runner como artefato obrigatório e o manifesto validado apontar perda/corrupção local;
5. a execução manual produzir resultado semanticamente diferente do runner canônico disponível.

O erro genérico de “dependency missing” da task continua válido para dependências realmente necessárias. Ele não transforma automaticamente toda referência documental legada em dependência de runtime obrigatória.

### 3. `lint` e `typecheck` bloqueiam conclusão e pre-push, não draft readiness

A existência e aprovação de `npm run lint` e `npm run typecheck` não são precondições para `Draft → Ready`. Na validação de draft:

- a ausência deve ser registrada como `CONCERN/WARN`;
- a story precisa declarar testes executáveis para seu escopo e não pode afirmar que um comando inexistente passou;
- a lacuna deve ter resolução antes da conclusão, seja na própria story quando isso estiver dentro do escopo aprovado, seja por uma story/dependência de fundação identificada pelo Product Owner.

A ausência dos comandos, a impossibilidade de executá-los ou sua falha é **BLOCK** em dois pontos:

1. antes de `InProgress → InReview`, no Definition of Done/gate de conclusão do desenvolvimento;
2. no gate constitucional de pre-push, antes de qualquer publicação remota.

Essa separação evita o paradoxo de bootstrap: a story que cria ou viabiliza um gate pode tornar-se `Ready`, mas não pode ser declarada concluída nem publicada até o próprio gate existir e passar. `npm run build` conter uma etapa de TypeScript não substitui o comando nominal `npm run typecheck` exigido pelo Artigo V; ele apenas fornece evidência parcial enquanto o contrato ainda não foi criado.

### 4. O aviso de CodeRabbit desatualizado continua sendo bloqueio de draft

O aviso da Story 0.1 contradiz fatos locais verificáveis e não usa o texto de fallback exigido pelo template. Isso viola completude e anti-alucinação do draft. Logo:

- `CODERABBIT_SKIP_NOTICE_STALE` permanece **BLOCK** para GO enquanto a story contiver a afirmação obsoleta;
- trata-se de correção mecânica permitida pelo protocolo da skill, sem mudança de escopo ou acceptance criteria;
- esta ADR não executa a correção nem altera o status; uma revalidação pelo papel autorizado deve fazê-lo.

## Reclassificação dos quatro bloqueios do relatório

| Código do relatório | Classificação por esta ADR | Gate aplicável |
| --- | --- | --- |
| `CODERABBIT_SKIP_NOTICE_STALE` | **BLOCK** — defeito factual/mecânico do draft | Draft readiness |
| `CONSTITUTIONAL_QUALITY_COMMANDS_MISSING` | **WARN no draft; BLOCK depois** | Conclusão `InProgress → InReview` e pre-push |
| `VALIDATION_RUNTIME_DEPENDENCIES_MISSING` | **WARN de framework**, desde que a equivalência sequencial seja evidenciada | Só bloqueia se impedir regras, ordem, relatório ou auditabilidade |
| `STATUS_MODEL_CONFLICT` | **WARN de framework**; `Ready` prevalece, `Approved` é alias | Não bloqueia `Draft → Ready` |

Consequentemente, a validação atual permanece `NO-GO` sem alteração de status por causa do aviso factual de CodeRabbit. Os outros três itens não sustentam, isoladamente, um `NO-GO` de draft sob esta decisão. A futura revalidação deve recalcular o resultado a partir dos arquivos então vigentes; esta ADR não antecipa nem aplica um GO.

## Consequências

### Positivas

- Elimina a ambiguidade entre `Ready` e `Approved` sem fazer fork local do framework.
- Preserva o contrato entre PO, desenvolvimento e QA.
- Permite validar stories mesmo quando o pacote não distribui adaptadores legados, mantendo rastreabilidade e auditabilidade.
- Mantém o Artigo V efetivamente bloqueante nos pontos em que existe código concluído ou publicação.
- Evita que uma lacuna de bootstrap torne impossível criar a própria capacidade de qualidade.

### Negativas e dívida assumida

- A execução sequencial manual exige disciplina e pode divergir de um runner futuro.
- O template continuará exibindo `Approved` até correção upstream.
- Uma story pode iniciar sabendo que não conseguirá concluir enquanto `lint` e `typecheck` não forem provisionados.
- O ledger de instalação e o validador de registries CSV medem coisas diferentes; não podem ser apresentados como uma única garantia de integridade.

### Controles compensatórios

- Registrar hashes e checklist coberto em toda validação sequencial.
- Nunca marcar como PASS um comando inexistente ou não executado.
- Impedir `InProgress → InReview` e pre-push enquanto os quatro comandos constitucionais não existirem e passarem.
- Normalizar status na leitura e emitir apenas os estados canônicos desta ADR.
- Tratar correções de framework somente via upgrade/reconciliação upstream, sem editar `.aiox-core` localmente.

## Limites

- A ADR é uma interpretação local de compatibilidade; não modifica a Constituição AIOX nem corrige o pacote `5.4.1`.
- A decisão não autoriza escrever código, alterar a Story 0.1, mudar seu status, habilitar CodeRabbit, criar remote, fazer push ou publicar.
- A decisão não dispensa nenhum acceptance criterion, teste funcional, gate de segurança ou revisão humana.
- Um relatório manual comprova apenas a execução documentada da task; não comprova que um runner ausente teria implementação idêntica.
- O resultado `0/3` do validador de manifestos CSV deve ser tratado separadamente como ausência dos registries esperados, não como falha automática da story.

## Condição de revisão

Esta ADR deve ser revisada no primeiro evento abaixo:

1. upgrade do AIOX Core para versão posterior a `5.4.1`;
2. mudança de hash ou conteúdo da skill, da task, do template ou de `story-meta.js`;
3. inclusão oficial de `validation-engine.js`, `run-validation.js` ou novo runner equivalente no manifesto instalado;
4. reconciliação upstream entre `Approved` e `Ready`;
5. mudança do Artigo V ou do gate constitucional de qualidade;
6. disponibilização dos registries `agents.csv`, `workers.csv` e `tasks.csv` com validação bem-sucedida;
7. evidência de divergência entre a validação sequencial e um runner canônico.

Na revisão, deve-se executar o validador oficial disponível, comparar a semântica e os hashes com esta linha de base e então **substituir** esta ADR por nova decisão ou marcá-la como superseded. Até lá, nenhuma divergência deve ser “corrigida” diretamente dentro de `.aiox-core`.
