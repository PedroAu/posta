# QA independente — store de conexão validada e snapshot

- **Data:** 2026-11-05.
- **Resultado:** FAIL parcial para a fronteira de conexão; o diagnóstico de snapshot não é autorização operacional.
- **Escopo:** SQLite e diretórios temporários, dados fictícios, migrations locais e nenhuma conexão ou dado operacional.

## Achado: objetos temporários sombreiam o catálogo validado

Em uma fixture com migrations 0001–0004, inseri uma campanha fictícia em `main.entities` e criei uma tabela `temp.entities` vazia com a mesma definição. `createStoreFromValidatedConnection(db)` aceitou a conexão e `store.list('t','campaigns')` retornou lista vazia, embora `main.entities` contivesse uma linha. A consulta não qualificada do store resolveu a tabela temporária; o catálogo principal validado não garantiu que as consultas subsequentes atingiriam os dados principais. Também anexei uma base `:memory:` como `extra`; a factory aceitou a conexão com `PRAGMA database_list` contendo `main`, `temp` e `extra`.

A conexão é descrita como proveniente de bootstrap confiável, o componente ainda não é usado pelo bootstrap operacional e não há evidência de exploração por HTTP ou alteração em produção. O ensaio demonstra, porém, que a validação não rejeita namespace adicional ou sombra temporária; não é prova de que o arquivo, os objetos ou a conexão continuarão exclusivos após a validação.

**Recomendação:** exigir conexão sem bancos anexados e sem objetos temporários que possam sombrear consultas ou comandos internos, e impedir sua criação posterior na fronteira de composição. Qualificar explicitamente referências ao schema principal onde aplicável, inclusive no inspetor; testar nomes relevantes, tabelas/views/triggers temporários, ATTACH, reentrada, alterações após a validação e variantes de FKs. Uma verificação inicial isolada não substitui ownership da conexão nem fencing.

## Demais verificações

- `node --test tests/validated-store-bootstrap.test.mjs`: **4/4, exit 0**. A suíte cobre transações alheias, alteração do schema principal, PRAGMA `query_only`, arquivos WAL/SHM preexistentes e symlink.
- Em fixture isolada cujo nome continha espaço, `?`, `#` e `%`, `inspectOfflineBootstrapSnapshot` retornou `{catalogVersion:'0004', catalogVerified:true, operationalReady:false}`. Não observei criação de WAL/SHM no ensaio existente.
- Hardlink e symlink foram recusados na fixture. Essas checagens de caminho antes/depois não vinculam o descritor interno SQLite nem eliminam substituição concorrente, aliases ou TOCTOU; não houve teste físico de disco ou controle real de outro processo.
- A recusa de sidecars se aplica ao momento das duas observações. `immutable=1` ignora WAL; o diagnóstico só é válido como inspeção de snapshot quiescente cuja estabilidade foi comprovada externamente. Ele não autoriza abertura do banco vivo, saída de manutenção ou operação.
- A suíte testa transação iniciada durante o carregamento assíncrono do catálogo e preserva-a. Não foi comprovado isolamento da conexão contra alterações posteriores à validação ou por código privilegiado.

## Proveniência

| Arquivo | SHA-256 |
| --- | --- |
| `server/db.mjs` | `68720dcb8dcb9e524f7b4737638ee7bfdafabddd751fcd5d9e642dc9bfa89c3d` |
| `server/operational-preflight.mjs` | `7b511f3f7dc55f72547d032b8fa464e4b6ce3921802eefe725ac9919319bb520` |
| `tests/validated-store-bootstrap.test.mjs` | `3507e698b92075191c8ff28e15ccb186667208e4358539d83a5fc16965de72b0` |

Nenhum arquivo de runtime, schema operacional ou dado real foi modificado nesta revisão.
