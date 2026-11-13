# QA independente — revisão e aprovação no painel

**Data:** 2026-11-05  
**Resultado:** FAIL parcial — edição de parâmetros durante a criação da revisão.  
**Escopo:** navegador Chromium headless, backend local real, SQLite `:memory:`, transporte bloqueado e requisições exclusivamente loopback; nenhum dado operacional ou mensagem externa.

## Achado — parâmetros podem divergir enquanto aprovação fica habilitada

Os campos de finalidade, início, fim e offset permanecem editáveis enquanto `Criar revisão` está ocupado. A rotina limpa `revision` antes do POST; nesse intervalo `editingParameters()` não registra alterações porque depende de `revision` existir. Após o retorno, `create()` executa `setParametersChanged(false)` incondicionalmente.

Em ensaio HTTP independente, retive a resposta do POST depois de o backend criar a revisão com finalidade `Divulgação de cursos autorizada`. Enquanto a resposta estava retida, alterei o campo para `Finalidade editada durante espera` e liberei a resposta. O painel mostrou simultaneamente a finalidade nova no campo e a finalidade anterior no snapshot; o aviso de alteração não apareceu e `Aprovar revisão` ficou habilitado. Saída observada: `purposeInput=Finalidade editada durante espera`, `approvalDisabled=false`, `warning=0`, `frozenOldPurpose=1`. O mesmo padrão afeta início, fim e offset porque usam a mesma rotina. **Não houve clique de aprovação, criação de job ou envio nesse ensaio.** O servidor continua vinculando a aprovação ao snapshot antigo; a falha é permitir que a interface apresente parâmetros editados como se correspondessem à revisão aprovada ou pronta para aprovação.

Recomendação: desabilitar os quatro campos durante a operação e/ou usar uma geração imutável de edição capturada ao iniciar a requisição, aceitando o resultado apenas se nenhum parâmetro ou campanha mudou. Revalidar antes de habilitar aprovação e envio, sem limpar o estado de alteração por uma resposta antiga. Acrescentar E2E com resposta de POST atrasada para cada parâmetro, mudança de campanha e consulta em voo.

## Outras verificações e limites

O teste existente `node tests/approval-ui.e2e.mjs` terminou com exit 0 e verificou criação, offset inválido, aprovação, invalidação, Axe e largura de 390 px, com zero jobs. Ele não atrasa requisições nem edita campos durante o processamento. O primeiro ensaio independente de corrida teve erro de sintaxe no próprio script temporário; após correção, produziu o resultado acima. O script temporário foi removido e nenhum runtime ou teste permanente foi alterado.

A revisão não demonstra envio, publicação, comportamento em produção, segurança exaustiva entre tenants ou conclusão da Story 1.5. Após correção, repetir E2E e QA independente nos bytes finais.

## SHA-256 inspecionados

| Arquivo | SHA-256 |
| --- | --- |
| `src/ApprovalPanel.tsx` | `c65be2987c31dfb8504ff46c1272e86867ef9236816f75ac062eecf30b5d51b3` |
| `src/Composer.tsx` | `19dfaf6f00b86f965d6b90ad2676981a2b3cd48bef5a0b561db5d0074970220c` |
| `src/api.ts` | `8d19214843748cca60e48ea6c6aa652809441bdb3bd58504d81cc60c4653a694` |
| `src/types.ts` | `8bf53e99e60df4debbb1eea5153af4b9f21dc5a5a7d913dd174c56187e2dc5a0` |
| `server/campaign-approvals.mjs` | `1263198f6053c302ce5e7341b86c864c77a89cb8a4f291209f67f830d98a406f` |
| `tests/approval-ui.e2e.mjs` | `ecddcaedaf521546e50400387c77565d81deecdecd567ca9f1070a433e76c621` |
