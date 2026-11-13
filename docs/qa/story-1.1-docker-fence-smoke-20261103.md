# Story 1.1 — Smoke local da imagem e fencing

**Data:** 2026-11-03  
**Escopo:** build de imagem local e testes sintéticos; não é deploy nem aprovação operacional.  
**Resultado:** PASS para empacotamento e smoke restrito do fencing; limitações abaixo.

## Build

- Docker Engine: `29.5.3`; plataforma construída `linux/arm64`.
- Imagem base conforme Dockerfile: `node:22-bookworm-slim@sha256:c3de60bf2f9dd0ac6370e6117950ff62d6e339527e7472301c9c78a017978392`.
- Tag exclusivamente local: `posta-local-fence-smoke-20261103-verify:temporary`.
- Identidade da imagem produzida: `sha256:415a48f817786eb390c0e809153d20f137ceb62b85d28051be805162b0c7728a`.
- `docker build`: exit 0; `npm ci`, compilação, `npm prune --omit=dev`, instalação de Python e cópia do helper concluíram. A build usou um contexto temporário contendo fontes necessárias, sem `.env`, banco ou dados operacionais. Foram acessados apenas registros de pacotes/imagens durante o build; os testes de runtime usaram `--network none`.
- `npm ci` relatou 8 vulnerabilidades (7 moderadas, 1 alta) no conjunto instalado; após `npm prune --omit=dev`, o resumo relatou 4 (3 moderadas, 1 alta). Não foram feitas correções nem audit detalhado; os números não devem ser atribuídos a pacotes específicos sem revisão.

## Cenários executados

Todos os contêineres usaram sistema raiz somente leitura, `/tmp` temporário, `--network none`, dados SQLite sintéticos e gates de envio `false` quando o servidor foi iniciado. Nenhum volume de usuário ou arquivo de ambiente foi montado.

| Cenário | Resultado |
| --- | --- |
| `/usr/bin/python3 --version` na imagem | PASS — Python 3.11.2, exit 0 |
| Helper com lock compartilhado e tentativa de lock exclusivo simultâneo | PASS — exclusivo recusado; após liberação, exclusivo adquirido; exit 0 |
| Servidor com `POSTA_FENCE_REQUIRED=true` e diretório privado | PASS — inicializou com banco temporário e endpoint de saúde local respondeu HTTP 200; exit 0 |
| Servidor sem fencing configurado | PASS — inicializou com banco temporário e endpoint de saúde local respondeu HTTP 200; exit 0 |
| Fencing obrigatório sem diretório configurado | PASS do teste negativo — processo recusou inicialização com `Fencing obrigatório sem diretório configurado`, exit 1 |

## Proveniência dos arquivos

Os hashes do contexto temporário coincidiam com o workspace após o build para estes arquivos. Outros arquivos do contexto podem ser alterados depois e precisam de nova validação para qualquer entrega futura.

| Arquivo | SHA-256 |
| --- | --- |
| `Dockerfile` | `5a94bc872aec3ac9b6b9e0a67a038347acd31c92fd5dc3a89084c89f63eff3ee` |
| `server/index.mjs` | `e146a279b1858ea8be539bd0926a0fd5c68fe0b8b79507942c89cfe8839fcc1e` |
| `server/maintenance-fence.mjs` | `1530e03f3ce2f1294488b559807acce5c286fb6ca615299ded3d2944410f108d` |
| `scripts/maintenance-fence-lock.py` | `716c87b6f3db817e40c938952fbe4112c5199a89182b6f25da631a9e52c22d37` |
| `package-lock.json` | `f13b4c59ad0dd3e4dc106095e8aac92f50834c78c409f234c1df51faa43dc23b` |

## Limites

- A resposta de saúde não comprova provedor, entregabilidade, migração ou recuperação operacional. Não houve transmissão, deploy, push ou alteração da base operacional.
- Fencing segue cooperante e opt-in; este teste não comprova bloqueio de versões antigas, escritores diretos, outros hosts ou substituição posterior do arquivo/diretório de lock.
- A imagem runtime copia apenas os três scripts explicitados no Dockerfile. Em particular, a CLI de migração e `scripts/backup-sqlite.py` não estão presentes: este smoke não valida migração ou recuperação pela imagem. Avaliar seu empacotamento separadamente antes de exigir esse fluxo no contêiner.
- A imagem de teste e o contexto temporário permanecem disponíveis localmente; não houve remoção de imagens preexistentes.
