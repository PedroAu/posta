# ADR-017 — rechecagem da fronteira de testes e diagnóstico

- **Data:** 2026-11-05
- **Resultado:** PASS parcial quanto aos esclarecimentos do [parecer anterior](adr-017-test-boundary-independent-20261105.md). A implementação local pode ser preparada com guard de envio fechado, sujeita aos testes e revisão dos novos bytes; não há liberação operacional.
- **Escopo:** revisão documental e comparação estática com provider/app atuais. Nenhum teste, acesso ao servidor ou alteração de runtime.

## Pontos reavaliados

1. **Diagnóstico AWS:** a ADR agora distingue `client.send(command)` privado para consultas fixas do SDK de `SendEmailCommand` e SMTP. A interface de diagnóstico não deve expor cliente bruto, comando arbitrário ou função de transmissão. O contrato reconhece que restringir interface não restringe IAM e exige verificação separada de credenciais.
2. **Injeção e bypass de `options`:** o contrato agora exige que runtime e `createApp` rejeitem opções desconhecidas, inclusive transportes, clientes, callbacks, aliases e objetos aninhados, e não os encaminhem ao provider. A recusa do guard não pode ser substituída por ambiente ou configuração; isso precisa ser demonstrado na implementação.
3. **Mesmo fluxo e fronteira HTTP:** a ADR mantém regras de produto em `server/`, permite exercitar o mesmo fluxo interno com doubles em testes de domínio e define uma factory interna de router/core para testes HTTP com diagnóstico fake, sem disponibilizar esse construtor como opção ou fallback do bootstrap. Também exige testes do aplicativo real separado, em loopback, com rede externa bloqueada, além de asserções de sessão, tenant, validação e erros. Isso responde ao limite de que testes de domínio não provam HTTP.
4. **Cobertura:** a ADR exige preservar cenários e asserções dos testes atuais, sem skip ou troca por status HTTP genérico, e auditar imports e chamadas diretas de transmissão. O comportamento de simulação local permanece exigido.

## Limites

O app atual ainda aceita `options.transport`/clientes e retorna `emailProvider`; a ADR descreve uma mudança futura, não prova que foi feita. O harness/core será importável por código JavaScript privilegiado: a separação não é sandbox, não comprova isolamento de outros processos e não substitui fencing ou revisão de IAM. A técnica de bloqueio de rede em testes deve ser verificável no ambiente de execução e não pode ser usada para alegar comportamento do servidor real. Reavaliar todos os novos pontos de entrada, chamadas ao provider, manutenção e regressões após a implementação.

| Arquivo | SHA-256 |
| --- | --- |
| `docs/architecture/decisions/ADR-017-integracao-manutencao-v2.md` | `4dfa02d6b79e21b9b009150b28d3f2b5c6167c63c26dfb11826c34718181099a` |
| `server/provider.mjs` | `b603bfeae0e68fa97eac4f780e0915d5bc2ef37f43e23ad10cd998360d5eaf52` |
| `server/app.mjs` | `63e211465f477ab1312b730d184cd6b943fc59446090f687e838649467c9902e` |

Esta rechecagem não comprova entrada durável, migração operacional, isolamento do host, envio ou entrega.
