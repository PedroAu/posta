# Execução aprovada da inspeção SSM — 03/12/2026

**Uma execução remota realizada; inspeção inconclusiva por limite de saída.** O SSM terminou Success/ResponseCode0, mas o roteiro devolveu somente `{"ready":false,"error":"report_exceeds_ssm_budget"}`. Não foi obtido inventário interno do host e não há comprovação de prontidão.

O usuário aprovou o [pacote exato](ssm-inspection-approval-package-20261203.md). STS foi revalidado como role `rhcursos-email-deployer`, conta `620444453976`; alvo `i-088289af2e249c75e`, Ohio, novamente running/SSM Online antes da execução. Todos os hashes aprovados corresponderam.

## Operações confirmadas

- Às18:20:46 UTC, PutRolePolicy de `PostaHostMetadataPublisher716d356c` respondeu exit0. O GetRolePolicy seguinte sofreu timeout de conexão; repetiu-se **somente a leitura**, que confirmou igualdade exata. Não foi repetido PutRolePolicy.
- Às18:21:29 UTC, `PostaHostMetadataRunner716d356c` foi instalada e conferida. As políticas anteriores permaneceram iguais às cópias preservadas. Nenhuma política divergente foi sobrescrita.
- Às18:21:49 UTC, CreateDocument criou `PostaHostMetadata-716d356c108bab78f2fe582473849da59d9f02b7eb22a79be6c58ddf74452b34`, versão1. Posteriormente, GetDocument/DescribeDocument confirmaram Active, Owner esperado, nenhum parâmetro/anexo/dependência, conteúdo integral exato e metadados iguais antes/depois.
- O hash AWS retornado foi `716d356c108bab78f2fe582473849da59d9f02b7eb22a79be6c58ddf74452b34`, neste caso igual ao hash local. O request foi gerado substituindo **somente DocumentHash**; SHA do request final `1661c782d474dbdaf7693727b1c9c8359254323f60974dfbd990481755726973`.
- Às18:22:58 UTC, ocorreu **um único SendCommand**. CommandId `9c14e86b-a8ef-4475-8156-013418f605ad`, plugin `inspectMetadata`. Intenção e contador de uma tentativa foram persistidos antes da chamada; não houve reenvio.
- Duas consultas GetCommandInvocation do mesmo ID confirmaram Success/ResponseCode0, stderr vazio e stdout55bytes. A segunda consulta apenas confirmou o conteúdo e digest do mesmo resultado. O SSM reportou duração `PT0.579S`; não se usa esse valor como validação de completude do inventário.

## Resultado e diagnóstico permitido

O wrapper aprovado só devolve o relatório quando seu JSON cabe em20.000bytes. Caso contrário, emite o erro compacto observado. Portanto não houve truncamento silencioso tratado como sucesso: houve descarte explícito do relatório agregado. O exit0 decorre de o wrapper imprimir esse erro sem alterar o código de saída, enquanto `ready:false` permanece. O relatório completo existiu apenas em RAM durante a execução e não foi persistido pelo nosso roteiro; este registro não pode recuperar seu conteúdo nem apontar como fato qual seção do host causou o excesso.

O código conhecido inclui duas listas integrais de processos, uma por caminho de banco, e repete unidades/containers/limitações. Isso permite reproduzir localmente o crescimento, mas é hipótese estrutural sobre o resultado remoto, não observação dos processos reais. Um novo pacote compacto está sendo preparado apenas localmente, com limites por seção e contadores explícitos; exigirá outro nome/hash e nova aprovação. Não modificar ou executar novamente o documento publicado para obter mais dados sob a aprovação anterior.

## Recursos que permanecem

As duas políticas e o documento fixo permanecem instalados. Não foi aplicada a policy AWS-RunShellScript ampla, nem a candidata de cleanup. Não houve DeleteRolePolicy/DeleteDocument, rollback, associação, alteração de serviço, leitura SQLite, segredo/PII, ACK ou envio. Os registros operacionais SSM permanecem. Remoção requer a autorização separada prevista no pacote.

## Evidências

- [Journal completo da execução](ssm-inspection-execution-20261203.json): identidades, comandos, respostas IAM/documento, intenção e CommandId; stdout inesperado não foi publicado como relatório.
- [Request verificado](ssm-inspection-execution-20261203-request.verified.json).
- [Resultado limitado do host](ssm-inspection-execution-20261203-host.json).
- [Hashes](ssm-inspection-execution-20261203-hashes.json).

O resultado não determina processo/container ativo, seleção MAIN, schema/catalog/head atual, estado de backup/relógio ou entradas internas. Esses itens permanecem desconhecidos; o inventário externo anterior é evidência separada.
