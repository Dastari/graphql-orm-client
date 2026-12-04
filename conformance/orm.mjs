import assert from 'node:assert/strict'
import { installRelationBatching } from '../dist/relations.js'
import { readAll } from '../dist/read-all.js'
import { liveSettingCheck } from './live-setting.mjs'
import { doctorChecks } from './doctor.mjs'
import { browserRecovery } from './browser.mjs'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
const execFileAsync=promisify(execFile)
import { createServer } from 'node:http'
import { generateKeyPairSync, createSign } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { WebSocket } from 'ws'
import { createClient as createWs } from 'graphql-ws'
import { buildSchema, execute, parse, print, buildClientSchema, getIntrospectionQuery } from 'graphql'
import { compile, formatPersistedManifest } from '../dist/compiler/index.js'
import { classifyError, classifyMutationResult, createClient, createHttpNetwork, graphqlWsTransport, encodeNodeId, readFragment } from '../dist/index.js'

const scratch = process.env.CONFORMANCE_SCRATCH
const parseSemver = v => v.split(/[.+-]/).slice(0, 3).map(Number)
const semverAtLeast = (actual, target) => { for (let i = 0; i < 3; i++) if (actual[i] !== target[i]) return actual[i] > target[i]; return true }
// The router and ORM versions, from what run.mjs installed and resolved. Compared as [major, minor, patch].
const routerVersion = parseSemver(process.env.ROUTER_VERSION ?? '0.8.1')
const routerAtLeast = (...version) => semverAtLeast(routerVersion, version)
const ormVersion = parseSemver(process.env.GRAPHQL_ORM_VERSION ?? (process.env.GRAPHQL_ORM_TAG ?? '0.90.1').replace(/^graphql-orm-v/, ''))
const ormAtLeast = (...version) => semverAtLeast(ormVersion, version)
const base = Number(process.env.PORT_BASE ?? 42000)
assert(base >= 42000 && base + 4 <= 42099)
const serviceUrl = `http://127.0.0.1:${base+1}`
const routerUrl = `http://127.0.0.1:${base+2}/graphql`
const frontUrl = `http://127.0.0.1:${base+3}`
const children = new Set(), sockets = new Set()
process.on('exit',()=>{for(const p of children)p.kill('SIGKILL')})
for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>process.exit(1))
function listen(server,port) {return new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve)})}
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(label, f, ms = 15000) {
  const end = Date.now()+ms
  while (Date.now()<end) { if (await f()) return; await sleep(25) }
  throw Error(`Timed out: ${label}`)
}
function child(bin, args, env={}) {
  const p = spawn(bin,args,{env:{...process.env,...env},stdio:['ignore','ignore','inherit']}); children.add(p)
  p.on('error', e => { console.error(e); process.exitCode=1 }); p.once('exit',()=>children.delete(p)); return p
}
const { publicKey, privateKey } = generateKeyPairSync('rsa',{modulusLength:2048})
const jwk = {...publicKey.export({format:'jwk'}),kid:'test',use:'sig',alg:'RS256'}
const b64 = x => Buffer.from(JSON.stringify(x)).toString('base64url')
const signToken = (expOffsetSeconds) => {
  const unsigned = `${b64({alg:'RS256',kid:'test'})}.${b64({sub:'conformance',iss:'https://conformance.local',aud:['graphql-router'],exp:Math.floor(Date.now()/1000)+expOffsetSeconds})}`
  return `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(privateKey).toString('base64url')}`
}
const token = signToken(3600)
const headers = {'content-type':'application/json',authorization:`Bearer ${token}`}
const batchRouterReads = []
let revision = 0, originalSdl, originalDescriptor
async function post(query, variables={}, url=routerUrl, allowErrors=false) {
  const result = await (await fetch(url,{method:'POST',headers,body:JSON.stringify({query,variables})})).json()
  if (!allowErrors) assert(!result.errors,JSON.stringify(result))
  return result
}
const front = createServer(async(req,res)=>{
  try {
    if(req.url==='/jwks') { res.setHeader('content-type','application/json'); return res.end(JSON.stringify({keys:[jwk]})) }
    if(req.url==='/batch') {
      let body=''; for await(const chunk of req) body+=chunk
      const request=JSON.parse(body)
      const response=await fetch(routerUrl,{method:'POST',headers,body})
      batchRouterReads.push({name:request.operationName,variables:request.variables})
      res.statusCode=response.status;res.setHeader('content-type','application/json')
      return res.end(await response.text())
    }
    if(req.url==='/page') return res.end('<!doctype html><title>Conformance</title>')
    const sdl = originalSdl + (revision ? `\nextend type Widget { Revision${revision}: String }\n` : '')
    if(req.url==='/sdl') return res.end(sdl)
    if(req.url==='/.well-known/graphql-router') {
      // 0.90.1 catalogue omits ExpectedVersion on managed writes. Keep the fixture's
      // descriptor arguments equal to its SDL (see README); no client workaround.
      const descriptor = structuredClone(originalDescriptor)
      const defs = parse(sdl).definitions
      for (const op of descriptor.operations) {
        const root = {query:'Query', mutation:'Mutation', subscription:'Subscription'}[op.rootType]
        const field = defs.find(d=>d.name?.value===root)?.fields?.find(f=>f.name.value===op.fieldName)
        if(field) op.arguments=field.arguments.map(a=>({name:a.name.value,graphqlType:print(a.type),required:a.type.kind==='NonNullType'&&!a.defaultValue}))
      }
      await writeFile(`${scratch}/descriptor.json`,JSON.stringify(descriptor)); await writeFile(`${scratch}/schema.graphql`,sdl)
      const {stdout:d} = await execFileAsync(process.env.SERVICE_BIN,['--fingerprint',`${scratch}/descriptor.json`,`${scratch}/schema.graphql`])
      res.setHeader('content-type','application/json');return res.end(d)
    }
    res.statusCode=404;res.end()
  } catch(e) { res.statusCode=500;res.end(String(e)) }
})
const remoteUrl=`http://127.0.0.1:${base+4}`
const remoteSdl=`extend schema @link(url: "https://specs.apollo.dev/federation/v2.5", import: ["@key", "@external"])
 type Widget @key(fields: "NodeId") { NodeId: ID! @external RemoteName: String! }
 type Vendor @key(fields: "Id") { Id: String! @external RemoteName: String! }
 type Query { ConformanceRemote: String }`
const remoteSchema=buildSchema(`scalar _Any
 union _Entity = Widget | Vendor
 type Vendor { Id: String! RemoteName: String! }
 type Widget { NodeId: ID! RemoteName: String! }
 type Query { ConformanceRemote: String _entities(representations: [_Any!]!): [_Entity]! }`)
const remote=createServer(async(req,res)=>{
 try {
  if(req.url==='/sdl')return res.end(remoteSdl)
  if(req.url==='/.well-known/graphql-router') {
   const d=structuredClone(originalDescriptor)
   d.subgraph={id:'remote',name:'remote'};d.graphql={http:`${remoteUrl}/graphql`};d.schema={url:`${remoteUrl}/sdl`};d.capabilities.subscriptions=false
   d.operations=[{rootType:'query',fieldName:'ConformanceRemote',arguments:[],authorization:{kind:'public'}}]
   await writeFile(`${scratch}/remote.json`,JSON.stringify(d));await writeFile(`${scratch}/remote.graphql`,remoteSdl)
   const {stdout}=await execFileAsync(process.env.SERVICE_BIN,['--fingerprint',`${scratch}/remote.json`,`${scratch}/remote.graphql`])
   res.setHeader('content-type','application/json');return res.end(stdout)
  }
  let body='';for await(const c of req)body+=c
  const {query,variables}=JSON.parse(body)
  const result=await execute({schema:remoteSchema,document:parse(query),variableValues:variables,rootValue:{_entities:({representations})=>representations.map(r=>({...r,__typename:r.__typename,RemoteName:'Remote'}))}})
  res.setHeader('content-type','application/json');res.end(JSON.stringify(result))
 }catch(e){res.statusCode=500;res.end(String(e))}
})
let router
async function startRouter() {
 router=child(process.env.ROUTER_BIN,['--config',`${scratch}/router.json`])
 await until('router ready',async()=>{if(router.exitCode!==null)throw Error(`Router exited ${router.exitCode}`);try{return !!(await post('{__typename}')).data}catch{return false}})
}
async function stopRouter() { const p=router; await new Promise(r=>{p.once('exit',r);p.kill('SIGKILL')}) }
async function raw(url=routerUrl) {
 const ws=new WebSocket(url.replace('http','ws'),'graphql-transport-ws');sockets.add(ws)
 const frames=[];ws.on('message',d=>frames.push(JSON.parse(d)))
 await new Promise((r,j)=>{ws.once('open',r);ws.once('error',j)})
 ws.send(JSON.stringify({type:'connection_init',payload:{authorization:`Bearer ${token}`}}))
 await until('connection ack',()=>frames.some(x=>x.type==='connection_ack'))
 let n=0
 return {ws,frames,subscribe(query,variables={}){const id=String(++n);ws.send(JSON.stringify({id,type:'subscribe',payload:{query,variables}}));return id}}
}
const stream = (args='',fields='Id Name RecordVersion') => `subscription { WidgetChanged${args} { Action Id Widget { ${fields} } } }`
const failures=[]
let passed=0
function pass(label){passed++;console.log(`PASS ${label}`)}
try {
 await listen(front,base+3)
 await listen(remote,base+4)
 child(process.env.SERVICE_BIN,[],{SERVICE_PORT:String(base+1),SERVICE_DATABASE:`sqlite://${scratch}/service.db?mode=rwc`})
 await until('service ready',async()=>{try{originalSdl=await(await fetch(`${serviceUrl}/sdl`)).text();originalDescriptor=await(await fetch(`${serviceUrl}/.well-known/graphql-router`)).json();return true}catch{return false}})
 // From router 0.11.0 introspection is off by default; the suite and doctor read the schema through it. Older routers refuse the field.
 // From router 0.17.0 refusalOutcome enables extensions.outcome: "refused" on pre-execution failures.
 await writeFile(`${scratch}/router.json`,JSON.stringify({listener:`127.0.0.1:${base+2}`,graphqlPath:'/graphql',...(routerAtLeast(0,11,0)?{introspection:true}:{}),...(routerAtLeast(0,17,0)?{refusalOutcome:true}:{}),nodeLookup:{},authentication:{jwksUrl:`${frontUrl}/jwks`,issuer:'https://conformance.local',audiences:['graphql-router'],allowInsecureLoopbackJwks:true},subscriptions:{maxOperationsPerConnection:32},schemaPollIntervalMs:200,gracefulShutdownTimeoutSeconds:1,subgraphs:[{name:'widgets',graphqlUrl:`${serviceUrl}/graphql`,sdlUrl:`${frontUrl}/sdl`,protocolUrl:`${frontUrl}/.well-known/graphql-router`},{name:'remote',graphqlUrl:`${remoteUrl}/graphql`,sdlUrl:`${remoteUrl}/sdl`,protocolUrl:`${remoteUrl}/.well-known/graphql-router`}]}))
 await startRouter()
 const schema=buildClientSchema((await post(getIntrospectionQuery())).data)
 await writeFile(`${scratch}/introspection.json`,JSON.stringify((await post(getIntrospectionQuery())).data))
 await writeFile(`${scratch}/served.graphql`,originalSdl)
 console.log('Service SDL saved in scratch')
 // R13: 200 Ticket rows, two parent pages, two bounded Vendor reads.
 for (let i=0;i<200;i++) {
  await post('mutation($Input: CreateVendorInput!) { CreateVendor(Input: $Input) { Success } }',{Input:{Id:`batch-v${i}`,Name:`Vendor ${i}`}})
  await post('mutation($Input: CreateTicketInput!) { CreateTicket(Input: $Input) { Success } }',{Input:{Id:`batch-t${i}`,VendorId:`batch-v${i}`,Title:'Batch'}})
 }
 const batched=compile(schema,[
  'fragment BatchBadge on Vendor { Name }',
  'fragment BatchRow on Ticket { Vendor @batch(foreignKey: "VendorId", root: "Vendors", key: "Id") { ...BatchBadge } }',
  'query BatchTickets($Page: PageInput, $Where: TicketWhereInput) { Tickets(Page: $Page, Where: $Where) { Edges { Node { ...BatchRow } } } }',
 ])
 const routerReads=batchRouterReads
 const batchNetwork=createHttpNetwork({url:`${frontUrl}/batch`,headers})
 const batchClient=createClient({network:batchNetwork})
 installRelationBatching(batchClient, { withoutDocument: "read" })
 const batchRefs=[]
 for(const Offset of [0,100]) {
  const result=await batchClient.execute(batched.operations.BatchTickets,{Page:{Limit:100,Offset},Where:{Id:{InList:Array.from({length:200},(_,i)=>`batch-t${i}`)}}})
  batchRefs.push(...result.snapshot.data.Tickets.Edges.map(edge=>edge.Node))
 }
 assert.equal(batchRefs.length,200)
 assert.equal(readFragment(batched.fragments.BatchRow,batchRefs[0]).Vendor.status,'pending')
 batchRefs.forEach(ref=>readFragment(batched.fragments.BatchRow,ref))
 await until('batched related names',()=>batchRefs.every(ref=>readFragment(batched.fragments.BatchRow,ref).Vendor.status==='ready'))
 assert.equal(routerReads.length,4)
 assert.deepEqual(routerReads.filter(r=>r.name.startsWith('Batch_')).map(r=>r.variables.Where.Id.InList.length),[100,100])
 for(const ref of batchRefs) assert.match(readFragment(batched.fragments.BatchBadge,readFragment(batched.fragments.BatchRow,ref).Vendor.data).Name,/^Vendor /)
 batchClient.dispose()
 // Restore fixture cardinality for the existing list assertions.
 for(let i=0;i<200;i++) {
  await post(`mutation { DeleteTicket(Id: "batch-t${i}") { Success } }`)
  await post(`mutation { DeleteVendor(Id: "batch-v${i}") { Success } }`)
 }
 pass('R13: 200 rows, two parent pages and two batched relation reads through the router')
 const a=await raw()
 const all=a.subscribe(stream()), empty=a.subscribe(stream('(Keys: [])')), keys=a.subscribe(stream('(Keys: ["w1"])')), key=a.subscribe(stream('(Key: "w1")'))
 await sleep(300)
 const create=(id,name)=>post('mutation($Input: CreateWidgetInput!) { CreateWidget(Input: $Input) { Success Error Widget { __typename Id Name NodeId RecordVersion } } }',{Input:{Id:id,Name:name}})
 const w1=(await create('w1','Alpha')).data.CreateWidget.Widget
 await until('created delivery',()=>a.frames.filter(x=>x.type==='next').length>=3)
 assert.equal(a.frames.filter(x=>x.id===empty).length,0)
 for(const id of [all,keys,key])assert.equal(a.frames.find(x=>x.id===id).payload.data.WidgetChanged.Id,'w1')
 await create('w2','Beta');await sleep(300)
 assert.equal(a.frames.filter(x=>x.id===all).length,2)
 for(const id of [keys,key])assert.equal(a.frames.filter(x=>x.id===id).length,1)
 pass('Keys empty matches no rows; keys/key/unkeyed CREATED delivery')
 assert.equal(w1.NodeId,encodeNodeId('Widget',['w1']))
 const node=(await post('query($id: ID!) { node(NodeId: $id) { ... on Widget { Id Name NodeId } } }',{id:w1.NodeId})).data.node
 assert.equal(node.Id,'w1');assert.equal(node.NodeId,w1.NodeId)
 const slot=(await post('{ Slot(Site: "north", Name: "a") { NodeId } }')).data.Slot
 assert.equal(slot.NodeId,encodeNodeId('Slot',['north','a']))
 assert.equal((await post('query($id: ID!) { node(NodeId: $id) { ... on Slot { Site Name } } }',{id:slot.NodeId})).data.node.Site,'north')
 pass('single and composite server NodeIds agree with client; router node lookup')
 // What `node` returns for an id with no row (graphql-orm#490). refetchFragment reads a null node without errors as deleted.
 {
  const probes=[['unknown key',encodeNodeId('Widget',['no-such-widget'])],['unknown type',encodeNodeId('NoSuchType',['x'])],['malformed','not-a-node-id']]
  const results={}
  for(const [label,id] of probes) for(const [selection,fields] of [['identity','__typename NodeId'],['owner fields','__typename NodeId ... on Widget { Id Name }']]) {
   const result=await post(`query($id: ID!) { node(NodeId: $id) { ${fields} } }`,{id},routerUrl,true)
   results[`${label}, ${selection}`]=result
   console.log(`node ${label}, ${selection}: ${JSON.stringify(result)}`)
  }
  // A NodeId whose type the router doesn't compose, or that doesn't decode, is null. A well-formed one for a missing row is the
  // router's own reference when only identity is selected, and null once an owner field is (routers 0.8.1, 0.11.0 and 0.15.5).
  for(const label of ['unknown type','malformed']) for(const selection of ['identity','owner fields']) {
   const result=results[`${label}, ${selection}`]
   assert.equal(result.data?.node,null,JSON.stringify(result));assert(!result.errors,JSON.stringify(result))
  }
  assert.deepEqual(results['unknown key, identity'],{data:{node:{__typename:'Widget',NodeId:encodeNodeId('Widget',['no-such-widget'])}}})
  assert.deepEqual(results['unknown key, owner fields'],{data:{node:null}})
  pass('node: null for an unknown type or a malformed id; for a missing row, a reference with identity only and null with an owner field')
  // A record deleted elsewhere, read again through its @refetchable fragment: the router's answer decides whether the client removes it.
  const docs=compile(schema,['fragment GoneCard on Widget @refetchable { Name }','query Gone { Widget(Id: "refetch-gone") { ...GoneCard } }'])
  await post('mutation { CreateWidget(Input: {Id: "refetch-gone", Name: "Refetch gone"}) { Success } }')
  const client=createClient({network:createHttpNetwork({url:routerUrl,headers})})
  const ref=(await client.query(docs.operations.Gone,{})).data.Widget
  await post('mutation { DeleteWidget(Id: "refetch-gone") { Success } }')
  const refetched=await client.refetchFragment(docs.fragments.GoneCard,ref)
  const kept=client.store.get(encodeNodeId('Widget',['refetch-gone']))!==undefined
  console.log(`refetchFragment of a deleted row: ${JSON.stringify(refetched)}; record ${kept?'kept':'removed'}`)
  assert.deepEqual(refetched,{found:false,errors:[]});assert(!kept)
  client.dispose()
  pass('refetchFragment of a row deleted elsewhere finds nothing and removes the record')
 }
 // R42: same-tick refetchFragment calls batch into one real nodes(NodeIds) router request.
 {
  const docs=compile(schema,[
   'fragment BatchRefetchCard on Widget @refetchable { Name }',
   'query BatchRefetchWidgets($Where: WidgetWhereInput) { Widgets(Where: $Where, OrderBy: [{ Id: ASC }]) { Edges { Node { ...BatchRefetchCard } } } }',
  ])
  assert(docs.fragments.BatchRefetchCard.refetchNodes,'expected router schema to support nodes(NodeIds)')
  const ids=['r42-1','r42-2','r42-3']
  for(const [id,name] of [['r42-1','One'],['r42-2','Two'],['r42-3','Three']]) {
   await post('mutation($Input: CreateWidgetInput!) { CreateWidget(Input: $Input) { Success } }',{Input:{Id:id,Name:name}})
  }
  const http=createHttpNetwork({url:routerUrl,headers})
  const requests=[]
  const client=createClient({network:{execute:(request,options)=>{requests.push(request);return http.execute(request,options)}}})
  try {
   const loaded=await client.query(docs.operations.BatchRefetchWidgets,{Where:{Id:{InList:ids}}})
   const refs=loaded.data.Widgets.Edges.map(edge=>edge.Node)
   assert.equal(refs.length,3)
   assert.equal(readFragment(docs.fragments.BatchRefetchCard,refs[0]).Name,'One')
   requests.length=0
   await post('mutation { UpdateWidget(Id: "r42-1", Input: {Name: "One updated"}) { Success } }')
   await post('mutation { DeleteWidget(Id: "r42-3") { Success } }')
   const [r1,r2,r3]=await Promise.all(refs.map(ref=>client.refetchFragment(docs.fragments.BatchRefetchCard,ref)))
   assert.equal(requests.length,1,`expected 1 batched nodes request, got ${requests.length}: ${JSON.stringify(requests.map(r=>r.name))}`)
   assert.equal(requests[0].name,'BatchRefetchCardRefetchNodes')
   assert(requests[0].text.includes('nodes(NodeIds:'),requests[0].text)
   assert.deepEqual(requests[0].variables.NodeIds,ids.map(id=>encodeNodeId('Widget',[id])))
   assert.deepEqual(r1,{found:true,errors:[]})
   assert.deepEqual(r2,{found:true,errors:[]})
   assert.deepEqual(r3,{found:false,errors:[]})
   assert.equal(client.store.get(encodeNodeId('Widget',['r42-1']))?.fields.get('Name'),'One updated')
   assert.equal(client.store.get(encodeNodeId('Widget',['r42-2']))?.fields.get('Name'),'Two')
   assert.equal(client.store.get(encodeNodeId('Widget',['r42-3'])),undefined)
   assert.equal(readFragment(docs.fragments.BatchRefetchCard,refs[0]).Name,'One updated')
   assert.equal(readFragment(docs.fragments.BatchRefetchCard,refs[1]).Name,'Two')
  } finally {
   client.dispose()
   for(const id of ids) await post(`mutation { DeleteWidget(Id: "${id}") { Success } }`)
  }
  pass('R42: batched refetchFragment sends one nodes(NodeIds) request through the router, updates found rows and removes deleted rows')
 }
 // From 0.92.0 a stream admits NodeId, and so a federated field keyed on it (#312).
 // From 0.221.0 the fixture enables subscription_selection_unsupported_code(true) (#342).
 const nodeIdAdmitted=ormAtLeast(0,92,0)
 const unsupportedSelectionCode=ormAtLeast(0,221,0)?'SUBSCRIPTION_SELECTION_UNSUPPORTED':'INVALID_INPUT'
 for (const [label,q] of [...(nodeIdAdmitted?[]:[['federated',stream('', 'Id RemoteName')],['NodeId',stream('', 'Id NodeId')]]),['computed RecordVersion','subscription { TicketChanged { Ticket { Id RecordVersion } } }'],['computed','subscription { TicketChanged { Ticket { Id Summary } } }'],['relation','subscription { TicketChanged { Ticket { Id Vendor { Id } } } }']]) {
  const id=a.subscribe(q);await until(`${label} refusal`,()=>a.frames.some(x=>x.id===id))
  const frame=a.frames.find(x=>x.id===id);assert.equal((frame.payload.errors??frame.payload)[0].extensions.code,unsupportedSelectionCode,JSON.stringify(frame));console.log(`${label} refusal frame: ${frame.type}`)
 }
 if(nodeIdAdmitted){
  const admitted=await raw(), nodeIdStream=admitted.subscribe(stream('', 'Id NodeId'))
  await sleep(300)
  await post('mutation { UpdateWidget(Id: "w1", Input: {Name: "NodeId carried"}) { Success } }')
  await until('NodeId event',()=>admitted.frames.some(f=>f.id===nodeIdStream))
  const carried=admitted.frames.find(f=>f.id===nodeIdStream)
  assert.equal(carried.type,'next');assert.equal(carried.payload.data.WidgetChanged.Widget.NodeId,encodeNodeId('Widget',['w1']))
  admitted.ws.close()
 }
 pass(`${nodeIdAdmitted?'NodeId delivered in a stream; ':'NodeId refused INVALID_INPUT; '}hand-written RecordVersion, computed and relation selections refused ${unsupportedSelectionCode}; managed RecordVersion delivered`)
 for(const [field,code] of [['ContinuityLost','SUBSCRIPTION_CONTINUITY_LOST'],['SourceClosed','SUBSCRIPTION_SOURCE_CLOSED']]) {
  const id=a.subscribe(`subscription { ${field} }`)
  await until(code,()=>a.frames.some(f=>f.id===id&&f.type==='complete'))
  const frames=a.frames.filter(f=>f.id===id)
  assert.equal(frames[0].type,'next');assert.equal(frames[0].payload.errors[0].extensions.code,code);assert.equal(frames[1].type,'complete')
 }
 pass('ORM continuity adapter: lost/closed channel next error then complete through router')
 const federated=a.subscribe('subscription { VendorChanged { Vendor { Id RemoteName } } }')
 await sleep(300)
 await post('mutation { UpdateVendor(Id: "v1", Input: {Name: "Changed"}) { Success } }')
 await until('persisted-key federation event',()=>a.frames.some(f=>f.id===federated))
 const federatedFrame=a.frames.find(f=>f.id===federated)
 assert.equal(federatedFrame.type,'next');assert(!federatedFrame.payload.errors,JSON.stringify(federatedFrame))
 assert.equal(federatedFrame.payload.data.VendorChanged.Vendor.RemoteName,'Remote')
 pass(`federated scalar with persisted Id key is admitted and fetched per event${nodeIdAdmitted?'':'; NodeId-key federation is refused'}`)
 // The raw frame path proves the protocol violation separately from graphql-ws recovery.
 revision++
 await until('reload error',()=>a.frames.some(x=>x.id===all&&x.type==='error'))
 // Router 0.8.3 made `error` terminal (graphql-orm#339): before it, `complete` followed for the same id.
 await sleep(300)
 const reloadFrames=a.frames.filter(x=>x.id===all), reload=reloadFrames.slice(reloadFrames.findIndex(x=>x.type==='error'))
 assert.equal(reload[0].payload[0].extensions.code,'SUBSCRIPTION_SCHEMA_RELOAD')
 const completeAfterError=!routerAtLeast(0,8,3)
 assert.deepEqual(reload.map(x=>x.type),completeAfterError?['error','complete']:['error'])
 console.log(`Reload frames: ${reload.map(x=>x.type).join(', ')}`)
 const retired=a.subscribe(stream());await until('retired refusal',()=>a.frames.some(x=>x.id===retired))
 assert.equal(a.frames.find(x=>x.id===retired).payload[0].extensions.code,'SERVICE_UNAVAILABLE')
 a.ws.close();pass(`reload error${completeAfterError?' then complete':' alone'}; retired connection SERVICE_UNAVAILABLE`)
 const limit=await raw();for(let i=0;i<33;i++)limit.subscribe(stream('(Keys: [])'))
 await until('operation limit',()=>limit.frames.some(x=>JSON.stringify(x).includes('SUBSCRIPTION_LIMIT_EXCEEDED')))
 assert.equal(limit.frames.filter(x=>JSON.stringify(x).includes('SUBSCRIPTION_LIMIT_EXCEEDED')).length,1)
 limit.ws.close();pass('32 admitted operations; operation 33 SUBSCRIPTION_LIMIT_EXCEEDED')
 const updateDirect = name => post('mutation($Input: UpdateWidgetInput!) { UpdateWidget(Id: \"w1\", Input: $Input) { Success } }',{Input:{Name:name}},`${serviceUrl}/graphql`)
 const update = async name => (await post('mutation($Input: UpdateWidgetInput!) { UpdateWidget(Id: "w1", Input: $Input) { Success Widget { __typename Id Name NodeId RecordVersion } } }',{Input:{Name:name}})).data.UpdateWidget.Widget
 // Under a burst the router must deliver every frame or say it lost some (graphql-orm#359). Router 0.9.0 signals loss with
 // SUBSCRIPTION_CONTINUITY_LOST. Before that it dropped frames silently, so there the counts are logged, not required.
 // First a test-owned stream sending its frames as fast as the socket takes them, which is what overflowed router 0.8.1's buffers.
 for(const count of [1000,5000]) for(let round=1;round<=2;round++) {
  const bare=await raw(), id=bare.subscribe(`subscription { Burst(Count: ${count}) }`)
  await until('tight burst ends',()=>bare.frames.some(f=>f.id===id&&(f.type!=='next'||f.payload?.errors)),60000)
  await sleep(200)
  const mine=bare.frames.filter(f=>f.id===id), next=mine.filter(f=>f.type==='next'&&f.payload?.data)
  const ends=mine.filter(f=>f.type!=='next'||f.payload?.errors), codes=ends.flatMap(f=>(f.type==='error'?f.payload:f.payload?.errors??[]).map(e=>e.extensions?.code))
  const last=next.at(-1)?.payload.data.Burst
  console.log(`Tight burst of ${count}, run ${round}: ${next.length} frames through the router, last ${last}; ends ${JSON.stringify(ends.map(f=>f.type==='complete'?'complete':f.type+' '+codes.join(',')))}`)
  if(routerAtLeast(0,9,0)) assert(next.length===count||codes.includes('SUBSCRIPTION_CONTINUITY_LOST'),`lost ${count-next.length} of ${count} frames with no signal`)
  bare.ws.close()
  pass(`tight burst of ${count}: ${next.length} frames${codes.length?`, then ${codes.join(', ')}`:next.length<count?', lost with no signal':''}`)
 }
 // From router 0.9.0 a loss ends every active subscription on the router with SUBSCRIPTION_CONTINUITY_LOST, since it can't tell
 // whose frames were dropped. A held record's stream then ends as lost, comes back and reads again.
 if(routerAtLeast(0,9,0)) {
  const docs=compile(schema,[`fragment LossRow on Widget @live { Name }`,`query LossHeld { Widget(Id: "w1") { ...LossRow } }`])
  const ws=createWs({url:routerUrl.replace('http:','ws:'),webSocketImpl:WebSocket,connectionParams:{authorization:`Bearer ${token}`},retryAttempts:Infinity})
  let reads=0
  const http=createHttpNetwork({url:routerUrl,headers})
  const c=createClient({network:{execute:(r,o)=>{reads++;return http.execute(r,o)}},live:{artifacts:docs.live,...graphqlWsTransport(ws),onDiagnostic:null,restart:{minMs:100,maxMs:500}}})
  const q=c.watchQuery(docs.operations.LossHeld,{});q.open()
  const shown=()=>c.store.get(encodeNodeId('Widget',['w1']))?.fields.get('Name')
  await until('loss holder streams',()=>q.getState().status==='ready'&&c.live.status().Widget?.subscriptions>=1)
  await sleep(500)
  const bare=await raw(), id=bare.subscribe('subscription { Burst(Count: 1000) }')
  await until('tight burst ends',()=>bare.frames.some(f=>f.id===id&&f.type!=='next'),60000)
  if(!JSON.stringify(bare.frames.filter(f=>f.id===id&&f.type!=='next')).includes('SUBSCRIPTION_CONTINUITY_LOST')) {
   // A runner fast enough to take every frame loses none, and then nothing ends.
   console.log('NOT RUN router-signalled loss of a held stream: this burst lost no frames')
   bare.ws.close();q.close();c.dispose();await ws.dispose()
  } else {
  await until('held stream ended as lost',()=>c.live.status().Widget?.lastEnd?.reason==='lost')
  const before=reads
  await updateDirect('after-router-loss')
  await until('read after loss',()=>shown()==='after-router-loss',20000)
  await until('stream back after loss',()=>c.live.status().Widget?.subscriptions>=1)
  await sleep(1500)
  await update('event-after-router-loss')
  await until('event after loss',()=>shown()==='event-after-router-loss',10000)
  console.log(`Router loss: held stream ended ${JSON.stringify(c.live.status().Widget.lastEnd)}; ${reads-before} reads after`)
  bare.ws.close();q.close();c.dispose();await ws.dispose()
  pass('a router-signalled loss ends a held stream as lost; it comes back, reads again and receives the next event')
  }
 }
 // Then generated Changed events from eight concurrent writers, on bare sockets with no client library: count what the router
 // delivers and what the service delivers directly to a socket open at the same time.
 const quiet=async(label,count)=>{let seen=-1,since=Date.now();await until(label,()=>{const n=count();if(n!==seen){seen=n;since=Date.now()};return Date.now()-since>2000},60000)}
 {
  const query='subscription { WidgetChanged(Key: "w1") { Action Widget { Name RecordVersion } } }'
  const routed=await raw(), direct=await raw(`${serviceUrl}/graphql`)
  const ids=[routed.subscribe(query),direct.subscribe(query)]
  await sleep(300)
  await update('raw-burst-ready'); await until('raw burst streams admitted',()=>routed.frames.some(f=>f.id===ids[0])&&direct.frames.some(f=>f.id===ids[1]))
  await quiet('raw burst ready quiet',()=>routed.frames.length+direct.frames.length)
  routed.frames.length=0;direct.frames.length=0
  await Promise.all(Array.from({length:8},(_,worker)=>(async()=>{for(let i=0;i<125;i++)assert.equal((await updateDirect(`raw-burst-${worker}-${i}`)).data.UpdateWidget.Success,true)})()))
  await update('raw-burst-final')
  // A frame carries the row as it is when the frame is sent, so the final name can arrive before the last frames do: wait for quiet.
  await quiet('raw burst quiet',()=>routed.frames.length+direct.frames.length)
  const [viaRouter,fromService]=[routed,direct].map((socket,i)=>{
   const mine=socket.frames.filter(f=>f.id===ids[i]), next=mine.filter(f=>f.type==='next'&&f.payload?.data)
   const ends=mine.filter(f=>f.type!=='next'||f.payload?.errors)
   return {delivered:next.length,versions:new Set(next.map(f=>f.payload.data.WidgetChanged.Widget.RecordVersion)).size,
    final:next.at(-1)?.payload.data.WidgetChanged.Widget.Name==='raw-burst-final',ends,codes:ends.flatMap(f=>(f.type==='error'?f.payload:f.payload?.errors??[]).map(e=>e.extensions?.code))}
  })
  for(const [label,r] of [['through the router',viaRouter],['from the service directly',fromService]])
   console.log(`Generated burst ${label}: ${r.delivered}/1001 frames carrying ${r.versions} distinct versions; last frame ${r.final?'is':'is not'} the final row; ends ${JSON.stringify(r.ends)}`)
  routed.ws.close();direct.ws.close()
  pass(`generated burst on bare sockets: ${viaRouter.delivered}/1001 frames through the router${viaRouter.codes.length?` then ${viaRouter.codes.join(', ')}`:' with no loss signal'}, ${fromService.delivered}/1001 directly`)
 }
 // A generated service burst through the real router. Frame loss is timing-dependent.
 {
  const docs=compile(schema,[`fragment BurstRow on Widget @live { Name }`,`query BurstHeld { Widget(Id: "w1") { ...BurstRow } }`])
  const ws=createWs({url:routerUrl.replace('http:','ws:'),webSocketImpl:WebSocket,connectionParams:{authorization:`Bearer ${token}`},retryAttempts:Infinity})
  const transport=graphqlWsTransport(ws)
  let frames=0
  const c=createClient({network:createHttpNetwork({url:routerUrl,headers}),live:{artifacts:docs.live,...transport,settleMs:false,debounceMs:0,onDiagnostic:null,
   subscribe:(request,sink)=>transport.subscribe(request,{...sink,next:r=>{if(r.data?.WidgetChanged) frames++;sink.next(r)}})}})
  const q=c.watchQuery(docs.operations.BurstHeld,{})
  q.open(); await until('burst holder ready',()=>q.getState().status==='ready')
  await sleep(500)
  await update('burst-ready'); await until('burst stream admitted',()=>frames>0)
  const burstAt=Date.now()
  await Promise.all(Array.from({length:8},(_,worker)=>(async()=>{
   for(let i=0;i<125;i++) {
    const result=await updateDirect(`burst-${worker}-${i}`)
    assert.equal(result.data.UpdateWidget.Success,true)
   }
  })()))
  const finalWriteAt=Date.now()
  const final=await update('burst-final')
  // From router 0.9.0 the router may drop frames and say so: the stream then ends as lost and restarts, which clears the burst window.
  const signalled=()=>routerAtLeast(0,9,0)&&c.live.status().Widget.lastEnd?.reason==='lost'&&c.live.status().Widget.lastEnd.at>=burstAt
  try { await until('burst repair request or signalled loss',()=>c.live.status().Widget.lastBurstReadAt>=finalWriteAt||signalled(),20000) }
  catch(error) { console.error('Burst failure', JSON.stringify({frames,health:c.liveHealth(),status:c.live.status()},null,2));throw error }
  await until('burst repair completed',()=>q.getState().status==='ready')
  await until('burst final row',()=>c.store.get(encodeNodeId('Widget',['w1']))?.fields.get('RecordVersion')===final.RecordVersion,20000)
  assert.equal(c.store.get(encodeNodeId('Widget',['w1'])).fields.get('Name'),'burst-final')
  await quiet('burst frames quiet',()=>frames)
  const {burstReads,lastEnd}=c.live.status().Widget, lost=signalled()
  console.log(`Burst: ${frames}/1002 frames arrived; burstReads=${burstReads}; restart reads=${c.liveHealth().reads.restart}; last end ${JSON.stringify(lastEnd)}`)
  c.dispose(); await ws.dispose()
  pass(lost?'burst through router: the router signalled lost frames, and the restarted stream and its read reach the final generated row':'burst repair reaches final generated row through router, with counted repair read')
 }
 const old = (await post('{ Widget(Id: "w1") { __typename Id Name NodeId RecordVersion } }')).data.Widget
 const newer = await update('Newest')
 assert(newer.RecordVersion > old.RecordVersion)
 const counts = compile(schema, [
   `fragment CountLive on Widget @live { Name }`,
   `query Counts { first: Widgets { PageInfo { n: TotalCount } } second: Widgets { PageInfo { TotalCount } }
     summary: WidgetsAggregate(GroupBy: [], Metrics: [{Operator: COUNT}], GroupLimit: 1) { Metrics { Kind Value } } }`
 ])
 assert.deepEqual(counts.operations.Counts.lists, ['Widget'])
 const countWs = createWs({ url: routerUrl.replace('http:', 'ws:'), webSocketImpl: WebSocket, connectionParams: {authorization: `Bearer ${token}`}, retryAttempts: Infinity })
 const countClient = createClient({ network: createHttpNetwork({url:routerUrl,headers}), live: { artifacts: counts.live, ...graphqlWsTransport(countWs), minRereadMs: 0, debounceMs: 0, settleMs: false, onDiagnostic: null } })
 const countQuery = countClient.watchQuery(counts.operations.Counts, {})
 countQuery.open()
 await until('initial counts', () => countQuery.getState().data?.first.PageInfo.n != null)
 await sleep(300)
 const beforeCount = countQuery.getState().data.first.PageInfo.n
 await create('count-new', 'Count new')
 await until('aliased count and aggregate creation', () => {
   const data = countQuery.getState().data
   return data?.first.PageInfo.n === beforeCount + 1 && data.second.PageInfo.TotalCount === beforeCount + 1 && data.summary[0].Metrics[0].Value === String(beforeCount + 1)
 })
 countQuery.close(); countClient.dispose(); await countWs.dispose()
 await post('mutation { DeleteWidget(Id: "count-new") { Success } }')
 pass('R15 aliased counts and generated aggregate refresh after external creation')
 // R43 (#121): @follows opens a signal-only stream with no @live fragments and refreshes key-less/count queries on change.
 {
  const followed = compile(schema, [
    `query FollowCounts @follows(types: ["Widget"]) {
      Widgets { PageInfo { TotalCount } }
      WidgetsAggregate(GroupBy: [], Metrics: [{Operator: COUNT}], GroupLimit: 1) { Metrics { Kind Value } }
    }`,
  ])
  assert.deepEqual(followed.operations.FollowCounts.follows, ['Widget'])
  assert.deepEqual(followed.operations.FollowCounts.lists, ['Widget'])
  assert(followed.live.Widget && !followed.live.Widget.thinOperation)
  const followWs = createWs({ url: routerUrl.replace('http:', 'ws:'), webSocketImpl: WebSocket, connectionParams: {authorization: `Bearer ${token}`}, retryAttempts: Infinity })
  const followClient = createClient({ network: createHttpNetwork({url:routerUrl,headers}), live: { artifacts: followed.live, ...graphqlWsTransport(followWs), minRereadMs: 0, debounceMs: 0, settleMs: false, onDiagnostic: null } })
  const followQuery = followClient.watchQuery(followed.operations.FollowCounts, {})
  followQuery.open()
  await until('initial @follows counts', () => followQuery.getState().data?.Widgets.PageInfo.TotalCount != null)
  await sleep(300)
  const beforeFollow = followQuery.getState().data.Widgets.PageInfo.TotalCount
  await create('follow-new', 'Follow new')
  await until('@follows refresh after external creation', () => {
    const data = followQuery.getState().data
    return data?.Widgets.PageInfo.TotalCount === beforeFollow + 1 && data.WidgetsAggregate[0].Metrics[0].Value === String(beforeFollow + 1)
  })
  followQuery.close(); followClient.dispose(); await followWs.dispose()
  await post('mutation { DeleteWidget(Id: "follow-new") { Success } }')
  pass('R43 @follows signal-only stream refreshes count and aggregate query without @live fragments')
 }
 // A real create above rows on a page with room keeps them all, and a rename elsewhere reaches a row still shown.
 {
  const roomy=compile(schema,[`fragment RoomyRow on Widget @live { Name }`,`query Roomy($Page: PageInput) { Widgets(OrderBy: [{ Name: ASC }, { Id: ASC }], Page: $Page) @connection(key: "roomy") { Edges { Node { Id ...RoomyRow } } } }`])
  const socket=createWs({url:routerUrl.replace('http','ws'),webSocketImpl:WebSocket,connectionParams:{authorization:`Bearer ${token}`}})
  const client=createClient({network:createHttpNetwork({url:routerUrl,headers}),live:{artifacts:roomy.live,...graphqlWsTransport(socket),onDiagnostic:null}})
  const list=client.watchQuery(roomy.operations.Roomy,{Page:{Limit:100,Offset:0}})
  list.open()
  await until('roomy read',()=>list.getState().status==='ready')
  await sleep(1000)
  const names=()=>list.getState().data.Widgets.Edges.map(edge=>readFragment(roomy.fragments.RoomyRow,edge.Node).Name)
  const before=names()
  await post('mutation { CreateWidget(Input: {Id: "roomy-first", Name: "!First in the list"}) { Success } }')
  await until('created row appears',()=>names().includes('!First in the list'))
  assert(before.every(name=>names().includes(name)),`a new row pushed one out: ${JSON.stringify(names())}`)
  await post('mutation { UpdateWidget(Id: "roomy-first", Input: {Name: "!Renamed in the list"}) { Success } }')
  await until('rename appears',()=>names().includes('!Renamed in the list'))
  list.close();client.dispose();await socket.dispose()
  // Later checks count the rows, so leave none behind.
  await post('mutation { DeleteWidget(Id: "roomy-first") { Success } }')
  pass('a page with room keeps its rows when one is created above them, and a rename elsewhere reaches a row')
 }
 // A keyset list loaded in three pages, the last partly filled, refreshes in one real request, and a row created inside it appears.
 {
  for (const id of ['ks-a','ks-b','ks-c']) await post(`mutation { CreateWidget(Input: {Id: "${id}", Name: "${id}"}) { Success } }`)
  const keyset=compile(schema,[`fragment KeysetRow on Widget @live { Name }`,`query Keyset($Page: KeysetPageInput!) { WidgetsKeyset(Page: $Page) @connection(key: "keyset") { Edges { Node { Id ...KeysetRow } } PageInfo { EndCursor HasNextPage } } }`])
  const socket=createWs({url:routerUrl.replace('http','ws'),webSocketImpl:WebSocket,connectionParams:{authorization:`Bearer ${token}`}})
  const http=createHttpNetwork({url:routerUrl,headers}), pages=[]
  const client=createClient({network:{execute:(r,o)=>{ if (r.name==='Keyset') pages.push(r.variables.Page); return http.execute(r,o) }},live:{artifacts:keyset.live,...graphqlWsTransport(socket),minRereadMs:0,debounceMs:0,settleMs:false,onDiagnostic:null}})
  const list=client.watchQuery(keyset.operations.Keyset,{Page:{limit:2}})
  list.open()
  await until('keyset read',()=>list.getState().status==='ready')
  await list.loadMore(); await list.loadMore()
  const ids=()=>list.getState().data.WidgetsKeyset.Edges.map(edge=>edge.Node.Id)
  assert.deepEqual(ids(),['ks-a','ks-b','ks-c','w1','w2']); assert.equal(list.getState().hasMore,false)
  await sleep(500); pages.length=0
  await list.refetch()
  assert.deepEqual(pages,[{limit:6}],`refetch sent ${JSON.stringify(pages)}`)
  pages.length=0
  await post('mutation { CreateWidget(Input: {Id: "ks-d", Name: "ks-d"}) { Success } }')
  await until('created keyset row appears',()=>ids().includes('ks-d'))
  await sleep(500)
  assert.deepEqual(ids(),['ks-a','ks-b','ks-c','ks-d','w1','w2'])
  assert(pages.length>=1&&pages.every(page=>JSON.stringify(page)==='{"limit":6}'),`live re-reads sent ${JSON.stringify(pages)}`)
  assert.equal(list.getState().listRefreshTruncated,false)
  list.close();client.dispose();await socket.dispose()
  for (const id of ['ks-a','ks-b','ks-c','ks-d']) await post(`mutation { DeleteWidget(Id: "${id}") { Success } }`)
  pass('a keyset list loaded in three pages refreshes in one request, and a row created inside it appears')
 }
 // R41: a real CURSOR_INVALID from the router restarts a keyset @connection list once and emits cursor-restarted.
 if(ormAtLeast(0,94,0)) {
  const created=['cur-a','cur-b','cur-c']
  for(const id of created) await post(`mutation { CreateWidget(Input: {Id: "${id}", Name: "${id}"}) { Success } }`)
  const cursorDocs=compile(schema,[
   `fragment CursorRow on Widget { Name }`,
   `query CursorRestart($Page: KeysetPageInput!) { WidgetsKeyset(Page: $Page) @connection(key: "cursor-restart") { Edges { Node { Id ...CursorRow } } PageInfo { EndCursor HasNextPage } } }`,
  ])
  const http=createHttpNetwork({url:routerUrl,headers})
  const sentPages=[], routerErrors=[], diagnostics=[]
  let tampered=false
  const network={
   async execute(request,options) {
    sentPages.push(structuredClone(request.variables.Page))
    const response=await http.execute(request,options)
    if(response.errors?.length) routerErrors.push(...response.errors)
    if(!tampered&&response.data?.WidgetsKeyset?.PageInfo?.EndCursor) {
     tampered=true
     response.data.WidgetsKeyset.PageInfo.EndCursor='bm90LWEtY3Vyc29y'
    }
    return response
   },
  }
  const client=createClient({network,live:{artifacts:{},subscribe:()=>()=>{},onDiagnostic:d=>diagnostics.push(d)}})
  const list=client.watchQuery(cursorDocs.operations.CursorRestart,{Page:{limit:1}})
  try {
   list.open()
   await until('cursor restart initial page',()=>list.getState().status==='ready')
   const ids=()=>list.getState().data.WidgetsKeyset.Edges.map(edge=>edge.Node.Id)
   assert.deepEqual(ids(),['cur-a'])
   assert.equal(list.getState().hasMore,true)
   assert.equal(list.getState().connections['cursor-restart'].restarts,0)
   await list.loadMore()
   assert(routerErrors.some(e=>e.extensions?.code==='CURSOR_INVALID'),`expected real CURSOR_INVALID from router, got ${JSON.stringify(routerErrors)}`)
   assert.deepEqual(sentPages,[{limit:1},{limit:1,after:'bm90LWEtY3Vyc29y'},{limit:2}])
   assert.equal(list.getState().status,'ready')
   assert.equal(list.getState().error,null)
   assert.equal(list.getState().loadingMore,false)
   assert.equal(list.getState().connections['cursor-restart'].restarts,1)
   assert.deepEqual(ids(),['cur-a','cur-b'])
   assert.equal(diagnostics.length,1,JSON.stringify(diagnostics))
   assert.equal(diagnostics[0].reason,'cursor-restarted')
   assert.equal(diagnostics[0].fragment,'CursorRestart')
   assert.equal(diagnostics[0].typename,'Widget')
   assert.equal(diagnostics[0].code,'CURSOR_INVALID')
   await list.loadMore()
   assert.equal(list.getState().error,null)
   assert.equal(list.getState().connections['cursor-restart'].restarts,1)
   assert.deepEqual(ids(),['cur-a','cur-b','cur-c'])
  } finally {
   list.close();client.dispose()
   for(const id of created) await post(`mutation { DeleteWidget(Id: "${id}") { Success } }`)
  }
  pass('R41: a real CURSOR_INVALID from the router restarts a keyset @connection list once, emits cursor-restarted, and continues paging')
 }
 // Real errors through the router classify by their code, not their text.
 {
  const ops=compile(schema,[
   `mutation Stale($Id: String!, $Name: String!, $Expected: Int) { UpdateWidget(Id: $Id, Input: {Name: $Name}, ExpectedVersion: $Expected) { Success Widget { Id Name RecordVersion } } }`,
   `query BadCursor($Page: KeysetPageInput!) { WidgetsKeyset(Page: $Page) { Edges { Node { Id } } } }`,
  ]).operations
  const client=createClient({network:createHttpNetwork({url:routerUrl,headers})})
  const kind=async(promise)=>{ const error=await promise.then(()=>null,e=>e); assert(error,'expected a failure'); const c=classifyError(error); console.log(`  classified ${c.kind} ${c.code} ${JSON.stringify(c.message)}`); return c }
  await post('mutation { CreateWidget(Input: {Id: "err-a", Name: "a"}) { Success } }')
  assert.equal((await kind(client.mutate(ops.Stale,{Id:'err-a',Name:'b',Expected:99}))).kind,'conflict')
  assert.equal((await kind(client.query(ops.BadCursor,{Page:{limit:2,after:'bm90LWEtY3Vyc29y'}}))).kind,'cursor-invalid')
  assert.equal((await kind(client.query(ops.BadCursor,{Page:{limit:0}}))).kind,'invalid-input')
  const unknownField=await kind(client.execute({...ops.BadCursor,name:'Typo',text:'query Typo { WidgetsKeyset(Page: {limit: 1}) { Edges { Node { Nmae } } } }'},{}))
  console.log(`  an unknown field through the router: ${unknownField.kind} ${unknownField.code}`)
  // The router keeps the code and replaces the message, so text can't be matched through it.
  const stale=await kind(client.mutate(ops.Stale,{Id:'err-a',Name:'c',Expected:99}))
  assert.equal(stale.message,'Unexpected error')
  client.dispose()
  await post('mutation { DeleteWidget(Id: "err-a") { Success } }')
  pass('real errors through the router classify by code: a stale ExpectedVersion, a tampered cursor, a zero limit')
 }
 // #73: a 4401 WebSocket auth close pauses live delivery with no timer reconnects until reconnectLive() is called with fresh credentials.
 {
  await post('mutation { CreateWidget(Input: {Id: "auth-w1", Name: "Auth initial"}) { Success } }')
  const authDocs=compile(schema,[`fragment AuthRow on Widget @live { Name }`,`query AuthOne { Widget(Id: "auth-w1") { ...AuthRow } }`])
  let wsToken=signToken(-3600)
  let connects=0, subscribes=0
  const ws=createWs({
   url:routerUrl.replace('http:','ws:'),
   webSocketImpl:WebSocket,
   connectionParams:()=>({authorization:`Bearer ${wsToken}`}),
   retryAttempts:Infinity,
   retryWait:()=>sleep(100),
  })
  ws.on('connecting',()=>{connects++})
  const transport=graphqlWsTransport(ws)
  const client=createClient({
   network:createHttpNetwork({url:routerUrl,headers}),
   live:{
    artifacts:authDocs.live,
    ...transport,
    subscribe:(request,sink)=>{subscribes++;return transport.subscribe(request,sink)},
    debounceMs:0,
    settleMs:false,
    onDiagnostic:null,
    restart:{minMs:100,maxMs:300},
   },
  })
  const q=client.watchQuery(authDocs.operations.AuthOne,{})
  try {
   q.open()
   await until('4401 auth pause',()=>client.liveHealth().types.Widget?.reason==='unauthenticated')
   const paused=client.liveHealth().types.Widget
   assert.equal(paused.reason,'unauthenticated')
   assert.equal(paused.code,'4401')
   assert.equal(paused.retryAt,null)
   assert.equal(client.live.status().Widget?.unauthenticated?.code,'4401')
   const connectsBeforeQuiet=connects, subscribesBeforeQuiet=subscribes
   await sleep(1000)
   assert.equal(connects,connectsBeforeQuiet,`expected no automatic socket reconnects while paused for 4401 (${connects-connectsBeforeQuiet} occurred)`)
   assert.equal(subscribes,subscribesBeforeQuiet,`expected no automatic stream restarts while paused for 4401 (${subscribes-subscribesBeforeQuiet} occurred)`)
   assert.equal(client.liveHealth().types.Widget.reason,'unauthenticated')
   wsToken=token
   client.reconnectLive()
   await until('live stream resumed after reconnectLive',()=>client.live.status().Widget?.subscriptions>=1&&client.liveHealth().types.Widget?.reason===null&&client.liveHealth().socket==='connected')
   await sleep(300)
   await post('mutation { UpdateWidget(Id: "auth-w1", Input: {Name: "Auth resumed"}) { Success } }')
   await until('ORM update delivered after reconnectLive',()=>client.store.get(encodeNodeId('Widget',['auth-w1']))?.fields.get('Name')==='Auth resumed')
   assert.equal(client.liveHealth().types.Widget.state,'live')
  } finally {
   q.close();client.dispose();await ws.dispose()
   await post('mutation { DeleteWidget(Id: "auth-w1") { Success } }')
  }
  pass('#73: 4401 WebSocket auth close pauses live delivery without timer reconnects, and reconnectLive() resumes and delivers updates')
 }
 // Fragment arguments are client-only: the router gets a copy of the fragment with the values written in.
 {
  const docs=compile(schema,[
   `fragment TopWidgets on Query @argumentDefinitions(limit: {type: "Int!"}, id: {type: "String", defaultValue: "w1"}) {
     Widgets(OrderBy: [{ Name: ASC }, { Id: ASC }], Page: {Limit: $limit, Offset: 0}) { Edges { Node { Id Name } } PageInfo { TotalCount } }
     Widget(Id: $id) { Id Name }
   }`,
   `query Tops($n: Int!) { ...TopWidgets @arguments(limit: $n) }`,
  ])
  const operation=docs.operations.Tops
  assert(!/@argumentDefinitions|@arguments/.test(operation.text), operation.text)
  const client=createClient({network:createHttpNetwork({url:routerUrl,headers})})
  const { snapshot, errors }=await client.execute(operation,{n:1})
  assert.deepEqual(errors,[])
  const top=readFragment(docs.fragments.TopWidgets,snapshot.data)
  assert.equal(top.Widgets.Edges.length,1)
  assert(top.Widgets.PageInfo.TotalCount>=1)
  assert.equal(top.Widget.Id,'w1')
  client.dispose()
  pass('R28 a fragment with arguments is sent as plain GraphQL and read with its own values')
 }
 const readAllArtifact = compile(schema, [`query Bounded($Page: PageInput) {
   Widgets(Page: $Page) @connection(key: "bounded") { Edges { Node { Id Name } } PageInfo { TotalCount } }
 }`]).operations.Bounded
 const boundedClient = createClient({ network: createHttpNetwork({ url: routerUrl, headers }) })
 const bounded = await readAll(boundedClient, readAllArtifact, {}, { limit: 1 })
 assert.equal(bounded.rows.length, 1); assert(bounded.total > 1); assert.equal(bounded.truncated, true)
 const complete = await readAll(boundedClient, readAllArtifact, {}, { limit: 100, pageSize: 1 })
 assert.equal(complete.rows.length, complete.total); assert.equal(complete.truncated, false)
 boundedClient.dispose(); pass('R14 bounded readAll: real offset pages, exact total and truncation')
 const compiled = compile(schema,[`fragment Row on Widget @live { Name }`,`query One { Widget(Id: "w1") { ...Row } }`])
 // A generated stream is admitted as it stands, and doesn't select what the server refuses.
 assert(!/\bNodeId\b/.test(compiled.live.Widget.operation.text))
 const generated=await raw(), generatedId=generated.subscribe(compiled.live.Widget.operation.text,{Keys:[]})
 await sleep(300)
 assert.equal(generated.frames.filter(f=>f.id===generatedId).length,0)
 generated.ws.close()
 pass('generated stream selection is admitted on an entity with NodeId and a managed version')
 // R18: the loader and later mount use one real router read; no stream/settle read is enabled here.
 {
  let reads = 0
  const http = createHttpNetwork({url:routerUrl,headers})
  const loaderClient = createClient({network:{execute:(r,o)=>{ reads++; return http.execute(r,o) }}})
  const loaded = loaderClient.loadQuery(compiled.operations.One,{})
  await loaded.ready
  assert.equal(loaded.getState().status,'ready')
  const release = loaded.mount()
  assert.equal(reads,1)
  assert.equal(loaderClient.store.get(encodeNodeId('Widget',['w1']))?.fields.get('Name'),'Newest')
  release(); await Promise.resolve(); loaderClient.dispose()
  pass('route preload mounted later: one HTTP request reaches the real router')
 }
 const query = compiled.operations.One
 // Deliver older server data after the newer snapshot through the network.
 const sequence=[newer,old]
 const ordered=createClient({network:{execute:async()=>({data:{Widget:sequence.shift()}})}})
 await ordered.query(query,{}, {policy:'network-only'})
 await ordered.query(query,{}, {policy:'network-only'})
 assert.equal(ordered.store.get(encodeNodeId('Widget',['w1']))?.fields.get('Name'),'Newest')
 ordered.dispose()
 pass('managed server versions advance; client rejects delayed older server snapshot')
 // The served schema doesn't promise a composite key's order; the client takes it from the record's NodeId. Introspection
 // through router 0.8.x lists SlotKeyInput as `Name, Site`; from 0.9.1 the router keeps the subgraph's order, `Site, Name` (graphql-orm#356).
 const composite=compile(schema,[`fragment SlotRow on Slot @live { Label }`,`query OneSlot { Slot(Site: "north", Name: "a") { ...SlotRow } }`])
 assert.deepEqual(composite.live.Slot.keyFields,routerAtLeast(0,9,1)?['Site','Name']:['Name','Site'])
 {
  const socket=createWs({url:routerUrl.replace('http','ws'),webSocketImpl:WebSocket,connectionParams:{authorization:`Bearer ${token}`}})
  const transport=graphqlWsTransport(socket)
  const client=createClient({network:createHttpNetwork({url:routerUrl,headers}),live:{artifacts:composite.live,...transport,onDiagnostic:null}})
  const slotQuery=client.watchQuery(composite.operations.OneSlot,{})
  slotQuery.open()
  await until('composite stream',()=>client.live.status().Slot?.subscriptions===1)
  await sleep(500) // past the confirming read, so what follows can only be the event
  const before=client.live.status().Slot.lastEventAt
  assert.equal(before,null)
  await fetch(`${serviceUrl}/slot`,{method:'POST',body:'Updated by event'})
  await until('composite event reaches the record',()=>client.store.get(encodeNodeId('Slot',['north','a']))?.fields.get('Label')==='Updated by event')
  assert.notEqual(client.live.status().Slot.lastEventAt,null)
  assert.equal(client.liveTypeHealth('Slot').reason,null)
  slotQuery.close();client.dispose();await socket.dispose()
 }
 pass(routerAtLeast(0,9,1)?'a composite-key event reaches its record; the served schema lists the key in NodeId order':'a composite-key event reaches its record though the served schema lists the key in another order')
 // Deleting a child under a relation with propagate_change = "up". From 0.93.0 this notifies the parent (#290), and the
 // parent must stay. Before that, nothing is sent.
 const parents=compile(schema,[`fragment VendorRow on Vendor @live { Name }`,`query OneVendor($Id: String!) { Vendor(Id: $Id) { ...VendorRow } }`])
 assert(/\bChangeKind\b/.test(parents.live.Vendor.operation.text))
 {
  await post('mutation { CreateVendor(Input: {Id: "parent", Name: "Parent"}) { Success } }')
  for(const id of ['c1','c2','c3','c4','c5','c6']) await post(`mutation { CreateTicket(Input: {Id: "${id}", VendorId: "parent", Title: "Child"}) { Success } }`)
  const socket=createWs({url:routerUrl.replace('http','ws'),webSocketImpl:WebSocket,connectionParams:{authorization:`Bearer ${token}`}})
  const transport=graphqlWsTransport(socket)
  let reads=0
  const network=createHttpNetwork({url:routerUrl,headers})
  const frames=[]
  const client=createClient({network:{execute:(r,o)=>{reads++;return network.execute(r,o)}},live:{artifacts:parents.live,...transport,onDiagnostic:null,subscribe:(request,sink)=>transport.subscribe(request,{...sink,next:r=>{frames.push(r.data?.VendorChanged);sink.next(r)}})}})
  const parent=client.watchQuery(parents.operations.OneVendor,{Id:'parent'})
  parent.open()
  const parentId=encodeNodeId('Vendor',['parent'])
  await until('parent streams',()=>client.live.status().Vendor?.subscriptions>=1&&client.store.get(parentId))
  await sleep(1000)
  const propagatedDeletes=()=>frames.filter(f=>f?.Action==='DELETED'&&f.ChangeKind==='PROPAGATED'&&f.Vendor?.Id==='parent').length
  await post('mutation { DeleteTicket(Id: "c1") { Success } }')
  if(ormAtLeast(0,93,0)){
   const before=reads
   await until('propagated delete',()=>propagatedDeletes()===1)
   assert(client.store.get(parentId),'a propagated delete keeps the parent')
   await until('parent read again',()=>reads>before)
   assert(parent.getState().data?.Vendor)
   await sleep(2100)
   const burst=reads
   await Promise.all(['c2','c3','c4','c5','c6'].map(id=>post(`mutation { DeleteTicket(Id: "${id}") { Success } }`)))
   await until('5 propagated deletes',()=>propagatedDeletes()===6)
   await sleep(2300)
   assert(reads-burst<=2,`5 propagated deletes caused ${reads-burst} reads`)
   assert(client.store.get(parentId))
   pass('without a preimage grant, a child delete keeps the parent and reads it again, and a burst coalesces')
  } else {
   await sleep(500)
   assert.equal(propagatedDeletes(),0)
   assert(client.store.get(parentId))
   pass('before 0.93.0 a child delete sends the parent nothing')
  }
  parent.close();client.dispose();await socket.dispose()
 }
 const list=(await post('{ Widgets(Where: {Name: {InList: ["Newest", "Beta"]}}, OrderBy: [{Name: DESC}], Page: {Limit: 1, Offset: 1}) { Edges { Node { Id Name } } PageInfo { TotalCount HasNextPage } } }')).data.Widgets
 assert.equal(list.PageInfo.TotalCount,2);assert.equal(list.Edges[0].Node.Name,'Beta')
 const first=(await post('{ WidgetsKeyset(Page: {limit: 1, includeTotalCount: true}) { Edges { Node { Id } } PageInfo { EndCursor TotalCount HasNextPage } } }')).data.WidgetsKeyset
 assert.equal(first.PageInfo.TotalCount,2);assert.equal(first.Edges[0].Node.Id,'w1');assert(first.PageInfo.HasNextPage)
 const second=(await post('query($p: KeysetPageInput!) { WidgetsKeyset(Page: $p) { Edges { Node { Id } } PageInfo { HasNextPage } } }',{p:{after:first.PageInfo.EndCursor,limit:1}})).data.WidgetsKeyset
 assert.equal(second.Edges[0].Node.Id,'w2');assert.equal(second.PageInfo.HasNextPage,false)
 pass('filter, descending sort, TotalCount, offset and keyset pages')
 // Modern graphql-orm (>= 0.221.0) opt-in contracts exercised through the real router.
 if(ormAtLeast(0,221,0)) {
  // #342: real SUBSCRIPTION_SELECTION_UNSUPPORTED triggers full->thin fallback with selection-refused health.
  {
   await post('mutation { CreateTicket(Input: {Id: "t-sel-342", VendorId: "v1", Title: "Before fallback"}) { Success } }')
   const selDocs=compile(schema,[
    `fragment SelTicketRow on Ticket @live { Title Summary }`,
    `query SelTicketOne { Ticket(Id: "t-sel-342") { ...SelTicketRow } }`,
   ])
   const ws=createWs({url:routerUrl.replace('http:','ws:'),webSocketImpl:WebSocket,connectionParams:{authorization:`Bearer ${token}`},retryAttempts:Infinity})
   const transport=graphqlWsTransport(ws)
   const seenCodes=[]
   const client=createClient({
    network:createHttpNetwork({url:routerUrl,headers}),
    live:{
     artifacts:selDocs.live,
     ...transport,
     subscribe:(request,sink)=>transport.subscribe(request,{
      next:r=>{ for(const e of r.errors??[]) if(e.extensions?.code) seenCodes.push(e.extensions.code); sink.next(r) },
      error:err=>{ const list=Array.isArray(err)?err:[]; for(const e of list) if(e?.extensions?.code) seenCodes.push(e.extensions.code); sink.error(err) },
      complete:()=>sink.complete(),
     }),
     debounceMs:0,
     settleMs:false,
     onDiagnostic:null,
    },
   })
   const watch=client.watchQuery(selDocs.operations.SelTicketOne,{})
   try {
    watch.open()
    await until('#342 full->thin fallback',()=>client.live.status().Ticket?.selectionRefused===true&&client.liveTypeHealth('Ticket').reason==='selection-refused'&&client.live.status().Ticket?.subscriptions>=1)
    assert(seenCodes.includes('SUBSCRIPTION_SELECTION_UNSUPPORTED'),`expected SUBSCRIPTION_SELECTION_UNSUPPORTED, got ${JSON.stringify(seenCodes)}`)
    assert.equal(client.live.status().Ticket.backedOff,false)
    await sleep(300)
    await post('mutation { UpdateTicket(Id: "t-sel-342", Input: {Title: "After fallback"}) { Success } }')
    await until('#342 thin stream update',()=>readFragment(selDocs.fragments.SelTicketRow,watch.getState().data?.Ticket)?.Summary==='Ticket: After fallback')
   } finally {
    watch.close();client.dispose();await ws.dispose()
    await post('mutation { DeleteTicket(Id: "t-sel-342") { Success } }')
   }
   pass('#342 SUBSCRIPTION_SELECTION_UNSUPPORTED: full stream refused, client falls back full->thin with selection-refused health and delivers updates')
  }
  // #341: changed_started = true transitions liveHealth from unconfirmed to live immediately before any write.
  {
   await post('mutation { CreateNotice(Input: {Id: "n-start-341", Message: "Started initial"}) { Success } }')
   const startDocs=compile(schema,[
    `fragment NoticeStartRow on Notice @live { Message }`,
    `query NoticeStartOne { Notice(Id: "n-start-341") { ...NoticeStartRow } }`,
   ])
   assert.equal(startDocs.live.Notice.startedField,'Started')
   assert(startDocs.live.Notice.operation.text.includes('Started: true'),startDocs.live.Notice.operation.text)
   assert(/\bStarted\b/.test(startDocs.live.Notice.operation.text),startDocs.live.Notice.operation.text)
   const ws=createWs({url:routerUrl.replace('http:','ws:'),webSocketImpl:WebSocket,connectionParams:{authorization:`Bearer ${token}`},retryAttempts:Infinity})
   const http=createHttpNetwork({url:routerUrl,headers})
   let reads=0
   const client=createClient({
    network:{execute:(r,o)=>{reads++;return http.execute(r,o)}},
    live:{artifacts:startDocs.live,...graphqlWsTransport(ws),debounceMs:0,settleMs:false,onDiagnostic:null},
   })
   const watch=client.watchQuery(startDocs.operations.NoticeStartOne,{})
   try {
    watch.open()
    await until('#341 live on started frame',()=>watch.getState().status==='ready'&&client.liveHealth().types.Notice?.state==='live')
    await sleep(250)
    assert.equal(reads,1,`expected 1 HTTP read after Started: true frame, got ${reads}`)
    assert.equal(readFragment(startDocs.fragments.NoticeStartRow,watch.getState().data?.Notice)?.Message,'Started initial')
   } finally {
    watch.close();client.dispose();await ws.dispose()
    await post('mutation { DeleteNotice(Id: "n-start-341") { Success } }')
   }
   pass('#341 changed_started: Started: true frame transitions liveHealth from unconfirmed to live before any write')
  }
  // #666: key_only_deletes delivers DELETED with Notice: null and Id when preimage is disabled, and removes the record from the store.
  {
   await fetch(`${serviceUrl}/no-preimage`,{method:'POST'})
   await post('mutation { CreateNotice(Input: {Id: "n-del-666", Message: "Key-only delete target"}) { Success } }')
   const delDocs=compile(schema,[
    `fragment NoticeDelRow on Notice @live { Message }`,
    `query NoticeDelOne { Notice(Id: "n-del-666") { ...NoticeDelRow } }`,
   ])
   assert.equal(delDocs.live.Notice.idField,'Id')
   const ws=createWs({url:routerUrl.replace('http:','ws:'),webSocketImpl:WebSocket,connectionParams:{authorization:`Bearer ${token}`},retryAttempts:Infinity})
   const transport=graphqlWsTransport(ws)
   const frames=[]
   const client=createClient({
    network:createHttpNetwork({url:routerUrl,headers}),
    live:{
     artifacts:delDocs.live,
     ...transport,
     subscribe:(request,sink)=>transport.subscribe(request,{...sink,next:r=>{if(r.data?.NoticeChanged)frames.push(r.data.NoticeChanged);sink.next(r)}}),
     debounceMs:0,
     settleMs:false,
     onDiagnostic:null,
    },
   })
   const watch=client.watchQuery(delDocs.operations.NoticeDelOne,{})
   const noticeNodeId=encodeNodeId('Notice',['n-del-666'])
   try {
    watch.open()
    await until('#666 live ready',()=>client.liveHealth().types.Notice?.state==='live'&&client.store.get(noticeNodeId)!==undefined)
    await post('mutation { DeleteNotice(Id: "n-del-666") { Success } }')
    await until('#666 key-only delete removes record',()=>client.store.get(noticeNodeId)===undefined&&watch.getState().data?.Notice===null)
    assert(frames.some(f=>f?.Action==='DELETED'&&f?.Id==='n-del-666'&&f?.Notice===null),`expected key-only DELETED frame, got ${JSON.stringify(frames)}`)
   } finally {
    watch.close();client.dispose();await ws.dispose()
   }
   pass('#666 key_only_deletes: without preimage grant, real DELETED frame carries Id with Notice: null and deletes record from store')
  }
  // #668: changed_replay = true resumes with Cursor/After without refetch, and invalid After recovers via SUBSCRIPTION_REPLAY_RESET.
  {
   await post('mutation { CreateNotice(Input: {Id: "n-rep-668", Message: "replay-v1"}) { Success } }')
   const repDocs=compile(schema,[
    `fragment NoticeRepRow on Notice @live { Message }`,
    `query NoticeRepOne { Notice(Id: "n-rep-668") { ...NoticeRepRow } }`,
   ])
   assert.equal(repDocs.live.Notice.startedField,'Started')
   assert.equal(repDocs.live.Notice.afterArg,'After')
   assert.equal(repDocs.live.Notice.cursorField,'Cursor')
   const ws=createWs({url:routerUrl.replace('http:','ws:'),webSocketImpl:WebSocket,connectionParams:{authorization:`Bearer ${token}`},retryAttempts:Infinity})
   const transport=graphqlWsTransport(ws)
   const http=createHttpNetwork({url:routerUrl,headers})
   let reads=0, corruptNextAfter=false, sawReplayReset=false
   const sentVars=[], frames=[]
   const client=createClient({
    network:{execute:(r,o)=>{reads++;return http.execute(r,o)}},
    live:{
     artifacts:repDocs.live,
     ...transport,
     subscribe:(request,sink)=>{
      let req=request
      if(corruptNextAfter&&request.variables?.After) {
       corruptNextAfter=false
       req={...request,variables:{...request.variables,After:'invalid-replay-cursor'}}
      }
      sentVars.push(structuredClone(req.variables))
      return transport.subscribe(req,{
       next:r=>{
        if(r.data?.NoticeChanged) frames.push(r.data.NoticeChanged)
        if((r.errors??[]).some(e=>e.extensions?.code==='SUBSCRIPTION_REPLAY_RESET')) sawReplayReset=true
        sink.next(r)
       },
       error:err=>{
        if(Array.isArray(err)&&err.some(e=>e?.extensions?.code==='SUBSCRIPTION_REPLAY_RESET')) sawReplayReset=true
        sink.error(err)
       },
       complete:()=>sink.complete(),
      })
     },
     debounceMs:0,
     settleMs:false,
     resyncJitterMs:0,
     restart:{minMs:400,maxMs:500},
     onDiagnostic:null,
    },
   })
   const watch=client.watchQuery(repDocs.operations.NoticeRepOne,{})
   const noticeNodeId=encodeNodeId('Notice',['n-rep-668'])
   const updateNoticeDirect=msg=>post('mutation($Input: UpdateNoticeInput!) { UpdateNotice(Id: "n-rep-668", Input: $Input) { Success } }',{Input:{Message:msg}},`${serviceUrl}/graphql`)
   try {
    watch.open()
    await until('#668 initial live',()=>client.liveHealth().types.Notice?.state==='live'&&client.store.get(noticeNodeId)?.fields.get('Message')==='replay-v1')
    assert.equal(reads,1)
    assert.equal(sentVars[0].After,undefined)
    await post('mutation { UpdateNotice(Id: "n-rep-668", Input: {Message: "replay-v2"}) { Success } }')
    await until('#668 cursor received',()=>client.store.get(noticeNodeId)?.fields.get('Message')==='replay-v2'&&frames.some(f=>f?.Notice?.Message==='replay-v2'&&typeof f?.Cursor==='string'&&f.Cursor.length>0))
    const cursor1=frames.findLast(f=>typeof f?.Cursor==='string'&&f.Cursor.length>0).Cursor
    const framesBeforeReload=frames.length
    revision++
    await until('#668 reload ended stream',()=>client.live.status().Notice?.lastEnd?.reason==='reload')
    assert.equal((await updateNoticeDirect('replay-v3')).data.UpdateNotice.Success,true)
    assert.equal((await updateNoticeDirect('replay-v4')).data.UpdateNotice.Success,true)
    await until('#668 replayed events and Started: true',()=>{
     const tail=frames.slice(framesBeforeReload)
     const startedIdx=tail.findIndex(f=>f?.Started===true)
     const replayed=startedIdx>=0?tail.slice(0,startedIdx).filter(f=>f?.Action==='UPDATED'&&typeof f?.Cursor==='string'&&f.Cursor.length>0):[]
     return client.store.get(noticeNodeId)?.fields.get('Message')==='replay-v4'
      &&replayed.length>=2
      &&new Set(replayed.map(f=>f.Cursor)).size>=2
    },15000)
    assert(sentVars.some(v=>v.After===cursor1),`expected resume with After=${cursor1}, sent ${JSON.stringify(sentVars)}`)
    assert.equal(reads,1,`expected replay resume to skip HTTP refetch, got ${reads} reads`)
    // Invalid After triggers real SUBSCRIPTION_REPLAY_RESET -> clears cursor, resubscribes without After, and refetches.
    corruptNextAfter=true
    const reloadBeforeReset=client.live.status().Notice.lastEnd.at
    revision++
    await until('#668 second reload ended stream',()=>client.live.status().Notice?.lastEnd?.reason==='reload'&&client.live.status().Notice.lastEnd.at>reloadBeforeReset)
    assert.equal((await updateNoticeDirect('replay-v5-reset')).data.UpdateNotice.Success,true)
    await until('#668 SUBSCRIPTION_REPLAY_RESET recovery',()=>sawReplayReset&&reads>=2&&client.store.get(noticeNodeId)?.fields.get('Message')==='replay-v5-reset'&&client.liveHealth().types.Notice?.state==='live',15000)
    assert.equal(client.live.status().Notice.backedOff,false)
    assert.equal(client.live.refusedStreams,0)
    assert.equal(sentVars.at(-1).After,undefined,`expected recovery subscription without After, sent ${JSON.stringify(sentVars.at(-1))}`)
   } finally {
    watch.close();client.dispose();await ws.dispose()
    await post('mutation { DeleteNotice(Id: "n-rep-668") { Success } }')
   }
   pass('#668 changed_replay: Cursor/After replays missed events + Started: true without refetch, and invalid After triggers SUBSCRIPTION_REPLAY_RESET recovery')
  }
  // #372: aggregate_source = true resolves <Entity>AggregateResultRow.SourceEntity and refreshes live on external creation.
  {
   const aggRowType=schema.getType('NoticeAggregateResultRow')
   assert(aggRowType&&'getFields' in aggRowType,'expected NoticeAggregateResultRow in schema')
   assert.equal(String(aggRowType.getFields().SourceEntity?.type).replace(/[![\]]/g,''),'Notice')
   const aggDocs=compile(schema,[
    `fragment NoticeAggLive on Notice @live { Message }`,
    `query NoticeSummary { NoticesAggregate(GroupBy: [], Metrics: [{Operator: COUNT}], GroupLimit: 1) { Metrics { Kind Value } } }`,
   ])
   assert.deepEqual(aggDocs.operations.NoticeSummary.lists,['Notice'])
   const ws=createWs({url:routerUrl.replace('http:','ws:'),webSocketImpl:WebSocket,connectionParams:{authorization:`Bearer ${token}`},retryAttempts:Infinity})
   const client=createClient({
    network:createHttpNetwork({url:routerUrl,headers}),
    live:{artifacts:aggDocs.live,...graphqlWsTransport(ws),minRereadMs:0,debounceMs:0,settleMs:false,onDiagnostic:null},
   })
   const watch=client.watchQuery(aggDocs.operations.NoticeSummary,{})
   try {
    watch.open()
    await until('#372 initial aggregate and live',()=>watch.getState().data?.NoticesAggregate?.[0]?.Metrics?.[0]?.Value!=null&&client.liveHealth().types.Notice?.state==='live')
    const beforeCount=Number(watch.getState().data.NoticesAggregate[0].Metrics[0].Value)
    await post('mutation { CreateNotice(Input: {Id: "n-agg-372", Message: "Aggregated"}) { Success } }')
    await until('#372 aggregate live refresh',()=>watch.getState().data?.NoticesAggregate?.[0]?.Metrics?.[0]?.Value===String(beforeCount+1))
   } finally {
    watch.close();client.dispose();await ws.dispose()
    await post('mutation { DeleteNotice(Id: "n-agg-372") { Success } }')
   }
   pass('#372 aggregate_source: NoticeAggregateResultRow.SourceEntity resolves aggregate target and refreshes live on external creation')
  }
  // #371 / #764 / #385: router refusalOutcome, ORM mutation_error_outcome, and mutation_error_codes.
  if(routerAtLeast(0,17,0)) {
   await post('mutation { CreateNotice(Input: {Id: "n-out-371", Message: "Outcome initial"}) { Success } }')
   const outDocs=compile(schema,[
    `mutation UpdateNoticeOutcome($Id: String!, $Input: UpdateNoticeInput!, $Expected: Int) { UpdateNotice(Id: $Id, Input: $Input, ExpectedVersion: $Expected) { Success Error ErrorCode Notice { Id Message RecordVersion } } }`,
   ])
   const unauthClient=createClient({network:createHttpNetwork({url:routerUrl,headers:{authorization:`Bearer ${signToken(-3600)}`}})})
   const authClient=createClient({network:createHttpNetwork({url:routerUrl,headers})})
   try {
    // Router pre-execution refusal (#764 refusalOutcome: true) -> extensions.outcome: "refused", zero reconciliation.
    let routerReconciles=0
    const routerRefused=await unauthClient.mutateOutcome(outDocs.operations.UpdateNoticeOutcome,{Id:'n-out-371',Input:{Message:'Denied'}},{reconcile:async()=>{routerReconciles++}})
    assert.deepEqual(routerRefused.outcome,{status:'refused',reconciliation:'not-needed'})
    assert.equal(routerReconciles,0)
    const routerClassified=classifyError(routerRefused.error)
    assert.equal(routerClassified?.kind,'unauthenticated')
    assert.equal(routerClassified?.code,'UNAUTHENTICATED')
    assert.equal(routerClassified?.writeOutcome,'refused')
    // ORM mutation_error_outcome(true) (#371) -> stale ExpectedVersion carries extensions.outcome: "refused", zero reconciliation.
    let ormReconciles=0
    const ormRefused=await authClient.mutateOutcome(outDocs.operations.UpdateNoticeOutcome,{Id:'n-out-371',Input:{Message:'Stale'},Expected:99},{reconcile:async()=>{ormReconciles++}})
    assert.deepEqual(ormRefused.outcome,{status:'refused',reconciliation:'not-needed'})
    assert.equal(ormReconciles,0)
    const ormClassified=classifyError(ormRefused.error)
    assert.equal(ormClassified?.kind,'conflict')
    assert.equal(ormClassified?.code,'CONFLICT')
    assert.equal(ormClassified?.writeOutcome,'refused')
    // ORM mutation_error_codes (#385) -> Success: false carries ErrorCode: "NOT_FOUND", classified by classifyMutationResult.
    const missing=await authClient.execute(outDocs.operations.UpdateNoticeOutcome,{Id:'missing-notice-385',Input:{Message:'Missing'}})
    assert.deepEqual(missing.errors,[])
    const payload=missing.snapshot.data.UpdateNotice
    assert.equal(payload.Success,false)
    assert.equal(payload.ErrorCode,'NOT_FOUND')
    const mutationClassified=classifyMutationResult(payload)
    assert.equal(mutationClassified?.kind,'not-found')
    assert.equal(mutationClassified?.code,'NOT_FOUND')
   } finally {
    unauthClient.dispose();authClient.dispose()
    await post('mutation { DeleteNotice(Id: "n-out-371") { Success } }')
   }
   pass('#371/#764/#385 refusalOutcome, mutation_error_outcome and mutation_error_codes: refused outcomes skip reconciliation and Success: false carries NOT_FOUND')
  }
 }
 // #669 / #676: Persisted documents (documentId) with formatPersistedManifest against a real non-strict router on port base.
 if(routerAtLeast(0,17,0)) {
  await post('mutation { CreateWidget(Input: {Id: "w-persisted-1", Name: "Persisted v1"}) { Success } }')
  const persistedDocs=compile(schema,[
   `fragment PersistedWidgetRow on Widget @live { Name }`,
   `query PersistedWidgetOne { Widget(Id: "w-persisted-1") { ...PersistedWidgetRow } }`,
   `mutation PersistedWidgetUpdate($Name: String!) { UpdateWidget(Id: "w-persisted-1", Input: {Name: $Name}) { Success Widget { Id Name RecordVersion } } }`,
  ])
  const manifestPath=`${scratch}/persisted-manifest.json`
  await writeFile(manifestPath,formatPersistedManifest(persistedDocs))
  const persistedRouterUrl=`http://127.0.0.1:${base}/graphql`
  await writeFile(`${scratch}/router-persisted.json`,JSON.stringify({
   listener:`127.0.0.1:${base}`,
   graphqlPath:'/graphql',
   introspection:true,
   refusalOutcome:true,
   persistedDocuments:{path:manifestPath,strict:false},
   nodeLookup:{},
   authentication:{jwksUrl:`${frontUrl}/jwks`,issuer:'https://conformance.local',audiences:['graphql-router'],allowInsecureLoopbackJwks:true},
   subscriptions:{maxOperationsPerConnection:32},
   schemaPollIntervalMs:200,
   gracefulShutdownTimeoutSeconds:1,
   subgraphs:[
    {name:'widgets',graphqlUrl:`${serviceUrl}/graphql`,sdlUrl:`${frontUrl}/sdl`,protocolUrl:`${frontUrl}/.well-known/graphql-router`},
    {name:'remote',graphqlUrl:`${remoteUrl}/graphql`,sdlUrl:`${remoteUrl}/sdl`,protocolUrl:`${remoteUrl}/.well-known/graphql-router`},
   ],
  }))
  const persistedRouter=child(process.env.ROUTER_BIN,['--config',`${scratch}/router-persisted.json`])
  const httpBodies=[]
  const persistedClient=createClient({
   network:createHttpNetwork({
    url:persistedRouterUrl,
    headers,
    persisted:'documentId',
    fetch:(url,init)=>{httpBodies.push(JSON.parse(init.body));return fetch(url,init)},
   }),
  })
  let persistedRawWs
  try {
   await until('persisted router ready',async()=>{if(persistedRouter.exitCode!==null)throw Error(`Persisted router exited ${persistedRouter.exitCode}`);try{return !!(await post('{__typename}',{},persistedRouterUrl)).data}catch{return false}})
   // Query via createHttpNetwork({ persisted: "documentId" }) sends only documentId, no query text.
   const loaded=await persistedClient.query(persistedDocs.operations.PersistedWidgetOne,{})
   assert.equal(readFragment(persistedDocs.fragments.PersistedWidgetRow,loaded.data.Widget).Name,'Persisted v1')
   assert(httpBodies.some(b=>b.documentId===persistedDocs.operations.PersistedWidgetOne.hash&&!('query' in b)),`expected HTTP documentId without query, got ${JSON.stringify(httpBodies)}`)
   // Raw graphql-transport-ws subscribe with documentId resolves the manifest live stream.
   persistedRawWs=await raw(persistedRouterUrl)
   const subId='persisted-live-1'
   persistedRawWs.ws.send(JSON.stringify({id:subId,type:'subscribe',payload:{operationName:persistedDocs.live.Widget.operation.name,documentId:persistedDocs.live.Widget.operation.hash,variables:{Keys:['w-persisted-1']}}}))
   await sleep(300)
   // Mutation via createHttpNetwork({ persisted: "documentId" }) confirms and triggers the live event.
   const updated=await persistedClient.mutateOutcome(persistedDocs.operations.PersistedWidgetUpdate,{Name:'Persisted v2'})
   assert.equal(updated.outcome.status,'confirmed')
   assert(httpBodies.some(b=>b.documentId===persistedDocs.operations.PersistedWidgetUpdate.hash&&!('query' in b)),`expected mutation documentId without query, got ${JSON.stringify(httpBodies)}`)
   await until('#669 live update over persisted WS subscription',()=>persistedRawWs.frames.some(f=>f.id===subId&&f.type==='next'&&f.payload?.data?.WidgetChanged?.Widget?.Name==='Persisted v2'))
   // Unknown documentId is refused with PERSISTED_DOCUMENT_NOT_FOUND and extensions.outcome: "refused".
   let unknownReconciles=0
   const unknown=await persistedClient.mutateOutcome({...persistedDocs.operations.PersistedWidgetUpdate,hash:'0'.repeat(64)},{Name:'Never'},{reconcile:async()=>{unknownReconciles++}})
   assert.deepEqual(unknown.outcome,{status:'refused',reconciliation:'not-needed'})
   assert.equal(unknownReconciles,0)
   const unknownClassified=classifyError(unknown.error)
   assert.equal(unknownClassified?.kind,'invalid-input')
   assert.equal(unknownClassified?.code,'PERSISTED_DOCUMENT_NOT_FOUND')
   assert.equal(unknownClassified?.writeOutcome,'refused')
  } finally {
   persistedRawWs?.ws.close()
   persistedClient.dispose()
   if(persistedRouter.exitCode===null) await new Promise(r=>{persistedRouter.once('exit',r);persistedRouter.kill('SIGKILL')})
   await post('mutation { DeleteWidget(Id: "w-persisted-1") { Success } }')
  }
  pass('#669/#676 persisted documents (documentId): formatPersistedManifest works over HTTP and WebSocket in non-strict mode, and unknown documentId returns refused PERSISTED_DOCUMENT_NOT_FOUND')
 }
 const deletion=await raw(), del=deletion.subscribe(stream())
 await sleep(200)
 await post('mutation { DeleteWidget(Id: "w2") { Success } }')
 await sleep(200);assert.equal(deletion.frames.filter(f=>f.id===del).length,0)
 await fetch(`${serviceUrl}/preimage`,{method:'POST'})
 await create('delete-me','Temporary');await sleep(100)
 await post('mutation { DeleteWidget(Id: "delete-me") { Success } }')
 await until('delete preimage',()=>deletion.frames.some(f=>f.payload?.data?.WidgetChanged?.Action==='DELETED'))
 deletion.ws.close();pass('DELETED suppressed without grant, delivered with can_read_deleted_preimage')
 // A parent deleted directly is removed, on the same generated stream that keeps it for a child delete.
 {
  await post('mutation { CreateVendor(Input: {Id: "gone", Name: "Gone"}) { Success } }')
  const socket=createWs({url:routerUrl.replace('http','ws'),webSocketImpl:WebSocket,connectionParams:{authorization:`Bearer ${token}`}})
  const transport=graphqlWsTransport(socket)
  const client=createClient({network:createHttpNetwork({url:routerUrl,headers}),live:{artifacts:parents.live,...transport,onDiagnostic:null}})
  const gone=client.watchQuery(parents.operations.OneVendor,{Id:'gone'});gone.open()
  const goneId=encodeNodeId('Vendor',['gone'])
  await until('direct delete stream',()=>client.live.status().Vendor?.subscriptions>=1&&client.store.get(goneId))
  await sleep(1000)
  assert.equal(client.live.status().Vendor.lastEventAt,null)
  await post('mutation { DeleteVendor(Id: "gone") { Success } }')
  await until('direct delete event',()=>client.live.status().Vendor.lastEventAt!==null)
  assert(!client.store.get(goneId)||gone.getState().data?.Vendor==null,'a direct delete removes the record')
  gone.close();client.dispose();await socket.dispose()
  pass('a direct delete of a parent removes the record')
 }
 const deleteDocs = compile(schema, [`fragment DeletedRow on Widget @live { Name }`, `query DeleteList { Widgets { Edges { Node { ...DeletedRow } } } }`])
 await create('held-delete', 'Held delete')
 const deleteWs = createWs({url:routerUrl.replace('http','ws'), webSocketImpl:WebSocket, connectionParams:{authorization:`Bearer ${token}`}})
 const deleteClient = createClient({ network:createHttpNetwork({url:routerUrl,headers}), store:{deletedRecords:'omit'}, live:{artifacts:deleteDocs.live,...graphqlWsTransport(deleteWs),minRereadMs:0,debounceMs:0,settleMs:false,onDiagnostic:null} })
 const deleteQuery=deleteClient.watchQuery(deleteDocs.operations.DeleteList,{})
 deleteQuery.open()
 await until('held delete loaded',()=>deleteQuery.getState().data?.Widgets.Edges.some(e=>readFragment(deleteDocs.fragments.DeletedRow,e.Node)?.Name==='Held delete'))
 const deleteRef=deleteQuery.getState().data.Widgets.Edges.find(e=>readFragment(deleteDocs.fragments.DeletedRow,e.Node)?.Name==='Held delete').Node
 await sleep(300)
 await post('mutation { DeleteWidget(Id: "held-delete") { Success } }')
 await until('held delete fragment',()=>readFragment(deleteDocs.fragments.DeletedRow,deleteRef,{deleted:'null'})===null)
 await until('held delete list',()=>deleteQuery.getState().data.Widgets.Edges.every(e=>readFragment(deleteDocs.fragments.DeletedRow,e.Node)?.Name!=='Held delete'))
 assert.equal(deleteClient.store.get(encodeNodeId('Widget',['held-delete'])),undefined)
 deleteQuery.close();deleteClient.dispose();await deleteWs.dispose()
 pass('R16 real direct delete removes held record and list node; old reference reads null')
 for(const synchronous of [true,false]) {
  for(let repeat=0;repeat<8;repeat++) {
   for(const scenario of ['reload','kill','refuse']) {
    console.log(`RUN ws synchronous=${synchronous} repeat=${repeat+1} ${scenario}`)
    class Socket extends WebSocket { constructor(url,protocols){super(url,protocols,{allowSynchronousEvents:synchronous})} }
    if(scenario==='refuse')await fetch(`${serviceUrl}/refuse`,{method:'POST'})
    const ws=createWs({url:routerUrl.replace('http','ws'),webSocketImpl:Socket,connectionParams:{authorization:`Bearer ${token}`},retryAttempts:1,retryWait:()=>sleep(100)})
    const transport=graphqlWsTransport(ws)
    let reads=0
    const network=createHttpNetwork({url:routerUrl,headers})
    const c=createClient({network:{execute:(r,o)=>{reads++;return network.execute(r,o)}},live:{artifacts:compiled.live,...transport,onDiagnostic:null,refusalBackoff:{ms:500},restart:{minMs:100,maxMs:500}}})
    const q=c.watchQuery(query,{});q.open()
    try {
    const shown=()=>c.store.get(encodeNodeId('Widget',['w1']))?.fields.get('Name')
    await until('initial read',()=>shown()!=null)
    await sleep(300)
    const marker=`${synchronous}-${repeat}-${scenario}`
    if(scenario==='reload') { revision++;await until('reload observed by client',()=>c.live.status().Widget?.lastEnd?.reason==='reload');await updateDirect(marker) }
    else if(scenario==='refuse'){await until('refused health',()=>c.live.status().Widget?.lastRefusal!=null);await update(marker);await fetch(`${serviceUrl}/accept`,{method:'POST'})}
    else {await stopRouter();await updateDirect(marker);await sleep(600);await startRouter()}
    await until('recovery reread',()=>shown()===marker,20000)
    await sleep(300);await update(marker+'-event')
    try {await until('post-recovery event',()=>shown()===marker+'-event',10000)}catch(e){console.error({scenario,synchronous,repeat,health:c.liveHealth(),status:c.live.status(),shown:shown(),reads});throw e}
    assert(reads>=2)
    } catch(e) { failures.push(`ws synchronous=${synchronous} repeat=${repeat+1} ${scenario}: ${e.message}`);console.error('FAIL',failures.at(-1)) } finally {q.close();c.dispose();await ws.dispose()}
   }
  }
  if(!failures.some(f=>f.startsWith(`ws synchronous=${synchronous}`)))pass(`8 reload + 8 router-kill + 8 refusal recoveries, ws allowSynchronousEvents=${synchronous}`)
 }
 const expiry = String(Date.now()/1000 + 3)
 await update(expiry)
 const lifetimeQuery=compile(schema,[`query Lifetime { Widget(Id: "w1") { Name } }`],{lifetimes:{Widget:{field:'Name',format:'unix-seconds'}}}).operations.Lifetime
 const lifetimeNetwork=createHttpNetwork({url:routerUrl,headers});let lifetimeReads=0
 const lifetimeClient=createClient({network:{execute:(...args)=>{lifetimeReads++;return lifetimeNetwork.execute(...args)}}})
 const lifetimeWatch=lifetimeClient.watchQuery(lifetimeQuery,{});lifetimeWatch.open();await lifetimeWatch.refetch()
 assert.equal(lifetimeWatch.getState().status,'ready');assert.equal(lifetimeWatch.getState().data?.Widget?.Name,expiry)
 assert.equal(lifetimeWatch.getState().lifetime,undefined)
 try {await until('lifetime expiry',()=>lifetimeWatch.getState().lifetime==='expired' && lifetimeReads>=2)}
 catch(e){const {status,lifetime,error}=lifetimeWatch.getState();console.error({expiry,now:Date.now()/1000,status,lifetime,error:error?.message,reads:lifetimeReads});throw e}
 lifetimeWatch.close();lifetimeClient.dispose();pass('explicit String lifetime expires and holders re-read')
 await liveSettingCheck({schema,scratch,routerUrl,token,post,until,sleep})
 await doctorChecks({schema,scratch,routerUrl,token,post})
 try {await browserRecovery({scratch,compiled,query,routerUrl,frontUrl,token,reload:()=>revision++,stopRouter,startRouter,updateDirect,update,until,sleep})}catch(e){failures.push(`Browser: ${e.message}`);console.error(e)}
 if(failures.length)throw Error(`Conformance failures:\n${failures.join('\n')}`)
 console.log(`PASS ${passed} groups against ${process.env.GRAPHQL_ORM_TAG??'graphql-orm-v0.90.1'} / real router`)
} finally {
 for(const s of sockets)s.terminate()
 for(const p of children)p.kill('SIGKILL')
 front.closeAllConnections();front.close();remote.closeAllConnections();remote.close()
}
