// Explicit network-none fixture. SDK endpoints are patched only in a copied
// administrative bundle; this server exposes read-only calls over LIVE shared
// synthetic state, not a saved finalization response.
import {createServer} from 'node:http';
import {DescribeTableCommand,TransactGetItemsCommand} from '@aws-sdk/client-dynamodb';
export async function createCheckpointAdministrativeAwsHttpFixture(authority,client){
 if(process.env.POSTA_SYSTEMD_CHECKPOINT_V3_FIXTURE!=='1'||process.env.POSTA_FIXTURE_NETWORK_NONE!=='1'||process.geteuid()!==0)throw Error('fixture unavailable');
 const calls={sts:0,describe:0,get:0};const servers=[];const table=authority.identity.table;
 const serve=async(port,kind)=>{
  const server=createServer(async(req,res)=>{try{
   if(req.method!=='POST'||req.url!=='/')throw Error('fixed request required');
   let size=0;const chunks=[];for await(const chunk of req){size+=chunk.length;if(size>65536)throw Error('large fixture request');chunks.push(chunk);}
   const raw=Buffer.concat(chunks).toString('utf8');let output,type;
   if(kind==='sts'){
    const input=new URLSearchParams(raw);if(input.get('Action')!=='GetCallerIdentity'||[...input.keys()].some(key=>!['Action','Version'].includes(key)))throw Error('fixed STS action required');
    calls.sts++;const role=process.env.POSTA_SYSTEMD_CHECKPOINT_REFUSE_AUTHORITY==='1'?'wrong-admin':'posta-admin';type='text/xml';output=`<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><GetCallerIdentityResult><Arn>arn:aws:sts::${table.account}:assumed-role/${role}/selection</Arn><UserId>FIXTURE:selection</UserId><Account>${table.account}</Account></GetCallerIdentityResult><ResponseMetadata><RequestId>fixture-sts</RequestId></ResponseMetadata></GetCallerIdentityResponse>`;
   }else{
    const input=JSON.parse(raw),target=req.headers['x-amz-target'];let command;
    if(target==='DynamoDB_20120810.DescribeTable'&&Object.keys(input).join(',')==='TableName'&&input.TableName===table.tableName){command=new DescribeTableCommand(input);calls.describe++;}
    else if(target==='DynamoDB_20120810.TransactGetItems'&&Object.keys(input).join(',')==='TransactItems'&&input.TransactItems.length===6&&input.TransactItems.every(item=>Object.keys(item).join(',')==='Get'&&item.Get.TableName===table.tableName)){command=new TransactGetItemsCommand(input);calls.get++;}
    else throw Error('fixed read action required');
    const result=await client.send(command);const {$metadata,...body}=result;if($metadata.httpStatusCode!==200)throw Error('fixture read failed');
    type='application/x-amz-json-1.0';output=JSON.stringify(body);
   }
   res.writeHead(200,{'content-type':type,'content-length':Buffer.byteLength(output),'x-amzn-requestid':'fixture-only'});res.end(output);
  }catch{res.writeHead(400);res.end('{}');}});
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve);});servers.push(server);
 };
 try{await serve(4055,'dynamo');await serve(4056,'sts');}catch(error){for(const s of servers)s.close();throw error;}
 return {status:()=>({...calls}),async close(){for(const s of servers){s.closeAllConnections();await new Promise(resolve=>s.close(resolve));}}};
}
