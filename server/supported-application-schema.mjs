// Explicit compatibility window; adding migration records never runs DDL.
// Existing catalogues retain their behavior until a separately authorized copy
// migration. V2 publication additionally requires its own authenticated schema.
export function supportedApplicationSchema(status) {
  if(status?.databaseValid!==true || !Array.isArray(status?.migrations?.pending))return false;
  const pending={ '0010':['0011','0012','0013','0014','0015','0016','0017','0018'], '0011':['0012','0013','0014','0015','0016','0017','0018'], '0012':['0013','0014','0015','0016','0017','0018'], '0013':['0014','0015','0016','0017','0018'], '0014':['0015','0016','0017','0018'], '0015':['0016','0017','0018'], '0016':['0017','0018'], '0017':['0018'], '0018':[] }[status.schemaVersion];
  return !!pending && JSON.stringify(status.migrations.pending)===JSON.stringify(pending);
}
