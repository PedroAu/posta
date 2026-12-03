// Pure catalogue comparison shared by the offline compiler and runtime replay.
// No migration object/preflight chain is imported into the coordinator.
export function mainCheckpointMigrationCatalogue(db) {
 const decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
 const read=(type,bytes)=>{if(type!=='text'||!(bytes instanceof Uint8Array)||bytes.includes(0))throw new Error('Migration catalogue unavailable.');const value=decoder.decode(bytes);if(value.includes('\uFEFF'))throw new Error('Migration catalogue unavailable.');return value;};
 const tokens=sql=>{
  // biome-ignore lint/complexity/useRegexLiterals: Quoted source keeps SQL delimiters unambiguous to the unchanged restricted-release lexer.
  const result=[],matcher=new RegExp("\\s+|'(?:''|[^'])*'|\"(?:\"\"|[^\"])*\"|`(?:``|[^`])*`|\\[[^\\]]*\\]|[A-Za-z_][A-Za-z_0-9$]*|\\d+(?:\\.\\d+)?|(?:<=|>=|!=|<>|==|\\|\\||->>|->)|[(),.;=+*/%<>!-]","gy");
  let offset=0;while(offset<sql.length){matcher.lastIndex=offset;const match=matcher.exec(sql);if(!match)throw new Error('Migration catalogue unavailable.');offset=matcher.lastIndex;if(!/^\s+$/.test(match[0]))result.push(/^[A-Za-z_]/.test(match[0])?match[0].toUpperCase():match[0]);}if(result.at(-1)===';')result.pop();return result;
 };
 return db.prepare('SELECT typeof(type) tt,CAST(type AS BLOB) tv,typeof(name) nt,CAST(name AS BLOB) nv,typeof(tbl_name) bt,CAST(tbl_name AS BLOB) bv,typeof(sql) st,CAST(sql AS BLOB) sv FROM main.sqlite_schema').all().map(row=>{
  const type=read(row.tt,row.tv),name=read(row.nt,row.nv),table=read(row.bt,row.bv);
  return {type,name,table,sql:row.st==='null'&&type==='index'&&name.startsWith('sqlite_autoindex_')?null:tokens(read(row.st,row.sv))};
 }).filter(row=>row.name!=='schema_migrations'&&row.table!=='schema_migrations').sort((a,b)=>a.type<b.type?-1:a.type>b.type?1:a.name<b.name?-1:a.name>b.name?1:0);
}
