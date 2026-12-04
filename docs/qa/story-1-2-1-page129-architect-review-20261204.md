# Story 1.2.1 — parecer arquitetural da prova FD7 128+1

**Revisão independente:** commit `00c6d0f`, 04/12/2026. **GO para integrar a prova local à Story 1.2.1; BLOCK para aceite formal de AC5/AC9 e para operação produtiva.**

O teste usa o handler `intake.unsubscribe.inspect` selecionado no loop FD7, após publicar um job sintético e recarregar o contexto main. Constrói 129 registros de cancelamento da mesma intenção em uma única transação; restaura a trigger `campaign_schedule_audit_no_replace` com o SQL capturado antes de fechar o checkpoint V2, inserir a entrada `checkpoint` no journal e autenticar o head local. A fixture confirma um head remoto **simulado** após validar incremento de posição/versão; isso não demonstra autoridade externa. O catálogo 0018, a verificação de checkpoint/journal e o readback de duas páginas (128+1) passam antes do FD7.

No FD7, `DatabaseSync.prototype.prepare` foi instrumentado somente durante a requisição. O teste observou 258 preparações da consulta física de `campaign_schedule_audit`: 129 em cada uma das duas fases; o código do gateway itera as linhas e compara a multiplicidade física com a prova, enquanto o readset usa `limit:128` e consome até `rangeExhausted`. O teste não conta diretamente as páginas internas do FD7. A resposta foi HTTP 200 `{found:false}`, sem token, com um `observeHead` e zero reservas novas. Injetar falha na 129ª preparação devolveu 503 antes de `observeHead`. O handler abre duas transações de leitura com `ROLLBACK`; o teste conferiu head e contagem de auditoria intactos após o lookup. Essas asserções são evidência localizada de ausência de efeito; não são comparação integral de todos os bytes do banco nem observação de transporte de email. O caminho revisado não chama escrita, ACK ou envio.

**Limite decisivo:** o schema 0018 exato impede 129 cancelamentos normais por intenção. A fixture remove a trigger dentro da transação artificial e a restaura antes de selar o estado; por isso o caso prova robustez do leitor frente a uma história adversarial autenticada no laboratório, não que a história seja produzível pelo aplicativo. Faltam convergência de equivalência/negativos AC5, revisão QA e dados do conjunto final, e os gates da Story 1.2 mãe. A prova não autoriza substituir auditoria integral em produção, descadastro persistido, ACK ou envio.

**Reprodução:** `docker run --rm --network none --pids-limit 128 --mount type=bind,src=/private/tmp/posta-121-page129-architect-review-20261204,dst=/workspace --mount type=bind,src=/Users/pedroaugusto/Documents/Pedro/Emails/node_modules,dst=/workspace/node_modules,readonly --workdir /workspace node:22.23.5-bookworm node --test tests/operational-unsubscribe-page129-fd7.test.mjs` — **1/1 PASS**. Nenhuma AWS, push ou envio foi executado.

Gates desta revisão: `npm run lint` PASS (seis infos existentes, zero erros), `npm run typecheck` PASS, `npm test` PASS (2.346 testes, 2.202 PASS, 144 skips, zero falhas), `npm run build` PASS e `git diff --check` PASS. O caso 129 é skip no macOS e foi reproduzido no Docker Linux acima.

### File List

- `docs/qa/story-1-2-1-page129-architect-review-20261204.md`
- `docs/stories/1.2.1.story.md`
