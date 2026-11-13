# Story 1.1 — regate parcial de colisões SQLite

- **Data:** 2026-11-03
- **Revisor:** @qa
- **Status da story:** InProgress
- **Veredito parcial:** **FAIL** — a correção de contatos passou nos testes dirigidos, mas duas classes análogas deixam aprovação obsoleta ativa.
- **Escopo:** testes em SQLite `:memory:` e revisão de código; não é gate formal, nem comprova prontidão operacional.

## Correção anterior: contatos

`node --test tests/migration-approval-schema-safety.test.mjs`: **9/9 PASS**, zero skips. O caso de colisões de contatos cobre UPDATE/INSERT, ID e `(tenant,email)`, tenants afetados/não afetado, reversão e as quatro combinações de `foreign_keys` e `recursive_triggers`. O teste executado cobre o cenário reportado no [regate 4](story-1.1-qa-regate4-20261103.md).

## QA-REGATE5-01 — colisão UPDATE OR REPLACE em entities

**Severidade:** alta para integridade do histórico; nenhuma exploração por HTTP ou transmissão indevida demonstrada.

`approval_campaign_update` só age quando a linha atualizada é ou se torna do tipo `campaigns`. Com `foreign_keys=OFF` e `recursive_triggers=OFF`, uma entidade `templates` do tenant A pode executar `UPDATE OR REPLACE entities SET id='target' WHERE id='x'`, colidindo com a chave primária de uma campanha `target` do tenant B. SQLite remove implicitamente a campanha B e substitui pelo template A, sem disparar o DELETE da linha removida. O UPDATE da linha A não satisfaz a condição da trigger porque OLD e NEW continuam `templates`.

Reprodução isolada em banco de memória com revisão/aprovação válidas para B:

```json
{"entity":{"tenant":"a","kind":"templates"},"approval":{"invalidated_at":null},"revision":{"invalidated_at":null}}
```

A campanha aprovada desapareceu, mas aprovação e revisão seguem aparentemente ativas. **Ação recomendada:** tratar previamente o alvo colidido em mudanças de ID de `entities`, invalidando ou bloqueando qualquer substituição de campanha, independentemente do tipo OLD/NEW. Exercitar UPDATE OR REPLACE em quatro combinações de PRAGMAs, tenants diferentes, campanha substituída por outros tipos, e operações legítimas. Verificar também a guarda/worker sem extrapolar este teste como prova de envio.

## QA-REGATE5-02 — colisão UPDATE OR REPLACE em tenants

**Severidade:** alta para integridade e isolamento do histórico; nenhuma exploração HTTP demonstrada.

Com as mesmas PRAGMAs, `UPDATE OR REPLACE tenants SET id='b' WHERE id='a'` remove implicitamente o tenant B e atribui seu ID à linha A. `approval_tenant_settings` cobre somente `UPDATE OF settings` com valor diferente; a trigger de INSERT não participa do UPDATE e o DELETE implícito não executa a trigger de DELETE quando recursive triggers estão desativadas.

Resultado em fixture com aprovação B:

```json
{"tenant":{"id":"b","name":"a"},"approval":{"invalidated_at":null},"revision":{"invalidated_at":null}}
```

**Ação recomendada:** bloquear mudanças de identidade de tenant, ou invalidar adequadamente os tenants antigo, novo e colidido antes do UPDATE; conferir compatibilidade com a aplicação e chaves estrangeiras. Cobrir UPDATE OR REPLACE, alteração simples de ID e as quatro combinações de PRAGMAs.

## Outros controles e limites

- A suíte dirigida cobre os REPLACEs de jobs aprovados por ID, token e chave composta com as quatro combinações SQLite; não executamos uma prova de transmissão real.
- Em `suppressions`, a chave única é `(tenant,email)`; a trigger AFTER UPDATE invalida `OLD.tenant` e `NEW.tenant`, incluindo o tenant da possível colisão. Esta foi uma análise de código, não prova exaustiva de todas as operações de supressão.
- Os vínculos job/revisão são protegidos por triggers contra UPDATE/DELETE/REPLACE na implementação examinada; sua integridade de membership teve revisão parcial separada. Esta análise não constitui auditoria exaustiva.
- Rollback funcional da release anterior permanece fora desta revisão e não está comprovado.
- CodeRabbit está desabilitado no projeto; a análise foi manual. Não houve acesso à base operacional, provedor, rede externa, envio ou deploy. O parecer cobre os bytes abaixo e deve ser refeito após mudanças.

## SHA-256 dos arquivos examinados

| Arquivo | SHA-256 |
| --- | --- |
| `server/migrations/0002-campaign-approval.mjs` | `67aa6ec8314c2cec3d456bb239653a66a46e7c44b8ebea24ab0d8694a2d78d02` |
| `tests/migration-approval-schema-safety.test.mjs` | `64a44f8f5118af7b9c32c1afdfa558045af792757b008925294585396c28fa1a` |
| `server/campaign-approvals.mjs` | `f630687d6dd4cb9602f05aca1f171d1b517b9c1a65b1d3cf324e40d9fe41534d` |
| `server/app.mjs` | `81eda97a20196aea290697aa7656d774d38af861e0c816afee4bea6fd359bcfd` |
