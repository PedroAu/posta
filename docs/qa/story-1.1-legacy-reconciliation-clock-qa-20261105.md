# Story 1.1 — Rechecagem independente do relógio da fixture

- **Data:** 05/11/2026
- **Resultado:** PASS parcial da correção de controle de relógio na ação; não é gate da story.
- **Escopo:** SQLite em memória e fixtures temporárias, sem dados operacionais, provider ou rede.

O relógio agora é capturado na composição da fixture, e os campos `now` ou `clock` passados à ação não o substituem. Em ensaio independente, uma sessão com expiração exatamente igual a `1000` foi recusada com relógio confiável `1000`, mesmo quando a ação forneceu `now:0` e `clock:()=>0`; o lease e a auditoria ficaram intactos. Alterar posteriormente a propriedade `clock` no objeto de configuração original também não mudou a referência capturada. A sessão foi aceita em cenário distinto com relógio confiável `999`, antes do limite. Os testes dirigidos passaram **2/2, exit 0** e cobrem, entre outros, relógios inválidos.

Isto prova somente os cenários da fixture. A composição é chamável, o relógio e verificador são dependências fakes e não comprovam identidade operacional, clock confiável no host, exclusão de processos, resultados do provider ou reconciliação real. O instante é lido antes de iniciar a transação; não foi testada expiração durante espera por lock, portanto não se deve inferir essa propriedade para implementação operacional. A story permanece em andamento.

## Hashes revisados

- `tests/helpers/maintenance-reconcile-prototype.mjs`: `0f67cbedbc4448dd032d80a5f08a57b926a66ca134f41a9dcc6b229dbfb2b9a7`.
- `tests/maintenance-reconcile-prototype.test.mjs`: `6c014c1a9817fcae0382a069125fd6ee44cfe4b3be66b69e751b37badf510dd4`.
