# Story 1.1.1 — contraprova de rollback conjunto local

**Data:** 04/12/2026. **Base:** `7354e64`. Este recorte acrescenta um cenário ao piloto sintético existente, sem alterar o contrato, o runtime ou qualquer gate operacional.

## Ensaio

Após bootstrap, o teste conserva uma cópia dos três arquivos SQLite do laboratório (`ledger`, origem e witness). Um avanço confirma a cabeça de continuidade na revisão 4. O teste conserva a referência dessa cabeça **fora** dos arquivos que serão restaurados.

1. Restaura somente o ledger para a revisão 2, mantendo origem e witness avançados. Uma observação nova classifica `UNKNOWN`.
2. Restaura também origem e witness antigos. Um **processo novo** reabre os três arquivos e assina uma resposta a desafio novo que classifica `CURRENT_MATCH` para a revisão 2. Isso demonstra que coerência interna e assinatura fresca não detectam, sozinhas, um rollback conjunto.
3. O mesmo processo responde a outro desafio; o verificador que conservou fora da cópia a referência da revisão 4 rejeita a resposta antiga. Os oito gates candidatos permanecem falsos; nenhum novo efeito na origem ou no witness ocorre depois da restauração.

O pin externo deste ensaio é uma variável preservada pelo processo de teste. Não há custódia independente, prova de que o pin sobreviveria a desastre, contenção de outros escritores, relógio confiável, proteção contra clone indistinguível, power loss ou Workerd. O teste não torna o estado da revisão 2 operacional; mostra exatamente a hipótese de confiança que falta.

## Gates locais

Node `v26.14.0`, SQLite `3.54.1`; `npm ci` exit 0. `node --test tests/spool-key-continuity-composition.test.mjs`: **19/19 PASS**, incluindo o cenário novo, zero falhas/skips; log `/tmp/posta-continuity-slice5-focused-20261204.log`, SHA-256 `436055c73d0534b9aa32b3e8df0cc96b49e18b454c2f0a0368560bd6d00416ec`. `npm run lint`, `npm run typecheck` e `npm run build` terminaram com exit 0 em execuções separadas; logs `/tmp/posta-continuity-slice5-{lint,typecheck,build}-20261204.log`, SHA-256 respectivos `a537a44a4de782fb9f0bb80213046ee0938ea9d0af8f3b9246055b7fc162e43b`, `809ef3abe4a6d21938a073d6e19ae7a489347937b99131a3ee1ed12ce36dadb5` e `0f97b62a2ebd558cbeb165109fa61e079fcdb9e91e876853da7d995f298ba9ed`. `npm test` integral: **2.282 testes, 2.188 PASS, zero falhas, 94 skips**, exit 0; log `/tmp/posta-continuity-slice5-npm-20261204.log`, SHA-256 `f80ec98cd1bf0c48c3b06fcfd7bdda41b0db9f9540cb5f74252e8bd3b3c2962f`. QA independente reproduziu 19/19 e deu GO somente para integração local desta contraprova.

**Arquivo executável alterado:** `tests/spool-key-continuity-composition.test.mjs`, SHA-256 `fbf6cfddee5b509ef8b88311c2f49705b2460f0edae0658676bdbbb5761e2ac2`. Só dados falsos e diretórios temporários; sem AWS, banco real, ACK, deploy ou envio.

@qa conferiu o hash do teste e de cinco logs, a reabertura por processo filho, as duas classificações sem/com pin e os oito gates falsos. `assert.rejects` não exige o motivo específico da rejeição; a observação sem pin imediatamente anterior e o comparador explícito de revisão/digest sustentam a contraprova local. O pin continua variável de laboratório, sem custódia independente.

### File List

- `tests/spool-key-continuity-composition.test.mjs`
- `docs/qa/continuity-pilot-slice5-20261204.md`
- `docs/stories/1.1.1.story.md`
