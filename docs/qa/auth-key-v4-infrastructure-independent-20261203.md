# QA independente da infraestrutura de chave V4 — 03/12/2026

**Resultado local:** sem achado confirmado nos cenários examinados. O parecer cobre o provisionamento da chave, sua vinculação ao anchor e as evidências registradas da infraestrutura V4.

- Em contêiner Linux isolado, root e sem rede, os oito testes existentes de `posta_auth_key_test` passaram. Um teste independente adicional comprovou que uma segunda tentativa de provisionamento é recusada enquanto o lock está ocupado, preserva a identidade do arquivo selecionado e pode reutilizá-lo após a liberação.
- No host, os testes de chave, launcher e verificador somaram 28 testes, com sete skips dos cenários que exigem Linux root isolado. A execução em contêiner cobriu os seis skips específicos da chave.
- Os 17 hashes em `sourcesAtReport` do manifesto V4 conferiam no momento da revisão. O manifesto registra os ensaios systemd de autenticação e recuperação e distingue a criação inicial com seam de contenção da reutilização com contenção systemd real.
- O teste adicional é `tests/qa_auth_key_concurrency_test.py`, SHA-256 `921eefe0ae6f0239dfc3c2e2b780a64d25ecd41870464f82051019691c0e774c`. O JSON de evidência revisado tinha SHA-256 `0319eda2ca0d2b453aacde8e6854f32a094d7f0ece081f574c92ac0db69bbf42`.

A revisão não repetiu os ensaios systemd nem o fluxo completo de seleção. Rotação da chave, migração completa V4→V4, a repetição systemd V3 após o patch V4 e a validação da AWS permanecem pendentes. Nenhuma operação externa foi realizada.
