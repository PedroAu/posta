# Gate arquitetural — Story 0.3

- **Data:** 2026-11-03
- **Veredito:** **FAIL** para o isolamento exigido em AC1.
- **Revisão:** manual, em fixtures sintéticas; CodeRabbit desabilitado.
- **Story:** `docs/stories/0.3.story.md`, estado observado `InReview`.

## Achado bloqueante — hardlink contorna isolamento de arquivos

`validatePaths` em `tests/helpers/synthetic-intake-spool.mjs` verifica `realpathSync(path) === join(folder, basename(path))`. Essa verificação detecta symlink, mas `realpath` não revela que dois hardlinks compartilham o mesmo inode. Não há validação de `stat.nlink`, identidade de inode ou criação exclusiva do par. Assim, o helper aceita arquivo de fixture preexistente vinculado fisicamente a outro arquivo fora do diretório exclusivo; não satisfaz AC1, que restringe os bancos a arquivos criados sob o diretório temporário exclusivo por teste.

**Reprodução executada:** criei duas fixtures temporárias, cada uma com bancos e mesma identidade sintética; encerrei as conexões, substituí somente o `spool.sqlite` da fixture B por um hardlink para o `spool.sqlite` da fixture A, abri B e registrei uma intenção fake. Ao reabrir A, sua contagem de intenções era `1`. O helper aceitou o caminho B apesar de mutar os bytes compartilhados com A. Nenhum dado operacional foi acessado; as fixtures foram descartadas.

**Correção exigida:** garantir criação/autoria exclusiva dos arquivos e recusar aliases físicos, incluindo hardlinks e substituição entre verificação e abertura; testes de regressão devem demonstrar falha fechada em links externos, arquivos preexistentes e pares que compartilhem inode, sem alterar a fixture de origem. Se a garantia depender de pressupostos de controle do diretório e de corrida, documentá-los e testá-los sem afirmar segurança mais forte.

## Pontos revisados

- Frame usa prefixos de comprimento u32 big-endian por campo e domínio versionado; vetor independente e bytes UTF-8/opacos foram examinados.
- SNS deduplica pelo par tópico/mensagem na instalação, preserva original em conflito e impede `clean`; HMAC usa chave efêmera e token não aparece no spool nos testes.
- Replay utiliza commits distintos com marcador/efeito no banco principal e só então marca spool; falhas injetadas e reabertura foram exercitadas nos testes.
- Vínculo de destinatário é validado no replay; isolamentos de instalação/tenant são testados em caminhos comuns. O hardlink acima demonstra uma lacuna no isolamento físico dos arquivos.
- A presença de conflito não impede o replay ou uma resposta de duplicata do registro original: reproduzi conflito `accepted:false`, seguido de replay `applied:true` e novo registro idêntico `accepted:true`, enquanto `clean:false`. AC3/AC6 exigem conflito bloqueante e proíbem declarar estado limpo; o efeito exato sobre replay e aceitação posterior deve ser explicitado antes de reutilizar este harness para 0.2. Esta observação não é evidência de emissão HTTP: não há receptor.
- Não há integração de runtime/receptor; o resultado não demonstra assinatura SNS, durabilidade física, fencing, retenção, produção ou autorização de envio.

## Verificação e proveniência

`node --test tests/synthetic-intake-spool.test.mjs`: **13/13 PASS**, exit 0; esses testes não cobrem hardlinks. A evidência de lint, typecheck, 160 testes e build pertence ao registro de desenvolvimento, não foi reexecutada neste gate. Hashes SHA-256 revisados:

| Arquivo | SHA-256 |
| --- | --- |
| `tests/helpers/synthetic-intake-spool.mjs` | `a390c13c45e683d7199c059e9f023f98f9e9810a7eb63fc07ce5360d6c6fbd5b` |
| `tests/synthetic-intake-spool.test.mjs` | `9892220bb22c5baa1667859a3d07071019d3b92d0c0815d641972665cd1bc7fe` |
| `docs/stories/0.3.story.md` | `b40b273d664818b10277620626ea25638f55c3e30d474cdbc01b3c13d8141d19` |

Esta revisão não alterou story, código, ambiente, dados operacionais, produção ou provedores. A story deve receber correção e novo gate para os bytes modificados.
