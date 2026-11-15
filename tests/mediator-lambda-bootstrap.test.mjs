import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { handler } from '../server/intake/mediator-lambda-bootstrap.mjs';

const expected = {
  statusCode: 503,
  headers: { 'cache-control': 'no-store', 'content-type': 'application/json' },
  body: '{"error":"unavailable"}',
};

test('closed Lambda bootstrap never observes input or grants a capability', async () => {
  const forbidden = new Proxy({}, { get() { throw new Error('input observed'); }, ownKeys() { throw new Error('input observed'); } });
  assert.deepEqual(await handler(forbidden, forbidden), expected);
  assert.equal(Object.hasOwn(await handler(), 'admission'), false);
  assert.equal(Object.hasOwn(await handler(), 'ack'), false);
  assert.equal(Object.hasOwn(await handler(), 'send'), false);
});

test('closed Lambda bootstrap is stable across runtime markers and concurrency', async () => {
  const previousNodeEnv = process.env.NODE_ENV;
  const previousLambda = process.env.AWS_LAMBDA_FUNCTION_NAME;
  try {
    for (const environment of [
      { NODE_ENV: 'production', AWS_LAMBDA_FUNCTION_NAME: 'posta-mediator-closed-fixture' },
      { NODE_ENV: 'test', AWS_LAMBDA_FUNCTION_NAME: undefined },
    ]) {
      if (environment.NODE_ENV === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = environment.NODE_ENV;
      if (environment.AWS_LAMBDA_FUNCTION_NAME === undefined) delete process.env.AWS_LAMBDA_FUNCTION_NAME; else process.env.AWS_LAMBDA_FUNCTION_NAME = environment.AWS_LAMBDA_FUNCTION_NAME;
      assert.deepEqual(await Promise.all(Array.from({ length: 32 }, () => handler())), Array.from({ length: 32 }, () => expected));
    }
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previousNodeEnv;
    if (previousLambda === undefined) delete process.env.AWS_LAMBDA_FUNCTION_NAME; else process.env.AWS_LAMBDA_FUNCTION_NAME = previousLambda;
  }
});

test('closed Lambda source has no SDK, transport, filesystem or logging path', () => {
  const source = readFileSync('server/intake/mediator-lambda-bootstrap.mjs', 'utf8');
  for (const forbidden of ['@aws-sdk', 'fetch(', 'console.', 'node:fs', 'node:net', 'node:http', 'node:https', 'process.env', 'DynamoDB', 'SQS', 'SES']) {
    assert.equal(source.includes(forbidden), false, forbidden);
  }
});

test('closed Lambda template publishes only a versioned alias with logs-only role', () => {
  const template = JSON.parse(readFileSync('infra/aws/candidates/mediator-lambda-closed.json', 'utf8'));
  assert.deepEqual(Object.keys(template.Resources).sort(), ['ClosedAlias', 'ExecutionRole', 'Function', 'LogGroup', 'Version']);
  const fn = template.Resources.Function.Properties;
  assert.equal(fn.Runtime, 'nodejs22.x');
  assert.equal(fn.Handler, 'index.handler');
  assert.equal(fn.ReservedConcurrentExecutions, 1);
  assert.equal(fn.Environment.Variables.NODE_ENV, 'production');
  assert.deepEqual(fn.Code, { S3Bucket: { Ref: 'ArtifactBucket' }, S3Key: { Ref: 'ArtifactKey' }, S3ObjectVersion: { Ref: 'ArtifactObjectVersion' } });
  assert.deepEqual(template.Resources.Version.Properties.CodeSha256, { Ref: 'CodeSha256' });
  assert.deepEqual(template.Resources.ClosedAlias.Properties, { Name: 'closed', FunctionName: { Ref: 'Function' }, FunctionVersion: { 'Fn::GetAtt': ['Version', 'Version'] } });
  const statements = template.Resources.ExecutionRole.Properties.Policies.flatMap(policy => policy.PolicyDocument.Statement);
  assert.deepEqual(statements.flatMap(statement => statement.Action).sort(), ['logs:CreateLogStream', 'logs:PutLogEvents']);
  const bytes = JSON.stringify(template);
  for (const forbidden of ['DynamoDB', 'dynamodb:', 'sqs:', 'ses:', 'lambda:InvokeFunction', 'AWS::Lambda::Url', 'AWS::Lambda::Permission']) assert.equal(bytes.includes(forbidden), false, forbidden);
});
