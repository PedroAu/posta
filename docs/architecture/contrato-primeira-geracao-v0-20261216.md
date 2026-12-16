# Primeira geração MAIN 0018 a partir da V0 — contrato de ensaio J

[Story 1.1.2, AC4](../stories/1.1.2.story.md) · 16/12/2026 · Arquitetura e engenharia de dados

Pedro aceitou o [princípio](decisao-linhagem-v0-20261216.md) para planejamento. O aceite de uma cópia segue pendente. Este contrato define exclusivamente uma prova sintética descartável até a projeção 0019. Não confere autorização operacional nem promove a story. Os termos em maiúsculas abaixo são literais do ensaio.

## 1. Evidência de entrada e chaves

Usar a candidata 0018 intacta do materializador e a recuperação já ensaiada. Reconstituir por observação independente o corpo do corte (inclui tentativa, plano, instante, identidades, hashes de fonte, arquivo, restauração, destino e recibos). Exigir igualdade de bytes, custódia e restauração verificadas, ausência de ingressos no laboratório e seleção observada vazia. Conferir [inspectReview](../../tests/helpers/legacy-v0-admin-contract.mjs) com as referências externas e exigir `fixture_evidence_matched`. O recibo continua `PENDING_OWNER`. O aceite simulado abaixo é outro documento.

O controlador do teste mantém fora dos arquivos reversíveis as chaves públicas fixadas de quatro papéis Ed25519 distintos. C atesta o corte e o arquivo resultante como custodiante. W testemunha o registro do corte. O simula a decisão informada do titular sobre a cópia. A é a autoridade de primeira geração, em processo separado. Cada papel assina somente seu domínio. Nenhum papel aceita uma chave fornecida pelo clone. As chaves privadas ficam nos respectivos emissores. A chave K de integridade V2 tem 32 bytes aleatórios novos por tentativa, sob custódia do controlador fora do SQLite e dos recibos. Entregar cópia apenas ao construtor e ao verificador autorizados por canal privado, apagar buffers temporários ao fechar. Não derivar K de senha, sessão, chave da aplicação, assinatura ou V0. Perda de K bloqueia a tentativa. Nenhum segredo ou dado de linha em stdout, argumentos, relatório ou repositório.

## 2. Bytes exatos da versão 1 de laboratório

`B(...s)` é o UTF-8 de `JSON.stringify(s) + "\n"`, onde s é o vetor ordenado de strings ASCII. Sem BOM. Validar contagem, ordem, tipos, domínios, valores esperados e reserialização byte a byte, inclusive um único LF final. `H(x)` é SHA-256 dos bytes, em hex minúsculo de 64 caracteres. `sig(P,X)` é Ed25519 puro de P sobre X, em hex minúsculo de 128 caracteres. `D(P,X) = H(B(textoUTF8(X),sig(P,X)))` só após verificar a assinatura. `id(P) = H(ASCII(publicId(P)))` usa o hex SPKI DER do helper de revisão. Guardar cada corpo e assinatura para verificação.

`slot` e `attempt` são os UUIDs v4 canônicos do corte. `cut` é o retorno de `verifyCut`, `review` é D(W, corpo retornado por witnessStatement em UTF-8). `candidate` é targetHash do corte. `plan` é planSha256 de `describeMainReceiptMigrationPlan({sourceSchemaVersion:'0018',targetSchemaVersion:'0019'})`, distinto do plano de conversão já vinculado pelo corte. O controlador fixa installationId e tenantId (1–128 caracteres de `[A-Za-z0-9._-]`), generationId e epochId novos, UUIDs v4 distintos, e policyVersion literal `lab-v0-1`. O escopo S é o trio installationId, tenantId, "main". Reticências expandem valores em posições sucessivas. As aspas indicam strings literais.

```text
I = (...S,generationId,epochId,"lab-v0-1")
R = (slot,attempt,cut,review,candidate,id(C),id(W),id(O),id(A))
U = B("POSTA_TEST_V0_OWNER_V1",...R,...I,plan,
      "HISTORY_NOT_AUTHENTICATED","LAB_BASELINE_ONLY")
u = D(O,U)
T = B("POSTA_TEST_V0_INTENT_V1",...R,...I,plan,u,H(K))
t = D(C,T)
G = B("POSTA_TEST_V0_GENESIS_V1",...I,t,"0018","0","1",root)
commitment = hexLower(HMAC-SHA256(K,G))
F = B("POSTA_TEST_V0_FILE_V1",...I,t,commitment,root,dev,ino,size,fileHash)
f = D(C,F)
```

`root` é o hash hex de 64 caracteres reconstruído na 0018 V2. `dev,ino,size` são decimais canônicos sem sinal ou zeros à esquerda de lstat bigint do clone final. `fileHash` é H de todos os bytes após commit, fechamento e selagem. F é externo ao arquivo, evitando circularidade. H(K) identifica material aleatório, sem conceder autoridade. U deve ser gerado pelo simulador após conferir a evidência, jamais pelo conversor. O corpo T fixa o vínculo do tenant, ausente em `mainCheckpointV2Identity`.

A primeira cabeça é exatamente `{position:"0",version:"1",commitment,snapshot:root}`, com uma linha singleton 1 e log vazio. "1" é a primeira versão administrativa do laboratório. "0" é a posição sem operações. Não se deduz nenhuma versão anterior. O [handover](../../server/intake/operational-authority-handover-closed-contract.mjs) exige oldHead e incremento de versão, logo não se aplica. A derivação de G é exclusiva deste ensaio.

## 3. Reserva única, atualidade e recuperação

A mantém para S um registro persistente, serializado, fora da área que o teste pode restaurar. O controlador fixa uma única instância desse registro inicializada vazia antes do ensaio, sua identidade e a chave de A. Arquivo ausente, recriado ou inacessível nunca equivale a vazio. A consulta usa desafio novo de 32 bytes aleatórios em hex minúsculo por chamada. A responde com assinatura de A sobre L. Conferir S, assinatura, nonce em aberto de uso único e conteúdo integral. O controlador conserva fora do clone a maior revisão verificada e seus valores, recusa regressão ou divergência na mesma revisão. O desafio evita reutilizar respostas antigas. A independência da persistência de A e do controlador é premissa do ensaio, sem prova de proteção do host real.

```text
L = B("POSTA_TEST_V0_CURRENT_V1",...S,nonce,revision,state,intent,file)
(revision,state,intent,file) =
  ("0","EMPTY","-","-") | ("1","RESERVED",t,"-") | ("2","BOUND",t,f)
```

1. Sob exclusão contínua, persistir o pacote U/T e referências antes do pedido. A valida os documentos e suas assinaturas, observa S e reserva por comparação e troca atômica de EMPTY para RESERVED(t). A chave de unicidade é S, sem slot, geração ou tentativa. Observar novamente com desafio próprio antes de construir. A reserva de W não substitui esse registro.
2. Persistir a intenção de criar um único clone em caminho privado fixo e exclusivo. Registrar a identidade física antes de instalar a V2. Após conferência e selagem, persistir F assinado antes de pedir a vinculação. A verifica F e a correspondência a T e I, então troca somente RESERVED(t) por BOUND(t,f). Cada transição grava duravelmente antes da resposta. Repetição idêntica só consulta. Conflito não sobrescreve nem libera reserva.
3. Após falha, recuperar exclusão e consultar A com novo desafio pela mesma identidade. EMPTY comprovado e pacote íntegro permitem o primeiro pedido sem criar outro T. RESERVED correspondente permite retomar apenas a fase comprovadamente pendente. Se já há commit local íntegro, reverificar e concluir a selagem desse mesmo inode. Se F existe, conferir o arquivo e repetir somente a vinculação condicional pendente. BOUND correspondente exige o pacote e o arquivo finais intactos para leitura. Nunca reconstruir um clone perdido ou aceitar bytes diferentes sob a mesma reserva.
4. Persistência local por escrita exclusiva, sincronização de arquivo e diretório e registros imutáveis por fase. Arquivo parcial, fase ambígua, ausência de evidência, resposta incerta sem reconciliação, perda de exclusão ou divergência deixam `UNKNOWN` e todos os acessos operacionais fechados. Não apagar, liberar ou religar automaticamente. A prova de repetição cobre recuperação do processo local enquanto A e o controlador mantêm estado independente.

## 4. Construção e reconhecimento pelo código existente

- Clonar os bytes conferidos em outro inode privado sem links ou arquivos auxiliares. Em transação SQLite com guarda síncrona de exclusão, conferir integridade, FKs, catálogo 0018, ledger completo e exato 0001–0018 e ausência prévia de estruturas V2. Usar os mesmos limites explícitos de linhas e bytes na construção e leitura e `maxJournalEntries:1`. Instalar `FRESHNESS_JOURNAL_SCHEMA.head` e `.log`, multiconjuntos persistentes, índices ordenados e captura de mudanças.
- **Persistir as árvores.** O [gateway](../../server/intake/main-checkpoint-v2-gateway.mjs) exige mais que uma raiz calculada em memória. Reproduzir no auxiliar sintético somente a montagem física de `prepareMainCheckpointV2Migration`, sem invocar o ramo V1. Para cada tabela de `inspectMainCheckpointV2Catalogue`, usar a chave derivada e o namespace de `openTree` (privado), inicializar o multiconjunto, inserir cada saída de `scanMainCheckpointV2Table` e auditar. Montar `buildScheduleIndexesV2` com o mesmo escopo e chave derivada. Comparar `rebuildInstalledMainCheckpointV2` com `openMainCheckpointV2Gateway({...config,expectedRoot:root})`. Recomparar todas as linhas de negócio com a candidata por tabela, tipo, bytes e multiplicidade, inclusive o ledger. Gravar a cabeça de G na mesma transação. Fechar recursos, confirmar, selar arquivo privado somente leitura e verificar novamente a candidata original.
- Em processo novo verificar U/T/F, K, identidade física, arquivo, L em BOUND e compromisso recalculado. Criar `createMainCheckpointV2JournalHeadVerifier` com conexão ociosa e gênese verificada. Dentro da transação chamar [authenticateMainCheckpointV2JournalHead](../../server/intake/freshness-journal-verifier.mjs), exigir cabeça idêntica e count zero, abrir o gateway contra root e repetir auditoria dos dados. Fechar transação e recursos antes da projeção. Cabeça autoconsistente isolada não prova procedência.
- Executar [proveMainReceiptMigrationCandidate](../../scripts/main-checkpoint-receipt-migration-plan.mjs) com source 0018 V2 ociosa, expectedHead derivada de G e plano fixado. Target sem db, mesma instalação, tenant e store, geração, época e chave distintas. Revalidar L e arquivos após a projeção antes de aceitar o resultado. Exigir `source.head` exata, `target.receiptCount:0`, `candidateOnly:true`, `authorityVerified:false`, `activationPermitted:false`. Sem publicação, seleção, ACK, exclusão de mensagem ou envio.

## 5. Critério de revisão independente

QA deve recalcular os bytes e assinaturas com vetor sintético reproduzível e verificar o percurso positivo até a projeção. Rejeitar isoladamente LF ausente, campo extra, troca de papel ou tenant, assinatura inválida, aceite ausente, K diferente, cabeça coerente sem prova externa, operação inserida, alteração de linha, índice, ledger, inode ou arquivo. Simular duas tentativas para S com slots diferentes, recuo local, resposta assinada antiga, registro desaparecido e interrupção antes e depois de cada gravação e confirmação. Exigir uma só vinculação possível, reconciliação ou fechamento explícito e candidata original inalterada.

Faltam implementar e testar o emissor e leitor sintéticos, o registro independente e a inicialização física sem V1. A custódia real, prova de contenção e atualidade no host, autoridade operacional e aceite da cópia identificada permanecem fora deste ensaio. O PO avalia o recorte de laboratório separadamente.
