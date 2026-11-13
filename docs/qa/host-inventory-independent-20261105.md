# Inventário Linux — revisão independente parcial

**Data:** 2026-11-05  
**Resultado:** CONCERNS; não executar como prova de isolamento ou prontidão.  
**Escopo:** leitura estática, teste existente e diretórios temporários sintéticos. Nenhum host operacional ou recurso AWS foi consultado.

## Achado: caminho com ancestral simbólico pode reportar montagem errada

`inventory()` exige caminho absoluto normalizado, mas `_target_identities()` só aplica `lstat` ao último componente. Se um diretório ancestral for symlink, a identificação do arquivo acompanha esse ancestral enquanto `mount_inventory()` compara literalmente o caminho não resolvido com `mountinfo`. O relatório pode associar ao banco um filesystem ou um modo de montagem que pertencem ao caminho do link, e não ao arquivo efetivamente aberto.

**Reprodução independente:** fixture temporária com `alias → physical`, banco regular em `physical`, e `mountinfo` sintético que declara `/` como `rootfs,rw` e `physical` como `tmpfs,ro`. Para `alias/posta.sqlite`, `_target_identities()` reconheceu o banco regular e `mount_inventory()` retornou `rootfs` e `read_only: false`, com `reason: null`; para o caminho físico, retornou `tmpfs` e `read_only: true`. O teste demonstra uma divergência de classificação sob dados sintéticos, não comprova que o servidor real tenha symlink ou montagem nesses estados.

**Correção recomendada:** identificar e recusar caminhos com componentes simbólicos, ou resolver e verificar a identidade e a montagem do caminho efetivo com uma estratégia documentada e protegida contra substituição. Se não houver prova suficiente, devolver `null` com motivo; nunca converter incerteza em `read_only: false`. Cobrir symlinks ancestrais, montagens aninhadas, diretório removido/trocado e falhas de permissão. Mesmo com essa correção, uma inspeção por caminho não elimina TOCTOU ou comprova fencing.

## Outros limites observados

- As chamadas declaradas de `systemctl` e `docker` são de leitura, com argumentos fixos, sem shell; o comando Docker usa apenas IDs validados na segunda consulta. A revisão não executou esses comandos contra o host.
- A ferramenta não lê `environ` ou `cmdline`, não imprime caminhos de descritores e mantém `ready: false`. Isso não prova ausência de caminhos sensíveis em todas as plataformas ou saídas inesperadas.
- `subprocess.run(..., capture_output=True)` armazena a saída inteira antes de verificar o limite de 131072 bytes. O timeout limita duração, mas não limita memória de uma resposta excessiva durante a coleta. Recomenda-se leitura limitada durante a execução, mantendo captura e encerramento seguros.
- A varredura de descritores é limitada por tempo e contagem após obter as entradas; permissões, namespaces, processos de curta duração, alterações concorrentes e máquinas externas continuam fora da prova.

## Testes e proveniência

`node --test tests/posta-host-inventory.test.mjs` retornou **1/1, exit 0**; o wrapper executa seis testes Python. A reprodução acima usou somente arquivos e `mountinfo` fictícios em diretório temporário. A checagem de symlink ancestral não fazia parte dos testes existentes.

| Arquivo | SHA-256 |
| --- | --- |
| `scripts/posta_host_inventory.py` | `a1ec8bf42c0ac882227bb47ad519d86db4aab0d4b59b9436158e5e6368f3148e` |
| `tests/posta_host_inventory_test.py` | `03dad0594d509151e44cfa768da0b67e101cda4ac24f80db6343e61078e05f86` |
| `tests/posta-host-inventory.test.mjs` | `85229a150c8e52f0deda51092c0efab9fd40f557d5cd2c391e3ddfe08988367e` |

A ferramenta ainda não foi executada no servidor da RH Cursos. Este parecer não aprova migração, envio, acesso à AWS ou alteração do ambiente operacional.
