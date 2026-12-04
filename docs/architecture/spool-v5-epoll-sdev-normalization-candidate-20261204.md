# Story 0.2.1 — normalização candidata de sdev para st_dev

Decisão @architect de 04/12/2026, base `26c2c14`, ligada à [Story 0.2.1](../stories/0.2.1.story.md), ao [finding I1](../qa/story-0-2-1-v5-inventory-architecture-review-20261204.md) (`a198b1a`) e ao [handoff de topologia/FD](spool-v5-topology-and-fd-proof-handoff-20261204.md).

**GO documental para este contrato de normalização futura e seus exemplos locais. BLOCK para coletor/verificador/release V5, AC1–6 ou qualquer efeito operacional.** Não altera o runtime. O slice I1 em desenvolvimento continua recebendo `device` inteiro **já normalizado**; sua comparação não deve adivinhar a codificação original nem importar este teste como coletor.

## 1. Duas representações diferentes

Na fonte primária consultada, `ep_show_fdinfo` imprime o `s_dev` interno do superbloco do **objeto registrado** no epoll, em hexadecimal `%x`. Não imprime o device obtido reabrindo o número `tfd` atual. Essa diferença preserva a evidência necessária para detectar o reuse descrito em I1. [Linux eventpoll.c, commit ade8ff3](https://code.googlesource.com/linux/torvalds/linux/+/ade8ff3b6aca47c234e5353b1e9dc1e5a8f21ffe/fs/eventpoll.c).

O tipo interno Linux de referência é unsigned de 32 bits e a partição interna é 12 bits de major e 20 de minor. Isso difere do layout exportado por `new_encode_dev` e do inteiro `dev_t` que a libc devolve em `stat`. [Linux v6.12 types.h](https://raw.githubusercontent.com/torvalds/linux/v6.12/include/linux/types.h), [Linux v6.12 kdev_t.h](https://raw.githubusercontent.com/torvalds/linux/v6.12/include/linux/kdev_t.h).

Para a libc, usar as operações nativas de composição/decomposição; não reinterpretar diretamente o hexadecimal interno como `st_dev`. O layout glibc de referência é 64 bits, mas major de 12 bits/minor de 20 bits ficam no domínio inferior de 32 bits da codificação nativa. [glibc 2.40 sysmacros.h](https://raw.githubusercontent.com/bminor/glibc/glibc-2.40/bits/sysmacros.h). Em CPython, `os.major`, `os.minor` e `os.makedev` chamam essas operações da plataforma. [CPython 3.11.2 posixmodule.c](https://raw.githubusercontent.com/python/cpython/v3.11.2/Modules/posixmodule.c).

Essas são referências de codificação, **não pins de uma release Posta nem prova da ABI de qualquer host**. O kernel do exemplo local foi 6.12.76-linuxkit; não se afirma que o arquivo upstream consultado seja a imagem desse kernel.

## 2. Semântica obrigatória do inteiro device

No futuro inventário I1, `device` deve significar o inteiro no mesmo domínio de `os.fstat(fd).st_dev` do supervisor Linux que coletou as linhas. O campo do watch vem de sua própria linha de epoll fdinfo e é convertido uma única vez. O campo do papel vem de `fstat` da referência autenticada daquele papel. Não usar `st_rdev`: ele descreve o dispositivo especial representado por certos arquivos, e não o filesystem/device do inode observado.

Para o perfil Linux interno 12:20, a conversão é determinística:

```text
K = inteiro hexadecimal ASCII unsigned de 32 bits da própria linha sdev
major = K >> 20
minor = K & 0xfffff
D = os.makedev(major, minor)          # executado na plataforma Linux da captura
exigir os.major(D) == major e os.minor(D) == minor
device = D
```

Para o perfil de exemplo Linux/glibc, conferir também que a operação nativa produz a codificação esperada:

```text
D == (minor & 0xff) | (major << 8) | ((minor & 0xfff00) << 12)
```

Essa checagem é de compatibilidade do perfil, não uma alternativa para escolher a representação que coincida com o alvo. **Nunca tentar comparação direta e depois outra codificação até alguma passar.** O decoder deve ser fixado pelo perfil revisado antes de interpretar a observação. Kernel/ABI/formato desconhecidos ou divergentes bloqueiam a captura.

| sdev hexadecimal interno | major:minor | device nativo no perfil testado |
| --- | --- | --- |
| `0` |0:0|`0x0`|
| `1` |0:1|`0x1`|
| `100` |0:256|`0x100000`|
| `800001` |8:1|`0x801`|
| `12345678` |291:284280|`0x45612378`|
| `abcdef01` |2748:913153|`0xdefabc01`|
| `ffffffff` |4095:1048575|`0xffffffff`|

Os casos com major 0/minor menor que 256 coincidem por acidente entre os dois formatos. Testar somente sockets/pipes comuns não detecta a confusão. Vetores com major diferente de 0 e minor acima de 255 são obrigatórios na validação do codec.

## 3. Endian, largura e falha fechada

- `sdev` é **texto de um valor numérico**, não um buffer de `dev_t`. Parse hexadecimal não depende de byteorder. Não aplicar byte swap, `htonl`, `ntohl`, `struct.unpack` ou `int.from_bytes` sobre o token. A disposição binária de uma struct stat depende da ABI; por isso o lado stat deve vir da API nativa, não de offsets supostos em bytes de outra arquitetura.
- Para o formato `%x` revisado, aceitar somente token ASCII canônico de 1 a 8 dígitos hexadecimais minúsculos, sem sinal, prefixo 0x, whitespace interno, zeros iniciais exceto `0`, Unicode ou excedente de 32 bits. O parser da linha extrai o token entre separadores conhecidos; não usar um `strip` permissivo para apagar conteúdo inesperado. Não truncar ou mascarar overflow. Uma mudança legítima de formato exige revisão do perfil.
- Normalização deve preservar inteiros exatos, nunca float. Exigir `type(device) is int`, não bool, domínio e round-trip esperados. `0` não é ausência: devices com major 0 são reais. Rejeitar ausência, duplicação, campo ambíguo ou conflito de metadados. As validações de `tfd` e `ino` continuam separadas; `ino` é hexadecimal unsigned com largura correspondente ao kernel revisado, não recebe transformação de device.
- Produzir cada watch com `fd/device/inode` extraídos da mesma linha e da captura coerente do epoll original. Resolver o papel pelo número e exigir igualdade de device normalizado **e** inode com esse papel. Não preencher o alvo do watch consultando só o FD atual, não deduplicar registros conflitantes e não redirecionar um watch ao outro FD que conserva o objeto antigo.
- Validar a conversão na plataforma-alvo (kernel/arquitetura/libc/Python da composição proposta) e registrar seus limites antes de conectar um coletor. Um uname ou teste sintético isolado não autentica processo, snapshot ou origem. Não habilitar macOS/BSD/Windows, compat32 ou outra ABI porque seus números parecem funcionar em um único exemplo. O exemplo concreto é Linux 64/aarch64/glibc e só esse ambiente foi executado aqui.

## 4. O que a conversão não resolve

Igualdade de device/inode não prova identidade de open-file-description em todas as classes, nem continuidade temporal. A normalização fecha a ambiguidade **de codificação**; o vínculo device/inode adicional permite recusar o reuse de I1 quando o recurso novo tem identidade diferente. Descritores duplicados podem continuar apontando à mesma descrição aberta e o epoll conserva o interesse enquanto ela tiver referências. [epoll(7)](https://www.man7.org/linux/man-pages/man7/epoll.7.html).

Para `anon_inode` com inode genérico, aliases com a mesma identidade, metadados insuficientes e ABA, conservar as restrições do handoff: origem e referências vivas, política específica do recurso/fase, holders/probes/monitor e inventário completo. Se as observações permitidas não distinguirem o objeto que a regra exige, bloquear esse papel/perfil. Flags, máscara de eventos, dados de epoll, owner, mount, nlink, cadeia de paths e identidade de processo continuam dependências próprias; normalizar device não as substitui. Não há proposta de ptrace, privilégio adicional ou detector de ABI aprendido do alvo.

## 5. Exemplo executado e limites

`tests/architect_epoll_sdev_normalization_test.py` contém apenas uma função de referência **dentro do teste**; nenhum módulo runtime a importa. Ela testa 7 vetores literais contra a API nativa, formato inválido/overflow, ausência de byte swap e 3 watches reais: socketpair, pipe e FIFO temporária. Não captura inventário de outro processo nem emite autoridade.

**4/4 testes PASS em Linux**, zero skips, kernel 6.12.76-linuxkit, aarch64, glibc 2.36, Python 3.11.2, little-endian. Nos watches reais, socket 0:9, pipe 0:15 e FIFO 0:122 coincidiram com `fstat`; esses minors abaixo de 256 **não** demonstram a distinção de layouts sozinhos. Os vetores 8:1 e 0:256 cobrem essa distinção de forma sintética usando `os.makedev`. Não foi executado hardware big-endian nem filesystem com major não zero. Não criamos mounts, devices especiais ou privilégios para preencher essa lacuna. [Log do exemplo](../qa/story-0-2-1-sdev-normalization-linux-20261204.log).

```sh
docker run --rm --init --network none --pids-limit 64 \
  -v /private/tmp/posta-v5-sdev-architecture-20261204:/workspace:ro \
  -w /workspace node:22.23.5-bookworm python3 -B -m unittest \
  tests.architect_epoll_sdev_normalization_test -v
```

Gates locais concluídos: `npm run lint` PASS (6 infos preexistentes, sem fixes), `npm run typecheck` PASS, `npm run build` PASS e `npm test` PASS: 2.333 testes, 2.202 PASS, 131 skips, zero falhas (259,0 s). A suíte npm não executa este exemplo Python; o teste Linux acima foi executado separadamente. Nenhuma medição de desempenho ou prova operacional é inferida desses gates.

## File List e handoff

- Este documento fixa o contrato documental futuro, sem alterar o slice I1 em desenvolvimento.
- `tests/architect_epoll_sdev_normalization_test.py` — exemplos de referência, não coletor.
- `docs/qa/story-0-2-1-sdev-normalization-linux-20261204.log` — resultado e ambiente efetivamente testados.
- `docs/stories/0.2.1.story.md` — vínculo e checklist, sem promoção de status ou AC.

Próximo uso permitido: @dev/@qa confrontarem o `device` já normalizado com este domínio e desenharem, em recorte separado, parser/captura fechados. Qualquer integração runtime ou seleção V5 continua bloqueada e depende das provas integrais anteriores.
