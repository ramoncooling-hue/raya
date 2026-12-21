import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'

const html = readFileSync(new URL('../public/index.html',import.meta.url),'utf8')
function fixture() {
  const requests=[]
  const ctx=vm.createContext({
    API_BASE:'', state:{connected:true,runs:[],layoutMode:'wide'},
    localStorage:{getItem(){return null},setItem(){}},
    getWorkspacesList:()=>[{id:'02'}], renderAll(){},
    esc:t=>String(t??'').replaceAll('<','&lt;'), document:{addEventListener(){}},
    fetch:(url,opts)=>new Promise(resolve=>requests.push({url,opts,respond:(data,status=200)=>resolve({ok:status===200,status,json:async()=>data})}))
  })
  vm.runInContext(html.slice(html.indexOf('function matterEscape('),html.indexOf('function renderOverview() {')),ctx)
  return {requests,ctx,view:()=>ctx.focusPanel(true),click:(kind,matter='raya')=>ctx.handleFocus('matter-'+kind,{dataset:{matter}})}
}
const tick=()=>new Promise(resolve=>setImmediate(resolve))
const snapshot={workspaceId:'02',matterId:'raya',summary:'测试<em>',next:'继续讨论',version:2,evidence:['测试证据'],restrictions:['保留约束']}
const latest={ok:true,latestVersion:2,snapshot}
test('打开事项只读一次，版本提要取自快照，重绘和查看不写入',async()=>{
  const {click,view,requests}=fixture()
  click('open')
  assert.equal(requests.length,1)
  assert.match(requests[0].url,/workspaceId=02&matterId=raya/)
  requests[0].respond(latest)
  await tick()
  assert.match(view(),/1\s*\/\s*3/)
  assert.match(view(),/与快照不同/)
  click('brief')
  assert.match(view(),/测试&lt;em>/)
  assert.match(view(),/保留约束/)
  assert.match(view(),/测试证据/)
  assert.match(view(),/只讨论/)
  assert.equal(requests.length,1)
})
test('刷新失败、版本冲突或历史浏览期间不可续用旧版',async()=>{
  const {click,view,requests}=fixture()
  click('open')
  assert.equal(requests.length,1)
  requests[0].respond(latest); await tick()
  click('snap-prev')
  requests[1].respond({...latest,snapshot:{...snapshot,version:1}}); await tick()
  click('snap-save')
  assert.equal(requests.length,2)
  assert.doesNotMatch(view(),/续聊提要/)
  click('snap-read')
  requests[2].respond(latest); await tick()
  click('snap-save')
  assert.deepEqual(JSON.parse(requests[3].opts.body).restrictions,['保留约束'])
  requests[3].respond({code:'VERSION_CONFLICT'},409); await tick()
  assert.doesNotMatch(view(),/续聊提要/)
  click('snap-read')
  requests[4].respond({},503); await tick()
  click('snap-save')
  assert.equal(requests.length,5)
  assert.doesNotMatch(view(),/续聊提要/)
})
test('跨事项迟到响应不串页，错误归属的响应不可保存',async()=>{
  const {click,view,requests}=fixture()
  click('open')
  click('open','media')
  assert.equal(requests.length,2)
  requests[1].respond(latest); requests[0].respond(latest)
  await tick()
  click('snap-save','media')
  assert.equal(requests.length,2)
  assert.doesNotMatch(view(),/测试证据|续聊提要/)
  assert.match(view(),/新媒体工作流/)
})
test('权重决定进度，决策卡只查阅有明确审批内容的原票',()=>{
  const {ctx}=fixture()
  const item={stage:'验证',percent:40,milestones:[{label:'设计',done:true,weight:40},{label:'验证',weight:60}]}
  assert.match(ctx.stageMeter(item,true),/40%/)
  assert.equal(ctx.matterDecision({...item,concern:'',runs:[]}), '')
  const decision=ctx.matterDecision({...item,concern:'需确认',runs:[
    {id:'complete',accepted:true},{id:'gate',receiptFlow:{activeApprovals:[{summary:'确定本机范围吗？'}]}}
  ]})
  assert.match(decision,/确定本机范围吗？/)
  assert.match(decision,/data-action="wall-open-detail" data-run="gate"/)
  assert.doesNotMatch(decision,/approve-node|reject-node|dispatch/)
})
test('事项只消除已逐项处置的失败提醒，不更改正式回执或漏掉新失败和审批',()=>{
  const {ctx}=fixture()
  const run={unresolvedErrorCount:2,receiptFlow:{headerPhase:'blocked',entryMode:'local-receipt-v2',
    nodes:['a','b'].map(runId=>({runId,phase:'execution_failed',currentForWorkItem:true}))},
    nodes:['a','b'].map(runId=>({runId,status:'failed',eventType:'failed',resolvedStatus:'ignored'}))}
  const original=JSON.stringify(run)
  assert.equal(ctx.matterClassifyRun(run),'other')
  assert.equal(JSON.stringify(run),original)
  run.receiptFlow.activeApprovals=[{title:'需要决定'}]
  assert.equal(ctx.matterClassifyRun(run),'decision')
  run.nodes.pop()
  assert.equal(ctx.matterClassifyRun(run),'blocked')
  run.nodes.push({...run.nodes[0],runId:'c'})
  assert.equal(ctx.matterClassifyRun(run),'blocked')
  run.nodes[1].runId='b'
  run.nodes[1].resolvedStatus=null
  assert.equal(ctx.matterClassifyRun(run),'blocked')
  run.nodes[1].resolvedStatus='healed'
  run.unresolvedErrorCount=3
  assert.equal(ctx.matterClassifyRun(run),'blocked')
})
