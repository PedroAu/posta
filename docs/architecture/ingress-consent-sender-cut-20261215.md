# Veto e cópias do socket emissor

**Lote I · 15/12/2026 · [Story 0.2.1](../stories/0.2.1.story.md), AC4–6.** A [contraprova anterior](ingress-consent-sole-owner-20261215.md) produziu um pacote após o veto quando as duas pontas sobreviveram. Agora o sucessor encerra a escrita no emissor original, sem precisar controlar a leitura no destino. O teste cobre um único par Unix anônimo por tentativa.

**Resultado.** Mesmo após a morte do dono e do recuperador, uma cópia da ponta emissora pode escrever após o veto se o sucessor perder a custódia do socket. Com uma cópia de custódia válida, `shutdown(SHUT_WR)` bloqueou todas as novas escritas testadas naquele emissor, inclusive uma cópia ainda em trânsito no kernel. O destino pôde receber depois do veto um pacote que o dono já havia escrito antes. A tentativa continua incerta.

## Ordem e evidência

1. O controlador reserva um descritor de custódia antes de iniciar o dono. Captura tipo, dispositivo, inode e `SO_COOKIE` do socket Unix `SOCK_SEQPACKET`. Mantém as duas pontas residuais. Enfileira ainda um descritor emissor com `SCM_RIGHTS`, retirado da fila somente depois do veto. Vincula o pin ao arquivo do registro, à geração e ao UUID da tentativa sintética.
2. O dono Node e o recuperador Python são os mesmos da prova anterior. Os dois morrem por `SIGKILL`. A intenção do recuperador chega ao UPDATE de `pending`, sem commit. O controlador exige disputa de escrita, journal presente e releitura de `pending=0` após a queda. O recuperador não executa `SHUT_RD`.
3. O sucessor adquire a trava cooperativa e chama `registerNoticeWithSenderCut` no registro de teste. Na transação `BEGIN IMMEDIATE`, confere arquivo, geração, tentativa e fase. O adaptador Linux recebe apenas uma cópia da ponta emissora no cenário válido. Compara as identidades antes e depois do encerramento da escrita. O controlador tenta escrever enquanto a transação continua aberta e verifica a exclusão pelo sistema de arquivos e pelo SQLite.
4. O registro persiste `pending=1` mesmo quando a contenção é desconhecida. Somente a primeira gravação com corte comprovado na mesma transação retorna ordem confirmada. Uma nova tentativa de contenção pode encerrar escritas futuras, sem certificar retroativamente um commit anterior. O sucessor exige a recusa da tentativa original e de outra tentativa com novo UUID.
5. Após o commit, o teste retira a cópia em trânsito. Na contenção confirmada, tanto ela quanto a cópia já aberta recebem `EPIPE`. A ponta receptora recebe EOF depois dos dados pendentes. A direção inversa permanece utilizável, comprovando que as duas pontas ainda estão vivas. Os pacotes observados levam o UUID original e credenciais do kernel por `SCM_CREDENTIALS`.

| Caso | Evidência com as duas pontas sobreviventes |
| --- | --- |
| `before` | Queda antes da primeira escrita. Zero pacotes após o veto. |
| `after` | Um pacote anterior ao veto e registro em armed. Nenhuma escrita adicional. |
| `started` | Um pacote anterior ao veto e commit de started. Nenhuma escrita adicional. |
| `lost-proof` | O sucessor também morre depois do corte, antes do commit. A escrita continua bloqueada. Outro processo repete o corte e grava o veto. |
| `queued` | O pacote do dono, enfileirado antes do corte, foi lido depois do commit. Não houve escrita nova. |
| `lost-custody` | A cópia reservada é perdida. A cópia em trânsito consegue escrever depois do veto. |
| `wrong-end`, `wrong-cookie`, `wrong-generation` | A validação recusa cada substituição, conserva o veto e indica incerteza. A cópia em trânsito escreve depois do veto. Um segundo corte válido impede novas escritas sem mudar a classificação do primeiro veto. |

## Limites

O controlador sobrevive e guarda a intenção, os pins e o descritor reservado. O processo de custódia também possui capacidade de escrita enquanto a ponta estiver aberta. A prova depende de sua integridade, não autentica a persistência dessa custódia e não cobre perda de toda a instalação. O registro e o adaptador ficam em `tests/`. Os demais escritores de aviso e caminhos de transporte não foram migrados.

A observação vale para os descritores do mesmo socket. Não demonstra contenção de novos sockets, conexões reutilizadas, SDK, TLS, filas do provedor ou dados previamente aceitos. A ausência de prova mantém a necessidade de reconciliação. Nenhuma autorização de nova tentativa, liberação de barreira, ACK, configuração de envio ou alteração de produção foi introduzida.

## Verificação

- [x] 28/28 em cada perfil Linux, incluindo nove casos novos e as contraprovas esperadas. Ambiente descartável e sem rede.
- [x] 17/17 nas regressões do mesmo registro no contêiner Linux root com `node --test --test-name-pattern='durable ingress veto|serialized ingress notice' tests/operational-owner-test.test.mjs`.
- [x] Biome lint dos três módulos JavaScript alterados ou criados.
- [ ] Revisão independente e prova do caminho completo em perfil selecionado. A 0.2 segue bloqueada.

```sh
for profile in root restricted; do
  set --
  if [ "$profile" = restricted ]; then set -- --user 1001:1001 --cap-drop ALL; fi
  docker run --rm --pull never --network none --pids-limit 128 --read-only \
    --tmpfs /tmp:rw,nosuid,nodev,noexec,size=64m \
    --mount "type=bind,src=$PWD,dst=/workspace,readonly" \
    --mount "type=bind,src=$(realpath node_modules),dst=/workspace/node_modules,readonly" \
    --workdir /workspace "$@" node:26.14.0-bookworm node --test \
    tests/ingress-consent-transport.test.mjs tests/ingress-consent-sole-owner.test.mjs \
    tests/ingress-consent-sender-cut.test.mjs || break
done
```

## File List

- `docs/architecture/ingress-consent-sender-cut-20261215.md`
- `tests/helpers/ingress-consent-supervisor.mjs`
- `tests/helpers/ingress-consent-cut-writer.mjs`
- `tests/linux/ingress_consent_sender_cut.py`
- `tests/linux/run-ingress-consent-sender-cut.py`
- `tests/ingress-consent-sender-cut.test.mjs`
