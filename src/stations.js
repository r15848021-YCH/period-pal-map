// 站點募集：請性工坊等夥伴填寫校內現有的生理用品站點，工作人員審核後直接出現在地圖上
// - POST /api/stations                 新增一筆（公開表單 /station-form）
// - GET  /api/stations?key=STAFF_KEY    列出全部投稿（含聯絡方式與照片，只給工作人員）
// - POST /api/stations/review?key=...   通過／退回／下架，可順便修正名稱、位置、座標
// - GET  /sites.json                    public/sites.json 加上已通過的投稿（地圖、介紹頁都讀這個網址）
import SITES from "../public/sites.json";

const TABLE=`CREATE TABLE IF NOT EXISTS stations (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  data    TEXT    NOT NULL,
  photo   TEXT,
  status  TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  note    TEXT    NOT NULL DEFAULT '',
  source  TEXT    NOT NULL DEFAULT '',
  at      INTEGER NOT NULL,
  updated INTEGER NOT NULL
)`;
let ready=null;
const ensure=env=>ready??=env.DB.prepare(TABLE).run().catch(e=>{ready=null;throw e});

const json=(o,s=200)=>new Response(JSON.stringify(o),{status:s,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store"}});
export const CAMPUS_OPTS={main:"校總區",med:"醫學院區",other:"其他校區"};
export const ROOMS=["女廁","男廁","性別友善廁所","哺集乳室","其他"];
export const PRODUCTS=["日用衛生棉","夜用衛生棉","護墊","棉條","月亮杯","布衛生棉","其他"];
export const FORMS=["交換站（可拿可放）","免費索取","販賣機","其他"];
const MAX_PHOTO=400_000, PER_DAY=30;

function isStaff(url,env){const k=url.searchParams.get("key")||"";return[env.STAFF_KEY,env.ADMIN_KEY].filter(Boolean).includes(k)}
const str=(v,n=120)=>typeof v==="string"?v.trim().slice(0,n):"";
const pick=(v,allowed)=>Array.isArray(v)?[...new Set(v)].filter(x=>allowed.includes(x)):[];
async function sha(s){return[...new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(s)))].slice(0,8).map(b=>b.toString(16).padStart(2,"0")).join("")}

export async function postStation(req,env,ctx,pushOwner){
  const raw=await req.text();
  if(raw.length>MAX_PHOTO+20_000)return json({error:"照片太大，請換一張或不附照片"},413);
  let b;try{b=JSON.parse(raw)}catch(e){return json({error:"格式錯誤"},400)}
  if(b.website)return json({ok:true}); // 防機器人的隱藏欄位
  const d={
    campus:CAMPUS_OPTS[b.campus]?b.campus:"",
    building:str(b.building,60), floors:str(b.floors,60),
    rooms:pick(b.rooms,ROOMS), roomNote:str(b.roomNote,120),
    products:pick(b.products,PRODUCTS), productNote:str(b.productNote,120),
    form:FORMS.includes(b.form)?b.form:"",
    provider:str(b.provider,80), restock:str(b.restock,120), hours:str(b.hours,80),
    contact:str(b.contact,120), submitter:str(b.submitter,60), note:str(b.note,400),
    lat:Number.isFinite(b.lat)&&Math.abs(b.lat-25.03)<0.2?+b.lat.toFixed(6):null,
    lng:Number.isFinite(b.lng)&&Math.abs(b.lng-121.53)<0.2?+b.lng.toFixed(6):null
  };
  const miss=[!d.campus&&"校區",!d.building&&"大樓",!d.floors&&"樓層",!d.rooms.length&&"廁所",!d.products.length&&"用品",!d.provider&&"誰提供或補貨",!d.contact&&"聯絡方式"].filter(Boolean);
  if(miss.length)return json({error:"請填寫："+miss.join("、")},400);
  let photo=null;
  if(typeof b.photo==="string"&&b.photo){
    if(!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(b.photo)||b.photo.length>MAX_PHOTO)return json({error:"照片格式不正確或太大"},400);
    photo=b.photo;
  }
  await ensure(env);
  // 同一個來源一天最多 30 筆，避免被灌爆；只存 IP 的雜湊
  const source=await sha((req.headers.get("cf-connecting-ip")||"")+"|"+(env.ADMIN_KEY||"pal"));
  const n=await env.DB.prepare("SELECT COUNT(*) AS n FROM stations WHERE source=? AND at>?").bind(source,Date.now()-864e5).first();
  if((n?.n||0)>=PER_DAY)return json({error:"今天送出太多筆了，明天再繼續，或直接傳訊息給我們"},429);
  const now=Date.now();
  const r=await env.DB.prepare("INSERT INTO stations (data,photo,source,at,updated) VALUES (?,?,?,?,?)").bind(JSON.stringify(d),photo,source,now,now).run();
  ctx.waitUntil(pushOwner("📍 收到新的站點投稿："+d.building+" "+d.floors+"（"+d.provider+"）\n到 /station-review 審核").catch(()=>{}));
  return json({ok:true,id:r.meta?.last_row_id});
}

export async function listStations(url,env){
  if(!isStaff(url,env))return json({error:"需要工作人員密碼"},401);
  await ensure(env);
  const {results}=await env.DB.prepare("SELECT id,data,photo,status,note,at,updated FROM stations ORDER BY at DESC").all();
  return json({stations:results.map(r=>({...r,data:JSON.parse(r.data)}))});
}

export async function reviewStation(req,url,env){
  if(!isStaff(url,env))return json({error:"需要工作人員密碼"},401);
  let b;try{b=await req.json()}catch(e){return json({error:"格式錯誤"},400)}
  if(!["approved","rejected","pending"].includes(b.status))return json({error:"狀態不正確"},400);
  await ensure(env);
  const row=await env.DB.prepare("SELECT data FROM stations WHERE id=?").bind(b.id|0).first();
  if(!row)return json({error:"找不到這筆"},404);
  const d=JSON.parse(row.data), e=b.edit||{};
  // 審核時可以修正地圖上顯示的內容
  for(const k of["building","floors","provider","restock","hours","roomNote"])if(typeof e[k]==="string")d[k]=str(e[k],120);
  if(["main","med"].includes(e.campus))d.campus=e.campus;
  if(Number.isFinite(e.lat)&&Number.isFinite(e.lng)){d.lat=+e.lat.toFixed(6);d.lng=+e.lng.toFixed(6)}
  if(b.status==="approved"){
    if(!["main","med"].includes(d.campus))return json({error:"上地圖前請選校總區或醫學院區"},400);
    if(d.lat==null||d.lng==null)return json({error:"上地圖前請在地圖上點出位置"},400);
  }
  await env.DB.prepare("UPDATE stations SET data=?,status=?,note=?,updated=? WHERE id=?")
    .bind(JSON.stringify(d),b.status,str(b.note,200),Date.now(),b.id|0).run();
  return json({ok:true,site:b.status==="approved"?toSite({id:b.id|0,data:d}):null});
}

// 投稿 → sites.json 的格式（沒有 locs：只顯示資訊，不能即時回報）
export function toSite({id,data:d}){
  const rooms=d.rooms.filter(r=>r!=="其他").concat(d.roomNote?[d.roomNote]:[]);
  const products=d.products.filter(p=>p!=="其他").concat(d.productNote?[d.productNote]:[]);
  return{id:"sub-"+id,name:d.building,campus:d.campus,where:d.floors+" "+rooms.join("、")+"（"+products.join("、")+"）",
    form:(d.form||"生理用品站").replace(/（.*?）/,""),
    hours:[d.hours,d.restock].filter(Boolean).join("；")||undefined,src:d.provider,lat:d.lat,lng:d.lng};
}

export async function sitesJson(env){
  let extra=[];
  try{
    await ensure(env);
    const {results}=await env.DB.prepare("SELECT id,data FROM stations WHERE status='approved' ORDER BY id").all();
    extra=results.map(r=>toSite({id:r.id,data:JSON.parse(r.data)}));
  }catch(e){console.error("approved stations",e)}
  return new Response(JSON.stringify([...SITES,...extra]),{headers:{"content-type":"application/json; charset=utf-8","cache-control":"public, max-age=60"}});
}
