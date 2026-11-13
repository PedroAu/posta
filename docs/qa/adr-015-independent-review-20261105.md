# ADR-015 — Revisão arquitetural independente

- **Data:** 2026-11-05
- **Resultado:** CONCERNS no detalhamento para implementação; NO-GO operacional preservado. O primeiro ensaio sintético proposto não é por si impedido pelos pontos abaixo, desde que não simule suas pendências como resolvidas.
- **Escopo:** leitura da ADR-015, ADRs 009/013/014 e do verificador SNS atual. Não houve rede, acesso operacional ou alteração de runtime.

## Achados

1. **HIGH — envelope SNS revalidável.** A ADR-015 diz que o receptor encaminha dados normalizados e protegidos, mas não exige explicitamente armazenar os valores dos campos assinados exatos do envelope. A ADR-009 exige envelope assinado íntegro mínimo para reverificação; normalização ou reserialização incorreta pode alterar `Message`, `Subject` ou outros campos usados na assinatura. Explicitar o contrato versionado que preserva os valores exatos validados e seus limites, `Type`, assinatura, versão, URL do certificado e contexto de tópico/região; limitar exposição e validar novamente no replay quando aplicável. Não presumir equivalência entre string JSON e objeto reserializado. O próprio `snsStringToSign` seleciona e concatena campos diferentes por tipo.
2. **HIGH — repetição em quarentena.** A ADR afirma que repetição idêntica consulta registro e não duplica efeito, mas não distingue intenção pendente/aplicada de identidade em quarentena, cuja resolução auditada é obrigatória. O comportamento atual foi reproduzido no [QA de retry](story-0.5-quarantine-retry-review-20261105.md). Especificar que retry em quarentena ou conflito não recebe sucesso normal e não apaga o bloqueio; o tratamento para pendente/aplicado depende do commit durável e da barreira. O código atual ainda não é receptor nem 2xx.
3. **MEDIUM — taxonomia de erros SNS.** A ADR distingue inválido e indisponível, mas o verificador atual lança erros genéricos para campos, assinatura, certificados e fetch, e pode também lançar exceções de URL, TLS, timeout, parsing ou limite. Antes do receptor, definir erros tipados e seu mapeamento fechado: conteúdo/assinatura/tópico/URL inválidos em `4xx`; falhas transitórias de DNS/TLS/fetch/timeout do certificado, IPC e storage em `503`, sem detalhes sensíveis. Evitar classificar toda exceção como inválida ou toda falha de acesso como autenticidade válida. A confirmação SNS exige o mesmo rigor e nenhuma visita automática a `SubscribeURL` não validada; testar as duas versões suportadas, conteúdo malformado e falhas temporárias sem rede externa.

## Controles e promoção

A proposta reconhece que callbacks fakes, leituras antes/depois e testes locais não provam fence irrevogável durante os dois commits nem no início externo do envio. Preserva host único, separação receptor/coordenador, IPC autenticado e abertura fechada sem autoridade confiável; está alinhada à direção das ADRs 013/014 nesses aspectos. A implementação da Story 0.2 continua condicionada à revisão/promoção própria, e validação no host não é implicada pela fachada de fixture. A auditoria recomenda nova revisão dos bytes após ajustes.

| Artefato | SHA-256 |
| --- | --- |
| ADR-015 | `37fad021858fc8cf3a18032718c7b3f045eb29e03b3cce2e31350c547a7d616e` |
| ADR-009 | `a458ba2e7115c34f096a4b97ace8c7c28e1efda548940f3bc14afca6935a5cb3` |
| `server/ses-events.mjs` | `0901062b2a7c1a3f09b1104d417d5deb9819c4f8903b8bacbded13f559710d2d` |
