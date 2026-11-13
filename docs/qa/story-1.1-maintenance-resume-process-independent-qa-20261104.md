# Story 1.1 — QA independente do ensaio de saída em processos

**Data:** 2026-11-04  
**Veredito:** PASS limitado aos cenários sintéticos observados, com ressalvas de robustez do harness; não é gate da Story 1.1 nem liberação operacional.

## Evidência examinada

`node --test tests/maintenance-resume-prototype.test.mjs` terminou com **5/5 testes**, zero falhas e zero skips. Os hashes coincidem com os registrados no [ensaio do desenvolvedor](story-1.1-maintenance-resume-process-fixture-20261104.md):

| Artefato | SHA-256 |
| --- | --- |
| `tests/maintenance-resume-prototype.test.mjs` | `a820f3f71d65b93fdf3aecd52bd1ae8ba9e304c3c09794ec65bb9ee6f3bfc9e8` |
| `tests/helpers/maintenance-resume-prototype.mjs` | `55905dc7f997073611b92699ef741d076481647de7744991776f9a95456fd060` |

Os testes criam banco de fixture sob `mkdtempSync`, inicializam dados sintéticos, abrem conexões distintas e usam subprocessos locais. Não importam runtime de produção nem instanciam provedor; a análise estática não identifica abertura de socket nesses testes. A saída testada fica sob `tests/helpers` e usa callback de verificação fake.

O ensaio observa que uma transação de saída retida impede outra conexão de adquirir imediatamente `BEGIN IMMEDIATE`; após sua conclusão, uma segunda tentativa é recusada e existe uma auditoria. Também exercita ativação e admissão após o bloqueio observado, geração seguinte com lease, e `process.exit(81)` em três pontos: reabertura mostra auditoria e estado revertidos antes de commit e ambos persistidos após commit. Isso demonstra os resultados dessas execuções em SQLite local, não prova todas as possíveis ordens de concorrência, execução em produção ou perda física de energia.

## Ressalva LOW — cleanup e tempo limite dos subprocessos

Nos dois testes concorrentes, só o primeiro subprocesso é guardado no `finally`. Se uma asserção, spawn ou sincronização falhar enquanto o segundo estiver vivo, ele pode permanecer executando; o diretório temporário pode ser removido antes de seu encerramento. Além disso, `once(stdout, "data")` não possui timeout: se um filho falhar sem escrever, o teste pode aguardar indefinidamente. Recomenda-se rastrear e encerrar/aguardar ambos os filhos em `finally` e limitar as esperas; verificar que falha forçada antes de cada marco termina sem processos ou fixtures remanescentes. Essa observação diz respeito à confiabilidade e limpeza dos testes, não demonstra falha da transação ou efeito em runtime.

## Limites preservados

O comando usa `process.exit`, não prova `SIGKILL`, falha de energia, EIO ou comportamento de outro filesystem. O callback fake, o lock consultivo e a contagem de leases não comprovam fencing de versões antigas, domínio de credenciais ou conexões já abertas, identidade autenticada operacional, recebimento de descadastros e eventos ou integridade de schema/ledger. Nem a revisão nem os testes autorizam migrar, sair de manutenção, iniciar envio ou integrar o helper à aplicação. São necessários os critérios e provas da ADR-007 e da ADR-014, além do ingresso durável da Story 0.2.
