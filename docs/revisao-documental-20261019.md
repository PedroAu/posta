# Revisão documental — 19/10/2026

> Registro da revisão anterior à implementação de fila/contatos no mesmo dia. Resultados e contagens abaixo pertencem àquela revisão. O código foi alterado posteriormente; consulte a [entrega local](implementacao-fila-contatos-20261019.md).

## Escopo e entrega

Revisão local autorizada para completar a documentação e reconciliar registros antigos. Foram criados [índice](README.md), [estado consolidado](estado-do-projeto.md), [operação](operacao.md), [recuperação e incidentes](recuperacao-e-incidentes.md), [desenvolvimento](desenvolvimento.md), [contrato HTTP](api.md) e [governança de dados](governanca-de-dados.md), além deste registro.

O README da raiz e os 14 documentos anteriores foram revisados. Relatórios de 12–15/10 mantêm seus resultados originais com notas de atualização. Os arquivos de evidência, scripts, código, dados privados, configuração e infraestrutura não foram alterados por esta revisão.

## Reconciliações principais

- Publicação HTTPS, produção SES e teste restrito entregue em 13/10 deixaram de ser apresentados como pendências atuais nos guias.
- A importação histórica registrada em 19/10 foi incorporada com seu escopo: 1.378 novos contatos, 305 duplicados com classificação pendente, 38 segmentos e nenhuma operação de envio. O total 2.445 permanece identificado como esperado, sem nova contagem.
- Prévia, simulação, agendamento local e teste externo foram separados. Campanhas da base exigem revisão/autorização próprias.
- Recuperação descreve o efeito do worker sobre jobs interrompidos/pendentes e a necessidade de reconciliar supressões e envios ao restaurar backups antigos.
- Exportações da interface foram delimitadas: contatos filtrados e relatório de processamento não constituem exportação integral de dados pessoais.
- O relatório de segurança passou a distinguir a conferência manual SHA-256 registrada da assinatura/proveniência automatizada ausente; os demais achados e notas não foram reavaliados.
- Foram publicadas convenções de desenvolvimento, responsabilidades de atualização e tratamento operacional de dados; implementação de CI, controles de privacidade, monitoramento e correções permanece separada.

## Verificação

Resultado: **PASS documental**, sem execução da aplicação.

- Auditoria determinística da skill `ecc:docs-governance`, escopo `artifacts`, terminou com código 0: links Markdown locais resolvidos e nenhum possível documento órfão em `docs/`.
- Conferência complementar nos 23 documentos principais (README da raiz e 22 Markdown em `docs/`): 228 referências locais resolvidas, incluindo âncoras quando presentes, sem falhas.
- As 33 declarações de rotas HTTP de negócio em `server/app.mjs` possuem entrada no contrato; excluído somente o fallback de arquivos da SPA. Campos, respostas, estados e limites foram revisados contra a implementação, sem chamar endpoints.
- Comandos documentados foram confrontados com scripts, serviços e caminhos declarados. Não foram executados procedimentos de operação ou recuperação.

Comando da auditoria usada (caminhos desta instalação local):

```sh
python3 /Users/pedroaugusto/.codex/plugins/cache/ecc/ecc/2.2.3/skills/docs-governance/scripts/audit-docs.py --root /Users/pedroaugusto/Documents/Pedro/Emails --scope artifacts
```

O auditor emitiu três avisos de nomes padrão ausentes: `CONTRACT.md`, `TESTS.md` e `REGRESSION.md`. Foram avaliados manualmente: contrato está em `docs/api.md`; estratégia/comandos de testes e regressão estão em `docs/desenvolvimento.md`, com testes executáveis em `tests/` e evidências datadas existentes. Não foram criados documentos duplicados apenas para satisfazer os nomes sugeridos. A auditoria não testa links externos nem comportamento de produção.

## Limites

Não foram executados build, testes da aplicação, auditoria de dependências, comandos de recuperação ou diagnóstico externo. Não houve consulta/publicação na AWS, migração, importação de contatos, aplicação de tags, habilitação de envio ou envio de mensagens. Preços, quotas e achados de segurança permanecem datados, sem revalidação ao vivo.

Os procedimentos de recuperação precisam de ensaio isolado e as políticas de dados ainda dependem das decisões/implementações identificadas. A entrega documental não altera prontidão comercial nem encerra achados técnicos.
