# Consentimento e link direto — bytes de identidade

Uma fixture reproduziu no caminho local de descadastro por link que um job com tenant `t` seguido de NUL e outros bytes era lido como tenant `t`; a operação prosseguia no tenant errado. O job malformado foi inserido diretamente no banco sintético, com verificações de chaves estrangeiras não demonstradas para o servidor; não foi demonstrada inserção via HTTP nem ocorrência em produção.

O link direto agora lê e valida os bytes completos do job, dos proprietários do endereço, dos vínculos e das épocas ativas antes dos efeitos. Concessão, revogação e cancelamento manual também validam o endereço do contato; as revogações validam época e finalidade antes de alterar o ledger. A concessão journalizada experimental passou a validar os mesmos bytes. NUL, UTF-8 inválido ou dado de tipo incompatível interrompem a transação; nenhum resultado garante continuidade de serviço para dados históricos incompatíveis.

As fixtures cobrem tenant, ID, contato, email e época malformados, revogação, cancelamento, link e concessão journalizada. Os seis arquivos dirigidos passaram 81 testes pelo reporter de pontos; lint dirigido e typecheck passaram. A suíte completa `tests/*.test.mjs` no Node 22.23.3 terminou com exit 0 sem contagem no reporter. Não houve acesso ao banco operacional. As alterações exigem revisão independente e não provam autoridade, fencing, ingresso durável ou prontidão de produção.

Uma verificação HTTP local adicional inseriu um tenant contendo NUL no job sintético e exercitou os dois POSTs de descadastro, manual e one-click. Ambos retornaram 503 sem expor o token na resposta e sem alterar contato, job pendente ou supressões. O arquivo `tests/one-click-app.test.mjs` passou 13/13 testes no Node 22.23.3. A verificação cobre a resposta do caminho atual local, não a durabilidade durante manutenção nem o comportamento implantado.

- `server/consent-ledger.mjs`: SHA-256 `8fe55a1f9beb38d60a0c9e6478b39780bb43b6e08ec198706b986d70b2b032d1`.
- `server/intake/async-commit-executor.mjs`: SHA-256 `a115dcaecd149137d74266d33f2edc8af2b560e4b897873ffdeb1f261eec4c4d`.
- `tests/consent-ledger.test.mjs`: SHA-256 `6b4f192ba99bfd3d14fd51148beee4a4b249cf4fff6c8674b733b30b24207b78`.
- `tests/journalled-consent-grant.test.mjs`: SHA-256 `bafa257a89ea13f70e7975cd103862eb000ec801012eed7e6ac3c1fcf48c1263`.
