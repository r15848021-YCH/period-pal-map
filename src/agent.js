// 每週摘要 Agent：每週一早上 9 點（台北）由 Cloudflare 定時啟動
// 1. 程式先把過去 7 天的回報與遊戲進度整理成統計（數字由程式算，不交給 AI 猜）
// 2. Claude 透過兩個工具讀取統計，寫出給人看的摘要草稿
// 3. 草稿存進 D1 的 summaries 資料表，並推播到負責人的 LINE；確認後才對外公開
// Agent 只讀補給回報與匿名遊戲統計，讀不到任何經期或心情紀錄（那些只存在使用者手機）。
//
// 同一個檔案還有另外兩個 Agent：
// - askPal：LINE 自然語言查詢。同學在 LINE 打「現在哪裡有衛生棉？」，Claude 用工具查即時狀態後白話回答
// - arbitrate：矛盾回報裁決。一小時內有人說有、有人說沒有時，Claude 讀這個地點近期回報，
//   判斷較可能的狀態、要不要通知補貨窗口，並寫下理由（存進 rulings 表，地圖上會顯示）
import Anthropic from "@anthropic-ai/sdk";
import LOCS from "../public/locs.json";
import SITES from "../public/sites.json";
import GAME from "../public/game.json";
import {LEVEL,CONFLICT_MIN,MIN,H,status,ago} from "../public/rules.js";
import {BADGES,taipeiDay} from "../public/game-rules.js";

const WEEK=7*24*H;
const MAX_TURNS=6;

// ===== 統計：全部用程式算 =====
export async function supplyStats(env,now=Date.now()){
  const since=now-WEEK;
  const {results}=await env.DB.prepare("SELECT loc,lv,kinds,at,via FROM reports WHERE at>? ORDER BY at").bind(since).all();
  // 週初的狀態：每個地點在這週開始前的最後一筆回報
  const {results:before}=await env.DB.prepare(
    "SELECT r.loc,r.lv,r.at FROM reports r JOIN (SELECT loc,MAX(at) m FROM reports WHERE at<=? GROUP BY loc) x ON r.loc=x.loc AND r.at=x.m").bind(since).all();
  const locs=LOCS.map(l=>{
    const rs=results.filter(r=>r.loc===l.id);
    const start=before.find(b=>b.loc===l.id);
    let state=start?.lv||null, t=since, emptyMs=0, episodes=0, conflicts=0, maxGap=0, last=start?.at||null;
    rs.forEach((r,i)=>{
      if(state==="empty")emptyMs+=r.at-t;
      if(r.lv==="empty"&&state!=="empty")episodes++;
      const p=rs[i-1];
      if(p&&p.lv!==r.lv&&r.at-p.at<CONFLICT_MIN*MIN&&(p.lv==="empty")!==(r.lv==="empty"))conflicts++;
      if(last)maxGap=Math.max(maxGap,r.at-Math.max(last,since));
      state=r.lv;t=r.at;last=r.at;
    });
    if(state==="empty")emptyMs+=now-t;
    if(last)maxGap=Math.max(maxGap,now-Math.max(last,since));
    return{
      地點:l.bldg+" "+l.spot+"（"+l.unit+"）",
      回報筆數:rs.length,
      各狀態筆數:Object.fromEntries(Object.entries(LEVEL).map(([k,v])=>[v.t,rs.filter(r=>r.lv===k).length])),
      透過LINE回報:rs.filter(r=>r.via==="line").length,
      變成已用完的次數:episodes,
      估計缺貨小時:+(emptyMs/H).toFixed(1),
      一小時內矛盾次數:conflicts,
      最長無人回報小時:last?+(maxGap/H).toFixed(1):null,
      目前狀態:state?LEVEL[state].t:"尚無回報",
    };
  });
  return{期間:taipeiDay(since)+" 至 "+taipeiDay(now),總回報筆數:results.length,說明:"估計缺貨小時＝狀態為「已用完」到下一筆非用完回報之間的時間；回報稀少時會高估或低估。",地點:locs};
}
function safeKinds(k){try{return JSON.parse(k)||[]}catch(e){return[]}}

export async function gameStats(env,now=Date.now()){
  const {results}=await env.DB.prepare("SELECT data,at FROM progress").all();
  const ps=results.map(r=>{try{return{...JSON.parse(r.data),_at:r.at}}catch(e){return{_at:r.at}}});
  const weekDays=new Set(Array.from({length:7},(_,i)=>taipeiDay(now-i*24*H)));
  const levels=GAME.levels.map(l=>{
    const id=l.id, tried=ps.filter(p=>p.best?.[id]!==undefined);
    return{關卡:l.name,嘗試人數:tried.length,過關人數:ps.filter(p=>p.done?.[id]).length,
      平均最高答對題數:tried.length?+(tried.reduce((s,p)=>s+(p.best[id]||0),0)/tried.length).toFixed(2):null,每關題數:l.qs.length};
  });
  return{
    玩家總數:ps.length,
    本週有進度更新的玩家:ps.filter(p=>p._at>now-WEEK).length,
    本週回答今日一題的人數:ps.filter(p=>(p.days||[]).some(d=>weekDays.has(d))).length,
    各關卡:levels,
    各徽章人數:Object.fromEntries(BADGES.map(b=>[b.name,ps.filter(p=>b.test(p)).length])),
    說明:"系統只記每關最高答對題數與是否過關，沒有逐題作答紀錄，所以只能看出哪一關最難，看不出哪一題錯最多。",
  };
}

// ===== Agent =====
const TOOLS=[
  {name:"get_supply_stats",description:"讀取過去 7 天各補給點的回報統計：回報筆數、各狀態筆數、變成已用完的次數、估計缺貨小時、矛盾次數、最長無人回報時間、目前狀態。",
   input_schema:{type:"object",properties:{},additionalProperties:false}},
  {name:"get_game_stats",description:"讀取科普遊戲的匿名統計：玩家數、本週活躍人數、各關卡嘗試與過關人數、平均最高答對題數、各徽章人數。不含任何經期或心情資料。",
   input_schema:{type:"object",properties:{},additionalProperties:false}},
];

const SYSTEM=`你是「好朋友 Pal」的每週摘要助理。好朋友 Pal 是臺大公衛學院試辦的校園生理用品即時地圖與月經科普遊戲，放在 LINE 官方帳號裡。
每週一你要替專案負責人寫一份摘要草稿，負責人會先看過再決定要不要公開或轉給補貨窗口。

請先用工具讀取補給與遊戲統計，再寫摘要。規則：
- 只能使用工具回傳的數字，不要推測或補上沒有的數據；資料太少就直接說「本週資料不足以判斷」。
- 用繁體中文，口語、簡短，總長 300 字以內，不用 Markdown 粗體或表格（會顯示在 LINE 上）。
- 直接從【補給】開始寫，不要開場白或說明你要怎麼寫。
- 依序寫四段，每段開頭用括號標題：
  【補給】哪幾個地點本週最常缺、估計缺貨時間最長，以及回報最少、資訊最不可靠的地點。
  【識能】哪一關最難（過關率或平均答對最低），以及參與人數概況。
  【下週建議】下週「今日一題」建議加強的主題（從最難的關卡挑），以及一件補貨或宣傳上值得做的事。
  【需要人處理】有矛盾回報、長時間沒人回報或目前顯示已用完的地點，請負責人實地確認；沒有就寫「無」。`;

// 共用的工具迴圈：Claude 要工具就執行、把結果交回，直到它寫出答案（最多 MAX_TURNS 輪）
async function agentLoop(env,{system,tools=[],run={},messages,max_tokens=8000,format}){
  const client=new Anthropic({apiKey:env.ANTHROPIC_API_KEY});
  const trace=[];
  let res;
  for(let turn=0;turn<MAX_TURNS;turn++){
    res=await client.beta.messages.create({
      model:env.AGENT_MODEL||"claude-opus-5-5",
      max_tokens,
      output_config:{effort:"low",...(format?{format}:{})},
      betas:["server-side-fallback-2026-07-01"],
      fallbacks:"default",
      system,messages,...(tools.length?{tools}:{}),
    });
    messages.push({role:"assistant",content:res.content}); // 原樣放回，包含 thinking 區塊
    if(res.stop_reason!=="tool_use")break;
    const results=[];
    for(const b of res.content){
      if(b.type!=="tool_use")continue;
      trace.push(b.name);
      try{results.push({type:"tool_result",tool_use_id:b.id,content:JSON.stringify(await run[b.name](b.input||{}))})}
      catch(e){results.push({type:"tool_result",tool_use_id:b.id,content:"讀取失敗："+(e.message||e),is_error:true})}
    }
    messages.push({role:"user",content:results});
  }
  const text=res.content.filter(b=>b.type==="text").map(b=>b.text).join("\n").trim();
  return{res,trace,text};
}

export async function weeklySummary(env,{push=true,now=Date.now()}={}){
  if(!env.ANTHROPIC_API_KEY)return{error:"沒有設定 ANTHROPIC_API_KEY"};
  const run={get_supply_stats:()=>supplyStats(env,now),get_game_stats:()=>gameStats(env,now)};
  const messages=[{role:"user",content:"請寫本週（"+taipeiDay(now-WEEK)+" 至 "+taipeiDay(now)+"）的摘要草稿。"}];
  const {res,trace,text}=await agentLoop(env,{system:SYSTEM,tools:TOOLS,run,messages});
  if(res.stop_reason==="refusal")return{error:"模型拒絕回答",trace};
  if(!text)return{error:"沒有產生摘要（停止原因："+res.stop_reason+"）",trace};
  const week=taipeiDay(now);
  await env.DB.prepare("INSERT INTO summaries (week,text,tools,model,at,status) VALUES (?,?,?,?,?,'draft') ON CONFLICT(week) DO UPDATE SET text=excluded.text,tools=excluded.tools,model=excluded.model,at=excluded.at,status='draft'")
    .bind(week,text,JSON.stringify(trace),res.model,now).run();
  if(push){
    const title="好朋友 Pal 每週摘要草稿（"+week+"）";
    const body=text+"\n\n這是 AI 草稿，確認內容正確後再公開或轉給補貨窗口。";
    await notify(env,"📋 "+title+"\n\n"+body);
    await email(env,title,body);
  }
  return{week,text,tools:trace,model:res.model};
}

export async function notify(env,t){
  const to=env.LINE_OWNER_TO||env.LINE_STAFF_TO;
  if(!to||!env.LINE_CHANNEL_ACCESS_TOKEN)return;
  const r=await fetch("https://api.line.me/v2/bot/message/push",{method:"POST",
    headers:{"content-type":"application/json",authorization:"Bearer "+env.LINE_CHANNEL_ACCESS_TOKEN},
    body:JSON.stringify({to,messages:[{type:"text",text:t.slice(0,4900)}]})});
  if(!r.ok)console.error("LINE push failed",r.status,await r.text());
}

// 寄到負責人的 email（用 Resend；沒設 RESEND_API_KEY 或 EMAIL_TO 就不寄）
// 沒有自己的網域時，寄件人用 onboarding@resend.dev，只能寄到註冊 Resend 的那個信箱。
export async function email(env,subject,t){
  if(!env.RESEND_API_KEY||!env.EMAIL_TO)return;
  const r=await fetch("https://api.resend.com/emails",{method:"POST",
    headers:{"content-type":"application/json",authorization:"Bearer "+env.RESEND_API_KEY},
    body:JSON.stringify({from:env.EMAIL_FROM||"好朋友 Pal <onboarding@resend.dev>",to:[env.EMAIL_TO],subject,text:t})});
  if(!r.ok)console.error("email failed",r.status,await r.text());
}

// ===== 共用：各補給點即時狀態 =====
async function recentReports(env,since){
  const {results}=await env.DB.prepare("SELECT loc,lv,kinds,at,via,device FROM reports WHERE at>? ORDER BY at").bind(since).all();
  return results.map(r=>({...r,kinds:safeKinds(r.kinds)}));
}
export async function loadRulings(env,since=Date.now()-WEEK){
  try{const {results}=await env.DB.prepare("SELECT loc,at,verdict,notify,reason FROM rulings WHERE at>? ORDER BY at").bind(since).all();return results}
  catch(e){return[]} // 還沒有 rulings 表（第一次裁決時才會建立）
}
async function liveStatus(env,now=Date.now()){
  const rs=await recentReports(env,now-WEEK), rulings=await loadRulings(env,now-WEEK);
  return LOCS.map(l=>{
    const s=status(rs,l.id,now,rulings), day=s.rs.filter(r=>r.at>now-24*H);
    return{
      地點:l.bldg+" "+l.spot+"（"+l.unit+"）",
      目前狀態:s.label,
      說明:s.why||null,
      最後回報:s.rs.length?ago(s.rs[0].at,now):"從來沒有人回報",
      最近24小時回報筆數:day.length,
    };
  });
}

// ===== LINE 自然語言查詢 =====
const ASK_TOOLS=[
  {name:"get_live_status",description:"讀取可即時回報的補給點（公衛學院大樓 6 樓、醫學圖書館 2 樓、基礎醫學大樓 4 樓）現在的狀態、最後回報時間、最近 24 小時回報筆數。",
   input_schema:{type:"object",properties:{},additionalProperties:false}},
  {name:"get_exchange_stations",description:"讀取性工坊在校總區設的交換站（博雅、普通、綜合、新生等教學館）的位置與補充時間。交換站沒有即時回報，只能說明位置。",
   input_schema:{type:"object",properties:{},additionalProperties:false}},
];
const ASK_SYSTEM=`你是「好朋友 Pal」LINE 官方帳號裡的小幫手，幫臺大同學找生理用品。
回答前先用工具查資料，只能根據工具回傳的內容回答，不要猜測或補上沒有的資訊。規則：
- 用繁體中文，口語、溫暖、簡短（150 字內），純文字，不用 Markdown（會顯示在 LINE 上）。
- 狀態是「已用完」「待確認」「回報不一致」或很久沒人回報時，要老實說不確定，並給下一個最近的選擇。
- 系統只記錄「有沒有」，沒有種類或尺寸資料；被問到特定種類或尺寸時，說明只知道有沒有，種類要到現場看。
- 醫學院區（公衛、醫圖、基醫）有即時狀態；校總區只有性工坊交換站，沒有即時狀態。
- 問題和找生理用品無關時（例如經痛、經期健康），簡短說你只能幫忙找補給，建議打開選單裡的「科普遊戲」，身體不舒服請找校醫或醫師。
- 結尾可以提醒：找到後幫忙在 LINE 傳「回報」，下一位同學就查得到。`;

export async function askPal(env,question){
  if(!env.ANTHROPIC_API_KEY)return{error:"沒有設定 ANTHROPIC_API_KEY"};
  const q=String(question||"").trim().slice(0,200);
  if(!q)return{error:"沒有問題"};
  const run={
    get_live_status:()=>liveStatus(env),
    get_exchange_stations:()=>SITES.filter(s=>s.form==="交換站").map(s=>({名稱:s.name,位置:s.where,補充:s.hours||null,提供:s.src})),
  };
  const {res,trace,text}=await agentLoop(env,{system:ASK_SYSTEM,tools:ASK_TOOLS,run,max_tokens:4000,messages:[{role:"user",content:q}]});
  if(res.stop_reason==="refusal"||!text)return{error:"沒有產生回答（"+res.stop_reason+"）",trace};
  return{text,tools:trace,model:res.model};
}

// ===== 矛盾回報裁決 =====
const ARB_SYSTEM=`你是「好朋友 Pal」補給地圖的回報裁決員。同一個廁所的生理用品盒，一小時內有人回報「還有」、有人回報「已用完」，
請讀這個地點近 48 小時的回報，判斷現在較可能的狀態，以及要不要請補貨窗口去現場確認或補貨。

判斷時考慮：
- 時間新鮮度：越新的回報越可能反映現況；「已用完」之後有人說「充足」，常見原因是剛補貨。
- 回報者：同一個代號短時間內重複回報、或說法前後矛盾，可信度較低；不同代號的一致說法可信度較高。
- 來源：web 是掃 QR Code 回報，line 是在 LINE 裡回報，兩者可信度相同。
- 資料不足時就選 unknown，不要硬猜。

notify 的原則：較可能已用完、或無法判斷但最近有人說用完時，選 true（寧可多跑一趟，不要讓同學找不到）；較可能還有時選 false。
reason 用繁體中文一句話（40 字內），寫給同學和補貨窗口看，例如「最新兩筆來自不同人都說充足，較可能是剛補過貨」。不要提到回報者代號。`;
const ARB_FORMAT={type:"json_schema",schema:{type:"object",additionalProperties:false,required:["verdict","notify","reason"],properties:{
  verdict:{type:"string",enum:["full","low","empty","unknown"]},
  notify:{type:"boolean"},
  reason:{type:"string"},
}}};

export async function arbitrate(env,loc,{push=true,now=Date.now()}={}){
  if(!env.ANTHROPIC_API_KEY)return{error:"沒有設定 ANTHROPIC_API_KEY"};
  const l=LOCS.find(x=>x.id===loc);
  if(!l)return{error:"找不到這個地點"};
  const rs=(await recentReports(env,now-48*H)).filter(r=>r.loc===loc);
  if(!rs.length)return{error:"這個地點 48 小時內沒有回報"};
  const who={};
  const rows=rs.map(r=>({
    時間:new Date(r.at).toLocaleString("sv-SE",{timeZone:"Asia/Taipei"}).slice(5,16)+"（"+ago(r.at,now)+"）",
    狀態:LEVEL[r.lv].t,
    來源:r.via,
    回報者:who[r.device]||=("ABCDEFGHIJKLMNOPQRSTUVWXYZ"[Object.keys(who).length]||"其他"),
  }));
  const prompt="地點："+l.bldg+" "+l.spot+"\n現在時間："+new Date(now).toLocaleString("sv-SE",{timeZone:"Asia/Taipei"}).slice(0,16)+"\n近 48 小時回報（舊到新）：\n"+JSON.stringify(rows,null,1);
  const {res,text}=await agentLoop(env,{system:ARB_SYSTEM,max_tokens:2000,format:ARB_FORMAT,messages:[{role:"user",content:prompt}]});
  if(res.stop_reason==="refusal")return{error:"模型拒絕回答"};
  let out;try{out=JSON.parse(text)}catch(e){return{error:"裁決格式錯誤",text}}
  if(!["full","low","empty","unknown"].includes(out.verdict)||typeof out.notify!=="boolean"||typeof out.reason!=="string")return{error:"裁決格式錯誤",text};
  const reason=out.reason.trim().slice(0,120);
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS rulings (id INTEGER PRIMARY KEY AUTOINCREMENT, loc TEXT NOT NULL, at INTEGER NOT NULL, verdict TEXT NOT NULL, notify INTEGER NOT NULL, reason TEXT NOT NULL, model TEXT NOT NULL DEFAULT '')").run();
  const v=out.verdict==="unknown"?"無法判斷":LEVEL[out.verdict].t;
  const gate=notifyGate(rs,loc,now,await loadRulings(env,now-48*H));
  const sent=push&&out.notify&&gate.ok;
  await env.DB.prepare("INSERT INTO rulings (loc,at,verdict,notify,reason,model) VALUES (?,?,?,?,?,?)").bind(loc,now,out.verdict,sent?1:0,reason,res.model).run();
  if(sent){
    const msg="⚖️ "+l.bldg+" "+l.spot+" 回報不一致\nAI 判斷：較可能是「"+v+"」\n理由："+reason+"\n\n請協助到現場確認，補完或確認後在 LINE 回報實際狀態。";
    await notify(env,msg);
    await email(env,"好朋友 Pal 回報不一致："+l.bldg+" "+l.spot,msg);
  }
  return{loc,verdict:out.verdict,notify:out.notify,sent,gate:gate.why,reason,model:res.model,reports:rows.length};
}

// 裁決的通知也要遵守補貨通知門檻，不能繞過：
// - 各大教學館（性工坊交換站，ntuge-）要累積 3 次「已用完」回報，其他點 1 次
// - 同一段缺貨只通知一次：門檻規則已經通知過（連續達到門檻），或之前的裁決已經通知過，就不再通知
// 「一段缺貨」從最後一次補貨登記（補充端 QR 碼）之後算起，最多看 48 小時
const EMPTY_NOTIFY=loc=>loc.startsWith("ntuge-")?3:1; // 和 src/worker.js 的門檻一致
function notifyGate(rs,loc,now,rulings){
  const need=EMPTY_NOTIFY(loc);
  const lastRestock=Math.max(0,...rs.filter(r=>String(r.device).startsWith("restock:")).map(r=>r.at));
  const since=rs.filter(r=>r.at>lastRestock);
  const empties=since.filter(r=>r.lv==="empty").length;
  if(empties<need)return{ok:false,why:"已用完回報 "+empties+" 次，未達通知門檻 "+need+" 次"};
  let run=0,ruleFired=false;
  for(const r of since){run=r.lv==="empty"?run+1:0;if(run>=need)ruleFired=true}
  if(ruleFired)return{ok:false,why:"這段缺貨已由回報門檻通知過"};
  if(rulings.some(x=>x.loc===loc&&x.notify&&x.at>lastRestock))return{ok:false,why:"這段缺貨之前的裁決已通知過"};
  return{ok:true,why:"達門檻且尚未通知"};
}
