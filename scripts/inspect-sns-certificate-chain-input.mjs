#!/usr/bin/env node
// Read one public X.509 PEM certificate from stdin. This diagnostic performs
// no network access and does not validate a certificate chain or an SNS event.
import { createHash, X509Certificate } from 'node:crypto';

const maxBytes = 20000;
const fail = () => { process.stdout.write('{"status":"unavailable","trusted":false}\n'); process.exitCode = 1; };

async function main() {
  if (process.argv.length !== 2) throw new Error('invalid invocation');
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('input too large');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  if (!bytes.length || bytes.some(byte => byte > 127)) throw new Error('invalid input');
  const match = bytes.toString('ascii').match(/^\s*-----BEGIN CERTIFICATE-----\r?\n([A-Za-z0-9+/=\r\n]+)-----END CERTIFICATE-----\s*$/);
  if (!match) throw new Error('invalid input');
  const base64 = match[1].replace(/\r?\n/g, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) throw new Error('invalid input');
  const der = Buffer.from(base64, 'base64');
  if (der.toString('base64') !== base64) throw new Error('invalid input');
  const cert = new X509Certificate(der);
  if (!cert.raw.equals(der)) throw new Error('invalid input');
  const fingerprint = data => createHash('sha256').update(data).digest('hex');
  // AIA values are untrusted. Count issuer URI schemes without publishing or
  // following addresses, which could identify internal or attacker endpoints.
  const issuers = (cert.infoAccess || '').split('\n').filter(line => line.startsWith('CA Issuers - URI:')).map(line => line.slice('CA Issuers - URI:'.length));
  const protocols = { http: 0, https: 0, other: 0 };
  for (const value of issuers) {
    let protocol;
    try { protocol = new URL(value).protocol; } catch { protocol = ''; }
    protocols[protocol === 'http:' ? 'http' : protocol === 'https:' ? 'https' : 'other']++;
  }
  const result = { status: 'inspected_only', trusted: false, chainValidated: false,
    certificateSha256: fingerprint(cert.raw), subjectSha256: fingerprint(cert.subject), issuerSha256: fingerprint(cert.issuer),
    isCa: cert.ca, validFrom: cert.validFrom, validTo: cert.validTo, issuerUriSchemes: protocols };
  process.stdout.write(JSON.stringify(result) + '\n');
}

try { await main(); } catch { fail(); }
