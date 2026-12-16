# Restauração da primeira geração em outro arquivo

Proposta de engenharia de dados para os AC4 e AC5 da [Story 1.1.2](../stories/1.1.2.story.md), sujeita à revisão de arquitetura e QA. Complementa a [decisão de linhagem](decisao-linhagem-v0-20261216.md). O ensaio só admite uma 0018 sintética já selada, sem operações posteriores. A história V0 continua sem autenticação retroativa.

## Quando a troca é admissível

O recibo de criação continua ligado ao arquivo original. Uma cópia idêntica tem outra identidade física. O controlador anterior continua recusando essa cópia. Propomos registrar um segundo recibo na mesma autoridade, preservando a tentativa, a gênese e o recibo anterior. A revisão 3 representa apenas a sucessão do vínculo físico. Não cria outra geração nem permite iniciar o serviço.

1. Suspender gravações e entradas e conciliar os efeitos em trânsito. Uma alteração posterior ao ponto copiado exige outra análise. No ensaio, uma única gravação de teste confirmada já impede a sucessão.
2. Em diretório privado separado, criar o arquivo sem sobrescrita. Exigir arquivo regular com um vínculo, modo 0400, sem WAL, SHM ou journal. Verificar mesmo tamanho e SHA-256, novo par de dispositivo e inode, integridade do SQLite, catálogo, raiz, índices, linhas, cabeça e diário vazio. O ensaio começa com uma cópia do clone preservado.
3. Obter duas assinaturas específicas da restauração. As chaves de titular e custodiante são as mesmas da tentativa original. O novo escritor de teste tem chave pública própria. A aprovação de planejamento de Pedro não assina nenhum desses documentos.
4. Na autoridade preservada, começar uma transação de escrita antes de conferir o vínculo e mantê-la até o fim do efeito. Validar o recibo anterior, as duas assinaturas e a identidade observada no destino. Exigir revisão 2, mesma tentativa, mesmo recibo anterior, ausência de revogação e nenhuma gravação posterior. Um escritor com a transação aberta impede a troca.
5. Criar o marcador de revogação sem sobrescrita, sincronizar arquivo e diretório e atualizar condicionalmente o registro da revisão 2 para 3. A revisão 3 exige o marcador concordante. Se houver marcador com revisão 2, manter ambos os escritores fechados em `UNKNOWN`. Uma queda nessa janela requer conciliação. Não apagar a revogação nem repetir o pedido automaticamente.
6. Após perda de resposta, consultar em processo novo com desafio inédito e exigir a assinatura da autoridade sobre os dois recibos. Uma tentativa de troca repetida ou concorrente com a revisão 3 já confirmada falha. Cada gravação de teste do sucessor exige a nova assinatura, o recibo vigente, conferência física e um identificador ainda não utilizado na tabela de efeitos.

## O que as assinaturas cobrem

O [contrato executável](../../tests/helpers/legacy-v0-first-generation-restore.mjs) usa listas JSON de strings em UTF-8, sem espaços de formatação e com LF final. As assinaturas Ed25519 e os hashes SHA-256 usam hexadecimal minúsculo.

| Domínio | Compromisso |
| --- | --- |
| `POSTA_TEST_V0_RESTORE_OWNER_V1` | Identidade V2, tentativa, revisão 2, recibo anterior, dispositivo, inode, tamanho e hash de origem, revisão 3, diretório e quatro campos do destino, chave do novo escritor e limite de laboratório |
| `POSTA_TEST_V0_RESTORE_CUSTODY_V1` | Hash do corpo anterior e assinatura do titular. O hash da lista com esse novo corpo e a assinatura do custodiante identifica o recibo sucessor |
| `POSTA_TEST_V0_RESTORED_V1` | Instalação, tenant, MAIN, desafio, revisão 3, tentativa e ambos os recibos, assinados pela autoridade |
| `POSTA_TEST_V0_RESTORE_PROBE_V1` | Identificador da gravação sintética e recibo sucessor, assinados pelo novo escritor |

## Limites da prova

A [suíte](../../tests/legacy-v0-first-generation-restore.test.mjs) usa uma tabela de efeitos na própria transação SQLite da autoridade. O registro de efeito não altera MAIN. A exclusão cobre processos que obedecem a esse protocolo. Escritores que operam por outro caminho, descritores abertos, efeitos externos e substituições concorrentes por terceiros continuam fora da prova. O ensaio pressupõe exclusão cooperativa dos diretórios. Em cada leitura, a autoridade abre o destino com `O_NOFOLLOW`, compara dispositivo, inode, tamanho, modo, número de vínculos e `ctime` entre o caminho e o descritor, lê o hash pelo descritor e verifica a estabilidade do diretório. Repete a conferência antes do commit e antes de responder. Uma divergência detectada depois do commit deixa o resultado incerto e exige consulta. As verificações não garantem exclusão entre a última leitura e o efeito.

O laboratório mantém o mesmo usuário, sistema de arquivos, processo que prepara as assinaturas e diretório da autoridade. O marcador sobrevive ao recuo isolado da tabela, mas pode ser perdido junto com o registro. A troca simultânea de ambos, perda de disco, queda de energia e restauração das chaves não foram demonstradas.

Antes de considerar uso operacional, comprovar a contenção de todos os escritores e entradas antigos, a independência e atualidade da revogação, a recuperação após perda física a partir da custódia externa e a reconciliação de estados incertos. Exigir a decisão específica do titular sobre a cópia e a janela. Seleção, ativação, ACK e envio continuam fechados.
