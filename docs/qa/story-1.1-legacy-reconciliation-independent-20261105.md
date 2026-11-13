# Story 1.1 — Revisão independente do modelo de reconciliação de lease

- **Data:** 05/11/2026
- **Resultado:** FAIL parcial para a propriedade de autorização; não é gate da story.
- **Escopo:** helper exclusivamente de teste e SQLite em memória ou fixture temporária. Nenhum banco operacional, serviço, rede ou provider foi usado.

## Achado: identidade do proprietário controlada pelo chamador

`reconcileLegacyFixture` recebe `owner` pelo mesmo objeto de entrada da sessão e só compara esse texto ao email do usuário da sessão. A consulta não associa a sessão a um proprietário de confiança definido fora da entrada nem ao tenant autorizado para a manutenção. Uma sessão válida de outro tenant não demo pode satisfazer a condição ao informar o próprio email como `owner`.

**Reprodução independente:** criei dois tenants sintéticos, usuário/sessão apenas no segundo, um lease `worker` e manutenção ativa em SQLite `:memory:`. Com sessão do segundo usuário, `owner` igual ao próprio email, os demais parâmetros corretos e `verifyFixture` fake retornando `true`, `reconcileLegacyFixture` retornou `reconciled` e o lease foi removido. Este cenário mostra uma deficiência no modelo de autorização da fixture; **não comprova endpoint exposto, exploração HTTP ou alteração de dados reais**. O próprio verificador de evidência é fake e não comprova fencing, assim como previsto no helper.

Para um modelo que afirme autorização do proprietário, derivar o proprietário/tenant de contexto confiável independente dos parâmetros da ação e negar sessão estrangeira mesmo que ela informe seu próprio email. Cobrir sessão válida do proprietário, outro usuário, outro tenant, sessão ausente/expirada e escopo de autoridade. Essa mudança é apenas uma pré-condição: não transforma o callback de evidência em atestado operacional.

## O que os testes existentes demonstram

`node --test tests/maintenance-reconcile-prototype.test.mjs`: **2/2, exit 0**. Em fixtures SQLite, os testes exercitam remoção de lease exato preservando outro, auditoria e exclusão na mesma transação, rollback em dois pontos, tentativa concorrente via segunda conexão, repetição com mesma decisão, divergência de evidência e reaparecimento da chave. A verificação não constitui prova de concorrência entre processos, crash físico, resultado do job, cobertura de chamadas ao provedor, fencing de versões antigas, identidade operacional ou recuperação em produção.

## Proveniência

- `tests/helpers/maintenance-reconcile-prototype.mjs`: SHA-256 `a943f64b106aedfcfa30c5d419195cae4e2380330f74790a29b482438d77ec1c`.
- `tests/maintenance-reconcile-prototype.test.mjs`: SHA-256 `ff60df0e1aeda545fde55e6ab92344a672fdb6ec354e24c3005d88136c93e445`.

Repetir revisão nos bytes finais após correção; Story 1.1 continua em andamento.
