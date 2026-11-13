# Story 1.1 — Smoke local da CLI de migrações na imagem

**Data:** 2026-11-03  
**Resultado:** PASS para o empacotamento e os cenários sintéticos descritos; não é gate de produção, deploy ou comprovação de recuperação operacional.

## Mudança e build

O estágio runtime do `Dockerfile` agora inclui `scripts/db-migrate.mjs` e `scripts/backup-sqlite.py`, além dos arquivos anteriormente incluídos. `server/` já contém o runner, catálogo de migrations e módulo de manutenção, e a dependência `dotenv` está nas dependências de produção. Python 3 já é instalado no estágio runtime.

O build local terminou com exit 0 usando a base fixada no Dockerfile, com contexto tar de lista explícita (`Dockerfile`, arquivos de pacote e build, `src/`, `server/` e os cinco scripts copiados). Não foram adicionados `.env`, `data/`, `.git` ou bundles. A imagem gerada é local, `posta-local-recovery-smoke-20261103:temporary`, `linux/arm64`, ID `sha256:476f811151364f08444ba2684067ab667dccf86c5ecbc450257264996cc6e779`. O build acessou registries de pacotes; o runtime de teste utilizou `--network none`. Nenhuma imagem foi publicada.

## Smoke dentro do contêiner

Usou-se `--network none`, filesystem raiz `--read-only`, `tmpfs` isolado em `/tmp`, usuário `node` da imagem e apenas variáveis sintéticas `SEND_ENABLED=false`, `TEST_SEND_ENABLED=false`. Foi criado um SQLite vazio sob o tmpfs, sem montar qualquer arquivo do host.

| Verificação | Resultado |
| --- | --- |
| `status` e `preflight` da CLI sobre arquivo explícito | PASS; banco válido e pronto no contexto sintético |
| `up` | PASS; aplicadas `0001` e `0002` |
| Backup pré-mutação e manifesto | PASS; SHA-256 do arquivo corresponde ao manifesto, integridade `ok`, arquivo com modo `0600` |
| Integridade do banco após `up` | PASS; `PRAGMA integrity_check=ok` |
| `down` de `0002` sem histórico | PASS; após ativar estado de manutenção sintético, retorna a `0001` |
| Conteúdo da imagem | PASS; scripts e Python 3.11.2 presentes; `.env`, `.env.example`, `.git` e `/app/data/posta.sqlite` ausentes |

O smoke não envolve worker, provedor, transmissão, banco legado ou fila em operação. A ativação de manutenção foi feita diretamente em fixture sintética para este teste e não constitui autenticação ou procedimento operacional de ativação. O `down` com histórico continua sujeito às regras de recusa existentes.

## Integridade dos arquivos avaliados

Os seis arquivos de runtime abaixo foram hasheados dentro da imagem e comparados com o workspace no momento da verificação; os hashes coincidiram. Qualquer edição posterior exige repetição do build e do smoke.

| Arquivo | SHA-256 |
| --- | --- |
| `Dockerfile` | `9776687af373968b1b6af75e5cb0548018f492587622c698ad4b9c71bb086eca` |
| `scripts/db-migrate.mjs` | `f714f117bf314f9a28388523749fe4f9889cfef59b0080c53640672b55054be2` |
| `scripts/backup-sqlite.py` | `f50f573779c753d8cd4fd37d3bf932e6b7820f43253101d2ec159d0ba911f4a5` |
| `server/migrations/runner.mjs` | `37562760303078c2fca6e3434974b226d0010790290d028e24927399a5ddc17d` |
| `server/migrations/0001-current-schema.mjs` | `0708ce94c1f7465d92bf16ee3642dd9e779a6df0b2fad492d4f03e4df7874c41` |
| `server/migrations/0002-campaign-approval.mjs` | `2088ec2df16c73d4b51ff7afed61efae82b8c90dec0f4debdada9f057c14084f` |
| `server/maintenance.mjs` | `133274a6e25c7de9bdbfae8a0aa3b233781dd37b20fef9c20d92109338455d7c` |
| `package-lock.json` | `f13b4c59ad0dd3e4dc106095e8aac92f50834c78c409f234c1df51faa43dc23b` |

## Limites e segurança

O resumo do build `npm ci` relatou 8 vulnerabilidades (7 moderadas, 1 alta); após `npm prune --omit=dev`, relatou 4 (3 moderadas, 1 alta). Não foi executado audit detalhado nem aplicada correção. O smoke não valida retenção de WAL com tráfego real, isolamento de processos não cooperantes, saída da manutenção, restauração em host publicado, segurança de produção ou entrega de email. A imagem de teste permanece local; não houve deploy, push, envio ou acesso à base operacional.
