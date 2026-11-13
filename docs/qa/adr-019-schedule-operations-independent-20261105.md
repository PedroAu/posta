# Revisão independente — operações de agendamento ADR-019

Data: 2026-11-05. Resultado: **CONCERNS para uso no painel**, pois a integração ainda usa o protocolo anterior. Esta revisão não autoriza implantação ou envio.

## Achado de transição

O painel `src/ScheduleIntentPanel.tsx` envia criação e cancelamento às rotas `schedule-intents`, enquanto as operações com chave e fechamento são expostas separadamente em `server/app-core.mjs`. A própria ADR-019 esclarece que as rotas legadas não fornecem esse protocolo. O fechamento `closed` pertence a uma operação específica: ele impede execução tardia com a mesma chave no protocolo novo; não é bloqueio global da campanha e não cerca pedidos legados já emitidos. Assim, um cliente antigo ou o painel atual não obtém a reconciliação durável da ADR-019. A transição precisa incorporar o novo protocolo no painel e tratar requisições antigas em trânsito e sessões anteriores antes de confiar nesse fechamento.

Reprodução independente com fixture temporária local: fechar operação de criação, repetir a mesma operação (resultado `closed`, zero intenções), depois executar `createRealScheduleIntent` com o mesmo conteúdo de negócio. Resultado: uma intenção `pending_safety_gate`, zero jobs. Isso demonstra a limitação de integração; não contradiz a garantia por chave das rotas novas e não demonstra envio.

## Evidência

Comando `npx --offline --yes node@22.23.3 --test tests/campaign-schedule-intents.test.mjs tests/platform.test.mjs tests/migrations.test.mjs`: 74 testes, 74 aprovados, 0 falhas. A suíte cobre, entre outros, corrida de dois processos entre execução e fechamento, repetição de operação terminal, divergência de conteúdo, isolamento de tenant, rejeição persistida, ausência de jobs e migração 0005 para 0006 com backup e ledger. A auditoria estática verificou a transação `BEGIN IMMEDIATE`, a gravação do resultado junto à intenção/auditoria, e o estado persistido `request` retornado sem execução ou fechamento automático. A tabela integra o conjunto protegido no runner. Não houve teste em AWS nem confirmação de backup ou de comportamento em produção.

Os testes executados não substituem uma revisão de segurança exaustiva nem provam a transição de sessões legadas. Nenhum runtime foi alterado para esta revisão.

SHA-256 dos arquivos examinados:

```text
2616e85b3d92ffdd0addf30a4deb136ee44c677d464bb2256a2f86e443232214  server/campaign-schedule-intents.mjs
91c6cc8a395be1d39e62028682f15024369473d100a7f2a99cbb1e2032f85efa  server/migrations/0006-schedule-operation-reconciliation.mjs
aeceed8a3fafd0656a7369751e358052e09fd506f36c0cbdad29543453541920  server/app-core.mjs
8eeb7450416d77bd8fb8d339dfaaba4c50f893fe8c8e39ca8157087c2d06d1dd  src/ScheduleIntentPanel.tsx
35f21a289ec8ac8333b43ca0dbc62afa3dc83a9971b46f7c9d1a3df310b93d82  tests/campaign-schedule-intents.test.mjs
6674e382ab0b84ce1039ca4d164f939b79bf4fedd7af2e71908ca57a469905a0  tests/platform.test.mjs
11c60630b8fd230b1cf8fa14885138d7e11374716e61f9c51ebed8aff1960536  tests/migrations.test.mjs
```
