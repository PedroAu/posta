# QA independente — escrita compacta V2, 03/12/2026

Story1.2/ADR019. **4/4 testes independentes Node22 PASS**, sem skips/falhas, Biome PASS. [Hashes do snapshot](compact-fastpath-v2-independent-20261203-hashes.json). Sem defeito funcional confirmado neste recorte; não concede aceite AC9, admissão ou envio.

## Snapshot e composição

Dos13 registros do manifesto de implementação,12 conferiram. O contexto foi alterado depois do handoff para importar `operational-session-readset.mjs` e usar leitura indexada em auth.inspect; dev confirmou blocos compactos inalterados e congelou o contexto no SHA `11f6561c1309b0cf53b9d31c673a7dae9056c3b6337e56e98c0957ecc09f1595`. Os quatro testes executaram esse contexto. **Autenticação indexada é recorte separado, não revisado por estes testes.** Login/logout continuam no caminho completo; a frase histórica de que toda autenticação usa full audit já não descreve auth.inspect atual.

Gateway `ac38da1794e9dd2b43b131c00bab61c227e8d95308c36280873ac871f6f5996b` e executor `96bdd3c80016a9add0189462bdc4e5714984f581ea217a7161c22f328702a940` conferiram com o handoff. Nenhum arquivo de produção foi alterado por QA.

## Revisão do lifecycle

O issuer exige contexto/decisão originais WeakMap, decisão ativa, operationBusy, trio compacto elegível, gateway/root selecionados e scope FD6 com operationId correspondente. JSON, flag ou callback público não emitem esse vínculo. A prova privada aceita apenas um estado ativo por conexão. Fases reading/proved/writing/finished/consumed e a marca de conclusão impedem reaproveitamento; abort/close revogam o registro.

A transação de leitura autentica head e readset e consome a prova antes da espera remota. Após reserve/observe/fence, a nova transação repete a prova inteira e compara os quatro campos de head. O marcador aleatório da prova é liberado no consumo; sua perda impede conclusão antes de journal/commit. O marcador externo do executor também é verificado. Esse vínculo não foi substituído por um emissor de teste nem exposto para a QA.

O executor entrega ao handler somente os sete statements compactos, método run e fase adequada. O handler exige uma alteração em cada INSERT/CAS. A conclusão do handler, a sequência canônica de todos os deltas e a raiz anterior/nova são verificadas antes do journal. O comparador examina tabela/kind/ordem/bytes/quantidade; o kernel primário continua verificando OLD/count/índices. A conclusão opaca do gateway é consumida uma vez; o resultado confirmado tem marca separada, vinculada a contexto/decisão/scope, também consumida uma vez pelo contexto.

Schema das quatro tabelas compactas é comparado ao catálogo compilado0013, incluindo guards/FKs/índices. Objetos extras no escopo escrito são recusados. A cache é de cobertura do schema imutável; não autentica dados não lidos. Ausências de header/página zero/próxima página e linhas usadas pelas FKs/guards são provadas pelo batch, ou produzidas exatamente no próprio passo.

Stage/publish conservam fallback com auditoria completa; bootstrap/recovery conservam reconstrução integral. `snapshotVerified:false`/`readSetVerified:false` continuam corretos para integridade física global: a prova compacta autentica somente o readset fechado daquele passo.

## Testes novos

Arquivo `tests/qa-compact-fastpath-v2.test.mjs`:

1. Decisão compacta original vinculada ao gateway: outro gateway e cópia de objeto recusados, conclusão antecipada/step errado recusados. Após aplicação e rollback externo, a decisão permanece consumida; decisão nova pode executar uma vez. Nenhum histórico aparece no outro banco.
2. Executor V3 com materializer/loader privados e transportes sintéticos: instrumentação somente de preparação de SELECT físico confirma leituras do readset antes da reserva e novamente depois da reserva, antes da confirmação. Head/reserva1 ao final.
3. Confirmação incerta de compact-start fecha o contexto antigo; nova tentativa nele não reserva. Reabertura recovery-only, reconciliação sem nova reserva e retomada em compact-page mantêm um header e duas páginas.
4. Mesma sequência para compact-page, retomando em compact-activate sem duplicar header/páginas. Não há jobs materializados por esses passos de validação; journal possui exatamente os commits esperados.

As capabilities externas ao domínio continuam privadas. Uso único da decisão real e revogação do contexto foram exercitados; o uso único da prova/conclusão interna foi conferido no código e no fluxo integrado, sem fabricar issuer para obter handles internos. Nenhum ledger de captura foi lido/adulterado por estes testes. A ação QA anteriormente bloqueada não foi repetida nem contornada.

## Execução e limites

`docker run --rm --network none --pids-limit 32 -v /Users/pedroaugusto/Documents/Pedro/Emails:/workspace:ro -w /workspace node:22.23.5-bookworm node --test --test-concurrency=1 tests/qa-compact-fastpath-v2.test.mjs`

Log `/tmp/posta-qa-compact-fastpath-v2.log`:4 PASS, zero skips/falhas,15,83s. Biome do novo arquivo PASS. A rodada terminou antes do benchmark isolado solicitado pela equipe; nenhuma outra carga QA foi iniciada depois. Suítes gerais e os26 testes do implementador são evidências separadas, não somadas aos quatro como resultado único desta execução.

O benchmark histórico conferido no handoff compara uma cópia de controle com full audits aos mesmos componentes atuais naquela rodada. Para129, tempo total128.875,741ms→109.113,956ms; heartbeat máximo25.265,394ms→28.530,890ms, com piora da cauda. Cinco amostras por sonda e uma rodada por variante não estimam distribuição produtiva. Sessão200 não prova todo contrato; inspeção/descadastro404 e feedback/controle503 não demonstram atendimento funcional. O driver aguarda grupos de requisições e não impõe taxa fixa. Autoridade/supervisor continuam sintéticos.

A aprovação ainda inclui payload monolítico; stage/publish e outras operações conservam trabalho integral. A aceleração não estabelece custo independente da audiência, supervisão real sob carga, endpoints concorrentes completos ou10k/15k. **AC9 e produção permanecem pendentes.** Nenhuma ação AWS, implantação, seleção produtiva ou envio real foi executada.
