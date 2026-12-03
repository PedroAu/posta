# Supervisor V2: startup e ambiente systemd — 02/12/2026

Stories 1.1 e 0.2, sprint crítico com envio fechado. Continuação do [vínculo da release](supervisor-v2-release-binding-20261202.md). Nenhuma implantação AWS foi realizada.

## Impedimentos corrigidos

1. Durante a janela inicial, o perfil tentava validar todo coordenador como Python, mesmo depois do `exec` para Node. Esse caminho nunca devolvia uma identidade convergida. Agora somente o argv do launcher autenticado na policy seleciona a validação de startup; após o `exec`, são exigidas as validações completas do Node e dos dois helpers. Falhas não têm fallback permissivo.
2. A policy exigia UID e GID numericamente iguais. Essa igualdade não representa identidade no sistema operacional. Agora ambos permanecem obrigatórios e positivos, e o par efetivo continua conferido nos processos. Uma fixture Linux com usuários e grupos de números diferentes confirmou geração e leitura da policy.
3. O systemd real serializou `RestrictAddressFamilies` como `AF_INET AF_INET6 AF_UNIX`, enquanto o perfil esperava outra ordem. Somente essa allowlist é comparada como conjunto exato: famílias ausentes, extras, duplicadas ou negadas são recusadas. As demais propriedades mantêm comparação literal.

## Provas e limites

- `probe-private-systemd.sh` inicia PID1 systemd em contêiner descartável, com namespace cgroup privado e remount gravável somente desse namespace. Não usa `--privileged`, PID/network do host ou bind do cgroup do host. Usa `CAP_SYS_ADMIN` e seccomp desabilitado dentro do contêiner; isso é uma configuração de ensaio, não configuração recomendada para a aplicação.
- Um serviço transitório sintético foi iniciado com `DynamicUser=yes`, `PrivateNetwork=yes`, `ProtectSystem=strict` e `PrivateTmp=yes`; MainPID, cgroup e propriedades foram observados antes da parada.
- As 13 units candidatas foram carregadas no manager. As propriedades de sandbox dos quatro papéis V2 coincidiram com o perfil após a correção da ordem de famílias. Os serviços Posta permaneceram **inativos**, com MainPID zero; a prova não cobre suas credenciais, processos, autoridade ou contenção.
- A regressão do perfil percorre o agregador real de validação com três processos simulados e um verifier explícito. Confere as chamadas main/authority/witness e recusa falhas separadas. Isso complementa, mas não substitui, a observação simultânea dos processos reais sob systemd.

O primeiro probe sem remount falhou porque o mount cgroup era somente leitura. O superblock já permitia escrita; o remount no namespace privado resolveu o impedimento sem abrir o cgroup do host. A causa e a resolução foram observadas localmente, não presumidas.

## Produtor e instalador reais, em ambiente sintético

`test:linux:supervisor-v2-selected-release` passou pelo `build_candidate()` e pelo `install()` produtivos, sem substituir funções, seletores ou protocolos. O builder Linux usou identidade própria, capacidades zeradas e `NoNewPrivs`; o instalador root publicou a seleção. A policy/manifest V2 foi gerada sobre os arquivos instalados, e `capture_chain()` e `ReleaseVerifier._refresh_release()` aceitaram a mesma release `sha256-ce44b507b26135fd6dae7238848cc13613b7172ed8db45bea540755f38658f4a`.

**Limite necessário:** a identidade do builder e a trust store do Node são sintéticas. Dentro do contêiner, a fixture precisou substituir o alias `/usr/bin/python3` por uma cópia regular dos mesmos bytes: o instalador atual recusa o symlink padrão do Debian. A captura executou em um novo processo desse inode. Isso não prova compatibilidade com o layout do servidor e não autoriza substituir o Python do sistema operacional em produção. A [revisão arquitetural](../architecture/decisions/ADR-018-autoridade-externa-frescor.md) escolheu preservar o alias do SO e validar seu alvo por descritor e pelo executável kernel, sem alterar a leitura genérica de artefatos. Essa compatibilidade ainda deve ser implementada e provada antes do corte; `systemInterpreterLayoutVerified:false` e `interpreterAliasMaterializedInFixture:true` constam da evidência.

A preparação baixa esbuild Linux 0.28.2, conferindo versão/integridade SHA-512 contra `package-lock.json`. O runtime Node 22.23.5 é extraído de imagem local identificada. A construção, instalação e seleção acontecem depois em contêiner sem rede, com workspace somente leitura. São registrados hashes e IDs das imagens, e a remoção dos contêineres é verificada. Não há serviço Posta iniciado, autoridade externa ou AWS nesse ensaio.

## Pendências

Continuam necessários o provisionamento e a execução simultânea da composição completa, os ingressos duráveis, a integração do consumidor e as provas de contenção e recuperação. O teste de STS do perfil `rhcursos-email-deployer` retornou sessão expirada nesta rodada; não houve inventário atual da AWS. O acesso só será necessário para as verificações externas, e não bloqueia a implementação local.

## Gates finais

- Node 22.23.5: 1.709 testes, 1.691 PASS, 18 skips, zero falhas.
- Python 3.14.6: 520 testes, 513 PASS, sete skips, zero falhas. Avisos de depreciação de `fork` em processo com threads continuam visíveis.
- Lint: PASS com quatro informações preexistentes; typecheck e build: PASS.
- Perfil V2: 13 testes dirigidos PASS, incluindo composição do verificador e contraprovas da allowlist.
- Integridade root Linux, identidade UID/GID distinta, systemd privado/propriedades efetivas e seleção pelo produtor/instalador reais: PASS nos escopos acima.

[Hashes e resultados finais](supervisor-v2-startup-systemd-20261202-final.json) vinculam a evidência aos arquivos. Os logs em `/tmp` são temporários. Produção, ACK, exclusão de mensagens e envio continuam fechados.
