# Revisão independente dos contratos finais da ADR-011

**Data:** 2026-11-04  
**Escopo:** especificação da biblioteca privada da Story 0.5; revisão documental, não gate de implementação  
**Veredito:** CONCERNS — os pontos anteriores estão especificados sob premissas explícitas; cabe ao PO conferir a prontidão da story e ao executor provar os contratos em código.

## Resultado da revisão

| Tema | Avaliação |
| --- | --- |
| Contador e nonce | A seção normativa representa u64 como BLOB de oito bytes big-endian e `BigInt`, define CAS transacional, reserva confirmada antes da cifragem, exaustão sem wrap e testes nas fronteiras. A unicidade depende da serialização, do material exclusivo por época e da autoridade externa; não foi demonstrada em código. |
| Chaves e atestado | `activeWrite`, `readById` e `verifyWrite` separam material, época, contexto e verificação externa; ausência, erro, escopo errado ou evidência ambígua bloqueiam escrita. A forma e autoridade reais continuam decisão operacional, e o fake não comprova fencing nem recuperação real. |
| Concorrência de conflito e replay | O lock comum por identidade, sua ordem e as duas ordens possíveis são definidos. Conflito posterior não desfaz efeito já confirmado e impede estado limpo; crash entre commits depende do marcador idempotente. O lock só funciona sob exclusão/fencing efetivo dos processos participantes. |
| Atomicidade | A conexão principal, transação e commit pertencem ao núcleo; o adaptador recebe interface síncrona fechada. Isso é um contrato de composição confiável, não sandbox contra código arbitrário no mesmo processo. Os testes com conexões reais e falhas após cada efeito são mandatórios. |
| Precedência | A seção de reconciliação posterior prevalece sobre o texto anterior que menciona nonce aleatório e `mainAdapter.withImmediateTransaction`. Esses trechos históricos continuam visíveis; o executor deve usar explicitamente a seção normativa posterior. |

## Ressalvas para implementação e validação PO

1. A Story 0.5 agora lista reserva de nonce, epoch/finalidade, transação fechada e recuperação de chaves. Ainda deve apontar explicitamente para as seções de representação `BigInt`/BLOB, interface de atestado e serialização de conflito da versão atual da ADR; os testes devem cobrir ambas as ordens de conflito e replay e todas as fronteiras do contador.
2. A interface `verifyWrite` descreve a obrigação de verificar continuidade e frescor, não um protocolo operacional concreto nem um serviço implementado. A confiança deve ser demonstrada em integração com uma autoridade externa adequada antes de escrita real; um retorno booleano injetado por chamador não é prova. Não se deve usar o fake como configuração operacional.
3. A recuperação após restore/clone requer material novo e comprovação externa; backup do mesmo banco e `keyId` não provam unicidade. Falha de I/O simulada e `synchronous=FULL` não provam resistência física a perda de energia. Limites por chave, retenção e política de reinscrição seguem decisões explícitas.
4. O lock por identidade deve ser um mecanismo efetivo entre processos, associado a diretório e inode protegidos; checagens de caminho e `lstat` não eliminam TOCTOU. Sem prova do ambiente, nenhuma ativação operacional está autorizada. Definir como verificador e mecanismo de lock são compostos pelo processo confiável, com testes de rejeição e indisponibilidade.
5. Nenhum código da biblioteca privada foi revisado aqui. Os testes de nonce, AEAD, corrida, crash e adaptador indicados são requisitos futuros, não resultados já alcançados; a revisão não aprova HTTP, envio ou produção.

## Proveniência

| Artefato | SHA-256 |
| --- | --- |
| `docs/architecture/decisions/ADR-011-spool-core-contract.md` | `e67bbe9971a702a097e594c8ecf84600335c95f845ab82cd6712b1f5cc4e9bad` |
| `docs/stories/0.5.story.md` | `210aeefb9b726732e24593123399760a280175bc04343396f250700997aa391d` |
| `docs/qa/story-0.5-adr011-regate-20261104.md` | `fc495a90488b84a743038afe920f65d4f34dadfd412abfab9ba22dd93a6b60ca` |

Revisão exclusivamente documental com base nos arquivos indicados. Não foram executados testes criptográficos, acesso a dados operacionais, rede, provedor, envio ou deploy.
