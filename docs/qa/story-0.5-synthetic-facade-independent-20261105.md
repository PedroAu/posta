# Story 0.5 — Revisão independente da fachada sintética

- **Data:** 2026-11-05
- **Resultado:** PASS parcial para a fronteira pública da fixture nos cenários examinados; não é gate da story nem aprovação operacional.
- **Escopo:** helper em `tests/helpers`, operações sintéticas em diretórios temporários privados; nenhuma rede, credencial ou dado operacional.

## Verificações

`node --test tests/synthetic-intake-facade.test.mjs` passou **4/4**, sem skips. Os testes cobrem persistência e replay idempotentes, fixtures independentes, quarentena, conflitos, capacidade, rejeição de callbacks e uso após fechamento.

Um ensaio independente com mais de 25 asserções verificou: criação de diretório `0700` e arquivos sem permissões de grupo/outros; remoção da fixture após `close`; fechamento repetido; ausência de símbolos ou handles na interface; rejeição de seletores, referências e IDs com tipos e valores inválidos; efeito normal após entradas inválidas; e ausência de saída síncrona para stdout/stderr durante a execução. O ensaio usou somente arquivos temporários criados pelo helper.

O helper cria internamente o banco principal e o spool, chaves e identidade distintas por instância e expõe apenas `persist`, `replay`, `inspect` e `close`. O diagnóstico continua `clean:false`. A evidência cobre os caminhos observados, não prova que segredos foram removidos de todas as cópias da memória do processo ou que uma interface JavaScript seja fronteira de segurança perante código com acesso ao mesmo processo ou usuário do sistema.

## Limites e trabalho restante

- O lock e a autoridade são fakes locais ao processo; os ensaios não comprovam exclusão entre processos, fencing, proteção de inode ou restrição de acesso ao filesystem. A fachada não deve ser usada como receptor nem como raiz operacional.
- Não foram simulados crash do processo, falha física de disco ou sync, perda de autoridade em commit, IPC real ou ACK HTTP. A API não oferece reabertura da fixture depois de um crash; essas propriedades requerem harness e contratos adicionais.
- O teste de logs captura escrita síncrona somente durante o ensaio. Não comprova sigilo de logs de outros processos, transporte ou armazenamento reais.
- Completude do ledger, autoridade independente de backup, checkpoint, retenção e reconciliação de fontes permanecem pendentes. O parecer não promove a Story 0.2 nem fecha a Story 0.5.

## Hashes SHA-256

| Arquivo | Hash |
| --- | --- |
| `tests/helpers/synthetic-intake-facade.mjs` | `9feed0b66bfcc4364ebff47c5e09ac0a420413afc66a853918389aa4a6c1d648` |
| `tests/synthetic-intake-facade.test.mjs` | `3691c81806ef490121a4c762db1304c310963738d41f6d6fff9462e4df9d6715` |
| `docs/architecture/decisions/ADR-015-caminho-composicao-receptor.md` | `625a21e2728cc2d5e27943bce5ddcc3e1958c8fa4bd2a38845055b57fd5fb905` |
