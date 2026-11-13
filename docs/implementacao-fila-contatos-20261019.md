# Implementação local — fila e edição de contatos

Data: 19/10/2026. Escopo autorizado: primeiro controle seguro da fila, depois edição de contatos/tags. Este relatório registra a etapa local, com testes sintéticos. A [publicação posterior de 19/10](publicacao-fila-contatos-20261019.md) levou essas melhorias ao ambiente operacional e aplicou as 305 tags, mantendo os envios desabilitados.

## Comportamento implementado

- Pausar mantém jobs pendentes no banco. Retomar utiliza esses mesmos IDs, destinatários, tokens e HTML; não reinsere jobs nem repete aceitos/falhos.
- Cancelar é definitivo para aquela fila e cancela somente jobs `queued`. Aceitos, resultados incertos e mensagens já em processamento mantêm histórico. Uma transmissão em andamento pode concluir após a ação.
- Campanhas reais encontradas na fila ao iniciar o servidor passam a pausadas. Uma pausa já gravada é preservada. Falta de provedor/habilitação pausa pendentes em vez de convertê-los em falhas.
- O worker exclui campanhas pausadas/canceladas da busca, revalida após consultas assíncronas ao SES e verifica novamente contato/supressão antes de transmitir. A inicialização continua marcando jobs `processing` como resultado incerto, sem retentativa automática.
- Contatos permitem editar nome/tag. Email, origem, consentimento, status e criação são preservados. Não existe reinscrição por edição.
- Tags podem ser trocadas ou removidas em lote de até 1.000 contatos selecionados. A operação exige os valores anteriores e é integral: contato ausente, de outro workspace ou com tag alterada aborta tudo.
- Edição não altera o público ou HTML de filas já criadas. Contagens de segmentos e filas futuras usam as informações atualizadas. Reimportação continua ignorando duplicados.

## Critérios de aceitação

| Critério | Verificação |
|---|---|
| Pausa/cancelamento durante transmissão respeitam mensagem já iniciada | Testes de integração com transporte controlado e promessa em espera |
| Pausa/cancelamento/descadastro durante diagnóstico SES impedem envio posterior | Testes com clientes AWS simulados e consulta bloqueada até a mutação |
| Retomada e requisições repetidas não recriam jobs | Comparação de IDs e contagens; falhas não são repetidas |
| Reinício mantém pendentes protegidos | Banco SQLite temporário fechado e reaberto |
| Campanha pausada não bloqueia outras na seleção do worker | Mais de 20 jobs pausados antes de outra campanha |
| Alteração de dados não reativa cancelados nem muda jobs | Comparação de campos, supressões e snapshots dos jobs |
| Conflito em edição/lote é recusado sem perda parcial | Testes de versões anteriores, IDs inexistentes e workspace estrangeiro |
| Operação disponível pelo painel | Playwright: controles de fila, edição, seleção e alteração de tag |
| Uso móvel e acessibilidade dos novos formulários | Chromium 390×844, teclado/Escape e Axe automático |

## Compatibilidade e recuperação

Não houve mudança de esquema SQL: estados e metadados da fila usam o JSON já existente de campanhas; `jobs.status` aceita os novos valores. A API mantém o PATCH de cancelamento de inscrição e acrescenta a edição estrita de nome/tag, uma rota de lote e três controles de campanha.

**Não voltar ao worker anterior com pendentes pausados/cancelados no banco.** A versão anterior seleciona jobs por `queued` sem observar pausa da campanha. Para retorno, manter a aplicação parada, fazer backup, inspecionar filas e definir reconciliação antes de usar código antigo. Qualquer publicação exige backup e validação da fila; envio continua uma autorização separada.

A implementação permite revisar tags pelo painel. A etapa local não alterou a produção; a publicação posterior aplicou as tags dos 305 duplicados com o atualizador administrativo e auditoria. O registro da importação permanece como evidência da operação original.

## Verificação da entrega

Verificações concluídas:

- `npm test`: **66/66 aprovados** (42 anteriores e 24 novos). [Log backend](evidence/fila-contatos-20261019-backend.log).
- `npm run build`: **PASS**, TypeScript e Vite. [Log build](evidence/fila-contatos-20261019-build.log).
- `npm run test:e2e`: **9/9 aprovados** (seis fluxos existentes e três novos), Chromium, servidor local e banco temporário. [Log E2E](evidence/fila-contatos-20261019-e2e.log).
- Axe automático sem violações nos cenários registrados: dashboard desktop/mobile, editor de contato e lote de tags mobile. Conferência de overflow e Escape nos novos formulários. Isso não certifica toda a acessibilidade ou todos os navegadores.
- Revisão visual das capturas de [fila desktop](evidence/fila-contatos-20261019-desktop.png), [edição mobile](evidence/fila-contatos-20261019-edicao-mobile.png) e [tags mobile](evidence/fila-contatos-20261019-tags-mobile.png).
- Contratos, operação, recuperação, arquitetura e governança atualizados para distinguir código local da versão publicada. Conferência documental: 24 documentos, 243 referências locais e 37 rotas cobertas, sem links/âncoras ausentes. Auditoria determinística de documentação com código 0; três avisos de nomes padrão tratados pelos guias existentes, conforme a revisão documental anterior.

Prettier `--check` passou nos 12 arquivos fonte/teste alterados; o manifesto foi reconferido sem divergências.

O E2E anterior tinha uma expectativa de mensagem genérica de CSV anterior à correção de 13/10; foi atualizada para o erro por campo já retornado pelo código. Capturas do E2E agora vão para `test-results/ui-evidence/` ou `POSTA_E2E_EVIDENCE_DIR`, sem sobrescrever as evidências históricas.

[Manifesto SHA-256](evidence/fila-contatos-20261019-manifest.json) dos fontes alterados, testes e evidências. Os arquivos fonte não foram commitados: este diretório ainda não tem Git.

Na etapa local aqui registrada, não houve chamada externa de envio nem consulta ao ambiente AWS. A publicação posterior consultou a AWS/host e não enviou emails. Testes de transporte usam adaptadores simulados; o servidor de UI usa SQLite temporário, provedor SMTP sem credenciais e opções de envio desligadas. Os achados de segurança anteriores, MFA, monitoramento e demais etapas não integram esta entrega.
