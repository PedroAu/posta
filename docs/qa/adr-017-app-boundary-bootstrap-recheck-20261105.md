# Rechecagem independente — bootstrap e adaptador

- **Data:** 2026-11-05
- **Resultado:** CONCERNS no entrypoint; PASS parcial para a recusa de `createApp` e o retorno do adaptador ao código de aplicação. Nenhum gate operacional foi aprovado.
- **Escopo:** fixtures descartáveis e subprocessos locais, sem SES/SMTP real, acesso AWS ou base operacional.

## Achado — entrypoint cria lock antes de recusar o bootstrap

A correção de `createApp` recusa `NODE_ENV=production` antes de chamar o core, inclusive quando o valor real do processo é `production` e `options.env.NODE_ENV` tenta sobrepô-lo. Os testes cobrem banco ausente, arquivo existente inválido e banco de fixture com schema 0004 íntegro; nenhum banco foi criado ou alterado nessas chamadas diretas. Isso trata parcialmente o [achado anterior](adr-017-app-boundary-independent-20261105.md).

Entretanto, o executável real `server/index.mjs` chama `acquireMaintenanceFence()` antes de `createApp()`. Em um subprocesso com `NODE_ENV=production`, `POSTA_FENCE_DIR` apontando para diretório temporário canônico privado e `DATABASE_PATH` inexistente, o processo terminou com exit 1 na recusa do bootstrap, **mas deixou criado `posta-maintenance.lock`**. O SQLite não foi criado. A execução foi repetida usando `realpathSync` porque o diretório temporário padrão do macOS contém alias; a primeira tentativa falhou antes da criação por essa proteção e não é evidência do caso principal.

A [ADR-017](../architecture/decisions/ADR-017-integracao-manutencao-v2.md) exige que o bootstrap falhe antes de criar ou alterar arquivo, diretório, chave, tabela ou lease enquanto identidade, catálogo e controles não forem comprovados. A correção precisa cobrir a **ordem do entrypoint**, não apenas `createApp`, e testar subprocesso real com diretório de fence existente/inexistente e sem tocar banco ou lock; o futuro protocolo deverá manter o fence desde a inspeção até a abertura sem introduzir TOCTOU. Não se demonstrou alteração em dado real ou envio.

## Adaptador e isolamento

O código de transmissão foi extraído para `server/delivery-core.mjs`; os testes usam a mesma lógica com clientes sintéticos fornecidos pelo harness. O runtime `server/index.mjs → app.mjs → app-core.mjs` não importa nem compõe esse adaptador, e `createApp` não devolve provider ou send. O adapter exportado aceita cliente/transport por construção interna: JavaScript ESM não constitui barreira contra código privilegiado, portanto não se afirma isolamento contra import direto. Ele ainda não está protegido por autoridade real ou conectado ao aplicativo; os testes com doubles não demonstram SES/SMTP em produção, nem há GO para abertura.

O bloqueio por `NODE_ENV` é uma recusa incondicional temporária para a configuração de produção declarada e **impede que a aplicação inicie em produção**. Não valida catálogo, fonte de identidade ou host e não prova que um processo iniciado deliberadamente em outro modo possui as mesmas propriedades. Manter clara essa limitação evita confundir recusa com implementação do bootstrap operacional.

## Verificações e hashes

`node --test tests/app-closed-boundary.test.mjs tests/platform.test.mjs tests/queue-control.test.mjs` passou **55/55**, exit 0. A suíte contém HTTP loopback e clients de teste, sem envio externo; não testa o entrypoint real com fence configurado no caso descrito acima.

| Arquivo | SHA-256 |
| --- | --- |
| `server/index.mjs` | `e146a279b1858ea8be539bd0926a0fd5c68fe0b8b79507942c89cfe8839fcc1e` |
| `server/app.mjs` | `1435ce21fe0596b2aba2804d18bda816fcce51cb6b80c6d79ded641a4f99b370` |
| `server/app-core.mjs` | `5b86b257f3b591ad071ff49ebe64a50e62f7d6cfb08736b99cd05a9e7e06673e` |
| `server/provider.mjs` | `ee023057aa1d5f2f8b2a49fcc6b30e952716e8a3d9178ebacef1e390925d0a58` |
| `server/delivery-core.mjs` | `7e1e094852fdc57c07831fc89f4adfdfe2733931f2c845ba4aa1c8bd0ffec3a5` |
| `tests/app-closed-boundary.test.mjs` | `faf399e7429641942cd00af96c9b0f25ef59b836d02b27adf0f871428cdf0fa0` |
| `tests/helpers/synthetic-provider.mjs` | `990be68647a841798285906cefc3b23d3940da16573d0bfd7e572a41289713c6` |

Nenhum código runtime foi alterado para esta revisão. A integração V2, a autoridade, o ingresso durável e os controles operacionais continuam pendentes.
