# Story 0.4 — verificação independente adicional

**Data:** 2026-11-04. **Resultado:** PASS parcial nos cenários abaixo; não é gate de conclusão. Story permanece `InProgress`.

- `node --test tests/synthetic-token-index.test.mjs`: 13/13, exit 0. O ensaio usou apenas diretórios temporários criados pelo helper e processos sintéticos.
- Vetor HMAC independente obtido com Python `hmac`/`hashlib` e comprimentos `struct.pack('>I', ...)`: chave fake de 32 bytes `09`, instalação UTF-8 `instalação`, token com espaços, caractere composto UTF-8, NUL e `+/`; esperado e obtido: `998f658753ada0d0b2ab54176784817305aba43d493b531093b9f4eec956887a`.
- Ensaio independente pelas funções exportadas confirmou geração vazia; publicação e resolução do mesmo token e job em duas instalações distintas com destinatários sintéticos distintos; separação dos respectivos HMACs; rejeição de key-id errado; e diferença entre tokens visualmente semelhantes com Unicode composto e decomposto.
- Captura síncrona temporária de `process.stdout.write`, `process.stderr.write`, `console.log` e `console.error` durante publicação, resolução e uma falha de identidade não observou saída. O supervisor dos testes existentes também rejeita stdout/stderr dos filhos. A captura não prova ausência de vazamentos em outros fluxos, métodos nativos de escrita ou processos operacionais.
- A primeira execução do ensaio independente falhou por erro na própria asserção: os dois tokens comparados eram byte a byte iguais. O ensaio foi corrigido para usar a forma Unicode decomposta e terminou exit 0; não foi defeito do produto.

**Hashes:** `tests/helpers/synthetic-token-index.mjs` SHA-256 `760e50c36cc3ae7eb0e813de3d11bc24caff9981de1a8eec683bb9c7b525c791`; `tests/synthetic-token-index.test.mjs` SHA-256 `125be27dd86be20e6ceb9f8fb435238fa1cfe4c189d4233ec9fa2e2e723ce134`.

Continuam pendentes a semântica de duas entradas fonte idênticas (o schema sintético atual impõe job único), isolamento externo e substituição concorrente de arquivos, e falhas físicas de escrita/sync. Fakes e falhas injetadas não demonstram receptor, ACK, fencing, persistência física ou prontidão do servidor real. Nenhum dado operacional, provedor ou rede foi acessado; os quatro gates gerais não foram repetidos nesta revisão.
