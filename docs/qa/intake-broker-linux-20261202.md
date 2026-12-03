# Broker de ingresso — validação Linux de 02/12/2026

Escopo: Stories 1.1 e 0.2. Envio, ACK, exclusão SQS e promoção de produção permanecem fechados. Este registro acompanha a correção do caminho Node → helper → broker → writer; o writer SQLite local não substitui a autoridade externa DynamoDB da ADR-018.

## Falhas reproduzidas e correções

1. **Identidade com socket activation.** No Linux, o listener criado pelo systemd conserva suas credenciais em `SO_PEERCRED`; o cliente observou UID 0 mesmo quando o serviço aceitante usava UID dedicado. O protocolo agora recebe uma saudação não secreta com `SCM_CREDENTIALS` antes de enviar a operação. Cada fragmento da resposta exige a mesma tupla PID/UID/GID. O servidor ainda valida o cliente conectado por `SO_PEERCRED` e exige essa identidade nos fragmentos da requisição. HMAC, requestId e vínculo da operação são preservados; aceitar root não é a correção. A distinção é documentada no [manual Linux de sockets Unix](https://man7.org/linux/man-pages/man7/unix.7.html).
2. **Credenciais da unidade sucessora.** O writer procurava arquivos em `posta-intake-authority.service`, enquanto systemd entregava `LoadCredential` sob `posta-intake-authority-broker-writer.service`. O sucessor tem entrypoint próprio e paths fixos; a unidade antiga mantém os seus paths. O manifesto do broker e as units apontam ao entrypoint sucessor.
3. **Metadados do listener.** `fstat` do socket e `lstat` do caminho pertencem a objetos diferentes no Linux. A comparação inválida foi removida; o FD herdado exige socket AF_UNIX aceitando conexões, nome fixo e caminho de tipo, owner e modo esperados, estável em diretório protegido.
4. **Inicialização do banco privado.** A execução real encontrou `AttributeError` porque o resultado de `lstat()` era tratado como `Path`. A validação usa `stat.S_ISDIR`; o teste abre e reabre o banco privado e recusa diretório ou arquivo com permissões públicas.
5. **Incerteza e prazo.** O cliente Node agora mantém o bloqueio de mutações também ao receber uma resposta autenticada `UNCERTAIN`. Uma observação ou shutdown não apaga esse estado. Os prazos usam relógio monotônico, independente de ajustes do relógio civil.
6. **Grupo das credenciais systemd.** A execução em systemd 252 encontrou credenciais com UID exato do serviço, GID 0 e modo `0400`. Os leitores agora aceitam grupo root ou grupo do próprio serviço exclusivamente para essas credenciais, mantendo owner exato, link único, modo `0400` e estabilidade por descritor. O ledger continua exigindo grupo do serviço e os sources pinados continuam root:root. A [documentação de LoadCredential](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html#LoadCredential=ID%5B:PATH%5D) garante acesso ao usuário da unidade e root, não igualdade com o grupo primário do serviço. A revalidação Node também usa os campos existentes `mtimeMs`/`ctimeMs` de `Stats`, além de modo, owner e links; `mtimeNs` não existe sem a opção bigint.

Ancillary ausente, inesperado, duplicado ou truncado, UID incorreto, mudança de processo e saudação inválida são recusados. Descritores `SCM_RIGHTS` recebidos são fechados, pois transferência de FD não faz parte desse protocolo. O helper também revalida a identidade do caminho antes do envio e após a resposta.

## Evidências e limites

- Testes dirigidos do helper: 7 aprovados, incluindo troca do socket e falhas de credenciais. Cliente Node: 6 aprovados. Composição fechada: 5 aprovados.
- Testes Python selecionados em Linux/Docker, usuário `1000:1000`, mounts somente leitura e `--network none`: 43/43 aprovados, sem skips. Os quatro casos ignorados no macOS foram executados. Essa prova precedeu o ajuste de grupo de `LoadCredential`; a validação correspondente pertence ao ensaio systemd final.
- Typecheck e build passaram no host local, Node 25.8.1. Essa versão não está no intervalo declarado em `package.json`; o resultado não qualifica sozinho o runtime de release.
- **Gates finais sobre o código corrigido:** `npm test` executou 1.634 testes Node, com 1.619 aprovados, 15 ignorados e zero falhas; `npm run test:python` executou 388, com 384 aprovados e quatro ignorados. Lint passou com quatro informações preexistentes; typecheck, build e `git diff --check` passaram. O opt-in systemd foi executado separadamente, não contado como aprovação dentro dos skips da suíte geral. Os logs locais estão em `/tmp/posta-sprint-node-final-20261202.log`, `/tmp/posta-sprint-python-final2-20261202.log`, `/tmp/posta-sprint-lint-final-20261202.log` e `/tmp/posta-sprint-build-final-20261202.log`; são temporários, portanto este registro preserva os resultados e hashes relevantes.
- As provas de SQLite imutável por descritor e execução de bundle por FDs passaram em Linux/Node 24.22.0. A prova SQLite também passou em Node 22.23.3. Esses runtimes estão abaixo dos mínimos declarados e não qualificam a release. A tentativa de FD-exec em imagem Node 22 sem Python não passou e não é contada como sucesso.
- **Ensaio integrado final PASS — 3/3 testes, 6,7 segundos:** Linux, systemd 252 e Node 22.23.5, versão compatível com `package.json`. O wrapper usa imagem descartável, UIDs separados, dados sintéticos, FD3, `LoadCredential`, runtime sem rede e nenhum volume/dado do Posta. O cliente produtivo zero-arg executou reserva e confirmação por helper → broker → writer; a consulta SQLite verificou uma única operação `CONFIRMED`.
- **Timeout antes de despacho:** o writer foi suspenso antes de enviar a saudação. O cliente retornou `UNCERTAIN`, recusou nova mutação e não criou a operação no writer. Após retomada do writer e reinício frio do broker, `observeReserve` retornou `ABSENT/OPERATION_ABSENT`; o ledger permaneceu `UNCERTAIN`. Isso não prova perda de resposta depois de commit, e `ABSENT` não libera operação.
- **Identidade:** ambos os listeners retornaram PID 1/UID 0 via `SO_PEERCRED`, confirmando o defeito original. O caminho feliz e a observação passaram pelo protocolo de credenciais por mensagem e HMAC. O resultado de timeout sozinho não é prova de autenticação da resposta. Nenhum gate operacional mudou para verdadeiro.
- **Limpeza conferida pelo executor e pelo orquestrador:** `docker inspect` retornou `No such container` para `2cfca73822189b8e307fbc63faa210ac4b801552b69a63ca65e64c1764c5c4bd` e `No such image` para `sha256:8bd0ca422787fee67c7ce581c6c325a05165321b6cb2f58acb6a21f585142cf4`. A imagem pública Node usada como dependência de teste fica no cache local. Nenhuma operação AWS ocorreu.

Comando opt-in da prova final:

```sh
POSTA_RUN_AUTHORITY_BROKER_SYSTEMD_FIXTURE=1 \
POSTA_NODE22_IMAGE=node:22.23.5-bookworm-slim \
node --test tests/authority-broker-systemd-fixture.test.mjs
```

O supervisor do ensaio usa o cliente produtivo e as units candidatas do broker/writer; não substitui a integração com o launcher restrito do coordenador ou o supervisor operacional completo. QA independente revisou o protocolo, os validadores e o escopo da evidência sem P1/P2 residual nesse recorte. As provas de falha pós-commit permanecem unitárias, sem serem promovidas a recuperação completa systemd/AWS.

## Bytes vinculados à prova integrada

| Arquivo | SHA-256 |
| --- | --- |
| `scripts/posta_intake_authority_unix.py` | `d57d93c608a7e84c87978eb50203d84f2f16b54ce2c9ca23595dd85c2bfcd007` |
| `scripts/posta_intake_authority_broker.py` | `2cfe43b13a3c2e65e147bddb0dd67d3f17e214793e75d92ab8c6db9e2692b392` |
| `scripts/posta-intake-authority-broker-service.py` | `9d8960fe9684da1c62d9e65aa7156f317d46da7ff12941dee6cbab21a57ecd1f` |
| `scripts/posta-intake-authority-broker-writer-service.py` | `57aba083a046bb3682a50dec0412776909cff0c013be124db5e2d22ae881496e` |
| `scripts/posta-authority-broker-peer.py` | `b02b18a974e1ff2a94a522a29ae5f5d050937c18c6889548e1e7082f8f159944` |
| `server/intake/operational-authority-broker-client.mjs` | `285d3240becfb204f6dd1f98d48f84d00451b522b03c9c30176133a8ff8a8aa3` |
| `infra/aws/candidates/paired/posta-intake-authority-broker.service` | `50fb30837da57923e5efb680a361aae80d7bbe93d0f0ab425db34c743a9fca58` |
| `infra/aws/candidates/paired/posta-intake-authority-broker-writer.service` | `df479d542663921c366c8eda188ddddc7edcce6df8e9275177c9cc6bb643273f` |
| `tests/authority-broker-systemd-fixture.test.mjs` | `fe8c9e79592e6456625fd1df9695f94f3cdaf4da71f44ee94d9c1976b05ea62a` |
| `tests/linux/run-authority-broker-systemd-fixture.sh` | `2c4afbd8629baa46413fbe8e4ed08cc38f2d2e972a2b97b2151e65772a625df0` |
| `tests/linux/authority-broker-node22-probe.mjs` | `59a2e376c8f2e3930e3d3df80ab85c08711acdf30f747363f63f4990756458c5` |
| `tests/linux/authority-broker-socket-activation-probe.py` | `b1d26b903e73caa50b2e78b72cf437158335989798f6862a1e1eabfbe8affd01` |

## Pendências de produção preservadas

Ainda faltam autoridade externa efetiva, integração do executor com transações SQLite curtas, ligação operacional aos ingressos/SQS, contenção de banco e SES e recuperação completa no servidor AWS. O ensaio local não autoriza implantação, não recebe nem exclui mensagens reais e não conclui nenhum critério operacional das stories.
