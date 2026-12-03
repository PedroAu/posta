# Revisão independente do candidato spool-key witness DO

Data: 2026-12-03. Especialidade: arquitetura e infraestrutura. Story associada: 1.1. Recorte: relatório `docs/qa/spool-key-witness-do-local-20261203.md`, JSON adjacente e fontes nele pinadas, comparados à seção 1 de `nota-continuidade-testemunha-projecao-revisoes.md`.

A separação de rotas runtime/cerimônia está implementada no candidato local. O contrato de continuidade independente permanece incompleto e impede promoção operacional. Esta revisão não concede aceite de QA, implantação ou autoridade para emissão, ACK ou envio.

## Discrepância específica a corrigir

**R1 — o comentário de indisponibilidade não corresponde ao comportamento implementado.** Em `infra/cloudflare/spool-key-witness/src/bootstrap-index.mjs:1`, o comentário afirma `unavailable without the independent consumption/floor composition`. O entrypoint chama diretamente a factory de cerimônia. Em `src/runtime.mjs:84`, a verificação de envelope é seguida da seleção `provision` e da chamada ao store, sem consulta ou consumo independente. Em `server/intake/spool-key-witness-store.mjs:199`, catálogo vazio permite provisionamento. O teste Workerd em `tests/spool-key-witness-workerd.test.mjs:67` espera sucesso desse caminho usando materiais sintéticos e nenhum registro independente.

Recomendação imediata: corrigir o comentário para dizer que o entrypoint é um candidato de cerimônia local e que consumo/piso independente ainda não estão implementados. Até existir esse mecanismo, não afirmar que a ausência dele é bloqueada automaticamente pelo bootstrap. A restrição de promoção documentada e os campos de resultado falsos não equivalem a esse controle técnico. O README e o relatório QA já descrevem a pendência corretamente. Nenhuma fonte de implementação foi alterada nesta revisão.

## Separação confirmada por inspeção

- O entry normal usa exclusivamente as factories regulares. `runtime.mjs:41` restringe suas rotas a observe/admin; a seleção de ação em `runtime.mjs:85` aceita apenas `advance` nesse caminho. A rota bootstrap pertence à factory de cerimônia, que aceita apenas `provision`.
- `store.observe` abre e verifica estado existente; não chama o provisionador. `advance` também precisa abrir estado existente. Catálogo ausente ou divergente não ganha schema pelo runtime regular.
- A rota de observação recebe desafio e identidade, sem snapshot. Tokens/audiences de observação e administração são distintos; o comando administrativo e a evidência do auditor exigem assinaturas diferentes.
- A transação do adapter DO usa `transactionSync`, reúne estado e registro de comando e aguarda `storage.sync()` antes de responder. O retry verifica operação, nonce e digest. O recibo repetido identifica o resultado histórico da operação e não declara cabeça atual.
- Os dois arquivos Wrangler mantêm o mesmo nome de Worker, classe e binding, com entrypoints diferentes. Isso representa seleção de código da cerimônia e do runtime; não comprova custódia independente, namespace novo ou isolamento administrativo. O ciclo de publicação e retirada da cerimônia ainda precisa de definição operacional.

## Pendências impeditivas de promoção

1. **Consumo e continuidade independentes:** `independentFloorSha256` é somente validado como digest na configuração (`runtime.mjs:28`). Não há CAS externo pré-provisionamento, checkpoint fresco, revogação ou reconciliação de tentativa desconhecida. Restaurar/apagar o armazenamento da cerimônia continua apagando seu consumo local. O contrato exige um domínio que sobreviva à restauração de DO e DynamoDB e uma raiz confiável para o consumidor frio.
2. **Identidade de encarnação:** `getByName` e a comparação `ctx.id.name` (`runtime.mjs:68` e `74`) vinculam o nome lógico configurado. Não implementam o vínculo verificável de namespace/encarnação exigido pela nota. Substituição de namespace, objeto ou chave precisa da transição fechada especificada.
3. **Auditor real:** a verificação de assinatura/principal/tabela/snapshot é implementada, mas não demonstra STS, DescribeTable e leitura consistente antes/depois na AWS. O cliente restrito, seu principal efetivo, sua custódia de chave e a cobertura de partições ainda estão pendentes. A ausência de partições órfãs não pode ser deduzida apenas do conjunto recebido pelo verificador.
4. **Resultado desconhecido após expiração:** o envelope é rejeitado por TTL antes da busca do recibo (`spool-key-witness-admin-contract.mjs:71`). A repetição demonstrada cobre a janela válida. A composição futura precisa reconciliar a mesma tentativa após perda de resposta e expiração sem emitir autorização substituta; este recorte não entrega esse protocolo externo.

Essas pendências correspondem ao contrato existente. Esta revisão não escolhe serviço externo, não amplia IAM e não acrescenta permissão de Scan. A parte da nota sobre projeção de revisões não faz parte deste recorte de fontes e não recebeu novo aceite.

## Evidência e limites da revisão

Conferidos localmente os SHA-256 dos **30 arquivos de fonte e 8 logs** declarados no JSON: todos coincidiram. O log Workerd registra 4 testes aprovados. A leitura dos testes confirma cenários de bootstrap explícito, observação, avanço, recibo descartado, evicção, disputa e recusas, inclusive runtime normal sem storage. Esses resultados foram inspecionados, não reexecutados nesta revisão.

O wrapper modifica a origem para o servidor local e filtra a linha de catálogo `__miniflare_do_name`. Assim, os testes exercitam as factories produtivas com adaptação declarada; não constituem ensaio integral dos entrypoints implantados. Evicção preserva storage e não cobre exclusão, PITR, rollback conjunto, chave revogada ou bootstrap concorrente com consumo independente.

Nenhum teste pesado, servidor, dry-run, implantação ou chamada AWS/Cloudflare foi iniciado. Nenhuma ação bloqueada por revisão automática foi repetida. Não foram editados arquivos de dados, fontes candidatas, QA ou seus hashes. Foi criado apenas este registro arquitetural. Lint, typecheck e suíte npm não foram reexecutados por se tratar de inspeção documental; seus logs existentes não são apresentados como execução desta revisão.

Conclusão arquitetural: manter o candidato local e os resultados `authorityCurrent`, `materialUnique`, `admission`, `ack` e `send` falsos. A separação das rotas é verificável; o fechamento automático condicionado à continuidade independente ainda não está implementado. Corrigir R1 e entregar as pendências contratuais antes de solicitar promoção operacional.
