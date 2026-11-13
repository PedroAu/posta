# Prontidão para bootstrap AIOX local — 25/10/2026

## Resultado

O Posta já possui `@aiox-squads/core` 5.4.1 em `devDependencies`, porém não possui `.aiox-core/`, `.aiox/` ou `.git` na raiz. As stories estão completas para planejamento local, mas permanecem `Draft` porque o workflow formal exige configuração AIOX carregável antes da validação e da promoção de status.

Este registro é somente uma análise de prontidão. Nenhuma instalação, inicialização Git, configuração de IDE, publicação, deploy ou integração externa foi executada.

## Evidência verificada

- `./node_modules/.bin/aiox --help` identifica a versão 5.4.1 já instalada no projeto.
- `./node_modules/.bin/aiox install --help` oferece instalação brownfield com `--merge` e simulação com `--dry-run`.
- `./node_modules/.bin/aiox install --ci --dry-run --yes --merge` encerrou com código 0 e não criou `.aiox-core`, `.aiox`, `.git` nem `.aiox-installation-config.yaml`.
- O framework embarcado em `node_modules/@aiox-squads/core/.aiox-core` ocupa aproximadamente 15 MiB e contém 1.216 arquivos; uma instalação completa é uma mudança material do workspace.
- `environment-bootstrap.md` exige GitHub CLI autenticado e repositório criado no GitHub. Portanto, esse workflow amplo não é adequado sem autorização específica para integração remota.

## Alternativa local proposta

Se houver autorização humana específica, o bootstrap deve ser executado como mudança brownfield controlada:

1. registrar inventário e hashes dos arquivos de configuração que o instalador possa mesclar;
2. instalar o AIOX no projeto em modo brownfield, limitado ao IDE Codex;
3. revisar cada arquivo criado ou mesclado e provar que código da aplicação, dados e gates não foram alterados;
4. adaptar `core-config.yaml` aos caminhos reais do PRD, arquitetura e stories do Posta;
5. manter GitHub, deploy, PM remoto e CodeRabbit desativados enquanto não houver autorização/configuração própria;
6. inicializar apenas Git local, sem remoto, push, commit ou publicação automática;
7. executar validação/doctor do AIOX e revalidar a Story 0.1 pelo Product Owner;
8. resolver explicitamente a divergência entre `Approved` no template v2 e `Ready` no workflow de validação antes de qualquer handoff ao executor.

## Gates preservados

O bootstrap local não autoriza:

- criar repositório ou issue em GitHub;
- conectar ClickUp ou outra ferramenta de PM;
- habilitar CodeRabbit ou enviar código a serviço externo;
- modificar `data/posta.sqlite`;
- alterar `SEND_ENABLED` ou `TEST_SEND_ENABLED`;
- chamar provedor, executar teste externo, enviar campanha, publicar ou fazer deploy.

## Próxima decisão humana

A instalação AIOX brownfield e a inicialização de Git exclusivamente local foram autorizadas e executadas em 25/10/2026. Consulte o [relatório do bootstrap local](aiox-bootstrap-local-20261025.md). As stories continuam `Draft` até nova validação e promoção pelo Product Owner; nenhum agente de desenvolvimento deve iniciar implementação antes desse gate.
