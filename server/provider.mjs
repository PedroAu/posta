import {
  SESv2Client,
  GetAccountCommand,
  GetEmailIdentityCommand,
  GetConfigurationSetEventDestinationsCommand,
} from "@aws-sdk/client-sesv2";
import {
  SNSClient,
  GetSubscriptionAttributesCommand,
} from "@aws-sdk/client-sns";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import { z } from "zod";
import { isIP } from "node:net";

export function publicHttps(value) {
  try {
    const u = new URL(value);
    return (
      u.protocol === "https:" &&
      !u.username &&
      !u.password &&
      u.hostname.includes(".") &&
      !isIP(u.hostname.replace(/^\[|\]$/g, "")) &&
      !/(^|\.)(localhost|local|internal)$/.test(u.hostname) &&
      !u.search &&
      !u.hash
    );
  } catch {
    return false;
  }
}

const safeErrors = {
  AccessDeniedException:
    "O perfil AWS não possui as permissões de leitura necessárias.",
  AuthorizationErrorException:
    "O perfil AWS não possui permissão para consultar a assinatura SNS.",
  CredentialsProviderError:
    "A sessão AWS está ausente ou expirou. Autentique o perfil no servidor.",
  TokenRefreshRequired:
    "A sessão AWS expirou. Autentique novamente o perfil no servidor.",
  ExpiredTokenException:
    "A sessão AWS expirou. Autentique novamente o perfil no servidor.",
  NotFoundException:
    "A identidade ou o conjunto de configuração ainda não existe nesta região.",
};

export function createEmailProvider(env, options = {}) {
  const mode = env.EMAIL_PROVIDER || (env.SMTP_HOST ? "smtp" : "ses");
  if (!["smtp", "ses"].includes(mode))
    throw new Error("EMAIL_PROVIDER inválido");
  const sender = env.VERIFIED_SENDER_EMAIL || "";
  const region = env.AWS_REGION || "us-east-2";
  const identity = env.SES_IDENTITY || sender.split("@")[1] || "";
  const appUrl = (env.APP_URL || "http://127.0.0.1:4311").replace(/\/$/, "");
  const owner = (env.SES_OWNER_EMAIL || "").toLowerCase();
  const senderValid =
    z.email().safeParse(sender).success && !/[\r\n]/.test(sender);
  const base = {
    mode,
    sender,
    region: mode === "ses" ? region : "",
    identity,
    ready: false,
  };
  let details = {
    checkedAt: null,
    error: "",
    checks: [],
    account: null,
    identity: null,
  };
  let client, snsClient, checking;
  let sendsAfterCheck = 0,
    lastSentAt = 0;
  const config = {
    region,
    maxAttempts: 1,
    credentials: fromNodeProviderChain(
      env.AWS_PROFILE ? { profile: env.AWS_PROFILE } : {},
    ),
    requestHandler: { connectionTimeout: 5000, requestTimeout: 10000 },
  };
  const ses = () => options.sesClient || (client ||= new SESv2Client(config));
  const sns = () => options.snsClient || (snsClient ||= new SNSClient(config));
  const request = (client, command) =>
    client.send(command, { abortSignal: AbortSignal.timeout(12000) });
  function localChecks() {
    return [
      {
        label: "Envios habilitados pelo administrador",
        ok: env.SEND_ENABLED === "true",
      },
      { label: "Remetente definido no servidor", ok: senderValid },
      { label: "Endereço público HTTPS", ok: publicHttps(appUrl) },
      {
        label: "Conta proprietária definida",
        ok: z.email().safeParse(owner).success,
      },
    ];
  }
  function status(user) {
    const allowed =
      !user?.demo &&
      (mode !== "ses" || (!!owner && user?.email?.toLowerCase() === owner));
    const fresh =
      !!details.checkedAt && Date.now() - Date.parse(details.checkedAt) < 60000;
    const smtpReady =
      env.SEND_ENABLED === "true" &&
      senderValid &&
      publicHttps(appUrl) &&
      !!env.SMTP_HOST &&
      !!env.SMTP_USER &&
      !!env.SMTP_PASSWORD;
    return {
      ...base,
      testEnabled:
        allowed && mode === "ses" && env.TEST_SEND_ENABLED === "true",
      testRecipient: allowed && mode === "ses" ? owner : "",
      testReady:
        allowed &&
        mode === "ses" &&
        env.TEST_SEND_ENABLED === "true" &&
        fresh &&
        details.checks
          .filter(
            (check) => check.label !== "Envios habilitados pelo administrador",
          )
          .every((check) => check.ok),
      ready:
        allowed &&
        (mode === "smtp"
          ? smtpReady
          : fresh && details.checks.every((c) => c.ok)),
      canCheck: allowed && mode === "ses",
      ...(mode === "ses"
        ? {
            diagnostics: allowed
              ? {
                  ...details,
                  checks: details.checkedAt ? details.checks : localChecks(),
                }
              : {
                  checkedAt: null,
                  error: "Entre com a conta proprietária para consultar a AWS.",
                  checks: [],
                  account: null,
                  identity: null,
                },
          }
        : {}),
    };
  }
  async function refresh() {
    if (mode !== "ses") return;
    if (checking) return checking;
    checking = (async () => {
      const checks = localChecks();
      try {
        const account = await request(ses(), new GetAccountCommand({}));
        let domain = {};
        if (identity)
          try {
            domain = await request(
              ses(),
              new GetEmailIdentityCommand({ EmailIdentity: identity }),
            );
          } catch (error) {
            if (error.name !== "NotFoundException") throw error;
          }
        const remaining = Math.max(
          0,
          (account.SendQuota?.Max24HourSend || 0) -
            (account.SendQuota?.SentLast24Hours || 0),
        );
        checks.push(
          { label: "SES com envio ativo", ok: account.SendingEnabled === true },
          {
            label: "Acesso de produção aprovado",
            ok: account.ProductionAccessEnabled === true,
          },
          {
            label: "Remetente verificado",
            ok:
              domain.VerifiedForSendingStatus === true &&
              (identity === sender ||
                sender.toLowerCase().endsWith(`@${identity.toLowerCase()}`)),
          },
          {
            label: "DKIM autenticado",
            ok:
              domain.DkimAttributes?.Status === "SUCCESS" &&
              domain.DkimAttributes?.SigningEnabled === true,
          },
          {
            label: "Cota de envio disponível",
            ok: remaining >= 1 && account.SendQuota?.MaxSendRate >= 1,
          },
        );
        let eventsReady = false;
        if (
          env.SES_CONFIGURATION_SET &&
          env.SES_SNS_TOPIC_ARN &&
          env.SES_SNS_SUBSCRIPTION_ARN
        ) {
          const destinations = await request(
            ses(),
            new GetConfigurationSetEventDestinationsCommand({
              ConfigurationSetName: env.SES_CONFIGURATION_SET,
            }),
          );
          const types = new Set(
            destinations.EventDestinations?.filter(
              (d) =>
                d.Enabled &&
                d.SnsDestination?.TopicArn === env.SES_SNS_TOPIC_ARN,
            ).flatMap((d) => d.MatchingEventTypes || []),
          );
          const { Attributes: a = {} } = await request(
            sns(),
            new GetSubscriptionAttributesCommand({
              SubscriptionArn: env.SES_SNS_SUBSCRIPTION_ARN,
            }),
          );
          eventsReady =
            ["DELIVERY", "BOUNCE", "COMPLAINT"].every((t) => types.has(t)) &&
            a.PendingConfirmation === "false" &&
            a.TopicArn === env.SES_SNS_TOPIC_ARN &&
            a.Protocol === "https" &&
            a.Endpoint === `${appUrl}/webhooks/ses` &&
            a.RawMessageDelivery !== "true" &&
            (!a.FilterPolicy || a.FilterPolicy === "{}");
        }
        checks.push({
          label: "Eventos SES/SNS conectados ao endpoint",
          ok: eventsReady,
        });
        details = {
          checkedAt: new Date().toISOString(),
          error: "",
          checks,
          account: {
            sandbox: !account.ProductionAccessEnabled,
            sendingEnabled: !!account.SendingEnabled,
            max24HourSend: account.SendQuota?.Max24HourSend || 0,
            maxSendRate: account.SendQuota?.MaxSendRate || 0,
            remaining,
          },
          identity: {
            verified: !!domain.VerifiedForSendingStatus,
            dkimStatus: domain.DkimAttributes?.Status || "NOT_STARTED",
            dns: (domain.DkimAttributes?.Tokens || []).map((token) => ({
              type: "CNAME",
              name: `${token}._domainkey.${identity}`,
              value: `${token}.dkim.amazonses.com`,
            })),
          },
        };
        sendsAfterCheck = 0;
      } catch (e) {
        details = {
          checkedAt: new Date().toISOString(),
          error:
            safeErrors[e.name] ||
            "Não foi possível consultar a AWS. Confira sessão, região e permissões.",
          checks: [...checks, { label: "Consulta AWS concluída", ok: false }],
          account: null,
          identity: null,
        };
      }
    })();
    try {
      await checking;
    } finally {
      checking = null;
    }
  }
  const remaining = () =>
    Math.max(0, (details.account?.remaining || 0) - sendsAfterCheck);
  return {
    mode,
    owner,
    status,
    refresh,
    remaining,
    canSendNow: () => Date.now() - lastSentAt >= 1000,
  };
}
