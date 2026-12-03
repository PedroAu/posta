# Primeira sucessão V3 autenticada — 02/12/2026

**PASS local integrado**, sem AWS ou envio real. [Resultados/hashes](main-v3-succession-preauthorization-20261202.json) distinguem a composição completa, ensaios de peer e limites.

O supervisor AF_UNIX inicia uma unidade administrativa one-shot fora da slice e desafia nonce/boot/InvocationID/tip/seleção/anchor/manifest/head. Ambos peers conferem SO_PEERCRED e SCM_CREDENTIALS por frame, PID/starttime/pidfd, cgroup, unit/InvocationID, cmdline e interpreter/script/fragment pinados. A unidade carrega o pacote administrativo pinado, executa somente observe-current em filho Node e espera ACK; filho termina antes da resposta. O supervisor revalida contenção/material/tip, consome claim exclusiva, confirma ACK com peer vivo e encerra unidade antes READY. Perda de resposta mantém claim/dirty e fecha. Pins de material e cadeia persistem durante scopes. Nenhum scope normal é aberto pelo arquivo de seleção sozinho.

A variante explícita `POSTA_SUPERVISOR_V3_SUCCESSION_V1`, aprovada pela arquitetura na ADR-018, mantém listas legacy V4/V5/V6/recovery intactas e adiciona somente helper/entry/admin-release e fragment fixos. Ela evita fontes opcionais ou quebra dos manifests antigos. Manifest não contém hash da seleção, eliminando ciclo. V3 normal com manifest legado é recusado. Primeira claim exige gênese exata; head avançado não é tratado como gênese.

## Provas

- **Composição completa systemd/Node22, cgroup privado e network none:** SDK STS1, DescribeTable2 e TransactGet6itens1 leem estado sintético vivo compartilhado com o mediador mTLS. Uma claim SUCCESSION exata, dirty SHA preservado e helper encerrado success/PID0. Loader operacional repete prova live; consentimento HTTP200, retry200 idêntico e GET200, reserve1/confirm1, head1/version44. Saúde25s, maior intervalo watchdog2,195658s para limite3s. Shutdown contém papéis e preserva dirty.
- **Contraprova integrada ARN divergente:** STS1, Describe0/Get0, zero claims, head remoto0/version42, dirty intacto, todos PIDs dos papéis zero. Não chegou a reserva/confirm.
- **Peer systemd isolado:** helper produtivo e unit admin candidata reais, entradas de teste adaptadas com autoridade/claim sintéticas. Positivo, nonce alterado recusado e root PID fora da unit recusado. Não confundir esse ensaio menor com a composição completa acima.
- **9/9 pacote/worker/workflow:** inclui material de seleção e claim real de ledger nos caminhos fixos, replay recusado e troca de inode da seleção revoga o pin. Contenção/autoridade são seams nesse teste separado.
- **8/8 Linux root de protocolo/SCM/pidfd/bootstrap**, com metadados systemd simulados; child root diferente não pode escrever resposta no socket, timeout/drift recusados e ordem observe→claim→ACK verificada.
- **Python integral664 testes:605PASS/59skip/zero falhas**, 104,404s. Dois testes de grupos FD7/FD8 foram corrigidos para mock explícito de syscalls inexistentes no macOS (`create=True`); produção não foi alterada. Lint/typecheck PASS; npm geral coordenado com dev.

## Patch do laboratório e limites

O cliente Python, bootstrap, helper, ledger, launcher e coordenador na composição completa usam bytes produtivos. O bundle administrativo do laboratório substitui exclusivamente `new DynamoDBClient(options)` e `new STSClient(options)` por endpoints fixos127.0.0.1:4055/4056. Os SDKs reais continuam a serializar pedidos; servidor de teste admite só STS GetCallerIdentity, DescribeTable e TransactGet de seis itens e compartilha estado vivo do mediador. Não usa snapshot histórico como prova atual. Pacote e patch estão identificados no resultado. Isso não prova IAM agregado, conectividade AWS ou comportamento de serviços AWS reais.

A seleção e materiais da composição foram provisionados pelo fixture, não pela CLI prepare/select nessa execução; a CLI tem ensaio separado de pacote/crash/CAS. O schema usado é o caminho strict V1→V2 já qualificado. A preparação unsigned com plano0011–0013 antes de assinatura ainda não foi integrada ao publisher.

Recovery V3 após claim/commits exige variante própria com cópia imutável do manifest normal selecionado e delta recovery exata: arquitetura aprovou o contrato, implementação é próxima etapa. Não reler SHA do manifest normal como se fosse o recovery corrente. Reentrada normal após cabeça avançada permanece recusada até fluxo causal próprio. Nenhuma seleção ou resposta deste relatório autoriza envio.

O runner recebeu depois do positivo um gate explícito de claim/read e a contraprova ARN; hashes do manifest efetivamente executado estão dentro de `positive.supervisorManifest`, evitando atribuir bytes posteriores à execução anterior.
