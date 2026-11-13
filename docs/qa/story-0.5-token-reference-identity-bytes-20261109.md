# Captura de referência de descadastro — bytes das identidades

Uma fixture com o catálogo gerenciado íntegro inseriu um job e vínculo sintéticos cujo ID continha NUL. A captura do token retornou uma referência com o ID truncado, embora o vínculo real usasse bytes diferentes. A inserção foi feita diretamente no SQLite de teste; não foi demonstrado que a API ou o servidor operacional aceitem esse identificador.

A captura e a construção do índice em memória agora leem como bytes e validam tipo `TEXT`, UTF-8, NUL, limite e formato dos identificadores do job, tenant, contato, vínculo e épocas. Identificadores ambíguos interrompem a captura ou a construção do índice. As fixtures exercitam um ID de job e uma época com bytes após NUL, além de links antes e depois de reinscrição. Os quatro arquivos dirigidos passaram 120 testes no Node 22.23.3; lint dirigido e typecheck passaram. A suíte completa `tests/*.test.mjs` terminou com exit 0; o reporter de pontos não informou contagem.

O índice continua experimental, sem persistência, autoridade ou ACK operacional. A verificação não demonstra identidade real da pessoa, integridade física, isolamento, cobertura histórica ou comportamento no servidor AWS. Revisão independente e integração segura permanecem pendentes.

- `server/intake/token-reference-snapshot.mjs`: SHA-256 `5a9386444a8e45e86f32e457ec02e65913c296f7facc8512e88da27d337647cd`.
- `tests/intake-token-reference-snapshot.test.mjs`: SHA-256 `21f2d34324680345fa3dffe5d10070c1a576d6f16ba83f9d73b769496e324e29`.
