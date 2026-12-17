# Story 1.1 · Reabertura após logout do titular

**16/12/2026 · Proposta para revisão de arquitetura e dados.** A reabertura após revogação permanece bloqueada no perfil atual. A alternativa abaixo é exclusiva de uma nova geração. O lote AC provou a reprodução das linhas de sessão. O lote AD integrou a leitura V5 em laboratório e verificou o histórico com revisão e aprovação. O lote AE verificou o escritor e a recuperação com o supervisor local. A integração com o lançador da instalação e a ativação V5 continuam pendentes.

O caso é um login criado depois da gênese selada, seguido de revisão ou aprovação e da revogação dessa sessão. A [reprodução do histórico](../../server/intake/owner-revision-history.mjs) precisa demonstrar cada transição até a ponta confirmada. No perfil V4, o banco final identifica a revogação, mas perdeu a informação necessária para reproduzir a primeira transição. A verificação continua recusando a reabertura nesse caso. Esta análise não altera o protocolo, a seleção nem as permissões.

## Qual prova falta

1. No [login](../../server/intake/operational-auth-domain.mjs), o servidor sorteia 32 bytes. A representação hexadecimal entra em `sessions.token` e `login_operations.session_token`. O identificador da operação deriva do escopo e do UUID. A impressão do pedido de login deriva do e-mail. Nenhum dos dois depende do segredo sorteado.
2. A [raiz global V2](../../server/intake/main-checkpoint-v2.mjs) depende das duas tabelas e do índice `read_sessions_token_v1`. O [índice](../../server/intake/schedule-index-catalogue-v2.mjs) usa a chave da linha inteira e sua imagem autenticada, além do [prefixo protegido](../../server/intake/readset-index-catalogue-v2.mjs). Trocar o token pelo HMAC de logout mudaria as três contribuições. A divergência começaria na raiz do login e alcançaria as revisões feitas com a sessão ativa.
3. No logout, o servidor remove a sessão. O [gatilho de revogação](../../server/auth-session-schema.mjs) zera a referência com `NULL` e conserva o login como `revoked`. O recibo de logout mantém a impressão do token no domínio `posta/auth/logout-token-fingerprint/v1`, o UUID do logout e a identificação da chave. Isso permite verificar um pedido repetido que apresente o mesmo token. Não fornece a imagem histórica das linhas nem um vínculo explícito ao UUID do login. Mesmo com um único login e um único logout, conhecer essa associação não recompõe as raízes.
4. O [diário](../../server/intake/journal-schema.mjs) autentica em cada posição a raiz global pelo [encadeamento de compromissos](../../server/intake/freshness-journal-verifier.mjs). A autoridade confirma a ponta. Nenhum desses registros contém as contribuições históricas das duas tabelas e do índice. A [captura de alterações](../../server/intake/main-checkpoint-v2-change-capture.mjs) é consumida na transação. A [árvore](../../server/intake/persistent-row-multiset-v2.mjs) e o [índice persistente](../../server/intake/ordered-index-v2.mjs) removem as entradas antigas. O [recibo de raízes de leitura](../../server/intake/main-checkpoint-v2-gateway.mjs) depende da conexão e da raiz corrente.

Falta uma representação autenticada e reproduzível da sessão que participou da raiz anterior, sem depender da credencial revogada. O par selado antecede esse login. Um novo login também não repõe sua prova. Não procurar segredos em páginas antigas ou no WAL, não aceitar o cookie revogado como insumo e não pular a raiz intermediária. Comparar somente a ponta deixaria passar uma mudança indevida desfeita antes do logout.

## Proposta de perfil de sessão para nova geração

Manter o catálogo SQL de recibos 0019 e o algoritmo Merkle V2. Mudar o significado dos campos de sessão **desde a gênese**. O [esquema atual](../../server/migrations/0001-current-schema.mjs) usa texto em `sessions.token`, assim como o [recibo](../../server/auth-session-schema.mjs) em `login_operations.session_token`. O gatilho compara os valores. As impressões de login e logout aceitam 64 caracteres. A linha inteira, os índices e os gatilhos continuariam participando de cada raiz. A prova do lote AC abaixo usa o catálogo e o gateway reais para as transições de sessão.

A [âncora](../../server/intake/main-checkpoint-v2-anchor.mjs) teria uma nova versão com identificador explícito do perfil e identificadores e hashes de duas chaves independentes, de emissão e de consulta. Vincular a versão, o perfil e o hash da âncora ao plano de geração, à procedência selada, à seleção autenticada nas duas fases de FD6 e ao diário privado do supervisor. Recusar divergência, ausência, chave trocada ou seleção por ambiente, pedido ou versão SQL isolada. Manter os leitores anteriores fechados para a nova geração e vice-versa.

Para a primeira implantação desse contrato, exigir origem e gênese sem linhas em `sessions`, `login_operations`, `logout_operations` e `logout_operation_keys`. Se houver histórico, interromper a passagem. Preservar arquivos, recibos, catálogo, diário, selos e compromissos anteriores integralmente. Não limpar tabelas para satisfazer essa condição. Uma transição a partir de uma origem populada precisa de decisão própria.

### Dados e vínculos

Os nomes a seguir são propostos. Usar tuplas canônicas versionadas, com campos em ordem fixa e domínios distintos. Exigir revisão independente da derivação e do ciclo das chaves, com vetores de teste compartilhados entre plataformas. O escopo inclui perfil, instalação, MAIN, tenant, geração, época, titular, campanha e e-mail normalizado da âncora. As saídas SHA-256 e HMAC-SHA-256 usam hexadecimal minúsculo.

| Valor | Origem e uso propostos |
|---|---|
| `T` | Cookie de 64 caracteres. HMAC com a chave de emissão sobre domínio, escopo, UUID do login e segredo transitório obtido da senha verificada. Só sai na resposta de login autorizada. |
| `R` | HMAC com a chave de consulta sobre domínio, escopo e `T`. O texto marcado por U+001F seguido de `owner-ref-v1:<R>` ocupa os dois campos de sessão enquanto ativos e alimenta o índice existente. |
| `F` | SHA-256 sobre domínio do recibo de login, escopo e `R`. Ocupa `login_operations.request_fingerprint` e permanece na linha do UUID original após revogação. |
| Recibo de logout | O UUID próprio do logout recebe `R` em `logout_operations.request_fingerprint`, com titular, tenant e data. `logout_operation_keys` registra o identificador da chave de consulta. |

O [vínculo de login em FD6](../../server/intake/owner-revision-operation.mjs) conserva o digest canônico do pedido por e-mail. A recuperação deve validá-lo separadamente de `F`, inclusive para cancelar uma reserva sem commit. Adaptar as comparações atuais de [login e recuperação](../../server/intake/owner-revision-pinned.mjs) que pressupõem igualdade entre esses dois campos. Para logout, o digest do pedido seria `R`. Nenhum segredo de emissão, senha ou cookie entra em FD6, autoridade, diário, logs ou recibos.

### Emissão, repetição e revogação

1. Verificar a [senha](../../server/password-credential.mjs) e a identidade do titular. Antes de emitir ou repetir, autenticar a ponta e verificar o UUID. Só admitir um novo pedido sem efeito anterior ou uma repetição da mesma sessão ativa, confirmada e não expirada. Recusar revogação, cancelamento, conflito ou incerteza antes de derivar o cookie.
2. Derivar o segredo transitório por `scrypt` com custo ao menos igual ao da verificação e sal próprio que vincule domínio, sal da credencial, escopo e UUID. Nunca usar o hash de senha persistido como segredo de emissão. Não manter transação aberta durante a derivação. Revalidar posse, relógio, ponta, credencial e estado da operação depois da espera, antes de calcular `T`. Descartar a senha e zerar buffers transitórios. Na repetição, conferir a referência e `F` em tempo constante, devolver a mesma validade e não criar sessão, reserva ou linha nova. Se a senha mudou e a derivação diverge, recusar a repetição.
3. Na primeira emissão, inserir a referência marcada e o recibo no mesmo commit do diário. Só devolver o cookie depois da confirmação externa, com FD6 ainda válido e guarda verificada até a entrega. Recuperação de commit nunca emite cookie. Uma resposta perdida exige novo login com senha verificada e mesmo UUID.
4. Em **toda entrada** de autenticação, inspeção, fila, revisão, aprovação e logout, aceitar externamente apenas o cookie canônico e derivar `R` internamente. Recusar a marca pelo formato. Tratar `R` bruto, `F` ou outro digest hexadecimal recebido como candidato a cookie e exigir a mesma derivação, para que o valor gravado jamais sirva diretamente como credencial. Não oferecer comparação direta, alternativa legada ou conversão automática. O [leitor genérico](../../server/session-identity.mjs) aceita tokens antigos por igualdade. Impedir seu uso direto e o de SQL equivalente sobre dados desse perfil. A referência interna só pode chegar às consultas após a validação no coordenador.
5. No primeiro logout, exigir uma sessão ativa identificável desta geração. No mesmo commit, remover a sessão, verificar o gatilho que marca o login como revogado com `NULL`, inserir recibo e chave e registrar a raiz. Só repetir o mesmo UUID com o mesmo `R` e chave confirmados, sem reabrir sessão. Recusar logout órfão, outra operação sobre a mesma referência e associação ambígua. A recuperação do logout exigiria vínculo próprio no supervisor. O fluxo atual de recuperação de login continua exclusivo de login.

### Reprodução e critérios de prova

A [auditoria da ponta](../../server/intake/owner-revision-catalogue.mjs) precisaria reproduzir também os históricos só de autenticação. Construir um mapa dos recibos de logout calculando `F` a partir de cada `R`. Exigir correspondência única com o UUID de um login revogado do mesmo escopo. Para cada recibo, recalcular o identificador de operação do diário com o escopo e o UUID de `operation_id`, verificando tipo, posição e ordem de login e logout. Cancelamentos sem efeito conservam a raiz anterior e não podem apresentar recibo. Para login ativo, extrair `R` da referência marcada e verificar `F`. Recusar duplicatas, vínculos ausentes, chave divergente ou recibos sem evento correspondente. Reproduzir em memória as duas linhas originais, o índice e a revogação por gatilho, sem calcular `T`. Comparar **cada raiz** com o diário autenticado até a ponta confirmada.

Manter o conjunto de sessões por referência e remover exatamente a revogada na posição do logout. Uma revisão requer titular e escopo corretos e ao menos uma sessão já criada, válida e ainda ativa naquele ponto. Os recibos atuais identificam o titular. A reprodução não comprova por si só a apresentação da senha ou a posse histórica do cookie. Provar qual cookie específico autorizou uma revisão com sessões simultâneas exigiria outro vínculo no recibo.

### Casos obrigatórios antes de aceitar o perfil

- Login, revisão, aprovação, logout, checkpoint e reinício com todas as raízes idênticas. Repetir com duas sessões simultâneas e revogação em ordem inversa.
- Resposta de login perdida antes e depois da confirmação. Mesmo UUID e senha correta só recuperam sessão ativa. Senha incorreta, alteração de credencial, expiração, revogação e repetição de logout com outro cookie devem falhar.
- Provar recusa de referências em todas as entradas, de mistura entre perfis e de recuperação pela direção errada. Testar perda de posse ou autoridade antes e depois de cada commit.
- Trocar associações de logout, chaves, UUIDs, titular, geração e índices. Inserir revisão após a última revogação e alteração transitória desfeita antes da ponta. Cada desvio deve impedir a reabertura.

## Evidência local do bloqueio atual · lote U

Em Linux isolado e sem rede, quatro casos dirigidos passaram no [histórico de revisão](../../tests/owner-revision-history.test.mjs) e no [domínio de autenticação](../../tests/operational-auth-domain.test.mjs). A reabertura com login ativo funcionou. A remoção do token por logout e uma alteração temporária em outra tabela causaram as recusas esperadas. O teste de impressão verificou a estabilidade do HMAC. A autoridade era sintética. Esses testes não demonstram reabertura bem-sucedida após revogação.

```sh
node --test --test-name-pattern='closed owner reopens|no remaining token|temporary foreign table mutation|logout fingerprints' tests/owner-revision-history.test.mjs tests/operational-auth-domain.test.mjs
```

## Prova parcial · lote AC

O [ensaio de referências](../../tests/owner-revision-session-reference.test.mjs) usa uma cópia sintética da gênese com catálogo 0019, gatilhos e checkpoint V2. Cria duas sessões e as encerra em ordem inversa. Após fechar a base e limpar a chave de consulta, abre a cópia inicial e lê os recibos finais. As quatro transições são medidas em uma transação. A reprodução usa a gênese, os recibos finais, a configuração com a chave de integridade V2 e a função pública de impressão. A sequência de UUIDs e as raízes esperadas ficam em memória. Ela reconstrói as quatro raízes sem senha, chave de emissão ou cookie. A substituição do titular do login, a troca das associações dos logouts, a duplicação de referência e a divergência em uma raiz intermediária impedem a verificação.

O prefixo começa com U+001F, que o leitor genérico de sessão rejeita. A prova cobre esse leitor e a inclusão da referência no índice. Ainda há consultas SQL diretas que precisam de separação explícita no perfil novo. O ensaio usa valores aleatórios para simular cookies. Não emite credenciais, autentica uma nova âncora, verifica uma cadeia externa de operações ou inclui uma revisão de campanha intercalada. O formato antigo continua recusando o histórico incompleto.

## Verificação local com revisão e aprovação · lote AD

O [perfil V5](../../server/intake/owner-session-profile.mjs) exige duas chaves distintas de 32 bytes e os respectivos identificadores e hashes na âncora. A [origem](../../server/intake/owner-revision-provenance.mjs) usa os protocolos `POSTA_OWNER_SESSION_V5_LINK_V1` e `POSTA_OWNER_SESSION_V5_SEAL_V1`. Na leitura, o perfil deve coincidir com a seleção autenticada da cópia e do arquivo ativo. A [validação da origem e da gênese](../../server/intake/owner-session-snapshot.mjs) exige tabelas de autenticação vazias e credencial no formato aceito pela derivação. Os testes recusam credencial legada ou sessão presente antes de consultar a autoridade. Não há conversão implícita da V4.

As tuplas abaixo usam JSON compacto em UTF-8. O escopo segue a ordem da seção de dados com o identificador `owner-ref-v1`. O [domínio](../../server/intake/owner-session-domain.mjs) confere a senha e revalida a leitura fora da transação de escrita. A preparação do login é consumível uma vez. A credencial usa 32 caracteres hexadecimais minúsculos de sal, dois pontos e 128 de hash.

1. Derivar 64 bytes por scrypt com a senha e o sal `["kdf",escopo,uuid,salHex]`. Calcular T por HMAC-SHA-256 com a chave de emissão sobre os bytes de `["issue",escopo,uuid]` seguidos dos 64 bytes brutos. Limpar o segredo transitório.
2. Calcular R por HMAC-SHA-256 com a chave de consulta sobre `["lookup",escopo,T]` e F por SHA-256 sobre `["login",escopo,R]`. O vínculo de operação do supervisor mantém o digest do e-mail no login e usa R no logout.
3. A [reprodução](../../server/intake/owner-session-history.mjs) identifica o login revogado por F, exige prazo exato de sete dias e confere a remoção pelo gatilho. O leitor compara cada raiz com o diário e exige a correspondência final entre sessões e recibos.

O [ensaio Linux](../../tests/owner-revision-session-live.test.mjs) registrou dois logins, a revisão, o encerramento da segunda sessão, a aprovação pela primeira e seu encerramento. A reabertura em uma nova conexão com perfil recarregado verificou as seis transições sem cookie. A apresentação do cookie revogado falhou. Um novo login permitiu validar a sessão seguinte. A prova usa o mesmo processo de teste, escritor de laboratório, SQLite e autoridade simulada. Uma revisão inserida após a última revogação e uma alteração transitória desfeita antes da ponta impediram a reabertura. A contraprova de extensão de prazo usa uma projeção em memória.

A [entrada de leitura](../../server/intake/owner-revision-pinned.mjs) não concede escrita. Ao fim do lote AD ainda faltavam o plano de instalação autenticado para V5, o escritor preso ao mesmo arquivo e à mesma geração, a recuperação após perda de confirmação, a emissão do cookie somente depois da confirmação externa e a rota HTTP de encerramento. O ensaio não demonstra posse histórica de um cookie específico em uma revisão com várias sessões. A ativação continua bloqueada.

```sh
node --test tests/owner-revision-session-profile.test.mjs tests/owner-revision-session-live.test.mjs
```

## Escrita e recuperação sob supervisão local · lote AE

O [escritor V5](../../server/intake/owner-revision-pinned.mjs) recebe o perfil por uma entrada separada. Antes de gravar, confere o vínculo de origem, o selo, os descritores, o arquivo ativo com seus arquivos auxiliares e todo o histórico. Duas consultas à autoridade precisam confirmar a mesma ponta. No laboratório, os processos de Node e Python se comunicam pelo FD6. A autoridade, as credenciais e os dados são sintéticos.

- **Login.** O supervisor associa o UUID ao digest do e-mail e fornece os limites do relógio. A preparação do login verifica o diário antes da derivação, confere a credencial sem manter transação aberta e verifica novamente a guarda e a versão do banco. Uma repetição válida consome a preparação e devolve o mesmo cookie com a validade original. Só um pedido inédito pode reservar. A gravação e a atualização do diário ocorrem juntas. O resultado exige confirmação observada da autoridade e resposta de encerramento pelo FD6. Uma segunda leitura do limite superior do relógio depois dessa resposta impede devolver um cookie que expirou durante a espera.
- **Revisão e aprovação.** O escritor verifica a sessão por referência derivada do cookie, incluindo os dois extremos da janela de tempo. A autorização é revista no arquivo ativo antes da alteração, no commit e nas releituras. Cada revisão e aprovação permanece vinculada ao recibo da operação original.
- **Logout.** O UUID e a referência identificam a revogação. O escritor exige a sessão ainda válida imediatamente antes do commit e verifica o recibo contra a remoção da sessão. Uma repetição só reconhece a mesma referência revogada. Não recria a sessão.

### Decisão após interrupção

| Estado verificado | Ação admitida |
| --- | --- |
| Reserva de logout sem efeito local | Conferir o selo original e a referência ainda presente no arquivo ativo. Obter o cancelamento da reserva e registrar uma única transição com a raiz de dados inalterada. Uma sessão expirada continua expirada. |
| Efeito local confirmado no diário e confirmação externa ainda não despachada | Revalidar a operação, o predecessor, o sucessor e o recibo. Confirmar a mesma operação e conferir a ponta e a finalização. |
| Tentativa de confirmação ou de finalização de cancelamento já registrada | Somente consultar operação, ponta e finalização. Não despachar novamente. |
| Provas divergentes ou incompletas | Recusar a recuperação e conservar o estado para investigação. |

A [validação do supervisor](../../scripts/posta_supervisor_owner_binding.py) exige o selo da ação original no diário privado. As [entradas de recuperação](../../scripts/posta_supervisor_owner_dispatch.py) distinguem login, logout, cancelamento e observação final. A recuperação não libera cookie. Para recuperar uma resposta de login perdida, o cliente ainda deve apresentar a senha e o UUID originais, com a sessão vigente.

O [ensaio entre processos](../../tests/owner-revision-session-write.test.mjs) exercita os descritores do laboratório e a autoridade simulada. O perfil não está selecionável pelo lançador instalado. Ainda faltam a autenticação do pacote e das duas chaves da instalação, a ligação das rotas HTTP e FD7 ao perfil V5, a prova da continuidade das proteções de login e a validação com a autoridade real. O ensaio não concede permissão de envio.
