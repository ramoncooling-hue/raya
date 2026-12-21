import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';import vm from 'node:vm';
import {DatabaseSync} from 'node:sqlite';import {createHash} from 'node:crypto';
import {TaskGraph} from '../src/task-graph.mjs';
import {LocalReceiptV2} from '../src/local-receipt-v2.mjs';
const hash=s=>createHash('sha256').update(s).digest('hex');
const html=fs.readFileSync(new URL('../public/index.html',import.meta.url),'utf8');
const render=html.match(/      function managedReviewAssignmentText\([\s\S]*?\n      }/)[0];
const label=node=>vm.runInNewContext(render+';managedReviewAssignmentText(node)',{node});
function fixture(fn){
 const db=new DatabaseSync(':memory:'), graph=new TaskGraph({db});
 const j=new LocalReceiptV2({db,graph});
 const a={root:'synthetic-demo',run:'synthetic-demo',task:'synthetic-task',session:'synthetic-session',workspace:'02',worker:'Gemini',criteria:'isolated fixture'};
 graph.submitPlan({workspaceId:'02',tasks:[{id:a.task,title:'isolated ordinary review',assignee:a.worker}]});
 graph.startOrDispatchRun({taskId:a.task,runId:a.run,agent:a.worker,sessionRef:a.session});
 graph.recordEvent({eventId:'st',runId:a.run,taskId:a.task,type:'started',source:'control-tower'});
 graph._inTransaction(()=>j.register({...a,startEvent:'st'}));
 graph.recordEvent({eventId:'dl',runId:a.run,taskId:a.task,type:'delivered',source:'control-tower-lifecycle'});
 const artifactSha256=hash('synthetic result'), attempt=j.attempt(a.run)
 const delivery=j.delivery(attempt,'dl',{outputVersion:'sha256:'+artifactSha256,artifactSha256,
   deliveryId:'delivery-1',nativeSid:'sidebar.conversation.c_fixture',nativeReceiptId:'native-1'})
 const project=()=>j.project({id:a.run,workspaceId:a.workspace,nodes:[],accepted:false}).receiptFlow;
 const assign=()=>j.assign(attempt,{reviewer:'DSH',delivery});
 const snapshot=()=>JSON.stringify(j.facts(a.run));
 try{return fn({project,assign,snapshot,artifactSha256})}finally{db.close()}
}
const getAssignment=p=>p.nodes.filter(x=>x.phase==='review_assigned');
test('no assignment never claims a reviewer',()=>fixture(({project})=>{
 const p=project();assert.deepEqual(getAssignment(p),[]);assert.equal(p.reviewerAvailability,'not_connected');
}));
test('assignment alone is visible while waiting; lost connection stays unconfirmed and appends no outcome',()=>fixture(({project,assign,snapshot})=>{
 const handoff=assign(), initial=snapshot();let p=project(),[n]=getAssignment(p);
 assert.equal(n.actor,'DSH');assert.equal(n.assignmentId,handoff.binding.assignmentId);
 assert.equal(n.reviewAssignmentState,'awaiting_start');assert.equal(p.reviewerAvailability,'waiting_for_native');
 assert.equal(p.headerPhase,'delivered_pending_review');assert.equal(p.readState,'not_yet_available');
 assert.equal(n.artifactSha256,undefined);assert.equal(n.criteriaSha256,undefined);
 assert.equal(label(n).label,'\u5df2\u5206\u914d\u9a8c\u6536 \u00b7 \u7b49\u5f85\u5f00\u6d4b\u56de\u6267');
 handoff.abort();
 p=project();[n]=getAssignment(p);assert.equal(n.reviewAssignmentState,'connection_unknown');
 assert.equal(p.reviewerAvailability,'connection_unknown');assert.equal(p.required.passed,0);
 assert.ok(!p.nodes.some(x=>['review_started','review_passed','review_returned'].includes(x.phase)));
 assert.equal(label(n).label,'\u5df2\u5206\u914d\u9a8c\u6536 \u00b7 \u5f00\u6d4b\u672a\u786e\u8ba4');
 assert.equal(snapshot(),initial,'only view state changes; durable facts unchanged');
}));
test('starting and reviewing are separate; disconnected historical start remains factual',()=>fixture(({project,assign,snapshot})=>{
 const handoff=assign();assert.equal(handoff.started('dsh-synthetic'),true);
 let p=project();assert.equal(p.headerPhase,'testing');
 assert.equal(getAssignment(p)[0].reviewAssignmentState,'started');
 assert.ok(p.nodes.some(x=>x.phase==='review_started'));
 const before=snapshot();handoff.abort();p=project();
 assert.equal(p.headerPhase,'delivered_pending_review');
 assert.equal(getAssignment(p)[0].reviewAssignmentState,'started_connection_unknown');
 assert.ok(p.nodes.some(n=>n.phase==='review_started'));assert.equal(p.required.passed,0);assert.equal(snapshot(),before);
}));
test('a genuine review proof produces a verdict without replacing the assignment',()=>fixture(({project,assign,artifactSha256})=>{
 const handoff=assign();const sid='dsh-synthetic';assert.equal(handoff.started(sid),true);
 const fields=['taskId','runId','assignmentId','deliveryId','outputVersion','criteriaSha256'];
 const reply=JSON.stringify({...Object.fromEntries(fields.map(k=>[k,handoff.binding[k]])),verdict:'pass',reason:null});
 assert.equal(handoff.conclude({sid,stopReason:'end_turn',reply,currentArtifactSha256:artifactSha256}),true);
 const p=project();assert.equal(p.headerPhase,'technical_complete');assert.equal(p.readState,'awaiting_read');
 assert.equal(getAssignment(p)[0].reviewAssignmentState,'result_recorded');
 assert.strictEqual(getAssignment(p)[0].currentForAssignment,false);
 assert.deepEqual(p.nodes.slice(-3).map(x=>x.phase),['review_assigned','review_started','review_passed']);
}));
