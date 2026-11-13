import "dotenv/config";
import { DatabaseSync } from "node:sqlite";
import { SNSClient, ConfirmSubscriptionCommand } from "@aws-sdk/client-sns";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
// Run only after approving the HTTPS endpoint and subscription. Tokens are never printed.
const db = new DatabaseSync(process.env.DATABASE_PATH || "./data/posta.sqlite");
try {
  const value = db
    .prepare("SELECT value FROM meta WHERE key='sns_pending_confirmation'")
    .get()?.value;
  if (!value) throw new Error("Nenhuma confirmação SNS assinada foi recebida.");
  const pending = JSON.parse(value);
  if (
    !process.env.SES_SNS_TOPIC_ARN ||
    pending.topicArn !== process.env.SES_SNS_TOPIC_ARN
  )
    throw new Error("O tópico recebido não corresponde ao tópico configurado.");
  const client = new SNSClient({
    region: process.env.AWS_REGION || "us-east-2",
    maxAttempts: 1,
    credentials: fromNodeProviderChain(
      process.env.AWS_PROFILE ? { profile: process.env.AWS_PROFILE } : {},
    ),
  });
  const { SubscriptionArn } = await client.send(
    new ConfirmSubscriptionCommand({
      TopicArn: pending.topicArn,
      Token: pending.token,
      AuthenticateOnUnsubscribe: "true",
    }),
    { abortSignal: AbortSignal.timeout(12000) },
  );
  if (!SubscriptionArn)
    throw new Error("A AWS não retornou a assinatura confirmada.");
  db.prepare("DELETE FROM meta WHERE key='sns_pending_confirmation'").run();
  console.log(
    `Assinatura confirmada. Configure SES_SNS_SUBSCRIPTION_ARN=${SubscriptionArn}`,
  );
} catch (error) {
  console.error(
    error.$metadata
      ? `Não foi possível confirmar a assinatura SNS (${error.name}).`
      : error.message,
  );
  process.exitCode = 1;
} finally {
  db.close();
}
