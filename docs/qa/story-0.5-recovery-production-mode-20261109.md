# Recuperação experimental — mudança de modo

O executor experimental de replay recusava ser construído com `NODE_ENV=production`, mas não revalidava essa condição ao iniciar `drain` nem nas verificações posteriores da guarda global. Uma instância criada em outro modo poderia, portanto, continuar sendo chamada após a variável mudar para produção. Trata-se de uma fronteira interna de configuração, não de exploração HTTP demonstrada.

O executor agora recusa `drain` em produção e reavalia o modo ao consultar a guarda. No teste integrado com SQLite e autoridade simulada, a mudança antes da chamada recusou a operação antes de adquirir a guarda; a mudança ao entrar na guarda encerrou a tentativa como incerta, sem aplicar o replay. A suíte dirigida passou 33/33 com Node 22.23.3; lint dirigido e typecheck passaram.

Em teste adicional, o replay aguardou a aquisição da guarda de identidade, o modo foi alterado para produção e a espera foi liberada. A tentativa retornou como incerta e permaneceu bloqueada, sem marcador de replay no principal e com as duas entradas sintéticas ainda pendentes. Os 33 testes dirigidos, lint dirigido e typecheck voltaram a passar. Isso exercita apenas essa janela e não cancela transações ou chamadas já iniciadas em outras fases.

A checagem é pontual e depende da variável de processo. Não prova isolamento de host, impede escritores que não usam o executor, cancela efeitos já confirmados, nem estabelece durabilidade ou autorização de ACK. O executor e o bootstrap operacional continuam fechados para produção; Story 0.5 e Story 1.1 permanecem abertas.

- `server/intake/async-recovery-runner.mjs`: SHA-256 `e98c6ec27c898229c7561e719b9d5dca03a254ece9b6f88848582fba4b52d4a4`.
- `tests/intake-async-coordinator.test.mjs`: SHA-256 `91a8fc44f82a41f39825cc013b0465c073b87377acb1bf73f14efec671c9adc8`.
