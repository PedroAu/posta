// Explicit compatibility window; adding migration records never runs DDL.
// Existing catalogues retain their behavior until a separately authorized copy
// migration. V2 publication additionally requires its own authenticated schema.
export function supportedApplicationSchema(status) {
  if(status?.databaseValid!==true || !Array.isArray(status?.migrations?.pending))return false;
  const pending={ '0010':['0011','0012','0013','0014'], '0011':['0012','0013','0014'], '0012':['0013','0014'], '0013':['0014'], '0014':[] }[status.schemaVersion];
  return !!pending && JSON.stringify(status.migrations.pending)===JSON.stringify(pending);
}
