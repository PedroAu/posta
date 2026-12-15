# Evidência para revisão pelo titular · amostra V0 de 15/12/2026

**Story 1.1.2 · AC4 e AC5 parciais.** O ensaio liga à mesma tentativa a cópia V0, a restauração, a candidata convertida e a confirmação de uma testemunha simulada. A única decisão representável é `PENDING_OWNER`. Mesmo quando as evidências coincidem, o estado operacional é `UNKNOWN`. Não houve consulta à origem real, apresentação ao titular ou criação de linhagem.

## O que apresentar ao titular em uma etapa futura

| Item | Evidência exigida para aquela tentativa |
| --- | --- |
| Corte | Horário UTC, responsável, origem, identificação da cópia, plano exato e alcance comprovado da contenção. Registrar pedidos em trânsito, exceções e limites de cobertura. Sem confirmação, interromper. |
| Recuperação | Comprovantes da cópia externa cifrada e da restauração isolada. Conferir identidade física diferente, igualdade do conteúdo e responsáveis pelo acesso. Registrar a revisão em 30 dias, sem exclusão automática. |
| Candidata | Mostrar quais dados e credenciais permanecem apenas na evidência privada, o resultado do novo login e os recibos de preparação e verificação. Não exibir senha, token, chave ou linhas pessoais. |
| Testemunho | Obter uma consulta independente atual que corresponda aos recibos, à tentativa e ao estado de seleção observado. Uma resposta antiga isolada não demonstra o estado atual. |
| Decisão | Solicitar separadamente eventual aceite para iniciar uma nova linhagem a partir daquela cópia. Explicitar que a V0 não comprova autenticidade ou completude das operações antigas. O aceite do corte não concede seleção, envio ou retomada de serviço. |

O titular ainda não tem um corte real identificado para decidir. A aprovação anterior cobre o planejamento da custódia. O ensaio usa somente o [protocolo candidato](story-1-1-2-v0-admin-protocol-20261215.md) e o [materializador da amostra](story-1-1-2-v0-materializer-20261215.md).

## Contrato canônico do laboratório

**Recuperação.** O preparador privado gera credenciais e a tentativa antes da captura. Grava a intenção em arquivo exclusivo, confere V0 em leitura e cifra essa mesma origem com AES-256-GCM. O contexto autenticado inclui a versão, a vaga de revisão, a tentativa, o instante de corte, a identidade e o digest da origem e o selo do plano. Restaura em outro inode, exige bytes idênticos e confronta a restauração com a candidata 0018 pelo auditor selado. Cada consulta recompõe essas observações e exige reconciliação em novo processo.

**Declaração de custódia.** O papel simulado de recuperação assina com Ed25519 os bytes UTF-8 de um vetor JSON de strings, na ordem definida por `cutStatement`, sem espaços extras e com um LF final. A primeira posição é `POSTA_TEST_V0_CUT_V1`. Seguem os identificadores de vaga e tentativa, o instante UTC, o identificador de restauração, o selo do plano, compromissos SHA-256 da origem, cópia cifrada, restauração, candidata e recibos. Cada identidade física resume dispositivo, inode e tamanho. A data de revisão é calculada somando 30 dias ao corte. Os marcadores fixam a ausência de histórico autenticado, a situação simulada dos ingressos, dos arquivos auxiliares e da seleção, a política de revisão e a decisão pendente. O verificador reconstrói os bytes e recusa qualquer diferença, inclusive versão, campo extra ou declaração de aprovação.

**Testemunha.** Outro processo gera seu próprio par Ed25519 e inicializa uma vaga de revisão com identificação aleatória, revisão zero e registro vazio explícito. Recebe a declaração assinada, sem acesso necessário ao SQLite de origem, às credenciais ou à chave de recuperação. Verifica a assinatura e o escopo. A resposta assinada sob o domínio distinto `POSTA_TEST_V0_REVIEW_WITNESS_V1` vincula a vaga, a transição de revisão 0 para 1, o digest da declaração assinada, as duas identidades de chave e a decisão pendente. O processo pai preserva os identificadores e a declaração original para confronto. As assinaturas atestam atos do ensaio e não autenticam transações V0.

**Concorrência e recuperação.** Antes de assinar, a testemunha adquire `BEGIN IMMEDIATE`, exige uma única vaga vazia e registra a reserva com criação exclusiva em arquivo separado. Só a atualização condicional da revisão zero pode gravar o recibo. Após falha, consultar a mesma tentativa. Uma reserva sem commit confirmado impede uma segunda assinatura. Uma confirmação já registrada permite reler somente os mesmos bytes para a mesma declaração. A vaga representa o registro da evidência. Nunca seleciona uma geração nem simula que houve um predecessor real.

## Checklist e resultados

- [x] V13 e V16. Recusar testemunho ausente, chave de papel trocada, assinatura cruzada, aprovação inventada, marcador de situação ou bytes incompatíveis e alteração das referências. Conferir o estado em processo novo após perda da resposta.
- [x] V14. Duas tentativas distintas disputaram a mesma vaga. Uma única declaração foi registrada.
- [x] V15. Interromper antes e depois do commit da testemunha. A primeira interrupção preserva a reserva incerta. A segunda permite recuperar o recibo existente sem nova assinatura.
- [x] V17. Restaurar o SQLite da testemunha à versão vazia preservando a reserva independente. A consulta falha e uma nova assinatura é recusada. Adulteração da intenção ou do arquivo cifrado e troca de inode da restauração ou da candidata, mesmo com bytes idênticos, também falham.
- [ ] Revisão independente de QA e avaliação do protocolo pela arquitetura e pelo PO. Permanecem fora do ensaio os controles reais de acesso, custódia externa, contenção contínua, evidência de ausência de predecessor, fechamento dos pedidos em trânsito e decisão do titular.

**Limites.** A testemunha confirma uma declaração limitada e assinada. Ela não lê o banco para comprovar por conta própria contenção ou ausência de seleção. Essas condições são premissas explícitas do laboratório. Os processos compartilham o mesmo usuário e host. A chave da cópia permanece na memória do preparador. A reserva e o banco estão em arquivos distintos no mesmo host. O teste não cobre restauração simultânea de todos os registros, perda completa do preparador, adulteração por escritor privilegiado, troca e reposição de arquivos entre leituras, relógio confiável ou queda de energia. O contrato não emite autorização do titular.

## Reprodução e File List

Node 26.14.0. Os 37 testes da família V0 passaram sem skips, incluindo três deste recorte. Lint dirigido aprovado.

```sh
node --test tests/legacy-v0-*.test.mjs tests/qa-legacy-v0-*.test.mjs
./node_modules/.bin/biome lint tests/helpers/legacy-v0-{admin-contract,review-witness}.mjs tests/legacy-v0-admin-review.test.mjs
```

| Arquivo | SHA-256 |
| --- | --- |
| [tests/helpers/legacy-v0-admin-contract.mjs](../../tests/helpers/legacy-v0-admin-contract.mjs) | `04454d995f3f4eb93fdd8c138d671b836f90147aac8b98d73b4c600860999560` |
| [tests/helpers/legacy-v0-review-witness.mjs](../../tests/helpers/legacy-v0-review-witness.mjs) | `3ed273f1f2d9ea0969944a673e79eb183f9350dafc9326d96b025fa32158318b` |
| [tests/legacy-v0-admin-review.test.mjs](../../tests/legacy-v0-admin-review.test.mjs) | `175a02ab505b6f56074b27fd8fa89c57ab9f7b41581ab11ed61da0ca3b4274ad` |
| `docs/qa/story-1-1-2-v0-admin-review-20261215.md` | Este relatório |
