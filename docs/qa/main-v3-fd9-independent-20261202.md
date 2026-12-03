# QA independente — fonte de migração V3 e FD9

Data: 02/12/2026. Escopo restrito aos descritores, materiais e inicialização local. Parecer funcional: sem falha confirmada nos casos abaixo.

- O launcher seleciona a fonte quando o anchor V3 está presente, verifica os materiais e captura `source.sqlite` somente para leitura. Ao revalidar, compara identidade do descritor e do caminho, e o passa no FD9. O supervisor verifica identidade, modo e flags do descritor e os vínculos dos materiais. A unit candidata monta o diretório de migração em leitura. A configuração V2 mantém o caminho sem FD9.
- No host, `python3 -m unittest tests.posta_intake_coordinator_openat_test tests.posta_supervisor_release_v2_test` concluiu 20 testes sem falhas, com um skip de plataforma.
- Em `node:22.23.5-bookworm`, Linux isolado, `tests.posta_checkpoint_v3_source_test` passou 7/7 como root. Cobre ausência de seleção V3, descritor gravável ou ausente, substituição de inode, hardlink, sidecar, divergência de hash e modo da chave histórica.
- Na mesma imagem, os testes Node da fonte e do contexto V3 passaram 12/12. A primeira tentativa usou UID 1000 e falhou na pré-condição do materializador administrativo, que exige root; a repetição como root passou.
- Foi lido o resultado do ensaio systemd realizado pela infraestrutura em `/tmp/posta-v3-systemd1.log`, SHA-256 `08e959ee31b8cf80196f1c52704a948461945a2296ed7b0a034029dc3f98e777`. O registro informa execução sem entrypoint adaptado, serviços estáveis por 25 segundos, fluxo HTTP e uma reserva/confirmação com autoridade sintética. Na interrupção da aplicação, os processos da geração foram contidos e o registro dirty preservado.

## Hashes inspecionados

- `scripts/posta_intake_coordinator_openat.py`: `800d953179753c75feeb2e3d7ba9c6d68047fbd48b6a570e9b96b57601b0a7e9`
- `scripts/posta_supervisor_release_v2.py`: `cec434effa14aad8fb4139cd1eeb1e4e85982bf060b7a33c71cefefbc06b4a90`
- `scripts/posta_supervisor_role_profile_v2.py`: `8e64373d22e09017d885619237a5113c58ccb229446fe033296a85300dc599db`
- `server/intake/operational-main-migration-source.mjs`: `b5433e255f1a78b9156f001d9028eff0d0ab5cda8637cfabd9d06a90d6224d02`
- `infra/aws/candidates/checkpoint-v3/posta-intake-coordinator.service`: `6e9fe762e1516234ff37baf6837c71d91668bce5c64e4eebfc7b17f684de75fe`
- `tests/posta_checkpoint_v3_source_test.py`: `1e2275a2f6c2deca52535fc230436a73b1b32241363c81c02af3f5a7e4d690f1`

A autoridade do ensaio é sintética e não houve consulta AWS. O ensaio não conclui migração operacional, agendamento automático ou AC9. O log em `/tmp` é temporário; o relatório operacional da infraestrutura deve preservar sua evidência e os hashes finais.
