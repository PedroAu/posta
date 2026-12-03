# QA independente — candidato de retomada de fixture sob barreira

Data:03/12/2026. Revisão iniciada após freeze do autor; execução aguardou término do benchmark e liberação do coordenador. **8 cenários PASS** (quatro existentes e quatro independentes), Node22.23.5/Linux UID1000, Docker sem rede. Três hashes congelados conferidos antes/depois. Biome do helper QA e AST Python do runner PASS. Nenhum defeito bloqueador confirmado; nenhuma fonte de produção/autor alterada por QA.

## Comportamento e escopo

`createFixtureBoundBarrierRecovery` é uma entrada experimental que exige NODE_ENV=test e ausência de AWS_LAMBDA_FUNCTION_NAME. Exige spool privado ordenado, lock já vinculado e runner principal original. Antes da adoção, confere identidades/conexão do runner, barreira exata, ausência de quarentena/outros conflitos e head ordenado local/remoto confirmado. `verifyOrderedSpoolHead` audita antes e depois do await remoto, compara o head novamente e verifica fence; erro marca incerteza.

O ramo bem-sucedido deliberadamente não chama a remoção de barreira. Marcar a intenção applied não demonstra cobertura da origem; ingresso permanece recusado e clean/ACK não são liberados. Nenhuma rota operacional chama a nova função: a busca de referências encontrou apenas sua declaração e o child de teste.

A WeakMap `fixtureBarrierCapabilities` cria, lê e remove um objeto dentro do mesmo bloco síncrono. Esse objeto não é transferido a outro componente nem representa emissão independente de autoridade. A proteção efetiva observada depende da closure privada, das validações da barreira/head, do runner original e das guardas. Não se deve descrever essa marca local redundante como prova de delegação, fence de host ou autoridade produtiva.

## Casos repetidos do autor

- success: completa a marcação do spool sem duplicar auditoria/supressão/efeito principal; remainingfalse, mas cleanfalse/ACKfalse e barreira ainda presente.
- unknown-head: observação remota do spool desconhecida fecha a operação, mantendo pending/barreira.
- fence-lost: perda da guarda contada por chamadas fecha a operação.
- lost-confirm: a autoridade sintética confirma e perde a resposta; spool já fica applied, mas a chamada falha/permanece incerta e a barreira persiste. Não se chama isso de rollback nem sucesso confirmado.

Log: `/tmp/posta-qa-barrier-resume-originals.log`. O cenário tamper-marker do autor não foi reexecutado por QA, para não ampliar a ação histórica de manipulação de estado autenticado já restringida. O autor relatou PASS; essa evidência é separada. Na leitura de código, verificação do journal/root precede a escrita e o replay também recusa digest incompatível com marcador anterior. O teste do autor, que muda marcador sem recomputar root, pode fechar pela auditoria do checkpoint antes de alcançar a comparação específica do digest; não prova isoladamente esse segundo ramo.

## Contraprovas próprias

`tests/helpers/qa-fixture-barrier-resume-child.mjs` e `tests/linux/run-qa-fixture-barrier-resume.py` aproveitam o writer congelado para gerar legitimamente a barreira via crash. O runner só observa bancos e nunca escreve em marker, barreira ou internals de checkpoint.

1. await-fence: a resposta de observeHead fica suspensa por Promise. Um segundo drain é recusado como busy sem envenenar a operação ainda ativa. A guarda é então revogada antes de liberar a resposta. A primeira chamada falha, não reserva main e marca poison; nova chamada também recusa.
2. wrapper: uma função que apenas envolve executor.run é recusada antes de consultar head ou reservar main.
3. foreign-connection: outra conexão ao mesmo arquivo não corresponde ao runner original; recusa antes de head/reserva.
4. main-unavailable: após head válido do spool, a autoridade principal sintética responde UNKNOWN à reserva. A chamada fecha sem writes e sem confirmar.

Nos quatro casos, snapshots lógicos de main/spool/autoridade antes/depois são idênticos (incluindo businessrows, intenção/barreira, heads/journals e estados locais). A barreira e a intenção pending permanecem; efeitos/auditoria/supressão seguem únicos. Log final: `/tmp/posta-qa-barrier-resume-independent-final.log`. A rodada anterior desses quatro casos, antes de acrescentar a asserção busy, está em `/tmp/posta-qa-barrier-resume-independent.log` e também passou.

## Limites

Exclusão concorrente comprovada é local no mesmo processo/objeto. Não demonstra flock, processo concorrente, continuous host fence, supervisão, identidade FD/proc, autoridade externa, witness, IAM/AWS ou cobertura da origem. Main e autoridades continuam reduzidos/sintéticos.503 é campo IPC, sem servidor HTTP. sendfalse no resumo não é instrumentação de provider; não há sender configurado/chamado e o container está sem rede. Nenhum envio ocorreu.

A entrada experimental foi acrescentada a um módulo de server, mas suas guardas/único caller de teste não constituem ativação produtiva. O modo normal continua recusando a barreira. Sucesso da fixture é reconciliação local parcial com barreira retida, não recuperação operacional concluída. Gates gerais convergidos, cobertura e qualquer abertura produtiva continuam pendentes; nenhum AC/AC9 foi encerrado.

Comando dos próprios: `docker run --rm --network none --pids-limit 32 --user 1000:1000 -v /Users/pedroaugusto/Documents/Pedro/Emails:/workspace:ro -w /workspace node:22.23.5-bookworm python3 tests/linux/run-qa-fixture-barrier-resume.py`. Os quatro existentes usam o mesmo ambiente com `POSTA_FIXTURE_SCENARIO` em success/unknown-head/fence-lost/lost-confirm e `run-ingress-fixture-barrier-resume.py`.

Nenhuma ação anteriormente bloqueada por revisão automática foi repetida/adaptada; nenhuma suíte geral/benchmark duplicado. File List QA: helper/runner próprios, este relatório, `docs/qa/fixture-barrier-resume-independent-20261203-hashes.json`, bloco próprio Story0.2.
