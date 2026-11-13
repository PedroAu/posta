# Story 0.4 — revisão parcial de reinício e IPC

**Data:** 2026-11-03  
**Veredito:** CONCERNS — evidência parcial; não é gate formal nem aprovação para uso operacional.  
**Escopo:** helper e testes sintéticos do índice de tokens, somente arquivos temporários.

## Evidência examinada

| Arquivo | SHA-256 revisado |
| --- | --- |
| `tests/helpers/synthetic-token-index.mjs` | `4c79a63f46b851b222e952d5921451e676a23a8075ac33db1b2aa76aadf97a97` |
| `tests/synthetic-token-index.test.mjs` | `18d67babf9adc250404a492448069ac8463fd3053f0729f0cde614437450abc2` |
| `docs/qa/story-0.4-token-index-partial-20261103.md` | `161af1ce30f225f1b077e3a234c8cd90e68f53fe338469a990f9ff1a5dbbd124` |

Os hashes no primeiro bloco de ensaio de reinício da evidência parcial são anteriores aos arquivos ora revisados e não os comprovam; atualizar a evidência quando os bytes estabilizarem. Story está `InProgress`.

## Verificações

`node --test tests/synthetic-token-index.test.mjs` terminou com **10/10 PASS**, sem testes ignorados. Os dois testes de reinício executam filhos em PIDs distintos; cobrem fronteiras de falha injetadas, identidade do diretório e arquivo adulterada, instalação, chave, key-id e geração divergentes. Os demais cobrem HMAC, isolamento básico, colisões, corrupção física e conteúdo preservado anterior a rename em uma mesma execução. Não reexecutei lint, typecheck, suíte completa ou build nesta revisão.

O supervisor usa IPC Node e não coloca chave/token nos argumentos ou ambiente do filho. A saída é capturada e qualquer stdout/stderr do filho causa falha. O teste de ausência de logs também intercepta `console.log` no processo pai. Essa evidência não cobre todas as fontes possíveis de logs, arquivos temporários do SO, inspeção de memória ou um host não confiável.

## Lacunas e limites

1. **Isolamento externo não repetido para esta story.** O parecer arquitetural pede o gate de isolamento da 0.3; não encontrei evidência de sua execução para os bytes de 0.4. As verificações `lstat` de diretório e arquivo não provam qual inode SQLite abriu durante uma troca concorrente. O supervisor, filhos, código de teste, host e daemon são confiáveis; não concluir resistência a código hostil com o mesmo UID nem aplicar esta solução à produção.
2. **Mensagens IPC adversariais e aliases entre processos:** o teste atual adultera seis valores do request, mas não cobre mensagem ausente, estrutura malformada, arquivo ausente, symlink/hardlink ou fixture de outra instalação na reidratação. O worker recebe mensagens de seu pai por IPC e confia na identidade fornecida; o canal não constitui autenticação contra um supervisor malicioso. A entrada de worker é executável por processo que crie esse canal e conheça o protocolo; isso é aceitável somente sob a fronteira sintética explicitamente confiável, não como API operacional.
3. **Reinício com geração anterior:** os casos multiprocesso começam com índice ausente e esperam indisponibilidade antes do rename. A preservação de geração anterior existe em teste no mesmo processo; falta combiná-la ao encerramento e reidratação em processos distintos.
4. **Falhas físicas:** as falhas de escrita, commit e sync no ensaio de reinício são injetadas, não EIO físico. `fsync` retornando sem erro não prova durabilidade a queda de energia. O parecer solicita erro real controlado quando suportado ou resultado `NOT VERIFIED`; nenhuma prova foi registrada.
5. **Saída global anterior:** a própria evidência registra 171/172 e build não executado naquela rodada. Não deduzir que foi corrigido sem reexecução após os hashes finais. As mudanças de helper/testes tornam relatórios anteriores históricos.

## Encaminhamento

Completar testes de IPC malformado/ausente, aliases e arquivo alterado, reinício com geração anterior, e registrar o teste isolado e a condição da prova de I/O real. Reexecutar testes e os quatro gates nos bytes finais. Após estabilização, submeter à revisão arquitetural e QA formal; não promover a Story 0.2 nem inferir receptor, ACK ou segurança de chave operacional desta prova.
