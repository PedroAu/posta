# Instalador com alias Python preservado — 02/12/2026

Stories 1.1 e 0.2, produção e envio fechados. Este incremento resolve a incompatibilidade encontrada no [ensaio anterior](supervisor-v2-startup-systemd-20261202.md); não substitui os limites das provas anteriores.

## Implementação

O instalador preserva `/usr/bin/python3` e trata sua cadeia de aliases exclusivamente na captura do interpretador. A leitura genérica de manifests, fontes e credenciais continua recusando symlinks.

A captura percorre diretórios por `openat`, valida proprietário/grupo e permissões, mantém os descritores e as identidades das arestas e limita a cadeia a oito links. O arquivo final deve ser regular, sem hardlink, com modo permitido e tamanho limitado. Seus bytes e identidade precisam coincidir com o FD de `/proc/self/exe` do processo que executa o instalador.

O alvo permanece aberto durante a instalação. A cadeia, os metadados e o conteúdo são revalidados antes da publicação da seleção e na verificação do resultado. Uma falha depois da publicação pode deixar a seleção presente e exige reconciliação; não dispara rollback destrutivo. O launcher continua conferindo o hash do executável kernel antes de executar a release.

A resolução de `..` respeita a travessia de links anteriores. Um teste com alvo real e um arquivo diferente no caminho reduzido lexicalmente demonstrou por que normalizar a string antecipadamente seria incorreto. Escape acima da raiz, loop, cadeia longa, diretório e FIFO são recusados.

## Provas

- 25 testes dirigidos passaram: sete de aliases e 18 do produtor/instalador existente. Os testes de aliases usam arquivos, links e descritores reais; os FDs usados como referência de kernel nesses testes unitários são sintéticos e explicitamente distintos da prova Linux abaixo.
- O ensaio Linux executou o produtor e o instalador produtivos com o alias Debian intacto, verificando alias, destino, inode e hash antes/depois. `capture_chain()` e `ReleaseVerifier` passaram em processo novo iniciado pelo mesmo alias. O alias não foi substituído, e o resultado registra `isolatedSystemInterpreterAliasVerified:true`.
- A identidade do builder e a trust store do Node continuam sintéticas. A execução ocorreu sem rede; somente a preparação da dependência esbuild usou o pacote pinado e conferido contra o lock. Não foram iniciados serviços, usados dados reais ou acessados serviços AWS nesse ensaio.
- Gates gerais em Node 22.23.5: 1.709 testes, 1.691 PASS, 18 skips; Python 3.14.6: 527 testes, 520 PASS, sete skips. Zero falhas. Lint passou com quatro informações preexistentes; typecheck e build passaram. Os avisos Python de `fork` em processo com threads permanecem visíveis.

## Composição em andamento

A primeira execução separada sob systemd iniciou o supervisor V2, mas **não convergiu**: faltavam identidade do dispatcher e materiais de credenciais/configuração dos papéis. A identidade foi acrescentada na fixture, e o socket passou a escutar; credenciais incompletas ainda impediram o startup dos demais serviços. Uma observação temporária de supervisor ativo não é health operacional nem prova de contenção. A fixture integrada permanece em construção, aguardando materiais consistentes de uma única autoridade sintética antes de novo start.

## Limites para produção

O layout Python da instância AWS não foi observado. O resultado mantém `systemInterpreterLayoutVerified:false`, `authorityExternalVerified:false`, `servicesStarted:false`, `systemdVerified:false`, `productionReady:false` e `send:false` para o ensaio de seleção. A composição completa, autoridade externa, ingressos duráveis, consumidor SQS, contenção e recuperação continuam gates abertos.

Os [hashes e resultados finais](supervisor-python-alias-20261202-final.json) vinculam o incremento aos arquivos testados. Logs em `/tmp` são temporários.
