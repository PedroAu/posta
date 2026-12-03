# Recuperação V5 pelo caminho operacional real — 2026-12-02

Ensaio positivo final 2: **PASS**, saída 0. `python3 tests/linux/run-operational-v2-systemd-composition-fixture.py --application-recovery`. O JSON irmão registra estados, hashes de fontes e releases, InvocationIDs e resultados duráveis.

## Resultado

A aplicação fez POST por HTTP e FD7 autenticado. A autoridade local aplicou a confirmação, mas a fixture descartou sua primeira resposta. O cliente recebeu 503, a composição anterior foi contida e os descritores/cgroups anteriores foram encerrados. O publicador administrativo real publicou pedido e manifesto de recuperação preservando main, ledger do dispatcher e geração criptográfica.

O launcher e o Node consultaram o modo pelo mesmo FD6 autenticado em fases únicas `launcher` → `runtime`. O modo deriva do manifesto protegido, pedido e reivindicação pinados; flags, variáveis de ambiente ou existência isolada do pedido não selecionam recuperação. O launcher omitiu o handshake do canal de domínio, e o entrypoint não carregou esse canal na nova sessão. Não se afirma ausência do número FD7 no processo Node, que pode reutilizar descritores internamente. A aplicação não foi iniciada no ensaio positivo. A policy V5 inteira permaneceu validada, com a aplicação excluída dos papéis vivos e seu UID ainda verificado pelo scan do host.

O entrypoint real selecionou `reconcile-committed` a partir da prova causal do journal e da autoridade. A sessão terminou com uma reivindicação e um resultado durável `reconciled`. Não foi usada injeção de operação na entrada da fixture.

- Reserva = 1 e confirmação = 1 antes/depois; a recuperação só acrescentou observações.
- Auditoria = 1 e epoch atual = 1 antes/depois.
- Main inode/dev, head completo e hash de `generation.dirty` preservados.
- Posição local/remota = 1, versão = 44.
- Supervisor e coordenador tiveram novos InvocationIDs. Ao final, supervisor/coordenador inativos com sucesso e todos os PIDs das roles, dispatcher e dependências em zero. Falhas por sinal nos dialers refletem sua contenção explícita.
- A recuperação não removeu dirty nem promoveu a sessão para admissão normal.

## Contraprova

Contraprova final 2: **PASS**, saída 0, opção `--application-recovery-refuses-app`. Iniciar a aplicação indevida na nova sessão restrita fez o supervisor fechar a geração: claim preservado, nenhum resultado de recuperação e nenhuma chamada adicional à autoridade (5 antes e 5 depois). Main, dirty, head e auditoria permaneceram idênticos; todos os PIDs foram contidos. O JSON registra explicitamente que a partida indevida foi tentada e que a aplicação continuava excluída da policy de execução.

## Validação e limites

116 testes Python dirigidos: 115 PASS, 1 skip. Nos bytes JS V5 congelados, o dev confirmou suíte completa de 1752 testes: 1734 PASS, 18 skips, 0 falhas; lint sem erros (5 informações) e typecheck PASS. Logs em `/tmp/posta-dev-mode-full.log` e relatório `operational-v5-recovery-entry-20261202.md`. QA independente acrescentou contraprovas do modo e do launcher com socketpair real Linux, com identidades systemd simuladas; esse recorte não substitui os dois ensaios systemd.

Os testes usam Docker Linux com rede externa desativada, sessão e autoridade mTLS sintéticas locais. Este recorte comprova recuperação causal de commit conhecido, não seleção automática de barreira ou de operação sem commit. Não comprova scheduler, SES, entrega, implantação ou prontidão em produção. O snapshot final do JSON vincula a evidência aos bytes examinados.
