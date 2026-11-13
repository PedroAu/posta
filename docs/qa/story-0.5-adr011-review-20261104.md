# Revisão técnica — ADR-011 / Story 0.5

**Data:** 2026-11-04  
**Veredito:** CONCERNS para desenho; não é aprovação de produção nem gate formal da story.  
**Método:** análise estática dos contratos, sem implementação, teste criptográfico ou acesso a dados operacionais.

## Achados a resolver antes de implementar

1. **HIGH — identidade de descadastro diverge entre ADRs.** A ADR-009 define deduplicação por identidade estável do destinatário/tenant e finalidade; a ADR-011 define HMAC do token exato. Dois tokens históricos para o mesmo destinatário produzem intenções diferentes; não se demonstrou deduplicação do efeito nem semântica em reinscrição. Definir separadamente identidade de entrega (token/epoch), identidade do efeito no banco principal e política de consentimento; garantir que retry antigo não suprima nova inscrição sem decisão explícita. Testar dois tokens do mesmo job/contato, tokens de jobs distintos, retry após reinscrição e tenants diferentes. Não inferir prazo de dedup.
2. **HIGH — unicidade de nonce e restauração não têm mecanismo implementável de enforcement completo.** `UNIQUE(keyId,nonce)` em uma transação que pode abortar não prova reserva permanente anterior à criptografia, nem unicidade entre instalações clonadas ou com mesma chave material/keyId. CSPRNG e detecção de colisão na base atual não substituem essa prova. Fixar escopo de chave material por instalação/propósito, política de volume e de restauração/clone fail-closed; especificar alocador persistente/estratégia de nonce que não reutilize valor após crash, rollback, restauração ou rotação. Testar falha imediatamente após geração, commit incerto, restauração antiga e concorrência de processos; se não for possível garantir o escopo, bloquear reutilização da chave até rotação verificável.
3. **HIGH — adaptador transacional é contrato sem mecanismo de enforcement.** Um callback `withImmediateTransaction` pode usar outra conexão, confirmar separadamente ou retornar antes do efeito. A atomicidade marcador+supressão+cancelamento não decorre do nome do método. Definir interface restrita a operações sobre conexão/transação possuída pelo núcleo, validação de estado e ownership, comportamento de callback assíncrono e crash. Testar adapter falso malicioso/acidental, erro após cada efeito, duplicata e duas conexões; não considerar prova por mock que reproduza a implementação.
4. **MEDIUM — `keyId` precisa de namespace e imutabilidade.** Especificar se identificador é global por instalação e propósito, comprimento/charset e proibição de mapear mesmo `(purpose,keyId)` para material diferente, inclusive após restore. Falta de chave histórica deve preservar registro e bloquear replay/cutover, sem sobrescrever com ciphertext novo; testar rotação interrompida e reintrodução indevida de ID. AAD autentica metadados apenas após verificação de tag, não deve ser usado como fonte confiável antes disso.
5. **MEDIUM — identidade SNS e isolamento de tenant.** Dedup por instalação/tópico/mensagem atravessa subtipos, enquanto `openCore` fixa tenant. Definir qual componente autenticado determina tenant a partir do evento e como tratar mesmo par recebido em tenants distintos; rejeitar divergência ou quarentenar sem expor existência entre tenants. Confirmar se digest é de bytes assinados exatos ou de normalização versionada, com exemplos e testes de reordenação/alteração do envelope.
6. **MEDIUM — limite de filesystem não é fencing.** `lstat`, `O_NOFOLLOW` e `nlink` não vinculam o descritor aberto por SQLite ao inode verificado; WAL/SHM e substituição após checagem persistem como TOCTOU. A ADR corretamente reconhece a limitação, mas o contrato da factory precisa exigir uma capacidade de diretório de confiança e declarar como ela é criada/atestada antes da operação. Sem isolamento de escritores não cooperantes, não afirmar ativação segura. Testar aliases, substituição e arquivos auxiliares; distinguir simulação de I/O físico.
7. **MEDIUM — capacidade e privacidade.** A verificação de bytes/linhas/espaço precisa ocorrer sob serialização adequada entre escritores; espaço livre pré-checado não garante disponibilidade no commit. Definir limites incluindo ciphertext, índices, WAL, reservas e overhead; `SQLITE_FULL`/IOERR/commit incerto devem falhar fechados. Conflito durável deve armazenar apenas evidência mínima protegida, sem sobrescrever original, e sua resolução/retenção fica bloqueada até política aprovada.

## Observações adicionais

- JSON comum já interpretado não permite detectar chaves duplicadas do input original. Definir fronteira de parsing único com rejeição de duplicatas sobre bytes ou contrato tipado interno com origem autenticada; preservar exatamente bytes assinados para SNS conforme verificador.
- A serialização canônica precisa especificar ordenação, Unicode, tipos e limites numéricos, além de vetores para diferenças de ordem e equivalência visual. `generationId`, `kind`, política e keyId devem ser imutáveis ou sua alteração exigir nova autenticação e transação.
- Não há prova de que um `commit` + leitura de volta resista a falha de energia em filesystem real; testes de falhas injetadas devem ser rotulados como tal. Entrada `persisted` não é ACK HTTP nem barreira de envio.
- Definir state machine verificável (`pending`, `applied`, `quarantine`, conflito) e monotonicidade: mesmo `intentId` com digest diferente bloqueia; falhas não reativam consentimento; conflito não pode ser limpo por retry idêntico.

## Entradas e limites

| Arquivo | SHA-256 |
| --- | --- |
| ADR-011 | `eb7b0d05e3b79dc474610600e811ef50cc60646a7a3f8e361935e77a515f5de7` |
| Story 0.5 | `bb7446f19b3f3036deb35b6899233ea83ec8dc487e0df99ae23e142d22ea0d9b` |
| ADR-009 | `a458ba2e7115c34f096a4b97ace8c7c28e1efda548940f3bc14afca6935a5cb3` |
| ADR-010 | `f2758b3d3d0cfefc28d090ddd24d3f3381df404b2e5175dd35827e1c08daf2f5` |

Recomenda-se ao arquiteto/dados reconciliar os itens e ao PO revalidar a story antes de promover `Ready`. Nenhum código, banco, configuração, segredo ou produção foi alterado nesta revisão.
