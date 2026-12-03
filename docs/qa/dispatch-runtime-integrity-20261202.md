# Integridade do runtime do dispatcher — 02/12/2026

Stories 1.1 e 0.2. Incremento local, envio e produção fechados.

## Correção

O dispatcher agora exige `POSTA_AUTHORITY_V2_DISPATCH_ANCHOR_V2`, com `nodeRuntimeSha256`. Antes de iniciar cada transporte, confere esse digest na trust store root-owned já usada pelo produtor de releases, captura o Node por descritor e calcula SHA-256 em blocos. O mesmo FD verificado é entregue ao filho no FD28. A verificação exige arquivo regular root:root 0555, um único link, tamanho de até 256 MiB e caminho sem alias; após a leitura, confere inode, proprietário, grupo, modo, tamanho, timestamps e caminho novamente. Falhas fecham o FD.

O manifesto V2 do supervisor inclui agora o serviço Unix do dispatcher, seu módulo openat e a trust store `/etc/posta/intake/posta-node22-runtime-trust.json`: 15 fontes e 13 units. O binário Node não foi incluído no ciclo de rehash do supervisor. A nova âncora invalida o contrato V1; ledgers antigos não são convertidos ou apagados automaticamente e precisam de reconciliação explícita.

## Evidências

- Cinco testes em Linux descartável, com arquivos root-owned reais: FD pinado, mismatch de hash/trust, alteração entre requests, alias/hardlink/permissões/proprietário e substituição de caminho durante leitura. Todos passaram; falhas não vazaram descritores.
- Suíte dirigida de 36 testes: 31 PASS e cinco skips no macOS; os cinco skips foram executados separadamente no Linux acima.
- Captura de integridade Linux: 15 fontes e 13 units, UID/GID distintos, recusa de alteração, symlink e hardlink. Nenhum serviço iniciado nessa prova.
- Ensaio separado Node 22.23.5/Linux, com mTLS e autoridade sintética: reserve→observe→confirm→observe; commit local antes de confirm; resposta perdida após CAS; reabertura do banco com duas supressões e receipts persistidos; cópia antiga recusada antes de mutação; reconciliação sem reenviar confirm; perda anterior ao despacho recuperada com uma única chamada. Processo não root e FDs 23–28 reais, rede externa ausente.
- Gates gerais: Node 1.709 testes (1.691 PASS, 18 skips); Python 532 (520 PASS, 12 skips); zero falhas. Lint passou com quatro informações preexistentes; typecheck e build passaram.

## Limites

A trust store, identidade, certificados e autoridade dos ensaios são sintéticos. A execução de transporte acima é separada da composição sob systemd. Não comprova supervisão completa do dispatcher, isolamento no servidor AWS, recuperação integral de produção, ingestão SQS ou autorização de envio.

O hash por request lê o executável completo e ainda exige medição de desempenho antes de liberar ingressos. Um lifecycle explícito de descritores pode otimizar isso posteriormente; nenhum cache global implícito foi introduzido. O contrato continua fechado diante de incerteza.

A composição única sob systemd permanece em integração, com materialização e preflight das credenciais antes do start. Este relatório não a declara convergida.

Os resultados e hashes estão em [manifesto do incremento](dispatch-runtime-integrity-20261202-final.json). Os logs de `/tmp` são temporários.
