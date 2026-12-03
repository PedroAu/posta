# QA funcional independente — autenticação operacional V4

Data: 03/12/2026. Escopo: autenticação, sessão e logout em fixtures locais.

Foram executados 12 testes em Node 22.23.5, em contêiner Linux com rede desativada e árvore do projeto montada somente para leitura. Passaram os testes de domínio, adapter HTTP/canal de fixture, cliente de operação e o novo teste independente de isolamento de tenant e repetição após logout. O teste novo também confirma que uma sessão de outro tenant não é removida por uma tentativa recusada. O lint dirigido do teste passou.

A primeira execução usou UID 1000 e seis testes do adapter falharam na pré-condição do materializador, que exige root. A repetição em contêiner isolado como root passou 12/12. Nenhuma falha funcional foi confirmada nesse recorte.

Os testes existentes cobrem cookie HttpOnly/Secure/SameSite, sessão legada, scrypt fora da transação, mudança de credencial, repetição concorrente, confirmação perdida em login e logout, recuperação sem nova reserva, expiração e revogação. O teste independente usa dados sintéticos e não registra o valor da sessão.

O canal de domínio, supervisor e autoridade são fixtures nesta rodada. A validação systemd entre processos e a implantação AWS dependem de evidências separadas. O resultado não habilita envio ou agendamento real. A contraprova de segurança anteriormente bloqueada pela ferramenta não foi repetida.

## Hashes examinados

- `server/intake/operational-auth-domain.mjs`: `105645a93b578c4b6ecc533074d16143381aca590a9a350322ac26553dfa67f4`
- `server/operational-application.mjs`: `9549b2366f050aa3fea7949752a5dcc91d5f3730efe28db3d37e159e749cb30c`
- `tests/qa-operational-auth-isolation.test.mjs`: `497d988bd0396fb4ad5661a346b5c88f2cab5e591c46e6db0cac01487f8e3f9a`

Log temporário da repetição: `/tmp/posta-qa-auth-root.log`.
