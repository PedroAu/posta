# P0 de origem MAIN — execução única em 03/12/2026

**Resultado observado: invocação SSM `Success` com código 0; escopo P1 e envio permanecem NO-GO.** O usuário autorizou o documento P0 de metadados com SHA-256 `44cacac7c1c6e0542f8418073175cbc2e2ce1db932a4590f77cbdbbf6b3d2904`, duas policies inline exatas e uma execução na instância `i-088289af2e249c75e` em `us-east-2`. A execução usou os arquivos do commit `5bf1664`; não abriu SQLite, não alterou serviços, não fez cleanup e não enviou email.

## Preflight e publicação

- STS confirmou a conta `620444453976` e a role assumida `rhcursos-email-deployer`. A instância única estava `running`, e o registro SSM único, `Online`/Linux. O manifesto local conferiu 14/14 arquivos, incluindo o documento de 19.287 bytes.
- A role tinha sete policies inline. Todas foram lidas; a soma era 7.305 caracteres sem whitespace. As duas candidatas somavam 1.278, projetando 8.583 de 10.240 caracteres e 1.657 de folga. Os nomes candidatos não existiam. Uma consulta ao documento antes da policy retornou `AccessDenied`, tratado como presença desconhecida.
- As policies `PostaSourceP0Publisher44cacac7` e `PostaSourceP0Runner44cacac7` foram aplicadas uma vez cada e relidas com conteúdo igual ao pacote. Depois da publisher, a AWS retornou `InvalidDocument` para o nome exato. `CreateDocument` criou esse nome uma vez; `GetDocument` e `DescribeDocument` confirmaram `Active`, versão 1, conteúdo byte a byte igual ao arquivo aprovado e hash AWS Sha256 igual ao hash local.
- Antes do envio, STS, EC2, SSM, `GetDocument` e `DescribeDocument` foram relidos. O [request final](source-p0-execution-20261203-request.verified.json) difere do template somente pelo `DocumentHash` retornado e conferido pela AWS; SHA-256 do request `f09dd9666fecd273c729a602aabe8415a39da4386e1cce54579a507e0046fdc2`. O intento foi gravado antes de uma única chamada `SendCommand` com `AWS_MAX_ATTEMPTS=1`.

## Invocação e observação

O CommandId `57511392-ec1f-4f38-89da-81499633e482` retornou `Success`, código 0, plugin `inspectSourceScope`. `GetCommandInvocation` foi lido duas vezes para o mesmo ID, com stdout idêntico; `ListCommandInvocations` encontrou uma invocação desse ID na instância exata. O stderr estava vazio. O [stdout bruto](source-p0-execution-20261203-stdout.raw.json) contém **13.411 bytes**, inclusive LF final, SHA-256 `71c36edf9547b6bbd44e4cc91945519917a53dc694547e461c371c9d3317b2f2`. O [JSON formatado](source-p0-execution-20261203-host.json) é igual após parse, mas tem hash de arquivo diferente.

| Área | Observado no P0 | Limite da observação |
| --- | --- | --- |
| Containers | IDs completos únicos de app e caddy; app com bind `/opt/posta/data` → `/app/data`. Identidades estáveis durante a coleta. | IDs/PIDs são observações pontuais, não alvos mutáveis nem prova de exclusividade. |
| Fonte | `stat` de DB/WAL/SHM; tamanhos 2.625.536, 4.124.152 e 32.768 bytes. | Nenhum byte SQLite foi aberto ou lido; tamanho não prova head, integridade ou writer único. |
| Seleção pública | `publicSelectionPaths.reason=ancestor_not_observed`. | Não há prova de seleção MAIN, gênese ou plano aplicado. |
| Processos | Três linhas relevantes projetadas, nenhuma omitida nessa projeção; `partial_proc_visibility` com 104 observações de executável indisponíveis. | `completeHostInventory=false`; não concluir ausência de outro writer. |
| Unidades | 19 unidades fixas: quatro carregadas/ativas, três carregadas/inativas, 12 `not-found`. | Unidade ausente nessa leitura não equivale a inventário operacional completo. |
| Runtime | Hash do executável Node observado; versão `null/not_observed_without_extra_process_execution`. | Hash e referência de imagem não provam versão Node em execução. |

O próprio relatório mantém `ready:false`, `p1ScopeClosed:false` e `migrationSourceEligible:false`. Os recursos AWS criados permanecem instalados; nenhuma remoção foi autorizada. P1/P2, migração, admissão, ACK, agendamento produtivo e envio real continuam fechados. A revisão independente da saída e deste journal está pendente; esta observação de 20:40 UTC não é monitoramento contínuo.

## Evidência e File List

- [Journal](source-p0-execution-20261203.json): preflight, quota, hashes, mutações exatas, intento, reconciliação e limites.
- [Request verificado](source-p0-execution-20261203-request.verified.json).
- [Resposta bruta do envio](source-p0-execution-20261203-send.raw.json), [invocação bruta](source-p0-execution-20261203-invocation.raw.json) e [listagem bruta](source-p0-execution-20261203-list-invocations.raw.json).
- [Stdout bruto](source-p0-execution-20261203-stdout.raw.json) e [projeção formatada do host](source-p0-execution-20261203-host.json).
- Este relatório `source-p0-execution-20261203.md`.
