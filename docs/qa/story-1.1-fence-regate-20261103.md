# Revisão QA — fencing cooperante da Story 1.1

**Data:** 2026-11-03  
**Veredito:** FAIL para uso da funcionalidade na imagem de runtime; revisão parcial, não substitui gate da Story 1.1.  
**Escopo:** código local e fixtures temporárias; sem acesso à base operacional, provedor ou rede externa.

## Achado HIGH — helper não é empacotado na imagem de runtime

`server/maintenance-fence.mjs` resolve `../scripts/maintenance-fence-lock.py` e o executa usando `/usr/bin/python3` (linhas 6 e 35). O `Dockerfile` copia apenas `scripts/check-ses.mjs` e `scripts/confirm-sns.mjs` para a imagem de runtime; não copia o helper de fencing nem instala Python explicitamente. Portanto, mesmo que o interpretador exista por acaso, o helper não estará na imagem produzida pelo Dockerfile. Quando `POSTA_FENCE_DIR` for configurado, a aquisição falhará e o processo encerrará antes de `createApp`: comportamento fechado, mas indisponibilidade e incapacidade de usar o controle no runtime implantável. O modo opt-in sem diretório não detecta essa lacuna.

**Correção recomendada:** empacotar o helper e declarar sua dependência de runtime explicitamente (ou remover a dependência), sem resolver Python por PATH não confiável; adicionar teste automatizado da imagem de runtime com diretório privado montado e lock compartilhado/exclusivo, falha fechada em helper ausente, e verificar que a configuração real de implantação habilita o controle somente após revisão apropriada. O ambiente não tinha a imagem `node:22-bookworm-slim` por tag; não foi feito pull nem build, e a conclusão acima é análise determinística das instruções `COPY` do Dockerfile, não um teste de container.

## Limitações conhecidas e risco residual

- O lock é consultivo e opt-in. Processos antigos, outras entradas e conexões SQLite diretas não o observam; outros hosts e filesystems de rede não estão cobertos. Não é prova para liberar leases ou retomar envios.
- A substituição do inode após aquisição quebra a exclusão entre processos. O canário existente reproduz essa limitação; as verificações antes/depois da aquisição não monitoram continuamente o diretório. Controle externo do arquivo e diretório é indispensável.
- A imagem e host podem não ter `/usr/bin/python3`; o código falha fechado, mas não há teste de empacotamento da dependência. O helper é síncrono, com timeout de 5 segundos, durante inicialização.
- A configuração só é lida pelo `server/index.mjs`: importar `createApp` ou executar scripts de manutenção/SQLite não adquire esse lock. Isto está documentado como limite, e não comprova fencing operacional completo.
- Sem revisão de release nem teste operacional: não foi executado deploy, acesso ao servidor implantado, chamada de provedor ou envio.

## Verificações realizadas

`node --test tests/maintenance-fencing-canary.test.mjs tests/maintenance-fence-runtime.test.mjs tests/maintenance-inspect-auth.test.mjs`: **8/8 PASS**, exit 0. Exercitados exclusão cooperante, SIGKILL, entry point local, paths/links e demonstração do split-brain. O teste usa Node/Python do host, não a imagem Docker. CodeRabbit está desabilitado na configuração do projeto; revisão manual.

## Identidade dos artefatos revisados

| Arquivo | SHA-256 |
| --- | --- |
| `server/maintenance-fence.mjs` | `1530e03f3ce2f1294488b559807acce5c286fb6ca615299ded3d2944410f108d` |
| `scripts/maintenance-fence-lock.py` | `716c87b6f3db817e40c938952fbe4112c5199a89182b6f25da631a9e52c22d37` |
| `server/index.mjs` | `e146a279b1858ea8be539bd0926a0fd5c68fe0b8b79507942c89cfe8839fcc1e` |
| `Dockerfile` | `8ca668b1cf2f2ca333580af596cf8ba1d7e244fb69248def80b73d5db9f6ea7d` |
| `tests/maintenance-fence-runtime.test.mjs` | `69894f61ee82c2220744a98f6e376ba8a856fd8513db3f0c9e8cf6c9b5d4a271` |

Não houve alterações em código ou status da story nesta revisão.
