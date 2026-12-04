# Pacote para decisão: diagnóstico P1 da origem MAIN

**Estado histórico na preparação:** este pacote aguardava autorização específica; `executionReady:false`, `migrationSourceEligible:false`. A aprovação de P0 não cobria P1. A autorização específica foi concedida e a [execução única de 04/12](source-p1-execution-20261204.md) terminou como diagnóstico, sem promover a fonte ou liberar envio.

O [preflight AWS somente leitura das 21:57 UTC](source-p1-readonly-preflight-20261203.md) confirmou role/conta, instância running/SSM Online, nove policies existentes e quota projetada de 9.546/10.240. `DescribeDocument` e `ListDocuments` retornaram `AccessDenied`; a ausência dos documentos ainda não foi comprovada. Essas observações serão repetidas antes da execução.

O [preflight renovado em 04/12](source-p1-readonly-preflight-20261204.md) confirmou novamente role, instância e quota projetada. `DescribeDocument` dos dois nomes segue negado; sua ausência continua não comprovada.

## Alvo e bytes exatos

- Conta `620444453976`, região `us-east-2`, instância `i-088289af2e249c75e`; perfil/role `rhcursos-email-deployer`.
- Duas políticas inline candidatas na role: `PostaSourceP1Publisher6b5e2e08` e `PostaSourceP1Runner6b5e2e08`, com os bytes de `infra/aws/candidates/source-p1/put-publisher.json` e `put-runner.json`. A primeira limita criar/ler os dois documentos abaixo; a segunda limita `SendCommand` aos dois documentos e à instância exata, e permite consultar o resultado SSM em Ohio. Elas somam 963 caracteres JSON compactados. A projeção histórica é 9.546/10.240; a quota atual precisa ser relida antes da aplicação.
- Documento `PostaSourceP1Snapshot-9bec6eb8e2263ff7`, versão `1`, conteúdo SHA-256 `9bec6eb8e2263ff77d00be9bbb438cd5143f8ca2e4e174a5a1e073e2699ceabd` (33.350 bytes).
- Documento condicional `PostaSourceP1Reconcile-fee1e6b326c8c423`, versão `1`, conteúdo SHA-256 `fee1e6b326c8c423ca35bb25f62f1df356c21e877126ebd46f51a7e74252576c` (33.313 bytes).
- Manifesto de origem dos hashes: `infra/aws/candidates/source-p1/manifest.json`. Os requests fixos são `snapshot.request.candidate.json` e `reconcile.request.candidate.json` no mesmo diretório. Sem parâmetros livres, `MaxConcurrency:1`, `MaxErrors:0`, uma instância e um plugin por documento.

## Efeito autorizado se aprovado

Após conferir identidade STS, instância/SSM, quota e políticas inline atuais, aplicar primeiro a política Publisher com bytes exatos. Com a permissão específica de `GetDocument`/`DescribeDocument`, verificar os dois nomes exatos; aceitar somente ausência inequívoca, sem depender de `ListDocuments` amplo. Presença ou leitura inconclusiva bloqueia a criação e deixa a Publisher aplicada para inventário/cleanup posterior. Então aplicar a política Runner e publicar os dois documentos com bytes exatos. Ler de volta proprietário, versão, estado e SHA de cada documento; qualquer divergência bloqueia. Gravar um intento local durável e executar **uma única** chamada `SendCommand` do documento Snapshot. Já dentro dessa execução, o script verifica runtime, filesystem, espaço livre, identidades e tamanhos físicos de DB/WAL/SHM antes de criar staging ou abrir o SQLite. O limite lógico da cópia é verificado durante o Backup API, depois de abrir a origem. Divergência falha fechada, mas IAM, documentos e SendCommand já terão ocorrido. O script lê `/opt/posta/data/posta.sqlite` por SQLite Backup API com WAL e cria uma cópia e uma restauração diagnóstica em `/var/lib/posta-source-proof/p1-main-20261203-906846c-r1/`, com permissões privadas. Não grava linhas no banco de origem; a abertura pode criar ou modificar sidecars e gerar I/O. Não para serviços, não implanta a aplicação e não envia emails.

Se o resultado do Snapshot se perder ou ficar incerto, primeiro reconciliar a invocação pelo ID ou listagem SSM, sem repetir Snapshot. Somente após comprovar término e ausência de processo em voo, executar **no máximo uma** chamada do documento Reconcile, se necessária, para ler os artefatos privados já criados e reconstruir um relatório sanitizado. Reconcile não abre o SQLite nem cria novos arquivos. Resultado não único, ausência de claim, timeout ou divergência permanece incerto e bloqueia reexecução.

O pacote limita DB/WAL a 16 MiB cada, SHM a 1 MiB, snapshot/restore lógico a 16 MiB, espaço livre mínimo a 1 GiB, prazo externo a 240 s e stdout a 20.000 bytes. O limite físico agregado não foi qualificado. O diagnóstico pode aumentar I/O/WAL/SHM durante a cópia e deixar staging parcial se houver falha. Nenhum cleanup está incluído; políticas, documentos e staging ficam para decisão separada.

## Gates de execução

1. Gates locais e revisão independente da integração aprovados; gerador `python3 scripts/build-source-p1-package.py` em modo check e hashes do manifesto conferidos.
2. Antes de `SendCommand`, conferir STS na conta e role previstas, instância exata online em SSM, quota IAM atual e ausência dos nomes das políticas candidatas; não remover políticas antigas. Depois de aplicar Publisher, confirmar ausência inequívoca dos dois documentos; `AccessDenied` ou leitura inconclusiva bloqueia.
3. Publicação/readback dos documentos exatamente iguais aos hashes acima; request com versão literal `1`, alvo, plugin e hash exatos; journal local criado antes de `SendCommand`; `AWS_MAX_ATTEMPTS=1`.
4. O Snapshot confere metadados e tamanhos físicos do host **dentro da única invocação**, antes de staging/abertura do SQLite; o limite lógico é conferido durante a cópia. Falha preserva o diagnóstico fechado e não autoriza nova chamada. Conferir saída e status terminal sem registrar dados pessoais no repositório. Divergência nas checagens AWS/readback anteriores bloqueia antes de `SendCommand`; divergência no host ou limite interno pode deixar intento/staging/sidecars e exige reconciliação, nunca ajuste silencioso dos bytes, escopo ou orçamento.

Arquitetura reavaliou o freeze `bc214a1`; QA independente aprovou o candidato local em Python 3.9.25/SQLite 3.40.0. Ver [revisão arquitetural](source-p1-rereview-20261203.md), [sincronização da fixture](source-p1-ready-sync-20261203.md) e [candidato detalhado](source-p1-candidate-20261203.md). Essas provas são sintéticas. Mesmo um P1 terminal e íntegro não comprova exclusão de escritores, frescor/ABA, backup externo, autoridade para migração ou prontidão de envio/agendamento.
