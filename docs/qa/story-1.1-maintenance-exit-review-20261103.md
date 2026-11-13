# Revisão independente — contenção e saída de manutenção, Story 1.1

**Data:** 2026-11-03  
**Escopo:** revisão parcial de recuperação forward; fixtures locais e conexões em memória  
**Veredito para prontidão operacional:** **FAIL**. Esta revisão não é gate formal da story nem autoriza implantação, migração operacional ou envio.

## Achado HIGH — desconexão HTTP pode produzir lease órfão remotamente

O middleware em `server/app.mjs` obtém lease durável antes do parser/autenticação e o libera somente no evento `finish` da resposta. Uma desconexão antes de `finish` não libera o lease. Em um servidor local de fixture, um cliente sem sessão enviou `POST /api/auth/login` com `Content-Length: 100` e apenas `{`, depois encerrou o socket. Após esperar a desconexão, `maintenanceStatus` registrou um lease; `activateMaintenance` retornou `active: true`, `leases: 1`, `processing: 0`, `drained: false`. Não houve provedor nem mensagem externa.

Como ainda não há mecanismo operacional para reconciliar leases órfãos, uma única conexão interrompida pode impedir a drenagem e a recuperação. A reprodução não demonstra extração de dados ou envio indevido. **Correção:** rastrear a conclusão efetiva das operações, inclusive abortos do parser e de handlers; liberar somente quando comprovadamente não houver trabalho assíncrono ainda executando. Não apagar indiscriminadamente em `close`: isso poderia declarar drenagem enquanto um handler continua. Testar abortos antes/durante/depois do parser, durante handler assíncrono e na fronteira com ativação, com múltiplos processos e tempos limitados.

## Achados adicionais

- **HIGH — retomada operacional inexistente:** `tests/helpers/maintenance-resume-prototype.mjs` é apenas teste e aceita um verificador sintético. Não existe comando de saída para produção, atestador de fencing ou reconciliação de leases legados. `drained` conta apenas leases cooperantes e jobs `processing`; não comprova exclusão de escritores externos ou hosts antigos. A ADR-007 exige evidência verificável, auditoria e checks atômicos antes da saída.
- **MEDIUM — indisponibilidade de descadastro e feedback:** com manutenção ativa, testes locais retornaram `503` em `GET /u/token`, `POST /u/token/one-click` e `POST /webhooks/ses`. Não se comprova que o cliente de descadastro repetirá a solicitação nem que todos os eventos serão recuperados. Precisam existir procedimento, evidência de reconciliação e testes para solicitações/eventos não processados antes da retomada. A ADR-007 já registra esse limite.
- **MEDIUM — identidade do operador de ativação:** `scripts/maintenance-control.mjs activate --actor` aceita texto autodeclarado. Ele pode produzir uma trilha informativa, mas não prova identidade autenticada. O script de inspeção autenticada não converte esse campo em prova de autoria.
- **Limite de fronteira:** uma chamada já admitida pode permanecer ativa após ativar manutenção; o lease e job `processing` precisam impedir `drained` até término e um resultado ambíguo não pode ser repetido automaticamente. A validação cobre transporte sintético, não provedor real nem processos que ignoram o protocolo.

## Verificações

`node --test tests/maintenance-containment.test.mjs tests/maintenance-inspect-auth.test.mjs tests/maintenance-resume-prototype.test.mjs tests/forward-recovery-drill.test.mjs`: **8/8 PASS**, sem skips. Os testes usam dados sintéticos e não incluem o aborto HTTP descrito acima. A saída de manutenção testada é protótipo em `tests/helpers`; nenhum resultado deste relatório deve ser interpretado como atestação de fencing.

## Proveniência dos arquivos inspecionados

| Arquivo | SHA-256 |
| --- | --- |
| `server/maintenance.mjs` | `133274a6e25c7de9bdbfae8a0aa3b233781dd37b20fef9c20d92109338455d7c` |
| `server/app.mjs` | `8128db40591db5e317a60d7b39f23224cfee1d38c389ca44f3169c8e23eec43c` |
| `server/index.mjs` | `6508f2975398fe8562d1c3525f583efcb44b3a8fd6cd7e7171fe87606870f26d` |
| `server/db.mjs` | `96854181934fc879d8f66a4e3c58a3344611efd48cff49074b1a61b24c93fd4a` |
| `server/migrations/runner.mjs` | `37562760303078c2fca6e3434974b226d0010790290d028e24927399a5ddc17d` |
| `scripts/maintenance-inspect-auth.mjs` | `d35ec83bb6e98c29c0813ae490b901286248cb12583c1edf2e5af23352fbcc83` |
| `scripts/maintenance-control.mjs` | `d3c7a58f0a33c8ec70546b1fba3860b1dbe5cab5dd2a6c7a792cfa9d66906ca5` |
| `tests/helpers/maintenance-resume-prototype.mjs` | `5024a021d73b81f0380a86c533b2a1fd922b629eca1f6df08a11bcc53d19c01b` |

Nenhum banco operacional, `.env`, provedor externo, deploy ou envio foi utilizado. Conexões HTTP do ensaio foram exclusivamente loopback. Os hashes identificam os bytes observados; mudanças posteriores exigem nova revisão.
