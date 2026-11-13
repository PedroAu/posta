# QA independente — revalidação da janela de aprovação

**Data:** 2026-11-05  
**Resultado:** PASS parcial para atualização de janela e falha de consulta nos cenários examinados.  
**Escopo:** Chromium headless, backend real em loopback, SQLite `:memory:`, Node 25.8.1, gates de envio fechados; nenhum dado operacional ou envio externo.

## Evidência

- `node tests/approval-ui.e2e.mjs` terminou exit 0. Com relógio controlado no backend, o teste observou expiração por consulta periódica sem foco e atualização ao receber foco; uma consulta com HTTP 503 exibiu indisponibilidade e desabilitou aprovação até nova consulta bem-sucedida.
- O mesmo ensaio cobriu quatro parâmetros alterados durante resposta retardada, troca de campanha e desmontagem com consulta pendente, dois painéis, snapshot e audiência, aprovação e invalidação. Axe não apresentou violações na área do painel; não houve overflow em viewport de 390 px. Zero jobs foram registrados.
- Em ensaio independente com requisição de revalidação mantida pendente, o botão de aprovação permaneceu desabilitado e o aviso de indisponibilidade visível; após o timeout de 8 segundos, ambos continuaram nesse estado e o banco tinha zero aprovações. Uma nova consulta após foco restabeleceu o botão no cenário válido. O script temporário foi removido.

## Limites

A atualização periódica tem intervalo de até 30 segundos, além de duração da consulta e eventuais limitações do navegador; a visualização não é sincronização instantânea. As ações de aprovação e envio também reconsultam o backend; não foi exercitado envio real ou chamada a provedor. A revalidação depende de eventos do navegador e não comprova comportamento de todas as condições de rede ou todas as corridas de processos. Não prova isolamento operacional, estado do servidor, publicação ou conclusão da Story 1.5.

## SHA-256 inspecionados

| Arquivo | SHA-256 |
| --- | --- |
| `src/ApprovalPanel.tsx` | `ab6524d687dee345ae115a96e851c51dbda79539696b577f1863b919b9422795` |
| `src/Composer.tsx` | `19dfaf6f00b86f965d6b90ad2676981a2b3cd48bef5a0b561db5d0074970220c` |
| `src/api.ts` | `0457e035aad7fcd20a03d046a7b9f9d56f5d3748a0f6ae114c3a58592581bda4` |
| `tests/approval-ui.e2e.mjs` | `4630369bc3924555d797bd253133f64d904217e384a45f674dfbe68f7e2ca3c4` |
