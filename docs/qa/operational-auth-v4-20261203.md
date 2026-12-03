# Autenticação operacional V4 — 03/12/2026

Recorte local conforme ADR-018. Login, consulta de sessão e logout usam o adapter HTTP normal → canal FD7 autenticado → coordenador → scope FD6 → reserva/journal/checkpoint/confirm. O adapter não possui banco, chave de integridade ou credencial de autoridade. Nenhuma chamada AWS nem envio ocorreu neste recorte.

## Comportamento

- `/api/session` expõe somente a projeção pública. `/api/auth/login` e `/api/auth/logout` mantêm os endpoints legados. CSRF/Origin e limite existente de 30 tentativas/15 minutos são aplicados; o erro de limite é JSON.
- Login faz scrypt assíncrono fora de transação e scope de escrita, inclusive o trabalho dummy para usuário ausente. Dentro da transação revalida proprietário configurado, tenant, demo e os bytes exatos da credencial. Nenhuma senha ou hash da senha entra na tabela de operações.
- A UUID estável do frontend é mantida enquanto o resultado é incerto, inclusive em nova tentativa com senha errada. O armazenamento do navegador contém somente UUID e o identificador de email do pedido, nunca senha, cookie ou resultado. Não existe retry automático. Clientes antigos sem header continuam com tentativa única, sem garantia de retomar uma resposta perdida.
- Login e resultado da operação são gravados junto ao journal; repetir requer senha válida novamente e devolve somente a mesma sessão ainda vigente. Sessão revogada/expirada gera conflito e nunca é recriada pelo mesmo pedido.
- O token interno retorna somente ao adapter para `Set-Cookie` HttpOnly, SameSite=Strict, Secure em HTTPS, Path=/ e duração de até sete dias. JSON de login/logout contém apenas `{ok:true}`. Logout só limpa o cookie depois da confirmação.
- Logout apaga a sessão e remove a referência do login, preservando tombstones. A referência do pedido usa HMAC-SHA256 com domínio `posta/auth/logout-token-fingerprint/v1`, tag de ausência/presença e comprimento uint32 BE seguido dos bytes do cookie. MAC e keyId permanecem locais; não são bearer nem resposta HTTP.

## Chave e compatibilidade

Anchor `POSTA_INTAKE_MAIN_ANCHOR_V4` acrescenta exatamente `authFingerprintKeyId` e `authFingerprintKeySha256` ao V3. O parser V3 continua estrito. A credencial fixa `posta-intake-auth-key` tem 32 bytes e é carregada exclusivamente no coordenador; proprietário, modo, inode e digest são revalidados e os buffers são zerados no fechamento. Falta, mudança de bytes ou substituição do arquivo fecha a capacidade. Auth mutations não têm fallback SHA nas versões antigas. Consulta de sessão legada continua permitida em V3 normal; recovery recusa autenticação.

A migration0014 foi preservada byte a byte. A migration0015 é aditiva e cria `logout_operation_keys` (UUID, keyId, estado terminal), ligada transacionalmente ao MAC em `logout_operations`. Registros antigos da0014 não são apagados, transformados em HMAC por suposição ou atribuídos automaticamente a uma chave. Um banco com tombstone sem chave fica fechado para V4 até uma transição auditada específica. Troca de keyId em tombstones também bloqueia bootstrap.

A política de provisionamento/continuidade e seleção pertence ao recorte infra: mesma chave e keyId entre sucessões, sem rekey automático. O plano de migração compilado V2 permanece com destino0013; esta implementação não autoriza executar0014/0015 no banco operacional vivo nem amplia aquele plano silenciosamente. As fixtures inicializam schema e chave antes da gênese.

## Verificação

Snapshot funcional final deste recorte, sem aceite da suíte geral compartilhada:

- 58/58 testes Node22 Linux de migration/bootstrap/recuperação/readers, executados com UID1000 e rede desativada.
- 25/25 testes dos pacotes coordinator/application.
- 11/11 testes finais Node22 Linux, rede desativada, incluindo HTTP/FD7 login→sessão→consentimento autorizado→logout; duplicação concorrente; senha errada no retry; perda de confirmação em login e logout com recovery exata; expiry/REPLACE; key missing/digest/inode/keyId; CSRF/throttle; continuidade de0014; e UUID de frontend. Log `/tmp/posta-auth-v4-final.log`, terminal0, 25,686s.
- 2/2 testes de correção forward após remover colisão do ID sintético com a migration real. Log `/tmp/posta-auth-forward-regression.log`.
- Lint e typecheck aprovados antes da rodada final; seis informações de lint preexistentes.
- A primeira rodada geral terminou com 1762 testes, 1718 PASS, 25 FAIL, 19 SKIP. Uma falha era o ID futuro0014 hardcoded na fixture de correção forward; corrigido para derivar o próximo ID e revalidado (2/2). As outras falhas observaram o grafo temporariamente incompleto da implementação paralela de certificado compacto. Essa rodada não é aceite geral.

O teste de throttle encontrou resposta textual padrão do rate limiter; o adapter foi corrigido para JSON e o teste final passou. A infra comunicou PASS de recovery systemd V4 com chave/provisionamento reais; o ensaio específico de autenticação systemd ainda está em curso no handoff e não é contado aqui como PASS. A suíte geral final será coordenada após freeze do trabalho paralelo, conforme orientação do agente principal. Sem aceite AC9, produção ou envio. Descadastro, feedback, controles e relatórios operacionais completos continuam tarefas próprias do goal.
