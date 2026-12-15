# Protocolo administrativo candidato V0 · versão 1 · 15/12/2026

**Escopo.** Este protocolo é separado do [plano de ensaio](story-1-1-2-v0-vault-20261215.md). Complementa o [contrato de arquitetura](../architecture/contrato-candidato-baseline-legado-v0-story-1.1.2-20261204.md) para revisão. A Story 1.1.2 permanece em Draft.

Pedro aprovou **planejar** uma cópia histórica criptografada fora do aplicativo, acessível somente por Pedro e pelo processo autorizado de recuperação. A revisão ocorre em 30 dias, sem exclusão automática. Registrar criação, data de revisão, responsável e nova decisão sobre a manutenção da cópia. Ausência de decisão conserva a cópia restrita. A aprovação não abrange acesso à origem ou execução do corte.

## Quem atesta cada fato

| Responsável proposto | Atestado e limite |
| --- | --- |
| Pedro | Aceite explícito de uma nova linhagem a partir de uma cópia e corte determinados, após conhecer pendências e lacunas. Esse ato continua pendente. |
| Processo de recuperação autorizado | Confere o material privado, autentica a cópia e registra identidade física e digest antes e depois da restauração. Não concede acesso ao aplicativo. |
| Testemunha independente | Confere identidade da tentativa, digests e recibos por canal separado, registra divergências e o estado de seleção observado. Recebe evidências limitadas, sem ler a cópia nem obter a chave. |
| @architect, @qa e @po | Revisam o protocolo, a evidência e o escopo da próxima etapa. Nenhum desses pareceres substitui a decisão do titular. |

## Sequência proposta para futura revisão

1. Antes de capturar, conter escritores, ingressos e envios, identificar pedidos em trânsito e persistir o identificador único da tentativa. Vincular versão e digest do plano, identidade física, tamanho, instante do corte, digest da cópia consistente e tratamento dos arquivos WAL, SHM e journal. Divergência conserva `UNKNOWN`.
2. Cifrar a evidência histórica e a referência fora do aplicativo. Separar o material de recuperação da cópia e da chave operacional nova. Registrar acesso e revisão. Nenhuma senha ou chave aparece em relatório público.
3. Restaurar isoladamente com identidade própria, registrar o vínculo do recibo à tentativa, ao arquivo original e ao restaurado e conferir conteúdo, exclusões e credenciais. Após resposta perdida, consultar a mesma tentativa. Recuperação parcial ou divergente mantém o serviço fechado. Não regenerar material nem repetir operações às cegas.
4. Apresentar ao titular o corte, os hashes, os recibos e as exceções. Aprovar somente o início de uma nova linhagem. Não inventar predecessor, histórico autenticado, journal, HMAC ou manifesto V1 para V0. O sucesso da restauração não cria autoridade.
5. Preparação, seleção e reversão produtivas exigem decisão própria. A seleção futura deve comparar atomicamente o estado observado, distinguindo ausência de predecessor comprovada de estado desconhecido. Diante de concorrência, falha ou efeitos pós-corte, interromper, reconciliar por tentativa e renovar a verificação. A V0 restaurada preserva credenciais antigas e fica isolada.

A representação canônica de assinaturas, testemunho externo, controle de concorrência e prova de ausência de predecessor ainda dependem de @architect. Nenhuma dessas autoridades foi simulada como se fosse real.
