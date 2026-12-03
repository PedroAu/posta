# Preparação checkpoint V2 e leitura corrente da autoridade — 02/12/2026

Status: **PASS dos recortes locais abaixo; seleção operacional e envio continuam fechados**. [Hashes e logs](main-checkpoint-publication-live-finalization-20261202.json).

## Materiais e publicação

O materializador administrativo abre suas próprias conexões SQLite readonly a partir de descritores pinados, exige Linux/root e arquivos root sem escrita, recusa sidecars WAL/SHM/journal e confronta descritor, caminho, inode, modo, tamanho e hash antes/depois. Verifica o journal V1 completo sob chave/genesis de origem, reconstrói a projeção origem→V2 e a cópia destino, exige journal destino na gênese assinada e inspeciona a evidência histórica de finalização. Só então produz manifesto da fonte, rebuild, link com duas MACs, selo e anchor V3, fazendo round-trip pelo mesmo contrato do loader. Buffers próprios das chaves derivadas e mestres são zerados.

A primitiva Python preserva a fonte em outro inode, serializa publicadores pelo mesmo lock, sincroniza arquivos e diretório e publica `prepared-selection.json` por último. Nomes publicados não são sobrescritos; retry compara conteúdo e identidade. A seleção diz explicitamente `authorityCurrent:false`, `admission:false`, `send:false`. O diretório fixo produtivo exige root:grupo-coordenador `0550`; materiais `0444`, uma ligação. O banco operacional e seu anchor não são alterados.

Validação: **2/2 Node 22 Linux**, positivo com dados duplicados/NULL, source journal, rebuild, handover Ed25519, GENV2 HMAC, dual MAC e chamada real ao publicador Python; sete contraprovas recusam handover não branded, histórico divergente, chave errada, alias de descritor, arquivo gravável, WAL e fence perdido. **9/9 Python**, incluindo morte real de subprocesso `os._exit(77)` entre cada material durável, retry após resposta perdida, lock entre processos, troca de inode/conteúdo, symlink/hardlink e arquivo parcial.

Limite: são componentes administrativos e ensaio composto local. Ainda falta a CLI root orquestradora do corte/backup consistente, criação do destino e instalação sob contenção comprovada. O teste constrói previamente as cópias/gênese em fixture; isso não prova uma migração do host ativo. Não existe promoção por flag de prontidão nem publicação de seleção operacional neste recorte.

## Leitura autenticada corrente e PREPARED

O caminho existente FD23→dispatcher durável→mTLS/RSA-PSS→handler V2 ganhou duas rotas read-only estritas:

- `observeFinalization`: mesmos três campos de `observeHead`; uma TransactGet com STATE, GENV2 anterior, receipt, root DLQ, root main e GENV2 sucessor. Confere os registros imutáveis e roots ACTIVE vinculados ao handover pinado e o head atual solicitado. Main e fila DLQ podem ter avançado desde a gênese.
- `observeFinalizationPrepared`: payload de confirmação completo; uma única TransactGet com os seis registros e OP#id. O inspector combina lineage e STATE/OP da **mesma resposta**, exige predecessor, versão, posição, tipo e operação exatos e retorna somente PREPARED ou UNCERTAIN. O `nextCommitment` não existe na reserva remota PREPARED: sua confiança vem exclusivamente do último journal local autenticado. O loader mantém `recoveryRequired` e o executor restringe a reconciliação — implementação desses consumidores pertence ao recorte Dev.

Ambas exigem inspeção da identidade física da tabela antes/depois, retry único, timeout e contexto Lambda/identity/certificado corretos. O guard genérico de uma/duas operações permanece restrito; a extensão aceita somente a consulta fixa de seis itens ou a de sete com OP da mesma instalação. O dispatcher registra a leitura e a incerteza; nova reserva fica recusada após lineage PREPARED/UNCERTAIN até leitura corrente CONFIRMED posterior. Os resultados nunca concedem clean/admission/ACK.

Validação: **24/24 Node** em protocolo/client/guard/handler e mTLS local real (respostas Dynamo sintéticas). Inclui consulta pós-commit, DLQ em progresso, perda da resposta confirm seguida de transporte novo, PREPARED, divergência de OP/versão/tipo/posição, roots/GENV2/receipt, TableId trocado, timeout, payload/route identity, consulta extra/alterada e papel incorreto. **38 Python Linux: 37 PASS, 1 skip** do papel de peer que recusa root; execução nonroot anterior cobriu esse teste (37 total, 32 PASS e cinco skips root-only, antes do novo teste Prepared).

## Gates e limites externos

Lint final e empacotador são registrados no JSON. Typecheck passou. Suite geral anterior ao complemento Prepared: 1882 total, 1859 PASS, 23 skips, zero falhas. O agente Dev concluiu a suite geral final compartilhada após os patches loader/Prepared: 1892 total, 1862 PASS, 30 skips, zero falhas (`/tmp/posta-main-v3-final-full.log`); hash registrado no JSON. Lint final sem warnings (6 infos), typecheck PASS e pacote 19/19 PASS.

Não houve login AWS, envio, alteração IAM, publicação de release ou alteração de produção. mTLS local e inspeção de resposta sintética demonstram o caminho de código, não a identidade atual da tabela AWS. Instalação das rotas e teste AWS autenticado permanecem pendentes. Também faltam seleção explícita V3 no launcher/verifier/units, permissões readonly restritas dos materiais, credencial histórica e ensaio systemd V3 com esses artefatos; evidências V5/V6 anteriores não são promovidas aos novos bytes.
