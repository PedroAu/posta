# Capability host V2 e cliente de despacho

02/12/2026. Incremento da Story 1.1, conforme ADR-018.

O entrypoint produtivo obtém a capability por snapshot pinado, duas observações com desafios novos e fechamento do canal de observação. A capability host é usada para criar o cliente FD23. O registro compartilhado preserva provenance Lambda e host e mantém identidades derivadas revogáveis. O cliente exige claim exclusivo por capability host e transporte. O loader do FD23 aceita uma única abertura por processo. Fechamento drena chamadas pendentes e respostas recebidas depois do fechamento são classificadas UNKNOWN.

O snapshot revalida permissões e identidade dos arquivos, diretório e FD25 antes de emitir e usar a capability. Cópias, serialização e Proxy são recusados. Uma mudança detectada revoga o snapshot permanentemente.

## Verificação

- 23 testes dirigidos de protocolo, cliente, loader e sessão aprovados na revisão independente.
- Probe independente em Linux/Node 22.23.5 com UID 1000, cap-drop ALL, no-new-privileges, network none e repositório somente leitura. Socketpair não bloqueante herdado em FD23. Segunda abertura recusada com canal aberto e fechado. Resultado POSTA_AUTHORITY_V2_CHANNEL_LOADER_OK e exit 0.
- 19 testes do empacotador restrito aprovados, incluindo bundle real sob allowlist original.
- Lint aprovado com quatro informações preexistentes. Typecheck e build aprovados.
- Suíte Node completa concluída com 1.714 testes, 1.696 aprovados, 18 opt-ins pulados e zero falhas. Log temporário em /tmp/posta-host-capability-tests-final.log. Os últimos ajustes de one-shot FD23 e drenagem em finally receberam também a rechecagem dirigida e o probe Linux acima.

QA encontrou e reproduziu múltiplos clientes usando o mesmo transporte e resposta CONFIRMED após fechamento. Ambos foram corrigidos e rechecados. O teste integrado da sessão executa observeHead, reserve, observe, confirm e observe usando respostas sintéticas vinculadas à identidade host genuína.

## Trabalho restante

O entrypoint ainda aguarda trabalho após construir o cliente e o contexto spool. O loader main gravável, o journal próprio e o executor ainda precisam ser conectados. Os testes não executam AWS, banco main operacional ou transmissão. A composição systemd e o ingresso main/spool estão sob integração separada. Story 1.1 permanece InProgress.

## SHA-256

- `server/intake/operational-v2-bindings-capability.mjs` — `39705d36f3ce08143ee74a9ede4ee9f27b83a878b6c6dd58ea4926f6c979961f`
- `server/intake/operational-v2-coordinator-artifact-loader-engine.mjs` — `e6106deee595d6223a6971ef73991a75cf64e700870145925efd096fa59fb435`
- `server/intake/operational-v2-coordinator-witness-session.mjs` — `54191fa60fd5a1188e152fc525c692ac11167cc3df7713d4fd361f14d48bfe0e`
- `server/intake/operational-v2-unified-witness-bindings.mjs` — `75aead6fb8db6bc54c956488166ec85d0949abfd77dd119268aaa4d4ec0129e0`
- `server/intake/operational-v2-authority-protocol.mjs` — `5c70bcbbcf84bb35dbf6310e7ac833c0aa78143fc9e2c8d87dfcf70d45abc2fc`
- `server/intake/operational-v2-dispatch-client.mjs` — `84bf0ec2853c33db9cdb988ae4e69ad621407ec7dbeecbbf953254b3475cec96`
- `scripts/posta-intake-coordinator-context.mjs` — `29e6414bb23a47df0fc8863a39385a9e8cd47403ce44834df837647fc3e52347`
- `tests/operational-v2-coordinator-artifact-loader.test.mjs` — `9b9b382010f762b9ae34116fb2779d3bbcebd3022619532e126ec92779942468`
- `tests/operational-v2-coordinator-witness-session.test.mjs` — `330baac0fdb5c5e9e11ff8f8f5c18a8fb7c88e3a8f8a01ab18c50a86b901fb4c`
- `tests/helpers/operational-v2-dispatch-channel-loader-probe.mjs` — `d205aefa453096f677bbb25e6a04d3731931ba1aa01558e64a0897cf8f7c6d4e`
