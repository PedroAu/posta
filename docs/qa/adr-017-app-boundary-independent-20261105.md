# Revisão independente — fronteira do aplicativo e bootstrap

- **Data:** 2026-11-05
- **Resultado:** CONCERNS; aprovação parcial do bloqueio de envio testado, sem gate de integração ou operação.
- **Escopo:** código local, banco em memória ou diretório temporário e rede restrita a loopback nos testes existentes. Não houve acesso a base operacional, AWS ou envio.

## Achado HIGH — bootstrap escreve antes de verificar catálogo e identidade

A [ADR-017](../architecture/decisions/ADR-017-integracao-manutencao-v2.md) exige inspeção read-only do banco, identidade e catálogo antes de criar ou alterar arquivo, schema, lease ou provedor, com falha fechada para banco ausente. Em uma fixture privada com caminho SQLite inexistente, `createApp({ dbPath, env: { NODE_ENV: "production", EMAIL_PROVIDER: "smtp" } })` retornou normalmente, criou o arquivo e deixou **10 tabelas**. A reprodução usou diretório temporário descartado ao final. Este comportamento corresponde ao bootstrap legado ainda usado por `createAppCore`/`createStore`; a extração da fronteira não implementou o bootstrap V2. Não foi executada contra banco real.

**Consequência:** uma configuração ou montagem incorreta pode inicializar um banco vazio antes de confirmar que é o banco esperado. A migration e a integração V2 não devem ser consideradas concluídas com base na fronteira de envio. Corrigir a composição operacional para inspecionar banco existente em modo somente leitura e recusar previamente ausência, schema/ledger incorreto ou identidade não verificada, preservando CLI de inicialização explícita e testes sintéticos de domínio; o isolamento do host e a estabilidade física do arquivo continuam dependendo das ADRs 014/017.

## Limitação de paridade do adaptador

O runtime atual de `server/` não contém `SendEmailCommand`, `sendMail` nem `createTransport`; o adaptador SES/SMTP foi retirado do caminho operacional. O provider sintético em `tests/helpers/synthetic-provider.mjs` constrói a requisição SES e o fake de SMTP no próprio harness. Os testes de envio positivo exercitam o mesmo `app-core.mjs` com esse provider sintético, mas **não validam um adaptador de envio real que exista no runtime atual**. A guard fechada e a remoção do adaptador são proteção temporária, não implementação de transmissão. Antes de abrir o guard, criar adaptador real em fronteira protegida e testá-lo com doubles sem rede e com validação operacional separada; não transferir a conclusão dos testes positivos atuais para a futura implementação.

## Verificações positivas e limites

- O `createApp` público aceita somente `dbPath` e `env`, rejeita transportes, clientes e guard por opções e retorna apenas `app`, `store`, `tick` e status de manutenção; `createEmailProvider` não expõe `send`.
- Os testes do aplicativo real, com flags de envio ligados e rede externa bloqueada, registram recusa HTTP dos dois caminhos, fila real pausada sem claim e simulação local funcionando para SES e SMTP. O guard é incondicional nessa composição; o core interno exportado recebe capacidades e não é sandbox contra código privilegiado no processo.
- `node --test tests/app-closed-boundary.test.mjs tests/platform.test.mjs tests/queue-control.test.mjs tests/maintenance-v2.test.mjs` terminou **73/73, exit 0**. Os testes históricos usam o core com provider sintético e, portanto, não comprovam funcionamento de envio real.
- A barreira de ingresso, fencing no instante efetivo da chamada, identidade EC2, manutenção V2 integrada, revalidação de descadastros e durabilidade física não são comprovadas por esta revisão.

## SHA-256 dos arquivos revisados

| Arquivo | SHA-256 |
| --- | --- |
| `server/app.mjs` | `7edd6b88075bb9479c521d1672d7b8284599bdb3c84ab8628132fa1ade804a53` |
| `server/app-core.mjs` | `5b86b257f3b591ad071ff49ebe64a50e62f7d6cfb08736b99cd05a9e7e06673e` |
| `server/provider.mjs` | `ee023057aa1d5f2f8b2a49fcc6b30e952716e8a3d9178ebacef1e390925d0a58` |
| `tests/app-closed-boundary.test.mjs` | `5f637a21c8e75feab6b5c0eec2f143edca2c434f9718766945025d784894c6f3` |
| `tests/helpers/app-fixture.mjs` | `3a9bcfeb288d2c527b5f3efe8d796a1600c0c7728497be2dbabf58ea4010c6cf` |
| `tests/helpers/synthetic-provider.mjs` | `23b2dc0b2ebd783c3ff8141a6c7ac90628de47d7a747cb7fcb5cc669b069e8b0` |

O Dockerfile copia `server/` para runtime, sem copiar `tests/`. Nenhum runtime foi alterado por esta revisão. A reprodução não mede comportamento do servidor AWS e não autoriza deploy nem envio.
