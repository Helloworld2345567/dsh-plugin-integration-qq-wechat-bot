import {z} from 'zod';
import type {TokenUsage} from './usage.js';

const currency=z.string().regex(/^[A-Z]{3}$/);
const amount=z.number().nonnegative().max(Number.MAX_SAFE_INTEGER);
const timestamp=z.union([z.number().int().nonnegative(),z.iso.datetime({offset:true}).transform(value=>Date.parse(value))]);
const rateSchema=z.object({
  provider:z.string().min(1).max(200),model:z.string().min(1).max(200),
  currency,input:amount,read:amount,write:amount.optional(),output:amount,
  from:timestamp.default(0),to:timestamp.optional(),
  peakMultiplier:amount.positive().optional(),holidays:z.array(z.iso.date()).default([]),
}).strict().refine(row=>row.to===undefined || row.to>row.from);
const alertSchema=z.object({
  calls:z.number().int().positive().default(12),tokens:z.number().int().positive().default(100_000),
  cost:z.record(currency,amount.positive()).default({}),
}).strict();

export type TokenPrice=Pick<z.infer<typeof rateSchema>,'currency'|'input'|'read'|'write'|'output'>;
export type TaskThresholds=z.infer<typeof alertSchema>;
export type UsagePolicyIssue='rates'|'alerts';
export interface UsagePolicy {
  configured:boolean;
  issues:UsagePolicyIssue[];
  alerts:TaskThresholds;
  price(provider:string,model:string,at:number):TokenPrice|undefined;
}

/** Prices are operator supplied per million tokens. IDs alone cannot prove the billing account or currency. */
export function readUsagePolicy(env:NodeJS.ProcessEnv=process.env):UsagePolicy {
  const issues:UsagePolicyIssue[]=[];
  const byRoute=new Map<string,z.infer<typeof rateSchema>[]>();
  const route=(provider:string,model:string)=>JSON.stringify([provider,model]);
  try{
    const rows=z.array(rateSchema).parse(JSON.parse(env.BOT_TOKEN_RATES_JSON?.trim()||'[]'));
    for(const row of rows.sort((a,b)=>a.from-b.from)){
      const key=route(row.provider,row.model),versions=byRoute.get(key)??[],previous=versions.at(-1);
      if(previous && (previous.from===row.from || (previous.to!==undefined && previous.to>row.from)))throw Error('AMBIGUOUS_RATE');
      versions.push(row);
      byRoute.set(key,versions);
    }
  }catch{byRoute.clear();issues.push('rates');}
  let alerts=alertSchema.parse({});
  try{alerts=alertSchema.parse(JSON.parse(env.BOT_TASK_ALERTS_JSON?.trim()||'{}'));}
  catch{issues.push('alerts');}
  return {
    configured:byRoute.size>0,issues,alerts,
    price(provider,model,at){
      if(!Number.isSafeInteger(at)||at<0||at>8.64e15-28_800_000||provider==='unknown'||model==='unknown')return;
      const row=byRoute.get(route(provider,model))?.findLast(rate=>rate.from<=at);
      if(!row || (row.to!==undefined&&at>=row.to))return;
      let factor=1;
      if(row.peakMultiplier!==undefined){
        // https://api-docs.deepseek.com/zh-cn/quick_start/pricing/ — apply only on explicit opt-in.
        const local=new Date(at+28_800_000),day=local.getUTCDay(),hour=local.getUTCHours();
        if(day>=1&&day<=5&&((hour>=9&&hour<12)||(hour>=14&&hour<18))
          &&!row.holidays.includes(local.toISOString().slice(0,10)))factor=row.peakMultiplier;
      }
      return {currency:row.currency,input:row.input*factor,read:row.read*factor,output:row.output*factor,
        ...row.write===undefined?{}:{write:row.write*factor}};
    },
  };
}

/** Return no estimate for unknown counters that could change the bill. */
export function estimateCost(usage:TokenUsage|undefined,price:TokenPrice|undefined):number|undefined {
  if(!usage||!price)return;
  const {inputTokens:input,outputTokens:output,cacheReadTokens:read,cacheWriteTokens:write,totalTokens:total}=usage;
  if(total!==undefined && input+output+(read??0)+(write??0)!==total)return;
  if(input>0 && read===undefined && price.read!==price.input)return;
  if(total===undefined && (write===undefined || read===undefined))return;
  if(write && price.write===undefined)return;
  return (input*price.input+output*price.output+(read??0)*price.read+(write??0)*(price.write??0))/1_000_000;
}
