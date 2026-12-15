# Story 1.1.2 • Vetores V03, V05 e V07 • 15/12/2026

**Draft.** A decisão de 11/12 substitui a opção de transportar sessões e chave do [mapa de 04/12](story-1-1-2-v0-to-0018-map-candidate-20261204.md). Preservamos o CSV e as capturas antigas como registro do comportamento anterior. Este complemento é candidato a revisão, sem plano selado ou conversor.

## O que o ensaio distingue

O [teste](../../tests/legacy-v0-credential-continuity.test.mjs) cria três bancos descartáveis independentes a partir do SQL sintético fixado. Fecha as conexões e reabre os arquivos para comparação. Usa 15/12/2026 às 12h UTC e validade adicional de 24 horas em milissegundos, unidade de `Date.now()` em `server/app-core.mjs`. O token expirado da fixture original daria falsa segurança.

| Vetor | Resultado observado |
| --- | --- |
| V0 com sessão ativa e chave hexadecimal sintéticas | `findSessionUser` reconhece o usuário. O arquivo mantém o mesmo SHA-256 após comparação. |
| Controle com os mesmos dados e migrations 0001–0018 | O catálogo confere, a consulta ainda autentica o token e a chave antiga permanece. Rejeitado. |
| Resultado esperado sem os dois INSERTs antigos e com chave de teste independente | Nenhuma sessão, token recusado, chave esperada e oito tabelas históricas equivalentes. Passa somente neste oráculo. |
| Remoção da chave seguida de `createStore` | A inicialização cria outro valor de 64 caracteres. Rejeitado mesmo com formato plausível. |

## Regras propostas para revisão

- **V03.** Nenhum dos três campos de `sessions` entra no destino. Até uma linha expirada reprova. Exigir novo login. O vetor usa a senha inerte da fixture e não decide V04. Falta acordar tratamento das contas e senhas antigas e testar autenticação pela rota operacional.
- **V05.** Para esta fixture, exigir em `meta` exclusivamente o par com nome `signing_key` e valor TEXT de 32 bytes representados em 64 caracteres hexadecimais minúsculos. Conferir bytes exatos com a referência independente da tentativa, rejeitando reutilização, ausência, sufixo NUL, BLOB ou outra chave. Os valores fixos são exclusivos do teste.
- **Proposta de cerimônia para @architect e @po.** Antes de qualquer abertura operacional, o responsável pela geração isolada obtém material aleatório novo uma vez por tentativa, confere diferença com a chave antiga em ambiente privado e vincula a referência protegida à tentativa e à geração. Um verificador independente compara o destino reaberto com essa referência. Registrar somente resultado e identidade da tentativa, sem credenciais. Referência ausente, estado incerto após falha ou divergência mantém a geração fechada. Não regenerar silenciosamente na retomada. Custódia, testemunho, retenção privada da fonte e recuperação ainda exigem especificação e ensaio. Nenhuma destas etapas administrativas foi executada.
- **V07.** Comparar todas as linhas das oito tabelas remanescentes por tipo SQLite, bytes e multiplicidade. Preservar `unsubscribed`, bit histórico 1, supressão e job suprimido. As tabelas vazias do inventário 0018 continuam vazias, inclusive as de consentimento e épocas. Alterar o bit, reativar o contato, deslocar/remover a supressão ou enfileirar o job reprova.

O catálogo é comparado pelo pin existente. A comparação parcial não valida os valores derivados de 0017, o ledger, outras formas de V0, uma origem autêntica ou um destino selecionável. A instância esperada foi construída diretamente para testar o oráculo. Permanecem pendentes o plano selado, o baseline administrativo, a recuperação entre processos e a revisão independente.

## Reprodução local

Node 26.14.0. Biome passou no arquivo novo. O foco passou em 21/21 testes, incluindo três novos e onze mutações isoladas. Gates globais ficam para integração.

```sh
./node_modules/.bin/biome lint tests/legacy-v0-credential-continuity.test.mjs
node --test tests/legacy-v0-credential-continuity.test.mjs tests/legacy-v0-synthetic-harness.test.mjs tests/qa-legacy-v0-*.test.mjs
```

SHA-256 dos insumos e do ensaio

```
f0a3f8487c7ee02d43f3cda1e6efe5aadf994ae90d3c9e87149c12f8a00ad9ac  tests/legacy-v0-credential-continuity.test.mjs
7e931d95f31383a300d5d4034555366e385838a56b3e2e26ac4ab028d4e7ed82  tests/fixtures/legacy-v0.sql
4b5ad23f381c4e6823c4e708c51346ba438b75cbfdfd7e1c663db9f0b41e9d38  docs/qa/story-1-1-2-v0-0018-inventory-20261204.json
c2aafce64cbdb94016c965c89cec2d76c727ac2680c0c628475dd535e6eab10b  docs/qa/story-1-1-2-v0-column-map-candidate-20261204.csv
```

## Complemento V04 na rota de login

Em Linux isolado, o arquivo `tests/operational-auth-api.test.mjs` usa dois destinos sintéticos independentes, preparados antes de selar a base. Ambos começam com zero sessões e usam a chave de autenticação da fixture. A troca dessa chave e a geração de material operacional ficam fora deste ensaio.

- [x] Gerar um hash diferente para a mesma senha de teste. A rota `/api/auth/login` ainda autentica a senha antiga e a sessão identifica o titular. Comparar bytes de hash é insuficiente para demonstrar a rotação.
- [x] Com senha diferente, a credencial antiga recebe 401, sem cookie, reserva, sessão ou operação de login. A senha substituta permite acesso ao mesmo usuário e tenant. Reapresentar a antiga com o identificador da operação bem-sucedida recebe 401 e não cria outra sessão. O cookie legado não recupera acesso.
- [ ] Aplicar a política aprovada pelo proprietário a um destino convertido e verificar a recuperação em processo novo. Nenhuma conta real foi lida ou alterada.

Para reproduzir, executar `node --test --test-name-pattern='V04 operational' tests/operational-auth-api.test.mjs` na imagem Linux Node 26.14.0 com rede externa desativada, repositório somente leitura, diretório temporário gravável e UID 0 dentro do contêiner. O preparador administrativo da base exige essa identidade. A execução com UID 65534 foi recusada antes da abertura da aplicação.
