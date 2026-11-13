# Parecer arquitetural — isolamento das fixtures da Story 0.3

- **Data:** 2026-11-03
- **Estado:** proposta para implementação e revisão; não é gate PASS
- **Escopo:** exclusivamente harness sintético da Story 0.3; não é arquitetura de segurança operacional da 0.2.
- **Fontes locais:** [Story 0.3](../stories/0.3.story.md), [gate FAIL](story-0.3-architect-gate-20261103.md), [evidência do rework](story-0.3-synthetic-spool-evidence-20261103.md), `tests/helpers/synthetic-intake-spool.mjs` e respectivos testes.

## Conclusão

O rework fecha os casos observáveis de arquivos preexistentes, links e troca de caminho, mas **não demonstra o inode efetivamente aberto pelo SQLite**, nem impede um processo que possa alterar o diretório de trocar o arquivo entre a verificação e o uso. Portanto, não se deve transformar a checagem por `lstat` em garantia contra corrida. A solução recomendada para o AC1 é combinar **capacidade interna de fixture e isolamento verificável do ambiente de teste**, mantendo os dois bancos físicos distintos e a reabertura exigida. Sem os controles desse ambiente, registrar o resultado como ensaio local sob pressupostos, não como prova adversarial.

Isto não muda o AC1 nem elimina seus testes de aliases. A story exige arquivos SQLite criados sob diretório temporário exclusivo por teste; não exige que o helper seja um sandbox hostil ou componente de produção. O gate anterior adicionalmente solicitou tratar substituição entre checagem e abertura. A proposta trata esse cenário **impedindo que agentes não confiáveis alcancem o namespace da fixture**, e não afirmando que `lstat` elimina TOCTOU.

## Evidência e fundamentos

1. `openOne` cria um arquivo com `O_EXCL`/`O_NOFOLLOW`, fecha esse descritor e depois abre o caminho em `DatabaseSync`; as validações seguintes observam o caminho, não o descritor interno SQLite. A janela entre validação/abertura e uma operação SQL permanece. Os objetos `spool` e `main` são expostos ao chamador, permitindo operações que não atravessam `validatePaths`.
2. `mkdtemp` e modo privado isolam usuários diferentes sujeitos ao controle do sistema operacional; **não excluem processos concorrentes do mesmo UID** nem o próprio teste. A registry JavaScript é por processo e não é fencing. Um teste que intencionalmente cria link/renomeia dentro da fixture é controlado e deve continuar podendo demonstrar recusa; não demonstra ausência de invasor concorrente.
3. SQLite adverte que renomeação/remoção enquanto aberto ou múltiplos nomes para o mesmo arquivo podem quebrar a associação ao journal/WAL. Portanto, `/dev/fd`, hardlinks ou renomear um arquivo aberto não são substitutos aceitos sem VFS específica e prova de semântica de WAL. [SQLite: corrupção por renomeação e múltiplos links](https://www.sqlite.org/howtocorrupt.html), [SQLite: formato WAL](https://www.sqlite.org/fileformat.html).
4. Dois bancos `:memory:` não satisfazem a reabertura de **arquivos** e a prova de dois commits/arquivos WAL independentes; podem ser usados somente em testes adicionais. Um VFS próprio que vincule abertura a descritores e proteja WAL/journals é alternativa técnica, mas requer implementação e auditoria específicas; não deve ser presumido disponível via `DatabaseSync` nem introduzido implicitamente.

## Desenho proposto

### A. Superfície restrita do harness

- `makeFixture` deve ser a única origem dos caminhos e retornar uma capacidade opaca registrada para a fixture; a API pública não aceita caminhos arbitrários de entrada. O diretório e ambos os arquivos devem ser criados pela própria fixture, em diretório temporário privado e com criação exclusiva; recusar symlink, arquivo preexistente, `nlink != 1`, pares com mesmo `(dev,ino)` e mudanças detectadas de diretório/arquivo. Validar o par antes e depois da abertura; em qualquer anomalia, fechar e falhar sem remover o objeto substituto.
- Não expor conexões SQLite brutas como parte da interface ordinária. Fornecer operações estreitas de inspeção e injeção controlada de falhas para os testes; se a inspeção bruta for imprescindível, restringi-la a um subprocesso de teste no ambiente isolado e nunca inferir que a API de produção está protegida.
- Uma capacidade e registry do processo são controles de escopo e evitam abertura acidental; não são segurança contra código hostil com as mesmas permissões. Não reutilizar este helper como receptor real.

### B. Gate de isolamento adversarial por fixture

1. Executar a prova adversarial em contêiner/processo isolado **por fixture**, com imagem local verificável, `--network none`, raiz do contêiner somente leitura, sem bind mounts de projeto, credenciais, socket Docker ou banco operacional. Copiar para a imagem/contexto mínimo apenas fontes e dependências necessárias, após inventário; não incluir `.env`, `data/` ou segredos. Usar tmpfs privado por execução para `/tmp`/fixture e controlar tamanho/permissões, UID e cleanup. O processo de teste e eventuais filhos explícitos são os únicos participantes da fixture; filhos controlados devem terminar antes de fechar o gate.
2. Demonstrar por canários, no mesmo contexto de teste: tentativa de abrir caminho de fora da fixture para escrita negada, ausência de rede e de mounts de dados do usuário, diretório de outra execução inacessível/não compartilhado, e ausência de processo paralelo não controlado no namespace durante o trecho testado. O host/daemon, sistema operacional, imagem e execução do próprio teste são **confiáveis**; um administrador do host ou código hostil dentro do próprio teste está fora da garantia. `0700` sozinho não comprova essa exclusão.
3. Manter testes dirigidos: duas fixtures não compartilham device/inode; hardlink cruzado e symlink são recusados antes de qualquer efeito; fonte mantém hash/contagens; preexistente não é aberto/criado por cima; substituições coordenadas antes/depois da abertura e antes da operação falham ou provocam erro seguro; limpeza não remove diretório substituto. Registrar que os testes de substituição observável não provam toda interleaving dentro do processo.
4. Executar falhas entre commits e fechamento/reabertura **no mesmo namespace isolado**, preservando spool/main diferentes, `integrity_check` e recuperação idempotente. Não chamar isso de crash físico nem durabilidade após perda do host.
5. Executar o conjunto Node normal e quatro gates da story. Sem Docker/isolamento operacional disponível ou se qualquer canário falhar, não declarar o gate adversarial PASS: registrar `NOT RUN` e não extrapolar um PASS local. Docker não deve tornar o fluxo normal silenciosamente verde sem essa prova; documentar o comando específico e seu resultado.

Essa alternativa é reproduzível **somente quando os canários e o isolamento são efetivamente executados**. Este parecer não os executou nem aprova o código atual. Outros desenhos de namespace/UID/VFS são aceitáveis se entregarem controles e evidências equivalentes. O diretório exclusivo por fixture deve continuar existindo dentro do ambiente; usar um tmpfs compartilhado por todas as fixtures sem controles não atende à prova entre execuções.

## Conflito e bloqueio

O gate anterior observou `clean=false` após conflito, mas replay e nova duplicata ainda prosseguem. AC3 exige conflito bloqueante e ausência de aceitação do conflito, enquanto AC6 proíbe declarar limpo; o alcance do bloqueio por identidade versus global não está definido com precisão. Recomendo **fail-closed por identidade em conflito**: preservar original e evidência, recusar nova aceitação e replay da identidade até resolução explícita; `clean` permanece false. Definir se identidades sem conflito podem prosseguir é decisão documentada do PO/arquitetura, com testes de repetição, reinício e ausência de perda. Não confundir aceitação sintética com ACK HTTP. Esta recomendação não modifica a story nem resolve a política de produção da 0.2.

## Condições de aceite para novo gate

- Implementação e testes dos itens A/B; hashes dos bytes finais, imagem, comando, resultado e canários disponíveis ao revisor.
- Prova da antiga reprodução com hardlink e dos efeitos observáveis antes/depois; sem fuga para caminhos externos nem alteração da outra fixture.
- Reabertura, commits independentes, HMAC, deduplicação e privacidade preservados; nenhum teste ignorado.
- Semântica do conflito resolvida e coberta; lint, typecheck, testes e build executados sobre os bytes finais.
- Se isolamento não puder ser estabelecido ou se o requisito for interpretado como defesa contra atacante com mesmo UID **dentro** do namespace, manter FAIL e projetar VFS/isolamento mais forte; não trocar arquivos por memória nem afirmar que verificações por caminho resolvem a corrida.

Nenhuma aplicação, banco operacional, configuração de envio ou serviço externo foi alterado por este parecer.
