// Synthetic test-only AF_UNIX socketpair transport. The socket is inherited as
// FD7 by each isolated process; production loader/peer identity is not tested.
import {closeSync,readSync,writeSync,fstatSync} from 'node:fs';
import {createOperationalDomainChannelFixture,encodeOperationalDomainFrame,decodeOperationalDomainFrame} from '../../server/intake/operational-domain-channel.mjs';
const delay=()=>new Promise(resolve=>setTimeout(resolve,2));
export function separatedFd7(role){
 if(process.platform!=='linux'||process.env.NODE_ENV!=='test'||process.env.POSTA_TEST_SLICE!=='1'||process.env.AWS_LAMBDA_FUNCTION_NAME!==undefined||!fstatSync(7).isSocket())throw Error('fixture unavailable');
 let closed=false;
 const close=()=>{if(!closed){closed=true;closeSync(7);}};
 const channel=createOperationalDomainChannelFixture({role,close,
  async read(maximum,idle=false){let bytes=Buffer.alloc(0),deadline=idle?Infinity:performance.now()+35000;
   while(!closed&&performance.now()<deadline){try{const chunk=Buffer.alloc(maximum+1),n=readSync(7,chunk,0,chunk.length,null);if(n<=0)throw Error('socket closed');if(!bytes.length)deadline=performance.now()+35000;bytes=Buffer.concat([bytes,chunk.subarray(0,n)]);if(bytes.length>maximum)throw Error('frame too large');const end=bytes.indexOf(10);if(end!==-1){if(end!==bytes.length-1)throw Error('invalid frame');return decodeOperationalDomainFrame(bytes,maximum);}}catch(e){if(!['EAGAIN','EWOULDBLOCK'].includes(e.code))throw e;}await delay();}throw Error('socket unavailable');},
  async write(value,maximum){const bytes=encodeOperationalDomainFrame(value,maximum),deadline=performance.now()+5000;let offset=0;
   while(!closed&&offset<bytes.length&&performance.now()<deadline){try{const n=writeSync(7,bytes,offset,bytes.length-offset);if(n<=0)throw Error('socket closed');offset+=n;}catch(e){if(!['EAGAIN','EWOULDBLOCK'].includes(e.code))throw e;}if(offset<bytes.length)await delay();}bytes.fill(0);if(closed||offset<bytes.length)throw Error('socket unavailable');}
 });
 return {channel,close};
}
