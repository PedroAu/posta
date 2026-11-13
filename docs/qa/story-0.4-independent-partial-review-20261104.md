# Story 0.4 — revisão independente da implementação parcial

**Resultado:** problemas de conformidade reproduzidos; a story permanece `InProgress`. Esta é uma revisão parcial, não uma transição de status nem um gate formal de conclusão. O objeto revisado é exclusivamente o helper sintético.

## Achados

1. **Jobs simulados são publicados como elegíveis.** `tests/helpers/synthetic-token-index.mjs:98` seleciona somente `eligible=1`, mas não restringe `mode`; `addSyntheticJob` aceita qualquer texto não vazio para modo. Em uma fixture temporária com `mode: "simulated"`, `eligible: true`, publicação retornou `confirmed` e a resolução retornou o mesmo job simulado. O contrato de dados, seção de `token_entry`, exige apenas jobs reais elegíveis. Corrigir a seleção/validação e cobrir modos reais e simulados, inclusive expectativa de contagem e preservação de geração anterior.
2. **Histórico com mudança de endereço é indevidamente recusado.** O helper armazena o primeiro destinatário no registro de contato e exige que todos os jobs do mesmo contato tenham destinatário igual (`:86`, `:98`, `:104`). Fixture com dois jobs do mesmo tenant e contato, um com destinatário `old` e outro `new`, falhou com `unresolvable source identity`. Os dois endereços são valores sintéticos. O contrato exige referência ao destinatário do job histórico e explicitamente não pressupõe igualdade com o endereço atual; também pede teste de email alterado. Modelar separadamente identidade do contato e referência histórica, demonstrando resolução correta dos dois jobs e mantendo rejeição de tenant incorreto e referência histórica não resolvível. O teste atual em `tests/synthetic-token-index.test.mjs:93–105` trata divergência de destinatário como sempre inválida, sem distinguir mudança legítima de referência não resolvível.

Ambos os achados bloqueiam a alegação de cumprimento do AC2. Como a implementação não está integrada ao receptor ou à operação, estes resultados não demonstram defeito já ativo no ambiente de produção.

## Evidência

- `node --test tests/synthetic-token-index.test.mjs`: exit 0, **11/11** testes em 2026-11-04.
- Ensaio independente via `node --input-type=module`, usando apenas as APIs exportadas e fixtures descartáveis: cenário de dois destinatários históricos foi recusado; cenário de modo simulado retornou publicação `confirmed` e resolução com `mode=simulated`.
- SHA-256 de `tests/helpers/synthetic-token-index.mjs`: `0927c032ea24e6552314c24e4396a48c8f7aaf01e034e3077720fc43e1e16f6e`.
- SHA-256 de `tests/synthetic-token-index.test.mjs`: `ce612d081e9219c30661c5ce2823a0f7eaaf69665d9c08368bde207b942c51a7`.
- Referência: `docs/architecture/maintenance-spool-data-contract.md:31–34,84` e Story 0.4, AC2 e AC7.

## Limites e próximos passos

Não reexecutei os quatro gates gerais nesta revisão parcial. Permanecem sem prova independente isolamento externo do supervisor, substituição concorrente de caminhos, falha física de escrita/sync e a semântica de duplicata idêntica: republicar os mesmos bytes não é teste de duas entradas idênticas. A captura de log do teste cobre `console.log`, não todo stdout/stderr dos fluxos ordinários. Após correção, repetir testes negativos e positivos, os quatro gates nos bytes finais e a revisão independente. Falhas injetadas não comprovam durabilidade física, isolamento de host, ACK HTTP nem readiness operacional.

Não houve rede, envio, implantação, escrita no banco operacional ou alteração de código.
