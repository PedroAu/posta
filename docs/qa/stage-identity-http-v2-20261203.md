# HTTP V2 — identidade 0018, controle e provas A — 03/12/2026

Os dois modos concluíram, mas **AC9 continua não atendido**. O caminho com provas reduziu o tempo total e a maior pausa em 129 destinatários nesta rodada; as rotas reais ainda apresentaram os mesmos timeouts de 60 segundos. Uma execução por modo não estabelece ganho estatístico nem prontidão produtiva.

## Resultado observado

| Audiência | Controle integral | Provas A | Variação total | Maior pausa controle → A |
| --- | ---: | ---: | ---: | ---: |
| 3 | 26,920 s | 27,178 s | +0,96% | 5,182 s → 5,218 s |
| 129 | 213,841 s | 203,741 s | −4,72% | 32,637 s → 22,786 s |

Em 129, a maior pausa diminuiu 30,18%, mas permanece incompatível com uma experiência responsiva. Cada rota teve apenas três amostras nos dois modos: sessão e cancel responderam 200 duas vezes e falharam uma; relatório, pause e resume responderam 200 uma vez e falharam duas. As falhas foram `request-failed` no deadline de aproximadamente 60 s. Os p95 dessas sondas coincidem com seus máximos censurados; não são percentis representativos de produção. Heartbeat teve 14/16 amostras em controle/A, também com p95 igual ao máximo. Em 3 destinatários, cada rota teve quatro amostras 200; heartbeat teve 17 em ambos.

O agendador concluiu sem erro fatal ou timeout do cenário. Em 3 destinatários, head 9 = cinco commits de agenda e quatro de controles/limpeza. Em 129, head 11 = sete de agenda e quatro de controles/limpeza. São confirmações da autoridade sintética, não envio externo. Conclusão do cenário não apaga as falhas HTTP observadas.

## Comparabilidade e isolamento

Snapshot único de 1.319 arquivos, com SHA-256 calculado e cotejado após cópia. Node 22.23.5/Linux arm64, imagem fixada por ID no JSON, Docker `network none`, memória 3 GiB e 128 PIDs; fontes/dependências montadas somente leitura. Ordem serial: controle 3/129, depois A 3/129. Handles 20913 e 8788 terminaram exit 0; host liberado à infraestrutura antes de checks posteriores. Nenhum benchmark ou suíte pesada coordenada rodou em paralelo. Dois containers Python antigos existentes permaneceram a 0% CPU nas amostras; serviços de fundo do host não foram encerrados, logo não há isolamento físico absoluto.

Ambos usam schema 0018, fixture/autoridade/entradas equivalentes, rotas reais e o mesmo código de writer. O controle tem somente um overlay temporário no executor: initial e batch conservam auditoria integral em vez de consumir a prova compacta; demais etapas permanecem iguais. O overlay não foi aplicado ao repositório. O after usa exatamente o snapshot sem overlay. Isso compara a política de auditoria desses steps no schema 0018; não mede isoladamente a troca de FK 0017→0018, nem equivale a repetir a comparação histórica 0017. Timestamps e UUIDs das fixtures são gerados a cada execução.

Comando de ambos: `node tests/bench/schedule-compact-http-workload.mjs --reviewed-identity-0018 3 129`. Perfil novo seleciona explicitamente `revisionIdentity`, schema revisado e controles reais; os perfis anteriores permanecem preservados e mutuamente exclusivos. Prazo por requisição 60 s, por cenário 240 s. Elapsed inclui preparação e finalização; não atribui o custo a uma fase isolada. Publicação 0018 ainda mantém auditoria integral. Nenhum timeout foi ampliado para obter sucesso.

## Sondas e limites

GET de relatório `/api/campaigns/campaign/report` e POST pause/resume/cancel em três campanhas sintéticas separadas da audiência, zero jobs e modo local, já nos estados solicitados. UUID por operação é estável durante o cenário; tentativas repetidas e resposta 200 completa previamente observada são campos distintos. Timeout/503 não é declarado replay confirmado. O grupo de sondas roda concorrentemente e aguarda antes do próximo grupo, sem taxa fixa de chegada. Driver em processo separado; aplicação e coordenador compartilham processo; supervisor/autoridade são fixtures.

Inspeção de intenção inexistente e descadastro com token inexistente exercitam 404; feedback vazio/canal não configurado exercita 503. Não são provas de descadastro válido ou SNS aplicado. Não houve AWS, envio, deploy ou alteração de seleção. Plano selado continua alvo 0013; o índice novo demanda geração/cópia/reconstrução/selos apropriados. A preservação dos históricos 0017 permite comparação documental, não mistura de amostras.

## Verificação e artefatos

QA anterior do índice A: 13/13 Node22 PASS, incluindo reproof após revogação com identidade A intacta. Neste recorte do harness: sintaxe dos dois arquivos, lint/typecheck e cinco casos Node22 de observação de respostas/retries PASS. As quatro execuções funcionais HTTP finalizaram. Não foi repetida a suíte geral; o gate anterior é um snapshot anterior, e o próximo gate convergido fica coordenado pelo parent.

Raw: `stage-identity-http-v2-{control,after}-20261203.{jsonl,stderr}`. Comparação e ambiente: `stage-identity-http-v2-20261203.json`. Manifestos de fontes e overlay: `...-source-hashes.json`, `...-control-manifest.json`; hashes finais em `.sha256`. Falha inicial de montagem do container antes de Node iniciar (diretório de mount ausente) foi corrigida sem execução de cenário; diagnóstico preservado em `/tmp/posta-identity-http-v2-container-start-failure.log`. Logs de checks: `/tmp/posta-identity-http-v2-{lint,typecheck,probes}.log`.

Próximo trabalho: perfilar o custo remanescente e publicação 0018 com provas completas; disponibilidade, maiores audiências e implantação continuam pendentes. Esta medição não abre nenhum gate operacional.
