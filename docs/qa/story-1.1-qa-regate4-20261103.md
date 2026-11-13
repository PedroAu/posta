# Story 1.1 — revisão independente parcial de integridade

- **Data:** 2026-11-03
- **Revisor:** @qa
- **Status observado:** InProgress
- **Veredito parcial:** FAIL — invalidação persistente não cobre uma colisão entre organizações.
- **Escopo:** validação local em fixtures; não é gate formal e não comprova rollback funcional ou operação em produção.

## Achado QA-1.1-REGATE4-01 — colisão por UPDATE OR REPLACE não invalida o tenant da linha removida

**Severidade:** alta para a integridade do histórico de aprovação; exploração por rota HTTP não demonstrada.

Em SQLite, `UPDATE OR REPLACE` pode remover uma linha que conflita com uma chave única sem executar seu trigger de DELETE quando `recursive_triggers=OFF`. A trigger `approval_contacts_update` invalida os tenants `OLD.tenant` e `NEW.tenant` da linha atualizada, mas não o tenant de uma linha diferente removida implicitamente pela resolução do conflito. A trigger `approval_contacts_before_insert` não se aplica a UPDATE.

**Reprodução executada:** em `:memory:`, criei tenants A/B, contato A `ca`, contato B `cb` e revisão/aprovação válidas para B. Com `PRAGMA foreign_keys=OFF; PRAGMA recursive_triggers=OFF`, executei `UPDATE OR REPLACE contacts SET id='cb' WHERE id='ca'`. Resultado:

```json
{"targetTenantContactCount":0,"revisionInvalidated":null,"approvalInvalidated":null}
```

A revisão e a aprovação de B permanecem registradas como não invalidadas apesar da remoção do contato originalmente aprovado. A guarda pontual do worker exige o contato da organização e, enquanto ele estiver ausente, não autoriza esse destinatário; a reconciliação completa também detecta diferença. Portanto esta prova **não demonstra transmissão indevida**. Ainda assim viola a garantia de invalidação persistida para mudança de audiência e prejudica a auditabilidade do histórico.

**Ação recomendada:** bloquear previamente colisões em UPDATE de todas as chaves únicas de contatos, ou invalidar transacionalmente todos os tenants das linhas que poderiam ser removidas, com testes em todas as combinações de `foreign_keys` e `recursive_triggers`. Auditar a mesma classe de colisão em `entities` e outras tabelas que determinam elegibilidade/identidade. Verificar que o job original permanece bloqueado e que os históricos afetados sejam invalidados.

## Verificações locais executadas

- `node --test tests/campaign-approval-*.test.mjs tests/migration-approval-schema-safety.test.mjs tests/approval-audit-readonly.test.mjs`: **29/29 PASS**, zero skips. Isso inclui API com isolamento tenant, CLI com sessão temporária, inspeção paginada, membros imutáveis, guarda pontual e concorrência coberta pelos testes existentes.
- A medição registrada pela suíte para 15.000 guardas pontuais foi cerca de 1,36 s em ambiente sintético; não é benchmark de campanha completa.
- O teste integrado de backup/restauração com manifesto e leitor passou como parte do conjunto; a release antiga não foi iniciada, e rollback funcional permanece não comprovado.
- A CLI oferece sessão existente ou login por stdin; interrupção/falha de rede pode impedir logout, conforme documentação. Não executei rede externa nem provedor real.
- Os testes verdes não incluem o caso adversarial acima; não substituem correção nem revisão dos bytes posteriores.

## Identidade dos arquivos revisados

| Arquivo | SHA-256 |
| --- | --- |
| `server/migrations/0002-campaign-approval.mjs` | `994e0af0a624eee20b6c403b7e50c5952a22b26fc0513a514ee754f129da2c67` |
| `server/campaign-approvals.mjs` | `f630687d6dd4cb9602f05aca1f171d1b517b9c1a65b1d3cf324e40d9fe41534d` |
| `server/app.mjs` | `81eda97a20196aea290697aa7656d774d38af861e0c816afee4bea6fd359bcfd` |
| `scripts/campaign-approval-cli.mjs` | `bda7d57e199b642f6b44909a1bc30012975622841906e7e32fcd99a96050d9c9` |
| `scripts/approval-audit-readonly.mjs` | `8db5c91d0563ca66972624413c06f0c7c12d8fec33bda820dab4b2394e89b2a3` |
| `tests/campaign-approval-queue.test.mjs` | `016536847b4a798e4107be8c8e1df2948b88a2192e2b893041165d1ea42b9ecc` |
| `tests/approval-audit-readonly.test.mjs` | `f2a54392f6ae8107b6d843bbfb5745b904a23ef84e9a81485158a3a18f7a2f2e` |

Nenhum arquivo de aplicação, story, ambiente ou dado operacional foi alterado por esta revisão. Nenhum envio, deploy ou consulta a provedor foi realizado. Alterações posteriores invalidam este parecer para os novos hashes.
