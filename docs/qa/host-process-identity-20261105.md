# Identidade observada no inventário Linux

**Ensaio sintético de cgroup no servidor em 10/11:** a pré-consulta SSM `1ed91935-35a0-46c7-8d7a-4fa51049c156` observou systemd 252, cgroup v2 e `systemd-run` disponíveis. O ensaio SSM `ce188672-a051-4ccd-a1e4-8dcc3fdb8b89` criou uma unidade transitória isolada com `KillMode=control-group`, sem reinício e limite de duração. Dois processos sintéticos mantiveram um SQLite privado de `/tmp` aberto, um deles com transação de escrita não confirmada; o grupo foi suspenso e a unidade parada. O comando terminou `Success`, código 0: dois processos observados, nenhum ainda ativo na verificação do grupo, zero linhas não confirmadas e `integrity_check=ok`. O próprio ensaio informou unidade inativa e diretório removido. A consulta independente SSM `9855f453-dd58-4ab6-b169-a19df9441a66` terminou com código 0 e não listou unidades ou diretórios com os prefixos do ensaio.

O teste não acessou o banco operacional nem parou o contêiner Posta. Ele prova apenas o cenário de processos que permaneceram naquela unidade sintética: não prova que os processos Docker antigos pertencem a esse cgroup, que não escapam, que credenciais ou chamadas ao provedor sejam revogadas, que uma transação já confirmada possa ser desfeita, nem que a entrada de descadastros esteja disponível. A [documentação do systemd](https://www.freedesktop.org/software/systemd/man/latest/systemd.kill.html) descreve o comportamento de `KillMode=control-group`; sua aplicação ao Posta e a exclusão contínua no host ainda precisam ser implementadas e verificadas.

**Reforço local de 10/11:** o inventário limita a 1 MiB cada leitura de metadados de `/proc` (status, stat, boot ID, tabelas de rede e mountinfo). Excesso ou conteúdo inválido é reportado como observação indisponível/parcial, não como ausência de processos ou portas. A CLI passou a retornar código não zero quando a consulta da última execução do backup está indisponível; código zero continua não comprovando backup ou restauração. Passaram 21 testes Python e o teste Node invocador. Em contêiner Linux descartável sem rede, a fixture observou o descritor sintético aberto e o encerramento do subprocesso, com as duas varreduras completas no escopo daquela fixture. A primeira tentativa de rodar diretamente no macOS foi recusada pela proteção `isolated Linux fixture required` e não acessou o host AWS. SHA-256: script `4eda9ce42c782c9dbb16bb45def8233e8f3bc6fcfb8d0b7dfb1a8892ea7e56bd`; teste `ac8ef1d19df14fa93eb859f485b81de49438ae4de4c29ff2a7eb456770fbb1a1`.

Esse instrumento ainda não foi executado no servidor operacional e não prova exclusão de processos em outros namespaces, controle de credenciais, autenticidade, fencing ou prontidão. Qualquer execução remota deve usar bytes revisados e escopo adequado; a observação não deve ser confundida com contenção.

**Limites de enumeração:** a listagem inicial de PIDs passou a parar durante a leitura ao atingir o limite, antes de acumular entradas adicionais; o prazo da varredura também começa antes dessa listagem. A enumeração dos descritores já foi convertida para iteração limitada. Testes Python verificaram limite e prazo sem iniciar inspeção dos processos; a suíte passou 35/35 e o ensaio em Linux isolado identificou o descritor sintético e a saída do processo. Limites de processamento não garantem que todos os processos sejam visíveis nem impedem alterações concorrentes. O script atualizado ainda não foi executado no host AWS.

**Correção da visibilidade parcial no laboratório:** instrumentação limitada no contêiner identificou que a única observação inacessível era um descritor de `/proc/self/fd` que a própria listagem abria e fechava antes de inspecionar. O inventário agora inspeciona cada entrada enquanto o diretório continua aberto e mantém os limites por processo, o limite global e o reporte parcial para descritores que desapareçam ou sejam inacessíveis. Na repetição isolada, encontrou o descritor sintético e a saída do processo com `reason: null` nas duas varreduras. Um teste separado mantém o resultado parcial para um descritor inacessível. Os 33 testes Python, o teste Node do wrapper e o ensaio Linux passaram. Esse resultado vale para o contêiner e momento observados; não prova visibilidade completa no servidor AWS, nem contenção, ausência de acessos ou operação segura.

**Ensaio Linux isolado de 09/11:** `scripts/verify-host-inventory-linux.py` criou um arquivo sintético temporário e um subprocesso que o manteve aberto. Em contêiner Linux sem rede, com filesystem de imagem somente leitura e capacidades removidas, `process_inventory` identificou o PID e um descritor para o inode do arquivo; após o encerramento e coleta do subprocesso, o PID deixou de constar da varredura. As duas varreduras relataram `partial_proc_visibility`; a causa específica não foi isolada. O teste aceita e registra essa limitação explicitamente e não usa a ausência do PID como prova de cobertura completa. Não houve acesso ao host AWS nem aos dados operacionais. A suíte Node completa passou 762/762 após o teste anterior de perda de guarda.

O inventário agora coleta a identidade de boot e o instante de início de cada
processo a partir de `/proc`. A identidade de boot é lida antes e depois da
varredura; se for ausente, inválida ou mudar, a varredura de processos é
descartada. O instante de início é lido antes e depois de cada processo; se
divergir ou não puder ser lido, essa observação é excluída e a cobertura é
parcial. Não são publicados os campos `comm`, linha de comando ou ambiente.

Os ensaios com fixtures passaram em Python: 15/15; o wrapper Node também
passou. O ambiente disponível é macOS, e o daemon Docker não estava acessível;
não houve ensaio em Linux real, no servidor AWS ou sobre dados operacionais.

Os campos são indícios de identidade observada, não um `pidfd` ou garantia
contra um `exec` ou reutilização no mesmo tick. O inventário não contém
processos, não revoga descritores, credenciais ou conexões e não prova fencing.
A configuração de Docker registrada prevê reinício automático; seu estado atual,
unidades, identidades, cgroups e acessos efetivos do host ainda são desconhecidos.
Não há evidência suficiente para configurar ou acionar uma contenção real.
