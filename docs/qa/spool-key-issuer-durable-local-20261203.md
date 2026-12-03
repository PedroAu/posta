# Emissor spool: diário durável e reconciliação histórica — 03/12/2026

Stories0.2/1.1, recorte @devops. A intenção e a custódia agora têm um componente durável testado, e uma reserva antiga pode ser reconciliada após avanço legítimo do HEAD global. **O emissor produtivo completo, testemunho atual e autorização de escrita ainda não estão compostos.**

## Implementação

`posta_spool_key_issuer_ledger.py` abre em produção exclusivamente `/var/lib/posta-spool-key-issuer`, Linux/root, diretório0700 e lock0600 exclusivo não bloqueante. A API interna por descritor permite testes isolados. A entrada fixa não cria diretório ou configuração implicitamente.

O diário persiste, nesta ordem, intenção canônica, materiais32B, selo dos inodes e intenção de dispatch. Arquivos0400, NOFOLLOW/CLOEXEC, link count1, O_EXCL, fsync do arquivo/diretório e repin de dev/ino/digest. A intenção guarda bytes exatos da transação e token determinístico; o componente verifica vínculo OP/digest e SHA/HMAC dos materiais reais contra os itens MATERIAL. Isso não substitui o builder tipado nem valida autoridade remota. Uma repetição só reutiliza bytes/inodes íntegros; arquivo parcial permanece para reconciliação, sem regeneração. O caminho de dispatch entrega os bytes somente na primeira gravação durável. Depois de reinício, um dispatch existente retorna observação-only; não repete a escrita por acreditar que a resposta se perdeu.

`operational-spool-key-reconciliation.mjs` exige auditoria do índice completo atual e inclusão exata de ROOT/OP/MATERIAL/KEY/RECORD da intenção antiga. HEAD pode ter avançado; a cadeia completa e a cabeça final devem continuar coerentes. O inspector antigo de fotografia exata permanece intacto. A entrada é capturada sem executar getters, proxies ou callbacks de array. Todos os gates de autoridade, unicidade, continuidade, escrita, ACK e envio permanecemfalse.

## Evidências

- 8/8 testes Python com transação do builder real e material sintético: reabertura, bytes/token, material incorreto, inode trocado com bytes iguais, arquivo parcial, plano divergente, falha de fsync, link/mode e disputa de lock entre processos.
- 3/3 testes de reconciliação e conjunto spool dirigido29/29PASS, incluindo QA anterior.
- Ensaio DynamoDB Local e Node22 em rede Docker interna sem portas: a transação foi obtida do diário Python após fsync; proxy descartou HTTP200 efetivamente após commit; outra instalação avançou HEAD; um novo processo Node reconstruiu a história e um novo processo Python abriu o diário sem redispatch. A observação antiga de HEAD exato recusou, e a inclusão histórica correta passou.
- O mesmo ensaio preservou exatamente um vencedor concorrente, recusou reutilização de material entre instalações, manteve retry explícito dos bytes/token originais sem duplicar e recusou índice parcialmente restaurado/cabeça divergente. O retry é instrumento explícito da fixture; não foi adicionado ao diário produtivo.
- Lint/typecheck passaram. O JSON adjacente registra fontes/logs/imagens. Nenhum processo ou container deste ensaio permaneceu ativo. A suíte npm geral é coordenada pela raiz; não foi duplicada durante edições paralelas.

## Limites e próximo trabalho

A fixture usa chaves sintéticas, seed administrativo local e Scan/Delete apenas para auditoria/adulteração de teste. O diário usa processos/arquivos reais, mas não simula perda de energia do filesystem nem prova IAM, custódia externa ou proteção contra administrador host comprometido. As cabeças esperadas da reconciliação são dados da fixture; não houve assinatura live de testemunho. Nenhuma factory produtiva foi liberada e nenhuma credencial, role, tabela ou witness AWS foi criado.

Falta concluir produtor fixo que gera/custodia/assina sob configuração administrativa pinada, canal de observação com identidade física/STS e testemunho fresco do HEAD global, journal de observações verificadas, gênese spool independente/GENV2 e integração contextoFD3+scopeFD6+executor ordenado. O contrato do witness global foi enviado à arquitetura antes de congelar bytes. Só depois disso persist/recovery em processos pode preceder a prova de barreira de negócio/replay/cutover e ACK. Um JSON assinado ou `indexMatchesHistory=true` isolado não emite materialUnique.
