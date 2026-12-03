# Verificação criptográfica compartilhada — 02/12/2026

Escopo local das Stories 1.1/0.2. A extração em `operational-v2-witness-observation.mjs` preserva assinatura, challenge, quatro pins, plano canônico, versão monotônica, igualdade do head/estado em versão repetida e estado RESOLVED persistente. O retorno contém apenas dados; não cria capability nem concede autoridade. O emissor Lambda mantém suas guardas, WeakSet e proveniência privada.

O teste adicional verifica assinatura com chave errada, challenge repetido/divergente, pins trocados, ledger adulterado, gate positivo, plano diferente, regressão de versão, head diferente na mesma versão e regressão RESOLVED→PREPARED. Retorno e observation são recusados pelo assertion de witness. Os testes dirigidos de bootstrap host/Lambda passaram 14/14; revisão independente do código não identificou perda de validação.

Sobre os arquivos finais: `npm test` passou 1.662 de 1.680 testes, com 18 skips; `npm run test:python` passou 420 de 425, com cinco skips. Lint passou com quatro informações preexistentes; typecheck, build e diff-check passaram. [Manifesto dos hashes](witness-verifier-shared-20261202.json).

A ADR-018 registra o próximo transporte: FD24 dedicado às observações, separado do RPC FD23. O observer V1 existente conversa com o mediador AWS; não é um cliente compatível com os witnesses Cloudflare. O adapter V2, seus endpoints, pins e credenciais ainda precisam de implementação e provisionamento. A extração não implementa esse adapter, não liga o cliente ao executor e não comprova autoridade própria do spool, contenção ou recuperação AWS. Produção e envio permanecem fechados.
