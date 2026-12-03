# Credencial HMAC e autenticação V4 — infraestrutura, 03/12/2026

**PASS local. Sem AWS real, envio ou ativação de produção.** Resultados completos, releases capturados e hashes estão no [JSON](auth-key-v4-systemd-20261203.json). Complementa os relatórios [funcional](operational-auth-v4-20261203.md) e [QA independente de autenticação](operational-auth-v4-independent-20261203.md).

## Contrato e implementação

Anchor V4 acrescenta `authFingerprintKeyId` e `authFingerprintKeySha256`. A fonte fixa `/etc/posta/intake/posta-intake-auth-key` contém exatamente 32 bytes, root:root 0400; a unit candidata `checkpoint-v4` acrescenta somente `LoadCredential=posta-intake-auth-key:/etc/posta/intake/posta-intake-auth-key` em relação à V3. A projeção é lida pelo coordenador no diretório fixo de credenciais. Nenhuma chave vai em argumentos, variáveis de ambiente ou saída da ferramenta.

Launcher verifica tamanho, proprietário, grupo, modo, nlink, digest e identidade do arquivo, e repina antes de exec. Supervisor e pré-autorização verificam a fonte administrativa; alteração de inode ou digest invalida o vínculo. A implementação JS verifica e usa a chave privada, sem fallback SHA para mutações de autenticação em anchors anteriores.

`provision-intake-auth-key.py --provision` é um comando administrativo separado: carrega a cadeia do supervisor a partir de arquivos protegidos, exige contenção, confere anchor/pin, trava publicação e cria com O_EXCL/fsync. Repetição reutiliza o arquivo; chave parcial ou ausência sob anchor V4 não provoca regeneração. Sua saída contém apenas identificador e digest. A instalação do candidato e execução externas continuam pendentes; a fixture copia o comando root 0555 e executa sua composição real para reuso após contenção.

O publicador `prepare/select` prende identificador, digest e inode da chave no intent e recusa troca ou downgrade. O plano administrativo V1 permanece intacto; V2 permite os dois campos adicionais e produz anchor V4. A seleção não substitui a chave durante a rotação das chaves de integridade do banco. Não há implementação de rotação/aposentadoria da chave de logout; a recusa é conservadora mesmo quando se supõe não haver tombstones. O fluxo completo de migração V4→V4 ainda não foi implementado pelo preparador de origem V1.

O dispatcher Python também passou a reconhecer explicitamente `auth-session` e `schedule-operation`, já admitidos pelo protocolo JS e scope normal. O teste systemd encontrou essa lacuna antes da reserva; tipos arbitrários continuam recusados. Os tipos de staging/publicação não foram abertos neste recorte.

## Systemd real em ambiente sintético

**Autenticação:** login 200, repetição com mesma sessão, senha errada 401, consulta de sessão 200, logout 200, repetição de logout 200, sessão revogada ausente e tentativa de repetir o login antigo 409. O banco terminou com um login revogado/token nulo, um logout e uma associação de chave confirmada. Head 2/version 46, exatamente duas reservas e duas confirmações. A sessão legada distinta permaneceu. Atributos de cookie foram conferidos; tokens e senha não foram impressos pelo resultado do probe.

**Recuperação:** o ensaio separado executou consentimento com resposta de confirmação perdida, conteve os processos e reconciliou em nova InvocationID. O arquivo da chave preservou bytes/digest, inode, proprietário, modo 0400 e tamanho 32. O comando root de provisionamento foi chamado após a contenção e reutilizou a chave selecionada. Houve uma reserva e uma confirmação no total. Esse ensaio prova continuidade da chave durante recuperação; a perda de confirmação de login/logout é coberta pelos testes dirigidos JS, não por esse ensaio systemd de consentimento.

Os clientes SDK administrativos da fixture usam somente os dois endpoints loopback sintéticos já documentados; autoridade mTLS e processos são locais, com rede externa desabilitada. Isso não prova IAM nem estado externo de conta AWS.

## Verificações e limites

- Chave/provisionamento Linux: 8/8, com ausência, arquivo parcial, troca, digest, modo, contenção recusada, rotação/downgrade e delta exata da unit.
- Compatibilidade FD9 V3 Linux: 9/9; launcher host: 12/12. A unit V3 não mudou. Systemd V3 não foi repetido depois do patch V4; sua prova anterior permanece histórica.
- Supervisor host: 119 PASS/1 skip. Dispatcher host: 21 PASS/5 skips.
- Worker administrativo empacotado, instalação idempotente, crash/fsync/seleção e replay: 9/9. A primeira rodada detectou leitura do arquivo selado 0444 com expectativa 0400; corrigida e repetida com sucesso.
- Lint PASS (6 infos) e typecheck PASS. A suite npm global final pertence à frente de desenvolvimento, após estabilização compartilhada; não declarar o resultado anterior com grafo incompleto como aprovado.

Criação inicial da chave foi testada com arquivos root reais e seam explícito de contenção; a composição completa de contenção foi exercitada no reuso da chave existente. Ainda requer QA independente da infraestrutura e prova externa posterior. Os hashes atuais de fontes não substituem os hashes dos pacotes registrados por cada ensaio, especialmente após a correção final do comando CLI.
