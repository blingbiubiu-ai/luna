import {afterEach, beforeEach, expect, test} from "bun:test";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DataConnection} from "../../src/data";
import * as schema from "../../src/data/schema";
import {setLunaHome} from "../../src/shared";
import {NativeTaskProgress, type CotRequest} from "../../extensions/channels/feishu/messaging/native-task-progress";
import {nativeProgressEntries} from "../../src/messaging/notifications/feishu-task-updater";
import {LiveProgress} from "../../src/messaging/notifications/live-progress";
import type {NormalizedInboundMessage} from "../../src/channels";
import type {OutboundChannelOperation} from "../../src/channels/outbound";
let home: string;
let connection: DataConnection<typeof schema>;
let calls: CotRequest[];
beforeEach(() => {home=mkdtempSync(join(tmpdir(),"native-progress-"));setLunaHome(home);connection=new DataConnection(schema);calls=[];});
afterEach(() => {connection.close();rmSync(home,{recursive:true,force:true});});
const inbound: NormalizedInboundMessage = {id:"om_anchor",channel:{type:"feishu",id:"test"},surface:{externalId:"oc_chat",kind:"group"},thread:{externalId:"om_anchor",rootMessageExternalId:"om_anchor"},sender:{externalId:"user",kind:"user"},text:"",mentions:[],addressing:{addressedToBot:true,reason:"p2p"}};
const operation: Omit<OutboundChannelOperation,"id"|"channelId"> = {replyMode:"reply_in_thread",sessionId:"session",targetMessageId:"om_anchor",idempotencyKey:"create",statusCardStyle:"native",statusCardState:"active",statusCard:{taskId:"task",title:"调查问题",status:"running"},nativeProgress:[{id:"one",text:"查看代码"},{id:"tool",text:"调用工具",toolName:"Read"}],content:""};
const request = async (req: CotRequest) => {calls.push(req);return {code:0,data:{cot_id:"cot",message_id:"om_progress"}};};
const adapter = () => new NativeTaskProgress(connection.db,"test",request);
const events = () => calls.flatMap(call => (call.data?.events ?? []) as {event_type:string;content:string}[]);
test("live tools render individual native nodes before public text without tool summary writes", async () => {
  const summaries: string[] = [];
  let created=false;
  const progress = new LiveProgress({persist: summary => {summaries.push(summary);return summary;},transient:event=>event.text,
    send: async (_,nativeProgress) => {await adapter().send(inbound,{...operation,
      ...(created?{replyMode:"update_status_card",targetMessageId:"om_progress"}:{}),nativeProgress:[...nativeProgress]});created=true;},
    onError: error => {throw error;}});
  progress.toolStart("read", "Read", "读取配置"); progress.toolResult("read", false);
  progress.toolStart("bash", "Bash", "检查远程编译"); progress.toolResult("bash", false);
  progress.summary("已确认编译通过。"); await progress.close();
  expect(summaries).toHaveLength(1);
  expect(summaries[0]).toBe("已确认编译通过。");
  const starts=events().filter(e=>e.event_type==="TOOL_CALL_START");
  expect(starts).toHaveLength(2);
  expect(JSON.parse(starts[0]!.content)).toMatchObject({title:"读取配置",icon:"read"});
  expect(JSON.parse(starts[1]!.content)).toMatchObject({title:"检查远程编译",icon:"bash"});
  expect(events().some(e=>e.content.includes("工具进度："))).toBe(false);
  expect(events().findIndex(e=>e.content.includes("已确认编译通过"))).toBeGreaterThan(events().findIndex(e=>e.event_type==="TOOL_CALL_RESULT"));
});
test("large Native histories are batched and bounded while terminal delivery retains room", async () => {
  const entries = Array.from({length: 1_000}, (_, i) => ({id:`large-${i}`,text:`步骤 ${i}：${"正文".repeat(200)}`}));
  await adapter().send(inbound,{...operation,nativeProgress:entries});
  const before = calls.length;
  expect(events().filter(e => e.content.includes("进度已达到展示上限"))).toHaveLength(1);
  const visible = events().filter(e => e.event_type === "REASONING_MESSAGE_CONTENT").length;
  expect(visible).toBeGreaterThan(94);
  expect(visible).toBeLessThan(300);
  for (const req of calls.filter(c => c.method === "PUT")) expect(Buffer.byteLength(JSON.stringify(req.data))).toBeLessThanOrEqual(8 * 1024);
  await adapter().send(inbound,{...operation,replyMode:"update_status_card",targetMessageId:"om_progress",nativeProgress:entries});
  expect(calls.length).toBe(before);
  await adapter().send(inbound,{...operation,replyMode:"update_status_card",targetMessageId:"om_progress",nativeProgress:entries,
    statusCardState:"terminal",statusCard:{taskId:"task",status:"failed"},content:"执行失败原因"});
  expect(events().some(e => e.content.includes("执行失败原因"))).toBe(true);
  expect(calls.at(-1)?.params?.reason).toBe("error");
  const total = calls.filter(c => c.method === "PUT").reduce((n,c) => n + Buffer.byteLength(JSON.stringify(c.data!.events)),0);
  expect(total).toBeLessThanOrEqual(256 * 1024);
});
test("short Native progress retains 300 ordinary entries and one budget notice", async () => {
  await adapter().send(inbound,{...operation,nativeProgress:Array.from({length:400},(_,i)=>({id:`short-${i}`,text:`步骤 ${i}`}))});
  expect(events().filter(e=>e.event_type === "REASONING_MESSAGE_CONTENT")).toHaveLength(301);
  expect(events().filter(e=>e.content.includes("进度已达到展示上限"))).toHaveLength(1);
  const checkpoint = connection.db.select().from(schema.nativeProgressDeliveries).get()!;
  expect(checkpoint.state.progressBudget).toMatchObject({entries:300,exhausted:true});
});
test("results update existing tools without consuming another display slot, even after the node limit", async () => {
  const entries: Array<NonNullable<OutboundChannelOperation["nativeProgress"]>[number]> = [];
  const toolStarts: Array<NonNullable<OutboundChannelOperation["nativeProgress"]>[number]> = [];
  for (let g = 0; g < 80; g++) {
    entries.push({id: `step-${g}`, text: `阶段 ${g}`});
    for (let j = 0; j < 3; j++) {
      const idx = g * 3 + j;
      const start = {id:`call-${idx}:start`,toolCallId:`call-${idx}`,toolName:"Bash",toolPhase:"start" as const,text:"执行命令"};
      entries.push(start);
      toolStarts.push(start);
    }
  }
  await adapter().send(inbound,{...operation,nativeProgress:entries});
  const startedCount = events().filter(e=>e.event_type === "TOOL_CALL_START").length;
  expect(startedCount).toBeGreaterThan(200);
  const update = {...operation,replyMode:"update_status_card" as const,targetMessageId:"om_progress",nativeProgress:
    toolStarts.slice(0, startedCount).map(e=>({...e,id:e.id.replace(":start",":result"),toolPhase:"result" as const,text:"工具调用已结束"}))};
  await adapter().send(inbound,update);
  expect(events().filter(e=>e.event_type === "TOOL_CALL_START")).toHaveLength(startedCount);
  expect(events().filter(e=>e.event_type === "TOOL_CALL_RESULT")).toHaveLength(startedCount);
  expect(events().filter(e=>e.content.includes("进度已达到展示上限"))).toHaveLength(1);
  expect(connection.db.select().from(schema.nativeProgressDeliveries).get()!.state.progressBudget?.entries).toBe(300);
});
test("caps displayed tools at 3 per reasoning group with an ellipsis and resets after the next message", async () => {
  const group1 = Array.from({length: 8}, (_, i) => ({id: `g1-${i}:start`, toolCallId: `g1-${i}`, toolName: "Bash", toolTitle: `命令 ${i}`, toolPhase: "start" as const, text: `命令 ${i}`}));
  const group1Results = Array.from({length: 8}, (_, i) => ({id: `g1-${i}:result`, toolCallId: `g1-${i}`, toolPhase: "result" as const, text: "工具调用已结束"}));
  const group2 = Array.from({length: 6}, (_, i) => ({id: `g2-${i}:start`, toolCallId: `g2-${i}`, toolName: "Read", toolTitle: `读取 ${i}`, toolPhase: "start" as const, text: `读取 ${i}`}));
  await adapter().send(inbound, {...operation, nativeProgress: [
    ...group1,
    ...group1Results,
    {id: "msg-next", text: "第一阶段查完了，进入下一步。"},
    ...group2,
  ]});
  const starts = events().filter(e => e.event_type === "TOOL_CALL_START").map(e => JSON.parse(e.content) as {title: string; parentMessageId: string});
  // Group 1: 3 real tools + 1 ellipsis = 4; Group 2: 3 real tools + 1 ellipsis = 4 -> 8 total.
  expect(starts).toHaveLength(8);
  expect(starts[3]!.title).toBe("任务处理中");
  expect(starts[7]!.title).toBe("任务处理中");
  expect(starts[4]!.title).toBe("读取 0");
  expect(starts[4]!.parentMessageId).toContain("msg-next");
  // Group 1 results close only the 3 displayed tools (+ 2 ellipsis tool results).
  expect(events().filter(e => e.event_type === "TOOL_CALL_RESULT")).toHaveLength(5);
});
test("native thread snapshots append only new public entries across adapter restart and complete once",async()=>{
  const first = await adapter().send(inbound,operation);
  expect(first).toMatchObject({id:"om_progress",threadId:"om_anchor",rootMessageId:"om_anchor"});
  expect(calls[0]?.data).toEqual({receive_id:"oc_chat",origin_message_id:"om_anchor",reply_in_thread:true});
  await adapter().send(inbound,operation);
  expect(calls.filter(c=>c.method==="POST")).toHaveLength(1);
  const update={...operation,replyMode:"update_status_card" as const,targetMessageId:first.id,idempotencyKey:"update",nativeProgress:[...operation.nativeProgress!,{id:"two",text:"找到原因"}]};
  await adapter().send(inbound,update);
  expect(events().filter(e=>e.event_type==="TOOL_CALL_START")).toHaveLength(1);
  expect(events().filter(e=>e.content.includes("找到原因"))).toHaveLength(1);
  expect(events().some(e=>e.event_type==="REASONING_MESSAGE_CONTENT" && e.content.includes("调查问题"))).toBe(false);
  const terminal={...update,statusCardState:"terminal" as const,statusCard:{...operation.statusCard!,status:"completed"},content:"处理完成。"};
  await adapter().send(inbound,terminal);
  await adapter().send(inbound,terminal);
  expect(events().filter(e=>e.event_type==="RUN_FINISHED")).toHaveLength(1);
  expect(events().filter(e=>e.event_type==="REASONING_END")).toHaveLength(1);
  expect(calls.filter(c=>c.url.includes("/complete/"))).toHaveLength(0);
  expect(events().some(e=>e.content.includes("处理完成"))).toBe(false);
});
test("ambiguous create is quarantined across restart instead of duplicating messages",async()=>{
  let count=0;
  const lost=new NativeTaskProgress(connection.db,"test",async()=>{count++;throw Error("timeout");});
  await expect(lost.send(inbound,operation)).rejects.toThrow("timeout");
  await expect(adapter().send(inbound,operation)).rejects.toThrow("outcome is unknown");
  expect(count).toBe(1);expect(calls).toHaveLength(0);
  await adapter().send(inbound,{...operation,idempotencyKey:"replacement"});
  expect(calls[0]?.method).toBe("POST");
});
test("known provider rejection retries; ambiguous append can still close with error",async()=>{
  const rejected=new NativeTaskProgress(connection.db,"test",async()=>({code:999,msg:"denied"}));
  await expect(rejected.send(inbound,operation)).rejects.toThrow("denied");
  await adapter().send(inbound,operation);
  const update={...operation,replyMode:"update_status_card" as const,targetMessageId:"om_progress",idempotencyKey:"append",nativeProgress:[{id:"next",text:"进度"}]};
  const lost=new NativeTaskProgress(connection.db,"test",async()=>{throw Error("timeout");});
  await expect(lost.send(inbound,update)).rejects.toThrow("timeout");
  await expect(adapter().send(inbound,update)).rejects.toThrow("outcome is unknown");
  await adapter().send(inbound,{...update,statusCardState:"terminal",statusCard:{taskId:"task",status:"failed"}});
  expect(calls.at(-1)?.params?.reason).toBe("error");
});
test("cancelled native progress closes as done with terminal note instead of error",async()=>{
  const first=await adapter().send(inbound,operation);
  await adapter().send(inbound,{...operation,replyMode:"update_status_card",targetMessageId:first.id,idempotencyKey:"cancel",
    statusCardState:"terminal",statusCard:{taskId:"task",status:"cancelled"},content:"收到新的补充信息，已切换至新的一轮继续执行。"});
  expect(events().some(e=>e.event_type==="REASONING_MESSAGE_CONTENT" && e.content.includes("收到新的补充信息，已切换至新的一轮继续执行。"))).toBe(true);
  expect(events().filter(e=>e.event_type==="RUN_FINISHED")).toHaveLength(1);
  expect(calls.filter(c=>c.url.includes("/complete/"))).toHaveLength(0);
});
test("native projection excludes historical thinking and arguments; tool IDs remain stable",()=>{
  const entries=nativeProgressEntries([
    {id:"old",type:"runner.step",summary:"private reasoning",data:{}},
    {id:"public",type:"runner.step",summary:"公开进度",data:{publicProgress:true}},
    {id:"tool-event",type:"runner.step",summary:"调用工具",data:{publicProgress:true,toolName:"Read",toolCallId:"call-1",input:{secret:"hidden"}}},
  ] as never);
  expect(entries).toEqual([{id:"public",text:"公开进度"},{id:"call-1:start",text:"调用工具",toolName:"Read",toolCallId:"call-1"}]);
  expect(nativeProgressEntries([{id:"batch",type:"runner.step",summary:"工具进度：调用 2 次",data:{publicProgress:true,nativeText:""}}])).toEqual([]);
});


test("tool results retain their parent across restart, are not counted twice, and failure never emits RUN_FINISHED",async()=>{
  await adapter().send(inbound,operation);
  const started=JSON.parse(events().find(e=>e.event_type==="TOOL_CALL_START")!.content);
  expect(started).toMatchObject({title:"读取文件",icon:"read"});
  expect(started.parentMessageId).toContain("one");
  const result={id:"tool:result",toolCallId:"tool",toolPhase:"result" as const,text:"工具执行失败"};
  const update={...operation,replyMode:"update_status_card" as const,targetMessageId:"om_progress",idempotencyKey:"result",nativeProgress:[...operation.nativeProgress!,result]};
  await adapter().send(inbound,update);
  await adapter().send(inbound,update);
  expect(events().filter(e=>e.event_type==="TOOL_CALL_START")).toHaveLength(1);
  const results=events().filter(e=>e.event_type==="TOOL_CALL_RESULT");
  expect(results).toHaveLength(1);
  expect(JSON.parse(results[0]!.content).toolCallId).toBe(started.toolCallId);
  expect(results[0]!.content).toContain("工具执行失败");
  await adapter().send(inbound,{...update,statusCardState:"terminal",statusCard:{taskId:"task",status:"failed"}});
  expect(events().some(e=>e.event_type==="RUN_FINISHED")).toBe(false);
  expect(calls.at(-1)?.params?.reason).toBe("error");
});

test("waiting status finishes cleanly with RUN_FINISHED and keeps the pause reason instead of showing failure",async()=>{
  await adapter().send(inbound,operation);
  const waiting={...operation,replyMode:"update_status_card" as const,targetMessageId:"om_progress",idempotencyKey:"wait",
    statusCardState:"terminal" as const,statusCard:{taskId:"task",status:"waiting"},content:"暂停等待中：等待人工确认"};
  await adapter().send(inbound,waiting);
  expect(events().filter(e=>e.event_type==="RUN_FINISHED")).toHaveLength(1);
  expect(calls.filter(c=>c.url.includes("/complete/"))).toHaveLength(0);
  expect(events().some(e=>e.content.includes("暂停等待中：等待人工确认"))).toBe(true);
});

test("summarizes raw shell command titles at Feishu Native render time while preserving descriptive titles", async () => {
  await adapter().send(inbound, {
    ...operation,
    nativeProgress: [
      {id: "c1:start", toolCallId: "c1", toolName: "Bash", toolPhase: "start", toolTitle: "执行 cd /home/luna/nimbus-workspace && bytedcli bits client workflow job get --job-id 123", text: "执行 ..."},
      {id: "c2:start", toolCallId: "c2", toolName: "Bash", toolPhase: "start", toolTitle: "执行 sed -n 1,120p /home/luna/repo/detector.cpp", text: "执行 ..."},
      {id: "c3:start", toolCallId: "c3", toolName: "Bash", toolPhase: "start", toolTitle: "检查 bytedcli 登录状态与脚本", text: "检查 bytedcli 登录状态与脚本"},
      {id: "step-mid", text: "继续检查"},
      {id: "c4:start", toolCallId: "c4", toolName: "Bash", toolPhase: "start", toolTitle: "执行 mytool --token abc --password 'secret' run", text: "执行 ..."},
    ],
  });
  const titles = events()
    .filter(e => e.event_type === "TOOL_CALL_START")
    .map(e => (JSON.parse(e.content) as {title: string}).title);
  expect(titles).toEqual([
    "查询 Bits 任务",
    "查看 detector.cpp",
    "检查 bytedcli 登录状态与脚本",
    "执行 mytool run",
  ]);
});
