# Story 1.1 · Procedência de 0018 para 0019 com checkpoints V2

**16/12/2026 · Lote Q · Contrato experimental para revisão de dados e arquitetura.** Esta verificação só cobre cópias seladas no instante de criação de 0019, com a tabela de recibos vazia. A [decisão da escrita](posta-aprovacao-escrita-v6-20261216.md) mantém a operação fechada. O [emissor sintético](../../tests/helpers/owner-revision-pinned.mjs) existe apenas nos testes.

## Por que os arquivos são distintos

O [ADR-019](decisions/ADR-019-operacoes-agendamento.md) atribui à família `POSTA_MAIN_CHECKPOINT_MIGRATION_*_V1` um predecessor V1. Aqui, as duas pontas usam V2. O [materializador offline de recibos](../../scripts/main-checkpoint-receipt-migration-materializer.mjs) identifica explicitamente seus arquivos como candidatos. Ambos os formatos continuam restritos aos seus fluxos. O formato experimental abaixo exige uma transferência assinada verificada pelo cliente V2 do host e duas observações atuais independentes da evidência histórica.

## Entrada e verificação

O [carregador de descritores](../../server/intake/owner-revision-pinned.mjs) exige `provenance.link` e `provenance.seal`, cada um com `fd` e `path`, além do par de bancos, âncoras, chaves, transferência, finalização, seleção e guarda de exclusão do lote P. Os quatro arquivos devem ter identidades físicas distintas. Os descritores emprestados são somente leitura. O dono deve ser o usuário atual ou root, o modo deve ser 0400 ou 0440 e o grupo de leitura, quando presente, deve corresponder ao grupo efetivo. O arquivo regular precisa ter um único nome, caminho real e diretório pai protegido contra escrita de grupo ou terceiros.

O [verificador de materiais](../../server/intake/owner-revision-provenance.mjs) lê os arquivos por posição. Calcula o SHA-256 dos bytes integrais dos dois bancos em blocos de até 64 KiB. Reconstrói o vínculo e o selo a partir dos valores observados e compara os bytes completos. O carregador mantém as verificações de identidade e metadados dos arquivos durante a auditoria local, as consultas à autoridade e a segunda auditoria. Uma falha interrompe a verificação.

### Codificação

Cada arquivo de prova tem até 16 KiB. A codificação é JSON UTF-8 compacto na ordem indicada, com um LF final, sem BOM. Hashes e MACs usam 64 caracteres hexadecimais minúsculos. Cada ponta contém, em ordem, `position`, `version`, `commitment`, `snapshot`. Posição e versão são strings decimais canônicas. A comparação rejeita chaves adicionais, ausentes, duplicadas ou reordenadas.

### Vínculo

O corpo possui os seguintes campos em ordem.

| Campos | Valor conferido |
| --- | --- |
| `protocol` | `POSTA_OWNER_REVISION_V2_LINK_V1` |
| `planSha256` | Digest semântico do plano exclusivo de recibos 0018→0019, conferido pelo [catálogo](../../server/intake/owner-revision-catalogue.mjs) |
| `sourceCatalogueSha256`, `targetCatalogueSha256` | Catálogos de negócio completos de 0018 e 0019 |
| `sourceAnchorSha256`, `sourceFileSha256` | Âncora canônica integral e arquivo SQLite da origem |
| `sourceHead` | Ponta anterior da transferência assinada |
| `targetAnchorCoreSha256`, `targetFileSha256` | Âncora V4 de destino com as duas referências circulares zeradas e arquivo SQLite de destino |
| `targetGenesis` | Gênese da transferência assinada |
| `handoverSha256`, `signerSha256` | Digest da declaração assinada e SHA-256 da chave pública do signatário em DER SPKI |
| `finalizationSha256` | SHA-256 dos bytes da observação histórica de finalização |
| `activationPermitted` | Booleano `false` |

O arquivo acrescenta `sourceMac` e `targetMac` ao fim do corpo. Cada MAC autentica o mesmo corpo canônico com LF, sem os campos de MAC. As chaves são derivadas com `deriveMainCheckpointV2Key` para a finalidade `migration`, cada uma com sua identidade V2 e sua chave de integridade. A primitiva `macV2` usa HMAC-SHA-256 com o domínio seguido do corpo, ambos prefixados pelo comprimento de quatro bytes em ordem de rede. Os domínios são `posta/owner-revision/provenance/v1/source-link` e `posta/owner-revision/provenance/v1/target-link`.

### Selo e âncora

O corpo do selo contém em ordem `protocol` igual a `POSTA_OWNER_REVISION_V2_SEAL_V1`, `migrationLinkSha256` do arquivo de vínculo completo, `targetGenesisRoot`, `targetSchemaHash`, `targetIndexCatalogHash` do checkpoint de destino e `activationPermitted` igual a `false`. O arquivo acrescenta `sealMac`, calculado sobre o corpo com LF pela chave de migração do destino no domínio `posta/owner-revision/provenance/v1/target-seal`.

Para calcular `targetAnchorCoreSha256`, apenas `checkpoint.migrationLinkSha256` e `checkpoint.migrationSealSha256` recebem 64 zeros cada. Na âncora V4 final, esses dois campos contêm os hashes reais dos arquivos completos. O digest da âncora final integra a seleção conferida na sessão FD6.

## Alcance e pendências

- A assinatura Ed25519 é a da transferência. Os arquivos usam autenticação simétrica. Sua validade depende da custódia das duas chaves e da seleção independente da âncora. A âncora anterior fica vinculada pelos bytes, sem validação recursiva das migrações anteriores.
- `migrationMaterialsVerified:true` só aparece na verificação física conjunta após catálogo, preservação, sessão, ponta e finalização. Não emite permissão, não reserva operação, não ativa a instalação e não permite envio.
- Ainda faltam a revisão deste formato, a definição de emissão e custódia em produção, a comprovação do carregamento das chaves da instalação, a contenção contínua de escritores, a integração à release e a reabertura após operações. Nunca abrir banco ativo como imutável.
- O [ensaio Linux](../../tests/owner-revision-pinned.test.mjs) usa cópias sintéticas e autoridade em memória. Inclui troca de arquivo durante a consulta e adulterações com hashes recalculados na âncora e na sessão.

## Lote R · Reabertura local de 0019 após login

O par selado continua sendo a prova de criação. O coordenador de laboratório abre uma terceira base, ativa e em WAL. A resposta `POSTA_SUPERVISOR_OPERATION_SCOPE_OWNER_REVISION_V2` fixa o hash canônico do objeto com os campos `archive`, `activeMainDev` e `activeMainIno`. O primeiro contém a seleção V1 inteira. Os demais identificam outro arquivo físico. A escolha da versão ocorre antes da negociação. Uma sessão V2 pode conferir o próprio arquivo histórico e uma sessão V1 não pode selecionar um arquivo ativo. Uma divergência revoga a sessão. Tanto a V1 quanto a V2 continuam sem permissões de escrita, envio ou confirmação de eventos.

A [auditoria física](../../server/intake/owner-revision-pinned.mjs) exige arquivo ativo privado, descritor de leitura e chave de autenticação da âncora V4. Verifica o caminho e os descritores do banco, WAL e SHM. O SQLite pode criar arquivos auxiliares e atualizar o SHM durante a leitura. O modo imutável fica reservado às duas cópias históricas. A exclusão contínua de outros escritores é uma premissa externa a essa leitura.

O verificador reconstitui o estado inicial, confere o diário e a árvore do ativo e exige que as tabelas alheias à autenticação preservem o conteúdo original. Admite no diário somente `auth-session` e `cancel-auth-session`. Consulta a ponta e a finalização atuais fora de uma transação SQLite e repete a auditoria. A confirmação pendente impede o uso da sessão. A inspeção opcional `auth.inspect` exige no mesmo banco a sessão vigente do titular, o registro do login e o identificador correspondente no diário. Retorna apenas o resultado da conferência, sem dados pessoais ou credenciais.

O [ensaio de login](../../tests/owner-revision-live.test.mjs) usa autoridade em memória e um escritor sintético. Ele reabre conexões e mantém um leitor em processo separado para impedir a incorporação imediata do WAL ao arquivo principal. A [prova do supervisor](../qa/owner-revision-live-closed-20261216.json) roda separadamente com seleção sintética. Ainda faltam reiniciar o coordenador com o supervisor e a autoridade, validar o relógio operacional e provar a inspeção de revisão e a escrita com permissão por operação. A verificação não autoriza instalar nem enviar.
