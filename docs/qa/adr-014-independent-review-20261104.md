# Revisão independente — ADR-014: servidor único

**Data:** 2026-11-04  
**Resultado:** CONCERNS para a proposta; NO-GO para implementação operacional e ativação.  
**Escopo:** revisão documental das ADRs 007, 009, 012, 013 e 014; não houve teste de host, implantação, alteração de runtime, banco ou configuração.

## Achados

### HIGH — Fronteira entre identidades e composição ainda não está definida

A ADR-014 separa receptor e reconciliador e determina que o receptor não escreva no banco principal. A ADR-013 propõe uma raiz de composição que abre privadamente spool **e** principal e concentra persistência, replay e barreira. Não está especificado onde essa raiz roda, se o receptor tem acesso de leitura ou abertura ao principal, nem como duas identidades distintas compartilham serialização, capabilities e guardas de commit sem expor SQL ou tornar o receptor um escritor indireto sem controle. Exigir apenas UID separado ou uma chamada interna não resolve essa fronteira. A ADR-014 também não identifica quem mantém o lock global durante transmissão e recebimento nem o comportamento quando esse processo cai.

Antes de implementação operacional, o arquiteto deve escolher um desenho de processos e IPC autenticado com permissões efetivas, capacidade de domínio estreita, identidade dos pares, ordem de locks, posse dos descritores e comportamento em falhas, ou revisar explicitamente a composição da ADR-013. Deve preservar o fencing durante cada commit e a barreira entre aceitação, replay e início de transmissão. Ensaiar acesso direto proibido, IPC forjado ou indisponível, reinício do dono do lock, duas requisições concorrentes e morte durante cada commit. A validação do host real permanece separada.

### MEDIUM — Resultado da requisição durante troca pode ser indeterminado

A ADR-014 pede que uma requisição concorrente seja aceita exatamente uma vez ou receba falha explícita. Após um commit durável, a conexão pode cair antes de o cliente receber a resposta: o sistema não consegue garantir que o cliente recebeu sucesso ou erro. Essa formulação pode ser lida como garantia impossível. Além disso, dois retries fisicamente distintos podem ser aceitos; a propriedade verificável é um efeito lógico idempotente por identidade válida, sujeito às regras de conflito e retenção.

Especificar estados separados: não admitida; falha explicitamente recebida quando a resposta puder ser entregue; intenção durável com ACK recebido; e resultado desconhecido pelo cliente após perda de conexão. O teste deve derrubar a conexão antes e após commit e durante resposta, repetir a mesma identidade, comprovar no máximo um efeito lógico e ausência de sucesso antes do commit, sem inferir se o cliente viu o ACK. Para one-click sem retry, falha ou conexão interrompida não demonstra que a preferência foi registrada; manter tratamento e cobertura explícitos.

### MEDIUM — Sem mecanismo demonstrável para contêiner e autoridade independentes

A ADR corretamente condiciona liberação à contenção efetiva e a uma autoridade fora do backup, mas não fornece ainda implementação ou propriedade operacional verificável para a janela entre verificação e commit da ADR-013. Contar processos, checar inode ou consultar prova no início e fim não garante que fence permaneça válido durante commit. A seleção de host único também não comprova frescor contra clone/restauração ou controle de credenciais pré-existentes em outros locais.

É pendência arquitetural explícita, não falha já demonstrada do host desconhecido. O desenho seguinte deve identificar domínio e fonte confiável do contador/frescor, protocolo anti-replay, armazenamento e recuperação da autoridade, como impede revogação no commit ou como o armazenamento impõe época, e como prova contenção de instâncias e conexões antigas. Em indisponibilidade, crash, restauração ou escopo desconhecido, falhar fechado; testar a lacuna de perda entre verificação e commit.

## Compatibilidade e limites

- ADR-014 mantém a exigência da ADR-007 de cercar todos os detentores possíveis de leases legados, não inferir resultado externo a partir de silêncio, e não habilitar envio ao sair da manutenção.
- A exigência de pendência ou resultado incerto impedir o gate é mais restritiva que a ADR-007, que permite manter um job incerto sem retry após encerramento comprovado do lease. A ADR-014 não distingue claramente se fala do gate de replay/cobertura ou de qualquer job externo: explicitar o escopo para evitar confusão operacional, sem relaxar a segurança.
- O receptor persistente e o replay em commits separados seguem a direção da ADR-009, mas o protocolo completo de índice de novos links, histórico, deduplicação, política de reinscrição, capacidade e retenção permanece nas ADRs/Story próprias; 014 não demonstra implementação.
- ADRs 012 e 013 preservam abertura pessimista, invalidação de checkpoint, autoridade independente e evidência de cobertura. Respostas 503 ou requisições nunca recebidas não se tornam eventos recuperáveis. O corte pode gerar indisponibilidade e não comprova continuidade.
- As provas locais não comprovam a durabilidade física, o isolamento do servidor, a integridade de credenciais, as fontes do provedor nem a recuperação de perda total. Nenhum GO é conferido às Stories 0.2 ou 1.1 por este parecer.

## Proveniência

| Arquivo revisado | SHA-256 |
| --- | --- |
| ADR-007 | `35acdd3d563379f405d9fae970066e9db7c3bbcf44993373f043d2bdb064bd54` |
| ADR-009 | `a458ba2e7115c34f096a4b97ace8c7c28e1efda548940f3bc14afca6935a5cb3` |
| ADR-012 | `3d679817694f78ad4614b9b753b575b793a133f71d22548d108eac578102f495` |
| ADR-013 | `3f1ff835560b5fbb0aec4986c92f90f1635c5f43eeb83c9d0f49cab01e7b13ae` |
| ADR-014 | `029415c94321b26ef6fdd452bde71d48600fc56a4d3a844356f7671b039412e0` |
