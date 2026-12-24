import type {StatsResult} from '../core/client-contracts.js';
import {botStatus} from './ui.js';
import {errorText,uiError,renderText,type Translate} from './locale.js';

type Api=(action:string,input?:unknown,signal?:AbortSignal)=>Promise<any>;


export function StatisticsPanel({React,api,bots,t,compact=false,locale='zh'}:{React:any;api:Api;bots:any[];t:Translate;onError?:(message:string)=>void;compact?:boolean;locale?:'zh'|'en'}){
  const h=React.createElement;
  const number=(n:number|undefined)=>new Intl.NumberFormat(locale).format(n??0);
  const time=(n:number|undefined)=>n?new Intl.DateTimeFormat(locale,{timeZone:'Asia/Shanghai',dateStyle:'short',timeStyle:'medium'}).format(n):t('unknown');
  const kindNames:Record<string,string>={agent:t('mainSession'),subagent:t('subagent'),compaction:t('compaction'),media:t('media'),progress:t('progress'),'session-title':t('titleUsage')};
  const [range,setRange]=React.useState('today');const [botId,setBot]=React.useState('');
  const [model,setModel]=React.useState('');const [kind,setKind]=React.useState('');const [from,setFrom]=React.useState('');const [to,setTo]=React.useState('');
  const [data,setData]:[StatsResult|null,(value:StatsResult|null)=>void]=React.useState(null);
  const [error,setError]=React.useState('');
  const [taskOffset,setTaskOffset]=React.useState(0),[alertsOnly,setAlertsOnly]=React.useState(false);
  const taskLimit=10;
  const filterKey=JSON.stringify([range,botId,model,kind,from,to,compact]);
  const previousFilter=React.useRef(filterKey);
  const formatRate=(rate:number|null)=>rate===null?t('unknown'):new Intl.NumberFormat(locale,{style:'percent',maximumFractionDigits:2}).format(rate);
  const amounts=(costs:Record<string,number>)=>Object.entries(costs).map(([currency,cost])=>
    `${currency} ${new Intl.NumberFormat(locale,{maximumSignificantDigits:6}).format(cost)}`).join(' + ')||t('unknown');
  const costFor=(item:StatsResult['models'][number]|StatsResult['tasks'][number])=>
    item.unknownCostCalls&&item.unknownCostCalls<item.calls?t('reportedUnknown',{value:amounts(item.estimatedCost),unknown:item.unknownCostCalls}):amounts(item.estimatedCost);
  const origins={chat:t('usageChat'),direct:t('usageDirect'),command:t('usageCommand'),scheduled:t('usageScheduled'),proactive:t('usageProactive')};
  const reasons={calls:t('calls'),tokens:'Token',cost:t('usageAlertCost')};

  React.useEffect(()=>{
    const controller=new AbortController();let running=false;
    if(previousFilter.current!==filterKey){
      previousFilter.current=filterKey;
      setData(null);
      if(taskOffset!==0){setTaskOffset(0);return;}
    }
    setError('');
    const refresh=async()=>{if(running||!compact&&range==='custom'&&(!from||!to))return;running=true;try{if(!compact&&range==='custom'&&from>to)throw uiError('dateOrderInvalid',t);const result=await api('stats.query',compact?{range:'today',groups:false,taskLimit:1}:{range,taskOffset,taskLimit,alertsOnly,...(botId?{botId}:{}),...(model?{model}:{}),...(kind?{kind}:{}),...(range==='custom'?{from,to}:{})},controller.signal);if(!controller.signal.aborted){
        if(!compact&&taskOffset>0&&!result.tasks.length)setTaskOffset(0);
        setData(result);setError('');
      }}catch(e){if(!controller.signal.aborted)setError(errorText(e));}finally{running=false;}};
    void refresh();const timer=setInterval(()=>void refresh(),4000);return()=>{controller.abort();clearInterval(timer);};
  },[filterKey,taskOffset,alertsOnly]);
  const select=(label:string,value:string,change:(v:string)=>void,items:Array<[string,string]>)=>h('label',null,label,h('select',{value,onChange:(e:any)=>change(e.target.value)},...items.map(([id,text])=>h('option',{key:id,value:id},text))));
  const table=(heads:string[],rows:any[][],empty=t('empty'))=>h('div',{className:'stats-table-wrap'},h('table',{className:'stats-table'},h('thead',null,h('tr',null,...heads.map(x=>h('th',{key:x,scope:'col'},x)))),h('tbody',null,...(rows.length?rows.map((cells,i)=>h('tr',{key:i},...cells.map((cell,j)=>h('td',{key:j},cell)))):[h('tr',{key:'empty'},h('td',{colSpan:heads.length,className:'muted'},empty))]))));
  const card=(label:string,value:string,detail:string)=>h('section',{className:'stats-card',key:label},h('small',null,label),h('strong',null,value),h('small',null,detail));
  const reported=(value:number,unknown:number)=>unknown?t('reportedUnknown',{value:number(value),unknown:number(unknown)}):number(value);
  const s=data?.summary;const max=Math.max(1,...(data?.trend??[]).map(row=>row.knownTokens));
  const limits=data?.pricing.alerts,taskRows=(alertsOnly?data?.alertCount:data?.taskCount)??0;
  if(compact)return h('div',null,error?h('p',{className:'error',role:'alert'},renderText(error,t,locale)):null,!s?h('p',{className:'muted',role:'status'},t('loading')):h('div',{className:'row spread',style:{marginTop:16}},h('span',null,`${t('received')} `,h('strong',null,number(s.received))),h('span',null,`${t('sent')} `,h('strong',null,number(s.sent))),h('span',null,'Token ',h('strong',null,number(s.knownTokens))),h('span',null,t('hitRate'),' ',h('strong',null,formatRate(s.cacheHitRate))),
    h('span',null,t('estimatedCost'),' ',h('strong',null,amounts(s.estimatedCost)),s.unknownCostCalls?' · '+t('unpricedCalls',{count:s.unknownCostCalls}):''),
    data?.alertCount?h('span',{role:'status'},t('usageAlerts',{count:data.alertCount})):null,
    h('small',{className:'full'},t('todayUnknown',{count:number(s.unknownUsageCalls)}))));
  return h('section',{'aria-label':t('stats')},
    error?h('p',{className:'error',role:'alert'},renderText(error,t,locale)):null,
    h('div',{className:'fields'},select(t('timeRange'),range,setRange,[['today',t('today')],['7d',t('days7')],['30d',t('days30')],['all',t('all')],['custom',t('custom')]]),select(t('bots'),botId,setBot,[['',t('all')],...bots.map(b=>[b.id,b.name] as [string,string])])),
    h('details',null,h('summary',null,t('filter')),h('div',{className:'fields'},select(t('category'),kind,setKind,[['',t('all')],...Object.entries(kindNames)]),h('label',null,t('model'),h('input',{value:model,onChange:(e:any)=>setModel(e.target.value),placeholder:t('all')})))),
    range==='custom'?h('div',{className:'fields'},h('label',null,t('startDate'),h('input',{type:'date',value:from,onChange:(e:any)=>setFrom(e.target.value)})),h('label',null,t('endDate'),h('input',{type:'date',value:to,onChange:(e:any)=>setTo(e.target.value)}))):null,
    !data?h('p',{role:'status'},range==='custom'?t('chooseDate'):t('loading')):h(React.Fragment,null,
      h('div',{className:'stats-cards'},card(t('received'),number(s!.received),t('deduplicated')),card(t('sent'),number(s!.sent),t('unknownCount',{count:number(s!.unknown)})),card('Token',number(s!.knownTokens),t('unknownCalls',{count:number(s!.unknownUsageCalls)})),
        card(t('hitRate'),formatRate(s!.cacheHitRate),t('measuredCalls',{known:number(s!.cacheMeasuredCalls),total:number(s!.calls)})),
        card(t('estimatedCost'),amounts(s!.estimatedCost),t('measuredCalls',{known:number(s!.calls-s!.unknownCostCalls),total:number(s!.calls)})),
        card(t('usageTasks'),number(data.taskCount),t('usageAlerts',{count:number(data.alertCount)}))),
      data.pricing.issues.includes('rates')?h('p',{role:'alert'},t('ratesInvalid')):!data.pricing.configured?h('p',{className:'muted'},t('ratesMissing')):null,
      data.pricing.issues.includes('alerts')?h('p',{role:'alert'},t('alertsInvalid')):null,
      h('p',{className:'muted'},t('summaryStates',{failed:number(s!.failed),cancelled:number(s!.cancelled),pending:number(s!.pending)})),
      h('section',null,h('h3',null,t('usageTrend')),...data.trend.map(day=>h('div',{key:day.date,className:'stats-trend'},h('span',null,day.date),h('div',{className:'stats-bar-track',role:'img','aria-label':`${day.date} ${number(day.knownTokens)} token`},h('div',{className:'stats-bar',style:{width:`${day.knownTokens/max*100}%`}})),h('span',null,t('trendRow',{tokens:number(day.knownTokens),received:number(day.received),sent:number(day.sent)})))),data.trend.length?null:h('p',{className:'empty'},t('noCalls'))),
      h('details',null,h('summary',null,t('taskBreakdown')),
        h('p',{className:'muted'},t('usageThresholds',{calls:number(limits!.calls),tokens:number(limits!.tokens),
          cost:Object.keys(limits!.cost).length?t('usageCostThreshold',{cost:amounts(limits!.cost)}):''}),' · ',t('unattributedUsage',{count:number(data.unattributedCalls)})),
        h('label',{className:'row'},h('input',{type:'checkbox',checked:alertsOnly,onChange:()=>{setTaskOffset(0);setAlertsOnly(!alertsOnly);}}),t('usageAlertsOnly')),
        table([t('usageTask'),t('bots'),t('category'),t('recent'),t('calls'),'Token',t('hitRate'),t('estimatedCost'),t('usageAlertReason')],
          data.tasks.map(task=>[task.id.slice(0,8),task.botId,origins[task.origin],time(task.lastAt),number(task.calls),reported(task.knownTokens,task.unknownUsageCalls),
            formatRate(task.cacheHitRate),costFor(task),task.alerts.map(reason=>reasons[reason]).join(' / ')||'—'])),
        taskRows>taskLimit?h('div',{className:'row'},
          h('button',{type:'button',className:'quiet',disabled:taskOffset===0,onClick:()=>setTaskOffset(taskOffset-taskLimit)},t('usagePrevious')),
          h('span',null,t('usageTaskPage',{page:taskOffset/taskLimit+1,total:Math.ceil(taskRows/taskLimit)})),
          h('button',{type:'button',className:'quiet',disabled:taskOffset+taskLimit>=taskRows,onClick:()=>setTaskOffset(taskOffset+taskLimit)},t('usageNext'))):null),
      h('details',null,h('summary',null,t('botDetails')),table([t('bots'),t('channel'),t('status'),t('receiveShort'),t('sendShort'),t('unknown'),t('failureCancel'),'Token'],data.bots.map(b=>[b.name,b.channel,botStatus(b.status,t),number(b.received),number(b.sent),number(b.unknown),`${number(b.failed)} / ${number(b.cancelled)}`,number(b.knownTokens)]))),
      h('details',null,h('summary',null,t('modelDetails')),table([t('botModel'),t('category'),t('calls'),t('input'),t('cache'),t('outputTokens'),t('reasoning'),t('hitRate'),t('estimatedCost')],data.models.map(m=>[`${m.botId} · ${m.provider}/${m.model}`,kindNames[m.kind],number(m.calls),number(m.inputTokens),`${reported(m.cacheReadTokens,m.unknownCacheReadCalls)} / ${reported(m.cacheWriteTokens,m.unknownCacheWriteCalls)}`,number(m.outputTokens),reported(m.reasoningTokens,m.unknownReasoningCalls),formatRate(m.cacheHitRate),costFor(m)]))),
      h('details',null,h('summary',null,t('groupDetails')),table([t('bots'),t('group'),t('status'),t('recent')],data.groups.map(g=>[g.botId,g.name?`${g.name} / ${g.groupId}`:g.groupId,({observed:t('observed'),joined:t('joined'),left:t('left')})[g.state],time(g.lastSeenAt)])))
    ));
}
