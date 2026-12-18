# E7 · Entrega do SHA aprovado ao host (18/12/2026)

Laboratório. Nada aqui foi criado na AWS. O documento SSM da seção 5 é só proposta.

## 1. Problema

Nenhum mecanismo levava o SHA aprovado pelo CI até o host, e no host só se conferiam os digests da release e da seleção. Não havia como dizer "este host roda o commit X".

## 2. Decisão de desenho

O carimbo vai **dentro de um artefato já medido**, não em campo novo do manifesto.

- Cada release recebe, como última linha de `app/intake-bootstrap.mjs`, o comentário `// POSTA_SOURCE_STAMP_V1 commit=<40 hex> tree=<40 hex>`. É inerte em tempo de execução.
- `release-manifest.json` já lista o sha256 desse artefato. O digest do manifesto nomeia o diretório da release (`sha256-<digest>`) e é o que a seleção do supervisor fixa. Logo o digest da release liga o SHA e a árvore.
- Alternativa descartada: campo `source` no manifesto. Exigiria mudar o `_strict_manifest` do launcher (`scripts/posta_intake_coordinator_openat.py`, medido pelo supervisor e fixado em `EXPECTED_LAUNCHER_SHA256`), o do empacotador e o de `posta_main_receipt_closed_pair_fixture.py`. Mudaria bytes medidos de todas as políticas, e o lote E3/E4 mexe no mesmo caminho. O carimbo no bootstrap não toca em nenhum verificador existente.
- Release sem carimbo continua válida para o launcher (comportamento das políticas antigas inalterado). Quem exige carimbo é o verificador do host e o passo de bundle.

## 3. Peças

| Arquivo | Papel |
|---|---|
| `scripts/posta_source_stamp.py` | Formata, extrai (estrito: um único carimbo, na última linha) e deriva o estado do git. Recusa árvore suja. |
| `scripts/package-intake-coordinator-release.py` | `build_candidate()` sempre carimba, a partir do git do próprio checkout; falha sem repositório limpo. `build_candidate_test_fixture(..., source_stamp=None)` carimba só se pedido. Os empacotadores de aplicação, diagnóstico, receptor e remetente herdam. |
| `scripts/posta_release_catalog.py` | Dados: as 5 releases da política 11, entrada, launcher, unit e caminhos do host. |
| `scripts/build-release-bundle.py` | Dado um commit: recusa árvore suja, clona o commit exato, confere limpeza, constrói as 5 releases com os empacotadores do próprio checkout (em produção a entrada é a do clone, nunca a staged no builder) e confere que cada carimbo é o commit. Recusa qualquer entrada do esbuild fora de arquivos rastreados do clone ou do `node_modules` fixado, exige `node_modules/.package-lock.json` compatível com o `package-lock.json` do commit e registra o sha256 dos arquivos de `node_modules` empacotados. Grava `bundle-manifest.json` (sem timestamps), copia o verificador para `tools/` e gera um tar determinístico (modos, uid, gid e mtime normalizados, independente de umask). |
| `scripts/verify-release-commits.py` | Somente leitura. No host (`--prefix`, `--owner-uid`) lê cada seleção e, no staging (`--bundle`), cada release. Imprime commit e árvore por release. Recusa commits diferentes entre releases, release sem carimbo, release de fixture, digest do bootstrap divergente, seleção apontando para outro diretório e `--expect-commit` diferente. Abre cada componente do caminho com `O_NOFOLLOW` e exige diretórios do dono esperado sem escrita de grupo/outros. Com `--bundle-manifest FILE --expect-bundle-manifest-sha256 DIGEST` compara o `manifestSha256` de cada release instalada com o manifesto aprovado pelo CI; sem isso o carimbo é só autodeclarado. Saída 0 só se tudo coincide. |

## 4. Limites assumidos

- `--mode production` do bundle chama o `build_candidate()` real e precisa rodar como o builder, em Linux, com as entradas fixas (`/var/lib/posta-*-release-build/inputs/…`) preparadas. A entrada empacotada é o arquivo do próprio clone; cada `input` do metafile tem de ser arquivo rastreado do commit ou estar no `node_modules` fixado, senão recusa. Só o binário `inputs/node` continua vindo do builder. Isso não foi exercitado (precisa de VM). O laboratório usou `--mode fixture` (releases `*_FIXTURE_V1`, recusadas pelo verificador do host por padrão).
- O `node_modules` vem de fora (`--node-modules`); o bundle exige `.package-lock.json` coerente (version, resolved, integrity) com o `package-lock.json` do commit e registra o sha256 de cada arquivo de `node_modules` empacotado (`nodeModulesInputs`). Risco aceito: o lock oculto é metadado do npm e os hashes são tirados após o esbuild; ambos ficam presos ao digest do manifesto aprovado.
- O carimbo prova de qual commit a release foi construída, não que o host só roda esse código: os launchers, units e módulos do supervisor são medidos por digest (e o bundle registra o digest de launchers e units por commit em `control`), mas o verificador do host ainda não compara esses arquivos.
- Pendências de catálogo, herdadas do E1/E2 e não resolvidas aqui: (a) o empacotador do remetente exige o runtime SES real e não constrói a entrada inerte da política 11; o instalador do remetente fixa launcher e unit não supervisionados; (b) a unit do coordenador das políticas 9 a 11 só é aceita pelo instalador com o marcador de fixture.

## 5. Documento SSM fixo (proposta, não criado)

Padrão de 15/12: documento versionado, hash conferido antes do uso, apagado depois.

Parâmetros (todos com `allowedPattern`): `ExpectedCommit` (`^[0-9a-f]{40}$`), `BundleSha256` (`^[0-9a-f]{64}$`), `BundleManifestSha256` (`^[0-9a-f]{64}$`), `BundleKey` (`^releases/bundles/[0-9a-f]{40}/[0-9a-f]{64}\.tar$`).

O que garante o quê (o IAM **não** fixa a versão do documento: o recurso do `ssm:SendCommand` é o ARN do documento por nome):

1. O nome do documento leva o hash curto do seu conteúdo (por exemplo `posta-e7-install-<8 hex>`), a versão é passada explicitamente em `--document-version`, e antes do envio confere-se o `Hash` (SHA-256) de `describe-document` contra o arquivo revisado. Depois do uso o documento é apagado e a política temporária removida, como em 15/12.
2. A autorização temporária concede `s3:GetObject` só na chave exata do bundle e `ssm:SendCommand` só para a instância e para o ARN desse documento. Pedro aprova a tupla de valores dos parâmetros antes do envio (o hash do documento não cobre parâmetros).
3. O documento recalcula o sha256 do tar contra `BundleSha256`. O verificador roda sobre o bundle extraído com `--expect-commit` e `--expect-bundle-manifest-sha256` antes de instalar, e de novo no host depois, comparando as releases instaladas com o manifesto aprovado.
4. O verificador é o de `tools/` dentro do próprio tar já conferido pelo hash, não o de `/opt/posta/app` (legado).

O SSM `aws:runShellScript` executa o primeiro comando como script; por isso o `bash` e o `pipefail` são pedidos com shebang na primeira linha (padrão de `infra/aws/install-command.json`).

```json
{
  "schemaVersion": "2.2",
  "description": "Posta E7: instalar bundle de releases do commit aprovado (nao inicia servicos)",
  "parameters": {
    "ExpectedCommit": {"type": "String", "allowedPattern": "^[0-9a-f]{40}$"},
    "BundleSha256": {"type": "String", "allowedPattern": "^[0-9a-f]{64}$"},
    "BundleManifestSha256": {"type": "String", "allowedPattern": "^[0-9a-f]{64}$"},
    "BundleKey": {"type": "String", "allowedPattern": "^releases/bundles/[0-9a-f]{40}/[0-9a-f]{64}\\.tar$"}
  },
  "mainSteps": [{
    "action": "aws:runShellScript",
    "name": "installApprovedBundle",
    "inputs": {"timeoutSeconds": "900", "runCommand": [
      "#!/bin/bash\nset -euo pipefail\numask 077\ntest \"$(systemctl is-active posta-coordinator-supervisor.service || true)\" != active\nS=/var/lib/posta-release-staging/{{ExpectedCommit}}\ninstall -d -m 0700 -o root -g root \"$S\"\naws s3 cp \"s3://posta-host-storagebucket-utonebke37ib/{{BundleKey}}\" \"$S/bundle.tar\" --region us-east-2 --only-show-errors\nprintf '%s  %s\\n' '{{BundleSha256}}' \"$S/bundle.tar\" | sha256sum -c -\ntar -xf \"$S/bundle.tar\" -C \"$S\" --no-same-owner --no-same-permissions --one-top-level=tree\nV=\"$S/tree/tools/scripts/verify-release-commits.py\"\npython3 -I -B \"$V\" --bundle \"$S/tree\" --expect-commit {{ExpectedCommit}} --expect-bundle-manifest-sha256 {{BundleManifestSha256}}\n# E7b (nao implementado): posicionar release, launcher e unit nos candidatos do builder e rodar os install-*-release.py em ordem\npython3 -I -B \"$V\" --expect-commit {{ExpectedCommit}} --bundle-manifest \"$S/tree/bundle-manifest.json\" --expect-bundle-manifest-sha256 {{BundleManifestSha256}}"
    ]}
  }]
}
```

Saída esperada: uma linha JSON com `commit`, `tree` e o digest de cada release. Nenhum segredo trafega. O documento não inicia, habilita nem reinicia unit; a janela de contenção e a política seguem os passos 3 a 5 do runbook.

## 6. Proposta de CI (arquivo à parte, não aplicado)

Job `release-bundle` na `main`, depois da validação: `npm ci`, `build-release-bundle.py --mode production --work-root` (diretório privado, nunca `/tmp`, porque os empacotadores recusam ancestral gravável por outros) e `upload-artifact` do tar e do resumo. **Destino escolhido: artefato do CI.** O CI não tem credencial AWS e não deve ter; a cópia para `releases/bundles/<commit>/<sha256>.tar` no S3 é passo do operador, sob autorização do Pedro, depois de conferir o digest do manifesto aprovado. Diff em `/private/tmp/claude-501/s/088039053704/scratchpad/e7/ci-release-bundle.diff`. O CI está parado pela cobrança do GitHub, então nada disso roda hoje.
