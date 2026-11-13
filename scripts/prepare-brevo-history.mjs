#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
const base = fileURLToPath(new URL('../data/imports/historico-20261019/', import.meta.url));
const output = `${base}brevo-segmentacao-20261022/`;
mkdirSync(output, { recursive: true, mode: 0o700 });
const input = readFileSync(`${base}classificacao.json`);
const { contacts } = JSON.parse(input);
if (contacts.length !== 1683 || new Set(contacts.map(c => c.email)).size !== 1683) throw Error('Base inesperada');
const quote = value => `"${String(value).replaceAll('"', '""')}"`;
const rows = [['EMAIL', 'RH_HISTORICO_PRINCIPAL', 'RH_HISTORICO_TEMAS'], ...contacts.map(c => [c.email, c.primaryTag.replace('Histórico: ', ''), c.tags.map(t => t.replace('Histórico: ', '')).join(' | ')])];
const csv = '\uFEFF' + rows.map(row => row.map(quote).join(',')).join('\r\n') + '\r\n';
writeFileSync(`${output}historico_clientes_rhcursos.csv`, csv, { mode: 0o600 });
const counts = {};
for (const contact of contacts) { const key = contact.primaryTag.replace('Histórico: ', ''); counts[key] = (counts[key] || 0) + 1; }
const manifest = { preparedAt: new Date().toISOString(), status: 'prepared_not_imported', contacts: contacts.length, sourceSha256: createHash('sha256').update(input).digest('hex'), csvSha256: createHash('sha256').update(csv).digest('hex'), segments: Object.entries(counts).sort(([a],[b]) => a.localeCompare(b,'pt-BR')).map(([name,count]) => ({name,count})), criterion: 'Tema principal do histórico comercial, sem representar interesse atual ou matrícula. Temas secundários preservados em RH_HISTORICO_TEMAS. Nenhum campo de consentimento ou bloqueio é alterado pelo CSV.' };
writeFileSync(`${output}manifesto.json`, JSON.stringify(manifest,null,2)+'\n', { mode: 0o600 });
console.log(JSON.stringify({output, contacts:contacts.length, segments:manifest.segments.length, total:manifest.segments.reduce((a,s)=>a+s.count,0)}));
