# Reavaliação independente das ADRs 013 e 014

**Data:** 2026-11-04  
**Resultado:** CONCERNS para o contrato proposto; NO-GO operacional.  
**Escopo:** revisão documental dos novos bytes contra o [parecer anterior](adr-014-independent-review-20261104.md); sem testes de runtime, host, rede, banco ou provedor.

## Resolução dos achados anteriores

1. **Composição, identidades e IPC:** abordado no desenho proposto. A raiz fica num coordenador separado, com sockets Unix autenticados, operações por papel, lock global e conexão própria ao principal; o receptor não abre o principal. A ADR-013 agora esclarece que a posse exclusiva se refere às conexões e mutações da raiz, enquanto a aplicação pode abrir outra conexão se todas as mutações relevantes cooperarem. Essa condição ainda requer inventário completo, modelo de permissões e implementação verificável. O mecanismo que impede perda de fence durante commit permanece uma pré-condição não resolvida.
2. **ACK incerto:** abordado mediante a distinção entre não admissão, erro entregue, ACK recebido e resultado desconhecido, com retry idempotente. Há ainda uma frase contraditória, descrita abaixo.
3. **Autoridade e fencing:** permanecem corretamente declarados como não selecionados e como bloqueio operacional. A revisão não prova que a autoridade proposta seja realizável para o host nem que uma consulta externa mantenha exclusão durante commit.
4. **Resultado incerto de job:** o texto distingue incerteza de ingresso/replay de envio externo e referencia a ADR-007 para manter job incerto sem retry após comprovar encerramento e fencing. A distinção está clara; nenhum envio é habilitado por isso.

## Pendências acionáveis

### MEDIUM — Declaração de erro e durabilidade contradiz ACK incerto

Na seção “Ingresso e troca de rotas”, a frase “erro não cria pedido durável” é ampla demais: um commit pode ter ocorrido mesmo quando o cliente recebe falha posterior ou não recebe resposta. Isso contraria a seção seguinte e a regra de commit incerto das ADRs 012/013. Substituir pela regra: erro ou desconexão **não comprova aceitação nem ausência de persistência**; se o resultado do commit for desconhecido, reconciliar por identidade idempotente; nunca apresentar sucesso sem commit confirmado e barreira válida. Testar falha antes do commit, depois do commit e durante a resposta.

### HIGH — A admissão remota ainda precisa de exclusão efetiva na chamada ao provedor

A ADR-014 mantém o lock no coordenador enquanto o worker usa o adaptador, e diz que a autorização não sobrevive ao canal. Uma instrução cooperativa de não iniciar após perda do canal não prova que o worker não recebeu admissão, foi suspenso imediatamente antes da chamada, perdeu a conexão/coordenador e depois retomou a chamada. O fechamento do socket e a soltura do lock pelo kernel não impedem execução nem revogam acesso já detido pelo worker. O texto exige cercar o worker antes de reabrir e reconhece chamadas em voo, mas não especifica um mecanismo de acoplamento que impeça essa janela para todos os executores, nem demonstra a propriedade no host.

O projeto de implementação deve escolher e demonstrar um mecanismo que governe efetivamente a fronteira de início da chamada, inclusive processo pausado e retomado, perda do coordenador, nova geração, credenciais e conexões preexistentes. Centralizar o adaptador na autoridade que detém exclusão é uma alternativa a estudar, não garantia automática; qualquer solução precisa manter fencing e classificar o resultado de chamada já iniciada como incerto. Testar barreiras determinísticas entre autorização e início da chamada, morte do coordenador, reinício, suspensão/retomada do worker e tentativas de acesso por versão antiga. Até prova, nenhum ACK operacional ou envio deve ser liberado com base nesse desenho.

## Limites

O desenho é útil como contrato condicionado para detalhar stories e testes isolados, mas não comprova implementação, segurança de IPC, conteúdo efetivamente inventariado, durabilidade física, cobertura de fontes ou isolamento real. Não constitui GO para Story 0.2 ou 1.1. Ativação continua bloqueada pela autoridade de frescor, fencing durante commits e transmissão, cobertura, chaves, proteção do host, revisão de dados e evidências específicas.

## Proveniência

| Arquivo | SHA-256 |
| --- | --- |
| ADR-013 | `1d986a6aa21f53935f2af5cc761976a0cdc02c59aff1c5e46bdf337a01ee35fb` |
| ADR-014 | `588547120314bf7aee785dac17306e2f580bfef1bd9f32227a2e09ff6989f9ca` |
