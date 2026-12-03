# Registro global de material spool — prova local de 03/12/2026

Stories 0.2/1.1, recorte @devops. **Componente local implementado e testado; persistência produtiva, testemunho atual e ACK continuam pendentes.** Não houve AWS, implantação, envio, criação de role/tabela/chave AWS ou cobrança de serviço externo neste recorte.

## Resultado concreto

O protocolo SPOOL é separado do MAIN, com store fixo, rota/domínio de assinatura próprios e construtores puros de transação reutilizados. O registro de chaves valida Ed25519 e cadeia canônica completa, sem afirmar atualidade ou autorização de escrita. A reserva global adiciona numa única TransactWriteItems: condição ROOT existente, CAS do HEAD global, OP imutável, dois MATERIAL globais, dois KEY por instalação, RECORD assinado e HEAD da instalação. São nove ações para duas chaves novas. Nenhum bootstrap ROOT/HEAD implícito.

`SPOOLKEYGLOBAL#<authorityDomainId>` contém ROOT/HEAD/OP/MATERIAL; `SPOOLKEYREGISTRY#<domain>#INSTALL#<id>` contém HEAD/RECORD/KEY. O índice global é SHA-256 dos 32 bytes aleatórios, enquanto o compromisso assinado da instalação mantém o HMAC exigido pelo spool-store. SHA é somente índice de igualdade; a prova dependerá do emissor confiável, CAS, cadeia completa, testemunho independente e custódia. Unicidade limita-se aos materiais governados pelo mesmo domínio e emissor, não a geradores externos desconhecidos.

A auditoria reconstrói o conjunto completo de OP, MATERIAL, KEY, RECORD e HEAD desde a cabeça inicial até a cabeça esperada, confrontando as cadeias de registros assinados. Recusa omissão, item extra, duplicação, adulteração e restauração parcial. Os parâmetros de cabeça são dados nesta API pura; a composição produtiva futura deve obtê-los de testemunho autenticado, nunca do request. Auditoria verdadeira aqui **não** emite `materialUnique`.

## Provas e limites

- 23/23 testes Node25/macOS: 20 contratos spool/registry/policy +3 compatibilidade MAIN.
- 4/4 Python: codec FD6 distinto, recuperação sem persist e recusa de identidade main.
- DynamoDB Local real em processo separado, Node22.23.5, rede Docker interna sem portas publicadas, sem credenciais reais, montagem somente do bundle explícito de sources/SDK. Images resolvidas por SHA no JSON.
- Transação confirmada, repetição exata sem duplicar, mesmo material entre instalações recusado e dois concorrentes com exatamente um vencedor.
- Proxy TCP descartou efetivamente HTTP200 após commit; outro processo Node reobservou OP/HEAD/conteúdo exatos, e retry dos mesmos bytes/token preservou contagem.
- Auditoria completa positiva; remoção de MATERIAL sem mover HEAD e cabeça esperada divergente foram recusadas. O teste de remoção prova a necessidade da auditoria; **não** afirma que um simples Put com condição de ausência detectaria restauração/adulteração.
- Lint e typecheck passaram. `git diff --check` passou. Suíte npm geral coordenada pelo agente raiz; não duplicada neste recorte.

No ensaio, ROOT/HEAD iniciais foram semeados explicitamente como fixture. Não é primeira instalação operacional nem prova IAM, política agregada, assinatura de testemunho live, exclusão de escritores, custódia de chaves ou resistência a perda de energia. Todos os resultados mantêm `materialUnique/materialWritePermitted/authorityCurrent/ack/send=false`. Runtime MAIN, suas rotas e guardas das factories experimentais não foram relaxados.

## Plano de integração e implantação, sem execução externa

1. Revalidar por leitura a identidade efetiva, sessão, região/conta e identidade física da tabela. `scripts/posta-aws-inventory.mjs` referencia historicamente `posta-freshness-authority-AuthorityTable-8QA4U396H3FB` e TableId `a428dcf3-da71-4f5c-ae16-5be335a49c9a`; isso **não** comprova estado atual. Sessão AWS não foi usada.
2. Selecionar domínio fixo e emissor administrativo protegido. O candidato `spool-key-registry-policy.json` apenas descreve ManagedPolicy ligada a role existente explicitamente escolhida; não cria role, compute, tabela, chave ou witness. Requer validação de políticas agregadas antes do deploy. LeadingKeys restringe partições, não cada sort key; a preservação de ROOT/OP/MATERIAL é também obrigação do emissor tipado e pinado. Nenhuma política candidata comprova exclusividade dos escritores.
3. Implementar produtor administrativo: geração e custódia dos 32 bytes, fingerprint/HMAC calculados internamente, intenção durável antes da chamada, recuperação após resposta incerta sem regenerar material, assinatura com chave administrativa pinada. Nunca aceitar fingerprint ou atestação positiva fornecidos por caller. Fontes/arquivos/LoadCredential e mecanismo de assinatura devem ser definidos e verificados antes do uso real.
4. Implementar observador fixo: STS/DescribeTable antes/depois, Query consistente e limitada por partição, reconstrução completa, HEAD antes/depois e testemunho fresco independente do HEAD global. Mudança durante coleta exige nova avaliação; a reserva compete no mesmo HEAD por CAS. Após restore/suspeita, não emitir enquanto índice não corresponder à cadeia. Não há novo serviço cloud escolhido ou provisionado por este plano.
5. Fazer primeira instalação spool por protocolo próprio com reserva confirmada e testemunho, CAS de ausência root/STATE/GENV2/receipt e leitura exata. O spool da fixture não é predecessor assinado. Handover futuro será independente do main/DLQ e deve preservar história e reconciliação.
6. Ligar autoridade branded, contexto FD3 e scope FD6 ao executor produtivo. O codec novo ainda não está ligado ao supervisor, e os FDs29/30/31 são proposta pendente de teste completo em todos papéis. Não retirar bloqueios NODE_ENV antigos. Provar persist/recovery em processos mantendo503/SQSsemDelete; só depois completar barreira de negócio/replay/cutover e ACK.

Operações externas previstas são observação/queries e reservas transacionais no namespace novo, além da política/custódia/testemunho administrativamente selecionados. Não foi pedido nem calculado orçamento monetário. Para medir posteriormente: contar itens e bytes, ReturnConsumedCapacity e chamadas de testemunho. DynamoDB cobra trabalho transacional em duas leituras/escritas subjacentes por item; o custo depende de tamanho, modo da tabela e tarifação vigente. [Transações DynamoDB](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/transactions.html), [precificação](https://aws.amazon.com/dynamodb/pricing/).

Permissões transacionais correspondem às ações dos itens (`GetItem/PutItem/UpdateItem/ConditionCheckItem`), além de DescribeTable/Query no plano. O template não permite Scan ou exclusão; o Scan/Delete da fixture são apenas instrumentos de teste local. [IAM para transações](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/transaction-apis-iam.html).

QA independente pendente. Fontes, logs e imagens pinados no JSON adjacente. Nenhum processo/container deste ensaio permanece ativo.
