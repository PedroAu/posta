# O dono da transação escreve o primeiro pacote

**Story [0.2.1](../stories/0.2.1.story.md), AC4–6 · 15/12/2026 · ensaio fechado.** Este incremento testa o [ajuste proposto](ingress-consent-transport-candidate-20261215.md#próximo-ajuste-a-revisar). A [0.2](../stories/0.2.story.md) segue em Draft/NO-GO.

**Resultado.** Concentrar a escrita no dono da transação eliminou a ordem pendente em outro processo na topologia nominal. Ainda reproduzimos um pacote tardio se as duas pontas vazarem e o recuperador morrer. Fechar a leitura com `shutdown(SHUT_RD)` antes dessa queda impediu essa escrita no par Unix do ensaio. A falha pode ocorrer antes do fechamento. O resultado mantém a integração bloqueada.

## O que o ensaio mede

O preparador gera um UUID e sai antes da criação do par Unix e do registro sintético. O supervisor Node recebe a ponta de escrita. Ele mantém a trava global e a segunda transação de `observeSyntheticStart` durante o `writeSync`. O recuperador Python recebe a outra ponta. As cópias no controlador são fechadas antes da liberação da tentativa, salvo as falhas injetadas. Não há fila de ordens para um remetente autônomo. Os canais de controle são pares separados.

O controlador testa `flock` e `SQLITE_BUSY` de forma independente. O recuperador verifica a fila vazia, o UUID e PID, UID e GID por `SCM_CREDENTIALS`. Os processos sincronizam os pontos de queda por mensagens. O controlador exige saída por `SIGKILL` e relê o registro em outra conexão. No caminho normal, exige EOF antes de chamar o sucessor. Em todas as quedas do dono, o sucessor reutiliza o teste anterior de recuperação sem transporte. Ele recusa o ID original e um novo, registra o veto e recusa uma geração divergente. Todos os casos terminam com o ID original e `pending=1`.

| Caso | Estado persistido | Pacotes antes / após o veto confirmado | Evidência |
| --- | --- | --- | --- |
| `notice-first` | armed | 0 / 0 | Outro processo registra o aviso entre as transações com a trava global ocupada. |
| `before` | armed | 0 / 0 | O dono morre antes da escrita. O recuperador recebe EOF. |
| `after` | armed | 1 / 0 | O dono morre após a observação e antes do commit. Mesmo em armed pode ter havido transporte. |
| `committed` | started | 1 / 0 | O dono morre após o commit. |
| `duplicate` | armed | 0 / 0 | Mesmo após a saída, a cópia de escrita impede EOF até ser fechada. |
| `loss-before`, `loss-after` | armed | 0 ou 1 / 0 | A morte do recuperador fecha a única ponta receptora. A tentativa de escrita pela cópia remanescente recebe EPIPE. |
| `leaked-peer` | armed | 0 / 1 | **Contraprova.** Com as duas pontas duplicadas, o controlador escreve e recebe o UUID após o veto. As credenciais identificam o controlador. |
| `sealed-before`, `sealed-after` | armed | 0 ou 1 / 0 | Com ambas as cópias, o recuperador encerra a leitura antes da queda. A cópia emissora recebe EPIPE e a receptora retorna EOF. |

Nos cinco casos de perda do recuperador, ele toma a trava global e executa um UPDATE de aviso sem commit. O controlador comprova contenção de escrita e journal presente, mata o recuperador e confirma `pending=0` antes de chamar o sucessor. O novo processo pode persistir o veto mesmo sem prova de drenagem. O teste conserva a intenção e os identificadores no controlador. A perda simultânea dessa custódia e a ausência de repetição do aviso seguem em aberto.

## Limites e decisão

- A escrita residual desafia o canal com o UUID original. Não passa novamente pelo supervisor. A contraprova mostra por que um transmissor com descritor independente pode ignorar o veto.
- O encerramento da leitura foi exercitado após a morte do dono e verificação de fila vazia. A fixture controla o destino. Não há evidência equivalente sobre um servidor remoto, o SDK, filas internas ou bytes em trânsito.
- EOF após encerramento explícito não prova que todos os descritores foram fechados. Não há autorização de geração sucessora. Seguem pendentes a custódia autenticada, a cobertura de todos os escritores, a contenção real e a reconciliação de tentativas incertas.
- Sem alteração de release, serviço, flags, resposta HTTP ou ACK. Nenhum acesso a dados operacionais, rede externa ou provedor.

## Verificação local

- [x] 19/19 no Linux em cada configuração, com 10 casos novos e 9 anteriores. Os totais incluem os casos que exigem reproduzir falhas. No primeiro grupo de execução o preparador usa UID 65534 e o dono usa UID 0. No segundo todos usam UID 1001.
- [x] Biome lint dos dois novos arquivos JavaScript passou.
- [ ] Revisão independente de @qa e gates completos da story.

```sh
for profile in root restricted; do
  set --
  if [ "$profile" = restricted ]; then set -- --user 1001:1001 --cap-drop ALL; fi
  docker run --rm --pull never --network none --pids-limit 128 --read-only \
    --tmpfs /tmp:rw,nosuid,nodev,noexec,size=64m \
    --mount "type=bind,src=$PWD,dst=/workspace,readonly" \
    --mount "type=bind,src=$(realpath node_modules),dst=/workspace/node_modules,readonly" \
    --workdir /workspace "$@" node:26.14.0-bookworm node --test \
    tests/ingress-consent-transport.test.mjs tests/ingress-consent-sole-owner.test.mjs || break
done
node_modules/.bin/biome lint tests/ingress-consent-sole-owner.test.mjs tests/helpers/ingress-consent-transport-owner.mjs
```

## File List

- `docs/architecture/ingress-consent-sole-owner-20261215.md`
- `tests/ingress-consent-sole-owner.test.mjs`
- `tests/helpers/ingress-consent-transport-owner.mjs`
- `tests/linux/run-ingress-consent-sole-owner.py`
