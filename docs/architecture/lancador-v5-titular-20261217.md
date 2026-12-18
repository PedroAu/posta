# Lançador de produção do perfil V5 do titular (Story 1.1, após o lote AK)

Autora: Aria (@architect). Data: 17/12/2026. Base: HEAD 1cdb573. Documento de decisão; nenhuma ativação.

## 0. Estado verificado

- `select_owner_negotiation` existe em `scripts/posta_supervisor_owner_launcher.py`. V5 exige canal com `fileno` e `limit_path`, e chama `OwnerRevisionWriteNegotiation.for_http_login(..., v5_only=True)`. V4 recusa canal e caminho.
- Só o helper de ensaio chama o seletor: `tests/helpers/owner-revision-restart.py` (linhas ~131-136). O runtime empacotado `tests/linux/run-owner-revision-runtime.py` roda `tests/owner-revision-restart.test.mjs --local-fd6 --packaged-owner`, sem cenário V5.
- Nenhuma unit instancia o par: `grep` de `OwnerRevisionWriteNegotiation|for_http_login` fora de `tests/` só acha o próprio seletor. `docs/stories/1.1.story.md` (Lote AK) registra o mesmo.
- Os módulos `posta_supervisor_owner_*` e `posta_owner_login_limiter.py` não constam de `SOURCES` em `scripts/posta-supervisor-operational-v2.py`; portanto não são fixados por digest em nenhuma política (6 a 9).
- A âncora V5 (`POSTA_INTAKE_MAIN_ANCHOR_V5`, campo `sessionProfile`) está em `server/intake/owner-session-profile.mjs`. A seleção carrega `anchorSha256`, conferido contra `sha256(encode(anchor))` em `server/intake/owner-revision-history.mjs:167`.

## 1. Quem lança o perfil V5

**Recomendação: componente novo e mínimo dentro do supervisor, não unit nova nem papel existente.** Opções:

| Opção | Prós | Contras |
|---|---|---|
| A. Estender o servidor de escopo (`scripts/posta_supervisor_operation_scope.py`, hoje só conhece `OWNER_TEST_KINDS`) | Já é o dono do FD6/FD7 do coordenador. Fica dentro da cadeia de digests do supervisor | Aumenta superfície de código privilegiado (root) |
| B. Unit nova com canal próprio | Isolamento | Nova unit/papel: cria política, identidade e fragmento. Contraria o padrão fechado (`RoleProfileV2.ROLE_IDENTITIES`) |
| C. Seletor chamado pelo `ExecStart` do coordenador | Nenhuma mudança de topologia | O coordenador é o não confiável; ele escolheria o perfil. Viola "o lançador escolhe antes do handoff" |

Decisão: **A, em política nova (10)**, no padrão das políticas 5 a 8. Cada domínio é habilitado por `profile.enable_*` e por listas em `sources_for_policy` e `fragments_for_policy` (`scripts/posta-supervisor-operational-v2.py`; `scripts/posta_supervisor_role_profile_v2.py`, `enable_application`).

Origem e fixação de cada insumo:

- **Nome do perfil**: não vem de variável de ambiente nem de FD6. Vem do manifesto de integridade assinado da política 10, campo fixo `ownerSessionProfile`. O manifesto já é validado por `_validate_integrity_manifest` e fixado por digest (`scripts/posta-supervisor-bootstrap.py`).
- **Canal FD9**: criado pelo supervisor (par de sockets) na hora do handoff e entregue ao processo do titular. O servidor Node já exige FD7 e FD9 distintos, ambos sockets (`server/owner-login-limit.mjs:29-33`). A unit não pode fornecê-lo.
- **Caminho do limitador**: constante no manifesto da política, em diretório root `0700`. `scripts/posta_owner_login_limiter.py` já exige dono `euid`, modo `0600`, `nlink==1`, `journal_mode=delete`, `application_id` e `user_version`. O banco é provisionado uma vez por `provision()`, fora do lançador.
- **Digest dos módulos**: `posta_supervisor_owner_launcher.py`, `posta_supervisor_owner_revision.py`, `posta_supervisor_owner_binding.py`, `posta_supervisor_owner_dispatch.py` e `posta_owner_login_limiter.py` entram em `sources_for_policy(10)`. Hoje não estão.
- **Exclusão da V4**: o manifesto da política 10 não contém perfil V4. O seletor só é chamado com a constante `V5`. O `v5_only=True` já recusa `auth.login` no par cobrado (`_begin`, `scripts/posta_supervisor_owner_revision.py` ~linha 378). A V4 volta apenas pela política anterior; as duas não coexistem na mesma geração.

## 2. A âncora/seleção deve carregar o protocolo V5?

Fato: `selection_sha256` não inclui perfil (`scripts/posta_supervisor_owner_revision.py:45-65`). Mas `anchorSha256` entra no digest, e a âncora V5 já difere da V4 (protocolo e chaves). Logo **a seleção V5 já tem digest distinto da V4, sem campo novo.**

**Recomendação: não acrescentar campo à seleção.** O lançador lê a âncora fixa (`posta-intake-main-anchor.json`, credencial já carregada na unit do coordenador), confere `sha256(encode(anchor)) == selection.anchorSha256` e exige `protocol == POSTA_INTAKE_MAIN_ANCHOR_V5` e `sessionProfile == 'owner-session-v5'` antes de chamar o seletor. Isso fecha o P3 do AG ("o supervisor ainda não sabe se a geração é V5") sem mudar o digest.

Consequências:
- Seleções e selos antigos: inalterados, pois não há campo novo. A recuperação continua aceitando `auth.login` e `auth.login.v5` (comentário em `_V5_LOGIN`, linha ~192).
- Alternativa descartada: campo `sessionProfile` na seleção. Muda o digest de todas as seleções V4, invalida selos e `recovery_request_digest`, e exige migração. Só vale se a âncora deixar de ser a fonte da verdade.
- Risco: o `encode` canônico do Node precisa de equivalente em Python. Deve ser testado com vetor fixo, sem reimplementação livre.

## 3. Próximo patch de laboratório (@dev)

Escopo: sem escrita operacional, sem envio, sem ativação.

1. `scripts/posta_supervisor_owner_launcher.py`: nova função `select_owner_profile_from_anchor(anchor_bytes, selection)` que valida o digest e o perfil da âncora e devolve `V4` ou `V5`. Ela não aceita o nome do perfil como parâmetro de quem chama.
2. Mesmo arquivo, endurecer o seletor (P3 do QA do AK): validar o fd do canal (aberto e socket) e converter erros de caminho em `RuntimeError`.
3. `scripts/posta_supervisor_owner_revision.py`: testar `v5_only` não booleano (já há `_require`, falta teste).
4. `tests/helpers/owner-revision-restart.py`: o cenário V5 deve obter o perfil via função do item 1.
5. **Teste Linux empacotado V5**: estender `tests/linux/run-owner-revision-runtime.py`, mapeando o canal do limitador no FD9 (hoje só 6, 7, 9 do pin, 34, 35 e o worker do pin), com padrão `^packaged owner runtime V5`.

Aceite:
- V5 empacotado: login concede só `auth.login.v5`; `auth.login` recusado; sem FD9 cobrado, `begin` recusado.
- Âncora V4 com perfil V5 forçado, e âncora V5 com perfil V4, recusadas.
- Seleção e selos V4 antigos: digest idêntico (teste de regressão).
- Nenhuma ação de escrita operacional ou envio concedida.
- Verificação sem rede, UID 1001, como o lote AG.

## 4. O que exige autorização do Pedro

- **Autoridade real**: o titular real e a credencial de produção (não existe hoje; a story lista "ligar a autoridade real" como pendente).
- **Ativação em produção**: política 10, edição de `/etc/posta/intake` e criação do banco do limitador no host.
- **Janela V4 para V5**: não há conversão implícita (`docs/architecture/owner-logout-history-20261216.md`, §V5). A troca exige nova âncora, nova gênese com tabelas de autenticação vazias e perda das sessões V4. Data e janela são decisão dele.

Nada acima exige autorização para o patch de laboratório do item 3.
