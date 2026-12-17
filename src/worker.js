// 好朋友地圖 Cloudflare Worker
// - 網頁：public/ 底下的檔案由 Cloudflare 直接提供
// - /api/reports      GET 最近 7 天回報；POST 新增一筆回報
// - /api/staff        檢查工作人員密碼（?key=STAFF_KEY 或 ADMIN_KEY）
// - /api/survey      POST 交換站使用回饋問卷（匿名，選填）；GET 各點統計（需工作人員密碼）
// - /api/survey.csv   下載全部問卷（需 ?key=ADMIN_KEY）
// - /api/export.csv   下載全部回報（需 ?key=ADMIN_KEY），給系辦與評鑑用
// - /api/line         LINE Bot webhook：查詢各樓層狀態、問 AI、每日紀錄按鈕（回報只能掃現場 QR 碼）
// - /api/config       給 LINE 內網頁（pal.html）的 LIFF ID
// - /api/progress     科普遊戲進度：GET 讀取、PUT 合併寫入（需 LINE 登入的 ID token）
// - /api/game-stats   遊戲統計（需 ?key=ADMIN_KEY）：玩家數與各徽章人數，給成效指標用
// - /api/agent/weekly 手動跑一次每週摘要 Agent（需 ?key=ADMIN_KEY；加 &push=0 只看結果、不推播）
// - /api/agent/stats  只看 Agent 會讀到的統計，不呼叫 AI（需 ?key=ADMIN_KEY）
// - /api/agent/ask    測試 LINE 自然語言查詢（需 ?key=ADMIN_KEY&q=問題）
// - /api/agent/arbitrate 手動對一個地點跑矛盾裁決（需 ?key=ADMIN_KEY&loc=地點代號；加 &push=0 不通知）
// - /api/stations    站點募集表單（/station-form）與審核（/station-review），見 src/stations.js
// - /sites.json       地圖站點：public/sites.json 加上審核通過的投稿
// - /game            科普遊戲獨立網址：用 pal.html，只顯示遊戲與徽章，並換上分享預覽用的標題與說明
// - scheduled         每週一 09:00（台北）自動跑每週摘要 Agent；每小時補發教學館缺貨的保底通知。見 wrangler.toml 的 [triggers]
import LOCS from "../public/locs.json";
import SITES from "../public/sites.json";
import GAME from "../public/game.json";
import {LEVEL,KINDS,COOLDOWN_MIN,MIN,H,status,ago,workMs,restockNotice,noticeNeed,NOTICE_FALLBACK_H} from "../public/rules.js";
import {BADGES,merge,taipeiDay,dailyQuestion,dailyPool} from "../public/game-rules.js";
import {postStation,listStations,reviewStation,sitesJson} from "./stations.js";
import {weeklySummary,supplyStats,gameStats as agentGameStats,askPal,arbitrate,loadRulings,campusOf,CAMPUS} from "./agent.js";

const WINDOW_D=7;
const DOT={full:"🟢",low:"🟢",empty:"🔴"};

const json=(o,s=200)=>new Response(JSON.stringify(o),{status:s,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store"}});

export default {
  async fetch(req,env,ctx){
    const url=new URL(req.url), p=url.pathname;
    if(p==="/api/reports"&&req.method==="GET")return json({reports:await recent(env),rulings:await loadRulings(env)});
    if(p==="/api/reports"&&req.method==="POST")return postReport(req,env,ctx);
    if(p==="/api/export.csv"&&req.method==="GET")return exportCsv(url,env);
    if(p==="/api/survey"&&req.method==="POST")return postSurvey(req,env);
    if(p==="/api/survey"&&req.method==="GET")return surveyStats(url,env);
    if(p==="/api/survey.csv"&&req.method==="GET")return surveyCsv(url,env);
    if(p==="/api/line"&&req.method==="POST")return lineWebhook(req,env,ctx,url.origin);
    if(p==="/api/line/status"&&req.method==="GET")return lineStatus(env);
    if(p==="/api/staff"&&req.method==="GET")return staffCheck(url,env);
    if(p==="/api/config"&&req.method==="GET")return json({liffId:env.LIFF_ID||""});
    if(p==="/api/progress"&&(req.method==="GET"||req.method==="PUT"))return progress(req,env);
    if(p==="/api/game-stats"&&req.method==="GET")return gameStats(url,env);
    if(p==="/api/agent/weekly"&&req.method==="GET")return adminOnly(url,env,async()=>json(await weeklySummary(env,{push:url.searchParams.get("push")!=="0"})));
    if(p==="/api/agent/stats"&&req.method==="GET")return adminOnly(url,env,async()=>json({supply:await supplyStats(env),game:await agentGameStats(env)}));
    if(p==="/api/agent/ask"&&req.method==="GET")return adminOnly(url,env,async()=>json(await askPal(env,url.searchParams.get("q"))));
    if(p==="/api/agent/arbitrate"&&req.method==="GET")return adminOnly(url,env,async()=>json(await arbitrate(env,url.searchParams.get("loc"),{push:url.searchParams.get("push")!=="0"})));
    if(p==="/api/stations"&&req.method==="POST")return postStation(req,env,ctx,t=>env.LINE_OWNER_TO?lineApi(env,"push",{to:env.LINE_OWNER_TO,messages:[text(t)]}):Promise.resolve());
    if(p==="/api/stations"&&req.method==="GET")return listStations(url,env);
    if(p==="/api/stations/review"&&req.method==="POST")return reviewStation(req,url,env);
    if(p==="/sites.json"&&req.method==="GET")return sitesJson(env);
    if(p.startsWith("/api/"))return json({error:"not found"},404);
    if(p==="/game"||p==="/game/")return gamePage(req,env);
    return env.ASSETS.fetch(req);
  },
  async scheduled(event,env,ctx){
    if(event.cron==="0 * * * *"){ctx.waitUntil(overdueEmpty(env).catch(e=>console.error("overdue empty",e)));return}
    ctx.waitUntil(weeklySummary(env).then(r=>{if(r.error)console.error("weekly summary:",r.error)}));
  }
};

// 科普遊戲獨立頁：內容和 /pal 是同一個檔案（頁面看網址只顯示遊戲），這裡換掉標題、加上 LINE／IG／FB 分享預覽用的說明
const GAME_TITLE="好朋友 Pal 科普遊戲：你真的懂月經嗎？";
const GAME_DESC="月經知識闖關、迷思是真是假、三種難度挑戰。免登入，答完每題都有解說和出處。";
async function gamePage(req,env){
  const res=await env.ASSETS.fetch(new Request(new URL("/pal",req.url),req));
  if(!res.ok)return res;
  const url=new URL(req.url), tag=(k,v,attr="property")=>`<meta ${attr}="${k}" content="${v}">`;
  return new HTMLRewriter()
    .on("title",{element(e){e.setInnerContent(GAME_TITLE)}})
    .on("head",{element(e){e.append([tag("description",GAME_DESC,"name"),tag("og:type","website"),tag("og:title",GAME_TITLE),tag("og:description",GAME_DESC),tag("og:url",url.origin+"/game"),tag("og:locale","zh_TW"),tag("twitter:card","summary","name")].join(""),{html:true})}})
    .transform(res);
}
// 工作人員密碼（小橘、性工坊）：總覽頁開啟「工作人員模式」，才看得到每個點的回報、補貨連結與 QR 碼頁
// 用 `npx wrangler secret put STAFF_KEY` 設定；沒設時先用 ADMIN_KEY
function staffCheck(url,env){
  const k=url.searchParams.get("key")||"", ok=[env.STAFF_KEY,env.ADMIN_KEY].filter(Boolean);
  return ok.length&&ok.includes(k)?json({ok:true}):json({error:"密碼不正確"},401);
}
const isStaff=(url,env)=>{const k=url.searchParams.get("key")||"";return[env.STAFF_KEY,env.ADMIN_KEY].filter(Boolean).includes(k)};
function adminOnly(url,env,fn){
  if(!env.ADMIN_KEY||url.searchParams.get("key")!==env.ADMIN_KEY)return json({error:"需要正確的 key"},401);
  return fn();
}

async function recent(env){
  const {results}=await env.DB.prepare("SELECT loc,lv,kinds,at,(device LIKE 'restock:%') AS restock FROM reports WHERE at>? ORDER BY at")
    .bind(Date.now()-WINDOW_D*24*60*MIN).all();
  return results.map(r=>({...r,kinds:JSON.parse(r.kinds),restock:!!r.restock}));
}

async function postReport(req,env,ctx){
  let b;try{b=await req.json()}catch(e){return json({error:"格式錯誤"},400)}
  if(typeof b.device!=="string"||!/^[A-Za-z0-9-]{8,64}$/.test(b.device))return json({error:"缺少匿名代碼"},400);
  // 補充端 QR 碼（#s-）送來的補貨登記：device 加上 restock: 前綴，不用改資料表
  const restock=b.restock===true;
  if(restock&&b.lv!=="full")return json({error:"補貨登記只能標記為有庫存"},400);
  const r=await addReport(env,ctx,{loc:b.loc,lv:b.lv,kinds:b.kinds,device:(restock?"restock:":"web:")+b.device,via:"web"});
  return json(r.error?{error:r.error}:{ok:true,report:r.report},r.status||200);
}


// 交換站使用回饋問卷：回報頁最下面的選填問卷，三題 1–5 分（非常不同意 → 非常同意）加一段選填留言。
// 題目在 public/index.html 的 SURVEY_Q；不存身分，同一支手機對同一個點一天只收一份（再填會覆蓋當天那份）。
const SURVEY_KEYS=["access","satisfy","helped"];
async function surveyTable(env){
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS surveys (id INTEGER PRIMARY KEY AUTOINCREMENT, loc TEXT NOT NULL, access INTEGER, satisfy INTEGER, helped INTEGER, note TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL, device TEXT NOT NULL)").run();
}
async function postSurvey(req,env){
  let b;try{b=await req.json()}catch(e){return json({error:"格式錯誤"},400)}
  if(typeof b.device!=="string"||!/^[A-Za-z0-9-]{8,64}$/.test(b.device))return json({error:"缺少匿名代碼"},400);
  if(!LOCS.some(l=>l.id===b.loc))return json({error:"找不到這個地點"},400);
  const v=SURVEY_KEYS.map(k=>Number.isInteger(b[k])&&b[k]>=1&&b[k]<=5?b[k]:null);
  if(v.every(x=>x==null))return json({error:"請至少回答一題"},400);
  const note=typeof b.note==="string"?b.note.trim().slice(0,200):"";
  await surveyTable(env);
  const now=Date.now(), device="web:"+b.device;
  await env.DB.prepare("DELETE FROM surveys WHERE device=? AND loc=? AND at>?").bind(device,b.loc,now-24*H).run();
  await env.DB.prepare("INSERT INTO surveys (loc,access,satisfy,helped,note,at,device) VALUES (?,?,?,?,?,?,?)").bind(b.loc,...v,note,now,device).run();
  return json({ok:true});
}
async function surveyStats(url,env){
  if(!isStaff(url,env))return json({error:"需要工作人員密碼"},401);
  await surveyTable(env);
  const {results}=await env.DB.prepare("SELECT loc,COUNT(*) AS n,AVG(access) AS access,AVG(satisfy) AS satisfy,AVG(helped) AS helped FROM surveys GROUP BY loc").all();
  const notes=(await env.DB.prepare("SELECT loc,note,at FROM surveys WHERE note<>'' ORDER BY at DESC LIMIT 30").all()).results;
  return json({byLoc:results,notes});
}
async function surveyCsv(url,env){
  if(!env.ADMIN_KEY||url.searchParams.get("key")!==env.ADMIN_KEY)return new Response("需要正確的 key",{status:401});
  await surveyTable(env);
  const {results}=await env.DB.prepare("SELECT id,loc,access,satisfy,helped,note,at FROM surveys ORDER BY at").all();
  const q=v=>'"'+String(v??"").replace(/"/g,'""')+'"';
  const name=id=>{const l=LOCS.find(x=>x.id===id);return l?l.bldg+" "+l.spot:id};
  const rows=results.map(r=>[r.id,new Date(r.at).toLocaleString("sv-SE",{timeZone:"Asia/Taipei"}),name(r.loc),r.access,r.satisfy,r.helped,r.note].map(q).join(","));
  return new Response("\ufeff"+["編號,時間（台北）,地點,更容易取得,整體滿意,有幫上忙,留言",...rows].join("\r\n"),{headers:{"content-type":"text/csv; charset=utf-8","content-disposition":"attachment; filename=survey.csv"}});
}

// 每小時排程：教學館缺貨沒湊到 3 個人、但剛滿 4 個上班小時的，補發一次保底通知
async function overdueEmpty(env,now=Date.now()){
  const {results}=await env.DB.prepare("SELECT loc,lv,at,device FROM reports WHERE at>? ORDER BY at").bind(now-48*H).all();
  for(const l of LOCS){
    if(noticeNeed(l.id)===1)continue;
    const rows=results.filter(r=>r.loc===l.id), rn=restockNotice(rows,l.id,now);
    if(!rn.fallback||rn.threshold||rn.alreadyNotified)continue;
    if(workMs(rn.first,now-H)>=NOTICE_FALLBACK_H*H)continue; // 上一小時就已經滿 4 小時，通知過了
    await linePush(env,"🟠 "+l.bldg+" "+l.spot+" "+rn.why+"，請有空時去看一下。\n補完後掃補充端 QR Code 按「補好了」就完成標記。");
  }
}

// 網頁與 LINE 共用的寫入流程：檢查 → 5 分鐘冷卻 → 寫入 → 剛變成「無庫存」就通知補貨群組
async function addReport(env,ctx,{loc,lv,kinds,device,via}){
  const l=LOCS.find(x=>x.id===loc);
  if(!l)return{error:"找不到這個地點",status:400};
  if(!LEVEL[lv])return{error:"狀態不正確",status:400};
  kinds=Array.isArray(kinds)?[...new Set(kinds)].filter(k=>KINDS.includes(k)):[];
  const now=Date.now();
  const dup=await env.DB.prepare("SELECT 1 FROM reports WHERE device=? AND loc=? AND at>? LIMIT 1")
    .bind(device,loc,now-COOLDOWN_MIN*MIN).first();
  if(dup)return{error:"你剛剛回報過這裡，"+COOLDOWN_MIN+" 分鐘後可以再回報。",status:429};
  const prev=await env.DB.prepare("SELECT lv FROM reports WHERE loc=? ORDER BY at DESC LIMIT 1").bind(loc).first();
  await env.DB.prepare("INSERT INTO reports (loc,lv,kinds,at,device,via) VALUES (?,?,?,?,?,?)")
    .bind(loc,lv,JSON.stringify(kinds),now,device,via).run();
  if(device.startsWith("restock:")&&prev?.lv==="empty")
    ctx.waitUntil(linePush(env,"✅ "+l.bldg+" "+l.spot+" 已經補貨完成。"));
  // 通知補貨群組：規則在 public/rules.js 的 restockNotice（教學館 3 個不同的人、其他點 1 個人；同一段缺貨只通知一次）
  const rows=(await env.DB.prepare("SELECT lv,at,device FROM reports WHERE loc=? AND at>? ORDER BY at").bind(loc,now-48*H).all()).results;
  const rn=restockNotice(rows,loc,now);
  if(lv==="empty"&&rn.notify&&!rn.alreadyNotified)
    ctx.waitUntil(linePush(env,"🔴 "+l.bldg+" "+l.spot+" "+rn.why+"，請協助補貨。\n補完後掃補充端 QR Code 按「補好了」就完成標記。"));
  // 這筆回報造成「回報不一致」時，請 Claude 裁決（在背景跑，不會讓回報變慢）
  if(prev&&env.ANTHROPIC_API_KEY){
    const {results}=await env.DB.prepare("SELECT loc,lv,at FROM reports WHERE loc=? ORDER BY at DESC LIMIT 2").bind(loc).all();
    if(status(results,loc,now+1).key==="conflict")ctx.waitUntil(arbitrate(env,loc,{push:rn.notify}).then(r=>{if(r.error)console.error("arbitrate:",r.error)}).catch(e=>console.error("arbitrate failed",e)));
  }
  return{report:{loc,lv,kinds,at:now}};
}

async function exportCsv(url,env){
  if(!env.ADMIN_KEY||url.searchParams.get("key")!==env.ADMIN_KEY)return new Response("需要正確的 key",{status:401});
  const {results}=await env.DB.prepare("SELECT id,loc,lv,kinds,at,via,device FROM reports ORDER BY at").all();
  const q=v=>'"'+String(v).replace(/"/g,'""')+'"';
  const name=id=>{const l=LOCS.find(x=>x.id===id);return l?l.bldg+" "+l.spot:id};
  const rows=results.map(r=>[r.id,new Date(r.at).toLocaleString("sv-SE",{timeZone:"Asia/Taipei"}),name(r.loc),LEVEL[r.lv].t,JSON.parse(r.kinds).join("、"),r.via,r.device].map(q).join(","));
  const csv="﻿"+["編號,時間（台北）,地點,狀態,種類,來源,匿名代碼",...rows].join("\r\n");
  return new Response(csv,{headers:{"content-type":"text/csv; charset=utf-8","content-disposition":'attachment; filename="period-pal-reports.csv"',"cache-control":"no-store"}});
}

// ===== 科普遊戲進度 =====
// 只存 LINE 帳號的加鹽雜湊與遊戲進度，沒有姓名、頭像或經期資料
async function userKey(env,uid){
  return"u:"+[...(await hmac(env.LINE_CHANNEL_SECRET||env.ADMIN_KEY||"period-pal","user:"+uid)).slice(0,12)].map(b=>b.toString(16).padStart(2,"0")).join("");
}
async function loadProgress(env,user){
  const row=await env.DB.prepare("SELECT data FROM progress WHERE user=?").bind(user).first();
  try{return row?JSON.parse(row.data):{}}catch(e){return{}}
}
async function saveProgress(env,user,data){
  await env.DB.prepare("INSERT INTO progress (user,data,at) VALUES (?,?,?) ON CONFLICT(user) DO UPDATE SET data=excluded.data,at=excluded.at")
    .bind(user,JSON.stringify(data),Date.now()).run();
}
// LIFF 給的 ID token 交給 LINE 驗證，換回使用者 ID（LIFF ID 的前半段就是 LINE Login 頻道 ID）
async function verifyIdToken(req,env){
  const tok=(req.headers.get("authorization")||"").replace(/^Bearer /,"");
  if(!tok||!env.LIFF_ID)return null;
  const r=await fetch("https://api.line.me/oauth2/v2.1/verify",{method:"POST",
    body:new URLSearchParams({id_token:tok,client_id:env.LIFF_ID.split("-")[0]})});
  if(!r.ok)return null;
  return(await r.json()).sub||null;
}
async function progress(req,env){
  const uid=await verifyIdToken(req,env);
  if(!uid)return json({error:"需要從 LINE 開啟"},401);
  const user=await userKey(env,uid), cur=await loadProgress(env,user);
  if(req.method==="GET")return json({progress:merge(cur,{})});
  const body=await req.text();
  if(body.length>4000)return json({error:"資料太大"},413);
  let b;try{b=JSON.parse(body)}catch(e){return json({error:"格式錯誤"},400)}
  const next=merge(cur,b.progress||{});
  await saveProgress(env,user,next);
  return json({progress:next});
}
async function gameStats(url,env){
  if(!env.ADMIN_KEY||url.searchParams.get("key")!==env.ADMIN_KEY)return json({error:"需要正確的 key"},401);
  const {results}=await env.DB.prepare("SELECT data FROM progress").all();
  const ps=results.map(r=>{try{return JSON.parse(r.data)}catch(e){return{}}});
  return json({players:ps.length,badges:Object.fromEntries(BADGES.map(b=>[b.name,ps.filter(p=>b.test(p)).length]))});
}

// ===== LINE Bot =====
async function lineWebhook(req,env,ctx,origin){
  const body=await req.text();
  if(!env.LINE_CHANNEL_SECRET||!await validSignature(body,req.headers.get("x-line-signature"),env.LINE_CHANNEL_SECRET))
    return new Response("bad signature",{status:401});
  const {events=[]}=JSON.parse(body);
  // 先回 200 給 LINE，再在背景處理：問 Claude 要十幾秒，LINE 等不及會斷線，Worker 一斷線就整個停掉、什麼都沒回
  ctx.waitUntil((async()=>{
    for(const ev of events){
      try{const msgs=await handleEvent(ev,env,ctx,origin);if(msgs&&ev.replyToken)await lineReply(env,ev.replyToken,msgs)}
      catch(e){console.error("LINE event failed",e)}
    }
  })());
  return new Response("ok");
}

async function handleEvent(ev,env,ctx,origin){
  const inGroup=ev.source?.type==="group"||ev.source?.type==="room";
  if(ev.type==="follow")return[text("你好！我是好朋友 Pal 🌙\n\n・找補給：查醫學院區（公衛、醫圖、基醫）和校總區各大教學館哪裡有生理用品；要回報請掃補給點旁邊的 QR 碼\n・我的紀錄：經期與心情，資料只存在你的手機\n・科普遊戲：闖關、一個月模擬、迷思是真是假\n\n點下方選單開始，或直接問我「現在哪裡有衛生棉？」",menuQuick(env,origin))];
  if(ev.type==="join")return[text("大家好！之後補給點被回報用完時，我會在這個群組通知。\n請管理者傳「群組ID」給我，把回覆的 ID 設定到 LINE_STAFF_TO。")];
  if(ev.type==="message"&&ev.message.type==="text"){
    const t=ev.message.text.trim();
    if(t==="群組ID")return[text(ev.source.groupId||ev.source.roomId||"這裡不是群組，請在補貨群組裡傳。")];
    if(t.includes("回報"))return[scanQR()];
    // 2026-12 小橘決定 LINE 不再出「今日一題」（網頁遊戲頁仍有）；改成「每日紀錄」按鈕
    if(/今日一題|每日一題|每日紀錄|今天紀錄/.test(t)&&!inGroup)return[recordPrompt(env,origin)];
    if(/遊戲|闖關|迷思|模擬|徽章|紀錄|經期|心情|選單/.test(t)&&!inGroup)return[text("點下面的按鈕，在 LINE 裡直接打開 👇",menuQuick(env,origin))];
    if(inGroup&&!t.includes("查詢"))return null; // 群組裡只回應指令，避免洗版
    if(inGroup)return[await summary(env,origin)]; // 群組是補貨窗口，給全部總覽
    // 同學查詢先問「在哪區」，只回答那一區（2026-12 小橘：總覽比較像管理者看的）
    const campus=campusOf(t), onlyArea=/^(校總區?|總區|醫學院區?)$/.test(t);
    const isList=t.startsWith("查詢"), isFind=/衛生棉|生理用品|棉條|護墊|補給|哪裡有|哪有/.test(t);
    if(!campus&&(isList||isFind))return[askArea(isList)];
    if(isList||!env.ANTHROPIC_API_KEY)return[await summary(env,origin,campus)];
    // 其他句子（例如「醫圖現在有嗎？」）交給 Claude 回答；失敗就回那一區的清單
    loading(env,ev.source.userId);
    try{
      // 最多等 25 秒（背景工作上限 30 秒），超過就回清單
      const r=await Promise.race([askPal(env,onlyArea?CAMPUS[campus]+"哪裡有衛生棉？":t,campus),new Promise(ok=>setTimeout(()=>ok({error:"逾時"}),25e3))]);
      if(r.text)return[text(r.text,quick())];console.error("askPal:",r.error)}
    catch(e){console.error("askPal failed",e)}
    return[await summary(env,origin,campus)];
  }
  if(ev.type==="postback"){
    const d=new URLSearchParams(ev.postback.data), loc=d.get("loc"), lv=d.get("lv");
    if(d.get("quiz"))return[await answerQuiz(env,ev,d.get("quiz"),Number(d.get("a")),origin)];
    // 回報只能掃現場的 QR 碼（2026-12 小橘決定）；舊的回報按鈕一律改成說明
    if(loc||d.get("site"))return[scanQR()];
  }
  return null;
}

async function summary(env,origin,campus){
  const rs=await recent(env), now=Date.now();
  const ids=campus?new Set(SITES.filter(s=>s.campus===campus).flatMap(s=>s.locs||[])):null;
  const lines=LOCS.filter(l=>!ids||ids.has(l.id)).map(l=>{const s=status(rs,l.id,now);return(DOT[s.key]||"⚪")+" "+l.bldg+" "+l.spot+"："+s.label+(s.rs.length?"（"+ago(s.rs[0].at,now)+"）":"")});
  return text("好朋友 Pal "+(CAMPUS[campus]||"")+"生理用品現況\n\n"+lines.join("\n")+"\n\n⚪ 代表待確認或還沒人回報\n到現場可以掃補給點旁的 QR 碼回報\n網頁版："+origin+"/",quick());
}
// 先問在哪一區；list＝true 是「查詢現況」（清單），否則交給 AI 推薦
const askArea=list=>text("你在哪一區呢？",{items:Object.values(CAMPUS).map(n=>
  ({type:"action",action:{type:"message",label:n,text:list?"查詢 "+n:n+"哪裡有衛生棉？"}}))});

const text=(t,quickReply)=>quickReply?{type:"text",text:t,quickReply}:{type:"text",text:t};
const quick=()=>({items:[
  {type:"action",action:{type:"message",label:"查詢現況",text:"查詢"}},
  {type:"action",action:{type:"message",label:"現在哪裡有衛生棉",text:"現在哪裡有衛生棉？"}},
  {type:"action",action:{type:"message",label:"每日紀錄",text:"每日紀錄"}}]});
// 每日紀錄：經期與心情只存在使用者手機，所以按鈕直接打開「今天」紀錄頁，在那裡點選，不經過伺服器
const recordPrompt=(env,origin)=>({type:"template",altText:"每日紀錄",template:{type:"buttons",
  text:"記錄今天的經期與心情 📝\n資料只存在你的手機，好朋友 Pal 讀不到。",
  actions:[{type:"uri",label:"開始記錄",uri:palUrl(env,origin,"today")}]}});
// 回報只能掃補給點旁邊的 QR 碼，確定回報的人在現場；LINE 只負責查詢
const scanQR=()=>text("要回報，請直接掃補給點旁邊的 QR 碼，打開後按一下就能送出 🙏\n這樣能確定回報的人真的在現場，地圖會更準。",quick());

// 今日一題：題目＋四個選項按鈕；作答後回覆解說，並記在這個帳號的遊戲進度（每日一題徽章）
const ABCD="ABCD";
function quizMessage(q){
  return text("📝 今日一題\n\n"+q.q+"\n\n"+q.opts.map((o,i)=>ABCD[i]+". "+o).join("\n"),
    {items:q.opts.map((o,i)=>({type:"action",action:{type:"postback",label:ABCD[i],data:"quiz="+q.id+"&a="+i,displayText:ABCD[i]+". "+o.slice(0,280)}}))});
}
async function answerQuiz(env,ev,id,a,origin){
  const q=[...dailyPool(GAME),...GAME.levels.flatMap(l=>l.qs)].find(x=>x.id===id);
  if(!q)return text("找不到這一題，傳「今日一題」再試一次。");
  let streak="";
  if(ev.source?.userId&&id===dailyQuestion(GAME).id){
    const user=await userKey(env,ev.source.userId), p=merge(await loadProgress(env,user),{days:[taipeiDay()]});
    await saveProgress(env,user,p);
    streak="\n\n你已經回答 "+p.days.length+" 天的今日一題"+(p.days.length>=7?"，拿到「每日一題 7 天」徽章！":"，累積 7 天可以拿徽章。");
  }
  return text((a===q.a?"⭕ 答對了！":"❌ 差一點，答案是 "+ABCD[q.a]+". "+q.opts[q.a])+"\n\n"+q.why+streak+"\n\n想學更多？到「科普遊戲」闖關。",menuQuick(env,origin)); // 舊訊息上的作答按鈕仍可用
}
// 打開 LINE 內網頁的快速按鈕；還沒設定 LIFF_ID 時改開一般網頁
function palUrl(env,origin,tab){return env.LIFF_ID?"https://liff.line.me/"+env.LIFF_ID+"?tab="+tab:origin+"/pal.html#"+tab}
const menuQuick=(env,origin)=>({items:[
  {type:"action",action:{type:"uri",label:"找補給",uri:palUrl(env,origin,"map")}},
  {type:"action",action:{type:"uri",label:"每日紀錄",uri:palUrl(env,origin,"today")}},
  {type:"action",action:{type:"uri",label:"科普遊戲",uri:palUrl(env,origin,"game")}},
  {type:"action",action:{type:"message",label:"現在哪裡有衛生棉",text:"現在哪裡有衛生棉？"}}]});

// 顯示「輸入中」動畫，讓同學知道 Bot 在想（只有一對一聊天有效）
function loading(env,chatId){
  if(!chatId||!env.LINE_CHANNEL_ACCESS_TOKEN)return;
  fetch("https://api.line.me/v2/bot/chat/loading/start",{method:"POST",
    headers:{"content-type":"application/json",authorization:"Bearer "+env.LINE_CHANNEL_ACCESS_TOKEN},
    body:JSON.stringify({chatId,loadingSeconds:20})}).catch(()=>{});
}
async function lineReply(env,replyToken,messages){
  await lineApi(env,"reply",{replyToken,messages});
}
async function linePush(env,t){
  if(!env.LINE_STAFF_TO)return;
  await lineApi(env,"push",{to:env.LINE_STAFF_TO,messages:[text(t)]});
}
async function lineApi(env,kind,payload){
  if(!env.LINE_CHANNEL_ACCESS_TOKEN)return;
  const r=await fetch("https://api.line.me/v2/bot/message/"+kind,{method:"POST",
    headers:{"content-type":"application/json",authorization:"Bearer "+env.LINE_CHANNEL_ACCESS_TOKEN},body:JSON.stringify(payload)});
  if(!r.ok)console.error("LINE "+kind+" failed",r.status,await r.text());
}

// 設定檢查：只回報有沒有讀到、格式和 token 能不能用，不會顯示密碼本身
async function lineStatus(env){
  const sec=env.LINE_CHANNEL_SECRET||"", tok=env.LINE_CHANNEL_ACCESS_TOKEN||"";
  const out={
    LINE_CHANNEL_SECRET:sec?(/^[0-9a-f]{32}$/.test(sec)?"已讀到，格式正確":"已讀到，但格式不對（應該是 32 個英數字，可能多了空白或貼錯）"):"沒有讀到",
    LINE_CHANNEL_ACCESS_TOKEN:tok?"已讀到":"沒有讀到",
    LIFF_ID:env.LIFF_ID?"已設定":"沒有設定",
  };
  if(tok){
    const r=await fetch("https://api.line.me/v2/bot/info",{headers:{authorization:"Bearer "+tok}});
    out.token檢查=r.ok?"可以用，Bot 名稱："+(await r.json()).displayName:"LINE 不接受這組 token（"+r.status+"），請重新 Issue 一組";
  }
  return json(out);
}

async function hmac(secret,data){
  const key=await crypto.subtle.importKey("raw",new TextEncoder().encode(secret),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC",key,new TextEncoder().encode(data)));
}
async function validSignature(body,sig,secret){
  if(!sig)return false;
  const want=btoa(String.fromCharCode(...await hmac(secret,body)));
  if(want.length!==sig.length)return false;
  let d=0;for(let i=0;i<want.length;i++)d|=want.charCodeAt(i)^sig.charCodeAt(i);
  return d===0;
}
// LINE 帳號只轉成加鹽雜湊，用來做 5 分鐘冷卻，資料庫裡不會有原本的 LINE ID
async function anonId(userId,secret){
  return[...(await hmac(secret,"anon:"+userId)).slice(0,8)].map(b=>b.toString(16).padStart(2,"0")).join("");
}
