# Story 0.4 — rechecagem independente dos dois achados

**Parecer:** os dois achados do [relatório anterior](story-0.4-independent-partial-review-20261104.md) foram corrigidos nos cenários revisados. Esta rechecagem é parcial e não é gate formal da story; ela permanece `InProgress`.

- **Elegibilidade:** a seleção agora exige `eligible=1` e `mode='real'`; os testes cobrem job simulado, job inelegível, modo desconhecido, contagem divergente e preservação da geração anterior. No ensaio independente, um job simulado até com referência histórica ausente ficou fora do índice e seu token não resolveu.
- **Destinatário histórico:** referência agora pertence ao job, enquanto o contato mantém a identidade de tenant. Ensaio independente publicou dois jobs reais para um mesmo contato com referências distintas e resolveu cada token para a referência do próprio job. Após remover uma referência histórica real, publicação posterior foi rejeitada e a geração anterior continuou resolvível; colisão de token entre os dois jobs também foi rejeitada sem substituir a geração.

## Evidência

- `node --test tests/synthetic-token-index.test.mjs`: exit 0, **13/13** testes.
- Ensaio adversarial independente com API pública do helper e fixture temporária: nove asserções passaram, incluindo modo desconhecido, conflito de token, referência ausente e preservação da geração anterior.
- SHA-256 `tests/helpers/synthetic-token-index.mjs`: `760e50c36cc3ae7eb0e813de3d11bc24caff9981de1a8eec683bb9c7b525c791`.
- SHA-256 `tests/synthetic-token-index.test.mjs`: `125be27dd86be20e6ceb9f8fb435238fa1cfe4c189d4233ec9fa2e2e723ce134`.

Os demais limites do relatório anterior permanecem: não foram reexecutados aqui os quatro gates gerais nem comprovados isolamento externo do supervisor, substituição concorrente de caminhos, falhas físicas de I/O, semântica de entradas idênticas ou captura completa de stdout/stderr. Testes sintéticos não comprovam receptor, ACK, fencing ou prontidão operacional. Não houve rede, envio, implantação ou acesso ao banco operacional.
