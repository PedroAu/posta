# Story 0.4 — contrato de ensaio de reinício de fixture

**Data:** 2026-11-03  
**Estado:** proposta arquitetural para implementação e revisão; não comprova AC7 nem uso operacional.

## Evidência e problema

O helper usa `WeakMap` em memória para associar uma capacidade ao diretório, instalação e inodes dos arquivos. Reabrir SQLite na mesma execução não demonstra reinício: após encerrar o processo não há uma capacidade válida para consultar a geração. A Story 0.4 exige fixtures sintéticas temporárias (AC1), reabertura após falhas e reexecução determinística (AC5/AC7). A solução não deve adicionar uma função pública que aceite um caminho de banco escolhido por quem chama.

## Contrato recomendado: supervisor sintético e processos descartáveis

1. Um supervisor de teste confiável cria a fixture com `mkdtemp`/modo privado, um identificador aleatório de fixture e uma chave de teste em memória; cria também dois bancos de nomes fixos sob esse diretório, não um caminho escolhido por terceiro. Executa tudo sob o gate de isolamento da Story 0.3, sem mounts de dados operacionais ou rede. O supervisor é parte confiável do teste e permanece vivo enquanto cada processo de trabalho é encerrado e substituído.
2. Antes de iniciar o primeiro filho, o supervisor registra em memória instalação, ID aleatório, caminho canônico da raiz e identidade `(dev, ino)` do diretório e de cada arquivo fixo já existente. Entrega a cada filho o mínimo necessário por IPC privado/descritores herdados: ID, identidades esperadas e chave sintética; nunca por argumento, ambiente, log ou arquivo persistido. O canal é fechado após entrega; não serializar o objeto `WeakMap` como se ele sobrevivesse ao processo.
3. Um adaptador **exclusivo de testes** reconstrói uma nova capacidade local somente a partir da mensagem recebida por esse canal e de uma raiz temporária criada e mantida pelo supervisor. Não exponha um comando, endpoint ou API operacional que converta caminho arbitrário em capacidade. Fixar nomes `source.sqlite` e `index.sqlite`; rejeitar caminhos absolutos/relativos fornecidos para arquivos, `..`, symlinks, hardlinks (`nlink != 1`), diretório/arquivos ausentes quando exigidos, identidades ou instalação divergentes e arquivos inesperados. Validar `lstat` e identidade antes e depois da abertura/reabertura; não seguir aliases.
4. O primeiro filho constrói/publica e encerra; o supervisor verifica exit code e captura stdout/stderr redigidos. Um segundo processo distinto recebe nova capacidade derivada da mesma fixture e **mesmas chaves sintéticas explicitamente injetadas**, abre o índice existente e resolve a geração esperada. A chave não é recuperada de disco: recuperação de chave real não é escopo. Após cada fronteira de falha, executar novo filho e verificar identidade, schema, digest, contagem e `integrity_check`; após rename sem confirmação de sync, verificar estado observado e manter resultado original `uncertain`, nunca reinterpretá-lo como sucesso durável.
5. O supervisor só limpa o diretório que criou, após verificar identidade e ausência de substituição, e apenas após ambos os filhos terminarem. Não usar globs ou caminhos não validados para limpeza.

## Cobertura mínima

- Provar IDs/PIDs diferentes e encerramento do primeiro filho antes do segundo; gerar `gen-a`, reiniciar e obter o destinatário sintético esperado; geração errada, instalação errada e chave ou `key_id` errados falham fechados.
- Repetir para falhas antes de commit, após commit, após validação, antes de file sync, antes de rename, após rename e falha de directory sync. Antes do rename, anterior válido ou indisponibilidade; depois do rename, estado incerto, sem aceitar estágio `building`.
- Rejeitar capacidade falsa/IPC ausente ou adulterado, fixture ou inode de outra instalação, hardlink/symlink, arquivo ausente/corrompido, substituição detectada, contagem/digest inválidos e mapeamento de tenant/destinatário inconsistente. Não incluir token/chave/destinatário no log capturado.
- Demonstração de falha **injetada** é evidência de fluxo, não erro físico. Complementar com erro real e controlado de escrita ou sync quando suportado pelo host/contêiner, com exit e errno observados; caso a plataforma não permita induzi-lo de forma determinística, registrar `NOT VERIFIED`, não declarar falha real PASS. Execução bem-sucedida de `fsync` verifica somente retorno da chamada; não comprova sobrevivência a queda elétrica ou garantias do armazenamento.
- Executar testes dirigidos, lint, typecheck, suíte e build nos bytes finais; registrar hashes dos scripts/fixtures, plataforma e limites. QA deve revisar a prova e a ausência de logs sensíveis.

## Ameaças e limites

IPC e identidades conferem escopo **dentro do supervisor confiável**, não são uma credencial operacional nem protegem contra código hostil no mesmo UID ou contra comprometimento do supervisor/host/daemon. `lstat` antes/depois não prova qual inode SQLite abriu em toda corrida; a garantia contra substituição concorrente depende do isolamento externo medido e da ausência de escritores não confiáveis durante o teste, conforme gate 0.3. Um descritor de diretório, `/dev/fd` ou hardlink não prova por si só o caminho de arquivos WAL/SHM. Em caso de impossibilidade de criar essa fronteira, AC7 permanece sem prova; não adaptar a story para alegar segurança inexistente.

**Decisão:** usar o supervisor como mecanismo de reidratação sintético explícito; implementar e submeter a QA. Não há alteração de receptor, gerenciamento de chaves, retenção, sistema operacional publicado, dados reais ou autorização de envio.
