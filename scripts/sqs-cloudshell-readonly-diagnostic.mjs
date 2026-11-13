import { SQSClient, GetQueueAttributesCommand } from '@aws-sdk/client-sqs';
import { STSClient, GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { singleAttemptRetryStrategy } from '../server/intake/single-attempt-retry.mjs';
const sts = new STSClient({region:'us-east-2', endpoint:'https://sts.us-east-2.amazonaws.com', maxAttempts:1});
const sqs = new SQSClient({region:'us-east-2', endpoint:'https://sqs.us-east-2.amazonaws.com', useQueueUrlAsEndpoint:false, maxAttempts:1, retryStrategy:singleAttemptRetryStrategy});
try {
  const identity = await sts.send(new GetCallerIdentityCommand({}));
  if (identity.Account !== '620444453976' || identity.Arn !== 'arn:aws:iam::620444453976:root') throw new Error('identity mismatch');
  if (await sqs.config.maxAttempts() !== 1 || await sqs.config.retryStrategy() !== singleAttemptRetryStrategy) throw new Error('configuration mismatch');
  try {
    await sqs.send(new GetQueueAttributesCommand({QueueUrl:'https://sqs.us-east-2.amazonaws.com/620444453976/posta-synthetic-nonexistent-51da4f39', AttributeNames:['QueueArn']}), {abortSignal:AbortSignal.timeout(10000)});
    console.log(JSON.stringify({result:'unexpected_success'}));
  } catch (error) {
    const recognized = ['QueueDoesNotExist','AccessDeniedException','TimeoutError','AbortError'].includes(error.name) ? error.name : 'other';
    console.log(JSON.stringify({identity:'verified',result:recognized,httpStatusCode:Number.isInteger(error.$metadata?.httpStatusCode)?error.$metadata.httpStatusCode:null}));
  }
} catch { console.log(JSON.stringify({result:'identity_or_config_failure'})); process.exitCode=1; } finally { sts.destroy(); sqs.destroy(); }
