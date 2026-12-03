# QA independente — registro global de chaves spool — 2026-12-03

## Resultado

**6/6 testes próprios Node 22.23.5/Linux PASS**, zero skips/falhas, e Biome PASS. Nenhum defeito funcional confirmado no contrato puro revisado. A prova é de registro histórico e consistência local, não de emissão produtiva, custódia, atualidade, exclusividade IAM ou materialUnique.

Os quinze hashes de fontes e cinco hashes de logs do artefato `spool-key-registry-global-local-20261203.json` coincidem com os arquivos atuais. O manifesto próprio `spool-key-registry-independent-20261203-hashes.json` registra esses sources, o teste e seu log. Produção não foi editada por QA.

## Revisão e testes próprios

`tests/qa-spool-key-registry-global.test.mjs` usa geração sintética local, assinatura Ed25519 e as funções reais de builder/verificador/auditoria. Não cria recursos externos nem lê/manipula ledger de captura.

1. Duas instalações intercaladas e rotações parciais sucessivas de payload/dedup: sete ações por rotação de uma chave, CAS do HEAD da instalação, somente um novo MATERIAL/KEY por rotação, preservação de seis materiais históricos e quatro registros assinados. Auditoria completa passa mesmo com itens em ordem inversa.
2. Reconstruir a mesma intenção preserva JSON exato da transação e ClientRequestToken. Mudar o predecessor global produz digest/token diferentes e a observação desse novo comando não confirma o antigo. Gates permanecem false.
3. Reusar os mesmos bytes sob outra finalidade e instalação produz a mesma chave MATERIAL no domínio global, embora os HMACs da instalação sejam diferentes. O conjunto hipotético de ambos os commits não passa na auditoria. A exclusão transacional real desse conflito é evidência separada do ensaio DynamoDB Local.
4. Omissão individual de cada item do histórico de quatro operações, duplicata, snapshot antigo ou cabeça esperada anterior são recusados. A reconstrução exige ROOT/HEAD/OP/MATERIAL/KEY/RECORD, não apenas presença dos materiais atuais.
5. O mesmo material em dois domínios administrativos diferentes tem partições diferentes e pode ter história válida em cada um. Isso confirma o limite documentado: unicidade dentro do domínio/emissor governado, não universal. Mesmo história/observação válidas nunca retornam permissão de escrita, unicidade atestada, ACK ou envio.
6. Após novas reservas legítimas avançarem os HEADs, o OP antigo permanece na auditoria completa, mas a observação pontual de sua cabeça anterior retorna false. O verificador não confunde história válida com a fotografia exata pedida.

Comando: `docker run --rm --network none --pids-limit 32 -v /Users/pedroaugusto/Documents/Pedro/Emails:/workspace:ro -w /workspace node:22.23.5-bookworm node --test --test-concurrency=1 tests/qa-spool-key-registry-global.test.mjs`.

Log: `/tmp/posta-qa-spool-registry-global.log`. Nenhum processo QA permanece ativo.

## Integração e limites importantes

A revisão do helper DynamoDB Local e de seu log confirma a correspondência com as alegações do artefato: seed explícito de ROOT/HEAD, nove ações para duas chaves iniciais, retry exato, duas reservas concorrentes via Promise.allSettled com um vencedor/um TransactionCanceledException, descarte real da resposta HTTP200 e reobservação por novo processo. O ensaio não foi duplicado. Ele não representa AWS/IAM real nem testemunho assinado fresco; os parâmetros de head fornecidos ao auditor são confiança externa ainda a compor.

O builder é uma função pura e seu Object.freeze protege apenas o objeto externo. Transaction/expectedItems aninhados não são uma intenção durável imutável. O emissor futuro precisa gerar fingerprints/HMAC internamente, registrar bytes/token exatos antes do despacho e impedir alterações/regeração após resposta incerta. Esta composição ainda não existe; não se promove o objeto do builder a capability de emissão.

A observação pontual exige o HEAD pós-operação exato. Se outra reserva avançar a cabeça antes da recuperação de uma resposta incerta, a operação antiga continuará recusada por esse helper, embora possa ser demonstrada na cadeia completa. O teste seis documenta o fechamento seguro e a necessidade de o futuro emissor/observador resolver inclusão histórica com testemunho atual; não há claim de recuperação produtiva nesse cenário. O ensaio local de resposta perdida não intercalou outra reserva antes da reobservação.

O template IAM candidato restringe partições, mas não comprova as políticas agregadas, exclusividade de escritores ou proteção por sort key. O emissor pinado e a auditoria integral precisam preservar ROOT/OP/MATERIAL; uma condição de ausência isolada não detecta restauração parcial. Identidade física da tabela, STS/DescribeTable, coleta Query consistente com paginação e HEAD estável, custódia e witness independente continuam pendentes. O código separa SPOOL/MAIN; não liga o codec ao supervisor nem o executor produtivo.

**authorityCurrent/materialUnique/materialWritePermitted/admission/ack/send permanecem false.** Nenhuma autorização de envio, ACK HTTP/SQS, persistência produtiva ou AC9 foi inferida. A ação QA antes bloqueada automaticamente não foi repetida nem contornada. Gates gerais permanecem da rodada coordenada; não se repetiu npm test.

## File List

- `tests/qa-spool-key-registry-global.test.mjs`
- `docs/qa/spool-key-registry-independent-20261203.md`
- `docs/qa/spool-key-registry-independent-20261203-hashes.json`
