# Revisão funcional do plano de migração V2 — 02/12/2026

O recorte examinado aplica as migrations 0011–0013 em uma cópia, reconstrói a projeção a partir da fonte V1 e confere a cópia qualificada. A revisão não encontrou falha funcional nos cenários examinados. A autenticação da fonte e da autoridade é responsabilidade dos componentes de composição; esta revisão não comprova ativação ou operação na AWS.

## Verificação independente

A imagem local `node:22.23.5-bookworm`, ID `sha256:7c400d78797d8cbe3f6bb21d2227b86af4cd24b0014cc9f62ff989cc16de988e`, executou com UID 1000, rede desativada e fontes somente leitura:

```sh
node --test tests/main-checkpoint-v2-migration-plan.test.mjs tests/main-checkpoint-v2-source-projection.test.mjs tests/campaign-revision-compact-offline.test.mjs
```

Resultado: **11 testes aprovados, nenhum skip ou falha**. Cobertura inclui fontes 0010, 0011 e 0012, PK nula, duplicatas, texto com bytes inválidos e NUL, fonte preservada, conferência de aprovação compacta, divergência de dados, rollback de DDL e rejeição da cópia após alteração legítima posterior à gênese.

A reabertura de gateway após alteração legítima usa a mesma conexão e transação nos testes examinados. O resultado não comprova reinício entre processos após commit físico. A integração com materializador, leitura atual da autoridade, seleção operacional e benchmark de carga permanecem pendentes.

## Arquivos observados

```text
7c58f822a414adafe16a90a0c19936115f0dc4aefaefcab523bda632eca7ab2c  server/intake/main-checkpoint-v2-migration-plan.mjs
7ce1027a216b5b4699e8354db0aa2359a371259757f72e2c6583dfed276be9f8  tests/main-checkpoint-v2-migration-plan.test.mjs
279cc4284738723c233ec73d6528f2fe8ee87ad87a35b019d4baa565f5145c4a  server/intake/main-checkpoint-v2-source-projection.mjs
4425038197ebfab6bffe4bcab82e9575a32bf88c238780d7f44936be6c67d4e2  tests/main-checkpoint-v2-source-projection.test.mjs
9df90ef1c493755e4e87b17a7f5ae41ea709b7ea1748fe31d2064f88f40ccea3  tests/campaign-revision-compact-offline.test.mjs
```

A contraprova anteriormente interrompida por bloqueio automático não foi repetida.
