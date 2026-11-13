# Story 0.3 — rework de isolamento sintético

**Estado:** implementação parcial; gate arquitetural e QA independentes pendentes. A Story permanece `InProgress`.

O harness usa uma capacidade registrada de fixture na abertura e não entrega conexões SQLite brutas. Inspeções e falhas usam operações de teste nomeadas; os caminhos de fixture são expostos somente pelo helper explícito para testes de alias e privacidade. A identidade com conflito pendente recusa duplicata e replay, inclusive após reabertura; outra identidade pode continuar, mas o spool permanece não limpo. Isso é comportamento sintético proposto para revisão, não uma política aprovada para a Story 0.2.

O cleanup recusa apagar os caminhos de banco substituídos. A canonicalização do diretório temporário foi corrigida para que a registry e o cleanup coincidam no macOS com `/var` como alias de `/private/var`.

## Verificação dos bytes finais

Duas execuções simultâneas de contêineres independentes terminaram com exit 0: canários de raiz somente leitura, ausência de workspace/segredos/socket Docker, ausência de interface externa/rota e de processo paralelo no namespace passaram; em cada contêiner, os 16 testes da suíte sintética passaram sem skip.

Imagem local: `sha256:47a880e8137862c3683df3d878e76924ffd6bcef4e50a23c7fbbb30772004efa`.

```text
docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges --pids-limit 32 --tmpfs /tmp:rw,nosuid,nodev,noexec,size=32m,mode=1777 posta-spool-isolation:local-20261103
```

O contexto da imagem contém somente `tests/fixtures/spool-isolation.Dockerfile`, o helper, o canário e o arquivo de teste; não há bind mounts de workspace, credenciais, socket Docker ou banco operacional. O build foi local com `--network=none` e imagem base já em cache.

Os quatro gates `lint`, `typecheck`, `npm test` e `build` terminaram com exit 0 numa execução anterior. Depois dela, apenas o teste foi ampliado para provar que outra identidade continua operável e o canário passou a verificar explicitamente ausência de `/Users` e do socket Docker. Os gates completos **não foram repetidos após essas últimas alterações**; os dois contêineres acima validam os bytes finais do teste e canário.

| Arquivo | SHA-256 |
| --- | --- |
| `tests/helpers/synthetic-intake-spool.mjs` | `38c018f8c57a3563b75cd92a6af1e9711269675fd0c7693e8a71aed2b6b40aa6` |
| `tests/synthetic-intake-spool.test.mjs` | `57c7ee4cd294d0ce98483ad7dc42095594b29f191a57cd03f3dc1d0a86e156e7` |
| `tests/helpers/spool-isolation-canary.mjs` | `8d954719f13f6f985c7250dd97209057615c7efdf7f161c08721845e0e2d4bc0` |
| `tests/fixtures/spool-isolation.Dockerfile` | `b7dc607de293a849923294e90871932ad1802061036e543ed69ddedb01dc71b4` |

## Limites

O namespace e tmpfs são isolados **por execução da suíte**, não por fixture individual; testes que verificam alias entre duas fixtures controladas rodam no mesmo processo. Host, daemon Docker, imagem e o próprio código de teste são confiáveis. `lstat` não prova o inode aberto pelo SQLite nem elimina a janela de substituição por código hostil dentro do namespace. Não há teste de crash físico, receptor, ACK HTTP, privacidade ou durabilidade operacionais. A recomendação arquitetural de gate por fixture exige avaliação independente; não se declara esse gate aprovado.
