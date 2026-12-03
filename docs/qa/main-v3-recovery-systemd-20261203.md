# Recuperação V3 depois da primeira sucessão — 03/12/2026

**Resultado local: PASS. Produção e AWS não verificadas.** O ensaio usa Linux/systemd e Node22 em Docker com rede externa desabilitada, processos/descritores/credenciais de fixture reais e autoridade sintética persistente. Os dois endpoints dos clientes SDK administrativos são substituídos exclusivamente na cópia de build da fixture; o coordenador usa o mediador mTLS e sua autoridade compartilhada. Isso não comprova IAM nem chamadas AWS reais.

## Implementação

`POSTA_SUPERVISOR_V3_RECOVERY_V1` mantém fontes, fragments, interpreter e policy exatamente iguais ao manifesto normal selecionado. A diferença permitida consiste no protocolo e nos hashes `normalManifestSha256`, `selectionSha256` e `recoveryRequestSha256`. O caminho do pedido é fixo. O arquivo `normal-supervisor-manifest.json`, root:coordenador 0444 no diretório protegido da seleção, preserva os bytes normais; a seleção normal não muda. O supervisor verifica proprietário, modo, nlink, inode, conteúdo e vínculo ao manifesto, mantém o descritor do arquivo normal e repina os caminhos. V4/V5/V6 e o formato anterior de recovery permanecem distintos.

O publicador de recovery deriva o novo manifesto do arquivo normal validado, reconfere contenção e materiais, publica pedido antes do manifesto e preserva os arquivos anteriores. O publicador administrativo `select` passa a arquivar o manifesto normal antes da seleção final; sua suite completa de workflow ainda precisa ser reexecutada após essa alteração.

`auth-session` foi adicionada apenas à lista normal de operações Python; recuperação continua recusando-a. Nenhuma autorização de envio foi adicionada.

## Prova integrada positiva

O caminho real percorreu primeira sucessão administrativa, aplicação HTTP, reserva, commit de consentimento, confirmação remota com resposta perdida, contenção, publicação do pedido recovery, nova InvocationID e `reconcile-committed`. O loader V3 fez sua verificação remota atual. A recuperação encerrou com resultado `reconciled`, mantendo um registro de auditoria, uma época, o mesmo head, inode e `generation.dirty` original. Houve uma única reserva e uma única confirmação no total. A cadeia contém um claim operacional e um claim de recuperação. Aplicação e diagnóstico permaneceram excluídos da política recovery e terminaram sem processos ativos.

## Contraprova integrada

A fixture tentou iniciar aplicação **e diagnóstico** durante recovery. A sessão foi contida, não gerou resultado reconciled e não acrescentou chamadas à autoridade: 6 antes e 6 depois. Head, inode, dirty, auditoria e época permaneceram iguais; reserva e confirmação continuaram em uma ocorrência. A prova é da recusa desse conjunto de papéis inesperados, não de testes independentes de cada papel. Também não afirma que um número de descritor específico ficou inexistente: o caminho de domínio/diagnóstico foi excluído da composição de recuperação.

## Gates e evidências

- Publicação legacy/V3: 11/11, incluindo crash entre pedido e manifesto, retomada idempotente, delta alterada com arquivo normal válido, seleção antiga e troca de inode.
- Linux root com arquivos reais: 3/3, incluindo symlink, hardlink, grupo/owner/mode e diretório gravável recusados.
- Supervisor dirigido: 120 total, 119 aprovados e 1 skip do ambiente host.
- Auth scope: 12/12 no recorte incluído na suite do supervisor; concessão normal e recusa recovery.
- Systemd positivo e negativo: processos terminaram com exit 0; containers de fixture removidos.

[JSON com resultados completos, hashes das fontes e logs](main-v3-recovery-systemd-20261203.json). Os manifestos capturados em cada ensaio identificam os bytes realmente instalados. Os hashes de fontes deste relatório não substituem os hashes de pacotes distintos, especialmente durante trabalho paralelo de autenticação e compactação.

Ainda não foram demonstrados neste ensaio recovery de PREPARED sem confirmação remota, reentrada normal após head avançado, integração do fluxo de preparação não assinada com plano de migração, nem ativação/envio em AWS. A suite npm completa não foi repetida neste recorte; desenvolvimento conduz os gates globais após estabilizar as alterações paralelas. Requer revisão QA independente.
