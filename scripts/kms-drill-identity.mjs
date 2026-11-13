import { GetCallerIdentityCommand } from '@aws-sdk/client-sts';

// The client is trusted by the composition; this checks the observed identity,
// not the integrity of credentials, configuration, or the AWS account itself.
export async function assertDrillIdentity(sts, expectedIdentity) {
  const identity = await sts.send(new GetCallerIdentityCommand({}), { abortSignal: AbortSignal.timeout(10000) });
  if (identity.Account !== '620444453976' || identity.Arn !== expectedIdentity || identity.$metadata?.httpStatusCode !== 200) throw new Error('identity unavailable');
}
