# Story 0.5 — unicidade de keyId (2026-11-04)

Correção local e parcial do contrato ADR-011 §41: a identidade `(installation, purpose, key_id)` é única entre épocas. A criação valida o índice e rejeita estado legado ambíguo sem escolher nem reescrever registros. A vinculação de material é verificada dentro da transação; uma rotação legítima usa outro keyId e preserva a leitura histórica.

Evidência sintética: testes dirigidos de spool, replay e envelope passaram 40/40, incluindo processos concorrentes, reabertura em disco, isolamento entre tenants, rotação, estado legado duplicado e índice homônimo inadequado. A saída da suíte completa registra 229/229 aprovados; o invólucro zsh terminou com erro depois do teste por tentar atribuir à variável somente leitura `status`, portanto esse código de saída não é evidência de aprovação do invólucro. Lint e typecheck passaram; build passou antes da última alteração no código de spool.

SHA-256:

- `server/intake/spool-store.mjs`: `63a58cd8e0fbd472142f4553dbb6a0bf6b1c0498539b408c4b8f8d852379559a`
- `tests/intake-spool-store.test.mjs`: `cda5e532561af6634cb642ea6019992663170a4f1aef546e5c1c9b7e52e4de8e`

Não foi executada migração de dados reais, nem acessados ambiente operacional, provedor ou rede. Estes testes não comprovam fencing, atestação externa, operação em produção ou conclusão da Story 0.5; permanece necessária revisão independente e implementação dos demais critérios.
