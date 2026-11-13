# Atualização local de dependências — 05/11/2026

## Escopo e resultado

`npm audit --omit=dev --json` identificou quatro pacotes de produção: `body-parser` 2.3.0 (alto), `ip-address` 10.7.3, `nodemailer` 10.1.0 e `qs` 6.16.0 (moderados). A atualização seletiva, sem scripts e dentro das faixas existentes, instalou respectivamente 2.4.0, 10.7.6, 10.3.1 e 6.17.1. `fast-uri` de desenvolvimento passou de 3.1.8 a 3.1.9. O manifesto não foi alterado; `package-lock.json` registra as versões resolvidas.

Fontes: [body-parser](https://github.com/advisories/GHSA-27r3-jxmh-p828), [ip-address](https://github.com/advisories/GHSA-rxp7-6hxx-x8q5), [nodemailer](https://github.com/advisories/GHSA-85x2-q946-cp5h) e [qs](https://github.com/advisories/GHSA-6pq8-jhm2-2vcw). As versões consultadas declaram compatibilidade com Node 22, mínimo superior ao exigido por esses pacotes.

## Verificações e limites

- `npm audit --omit=dev --json`: exit 0, nenhum achado de produção no banco de advisories consultado nesta execução.
- `npm audit --json`: três achados moderados, todos ligados à árvore de desenvolvimento `@aiox-squads/core` → `glob` → `minimatch`; npm não aponta correção automática compatível. Não foi forçada atualização major nem ignorado o risco.
- `npm ci --dry-run --ignore-scripts --no-audit --no-fund`: exit 0; confere consistência do lock, não instalação em imagem.
- `node --test tests/platform.test.mjs tests/ses-events.test.mjs tests/delivery-core.test.mjs tests/intake-receiver.test.mjs`: 52/52, exit 0; exercita partes de HTTP, SES e entrega com fixtures, não transmissão real.
- Testes executados em Node 25.8.1/npm 11.16.0 locais. A imagem do projeto usa Node 22; compatibilidade declarada não substitui execução nesse runtime. A busca nas instalações locais identificou apenas Node 25.8.1 e 18.16.1; Docker não pôde consultar a imagem porque o daemon não estava acessível. Nenhuma imagem foi baixada ou daemon iniciado.
- Não havia commit-base rastreado para comparar todo o lockfile ou atribuir vulnerabilidades prévias à adição do SDK. Não houve deploy, envio, mudança de base operacional ou `npm audit fix`.

SHA-256 no término: `package.json` `99986f7b378252affcb7952da348a7d8bc03d164f9cf9f6df1ea63f1e178a5fa`; `package-lock.json` `a3ac39d40bfb6cb54cf833a1ee4b417d300f8bbf845d2c6db2ca3fb2110f0794`.
