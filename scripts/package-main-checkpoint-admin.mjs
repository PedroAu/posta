// Non-root candidate build. Installation requires a separate protected digest.
import {build} from 'esbuild';
import {createHash,randomUUID} from 'node:crypto';
import {readFileSync,writeFileSync,mkdirSync,renameSync,rmSync,chmodSync,lstatSync,openSync,fsyncSync,closeSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
const root=resolve(fileURLToPath(new URL('..',import.meta.url))),base='/var/lib/posta-main-checkpoint-admin-build';
const sha=raw=>createHash('sha256').update(raw).digest('hex');
const canonical=value=>Buffer.from(JSON.stringify(Object.fromEntries(Object.keys(value).sort().map(name=>[name,value[name]])))+'\n');
try{
 if(process.platform!=='linux'||process.geteuid()===0||process.argv.length!==2)throw Error();
 const node=readFileSync(base+'/inputs/node'),info=lstatSync(base+'/inputs/node');
 if(!info.isFile()||info.uid!==0||info.nlink!==1||(info.mode&0o7777)!==0o555)throw Error();
 const result=await build({entryPoints:[root+'/scripts/main-checkpoint-administrative-worker.mjs'],bundle:true,platform:'node',target:'node22',format:'esm',write:false,legalComments:'none',minifySyntax:true,banner:{js:"import {createRequire as __postaCreateRequire} from 'node:module';const require=__postaCreateRequire(import.meta.url);"},logLevel:'silent'});
 const files={'node':node,'worker.mjs':result.outputFiles[0].contents,'posta_main_checkpoint_publication.py':readFileSync(root+'/scripts/posta_main_checkpoint_publication.py'),'publish-main-checkpoint-migration.py':readFileSync(root+'/scripts/publish-main-checkpoint-migration.py')};
 const manifest={version:1,protocol:'POSTA_MAIN_CHECKPOINT_ADMIN_RELEASE_V1',nodeSha256:sha(files.node),workerSha256:sha(files['worker.mjs']),publicationSha256:sha(files['posta_main_checkpoint_publication.py']),commandSha256:sha(files['publish-main-checkpoint-migration.py'])};
 files['release.json']=canonical(manifest);
 const temporary=base+'/.candidate-'+randomUUID();mkdirSync(temporary,{mode:0o700});
 try{
  for(const[name,raw]of Object.entries(files)){const path=temporary+'/'+name,mode=['node','publish-main-checkpoint-migration.py'].includes(name)?0o555:0o444;writeFileSync(path,raw,{flag:'wx',mode});chmodSync(path,mode);const fd=openSync(path,'r');try{fsyncSync(fd);}finally{closeSync(fd);}}
  const fd=openSync(temporary,'r');try{fsyncSync(fd);}finally{closeSync(fd);}
  renameSync(temporary,base+'/candidate');
 }catch(error){rmSync(temporary,{recursive:true,force:true});throw error;}
 const fd=openSync(base,'r');try{fsyncSync(fd);}finally{closeSync(fd);}
 process.stdout.write(JSON.stringify({candidateSha256:sha(files['release.json']),installed:false,admission:false,send:false})+'\n');
}catch{process.stderr.write('Checkpoint administrative candidate unavailable.\n');process.exitCode=1;}
