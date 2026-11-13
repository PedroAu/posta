# ADR-015 — Rechecagem independente dos ajustes

- **Data:** 2026-11-05
- **Resultado:** PASS documental limitado aos três pontos do [parecer anterior](adr-015-independent-review-20261105.md). O contrato permanece proposto; não é gate formal da Story 0.2 nem liberação operacional.

1. **Evidência SNS:** a ADR agora exige preservar valores de strings assinadas por tipo, presença/ausência, tipos e material necessário de assinatura, contexto e certificado, além de proteger a evidência, limitar entrada, rejeitar campos ambíguos e reverificar no replay. Política e material de certificados históricos continuam pré-requisitos a definir e comprovar; esta revisão de texto não demonstra que a assinatura é reverificável após rotação, expiração ou revogação.
2. **Retry em quarentena:** o texto distingue `pending` e `applied` de quarentena/conflito e exige falha fechada e resolução auditada para identidades bloqueadas. Essa é uma regra de projeto; a correção do comportamento atual precisa de teste e QA próprios sobre seus bytes.
3. **Classificação SNS:** o texto exige erros tipados e diferencia entradas inválidas de falhas transitórias e erros inesperados, com testes de ambos os tipos de mensagem, versões, limites, conteúdo e indisponibilidade simulada. O verificador SNS atual continua com erros genéricos e não recebeu correção nesta revisão.

As garantias de IPC e identidade do peer, armazenamento, autoridade independente, fencing durante commits e início de envio, cobertura de fontes, retenção, certificados históricos e isolamento no host não foram implementadas ou comprovadas por esta revisão. A fachada inicial é apenas uma fixture com autoridade falsa. A Story 0.2 continua sujeita a seu próprio gate, e `clean:true`, ACK operacional, saída de manutenção e envio continuam sem autorização técnica derivada deste parecer.

## Proveniência

Revisão estática, sem rede, mudanças de runtime ou dados operacionais. Não foram executados testes nesta rechecagem documental.

| Artefato | SHA-256 |
| --- | --- |
| ADR-015 | `625a21e2728cc2d5e27943bce5ddcc3e1958c8fa4bd2a38845055b57fd5fb905` |
| `server/ses-events.mjs` | `0901062b2a7c1a3f09b1104d417d5deb9819c4f8903b8bacbded13f559710d2d` |
