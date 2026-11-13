# Rechecagem independente — entrypoint e lock anterior ao bootstrap

- **Data:** 2026-11-05
- **Resultado:** PASS parcial para o achado de criação prematura de lock em modo `production`; nenhum gate de implantação ou de operação.
- **Escopo:** subprocessos reais e arquivos em diretórios temporários privados, sem conta AWS, rede externa, dados operacionais ou envio.

## Verificação

`server/index.mjs` chama `assertProductionBootstrapAvailable()` antes de `acquireMaintenanceFence()`. Com `NODE_ENV=production`, banco existente de bytes sintéticos, gates `true` e diretórios de fence canônicos, executei o entrypoint real em quatro cenários: diretório ausente, diretório existente sem lock, lock existente e valor inválido de `POSTA_FENCE_REQUIRED`. Todos encerraram com exit 1 e erro de bootstrap indisponível; os diretórios existentes mantiveram seus arquivos, o lock preexistente e o conteúdo do banco permaneceram iguais, e nenhum lock foi criado nos cenários sem ele. A verificação do diretório ausente foi indireta pela ordem de código e pela ausência de lock no conjunto observado; o teste automatizado existente também verifica que o diretório não é criado.

O teste `tests/maintenance-fence-runtime.test.mjs` passou **5/5**, inclusive recusa com diretórios e banco ausentes ou existentes. `node --test tests/app-closed-boundary.test.mjs tests/platform.test.mjs tests/queue-control.test.mjs` passou **55/55**. Os casos de `createApp` cobrem banco inexistente e existente, schema 0004 sintético e tentativa de substituir `NODE_ENV=production` do processo por `test` no objeto `env`.

## Limites

A recusa continua **incondicional em `NODE_ENV=production`**: o aplicativo não inicia em produção. Não foi implementado bootstrap read-only, atestado de identidade, isolamento do host ou abertura operacional. Uma execução deliberadamente configurada em modo distinto não é coberta pela recusa de produção. A verificação não comprova ausência de side effects arbitrários nos módulos importados, durabilidade física ou comportamento do servidor AWS.

`server/delivery-core.mjs` contém a lógica compartilhada de transmissão SES/SMTP, exercitada pelos testes com clientes fake, mas não é composto pelo app de runtime. Seu construtor interno é exportado e recebe clientes; isso não oferece isolamento contra código privilegiado que o importe diretamente. Não há evidência de chamada real ou prova de fencing. `createApp` não recebe transportes ou guard por opções e não expõe provider de envio nos cenários cobertos.

## Arquivos revisados — SHA-256

| Arquivo | SHA-256 |
| --- | --- |
| `server/index.mjs` | `80d3341ee7b061edc38863e4e5664a1c61cc0a0ed17d753b07c22a745bb83d35` |
| `server/app.mjs` | `26f0991c01605321ed4fcb1dad1e1f97d31722c039961056b6dd1e0799377c09` |
| `server/app-core.mjs` | `5b86b257f3b591ad071ff49ebe64a50e62f7d6cfb08736b99cd05a9e7e06673e` |
| `server/delivery-core.mjs` | `7e1e094852fdc57c07831fc89f4adfdfe2733931f2c845ba4aa1c8bd0ffec3a5` |
| `tests/app-closed-boundary.test.mjs` | `faf399e7429641942cd00af96c9b0f25ef59b836d02b27adf0f871428cdf0fa0` |

Nenhum arquivo runtime foi editado nesta revisão.
