# ADR-009 — Contrato de ingresso durável local durante manutenção

- **Data:** 2026-11-03
- **Estado:** proposta arquitetural para refinamento e validação PO/@data-engineer; não implementada nem aprovada para produção.
- **Escopo:** proprietário único, uma máquina e um volume local persistente; descadastro manual/one-click e feedback SNS durante manutenção e operação normal.
- **Fontes:** [Story 0.2](../../stories/0.2.story.md), [ADR-008](ADR-008-eventos-em-manutencao.md), [ADR-006](ADR-006-recuperacao-forward.md), [ADR-007](ADR-007-saida-manutencao.md), `server/app.mjs`, `server/ses-events.mjs`, `server/maintenance.mjs` e `server/db.mjs`.

## Problema e decisão

Propõe-se um processo de ingresso dedicado, sempre ativo, no mesmo host, com seu próprio SQLite persistente, separado do arquivo de negócio. Ele é o destino estável das rotas públicas de descadastro e SNS tanto em modo normal quanto em manutenção. Isso evita um corte entre receptor normal e receptor temporário no instante da manutenção. O roteamento HTTPS, o processo e o volume precisam ser instalados e verificados antes de se afirmar disponibilidade; não se presume proxy, volume, TLS ou monitor já configurados.

O ingresso não abre o banco de negócio para escrita. Recebe, autentica e registra eventos no spool; um reconciliador cooperante aplica-os ao banco principal. O envio passa por uma barreira comum a todos os processos capazes de transmitir. Enquanto houver evento pendente, não verificável ou em quarentena, **nenhuma nova chamada ao adaptador pode começar**. Disponibilidade do receptor e RPO contra perda do host não são garantidos por SQLite local.

Este contrato seleciona SQLite **para o piloto local**, não define tabelas físicas finais nem aprova um serviço externo. O schema versionado, migrações, índices físicos, tipos, material criptográfico, retenção e operação devem ser especificados por @data-engineer e revisão de segurança antes de GO da 0.2. Não se trata de uma decisão para múltiplos hosts, NFS ou operação comercial.

## Componentes e autoridade

1. **Proxy estável:** mantém `/u/:token`, `/u/:token/one-click` e `/webhooks/ses` no domínio HTTPS existente e aponta para o receptor dedicado; preservar método e corpo, não registrar path com token nem payload. O mesmo destino funciona fora e dentro da manutenção. Um handler antigo direto ao banco não pode permanecer acessível por outra rota ou porta.
2. **Receptor:** valida e só reconhece aceite depois da transação durável no spool. Tem acesso somente aos segredos/índice necessários e não possui credenciais de envio; rejeita roteamento, versão, chave, índice ou spool indisponíveis.
3. **Spool e índice:** dois espaços lógicos versionados em SQLite independente, com identidade de instalação e geração. O índice de tokens é preparado a partir de um snapshot consistente do banco principal; o spool contém intenções, envelopes SNS necessários à verificação, estado de replay e quarentena. Preferir isolamento físico por arquivos privados em diretório dedicado com owner de serviço; diretório existente inseguro é recusado, não alterado silenciosamente.
4. **Reconciliador:** único executor ativo mediante lock/fencing do host; acessa os dois bancos somente após a migração principal e executa replay idempotente. Nunca transmite mensagens nem reativa consentimento.
5. **Worker/admissão:** todos os caminhos de envio real, inclusive automatizados, testes técnicos, retomada e qualquer instância, respeitam a mesma barreira e revalidam aprovação, consentimento e supressão. Processo antigo ou externo sem essa regra impede a saída de manutenção; isolamento/fencing deve ser comprovado, não inferido de ausência de leases.

SQLite WAL não funciona entre máquinas e transações em bancos `ATTACH` em WAL não são atômicas como conjunto. Não depender de `ATTACH` para commit conjunto; usar replay com idempotência e recuperação abaixo. [SQLite WAL](https://www.sqlite.org/wal.html).

## Índice de tokens e instalação inicial

- Durante preparação, fechar gates/claims e drenar chamadas já iniciadas; sob exclusão de escritores, gerar snapshot consistente de **todos os tokens válidos de jobs reais**, inclusive históricos ainda usados em links, e mapear cada token a tenant, job e identidade interna de destinatário necessária à supressão. Não limitar à audiência atual ou à campanha mais recente. Inconsistência, identidade ambígua ou ausência da chave bloqueia publicação do índice.
- Armazenar índice por `HMAC-SHA-256(chave_de_indice, token)` e referência interna necessária. O token de bearer não é mantido em claro no índice, log, métrica ou erro; a chave é separada do banco e fornecida por mecanismo seguro de implantação ainda não aprovado. HMAC não anonimiza o relacionamento e não substitui proteção do arquivo/backup.
- Publicar índice com identidade de snapshot, hash, contagem, versão, key-id e geração, com escrita em temporário privado, sincronização e renomeação atômica no mesmo filesystem, seguida de sync do diretório onde suportado. O receptor só aceita a geração completa validada; falha a qualquer passo preserva o índice anterior ou falha fechado. Nunca trocar chave sem reconciliação da geração anterior.
- A partir da ativação do sistema, antes de qualquer novo link ser transmitido, seu token deve estar registrado duravelmente no índice da geração vigente. Registrar índice **antes** da transmissão: índice órfão é permitido e inofensivo; link transmitido sem índice não é permitido. Como são bancos separados, documentar o estado intermediário e reexecutar a preparação idempotentemente. Durante manutenção não há criação/transmissão de novos links.
- A preparação e a primeira troca de roteamento são uma operação planejada: manter envios fechados, drenar ingressos já admitidos e provar que o proxy antigo não aceita novos pedidos antes de habilitar o novo endpoint. Se não houver um mecanismo capaz de fechar a janela de troca, interromper o cutover; não inferir que DNS, reload ou health check isolado prova ausência de perda. Requisições que recebem erro não são contadas como aceitas.

## Identidade e contrato lógico do spool

Cada intenção aceita recebe identificador interno aleatório e sequência monotônica local; campos mínimos: versão de envelope, geração/instalação, tipo, chave de deduplicação, instante UTC do recebimento, estado (`pending`, `applied`, `quarantine`), número de tentativas/último erro redigido e ponteiro à evidência mínima protegida. A gravação de evento, identidade única e sequência ocorre em uma única transação.

| Tipo | Autorização antes do aceite | Identidade idempotente | Dados protegidos necessários |
| --- | --- | --- | --- |
| POST manual e one-click | Token opaco encontrado no índice da geração; formato/body válido; manual GET apenas confirma intenção visual | Identidade estável do destinatário/tenant e finalidade de descadastro, derivada via HMAC com domínio separado; versões futuras devem preservar chave por toda a janela de deduplicação | Referências internas e geração do índice; não registrar token em claro nem email em log |
| SNS Notification | Verificador assinado existente, `TopicArn`, região, `Type`, assinatura, certificado HTTPS e limites; certificado inacessível é falha transitória | Par exato `(TopicArn, MessageId)` com unicidade no spool e na aplicação | Envelope assinado íntegro mínimo para revalidação, correlação e replay; pode conter email e é dado sensível |
| SNS SubscriptionConfirmation | Mesma validação do envelope e fonte; nunca buscar `SubscribeURL` arbitrária | `(TopicArn, MessageId)` | Evidência mínima protegida; confirmação segue fluxo administrativo separado, sem visita automática à URL |

Chaves por HMAC devem usar separação de domínio e serialização sem ambiguidade. Uma duplicata já duravelmente aceita responde sucesso sem nova intenção desde que a chave e o conteúdo sejam compatíveis; mesma identidade SNS com payload diferente vai para quarentena e bloqueia retomada. Tentativa com token inválido ou assinatura inválida não entra como intenção válida. Resultado incerto de aplicação nunca é convertido em `applied` por suposição.

`application/x-www-form-urlencoded` e `multipart/form-data` são aceitos no one-click, com exatamente o campo e valor exigidos por RFC 8058, sem cookie, autenticação HTTP ou redirect. Parser deve rejeitar campo duplicado, arquivo, tamanho e tipo inválidos, incluindo stream lento/abortado e limites explícitos configuráveis; não logar bearer. O manual `GET` não altera consentimento, e POST aceito informa **pedido recebido, aplicação pendente**. [RFC 8058](https://www.rfc-editor.org/rfc/rfc8058.html).

## Commit, ACK e limites da durabilidade

- Usar transação SQLite e configuração explícita verificada em cada conexão (`journal_mode`, `synchronous=FULL` ou configuração mais forte validada, tratamento de `busy`, integridade e limites). Ler de volta os valores efetivos: PRAGMAs desconhecidos podem ser ignorados. Testar sincronização e erro conforme filesystem real; `commit` bem-sucedido não comprova proteção contra falha de hardware, corrupção, perda total do host ou VFS que não honre sincronização. [SQLite PRAGMA](https://www.sqlite.org/pragma.html#pragma_synchronous).
- Antes de `2xx`, validar identidade e assinatura, adquirir a barreira de envio, confirmar transação durável e deixar estado que o worker reconhece como bloqueante. A confirmação HTTP não equivale a replay, e log de ACK não é fonte de verdade. Falha de lock/commit/sync/disco cheio/corrupção gera `503`, sem sucesso. Se o processo morrer depois do commit e antes do ACK, retry encontra o mesmo evento; se não houver retry, a intenção já está persistida.
- Resposta a SNS inválido é `4xx` sem detalhes, enquanto indisponibilidade de certificado ou armazenamento é `503`; diferenciar erro de origem inválida de falha temporária. Verificar política de retry e DLQ real separadamente; o SNS tem tentativas finitas. [AWS SNS](https://docs.aws.amazon.com/sns/latest/dg/sns-message-delivery-retries.html).
- Retenção, criptografia em repouso, backup, expurgo de payload, tamanho máximo e canais de atendimento exigem decisão explícita de privacidade/operação. Até existirem, não alegar cumprimento de política nem configurar retenção automática. Não usar chave fixa em repositório nem incluir dados sensíveis em diagnóstico. Se payload não puder ser armazenado com as proteções aprovadas, retornar falha e manter envios fechados.

## Exclusão, replay e barreira de transmissão

O mecanismo proposto é um **lock exclusivo interprocesso do SO**, em caminho único fixo, local e validado, com descritor mantido até fim da seção crítica, mais geração persistida no spool. A API concreta de lock/biblioteca, semântica no host e proteção contra substituição do arquivo precisam ser demonstradas por @data-engineer/@devops antes de implementação; não assumir que lock SQLite de um banco protege outro. Se não houver lock confiável entre todos os processos e filesystem, não aprovar o desenho. O lock não protege processos antigos que não cooperam.

1. Todos os caminhos que iniciam transmissão adquirem o lock, verificam geração, saúde e versão do spool, zero pendências/quarentenas, manutenção inativa e gates de envio, e revalidam elegibilidade diretamente no banco principal.
2. Para que um pedido **já reconhecido com 2xx** impeça novas transmissões, o worker mantém o lock até a chamada ao adaptador terminar ou resultar em estado incerto persistido. O receptor aguarda esse lock antes do commit/ACK. Assim uma chamada anterior pode concluir antes do ACK, mas nenhuma nova começa após o ACK antes do replay. O custo é serialização de chamadas e espera do descadastro; medir capacidade com tempo limite e falhar fechado se o lock não puder ser adquirido. Não reivindicar cancelamento de chamada em voo.
3. O reconciliador obtém o mesmo lock e opera somente com manutenção ativa e drenada, ou em modo normal sem chamada externa em voo. Para cada evento, aplica supressão, cancelamento/invalidação de jobs e registro de idempotência **na mesma transação do banco principal**. Para SNS, adaptar `recordSesEvent` para aceitar transação chamadora e idempotência composta por tópico/mensagem; a implementação atual usa apenas `MessageId` e abre sua própria transação, portanto não satisfaz esse contrato sem mudança.
4. Depois do commit principal, marcar o evento `applied` no spool. Crash entre os commits deixa `pending`; replay consulta marcador idempotente no principal e conclui sem duplicar efeitos. Nunca marcar `applied` antes do commit do principal. Divergência, evento sem job/correspondência, integridade inválida ou erro incerto vira pendência/quarentena; não liberar envio.
5. Não há transferência para outro handler na saída: receptor continua sendo o único destino. Sob lock, conferir versão, geração, cursor/contagens/digests, spool vazio de pendências/quarentenas, banco íntegro e estado de chamadas; efetuar transição de manutenção com CAS e auditoria. Um novo ingresso após liberação adquire o mesmo lock, registra pendência e impede próximo envio até replay. Se processo cair em qualquer estágio, startup assume manutenção ativa/estado incerto e exige reconciliação; não deduzir retomada por contagem zero de uma única leitura.

Leases órfãos, chamadas com resultado incerto e processos não cooperantes seguem [ADR-007](ADR-007-saida-manutencao.md): não apagar por idade/PID nem executar retry automático; fencing e evidência de resultado são requisitos operacionais. Ambiente de testes pode usar adaptador fake, jamais tratar callback de teste como atestação real.

## Falhas, backup e pré-requisitos operacionais

| Condição | Resposta e estado exigidos |
| --- | --- |
| Processo/receptor/proxy parado, lock indisponível, rota antiga ainda acessível | Bloquear envios e manutenção planejada; `503` quando possível; nenhuma prova de solicitação perdida |
| Spool, chave, índice, geração, disco, sync ou certificado indisponível | Sem `2xx`; bloquear envios; alarmar sem dados pessoais; ação humana conforme runbook aprovado |
| Duplicata após commit e antes do ACK | Retornar sucesso somente após conferir registro original durável e identidade/payload; não reaplicar efeito |
| Crash após commit no banco principal antes do ACK do replay | Reprocessar pelo marcador idempotente; manter spool pendente até confirmação |
| Spool cheio/corrompido, quarentena ou resultado não correlacionado | Manter bloqueio e preservar evidências; nunca excluir automaticamente para recuperar capacidade |
| Chamada externa iniciada antes de manutenção | Drenar e reconciliar; se ambígua, manter estado incerto sem retry; não declarar cancelamento |
| Perda total do host ou cliente sem retry após `503` | Não presumir recuperação; manter envios fechados, registrar lacuna e usar canal de atendimento somente quando aprovado |

Backup consistente e restauração em cópia devem contemplar spool, índice, geração, ledger de deduplicação, WAL, manifesto/hash, permissões e dependência de key-id; preservar chaves por procedimento separado e aprovado. Não basta copiar o arquivo `.sqlite` enquanto o WAL tem alterações. Restauração em estado anterior pode esquecer descadastros já aceitos: impedir reenvio até reconciliar todas as fontes disponíveis e evidenciar a continuidade; sem fonte suficiente, declarar lacuna e não prometer RPO zero. A política de cópias, chave e retenção depende de decisão humana e implantação efetiva.

## Verificação mínima para GO de implementação e para uso

- @data-engineer deve especificar schemas, índices, migrações e serialização do HMAC; @architect valida a barreira/lock; @po resolve decisões de retenção e produto. Estado `Draft` da 0.2 e dependência de 1.1 permanecem até validação formal.
- Testar 1 clique multipart/urlencoded, POST manual e GET, corpo duplicado/inválido, token inexistente, tenant cruzado, log/redaction e limites; SNS assinatura/tópico/certificado inválidos, certificado indisponível e payload duplicado/divergente. Não fazer requisições externas nos testes automatizados.
- Múltiplos processos: worker, receptor e reconciliador, com barriers controladas antes/depois do lock, commit, ACK, chamada fake e ambos commits de replay. Matar processo em cada fronteira; confirmar que nenhum 2xx antecede durabilidade e nenhum envio começa após ACK antes do replay. Incluir start/restart, stale lock/generation, mount incorreto e processo antigo não cooperante.
- Injetar `SQLITE_BUSY`, erro de I/O/sync, espaço esgotado, WAL não checkpointado, corrupção, spool ausente, chave/índice rotacionado, quarentena, restauração antiga e falha de routing. Fakes devem provar falha fechada e ausência de retry automático de resultado incerto.
- Exercitar 15 mil contatos sintéticos como cenário do projeto, registrar tempo/recursos e limites observados sem transformar essa amostra em SLA. Lint, typecheck, testes e build, mais QA independente, são obrigatórios sobre bytes finais.
- Testes locais não comprovam DNS/proxy real, capacidade contínua, FSync do host, SNS/DLQ, recuperação de cliente sem retry, proteção criptográfica, RPO/RTO, contenção externa, entrega ou autorização de envio. Deploy, gastos, teste externo e ativação de envio permanecem gates distintos.

## Decisões pendentes

1. @data-engineer: formato versionado do índice/spool/ledger e API de lock com prova no host-alvo; limites de parse, volume e backup.
2. Proprietário/privacidade: finalidade e retenção de envelopes SNS/índice, proteção das chaves/backup, política de exclusão e canal de atendimento; não inferir esses itens.
3. Operação: processo de implantação do proxy/receptor, fencing de todos os workers, autenticação operacional, monitoramento, acesso a disco e restauração; sem aprovação, nenhuma alegação de continuidade.
4. Produto/infra: necessidades e custos de proteção contra perda do host, RPO/RTO, eventual infraestrutura gerenciada e operação multi-host; ficam fora da decisão local e requerem autorização própria.
