# Isolamento específico da credencial AWS do diagnóstico

**PASS somente das sondas específicas.** A credencial sintética foi observada no namespace real de `posta-provider-diagnostics.service` com UID 23108, GID 0 e modo 0400. A fonte administrativa tinha root:root e modo 0400. O próprio UID do diagnóstico conseguiu abrir e ler um byte; nenhum byte, chave, token ou conteúdo foi impresso.

As sondas entraram nos namespaces de montagem reais do coordenador e da aplicação e conservaram seus UID, GID e grupos suplementares. Ambos receberam `ENOENT` ao tentar o LoadCredential privado do diagnóstico e `EACCES` ao tentar a fonte administrativa. Para a fonte, o erro comprova negação de acesso; DAC e mascaramento de caminho podem contribuir, portanto não atribuímos exclusivamente a DAC.

O [JSON](provider-diagnostics-credential-isolation-20261202.json) preserva resultados, metadados, manifestos e hashes. Este ensaio completo terminou com código 1 porque a sonda genérica anterior de credencial do coordenador não passou; o journal também registra a contenção de processo fora da lista permitida no host após as sondas. Os processos adicionais de teste usam os UID dos serviços e podem disparar essa proteção. Isso não é promovido a PASS da composição nem substitui os três ensaios anteriores: o resultado aceito aqui é estritamente a leitura permitida ao papel correto e recusada aos dois consumidores.

Não houve acesso AWS, alteração de credencial real, envio nem processo de fixture deixado ativo. Logs: `/tmp/posta-diagnostics-credential-isolation1.log` e `/tmp/posta-diagnostics-credential-isolation1-journal.log`.
