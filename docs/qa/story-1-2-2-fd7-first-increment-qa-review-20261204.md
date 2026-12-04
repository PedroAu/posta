# QA independente — primeiro incremento FD7 da Story 1.2.2

**Base examinada:** `6ce5fea9d9ac0e0f486db3e384b64582bfb0f4ce`, em worktree QA isolada. **Decisão:** GO para integrar o diagnóstico local parcial; BLOCK para aceitar AC2–6, AC9, ingressos ou operação real. Story 1.2.2 continua `Ready` para implementação local e a mãe 1.2 continua `Draft`.

## Evidência reproduzida

- Linux `node:22.23.5-bookworm`, Docker sem rede, limite de 64 PIDs e 2 GiB, código da worktree e `node_modules` da integração local. `python3 -m unittest tests.schedule_separated_socket_test -v`: 1/1 PASS. `python3 tests/bench/run-schedule-separated.py --reviewed-identity-0018 3` e `... 129` produziram resultados independentes em `/private/tmp/posta-122-qa-diagnostic-{3,129}.json`.
- `python3 tests/bench/qa-check-fd7-diagnostic.py <resultado>` exige lista exata de 14 campos do traço FD7, 80 eventos em 20 sequências com quatro pontas, operação/digest iguais nas quatro pontas, dois status de resposta, digest hexadecimal de 64 caracteres, head e fonte coerentes com o papel. Também recusa no JSON conhecido `fixture-session`, token sintético, chaves de payload/frame/contato/token, UUID literal e `@`.
- 3 contatos: 80 eventos FD7, 5 commits de agenda e 4 outros; 16 amostras, com duas respostas 404 de descadastro e duas 503 de webhook, classificadas `ingress-absent`. Os controles implementados retornaram 200. `completed:true`, `timedOut:false`, `externalMessagesSent:0`, `ac9Accepted:false`. Duração instrumentada 24.575 ms; SHA-256 do resultado QA `b05cb0a8d1501d619b9de1a29f27d6852160d17acdb7c259eb45e1cb271328ea`.
- 129 contatos: 80 eventos FD7, 7 commits de agenda e 4 outros; 16 amostras com duas respostas por rota, 404 de descadastro e 503 de webhook classificados `ingress-absent`; controles implementados 200. `completed:true`, `timedOut:false`, `externalMessagesSent:0`, `ac9Accepted:false`. Duração instrumentada 114.834 ms; SHA-256 do resultado QA `19bf183b689496fc04393728bd7e5fd8a7a2c1bcde015fd02fd96c2da730b1a7`. Essas durações são amostras instrumentadas, sem baseline ou percentil estável.
- Contraprovas do oráculo QA: um campo `token` acrescentado a evento FD7 e a remoção de um dos 80 eventos foram recusados separadamente. Isso testa o oráculo adicionado, não uma falha do produtor nesta rodada.
- Os quatro SHA-256 de fontes do handoff conferem com os bytes do commit. Os JSONL do autor continuam disponíveis em `/private/tmp` com os hashes registrados no handoff; a checagem QA também passou neles. `git diff 6ce5fea^ 6ce5fea -- server .aiox-core packages bin` retornou vazio: o protocolo, o orçamento FD7 e o código operacional não mudaram.

## Limites e follow-up

O campo `externalMessagesSent:0` é um marcador da fixture fechada, não uma medição do provedor. A rede Docker estava desabilitada e o ensaio não inclui SES, AWS ou envio. O `headSource` distingue `driver-monitor` da observação do coordenador após o frame; nenhum dos dois é timestamp do commit.

O callback de diagnóstico captura e ignora exceções, portanto pode perder eventos sem falhar o workload. O teste do produtor exige campos, mas ainda não fixa contagem/completude por sequência nem uma allowlist exata. A contraprova QA fecha essas duas lacunas **nos artefatos examinados**, sem torná-las garantia de todos os próximos ensaios. Antes de AC2 concluído, incorporar esse oráculo ao teste dirigido e tornar perda de evento explícita; preservar a separação entre tracing e transporte.

Ainda faltam tempos internos de `initial`, cada `batch`, `publish`, readset/catálogo e `observeHead`; negativos de fence, FD6, root, expiração e resposta perdida; revalidação de elegibilidade, invisibilidade staged e marcador único. Os ingressos 404/503 seguem `implemented:false`, e os tempos longos da amostra 129 não demonstram responsividade AC9. Nenhum aceite de AC9, release ou produção decorre deste GO local.

## Gates e File List QA

O teste Linux e as duas rodadas 3/129 foram executados neste review; lint, typecheck, build e `npm test` do autor constam no handoff (2.210 PASS, 146 skips, zero falhas). Não repeti a suíte integral, pois o diff é restrito à fixture e os casos dirigidos cobrem o risco novo. `git diff --check` PASS.

- `tests/bench/qa-check-fd7-diagnostic.py` — contraprova independente de completude, pairing e privacidade do JSON.
- `docs/qa/story-1-2-2-fd7-first-increment-qa-review-20261204.md` — decisão e limites QA.
- `docs/stories/1.2.2.story.md` — QA Results e File List, sem promoção de status.
