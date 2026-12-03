# Recuperação offline e catálogo 0018 — 03/12/2026

Corrigidos os casos 1309–1316, 1493, 1500 e 1501 do gate `/tmp/posta-gate-test-20261203.log`. As fixtures aplicam o catálogo atual 0018. A captura de token reconhecia até 0017, a inspeção de cópias recusava 0018 e o replay tinha uma segunda lista limitada a 0015. A expectativa positiva de inventário ainda dizia 0015. A causa foi integração incompleta do catálogo, não permissões do macOS ou falha de identidade física.

A captura passa pelo `validateSchema` exato da migração 0018, que compara o catálogo ao pin compilado. Mantém os validadores anteriores e as exigências de transação, conexão, vínculo de consentimento e ambiente experimental. Inspeção e replay reconhecem explicitamente 0018 somente após o inspector offline validar catálogo/checksums e retornar `operationalReady:false`. Nenhum caminho aceita versão arbitrária ou executa migração por causa dessa alteração.

O teste novo captura e constrói índice sobre 0018, conserva consentimento e recusa tabela extra ou view removida. O negativo de checksum agora altera a entrada 0018. Os demais testes continuam cobrindo fontes preservadas, alteração de bytes/inode, credenciais, conflito, ordem, assinatura SNS arquivada, capability original e resultados fechados. A falha de inode do primeiro ensaio intermediário ocorria porque o preflight recusava o catálogo antes de alcançar o hook; com o catálogo exato reconhecido, o teste voltou a alcançar a troca e recusá-la.

Validação final: **47/47** no host Node25; **25/25** no Linux Node22, usuário 1000, rede desativada e workspace readonly; lint e typecheck passaram; `git diff --check` passou. Logs e hashes estão no JSON adjacente. A suíte npm completa permanece coordenada pela raiz, sem duplicação nesta frente. Revisão independente solicitada ao QA após congelar estes arquivos.

Reconhecer o catálogo em uma cópia fechada não promove a migração 0018, não muda plano operacional selado, seleção, autoridade, boot, admissão, ACK ou envio. Não houve AWS, implantação ou envio.
