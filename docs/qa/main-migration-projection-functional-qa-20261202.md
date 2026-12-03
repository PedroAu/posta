# QA funcional da projeção de migração — 02/12/2026

Stories 1.1/1.2. Revisão do recorte de projeção V1→V2, vínculo dual-MAC, evidências históricas e leitor da fonte. Nenhum código de produção alterado nesta revisão.

A execução independente em Node 22.23.5, contêiner sem rede e workspace somente leitura, passou 12/12 testes de `main-checkpoint-v2-source-projection`, `main-checkpoint-migration-contract`, `main-checkpoint-migration-provenance` e `operational-main-migration-source`. Os mesmos 12 passaram no Node local.

Os testes exercitam duplicatas e chave nula, bytes e coluna gerada, schema completo até 0011, comparação da cópia com a gênese, divergência de conteúdo e schema, troca de chaves e vínculos, fence recusada e imutabilidade da fonte. Um teste altera o destino por gateway e verifica que a projeção histórica continua apontando para a gênese, enquanto a qualificação de cópia inicial recusa o destino avançado. Esse teste reabre o gateway na mesma conexão e transação; ele não comprova reinício de processo após commit físico.

A projeção exige do chamador a autenticação dos arquivos, chaves, identidades e heads. O verificador de proveniência trata a resposta de finalização como evidência histórica e retorna `authorityCurrent=false`. A execução destes testes não comprova leitura remota atual, vinculação física da tabela AWS, publicação, recuperação integrada ou aceitação de produção. A transformação de schema 0010→0011 também não é coberta pela projeção, que exige schemas de negócio iguais. A revisão independente da captura SQL foi interrompida por bloqueio automático de segurança e permanece pendente neste parecer.

SHA-256 dos módulos examinados:

- `server/intake/main-checkpoint-v2-source-projection.mjs`: `279cc4284738723c233ec73d6528f2fe8ee87ad87a35b019d4baa565f5145c4a`
- `server/intake/main-checkpoint-migration-contract.mjs`: `0e9fcc7b644807107d40856237b1ff2415349d39eacda38c3317d7c9c9ec5bc3`
- `server/intake/main-checkpoint-migration-provenance.mjs`: `b8575571bdfe3f4ac02f69ef1ddac180872abb92e6c66730992f4777f7d8e659`
- `server/intake/operational-main-migration-source.mjs`: `d3820cc6ba9d24dffa08d591c1cde40e8bf049e8cc9126871696b6d73a1ad1ff`

O carregador principal e o publicador estavam em desenvolvimento paralelo e não receberam parecer integrado nesta revisão. Sem achado funcional confirmado nos casos executados.
