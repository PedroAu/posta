import test from "node:test";
import assert from "node:assert/strict";
import { parseContactCsv } from "../server/contact-import.mjs";

test("CSV accepts common Portuguese and exported headers with semicolon and BOM", () => {
  const rows = parseContactCsv(
    '\uFEFFNome completo;E-mail;Categoria;Telefone\r\n"Ana, Silva";ana@example.com;Alunos;123\r\n',
  );
  assert.deepEqual(rows, [
    { name: "Ana, Silva", email: "ana@example.com", tag: "Alunos", line: 2 },
  ]);
  assert.equal(
    parseContactCsv(
      "First Name\tLast Name\tEmail Address\nAna\tSilva\tana@example.com",
    )[0].name,
    "Ana Silva",
  );
});

test("CSV reports missing/ambiguous headers and empty files before importing", () => {
  for (const csv of [
    "Cliente,Contato\nAna,ana@example.com",
    "nome,email,e-mail\nAna,ana@example.com,other@example.com",
    "nome,email\n",
  ])
    assert.throws(
      () => parseContactCsv(csv),
      (error) => error.status === 400,
    );
});

test("CSV distinguishes separators inside quotes and reports physical line numbers", () => {
  const rows = parseContactCsv(
    'Nome,E-mail,"Nota; extra"\n"Ana\nSilva",ana@example.com,ok\nNome,broken,ok',
  );
  assert.deepEqual(
    rows.map((row) => row.line),
    [3, 4],
  );
  assert.equal(rows[0].name, "Ana\nSilva");
});
