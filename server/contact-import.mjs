import { parse } from "csv-parse/sync";

const aliases = {
  nome: "name",
  name: "name",
  nomecompleto: "name",
  fullname: "name",
  primeironome: "firstName",
  firstname: "firstName",
  sobrenome: "lastName",
  lastname: "lastName",
  email: "email",
  emailaddress: "email",
  enderecodeemail: "email",
  enderecoemail: "email",
  correioeletronico: "email",
  tag: "tag",
  tags: "tag",
  grupo: "tag",
  segmento: "tag",
  categoria: "tag",
};

export function parseContactCsv(csv) {
  // Count separators outside quoted header fields, including a UTF-8 BOM.
  const header = csv.replace(/^\uFEFF/, "").split(/\r?\n/, 1)[0];
  const counts = { ",": 0, ";": 0, "\t": 0 };
  let quoted = false;
  for (let i = 0; i < header.length; i++) {
    if (header[i] === '"') {
      if (quoted && header[i + 1] === '"') i++;
      else quoted = !quoted;
    } else if (!quoted && header[i] in counts) counts[header[i]]++;
  }
  const delimiter = Object.keys(counts).sort(
    (a, b) => counts[b] - counts[a],
  )[0];
  let columns;
  const rows = parse(csv, {
    columns: (headers) => {
      columns = headers.map((value) => {
        const normalized = value
          .trim()
          .toLowerCase()
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .replace(/[^a-z0-9]/g, "");
        return aliases[normalized] || false;
      });
      for (const key of ["name", "firstName", "lastName", "email", "tag"]) {
        if (columns.filter((column) => column === key).length > 1)
          throw Object.assign(
            new Error(
              "Há colunas repetidas para nome, email ou tag. Mantenha uma coluna por campo.",
            ),
            { status: 400 },
          );
      }
      if (
        !columns.includes("email") ||
        (!columns.includes("name") && !columns.includes("firstName"))
      )
        throw Object.assign(
          new Error(
            "Não encontrei as colunas de nome e email. Use Nome (ou Nome completo) e Email (ou E-mail). A coluna Tag é opcional.",
          ),
          { status: 400 },
        );
      return columns;
    },
    skip_empty_lines: true,
    bom: true,
    delimiter,
    trim: true,
    info: true,
  });
  if (!rows.length)
    throw Object.assign(
      new Error(
        "O arquivo não contém contatos. Inclua as linhas abaixo do cabeçalho.",
      ),
      { status: 400 },
    );
  return rows.map(({ record, info }) => ({
    ...record,
    name:
      record.name ||
      [record.firstName, record.lastName].filter(Boolean).join(" "),
    line: info.lines,
  }));
}
