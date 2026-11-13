# Leitor local de auditoria de aprovações

O script `scripts/approval-audit-readonly.mjs` consulta uma revisão pelo ID da campanha e da revisão usando SQLite somente leitura e uma sessão existente. Verifica integridade, ledger/checksum e schema `0002`, deriva a organização do usuário da sessão e não carrega o servidor, worker ou adaptador de email. O resultado contém conteúdo congelado por allowlist e contagens, sem lista de destinatários ou configurações brutas. Erros não exibem caminhos, sessão ou conteúdo.

O comando exige caminho explícito e recebe `{"session":"..."}` no stdin, nunca em argumentos. O processo deve ser executado em terminal e ambiente privados; sua saída contém dados de campanha e não deve ser encaminhada a logs compartilhados. A sessão precisa ser obtida pelo fluxo autenticado normal antes da contenção, ter validade suficiente e ser transmitida com segurança; o leitor não cria nem renova sessões. Em caso de dúvida, não copie tokens para arquivos ou histórico de shell.

```text
node scripts/approval-audit-readonly.mjs <banco-isolado.sqlite> <id-campanha> <id-revisao>
```

Este é um componente local de auditoria, não um procedimento concluído de rollback. Até haver prova de contenção do processo anterior, compatibilidade do artefato real anterior e restauração com manifesto em cópia, não iniciar binário anterior sobre a base operacional nem declarar rollback funcional aprovado. O teste isolado exercita autenticação e isolamento, recusa de escritas por SQLite read-only, reinício, restauração por cópia SQLite e recusa de checksum divergente; não valida implantação ou transmissão real.
