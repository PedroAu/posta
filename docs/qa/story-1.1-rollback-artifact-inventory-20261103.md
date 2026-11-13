# Story 1.1 — inventário local de artefatos anteriores

**Data:** 2026-11-03  
**Executor:** @devops  
**Escopo:** inspeção local somente leitura; nenhum pacote foi extraído, executado ou restaurado.

## Resultado

Existem **dois pacotes locais de fontes de releases anteriores**. Eles são candidatos reais para um ensaio isolado de compatibilidade, mas sua existência e integridade não comprovam contenção do processo antigo, compatibilidade com schema `0002`, recuperação funcional ou estado atual de produção.

| Release | Pacote | SHA-256 observado | Proveniência e verificação |
| --- | --- | --- | --- |
| `posta-queue-contacts-20261019-4aa26901` | [`source.tgz`](../../infra/aws/bundle/posta-queue-contacts-20261019-4aa26901/source.tgz) | `7c8d40f006b8d1ae1248e1d86dfa487adc700b4fc6b2b78ac3634695ff292fcd` | Hash coincide com o manifesto local; **28/28** arquivos listados no manifesto têm hash igual ao conteúdo no tar. O [resultado posterior](../evidence/publicacao-fila-contatos-20261019-resultado.json) registra publicação, mesmo hash do pacote e 28 fontes verificadas; [relato da publicação](../publicacao-fila-contatos-20261019.md) data a operação em 19/10. |
| `posta-first-campaign-20261021-ccea700c` | [`source.tgz`](../../infra/aws/bundle/posta-first-campaign-20261021-ccea700c/source.tgz) | `01a8bdf7de52941ef4ece46a8516846aee206d5767fc4c0d24bed62098b43409` | Hash coincide com [`manifest.json`](../../infra/aws/bundle/posta-first-campaign-20261021-ccea700c/manifest.json). O [registro histórico da execução](../evidence/production-deploy-20261021.json) registra `Success`, código 0 e verificação `source.tgz: OK` sob a identificação desta release. Não se comparou individualmente cada fonte deste pacote. |

Ambos contêm `server/app.mjs`, `server/db.mjs`, demais módulos do servidor, frontend, `package.json`, lockfile e Dockerfile; são **fontes**, não uma imagem local verificada pronta para executar. Foram listados com `tar -tzf`; os 28 hashes de 19/10 foram calculados sobre os bytes lidos diretamente do tar sem extração.

O manifesto preparado de 19/10 declara `published: false`; o resultado posterior de verificação declara `published: true`. São registros de etapas diferentes: a alegação histórica de publicação decorre do resultado posterior e do relato, não do campo do manifesto de preparação. Os registros de produção são datados e não constituem consulta ao ambiente atual.

## Áreas inspecionadas

- `infra/aws/bundle/`: busca local por pacotes e manifests, com verificação dos dois hashes acima.
- `.local-backups/aiox-bootstrap-20261025/pre/`: arquivos de bootstrap, README e manifests de pacote; não contém fonte anterior do servidor.
- Git local: `git rev-list --all --count` retornou `0`, HEAD em branch sem commit e nenhum remote; `git fsck --no-reflogs --unreachable` identificou árvores e blobs órfãos, mas nenhum commit anterior rastreável. Objetos órfãos não foram atribuídos a release sem evidência.
- Documentos de publicação, implantação e recuperação local: apontam inclusive imagem e pacote preservados no host histórico, mas host/AWS não foram consultados.
- Busca por nomes comuns de arquivos de release/backup no workspace, excluindo `node_modules`, framework, `.git`, `data` e `dist`.

## Próximo passo técnico

Selecionar explicitamente uma release para o teste. Verificar novamente o SHA-256 do tar e sua proveniência; montar uma cópia isolada e dados sintéticos, sem acesso a rede, provider ou base operacional; provar contenção do worker e de rotas mutáveis, leitura das entidades legadas no schema `0002`, preservação dos objetos de aprovação, integridade e restauração com manifesto. Falha de qualquer passo impede alegar rollback funcional aprovado. A identificação do pacote não autoriza publicação, envio ou acesso a produção.
