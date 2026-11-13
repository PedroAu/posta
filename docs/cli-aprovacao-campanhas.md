# CLI de aprovação de campanhas

A CLI local usa a API autenticada; o servidor determina proprietário e tenant. A Story 1.1 ainda está em desenvolvimento e esta documentação não libera envio ou implantação.

Execute `node scripts/campaign-approval-cli.mjs review ORIGEM CAMPANHA` e forneça pela entrada padrão um objeto JSON com `email`, `password`, `purpose`, `windowStart` e `windowEnd`. Para `inspect` ou `approve`, acrescente o ID da revisão e forneça `email` e `password` via entrada padrão. Não informe senha em argumentos, variáveis de ambiente, logs ou arquivos. Em terminal compartilhado, use um leitor de entrada sem eco; a CLI não fornece prompt interativo seguro.

Também é possível informar uma `session` existente no JSON de entrada, cujo ciclo permanece de responsabilidade do operador. Com email e senha, a CLI cria uma sessão temporária, usa-a apenas em memória e solicita sua revogação depois da operação, inclusive em caso de erro. Uma falha de rede ou interrupção do processo pode impedir a revogação; nesse caso a sessão do servidor permanece sujeita ao prazo configurado pelo servidor. A CLI retorna erro quando a revogação falha.

A origem deve usar HTTPS ou HTTP em loopback. Redirecionamentos são recusados. Nunca imprima a entrada JSON nem armazene credenciais para fins de auditoria.
