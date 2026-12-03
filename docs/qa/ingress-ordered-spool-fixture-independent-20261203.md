# QA independente — staging e spool ordenado em fixture

03/12/2026. Story0.2, recorte de laboratório. **PASS funcional com limites explícitos; não é gate da story ou aceite produtivo.** Nenhum arquivo de outro agente ou fonte produtiva foi alterado por este QA.

## Evidência repetida e nova

A fixture original `run-operational-ingress-spool-fixture.py` terminou exit0 em Linux/Node22.23.5, container sem rede externa. Log `/tmp/posta-qa-ingress-spool-original.log`: persisted/persisted, reabertura ordenada, duplicate/duplicate e erro sob confirmação configurada como incerta. Todas as respostas completas do protocolo conservaram httpStatus503, ack/deletePermitted/send false.

Cinco casos próprios terminaram exit0, log `/tmp/posta-qa-ingress-ordered-spool.log`:

1. **Entradas inválidas:** token UTF8 inválido, JSON incompleto e alteração de Message sem nova assinatura falham; spool/order/conflicts continuam vazios e a autoridade sintética não registra operação. O mesmo canal continua capaz de aceitar depois um token válido.
2. **Reabertura e duplicatas:** descadastro e SNS criam duas intenções e sequências1/2. Após fechar e reabrir o spool, as duas repetições retornam duplicate. IDs, tipos, estados, nonce, ciphertext e ordem persistidos são idênticos ao snapshot anterior. O teste não alega ausência de todas as operações auxiliares de autoridade durante checagem de duplicata.
3. **Conflito de identidade:** dois eventos RSA válidos com mesmo TopicArn/MessageId e conteúdos distintos produzem uma intenção em quarantine e um conflito; a ordem continua com uma entrada. O segundo pedido não obtém confirmação de persistência utilizável nem ACK.
4. **Falha de confirmação na fase intent:** além da exceção, o teste comprova uma intenção local pending com uma entrada de ordem, autoridade sintética PREPARED e log dessa operação na fase intent. A repetição falha sem nova intenção, ordem ou operação de autoridade. O commit local não é descrito como rollback. Recuperação dessa incerteza não foi executada neste recorte.
5. **EOF em frame parcial:** uma linha de protocolo incompleta seguida de fechamento é recusada; não há stage completo, intenção, ordem, conflito ou operação de autoridade. Como o canal rompe, não há resposta503 nesse caso; há ausência de resultado/ACK.

Biome do helper próprio: PASS. Nenhum benchmark ou suíte geral foi duplicado; lint/typecheck/npm test do grafo completo continuam gates da coordenação. Ações anteriormente bloqueadas pela revisão automática não foram repetidas nem adaptadas.

## Lacuna observada no teste original

O ramo `expectFailure` captura qualquer exceção e retorna o rótulo `uncertain`. Isoladamente, esse assert permitiria passar por uma falha diferente daquela pretendida; não comprova em qual fase a falha ocorreu nem se existe commit local. A configuração `fixture.fail('intent')` realmente simula UNKNOWN no confirm, mas a asserção causal faltava. O novo caso próprio verifica PREPARED/phase intent e as linhas locais, fechando essa lacuna de evidência sem editar o teste do autor. Não foi identificado defeito produtivo pela revisão.

## Limites conferidos

- **Socketpair real, composição sintética:** coordenador e receiver são capabilities no mesmo processo Node. FD32 e FD33 são os dois extremos locais desta fixture; FD33 aqui não é o helper de certificados da composição V8. Não há launcher, systemd, autenticação de peer ou isolamento de papéis demonstrados.
- **503 é campo do protocolo:** o ensaio chama diretamente o canal; não instancia servidor HTTP. Assim, não se declara medição de resposta HTTP pública, proxy ou roteamento.
- **RSA real com origem de certificado sintética:** o verificador recebe PEM da fixture em uma Response local. Não houve fetchTLS, DNS/SNS real ou prova da origem administrativa do certificado.
- **Autoridade e chaves:** SQLite local representa a autoridade; chaves são buffers sintéticos constantes, attestations e exclusividade/fence são fixtures. Não comprova registro global, witness independente, GENV2, IAM, relógio operacional ou fencing entre hosts/processos.
- **Reabrir não é crash recovery:** arquivos são fechados e reabertos no mesmo processo, com gênese guardada em memória. Não se matou o processo durante commit, nem houve restauração, recovery em processo novo ou replay main. O estado incerto foi observado e permaneceu fechado.
- **Tamanho/carga:** são mensagens pequenas e poucos registros dentro dos limites da fixture. Não prova capacidade no limite SNS, disponibilidade sob carga ou AC9.
- **Privacidade/efeitos:** logs de resultados contêm apenas modos/flags; valores sintéticos de token/corpo/certificado não são emitidos. Não houve rede externa, envio, ACK, remoção de mensagem de origem ou alteração de ambiente produtivo.

O resultado é compatível com a Story0.2 manter NO-GO e seus ACs pendentes: runtime spool produtivo, recuperação/replay, origem confiável e barreira global continuam necessários antes de2xx ou envio.

## Artefatos QA

`tests/helpers/qa-ingress-ordered-spool-child.mjs`; `tests/linux/run-qa-ingress-ordered-spool.py`; este relatório; `ingress-ordered-spool-fixture-independent-20261203-hashes.json`. Hashes colhidos ao final. A File List da story deve receber esses caminhos pela coordenação; este QA preservou o arquivo compartilhado conforme a instrução de não alterar arquivos alheios.
