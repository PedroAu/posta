# Revisão independente — coordenador e receptor experimentais

- **Data:** 2026-11-05
- **Resultado:** FAIL parcial para validação do POST manual; não é gate da story nem liberação operacional.
- **Escopo:** código local, conexões HTTP em loopback, SQLite sintético e dependências falsas. Nenhum dado operacional, serviço externo, deploy ou envio foi usado.

## Achado: POST manual sem validação anterior à mutação

Em `server/intake/receiver.mjs`, o handler `POST /u/:token` encaminha o token ao coordenador independentemente do tipo e do conteúdo do corpo. A ADR-009 exige formato e corpo válidos antes do processamento. Em ensaio independente com coordenador que apenas conta chamadas, enviei `application/json` com `{"unexpected":true}` para um token sintético: o HTTP retornou 503, mas o coordenador foi chamado uma vez. Um coordenador que persista pode, portanto, gravar uma intenção para requisição fora do contrato mesmo sem confirmar sucesso ao cliente.

O formulário do handler existente em `server/app-core.mjs` usa POST de formulário sem campos; a correção deve especificar e testar os formatos aceitos de modo compatível, rejeitar conteúdo inesperado antes de chamar o coordenador e manter a resposta sem confirmação enquanto a barreira real não existir. O caso não demonstra exposição pública ou alteração de consentimento em produção; a factory experimental não está integrada ao servidor publicado.

## Outros limites observados

- Erros de assinatura ou tópico em `submitSns` são capturados pela fronteira experimental e resultam em 503, assim como falhas transitórias. Não há ACK falso, mas a classificação 4xx/503 da ADR-015 não está implementada.
- `SubscriptionConfirmation` é recusado pelo coordenador, que atualmente aceita somente `Notification`; o fluxo administrativo protegido permanece pendente.
- A assinatura pode terminar após desconexão do cliente; caso a transação já tenha ocorrido ou ocorra em seguida, ausência de resposta não comprova ausência de persistência. O comportamento, fechamento e reconciliação precisam ser especificados no fluxo operacional.
- O resolvedor de token, a barreira e o verificador são dependências de composição confiável; os ensaios com fakes não comprovam índice de token, referência histórica, autoridade, fencing ou cobertura contra escritores externos. Replay SNS e ACK durável permanecem ausentes.

## Testes e proveniência

`node --test tests/intake-coordinator-core.test.mjs tests/intake-receiver.test.mjs tests/intake-spool-store.test.mjs tests/intake-replay.test.mjs` retornou **59/59, exit 0**, sem skips. A reprodução adicional do POST manual registrou `httpStatus: 503` e `coordinatorCalls: 1`.

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/coordinator-core.mjs` | `07a58bc52949c3ade479508f23dc7f9dbbde09a5ae2beb44c9c8a9d06bbed24d` |
| `server/intake/receiver.mjs` | `7d92404d25c95f443b94be5557981d97feae994c6ede738386606913c5191643` |
| `server/intake/protocol.mjs` | `fa7cab3d00bbbafa29a1d471e2957739ff81f36ca0cc207df0f0493088cad3d8` |
| `tests/intake-coordinator-core.test.mjs` | `65c5bc16b5611246cb2420b52695a1fee3d6144369ae02270fd59e5e523af50c` |
| `tests/intake-receiver.test.mjs` | `73c980a15700395151391144dd716659073112ee4ad5fe8c70d2114836b4cc0b` |

Revisão limitada aos bytes acima e cenários descritos; não comprova isolamento físico, continuidade durante manutenção, recepção durável ou prontidão para operação.
