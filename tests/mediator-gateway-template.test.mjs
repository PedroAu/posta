import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('mediator gateway requires mTLS and limits Lambda invocation to its route', () => {
  const { Resources, Parameters, Rules } = JSON.parse(readFileSync('infra/aws/candidates/mediator-gateway.json', 'utf8'));
  const functionPattern = new RegExp(`^(?:${Parameters.MediatorFunctionArn.AllowedPattern})$`);
  const certificatePattern = new RegExp(`^(?:${Parameters.ServerCertificateArn.AllowedPattern})$`);
  assert.ok(functionPattern.test('arn:aws:lambda:us-east-2:620444453976:function:posta-mediator-main:live'));
  assert.equal(functionPattern.test('arn:aws:lambda:us-east-1:620444453976:function:posta-mediator-main:live'), false);
  assert.equal(functionPattern.test('arn:aws:lambda:us-east-2:123456789012:function:posta-mediator-main:live'), false);
  assert.equal(functionPattern.test('arn:aws:lambda:us-east-2:620444453976:function:unrelated:live'), false);
  assert.ok(certificatePattern.test('arn:aws:acm:us-east-2:620444453976:certificate/01234567-89ab-cdef-0123-456789abcdef'));
  assert.equal(certificatePattern.test('arn:aws:acm:us-east-1:620444453976:certificate/01234567-89ab-cdef-0123-456789abcdef'), false);
  assert.equal(certificatePattern.test('arn:aws:acm:us-east-2:123456789012:certificate/01234567-89ab-cdef-0123-456789abcdef'), false);
  assert.deepEqual(Rules.AccountAndRegion.Assertions.map(item => item.Assert['Fn::Equals']), [[{ Ref: 'AWS::AccountId' }, '620444453976'], [{ Ref: 'AWS::Region' }, 'us-east-2']]);
  assert.equal(Resources.Api.Properties.DisableExecuteApiEndpoint, true);
  assert.equal(Resources.Api.Properties.ProtocolType, 'HTTP');
  assert.deepEqual(Resources.Domain.Properties.MutualTlsAuthentication, { TruststoreUri: { Ref: 'TruststoreUri' }, TruststoreVersion: { Ref: 'TruststoreVersion' } });
  assert.equal(Parameters.TruststoreVersion.MinLength, 1);
  assert.equal(Resources.Route.Properties.RouteKey, 'POST /v1/authority/{operation}');
  assert.equal(Resources.Integration.Properties.PayloadFormatVersion, '2.0');
  assert.deepEqual(Resources.Integration.Properties.IntegrationUri, { Ref: 'MediatorFunctionArn' });
  assert.equal(Resources.InvocationPermission.Properties.Principal, 'apigateway.amazonaws.com');
  assert.equal(Resources.InvocationPermission.Properties.Action, 'lambda:InvokeFunction');
  assert.deepEqual(Resources.InvocationPermission.Properties.SourceAccount, { Ref: 'AWS::AccountId' });
  // biome-ignore lint/suspicious/noTemplateCurlyInString: CloudFormation resolves the placeholders.
  assert.equal(Resources.InvocationPermission.Properties.SourceArn['Fn::Sub'], 'arn:${AWS::Partition}:execute-api:${AWS::Region}:${AWS::AccountId}:${Api}/$default/POST/v1/authority/*');
  assert.deepEqual(Resources.InvocationPermission.Properties.FunctionName, { Ref: 'MediatorFunctionArn' });
  assert.equal(Object.values(Resources).some(resource => resource.Type === 'AWS::Lambda::Url'), false);
});
