# Inventário Linux — rechecagem independente

**Data:** 2026-11-05  
**Resultado:** PASS parcial nos dois achados da [revisão anterior](host-inventory-independent-20261105.md); não constitui liberação operacional.  
**Escopo:** leitura estática, testes herméticos e diretórios temporários. Nenhum host operacional ou recurso AWS foi consultado.

## Resultados

- O caminho com ancestral simbólico é recusado como `ancestor_not_directory_or_symlink`, sem classificar o arquivo ou sua montagem. Em reprodução independente com caminho físico resolvido e `mountinfo` sintético, a montagem física foi identificada como `tmpfs` somente leitura, enquanto o alias permaneceu desconhecido. O conjunto de testes também cobre ancestral ausente/inacessível, alteração observada de identidade e montagens sobrepostas ambíguas.
- A saída padrão agora é lida por `selectors` em chunks, com limite durante a leitura; stderr é descartado, stdin fica fechado e o processo inicia em nova sessão. Testes independentes confirmaram saída exatamente no limite, recusa com um byte excedente e timeout. Um processo de fixture que criou um filho e excedeu o prazo foi encerrado junto com o filho no ambiente local; isso não demonstra contenção de processos que deliberadamente escapem do grupo ou comportamento em todos os hosts.
- As chamadas construídas pela CLI continuam limitadas a consultas `systemctl show`, `docker ps` e `docker inspect`, com IDs Docker validados e sem shell. O relatório permanece com `ready: false` e sem coleta de ambientes, linhas de comando ou caminhos de descritores. A revisão não executou essas consultas contra a infraestrutura da RH Cursos.

## Limites remanescentes

As comparações de identidade antes/depois são observações e não eliminam TOCTOU, bind mounts, acesso privilegiado ou substituição entre verificações. A varredura não comprova ausência de processos ou descritores em outros namespaces, hosts ou sob permissões indisponíveis; IMDS permanece não testado. A enumeração de PIDs e FDs ainda materializa listas antes de conferir seus limites, e não constitui garantia estrita de memória sob um `/proc` excessivamente grande. O limite de stdout e os testes de encerramento não são prova de isolamento do host ou fencing.

## Verificação e hashes

`node --test tests/posta-host-inventory.test.mjs`: **1/1, exit 0**, executando o conjunto Python de 12 casos. Ensaios adicionais utilizaram somente Python, subprocessos locais descartáveis e fixture de filesystem; nenhuma alteração operacional foi feita.

| Arquivo | SHA-256 |
| --- | --- |
| `scripts/posta_host_inventory.py` | `5ff644413b3c2bd256c2b39e05a3ae69f0d6bed7bdf2fd4832893099bebe89cf` |
| `tests/posta_host_inventory_test.py` | `6da187d0d3e77821aa0d69d7674c6b670d12987b5e42ce0152b9af7ce65a59f1` |

O instrumento ainda não foi ensaiado no servidor real. Nenhuma conclusão deste parecer autoriza implantação, alteração AWS ou envio.
