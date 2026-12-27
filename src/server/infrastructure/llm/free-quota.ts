// Account-specific ceilings. The provider remains authoritative across processes.
export type Limits = { rpm:number; rpd:number; tpm:number; tpd?:number };
const groq:Limits={rpm:10,rpd:100,tpm:8000,tpd:200000};
const lite:Limits={rpm:15,rpd:500,tpm:250000};
const limits=new Map<string,Limits>([
  ["groq/openai/gpt-oss-120b",groq],
  ["groq/openai/gpt-oss-20b",groq],
  ["groq/qwen/qwen3.8-27b",groq],
  ["gemini/gemini-3.5-flash-lite",lite],
  ["gemini/gemini-3.1-flash-lite",lite],
  ["gemini/gemini-2.5-flash-lite",{rpm:10,rpd:20,tpm:250000}],
  ["gemini/gemini-3.8-flash",{rpm:5,rpd:20,tpm:250000}],
  ["gemini/gemini-3.6-flash",{rpm:5,rpd:20,tpm:250000}]
]);
export function modelLimits(provider:string,model:string):Limits|undefined{
  const cap=limits.get(provider+"/"+model);
  return cap?{...cap}:undefined;
}
export function confirmedFreeModel(provider:string,model:string){
  return process.env[provider.toUpperCase()+"_FREE_TIER"]?.trim()==="true" &&
    limits.has(provider+"/"+model);
}

type Entry={at:number;tokens:number};
const total=(rows:Entry[])=>rows.reduce((sum,item)=>sum+item.tokens,0);
export class FreeQuota {
  private buckets=new Map<string,{entries:Entry[];until:number}>();
  private usage(id:string,now:number){
    const bucket=this.buckets.get(id)??{entries:[],until:0};
    bucket.entries=bucket.entries.filter(item=>item.at>now-86400000);
    const minute=bucket.entries.filter(item=>item.at>now-60000);
    return {bucket,requestsMinute:minute.length,requestsDay:bucket.entries.length,
      tokensMinute:total(minute),tokensDay:total(bucket.entries)};
  }
  // Reserve before awaiting fetch, so concurrent calls see each other.
  reserve(id:string,tokens:number,now=Date.now()){
    const cap=limits.get(id);
    if(!cap) return;
    const u=this.usage(id,now);
    if(u.bucket.until>now || u.requestsMinute>=cap.rpm || u.requestsDay>=cap.rpd ||
       u.tokensMinute+tokens>cap.tpm || u.tokensDay+tokens>(cap.tpd??Infinity)) return;
    const entry={at:now,tokens};
    u.bucket.entries.push(entry);
    this.buckets.set(id,u.bucket);
    return {
      settle(actual?:number){if(actual!==undefined && actual>0) entry.tokens=actual;},
      throttle(retry:string|null){
        const seconds=Number(retry);
        const delay=seconds>0?seconds*1000:Date.parse(retry??"")-Date.now();
        u.bucket.until=Math.max(u.bucket.until,Date.now()+(delay>0?delay:60000));
      }
    };
  }
  status(){
    return [...this.buckets.keys()].map(id=>{
      const {bucket,...usage}=this.usage(id,Date.now());
      return {id,limits:limits.get(id),...usage,retryAfterMs:Math.max(0,bucket.until-Date.now())};
    });
  }
}
