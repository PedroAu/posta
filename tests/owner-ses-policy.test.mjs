import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parseStrictJson } from '../server/intake/strict-json.mjs';

const policy = parseStrictJson(readFileSync(
  new URL('../infra/aws/candidates/access/posta-owner-ses-test-20261214.json', import.meta.url),
));
const owner = 'pedro@rhcursos.com.br';
const ses = 'arn:aws:ses:us-east-2:620444453976:';

test('15 December candidate preserves the single owner and every permission boundary', () => {
  const current = parseStrictJson(readFileSync(
    new URL('../infra/aws/candidates/access/posta-owner-ses-test-20261215.json', import.meta.url),
  ));
  const expected = structuredClone(policy);
  expected.Statement[0].Sid = 'PostaOwnerSesTest20261215';
  expected.Statement[0].Condition.DateLessThan['aws:CurrentTime'] = '2026-12-16T03:00:00Z';
  assert.deepEqual(current, expected);
  assert.deepEqual(current.Statement[0].Condition['ForAllValues:StringEquals']['ses:Recipients'], [owner]);
  assert.equal(current.Statement[0].Condition.StringEquals['ses:FromAddress'],owner);
});

// Static review of the dedicated role candidate. Only the app can enforce
// exactly one attempt and the presence of the optional ConfigurationSetName.
test('owner policy grants only SendEmail on the reviewed identity and configuration set', () => {
  const [statement] = policy.Statement;
  assert.deepEqual(policy, {
    Version: '2012-10-17',
    Statement: [{
      Sid: 'PostaOwnerSesTest20261214',
      Effect: 'Allow',
      Action: 'ses:SendEmail',
      Resource: [ses + 'identity/rhcursos.com.br', ses + 'configuration-set/posta-marketing'],
      Condition: statement.Condition,
    }],
  });
});

test('owner policy requires temporary credentials, TLS, regional SESv2 and only the owner through Dec 14 in São Paulo', () => {
  // ForAllValues alone can match an absent key. Null=false is mandatory.
  assert.deepEqual(policy.Statement[0].Condition, {
    StringEquals: {
      'aws:RequestedRegion': 'us-east-2',
      'ses:ApiVersion': '2',
      'ses:FromAddress': owner,
    },
    StringEqualsIfExists: { 'ses:FeedbackAddress': owner },
    'ForAllValues:StringEquals': { 'ses:Recipients': [owner] },
    Null: { 'ses:Recipients': 'false', 'aws:TokenIssueTime': 'false' },
    Bool: { 'aws:SecureTransport': 'true' },
    DateLessThan: { 'aws:CurrentTime': '2026-12-15T03:00:00Z' },
  });
});
