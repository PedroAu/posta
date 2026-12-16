# Primeiro acesso após recuperação sintética · 15/12/2026

**Story 1.1.2 · Draft · AC3, AC5 e AC6 parciais.** O teste usa a própria imagem 0018 restaurada como base para o primeiro login. O [ensaio de recuperação](story-1-1-2-v0-recovery-20261215.md) verificava essa imagem em leitura e a [prova anterior da rota de login](story-1-1-2-v0-credential-continuity-20261215.md#complemento-v04-na-rota-de-login) usava outro banco.

## O que foi exercitado

1. O teste confere o [plano sintético v1](story-1-1-2-v0-fixture-plan-20261215.json), seus artefatos e as migrations. Prepara separadamente a variante V0 com sessão vigente na data de referência e a candidata 0018 com senha e chave novas. Copia os dois arquivos para outros inodes. Em processo separado, o oráculo já fixado confere os dois bancos, incluindo população, histórico, fila e credenciais. O estado continua `UNKNOWN`, com `migrationSourceEligible`, `activationPermitted`, `ack` e `send` falsos.
2. Cada cenário recebe por entrada privada somente a imagem 0018 verificada, seu digest, a senha de teste e a referência da chave. Um processo novo confere o digest e escreve um clone privado descartável. A referência de `meta.signing_key` ausente, antiga ou divergente impede o ensaio antes do login. É uma verificação do preparador sintético. O domínio de login não usa essa chave para autenticar a senha.
3. O [domínio de autenticação](../../server/intake/operational-auth-domain.mjs) recusa a senha anterior sem criar sessão nem operação. A inspeção do cookie antigo retorna usuário ausente dentro da janela de validade V0. A senha nova permite criar uma sessão e uma operação para o mesmo usuário, tenant e email. Após fechar e reabrir o SQLite, a senha antiga continua recusada mesmo com o identificador da operação válida. Repetir com a senha nova recupera o mesmo token, sem duplicação.
4. Após logout e nova reabertura, nenhum dos dois cookies recupera acesso. Repetir a operação de login revogada recebe conflito. A confirmação do logout usa outra chave aleatória, própria da autenticação. Tentar substituí-la por qualquer uma das duas chaves de `meta` resulta em conflito. Os 50 campos das nove tabelas V0 fora de `sessions` permanecem iguais no clone antes e depois do ciclo. Os quatro arquivos originais e restaurados conservam seus respectivos hashes.

## Reprodução

Node 26.14.0. Os 26 testes focados passaram sem skips. O lint dirigido passou nos dois arquivos novos.

```sh
node --test tests/legacy-v0-*.test.mjs tests/qa-legacy-v0-*.test.mjs
./node_modules/.bin/biome lint tests/legacy-v0-reactivation.test.mjs tests/helpers/legacy-v0-reactivation-fixture.mjs
```

| Artefato | SHA-256 |
| --- | --- |
| [Preparação e contraprovas](../../tests/legacy-v0-reactivation.test.mjs) | `f17cfa6463888c1c5efd985f1dc10aa10bb2303e5546ba7034e2b679a2850f7a` |
| [Primeiro acesso no clone](../../tests/helpers/legacy-v0-reactivation-fixture.mjs) | `823d324c8464db03c19d66f87acc93483f2bc7833bb707cc895342b3fc8634a6` |
| [Domínio exercitado](../../server/intake/operational-auth-domain.mjs) | `105645a93b578c4b6ecc533074d16143381aca590a9a350322ac26553dfa67f4` |

**Limites.** O pai simula o custodiante em memória. A imagem e o digest vêm do mesmo processo após a conferência independente. A cópia cifrada do ensaio de custódia contém a V0 e permanece separada do destino 0018. A repetição simula perda de resposta por reabertura da conexão, sem queda do processo durante a escrita. A prova cobre o domínio local em SQLite, sem HTTP, coordenador, autoridade externa ou seleção. Continuam pendentes a entrega privada da nova senha ao titular ou sua definição direta por ele, a recuperação durável do material novo, o protocolo de nova linhagem, o conversor autorizado e a revisão independente. Nenhuma conta real foi lida ou alterada.

### 16/12 · Reexecução com a entrada assíncrona

Os hashes anteriores identificam o ensaio de 15/12. Durante a regressão de 16/12 no macOS, o filho aguardou o fim da entrada padrão enquanto o pai aguardava o retorno de `spawnSync`. A nova [entrada dos testes](../../tests/helpers/legacy-v0-stdin.mjs) usa `execFile` e encerra o fluxo depois de transmitir o JSON. O pai remove o diretório privado da cópia mesmo se o filho morrer. O oráculo de leitura conserva o diretório original para validar a origem. O limite de 60 segundos é local a cada processo de teste. A imagem de teste e suas credenciais ficam fora dos argumentos e do ambiente.

Os quatro cenários de reativação, conversão, catálogo e limpeza passaram no macOS e no Linux isolado. A contraprova transmite 1 MiB, cria um arquivo sintético, interrompe o próprio filho com SIGKILL e exige que o diretório tenha desaparecido. O plano e o verificador da imagem continuam idênticos.

| Arquivo em 16/12 | SHA-256 |
|---|---|
| [Preparação e contraprovas](../../tests/legacy-v0-reactivation.test.mjs) | `52830093fec0d9801ff05abbddaef49764f813091282c5e8d28dca40a7ace60a` |
| [Entrada dos testes](../../tests/helpers/legacy-v0-stdin.mjs) | `e6a798a0271cd3fe8dfd864164e111aca5b14687e87923d167528b09a3ebbfca` |
| [Catálogo](../../tests/legacy-v0-receipt-catalogue.test.mjs) | `ac8780a7dddc27a443942bfdb1d7b67ccb25cac70edb24693add15868b984e25` |
