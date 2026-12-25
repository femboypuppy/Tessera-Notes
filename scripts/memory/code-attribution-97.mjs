/** Diagnostic-only bounded ownership via V8 snapshot's closure/shared and code internal edges. */
import { readFileSync } from 'node:fs';
import { SourceMap } from 'node:module';
import path from 'node:path';

const OWNED = new Set(['shared','code','feedback_cell','feedback_vector','function_data','trusted_function_data','untrusted_function_data','instruction_stream','interpreter_data','bytecode_array','bytecode_offset_table','deoptimization_data','source_position_table','name_or_scope_info','raw_outer_scope_info_or_feedback_metadata','value']);
const clean = value => String(value ?? '').replace(/[^A-Za-z0-9_$.@/+():<> -]/g, '?').slice(0, 160);
function add(map, key, size) {
  const row = map[key] ??= { count: 0, bytes: 0 };
  row.count++; row.bytes += size;
}

export function attributeCode(s, appUrl, distRoot = path.resolve('apps/web/dist'), scriptUrls = new Map()) {
  const m = s.snapshot.meta, nf = m.node_fields, ef = m.edge_fields, lf = m.location_fields;
  const ni = k => nf.indexOf(k), ei = k => ef.indexOf(k), li = k => lf.indexOf(k);
  for (const k of ['type','name','id','self_size','edge_count']) if (ni(k)<0) throw new Error('Missing node field '+k);
  for (const k of ['type','name_or_index','to_node']) if (ei(k)<0) throw new Error('Missing edge field '+k);
  const N=nf.length, E=ef.length, typeAt=i=>m.node_types[ni('type')][s.nodes[i+ni('type')]], nameAt=i=>s.strings[s.nodes[i+ni('name')]]??'', sizeAt=i=>s.nodes[i+ni('self_size')];
  const offsets = new Uint32Array(s.nodes.length/N+1); let edgeOffset=0;
  for(let i=0;i<s.nodes.length;i+=N){offsets[i/N]=edgeOffset;edgeOffset+=s.nodes[i+ni('edge_count')]*E;}
  offsets[offsets.length-1]=edgeOffset;
  const internal = i=>{const out=[]; for(let e=offsets[i/N];e<offsets[i/N+1];e+=E) if(m.edge_types[ei('type')][s.edges[e+ei('type')]]==='internal') out.push([s.strings[s.edges[e+ei('name_or_index')]],s.edges[e+ei('to_node')]]); return out;};
  const locations=new Map();
  if(Array.isArray(s.locations)&&lf?.length&&['object_index','line','column'].every(k=>li(k)>=0)) for(let i=0;i<s.locations.length;i+=lf.length) locations.set(s.locations[i+li('object_index')],{line:s.locations[i+li('line')],column:s.locations[i+li('column')],scriptId:li('script_id')>=0?s.locations[i+li('script_id')]:null});
  const maps=new Map();
  const appOrigin=new URL(appUrl).origin;
  function source(script, loc) {
    let url; try {url=new URL(script,appUrl);} catch {return null;}
    if(url.origin!==appOrigin||!url.pathname.startsWith('/assets/')||!url.pathname.endsWith('.js'))return null;
    const chunk=path.posix.basename(url.pathname);let module=chunk;
    if(loc) {
      if(!maps.has(chunk)){try{maps.set(chunk,new SourceMap(JSON.parse(readFileSync(path.join(distRoot,'assets',chunk+'.map'),'utf8'))));}catch{maps.set(chunk,null);}}
      try{const entry=maps.get(chunk)?.findEntry(loc.line,loc.column);if(entry?.originalSource)module=entry.originalSource.replace(/^.*?\/node_modules\//,'node_modules/').replace(/^.*?\/(packages|apps)\//,'$1/');}catch{/* fallback chunk */}
    }
    return {module:clean(module),chunk:clean(chunk),line:loc?.line??null,column:loc?.column??null};
  }
  // SharedFunctionInfo identifies script through `script`; closures supply source locations.
  const shared = new Map(), closureSeeds=[];
  const debug={locationCount:locations.size,closureCount:0,closureWithShared:0,closureWithScriptEdge:0,closureWithLocation:0,closureWithMappedScriptId:0,debuggerScripts:scriptUrls.size,appDebuggerScripts:[...scriptUrls.values()].filter(url=>source(url,null)).length};
  function scriptSource(scriptIndex,loc) {
    const mapped=loc?.scriptId==null?null:scriptUrls.get(String(loc.scriptId));
    const direct=mapped&&source(mapped,loc); if(direct)return direct;
    if(scriptIndex===undefined)return null;
    const named=source(nameAt(scriptIndex),loc);if(named)return named;
    for(const [k,to] of internal(scriptIndex))if(['name','source_url','sourceURL'].includes(k)) {const value=source(nameAt(to),loc);if(value)return value;}
    return null;
  }
  for(let i=0;i<s.nodes.length;i+=N) if(typeAt(i)==='closure') {
    debug.closureCount++;const edges=internal(i), sf=edges.find(([k])=>k==='shared')?.[1];
    if(sf===undefined||typeAt(sf)!=='code')continue;
    debug.closureWithShared++;const script=internal(sf).find(([k])=>k==='script')?.[1];if(script!==undefined)debug.closureWithScriptEdge++;
    const loc=locations.get(i);if(loc)debug.closureWithLocation++;if(loc&&scriptUrls.has(String(loc.scriptId)))debug.closureWithMappedScriptId++;
    const src=scriptSource(script,loc); if(!src)continue;
    const info={...src,fn:clean(nameAt(i)||nameAt(sf)||'(anonymous)')};
    const key=info.module+'|'+info.chunk+'|'+(info.line??'?')+':'+(info.column??'?')+'|'+info.fn;
    const seeds=shared.get(sf)??new Map();seeds.set(key,info);shared.set(sf,seeds);
    closureSeeds.push({edges, key, info});
  }
  // Include retained shared function infos without live closures, at bundle granularity only.
  for(let i=0;i<s.nodes.length;i+=N) if(typeAt(i)==='code'&&!shared.has(i)){
    const script=internal(i).find(([k])=>k==='script')?.[1];if(script===undefined)continue;
    const src=scriptSource(script,null); if(!src)continue;
    const info={...src,fn:clean(nameAt(i)||'(anonymous)')};const key=info.module+'|'+info.chunk+'|?:?|'+info.fn;shared.set(i,new Map([[key,info]]));
  }
  const owners=new Map(); const labels=new Map();
  function walk(start,key,info) {
    const queue=[start],seen=new Set();labels.set(key,info);
    while(queue.length){const i=queue.pop();if(seen.has(i)||typeAt(i)!=='code')continue;seen.add(i);
      const set=owners.get(i)??new Set();if(set.has(key))continue;set.add(key);owners.set(i,set);
      for(const [k,to] of internal(i)) if(OWNED.has(k)&&typeAt(to)==='code')queue.push(to);
    }
  }
  for(const [sf,srcs] of shared)for(const [key,info] of srcs)walk(sf,key,info);
  for(const {edges,key,info} of closureSeeds)for(const [k,to] of edges)if(['code','feedback_cell','feedback_vector'].includes(k))walk(to,key,info);
  const byModule=Object.create(null),byFunction=Object.create(null),byClass=Object.create(null),ids=new Map();let total=0,attributed=0;
  for(let i=0;i<s.nodes.length;i+=N)if(typeAt(i)==='code'){
    const bytes=sizeAt(i), name=nameAt(i),set=owners.get(i),infos=[...(set??[])].map(k=>labels.get(k));total+=bytes;
    const cat=internal(i).some(([k])=>k==='script')?'SharedFunctionInfo':/instruction stream/i.test(name)?'InstructionStream':/BytecodeArray/i.test(name)?'BytecodeArray':/FeedbackVector/i.test(name)?'FeedbackVector':/^\(code/.test(name)?'Code':/ScopeInfo/.test(name)?'ScopeInfo':/Feedback/.test(name)?'Feedback other':'other code';add(byClass,cat,bytes);
    let module='(unattributed code)';if(infos.length){attributed+=bytes;const modules=new Set(infos.map(x=>x.module));module=modules.size===1?[...modules][0]:'(shared across modules)';}
    add(byModule,module,bytes);if(set?.size===1)add(byFunction,[...set][0],bytes);
    ids.set(s.nodes[i+ni('id')],{bytes,module,cat});
  }
  return {total,attributed,closureSeeds:closureSeeds.length,sharedInfos:shared.size,byModule,byFunction,byClass,ids,debug};
}
export function compareCode(a,b){
  function delta(x,y){return [...new Set([...Object.keys(x),...Object.keys(y)])].map(key=>({key,bytes:(y[key]?.bytes??0)-(x[key]?.bytes??0),count:(y[key]?.count??0)-(x[key]?.count??0)})).sort((a,b)=>Math.abs(b.bytes)-Math.abs(a.bytes));}
  let added=0,removed=0,existingDelta=0;for(const [id,x] of b.ids){const prev=a.ids.get(id);if(prev)existingDelta+=x.bytes-prev.bytes;else added+=x.bytes;}for(const [id,x]of a.ids)if(!b.ids.has(id))removed+=x.bytes;
  return {totalDelta:b.total-a.total,attributedDelta:b.attributed-a.attributed,addedCodeBytes:added,removedCodeBytes:removed,existingCodeSizeDelta:existingDelta,byModule:delta(a.byModule,b.byModule).slice(0,35),byFunction:delta(a.byFunction,b.byFunction).slice(0,35),byClass:delta(a.byClass,b.byClass)};
}
