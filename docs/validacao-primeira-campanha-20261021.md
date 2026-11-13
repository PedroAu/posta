# Validação da primeira campanha · 21/10/2026

## Escopo

Preparação do `EMA-01` da campanha eSocial Órgãos Públicos 2026-11, sem envio, teste externo ou agendamento real.

## Resultado local

| Controle | Resultado | Evidência |
| --- | --- | --- |
| Oferta atual | Aprovado | Página oficial conferida em 21/10/2026 |
| Conteúdo e CTA | Aprovado | `ema-01-rascunho-posta.json` |
| Lista sem duplicatas | Aprovado | 364 emails únicos |
| Seleção sem alterar tags | Aprovado | testes de audiência fixa |
| Divergência de elegibilidade | Bloqueio aprovado | campanha não enfileira se um endereço ficar inelegível |
| Endereço físico | Fonte confirmada | `RH Cursos e Soluções LTDA`, CNPJ 08.703.044/0001-90, Águas Claras/DF |
| Rodapé e descadastro | Aprovado localmente | renderização, confirmação e RFC 8058 cobertos pela suíte |
| Regressão | Aprovado | 68 testes aprovados |
| Build | Aprovado | TypeScript e Vite concluídos |
| Envio externo | Não executado | requisito do proprietário |

## Gate de aprovação

A aprovação final deve citar o SHA-256 do rascunho em `aprovacao-primeira-campanha.json` e a contagem reconciliada de produção. Qualquer mudança em assunto, conteúdo, CTA, remetente ou audiência gera um novo hash e invalida a aprovação anterior.

## Resultado em produção

Publicação concluída em 21/10/2026 pelo comando SSM `70a25c54-ef02-46cd-b5a7-91aed8add1d3`.

| Controle | Resultado |
| --- | --- |
| Campanha | `rhcursos-esocial-publico-2026-11-ema01-v2`, estado `draft` |
| Reconciliação | 364 solicitados, 364 elegíveis, 0 excluídos |
| Fila | 0 jobs da campanha e 0 jobs ativos |
| Transmissões | 0 mensagens externas |
| Descadastro HTTPS | confirmado com contato técnico descartável, depois removido |
| Banco | integridade `ok` |
| Endereço físico | gravado e conferido |
| Controles | `SEND_ENABLED=false` e `TEST_SEND_ENABLED=false` |
| Saúde pública | `/api/health` 200; `/api/state` anônimo 401 |

Evidências: `docs/evidence/production-deploy-20261021.json`, `docs/evidence/production-health-20261021.json` e `docs/evidence/production-health-headers-20261021.txt`.

## Pendência final

A campanha aguarda somente a aprovação explícita do proprietário vinculada ao hash e à audiência acima. A aprovação, por si só, ainda não altera os controles de envio.
