import "dotenv/config";
import { createEmailProvider } from "../server/provider.mjs";
const provider = createEmailProvider(process.env);
await provider.refresh();
const result = provider.status({ email: process.env.SES_OWNER_EMAIL });
console.log(JSON.stringify(result, null, 2));
if (result.diagnostics?.error) process.exitCode = 1;
