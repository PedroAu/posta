# QA independente — diagnóstico SES e FD8

Data: 2026-12-02. Revisão dos bytes abaixo; nenhuma alteração de produção por QA.

## Parecer do recorte

Sem achado de produção confirmado neste recorte. Configuração exige campos exatos e vínculo a instalação, geração, época, tenant, remetente, região e conta. Material de systemd verifica proprietário, modo, número de links, tamanho, identidade antes/depois e hash da configuração. Apenas o papel diagnóstico carrega credenciais temporárias; a fábrica recusa credencial permanente, expirada e transporte externo. STS deve retornar conta e sessão do papel configurado antes dos quatro reads fixos.

FD8 usa operação fixa, sequência, nonce, framing canônico e binding completo. Observações são marcadas privadamente; clones, canais fechados e observações anteriores a novo refresh não autorizam trabalho. Erros do SDK são convertidos em diagnóstico indisponível; saída contém somente binding, timestamp, prontidão e quota. Entry registra apenas prontidão/motivo.

Launcher fixa release, unit e helpers, conserva somente descritores previstos e recompõe ambiente. Peer confere identidades Unix e systemd e pin do diretório. Node permite importar child_process por dependência do SDK, mas não concede execução de subprocesso. Esse ponto foi testado com o loader e bootstrap reais.

## Evidências dirigidas

- 15/15 Node: engine, canal, relógio do diagnóstico e duas contraprovas independentes (concorrência/observação antiga e isolamento de role/erros secretos).
- 6/6 Python: pacote, metadata, instalação idempotente e pins de unit/launcher.
- 3/3 peer em Linux. Execução anterior do mesmo arquivo no macOS teve erro de harness porque `os.getresuid` não existe; Linux foi a evidência aplicável.
- 4/4 testes adversariais, 10 processos Node 22.23.5 no container sem rede: sete APIs de subprocesso recusadas com ERR_ACCESS_DENIED; módulos module/sqlite/workers e aliases nativos inacessíveis; namespace ESM de node:process também não recupera métodos ocultos; filesystem fora da lista negado.
- Imagem local Node: `sha256:7c400d78797d8cbe3f6bb21d2227b86af4cd24b0014cc9f62ff989cc16de988e`. Montagem do repo somente leitura, network none, limite 32 PIDs.
- Biome lint do novo teste JS: PASS.

A primeira versão do teste de subprocesso usava o alias não permitido `child_process` e falhou na resolução; corrigido o harness para `node:child_process`, efetivamente presente na lista do diagnóstico, e as sete APIs passaram na verificação de permissão.

## Limites e trabalho pendente

Este parecer não comprova IAM aplicado, credenciais AWS reais, consulta SES real, envio, prontidão de produção ou agenda automática. A policy é somente um candidato revisável. O teste de filesystem não monta o diretório real de credenciais systemd; ele demonstra que a lista do Node não é ampliada pelos imports do SDK.

Infra iniciou integração V6 separada: execução com SDK real em network none deve permanecer indisponível; eventual cenário positivo com fábrica substituída é prova sintética distinta. Não foi executado um segundo ensaio integrado por QA. Perfil V6, binding do main e modo FD6 foram lidos, mas estão em integração e requerem hashes/artefato finais. Relógio do kernel, materialização e AC9 permanecem pendentes. Gates completos ficam a cargo da composição final, sem repetição da suíte total neste recorte.

## SHA-256

```text
757a8234ff436230360bdbd0db6910a403808371eab76b63211f491eba37cf85  scripts/package-provider-diagnostics-release.py
0674f95af828b811898992a1fbe7576c946c8c03e4a9fb02f329415f540b6980  scripts/install-provider-diagnostics-release.py
368c2ee91d08f8fbea7b2ba317939a692f646592dc852401889607041f1ed30b  scripts/posta-provider-diagnostics-openat.py
545cd3ca625a8bf418ba4629cf10bc8e0caad5a10258ba657d6a9b70228177af  scripts/posta_provider_diagnostics_peer.py
942f47e424e2b553733646bf672aa5364d15a6fcd4332a6e0d2be34c21cf28dd  infra/aws/candidates/paired/posta-provider-diagnostics.service
042a6f18980b5dbd883725d5a84d99c6d9feb2e0f0383f7519c04413652a0e0d  server/intake/operational-provider-diagnostics-material.mjs
e455328f1a1d138dbd844c5ccb8f7896b77e9615730bbd9e93ed7fce8271e63b  server/intake/provider-diagnostics-contract.mjs
6e9bb5a513872fb3bf4afe17847143d15ed9dc9e7e10d4f0da3bbcc543698715  server/intake/operational-provider-diagnostics-channel.mjs
97567f22dc6a7e8ed9a8d77ff9b006b822123ed31df512a4045e7de736bf5787  server/operational-provider-diagnostics.mjs
e48b466df5c516e330a76053959124cf09eda9d26e8a10c5aed8aaf6cf28d2e6  server/operational-provider-diagnostics-engine.mjs
89fa5fbefc5c3b912ad8308bdd5a1c1758643a07a314362ffec2407ef8480eed  scripts/provider-diagnostics-policy.mjs
bf899de719646227dcccae54a346e56fa684f219a265833a11f3d5c750d83db3  tests/qa_provider_diagnostics_runtime_test.py
84167f33e7490664d44bdb80061b67c65e702a01acb7e3823393e7a5db00f45c  tests/qa-provider-diagnostics-channel.test.mjs
```
