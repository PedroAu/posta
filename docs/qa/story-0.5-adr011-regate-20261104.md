# Revisão independente — ADR-011 reconciliada / Story 0.5

**Data:** 2026-11-04  
**Veredito:** CONCERNS de especificação; os três achados HIGH anteriores foram tratados no desenho, sujeitos aos pontos abaixo. Não é QA de código, aprovação da story ou prova operacional.

## Resultado

| Tema | Avaliação dos bytes atuais |
| --- | --- |
| Deduplicação e reinscrição | A identidade do pedido por token e a identidade do efeito por instalação/tenant/época/finalidade são separadas; época ambígua ou política ausente exige quarentena. Testes descritos cobrem dois tokens, épocas e tenants. Não determina política jurídica. |
| Nonce e restore/clone | Reserva confirmada antes da cifragem, contador monotônico por época e rotação de material novo atestada fora do backup respondem ao risco anterior sob o pressuposto explícito de provedor confiável e serialização efetiva. A garantia não existe sem atestado externo; testes devem verificar que ausência dele impede escrita. |
| Transação principal | Núcleo possui conexão, transação e commit; interface fechada síncrona reduz risco de commit parcial. `isTransaction` é verificação auxiliar, não prova contra código arbitrário no mesmo processo, cuja exclusão está documentada. Testes devem usar conexão real e falhas após cada efeito. |
| Tenant SNS | Dedup compartilha instalação/tópico/mensagem entre tipos, tenant deriva de associação autorizada, divergência gera conflito sem divulgação; parsing deve rejeitar chaves duplicadas antes da normalização. |
| Capacidade e crash | Serialização de reservas, contabilização de WAL/SHM e recusa de commit incerto foram incorporadas. Capacidade pré-checada e falhas injetadas não provam durabilidade física nem contenção de escritores externos. |

## Ressalvas e critérios para o PO

1. **Story ainda não incorpora as obrigações em tarefas e Testing.** Ela referencia a ADR revisada, mas o executor precisa rastrear explicitamente reserva de nonce em commit separado anterior à cifragem, rotação após restore/clone, efeito idempotente por época/finalidade e transação principal fechada. O PO deve reconciliar sem promover automaticamente a story.
2. **Contrato do atestado externo ainda precisa de forma testável.** A ADR exige identidade de material/época e frescor verificáveis fora do backup, mas não define interface ou semântica de falha de `keyProvider` para essa prova. Definir operações e resultado verificável, teste de provedor fake e falha fechada sem atestado; a implementação local não comprovará o provedor operacional.
3. **Faixa do contador exige representação concreta.** O contrato prevê inteiro unsigned de 64 bits, mas JavaScript `Number` só representa inteiros precisamente até `2^53-1` e SQLite INTEGER é assinado de 64 bits. A implementação deve escolher BigInt/BLOB ou limitar faixa explicitamente sem arredondamento nem wrap, e testar fronteiras/exaustão. Não atribuir cota real automaticamente.
4. **Máquina de estados e concorrência de conflito precisam ser inequívocas.** Especificar transições e prioridade entre `pending`, `applied`, `quarantine` e conflito, inclusive chegada de digest divergente enquanto replay já está em transação. Exigir teste em duas conexões que documente serialização e que nenhuma reconciliação limpa seja anunciada após conflito não resolvido; uma operação já confirmada não pode ser desfeita retroativamente por este mecanismo.
5. **Fronteiras e precedência.** A seção de reconciliação prevalece sobre o texto anterior que sugere nonce CSPRNG e `mainAdapter.withImmediateTransaction`. Recomenda-se eliminar ambiguidade na story e citar a seção normativa específica. A ADR-009 permanece histórica para esta divergência; consumidores futuros precisam respeitar a precedência.

## Proveniência e limites

| Fonte | SHA-256 |
| --- | --- |
| ADR-011 atual | `cf6fc36583c0a2df2af5d17faaa01cbc3a9575274794b690305e4f7ca2b0a97f` |
| ADR-009 | `a458ba2e7115c34f096a4b97ace8c7c28e1efda548940f3bc14afca6935a5cb3` |
| Story 0.5 | `ef7692b57832c85e687b1c66934d9ce8545be2fca48c3971e11c47c359d2b2` |
| Parecer anterior | `68a9266d4b4e76d389799ee8cec9d56e2fca38123ea0e6d10f7f2655eff3e018` |

Análise documental apenas: não foram executados testes criptográficos, I/O físico, código de spool de produção, serviços, dados operacionais ou deploy. O desenho é mais preciso, mas proteção de chaves, isolamento e durabilidade efetivos continuam dependentes de implementação e evidência. Não confirma receptor HTTP, ACK, política de retenção ou autorização de envio.
