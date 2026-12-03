# Cobertura de origem e barreira de replay — análise local

03/12/2026 · Story 0.2 · Sem alteração de runtime ou liberação operacional.

O watermark de `operational-closed-intake-handoff.mjs` captura uma identidade declarada, sequência, contagem, digest da ordem, checkpoint e head em snapshot sob guards fornecidos pela fixture. A comparação com a cópia exige todas as intenções aplicadas e nenhuma pendência, quarentena, conflito ou identidade divergente. O resultado declara explicitamente `sourceCoverageVerified:false`, `replayCoverageVerified:false` e `journalAuthenticated:false`. Não comprova que o watermark corresponda à origem histórica autêntica ou à fronteira após cessar ingresso, nem que um processo anterior tenha sido contido.

A barreira interna de replay é registrada em `intake_spool_conflicts`. A nova contraprova conserva a linha exata da barreira e uma intenção aplicada na cópia; o validador de cobertura a rejeita, pois exige zero conflitos. Não se removeu a linha para obter um resultado positivo. Mesmo uma comparação positiva em cópia sem conflitos declara cobertura de origem e journal não verificados, portanto não autoriza retirar a barreira real.

Uma composição futura precisa ligar sob a mesma exclusão efetiva: identidade física e geração dos bancos e sessão; watermark durável estabelecido após fechamento das admissões; sequência e digest da ordem autenticados; journals e heads de spool/main e autoridades atuais; resolução causal de reservas e confirmações incertas; ausência de trabalho em voo, quarentena e outros conflitos; e prova de que todas as intenções até o corte foram aplicadas. A exceção para a barreira exata precisaria ser específica e vinculada à capability autenticada, sem ignorar conflitos reais. Não há issuer produtivo dessa capability neste recorte.

Somente depois dessa cadeia, remoção exata, journalled e confirmada poderia ser avaliada. Resposta perdida na remoção é estado incerto mesmo se a linha local desaparecer; exige reconciliação e revalidação antes de qualquer liberação. Uma confirmação dessas condições seria distinta de permissão para ACK, exclusão SQS ou envio.

Validação local: `tests/operational-closed-intake-handoff.test.mjs` 11/11 em Node 22.23.5/Linux, container sem rede. O cenário novo observa explicitamente linha de barreira e intenção aplicada e verifica recusa. Os demais cenários verificam formato, divergências e limites da cópia. Nenhum AWS, envio ou alteração de estado produtivo foi realizado.
