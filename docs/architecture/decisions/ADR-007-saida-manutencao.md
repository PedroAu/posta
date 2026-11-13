# ADR-007 — Saída da manutenção e reconciliação de operações órfãs

- **Data:** 2026-11-03
- **Estado:** proposta para implementação e revisão independente; não há liberação implementada por esta ADR
- **Escopo:** Posta proprietário, schema vigente e recuperação por correção forward da Story 1.1
- **Fontes:** [ADR-006](ADR-006-recuperacao-forward.md), [Story 1.1](../../stories/1.1.story.md), [contenção atual](../../manutencao-forward.md), `server/maintenance.mjs` e `scripts/maintenance-control.mjs`.

## Problema e decisão

A implementação atual serializa ativação e admissão via SQLite e retém leases até a conclusão; `drained` significa somente que a consulta encontrou zero leases e zero jobs `processing`. Cada lease atual contém um UUID na chave e apenas `kind` no valor (`startup`, `http` ou `worker`). Não há identidade do processo, operação, job ou início confiável. O operador da CLI informa `--actor` como texto: isso **não autentica** identidade. Portanto não é possível provar que um lease individual está órfão com os dados atuais, nem que uma chamada externa não ocorreu. Tempo decorrido, PID isolado, reinício aparente, ausência de resposta HTTP ou configuração com gates desligados não autorizam apagar lease ou repetir envio.

Adotar saída em duas operações distintas, sem retomada automática: (1) **reconciliar** operações retidas com evidência e auditoria, ainda em manutenção; (2) **desativar** manutenção por uma transação que revalida todos os gates. Ausência ou divergência de evidência mantém a manutenção ativa. O protocolo só governa processos cooperantes que compartilham o mesmo banco; contenção externa de releases antigas, outros hosts, SQLite direto e substituição de arquivo/diretório continua obrigatória. Não se deve interpretar esta ADR como prova de que tais controles existam.

## Identidade e evidência necessária

Uma futura versão do protocolo deve registrar, na admissão atômica, identidade aleatória e imutável da instância e da operação, tipo, instante, identificador de inicialização/boot e identidade do host ou contêiner, além de referência opaca ao job/tentativa quando aplicável. O identificador de execução deve ser criado antes de trabalhar e registrado no job no mesmo domínio transacional do claim. Não gravar credenciais, corpo de email nem lista de destinatários no registro. A definição de tabela, índices e migration é trabalho de `@data-engineer`; esta ADR define o contrato, não um schema aprovado.

Para afirmar que uma instância não pode mais produzir efeitos são necessárias **duas evidências correlacionadas**: (a) controle do ambiente de execução confirmou parada e exclusão/fencing da instância identificada, incluindo todos os hosts e processos que podem operar aquele banco; (b) sob manutenção ativa e exclusão de escritores não cooperantes, a identidade da instância e a operação persistidas correspondem à evidência apresentada. PID, relógio ou heartbeat podem auxiliar, mas não são prova isolada: PID é reutilizável, máquina pode reiniciar, relógio falhar e um processo pode sobreviver em outro host. Fencing deve impedir de fato que a instância antiga retome acesso ao banco e ao provedor; um contador de época somente nos processos novos não controla versões antigas ou conexões diretas.

Os leases **legados**, que contêm apenas `kind`, são não atribuíveis. Somente podem ser reconciliados depois de contenção verificável de **todas** as instâncias potencialmente detentoras e de todas as operações potencialmente correlacionadas, não por suposição de idade. Se o escopo de instâncias, a origem do lease ou o efeito da operação forem desconhecidos, interromper o procedimento e preservar o registro; nenhuma exclusão em lote, expiração automática ou alteração direta em `meta` é autorizada. Preservar evidência e adotar recuperação isolada ou intervenção operacional específica.

## Reconciliação e efeitos externos

1. Ativar manutenção; fechar ambos os gates de envio por procedimento autorizado e confirmar o estado efetivo. Identificar revisão, catálogo/ledger e banco, conferir integridade e impedir substituição concorrente do arquivo. Bloquear externamente writers e transmissões não cooperantes antes de qualificar o estado como seguro.
2. Inspecionar operações, `processing`, `queued` e resultados incertos; capturar snapshot mínimo, época/geração de manutenção, contagens e hashes. Identificar cada lease, instância e job quando disponíveis. Para lease legado, aplicar o controle global acima. Uma consulta `drained` não substitui esse levantamento.
3. Para operação local comprovadamente encerrada e sem efeito externo possível, registrar a evidência verificável e o motivo. Para job que possa ter alcançado SES/SMTP, correlacionar identidade estável de tentativa e eventos comprovados do provedor quando disponíveis. Distinguir aceito, entregue, erro definitivo e resultado desconhecido. Ausência de evento ou timeout **não prova** que não houve aceitação. Sem evidência conclusiva, marcar e manter o resultado como incerto, sem retry automático; a reconciliação posterior é uma decisão rastreável separada. Não converter silêncio do provedor em falha ou entrega.
4. A ação de reconciliar deve atingir um identificador exato e estado esperado; executar sob `BEGIN IMMEDIATE`, com manutenção ainda ativa e verificação de versão/geração e do estado corrente. Na **mesma transação**, persistir evento de auditoria com identificador da operação, classificação, evidência referenciada por digest, instante e responsável autenticado, atualizar o estado do job quando justificado e remover ou encerrar somente o lease exato. Se a evidência, o lease, o job ou a geração mudou, fazer rollback integral. Operação repetida com a mesma identidade deve retornar resultado anterior sem produzir nova decisão; comando conflitante deve falhar. Não guardar conteúdo ou endereços em logs.
5. Um resultado incerto pode continuar como tal após a limpeza de um lease comprovadamente encerrado; deve permanecer bloqueado contra retry e aparecer para reconciliação. Não mover job `processing` para `queued` nem criar job novo por inferência. Ausência de prova da própria finalização mantém o lease e bloqueia drenagem.

## Saída e retomada controlada

O comando futuro `resume` deve operar apenas sobre caminho de banco explícito, com autorização operacional do sistema e identidade verificável ou trilha de auditoria explicitamente qualificada; `--actor` autodeclarado não basta para alegar autenticação. Não oferecer `--force`, `--clear-all` ou expiração por tempo. O contrato de implementação deve exigir, em uma transação de escrita:

- manutenção ativa e geração esperada; schema, ledger e checksums válidos; evidências do ensaio e da correção correspondentes aos bytes e banco selecionados;
- zero leases e zero jobs `processing`; controle externo de instâncias e writers confirmados; todas as operações potencialmente incertas registradas como tal e sem retry automático;
- checagem dos gates administrativos efetivos em estado explicitamente desligado, sem que sua ausência seja interpretada como desligado;
- registro durável da decisão de saída, identidade, geração, versão e referências de evidência, seguido da troca de estado para inativo na **mesma transação**. Falha ou corrida deixa manutenção ativa e não altera o ledger.

A transação não consegue, sozinha, provar gates de outro processo, rede, filesystem, provedor ou parada de outro host: estes são pré-condições operacionais verificadas por autoridade competente e vinculadas à decisão. Se não houver mecanismo de atestação confiável, não apresentar a CLI como liberação de produção. Para impedir TOCTOU entre inspeção e saída, leituras do banco e mudança de estado devem ser atômicas; se um controle externo não puder ser mantido durante a transição, manter manutenção ativa.

Sair da manutenção libera apenas admissão normal da aplicação. **Não** habilita `SEND_ENABLED`/`TEST_SEND_ENABLED`, agenda, aprova campanha ou autoriza envio. Instâncias iniciadas em manutenção não criam provider/timer hoje; reinício ou retomada explícita do processo deve ser documentado, testado e efetuado em etapa separada. O estado dos gates e do provedor precisa de nova conferência antes de qualquer transmissão autorizada. Requisições de descadastro e webhooks recebem atualmente 503 em manutenção: a reabertura exige reconciliar eventos e solicitações não processadas, sem presumir retry ou entrega pelo provedor. Esse procedimento precisa de evidência própria.

## Testes e critérios de aceite

- Concorrência em duas conexões/processos: admissão x ativação; reconciliar x saída; duas saídas; estado/geração alterados entre inspeção e commit; erro antes/depois da auditoria. Nunca existir lease ativo omitido nem estado inativo com auditoria ausente.
- Instância encerrada e identidade reutilizada: PID reaproveitado, boot diferente, lease sem identidade, host indisponível e fencing sem comprovação devem falhar fechados. Lease legado só é resolvido com contenção global demonstrada; relógio/timeout isolados não limpam nada.
- Crash em cada fronteira de transação, reinício e duplicação: sem perda de auditoria, limpeza parcial, nova admissão insegura ou reenvio de job ambíguo. Alteração simultânea do job invalida o compare-and-set.
- Operação em voo: ativação não cancela chamada já iniciada; saída e remoção do lease são recusadas até evidência apropriada. Simular aceitação, erro definitivo e timeout ambíguo com adaptador falso; verificar que ausência de feedback não cria retry.
- Gates faltantes, habilitados ou divergentes; `processing`, lease órfão, schema/checksum inválido, falha de backup/restauração, banco substituído e falha do controle externo bloqueiam saída. Testar `queued` e estados incertos conforme política explícita; saída de manutenção nunca habilita envio.
- Auditoria: responsável autenticado ou limitação declarada, referência de evidência e geração; sem conteúdo, tokens ou destinatários em saída/logs. Reexecução idempotente e comando conflitante falhando.
- Testar descadastro e feedback após contenção: verificar reconciliação dos eventos comprovadamente recebidos e explicitar o que não foi observado. Testes locais com transporte fake, fixtures e processos isolados não comprovam estado da AWS, rede ou produção.

## Limites e próximo passo

Não existe hoje no código observado comando de saída nem limpeza de leases; a estrutura atual não fornece identificação suficiente para a reconciliação individual descrita. Antes de implementar, decompor contrato em story com migration aditiva/reversibilidade e revisão de dados, desenhar atestação/fencing adequado ao ambiente real, definir protocolo para leases legados e política de eventos perdidos, e validar com QA independente. A operação real, alteração de gates, publicação e envio continuam sujeitos às autorizações específicas já estabelecidas. Esta proposta não muda o estado da Story 1.1 nem substitui o QA dos bytes atuais.
