// Retain only UUIDs. A network/authority uncertainty keeps the same intention;
// the client never retries automatically and never stores campaign content.
const pending = new Map<string, string>();
export function queueOperation(path: string): {id: string; complete(): void} | null {
  if(!/^\/campaigns\/[A-Za-z0-9._:-]{1,128}\/(pause|resume|cancel)$/.test(path))return null;
  const key=`posta.queue.operation.${path}`;
  let id=pending.get(key);
  try{id??=sessionStorage.getItem(key)??undefined;}catch{/* Keep the current page's intention. */}
  if(!id||!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id))id=crypto.randomUUID();
  pending.set(key,id);
  try{sessionStorage.setItem(key,id);}catch{/* No persistent storage is available. */}
  const current=id;
  return {id,complete(){
    if(pending.get(key)===current)pending.delete(key);
    try{if(sessionStorage.getItem(key)===current)sessionStorage.removeItem(key);}catch{/* The page copy was cleared. */}
  }};
}
