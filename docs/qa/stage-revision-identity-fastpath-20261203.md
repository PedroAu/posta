# Índice A e caminhos rápidos initial/batch0018 — 03/12/2026

Implementação posterior à QA da migração0018 e ao gate geral anterior (2067PASS/79skip). Este relatório não reaproveita esse gate como validação das mudanças novas. Sem AWS, envio, seleção administrativa ou benchmark HTTP neste recorte.

## Mudança e vínculo da prova

`read_revision_identity_id_v1` indexa A (`campaign_revision_identity`) por id, usando a tupla tipada, rowHMAC e contagem primária existentes. Indexa todo o domínio histórico, incluindo BLOB/NULL; consulta de igualdade NULL ou com afinidade incompatível recusa em vez de emitir ausência. O leitor existente prova faixa completa, linha primária e multiplicidade, e coteja fisicamente todas as três colunas sob o mesmo root atual. Initial/batch exigem singleton id/tenant/campanha exatos. A não autoriza materialização: B, propósito, estado/invalidação, aprovação/validação ativa, members, consentimento, unicidades, contadores e scopes continuam obrigatórios.

Novo `stage-revision-identity-schema-v2.mjs` reutiliza o hash integral do catálogo de negócio0018 produzido pelo compilador da migração. Remove da comparação somente objetos internos reconhecidos e triggers de captura conhecidos, cuja validade continua verificada pelo gateway. Triggers/índices extras, inclusive dependência histórica reintroduzida, não são descartados silenciosamente. Os pins0016/0017 anteriores permanecem intactos; batch0017 continua sem promoção automática. Uma simples versão ou flag não seleciona o caminho.

O perfil de parent é calculado do catálogo real, preso à decisão privada e revalidado. A prova de A ocorre já na preparação, antes da reserva, e novamente após reserve/observe na transação de escrita. Somente esse perfil0018 substitui a leitura física da revisão histórica por A+B. O propósito vem de B autenticada e a guarda SQL0018 usa CASE lazy. Escrita fixa e oracle OLD/NEW existentes não receberam permissão para modificar A ou histórico: os testes exigem zero deltas nessas tabelas. Conclusão, journal/head, fences e regra de uncertain/recovery permanecem os mesmos.

## Verificações concluídas

- **4/4 Node22/Linux** operacionais: catálogo inteiro e recusa de trigger novo; A lida pré/pós reserva sem query de linha histórica nem integrity_check no initial; confirmação perdida exige reconciliação e deixa exatamente um lote invisível; revogação FD6 durante a prova pós-reserva impede todos os writes iniciais.
- **3/3 Node22/Linux** de readset/domínio: bytes TEXT/BLOB e ausência completa, recusa de NULL/afinidade errada/root errado, multiplicidades NULL preservadas na reconstrução; initial com3/128 e batch final1 comparados com modelo independente de linhas de negócio; rollback/retry e rebuild integral, sem duplicar jobs ou tentativa e sem modificar A.
- **7/7 Node22/Linux** da migração/guard: preservação tipada e FKs; publicação com initial agora revisto e publish ainda fallback; cenário SQL isolado demonstra que o propósito compacto vem de B, enquanto auditor histórico rejeita payload divergente e ramo legado consulta seu propósito. Esse cenário deliberadamente inconsistente não instala gateway/captura nem recebe autoridade: não demonstra aceitação operacional de corrupção.
- **5/5 Node22/Linux** regressões initial0016/0017: continuam provando o parent histórico e preservando recuperação/recusa por fence.
- **Package coordinator19/19, lint/typecheck PASS**. Nenhum processo permanece ativo. Não foram executados exercícios sobre internals de captura/ledger bloqueados em QA anterior.

Logs: `/tmp/posta-identity-fastpath-operational.log`, `...-readset-final.log`, `...-branch.log`, `...-legacy.log`, `...-package-final.log`, `...-lint-final.log`, `...-typecheck-final.log`.

## Medida de leitura e limites

| Audiência | Payload histórico | Maior linha A retornada | Consultas A no teste |
| --- | ---: | ---: | ---: |
| 3 |1253 bytes|50 bytes|3|
|129|12785 bytes|50 bytes|9|

No cenário129, as nove consultas incluem initial, batch com rollback e nova tentativa. Medem bytes retornados nas colunas tipadas da linha A, não bytes de páginas SQLite/disco, tráfego total ou latência HTTP. O teste recusa qualquer SELECT/JOIN explícito de linha `campaign_revisions` durante os steps avaliados; a cobertura das consultas internas de FK/trigger também depende do catálogo integral fixo e da revisão do ramo CASE. O parent da FK agora é A; os writers compactos não criam B nem percorrem sua FK histórica. Bootstrap/recovery e consumidores legados continuam fazendo auditoria integral e lendo o histórico.

Esta evidência remove o custo proporcional ao payload histórico desses steps, mas não comprova AC9. Publicação0018 ainda conserva seu fallback integral; benchmark com sondas reais e audiências maiores permanece pendente. O último comparativo HTTP anterior teve timeouts60s e pausas34s, sem aceite, e foi preservado.

## Catálogo e promoção

Adicionar o índice A muda indexCatalogHash e a raiz de um banco0018. Não se adiciona o índice silenciosamente a uma geração aberta: nova cópia/reconstrução integral, evidências, anchor/seal e seleção de geração são necessários. O plano administrativo selado existente continua com alvo0013, inalterado. As fixtures novas criam schema0018 antes da gênese e assinam somente autoridade sintética; não representam uma migração produtiva executada.

Pendentes: QA independente deste snapshot; gate geral convergido; extensão revisada do plano selado e seleção; prova/otimização de publicação0018 e novo benchmark de disponibilidade. O fallback é mantido para schemas não reconhecidos, e nenhuma conclusão de prontidão/envio decorre destes testes.
