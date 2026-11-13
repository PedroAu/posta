# ADR-017 — revisão independente da fronteira de testes

- **Data:** 2026-11-05
- **Resultado:** CONCERNS para detalhamento da separação do diagnóstico; o padrão de fluxo compartilhado com composição runtime fechada é viável como contrato, condicionado à implementação e provas.
- **Escopo:** revisão estática da ADR, `server/provider.mjs`, `server/app.mjs` e fixtures; sem alterações de runtime ou rede.

## Diagnóstico AWS usa método `send` para consultas

O SDK AWS utiliza `client.send(command)` para comandos de leitura **e** para `SendEmailCommand`. O `refresh()` atual usa `GetAccountCommand`, `GetEmailIdentityCommand`, `GetConfigurationSetEventDestinationsCommand` e `GetSubscriptionAttributesCommand` por meio desse método. Já o envio usa `SendEmailCommand`.

Assim, interpretar a frase da ADR de que o diagnóstico não recebe ou expõe `send` como proibição literal de qualquer uso interno de `client.send` tornaria as consultas atuais impossíveis. O contrato deve distinguir a **capacidade de transmitir email**, que não pode ser exposta ao consumidor do diagnóstico, do método interno do SDK para chamadas de leitura. A interface do diagnóstico deve ser estreita, aceitar apenas operações de consulta predeterminadas e não devolver cliente bruto, comando arbitrário, callback ou função capaz de executar `SendEmailCommand` ou SMTP. Testar também credenciais de menor privilégio separadamente no host; uma interface estreita não altera, por si só, as permissões AWS do processo.

## Viabilidade e fronteiras atuais

- O fluxo de domínio em `server/` pode ser exercitado por harness com doubles sem transferir regras de produto para `tests/`. Isso exige uma factory interna exercitável pelo teste e uma composição de runtime que não aceite fakes de `createApp`, HTTP, ambiente ou flags. Um módulo ESM importável não é sandbox contra código arbitrário com os mesmos privilégios, como a ADR reconhece.
- O código **atual** ainda passa `options` de `createApp` a `createEmailProvider`; a factory usa `options.transport`, `options.sesClient` e `options.snsClient`, e `createApp` devolve `emailProvider`. Não se afirma que HTTP forneça essas opções; elas são pontos internos de injeção/exposição que precisam ser removidos ou confinados ao caminho de teste conforme a ADR.
- Os testes atuais em `tests/helpers/queue-fixture.mjs` usam transport fake pela aplicação completa. A migração para testes do mesmo fluxo de domínio deve preservar as asserções e manter separadamente testes HTTP reais para autenticação, isolamento de tenant, validação e mapeamento de erros; teste de domínio isolado não comprova essas fronteiras.
- Testes de diagnóstico do app com dados fake ainda precisam de mecanismo de harness confinado fora da configuração de runtime, sem devolver cliente de envio ao app. A ADR estabelece o requisito, mas a implementação deve explicitar a técnica efetiva e provar que o bootstrap real não a aceita; não presumir que `NODE_ENV=test` seja fronteira de segurança.
- A recusa incondicional de produção deve ser testada com flags ligadas e tentativas de injeção, tanto no worker quanto no teste SES; os testes de fluxo com fake não a demonstram e não validam fencing do host.

| Arquivo | SHA-256 |
| --- | --- |
| `docs/architecture/decisions/ADR-017-integracao-manutencao-v2.md` | `60c8722515b76639cd501a2b368bbf4a5f8314d9888e185e5d070e73d37a0f27` |
| `server/provider.mjs` | `b603bfeae0e68fa97eac4f780e0915d5bc2ef37f43e23ad10cd998360d5eaf52` |
| `server/app.mjs` | `63e211465f477ab1312b730d184cd6b943fc59446090f687e838649467c9902e` |

Não foram executados testes ou verificações no host; este parecer não autoriza migração, deploy, habilitação de envio ou acesso externo.
