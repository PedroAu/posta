# V3: fonte histórica no FD9 e inicialização systemd

Ensaio local concluído em 2026-12-02 com a entrada operacional real, Node 22, systemd, cgroup privado e rede Docker `none`. O materializador de teste prepara uma cópia V1 selada, novo inode V2, vínculo dual MAC, selo, anchor V3 e handover assinado sintético. O backend mTLS usa registros Dynamo sintéticos; não houve acesso AWS, migração de host externo ou envio.

O launcher seleciona FD9 somente pelo anchor V3 protegido. Abre fonte root:coordinator 0444, diretório 0550, recusa links/sidecars e confere a chave histórica protegida. Mantém o FD somente leitura durante o processo; o leitor privado reabre exatamente `/proc/self/fd/9`. A política permite esse caminho e o diretório fixo de materiais, sem permissão genérica para outros descritores. O supervisor verifica FD9, inode, owner, modo e hashes de materiais durante a geração. V1/V2 preservam o argv e os descritores anteriores. A unidade V3 separada carrega a credencial histórica; o instalador aceita seu digest exato.

Resultado observado:

- Serviços reais convergiram e permaneceram saudáveis por 25 segundos. Maior intervalo observado de watchdog: 2.230.823 µs para limite de 3.000.000 µs.
- HTTP consent: criação 200, repetição 200 com o mesmo epoch, consulta 200, conflito 409, sessão inválida 401 e origem inválida 403.
- Uma reserva e uma confirmação; main e autoridade terminaram em posição 1, versão 44, com um registro de auditoria e um epoch atual. A rota autenticada `observeFinalization` foi usada uma vez durante o carregamento.
- Parada do papel aplicação conteve os processos da geração e preservou o marcador dirty.
- Diagnóstico em bytes reais retornou indisponível, como esperado sem AWS. Não foi repetida a probe separada de credenciais AWS que acrescentava processos à geração.

Validações: launcher/argv 12/12; materiais Linux root 7/7; leitor/contexto V3 Node22 Linux 12/12; supervisor Python 119 testes (118 passaram, um skip de plataforma); empacotador 19/19. Lint passou com seis informações existentes; typecheck passou; diff-check passou. A suíte npm completa será executada uma vez pelo agente de desenvolvimento após estabilizar sua migração 0012 concorrente; o resultado geral anterior não é apresentado como validação destes bytes.

O JSON adjacente contém o resultado integral, hashes das fontes e logs. QA independente: `main-v3-fd9-independent-20261202.md`. Esta prova valida a composição V3 e os materiais construídos offline pelo fixture. Ainda não existe CLI administrativa completa para conter/migrar/selecionar um host de produção, nem comprovação AWS atual. O manifesto final e sua publicação durável continuam sendo trabalho separado. A prova não autoriza ativação nem envio.
