# Story 1.1 — QA independente do núcleo de saída de manutenção

**Data:** 2026-11-05  
**Resultado:** CONCERNS / NO-GO operacional.  
**Escopo:** SQLite temporário, sessão e autoridade sintéticas; nenhum banco, provedor ou serviço operacional.

## Achado: wrapper que retorna Promise após executar o callback

O núcleo rejeita `withFence` declarado `async`, mas uma função comum pode executar o callback e devolver uma Promise. Em uma fixture migrada até 0004, com manutenção ativa, sessão válida e verificador sintético retornando os vínculos exigidos, usei `withFence: cb => Promise.resolve(cb(capability))`. A chamada a `resume` lançou `Autoridade assíncrona indisponível`, porém o estado persistido já era `inactive` e existia uma auditoria de saída.

O callback realizou o CAS e o `COMMIT` antes de a função externa retornar a Promise. Detectar então que o retorno é assíncrono não cancela o callback nem desfaz o commit. Esse resultado é uma **incerteza após commit**, semelhante à limitação pós-commit já reconhecida no próprio núcleo, e não uma demonstração de que a guarda real foi revogada ou de que existe uma rota explorável. O wrapper usado é uma dependência confiável de composição e a implementação não está ligada a produção.

Não é seguro tratar a exceção como prova de que a manutenção permanece ativa, nem repetir automaticamente a operação supondo rollback. Antes de qualquer integração, é preciso uma autoridade real com contrato de execução e posse comprovado durante a transação, resolver duravelmente resultados incertos e testar callbacks que retornam Promise após iniciar trabalho, lançam após o callback ou repetem a invocação. Detectar Promise após o retorno não é cancelamento; duas consultas de fence não eliminam a janela de commit. A produção permanece fechada até essas propriedades serem demonstradas.

## Evidências e limites

`node --test tests/maintenance-exit-core.test.mjs` retornou **6/6**, exit 0. A suíte cobre sessão incorreta, geração divergente, requisitos da evidência, tentativa incerta, erro antes de commit, modo de produção e perda da evidência após commit. Ela não cobre o wrapper comum que retorna Promise após chamar o callback, nem constitui prova de controle externo de credenciais, filesystem, outros processos ou eventos não recebidos.

| Arquivo | SHA-256 |
| --- | --- |
| `server/maintenance-exit-core.mjs` | `945282c08425090384748e3c5e1725e9da9e6425f2ed86ac49214ad864fa541b` |
| `tests/maintenance-exit-core.test.mjs` | `d7051104d3dd4b2e73813665782bc44f1dfa8b0d7cce0f7f5d1920dcedcb9bb3` |

Não foi feita nenhuma alteração no runtime, banco operacional, AWS, gates ou envio. A Story 1.1 não foi aprovada ou concluída por este parecer.
