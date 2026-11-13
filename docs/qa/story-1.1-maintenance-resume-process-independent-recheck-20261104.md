# Story 1.1 — Rechecagem independente do harness de saída

**Data:** 2026-11-04  
**Veredito:** PASS limitado à correção da ressalva LOW de [QA anterior](story-1.1-maintenance-resume-process-independent-qa-20261104.md); não é gate formal de conclusão nem liberação operacional.

O harness agora registra ambos os subprocessos, limita esperas por saída e encerramento, envia `SIGKILL` aos filhos ainda vivos e aguarda a resolução de todos antes de remover a fixture. Um teste adicional exercita término prematuro, processo silencioso e limpeza após bloqueio e contenção entre processos. Se a limpeza não terminar no prazo, a fixture não é removida, evitando apagar seus arquivos enquanto ainda possa haver um processo aberto. Não se comprova que `SIGKILL` ou o sistema de arquivos funcionem sob falha física ou em outras plataformas.

`node --test tests/maintenance-resume-prototype.test.mjs` passou **6/6**, zero skips, exit 0. Os resultados cobrem apenas a fixture local; verificações em memória e subprocessos não atestam exclusão contra processos não cooperantes, durabilidade física, integridade do banco operacional ou recebimento de eventos. O callback segue fake e o helper permanece exclusivo de teste.

| Artefato | SHA-256 |
| --- | --- |
| `tests/maintenance-resume-prototype.test.mjs` | `b7461235e07132d436b1e73d3fb79fdaea2f51a0976c770d21d7659ae8881b2b` |
| `tests/helpers/maintenance-resume-prototype.mjs` | `55905dc7f997073611b92699ef741d076481647de7744991776f9a95456fd060` |

Não foi usado banco operacional, provedor, rede externa, deploy ou envio. A Story 1.1 continua exigindo a evidência de recuperação forward, fencing e ingresso durável identificados nas ADRs 007 e 014 e na Story 0.2.
