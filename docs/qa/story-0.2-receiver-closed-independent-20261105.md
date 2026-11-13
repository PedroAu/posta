# Receptor fechado — revisão independente parcial

- **Data:** 2026-11-05
- **Resultado:** CONCERNS para continuidade da implementação; não é gate da Story 0.2 nem liberação do receptor.
- **Escopo:** módulos locais de protocolo/HTTP ainda desconectados, dados sintéticos e sockets loopback. Nenhuma rede externa, credencial ou base operacional foi usada.

## Achado — limite explícito para corpo lento ainda ausente

A [ADR-009](../architecture/decisions/ADR-009-ingresso-duravel-local.md) exige que o parser tenha limites explícitos configuráveis e trate streams lentos e abortados. A fábrica atual retorna um `Express app`, usa `express.raw` com limite de bytes e não estabelece prazo configurável para receber o corpo nem um ciclo de vida próprio do servidor. Na reprodução com `app.listen` em loopback, o `http.Server` do Node apresentou `requestTimeout=300000` ms e `headersTimeout=60000` ms. Um POST one-click com `Content-Length: 16000` que enviou apenas um byte permaneceu sem resposta durante a observação de 400 ms; em seguida o cliente foi destruído e o servidor fechado.

O ensaio não define 400 ms como valor adequado nem demonstra o comportamento de um proxy ou servidor de produção. Demonstra que o limite de bytes isoladamente não estabelece um prazo específico de aplicação, e que os testes atuais não verificam uma política de stream lento/aborto. Antes de publicar a rota, definir e implementar limites operacionais configuráveis no servidor ou na fronteira de proxy comprovada, testar corpo lento, desconexão antes/depois de leitura e concorrência, e verificar que nenhuma interrupção seja tratada como recebimento. Até então não se deve alegar atendimento integral do contrato de disponibilidade do receptor.

## Controles verificados

- `node --test tests/intake-receiver.test.mjs`: **3/3**, exit 0. O teste exercita 503 para pedidos com sintaxe válida, sem reivindicar autenticação ou persistência, e 413 para SNS maior que 256 KiB.
- Matriz independente recusou nomes JSON duplicados literais e escapados, inclusive aninhados; recusou surrogate isolado e caracteres extras após documento; aceitou par Unicode válido.
- One-click URL-encoded recusou campo extra, separador codificado no valor, escape inválido e bytes UTF-8 inválidos. Dois casos multipart com `Content-Disposition` ou parâmetro `name` duplicado foram recusados.
- Na implementação inspecionada, rotas de intenção com sintaxe aceita terminam em 503; SNS não faz fetch nem confirma assinatura; não há coordenador, gravação, ACK ou replay. Isso não comprova comportamento futuro após integração.

## Limites da revisão

O parser fecha frente aos casos examinados, não há prova exaustiva de correção para todo MIME/JSON. Não foram ensaiados pressão de memória concorrente, falhas físicas de rede, tráfego externo, verificação real de assinatura, persistência, fencing, cache em proxy ou política real de timeout. A implementação ainda não autentica tokens/SNS e não está apta a ser publicada. Um `503` não prova recepção durável ou repetição pelo cliente.

## Proveniência

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/receiver.mjs` | `85990325dd170f7a2eb27a0e2d92706c50a3a05c4a159f425df697a85cb7b8b9` |
| `server/intake/protocol.mjs` | `fa7cab3d00bbbafa29a1d471e2957739ff81f36ca0cc207df0f0493088cad3d8` |
| `server/intake/strict-json.mjs` | `1cc16f05011ea3e30b8dbcb9436efeb21d29d387552ae05f74443b1f4d9e0b6c` |
| `tests/intake-receiver.test.mjs` | `6c7e1ff9b56b7bc3b5b4dd1466e3574bbcecbff23d773d7dd730dae472571bb0` |
