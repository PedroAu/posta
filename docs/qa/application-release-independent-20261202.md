# Revisão independente do pacote da aplicação

02/12/2026. Recorte da entrada operacional FD7 da Story 1.1.

## Achado corrigido

O empacotador inicial aceitava três entradas de teste: import estático de `node:module` seguido de `createRequire`, import dinâmico por variável que não aparecia no metafile e referência ao `applicationBaseRequire` do banner. Isso contornava a política declarada do wrapper. Não foi demonstrado acesso a banco produtivo ou escape do isolamento do sistema operacional.

A correção moveu o require nativo para um módulo virtual separado, exportando somente a função com allowlist. O loader resolve `node:module` exclusivamente quando o importador é esse módulo virtual; o entrypoint não recebe a capacidade bruta. Metadata rejeita import estático de module e dynamic-import informado pelo esbuild. O import dinâmico por variável pode não aparecer no metafile, mas é recusado pelo loader em execução.

## Evidência independente

Seis testes existentes do empacotador passaram, incluindo bundle Express real, fonte staged, instalador idempotente, pins de launcher/unit e importação recusada. Os testes locais desse arquivo usam o Node disponível no host; a versão 22 foi verificada separadamente.

O novo `tests/qa_application_runtime_policy_test.py` passou em três testes, com dez subprocessos Node reais, na imagem `node:22.23.5-bookworm` (`sha256:7c400d78797d8cbe3f6bb21d2227b86af4cd24b0014cc9f62ff989cc16de988e`), rede desativada e workspace somente para leitura. O teste verifica Node 22 antes de executar e aplica loader, bootstrap e flags de permissão reais:

- Imports dinâmicos e require recusam module, SQLite, child_process, worker_threads e URL data.
- Os aliases brutos do banner antigo não existem; getBuiltinModule, binding, _linkedBinding e dlopen permanecem indisponíveis.
- `fs.readFileSync('/etc/passwd')` falha com `ERR_ACCESS_DENIED`; o builtin HTTP necessário permanece disponível.

Não se criou banco real nem processo filho a partir do entrypoint de teste. Uma tentativa anterior na imagem genérica da fixture pulou por não conter Node 22 e não integra a evidência de aprovação.

## Revisão estática e limites

O launcher verifica credenciais, release, unit, intérprete e helpers antes de exec, fecha descritores não listados e passa FD7 e os artefatos de runtime. A unit usa identidade própria e máscara dos diretórios de banco. O helper autentica UID/GID/MainPID/InvocationID e conserva pidfd durante o handshake; o supervisor deve continuar verificando a identidade após exec. As verificações de empacotamento não substituem o ensaio de autenticação e lifecycle entre processos.

`_validate_node22_runtime` reutiliza versão/trust root, sintaxe, execução com FDs fechados e comparação posterior de bytes. O marcador do loader com saída esperada de erro no probe demonstra carregamento restrito; não demonstra que o HTTP iniciou. O aceite HTTP/systemd deve usar release reconstruída depois da correção.

Parecer favorável ao pacote corrigido neste recorte. Não constitui prova de isolamento contra código privilegiado arbitrário, envio real ou prontidão produtiva. Role V5 e FD7 integrado continuam sujeitos à revisão da composição.

## Revisão da composição final app4

A evidência `operational-domain-application-systemd-20261202.json` foi lida independentemente após app4. Todos os hashes de fontes registrados conferiram com os arquivos locais. O empacotador corrigido gerou a release da aplicação `6fd229694b795d66392e9852932f76d697d6dade9a9a6eb967ecb40ce27cdaa0`.

Os resultados conferidos incluem entrypoints sem adaptação, POST/retry/GET com o mesmo resultado, conflito 409, sessões ausente/inválida 401 e origem indevida 403. Main e autoridade permanecem na posição 1/versão 44 com auditoria e época únicas, uma reserva e uma confirmação. SIGTERM na aplicação deixou todos os MainPIDs da geração em zero, preservando dirty. O maior intervalo observado do watchdog foi 2,082825 segundos em 25 segundos de ensaio; isso não estabelece limite universal.

Foi revisada a seleção protegida V5 e o verificador separado da aplicação: política exige o papel adicional; o verificador confere release, UID/GID, artefatos nos FDs 19–22, executável, argv e FD7 socket; o perfil fixa PID/starttime/InvocationID da aplicação. O coordenador conserva os três processos previstos e acrescenta FD7 somente quando o perfil da aplicação está habilitado.

Parecer favorável à evidência de ingresso HTTP normal por FD7 nesta composição local. Ela não cobre toda a matriz adversarial de peers impostores e mortes durante commit, login/logout migrados ou recuperação V5 integrada. A recuperação V4 e seu entry temporário têm evidência distinta. Agendamento, envio SES e implantação continuam fora deste aceite.

```text
b8a79ff1838881f21f31484a3bf3c767a9bff4944c939f9e4724944a833178b5  scripts/package-operational-application-release.py
ff3a05f7f6fae48e526d6feb1161f1a492ce91e44856cd03a805b356e56cd6af  scripts/posta-operational-application-openat.py
9b47a24ae721f4ffcf91817b5003a55ed42257338439a39d863bb7a0430a454c  scripts/install-operational-application-release.py
63def031a93d5d7e504f6947291f52fd8f47a0a567cffbc12671155d55031328  scripts/posta_operational_domain_peer.py
7773d0905f87fd6ce4c936d1513f9717d6d09ae451a6d69e3a0628293811fcbc  infra/aws/candidates/paired/posta-application.service
0d916e7b28be15f1f7fe81cc8f32f7515b04467b212ffaff91d686cf91e9f14d  tests/qa_application_runtime_policy_test.py
```
