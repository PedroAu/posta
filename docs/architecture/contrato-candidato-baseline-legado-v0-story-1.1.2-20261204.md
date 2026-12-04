# Contrato candidato — evidência V0 e início de nova linhagem MAIN

**Estado:** decisão arquitetural candidata para a [Story 1.1.2](../stories/1.1.2.story.md), que permanece **Draft**. Este texto fixa a separação de confiança para uma **fixture V0** e critérios de revisão; não implementa conversor, plano selado, seleção, P2 ou bootstrap produtivo. O P1 real permanece `migrationSourceEligible:false`. A correspondência do catálogo do snapshot com a fixture não comprova linhas, histórico, autoridade ou frescor.

## 1. Evidência histórica e credenciais operacionais

O [mapa V0](../qa/story-1-1-2-v0-to-0018-map-candidate-20261204.md) observou que o runner local conservou a linha sintética de `sessions` e o par sintético `meta.signing_key`. Isso é uma observação do runner, **não** uma regra aprovada para a nova geração. [findSessionUser](../../server/session-identity.mjs) consulta `sessions` diretamente e aceita token não expirado, inclusive formato legado; o [domínio operacional de autenticação](../../server/intake/operational-auth-domain.mjs) também usa essa tabela. Portanto copiar uma sessão ainda válida para a tabela selecionada pode conceder acesso sem nova cerimônia. `createStore` gera `meta.signing_key` se faltar, enquanto `createStoreFromValidatedConnection` não faz essa inicialização; nem a presença nem a ausência de uma chave herdada pode ser interpretada como autoridade da geração nova.

**Direção candidata para o plano V0:** preservar a fonte selada e a sua restauração isolada como evidência privada e inacessível ao runtime operacional. O auditor compara nelas, sem publicar valores, a multiplicidade e os bytes/tipos de `sessions`, `meta` e demais tabelas V0. O destino **não** carrega tokens legados em `sessions` e **não** carrega `meta.signing_key` da origem; o plano precisa registrar a exclusão de modo explícito e verificável, sem chamá-la de igualdade de linhas. Nenhuma credencial antiga vira material de assinatura, sessão ou chave externa da nova linhagem. Se o catálogo 0018 ou o bootstrap exigir um valor novo, sua geração, custódia, instalação e prova de não reutilização pertencem a uma cerimônia versionada separada; ausência dessa decisão mantém o destino não selecionável.

O restante de `meta` não pode ser copiado por regra genérica: leases, manutenção, flags e chaves não inventariadas podem ter efeito ativo. Cada chave exige classificação de dado histórico, estado operacional ou desconhecido; chave desconhecida bloqueia o plano. `users.password` também é credencial: preservar a linha do usuário não autoriza automaticamente login com hash antigo. @po e o proprietário precisam decidir reautenticação/rotação e o tratamento de contas antes de abrir o serviço. O plano deve conservar supressões e estados de reclamação sem transformá-los em consentimento, aprovação ou job enviável.

O artefato histórico pode conter PII, tokens e segredos. Ele fica em caminho privado, com identidade física, tamanho e digest fixados, retenção e acesso decididos separadamente; não entra em logs, stdout, repositório, imagem, seleção MAIN nem fluxo de envio. Hash local identifica bytes da cópia, mas não autentica que todas as operações antigas estejam presentes. Falha ou divergência na prova de exclusão das credenciais bloqueia seleção, mesmo se as demais linhas corresponderem.

## 2. Fronteira do baseline administrativo sem predecessor autenticado

`LEGACY_UNANCHORED` é uma classe a comprovar em **nova fonte contida**, não uma conclusão do P1: o classificador P1 procurou apenas três nomes de tabelas V2 e devolveu `head:null` deliberadamente. A [nota de migração 0018](nota-migracao-main-v2-0018.md) cobre fontes V1/V2 autenticadas, e o plano V1 atual aceita apenas 0010–0012 e alcança 0013. Nenhum desses verificadores deve aceitar V0 por relaxamento de checks. O [pacote de origem](pacote-prova-origem-main-20261203.md) exige contenção, cópia nova, backup externo/restauração e decisão de rota separados.

Para uma futura decisão administrativa, a ordem candidata é:

1. **Fechar e observar:** em janela e pacote próprios, identificar o host/boot/serviços, conter escritores, relançamentos, ingressos e vias SES/SMTP sob fence contínuo; reconciliar chamadas em voo e manter ACK, `DeleteMessage` e send fechados. Falta de visibilidade é `UNKNOWN`, nunca ausência de escritores ou eventos.
2. **Selar a origem atual:** produzir uma cópia nova sob a contenção, fixar identidade da cadeia de paths e DB/WAL/SHM, schema, catálogo, digest, integridade/FKs, inventário permitido de linhas/estados e backup externo restaurado de versão exata. Vincular o corte temporal e os limites de cobertura de pedidos aceitos. A cópia P1 online não substitui esta fase.
3. **Decidir o baseline:** uma declaração administrativa de escopo limitado, revisada por @po e aprovada pelo proprietário, identifica a tentativa, a cópia selada, o mapa/planos pinados, as exceções e os estados incertos. Ela afirma que a **nova linhagem começa a partir desta cópia e deste corte**, sem afirmar autenticação retroativa de transações V0, completude anterior ao corte ou equivalência com um head remoto inexistente. Se houver ingresso não conciliado ou origem sem cobertura, a decisão permanece fechada.
4. **Preparar, sem selecionar:** transformar somente uma cópia em novo inode, auditar preservações e exclusões aprovadas, obter destino 0018 e materiais novos de chave/autoridade conforme contratos próprios. Persistir intento e fases com identidade estável antes de efeitos locais/remotos; cada resposta perdida é reconciliada pela mesma tentativa. Não preencher o source manifest V1, predecessor, HMAC ou journal V0 com hashes fabricados. Uma futura gênese pertence somente à geração nova, vinculada ao baseline declarado e às evidências de custódia/autoridade externa; sucesso do conversor sozinho não a cria.
5. **Selecionar em ato separado:** somente depois de QA do plano, prova de autoridade e testemunho independentes, backup/restauração, exclusão contínua, handover e autorização específica. Seleção usa CAS sobre estado predecessor **realmente observado**; se não houver predecessor selecionado, o protocolo deve declarar essa condição, sem inventar um. Cold load revalida identidade, credenciais novas, controles e heads. Serviço e envio continuam fechados até Stories 0.2/1.1/1.2 e seus gates próprios.

Não há transação única entre SQLite, host, backup e autoridade externa. Um crash, perda de lock, mudança de inode, resposta incerta ou observação remota divergente conserva a tentativa `UNKNOWN`/fechada. Repetição não cria outra origem, baseline, assinatura ou seleção; inspeciona o journal e os estados observáveis sob nova exclusão. Nenhum `finally` remove staging ou religa o legado automaticamente.

## 3. Provas locais exigidas antes de aceitar o desenho

| Frente | Contraexemplo mínimo em dados falsos | Resultado exigido |
| --- | --- | --- |
| Sessão legada | Token V0 com expiração **futura**, antes e depois da transformação/cold load | Fonte histórica ainda o contém; destino não o autentica por `findSessionUser`, FD7 ou rota operacional; nenhuma resposta inclui token. |
| Senha legada | Usuário V0 com senha/hash aceito pela rota `auth.login` antes do corte | Destino não permite login com a senha herdada sem decisão aprovada de reautenticação/rotação; preservar o usuário como dado histórico não abre a conta. |
| Chave legada | `meta.signing_key` V0 não vazia e chave nova ausente, divergente ou reaproveitada | Valor antigo fica só na evidência privada; falta de cerimônia nova bloqueia seleção. Nenhum bootstrap silencioso promove a chave antiga. |
| Comparação de linhas | Dez tabelas V0, com sessões/meta tratados como exclusões explícitas, dados/orfandade/enum/JSON adversariais | Auditor privado reconstrói bags tipados; não declara igualdade para as exclusões e não perde supressão ou reclamação. Campo desconhecido bloqueia. |
| História e autoridade | Snapshot sem journal, journal forjado, head V2 presente, restore antigo e testemunho ausente | Não classificar V1/V2 por digest de catálogo; não inventar predecessor/autoridade; `UNKNOWN` e sem admissão. |
| Fronteiras de fase | Dois candidatos, crash antes/depois de cada commit/consulta externa, confirmação perdida e cold load em processo novo | A mesma tentativa é reconciliada; sem segunda transformação cega, seleção, ACK ou envio. |

O ensaio deve registrar hashes dos arquivos de código/fixture, comandos e estados, com QA independente. Testes sintéticos não provam contenção host-wide, custódia externa, frescor histórico, backup S3, migração real ou entrega de email.

@qa e @data-engineer deram GO somente para integrar este contrato candidato. Ambos mantêm `Ready` bloqueado: o token da fixture V0 atual já expirou e não serve de contraprova de reativação, portanto o vetor de sessão usa expiração futura; a rota `auth.login` também precisa da contraprova de senha herdada acima. Formato canônico e recibos de exclusão, mapa de `meta`/estados reais, CAS sem predecessor, decisão @po de reautenticação/retensão e autoridade/testemunho continuam abertos.

## 4. Decisões ainda abertas

- **@po/proprietário:** política de reautenticação de usuários e de senhas antigas; se e como comunicar expiração de sessões; retenção, acesso e descarte separado da cópia histórica; janela de indisponibilidade e tratamento de pedidos ingressados/ambíguos antes do corte; critérios para aceitar um baseline que não autentica a história V0.
- **@data-engineer/@architect:** mapa por chave de `meta` e por estado real de jobs/contatos/eventos; representação auditável das exclusões sem expor tokens; versão/bytes do plano e da declaração, material novo de assinatura, autoridade e testemunho, identidade do CAS quando não há predecessor selecionado; prova de ligação do baseline ao destino sem reutilizar o manifest V1.
- **@qa/@devops:** matriz de crash/concorrência, privacidade e teste de auth negativo; depois, inventário atual de host/backup/ingressos e pacote P2 exato. Nada aqui autoriza AWS, limpeza, promoção de story, migração, ACK, agendamento ou envio.

### File List

- `docs/architecture/contrato-candidato-baseline-legado-v0-story-1.1.2-20261204.md`
- `docs/stories/1.1.2.story.md`
