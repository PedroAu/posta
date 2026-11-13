# Recuperação e incidentes

Procedimento revisado em 19/10/2026 a partir de [Compose](../infra/aws/compose.yaml), [bootstrap do host](../infra/aws/posta-host.json), [backup SQLite](../scripts/backup-sqlite.py) e [worker](../server/app.mjs). **Os procedimentos abaixo não foram executados nesta revisão.** O teste histórico de integridade está no [registro da implantação](implantacao-20261013.md).

Responsável por decisões: proprietário. Execução: operador autorizado, por SSM e credenciais temporárias. Registre início/fim em horário de Brasília com offset, motivo, ambiente, operador, aprovação, release/hash, backup escolhido e resultados. Não copiar segredos, tokens ou listas de destinatários para o relatório.

## Interromper envios

1. Pare novas ações e registre a campanha afetada. Use Pausar fila nos detalhes; cancelar elimina somente pendentes. Esses controles foram [publicados em 19/10](publicacao-fila-contatos-20261019.md). Em indisponibilidade, suspeita de acesso ou na versão anterior, siga a contenção de processo abaixo. Não duplique nem reenvie.
2. No host confirmado, pare o serviço da aplicação, que contém também o worker:

   ```sh
   cd /opt/posta/app
   sudo docker compose -f infra/aws/compose.yaml stop app
   sudo docker compose -f infra/aws/compose.yaml ps --all
   ```

3. A parada afeta API, login, painel e webhook; o proxy pode responder erro enquanto a aplicação estiver parada. Uma transmissão já aceita pelo provedor não pode ser recolhida. Uma interrupção durante envio pode deixar resultado ambíguo.
4. Para impedir reinício acidental com envio permitido, ajuste no arquivo privado `infra/aws/production.env` as opções `SEND_ENABLED=false` e `TEST_SEND_ENABLED=false`. Não exiba o arquivo completo em logs. Mantenha o container parado até concluir a avaliação; a alteração só vale após recriação.
5. Registre jobs `processing`, `queued`, identificadores do provedor e horário da interrupção por leitura privada do banco. Confirme que ninguém executará `posta.service`, Compose `up` ou reinício do host durante a intervenção: a política `unless-stopped` e o serviço de inicialização não substituem uma janela de manutenção coordenada.

Ambas as versões convertem jobs `processing` em `failed` na inicialização, com aviso de resultado incerto. A versão publicada em 19/10 pausa filas reais após reinício e quando o provedor fica indisponível; mantém os pendentes e exige retomada explícita. Na versão publicada anterior, indisponibilidade podia transformar pendentes em falhas. Preserve a fotografia anterior e reconcilie resultados incertos antes de retomar.

**Retorno de versão:** não iniciar o worker anterior sobre jobs pendentes de uma campanha pausada. Ele não observa a pausa gravada no JSON e pode transmitir esses jobs. Mantenha o processo parado até definir um plano de retorno compatível; a [entrega de fila](implementacao-fila-contatos-20261019.md) explica a mudança.

## Diagnóstico sem alteração de dados

Após confirmar o host e o diretório, estes comandos consultam estado. Logs podem conter dados operacionais privados; reduza e sanitize antes de compartilhar.

```sh
cd /opt/posta/app
sudo docker compose -f infra/aws/compose.yaml ps --all
sudo docker compose -f infra/aws/compose.yaml logs --tail 100 app caddy
sudo systemctl status posta-backup.timer posta-backup.service --no-pager
sudo journalctl -u posta-backup.service -n 50 --no-pager
df -h /opt/posta/data
sudo du -sh /opt/posta/data /opt/posta/backups
```

| Sintoma | Conferir | Critério para seguir |
|---|---|---|
| HTTP 502/503 ou login indisponível | Container, healthcheck, logs Caddy/app, disco e alteração recente | Causa identificada; não reduzir TLS nem abrir a origem indiscriminadamente |
| Fila sem avanço | Processo único, estados, prontidão, cota e taxa SES | Diferenciar espera por cota de falha; não acelerar worker sem validação |
| Aceitação sem feedback | `provider_id`, diagnóstico SNS/configuration set e logs do webhook | Entrega não presumida; sem reenvio enquanto houver ambiguidade |
| Falha de backup | Timer, execução, espaço, permissão e upload S3 | Novo backup íntegro e upload privado confirmados; manter cópias anteriores |
| Acesso suspeito | Conter aplicação, preservar registros e identificar sessões/credenciais afetadas | Plano revisado de revogação; trocar senha isoladamente não revoga sessões existentes |

`GET /api/health` só retorna saúde HTTP básica. Não verifica integridade do banco, entrega ou backup. Diagnóstico SES pode consultar a AWS, exige ambiente/credenciais corretos e não é necessário para uma revisão documental.

## Backup antes de uma intervenção

O host declarado possui `/usr/local/bin/posta-backup`, serviço `posta-backup.service` e timer diário às 06:00 UTC (03:00 em São Paulo, atraso aleatório até cinco minutos). São mantidos sete dias locais e ciclo de vida S3 para objetos atuais após 30 dias; versões não atuais expiram após um dia. A remoção é assíncrona. Confira a execução efetiva; timer configurado não comprova cópia válida.

Uma intervenção autorizada pode executar `sudo systemctl start posta-backup.service` e conferir seu log e o objeto criado. Alternativamente, uma cópia consistente local usa:

```sh
sudo python3 /opt/posta/app/scripts/backup-sqlite.py \
  /opt/posta/data/posta.sqlite \
  /opt/posta/backups/posta-pre-intervencao-DATA-HORA.sqlite
```

Substitua `DATA-HORA` por identificador único. O destino não pode existir. O script inclui WAL pela API SQLite, valida integridade e aplica `0600`. Se a origem estiver corrompida e a cópia falhar, preserve banco e arquivos auxiliares com o processo parado para análise; não sobrescreva a última cópia íntegra.

## Restaurar um backup

1. Selecione a cópia pela data e pelo incidente, não apenas pelo nome. Registre origem, tamanho e SHA-256. Para cópia S3, confira bucket privado, chave e versão usando os recursos do ambiente; não há um nome de bucket fixo a presumir.
2. Copie o backup para diretório de recuperação privado, fora do volume ativo. Valide por leitura, sem abrir a aplicação:

   ```sh
   python3 - /caminho/privado/backup.sqlite <<'PY'
   import pathlib, sqlite3, sys
   source = pathlib.Path(sys.argv[1]).resolve()
   with sqlite3.connect(source.as_uri() + '?mode=ro', uri=True) as db:
       result = db.execute('PRAGMA integrity_check').fetchall()
       foreign = db.execute('PRAGMA foreign_key_check').fetchall()
       if result != [('ok',)] or foreign:
           raise SystemExit('Backup reprovado; preservar para análise')
       for table in ('tenants', 'users', 'contacts', 'suppressions', 'jobs'):
           print(table, db.execute(f'SELECT COUNT(*) FROM {table}').fetchone()[0])
       print('Integridade OK; conferir contagens com o registro do backup')
   PY
   ```

3. Compare contagens, tenant esperado, versão do esquema e release compatível. Não iniciar `server/index.mjs` sobre a cópia para inspecioná-la: ele inicia worker; mesmo `createApp` altera jobs interrompidos.
4. A restauração pode perder alterações posteriores ao backup. Antes de prosseguir, reconcilie especialmente **supressões/descadastros, consentimento, contatos importados, jobs aceitos e eventos** posteriores. Restaurar uma fila antiga pode duplicar envio e reativar contato cancelado. Sem reconciliação suficiente, mantenha envio bloqueado e o serviço parado.
5. Em janela aprovada, interrompa a aplicação conforme acima, suspenda o timer de backup com `sudo systemctl stop posta-backup.timer` e aguarde/encerre de forma controlada uma cópia em execução. Preserve o banco atual, WAL e SHM juntos, com a aplicação parada, em diretório privado separado. Não misture arquivos auxiliares antigos com o banco restaurado.
6. Instale uma **cópia** do backup validado como `/opt/posta/data/posta.sqlite`; preserve o original. Mantenha diretório `0700`, banco `0600` e proprietário compatível com UID/GID 1000 do container declarado. Confira o arquivo `production.env` com ambas as opções de envio desligadas.
7. Antes de iniciar, revise o destino de jobs pendentes/interrompidos e de eventos externos atrasados. Não executar SQL genérico para recolocar jobs em `queued`. Qualquer ajuste precisa de lista exata, transação, revisão e evidência; jobs não reconciliados continuam sem reenvio.
8. Só depois dessa decisão, recrie a aplicação da release compatível com `sudo docker compose -f infra/aws/compose.yaml up -d --no-deps --force-recreate app` no diretório do projeto. Não usar uma imagem não identificada ou reconstruir dependências durante a recuperação por conveniência.
9. Confira healthcheck, login proprietário, isolamento, contagens, supressões e fila, sem disparo. Retome `posta-backup.timer`, gere nova cópia e confirme upload privado. A liberação de envio exige aprovação separada e reconciliação concluída.

Não há objetivo de perda máxima de dados (RPO) nem tempo máximo de recuperação (RTO) medidos/contratados. O backup diário não garante recuperação em 24 horas ou perda limitada a 24 horas. Registre duração e ponto recuperado em cada ensaio.

## Voltar à versão anterior da aplicação

1. Identifique a última release aceita por manifesto e hash; preserve a versão defeituosa e o diagnóstico. O diretório ainda não tem Git, portanto não pressupor `git revert` ou tags existentes.
2. Faça backup consistente e interrompa a aplicação. Preserve `production.env`, volume de dados e volumes Caddy; nunca incluir segredos no pacote de código.
3. Confira compatibilidade da release anterior com o banco atual. Se compatível, prefira voltar somente o código/imagem, mantendo dados. Se incompatível, siga a restauração e reconciliação acima; não há migrações de downgrade automatizadas.
4. Instale o artefato anterior validado, confirme hash e configuração bloqueada. Suba uma única instância e valide os mesmos critérios da restauração. Não restaure um backup antigo só para desfazer mudança de interface.

## Registro do incidente e ensaio

Use um registro privado com: causa/sintoma, impacto conhecido, intervalo, aprovação, ações, hashes, backup, jobs ambíguos, resultado da reconciliação, validação e pendências. Para ensaio, use ambiente isolado, dados sintéticos ou cópia autorizada protegida, sem credenciais/envio externo e sem worker sobre fila real. Recomenda-se ensaio antes de ampliar uso e após mudanças de esquema; isso ainda não é rotina automatizada.
