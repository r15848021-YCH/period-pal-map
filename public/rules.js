// 判斷規則：網頁與 Worker（LINE Bot）共用這一份，改這裡兩邊一起生效
// 學生會建議只分兩種：有庫存／無庫存。舊資料裡的 low（剩少量）一律當成有庫存；
// low 設成不可列舉，所以回報選項、統計只會出現兩種，但 LEVEL.low 查得到、舊資料不會壞
export const LEVEL={full:{t:"有庫存",d:"盒內還有",cls:"s-full"},empty:{t:"無庫存",d:"盒子是空的",cls:"s-empty"}};
Object.defineProperty(LEVEL,"low",{value:LEVEL.full,enumerable:false});
export const KINDS=[]; // 回報不再選種類或尺寸（2026-12 拿掉）；舊回報裡的種類仍保留在資料庫與 CSV
export const STALE_H=48, CONFLICT_MIN=60, COOLDOWN_MIN=5;

// 國定假日（台北日期，只列平日；週六日本來就不算）。資料來源：人事行政總處辦公日曆表（經 python-holidays 整理）。
// 每年 6 月左右總處公布隔年日曆表後，把隔年的日期補進來。
const HOLIDAYS=new Set([
  "2026-12-25",
  "2027-01-01","2027-02-04","2027-02-05","2027-02-08","2027-02-09","2027-02-10","2027-03-01","2027-04-05","2027-04-06",
  "2027-04-30","2027-06-09","2027-09-15","2027-09-28","2027-10-11","2027-10-25","2027-12-24","2027-12-31"
]);
const DAY=24*60*60e3, TPE=8*60*60e3;
// from 到 to 之間有幾毫秒落在「上班日」（台北時間的週一到週五、扣掉國定假日）
export function workMs(from,to){
  let ms=0;
  for(let t=from;t<to;){
    const local=t+TPE, dayStart=Math.floor(local/DAY)*DAY, end=Math.min(to,dayStart+DAY-TPE);
    const d=new Date(dayStart), wd=d.getUTCDay(), key=d.toISOString().slice(0,10);
    if(wd!==0&&wd!==6&&!HOLIDAYS.has(key))ms+=end-t;
    t=end;
  }
  return ms;
}
export const MIN=60e3, H=60*MIN;

// 最新一筆為準；與前一筆相隔 60 分鐘內且說法不同 → 回報不一致；超過 48 小時沒人回報（週末與國定假日不算）→ 待確認
// rulings：AI 對「回報不一致」的裁決（見 src/agent.js 的 arbitrate），只補充說明，不會改掉灰色的「回報不一致」
export function status(reports,id,now=Date.now(),rulings=[]){
  const rs=reports.filter(r=>r.loc===id).sort((a,b)=>b.at-a.at);
  if(!rs.length)return{key:"none",label:"尚無回報",cls:"s-unk",rank:3,rs};
  const [a,b]=rs;
  if(workMs(a.at,now)>STALE_H*H)return{key:"stale",label:"待確認",why:"超過 "+STALE_H+" 小時（不含週末與國定假日）沒人回報，上次是「"+LEVEL[a.lv].t+"」",cls:"s-unk",rank:2,rs};
  // 補充端 QR 碼的補貨登記：以補貨的人為準，不算回報不一致
  if(a.restock)return{key:"full",label:LEVEL.full.t,why:"補貨人員 "+ago(a.at,now)+"補過貨",cls:LEVEL.full.cls,rank:0,rs};
  if(b&&a.lv!==b.lv&&a.at-b.at<CONFLICT_MIN*MIN&&(a.lv==="empty")!==(b.lv==="empty"))
  {
    const r=rulings.filter(x=>x.loc===id&&x.at>=a.at).pop(), v=r&&LEVEL[r.verdict];
    return{key:"conflict",label:"回報不一致",why:"一小時內有人說「"+LEVEL[a.lv].t+"」、有人說「"+LEVEL[b.lv].t+"」"+(r?"。AI 判斷："+(v?"較可能是「"+v.t+"」，":"")+r.reason:""),cls:"s-unk",rank:2,rs};
  }
  const lv=a.lv==="low"?"full":a.lv, rank={full:0,empty:4}[lv];
  return{key:lv,label:LEVEL[lv].t,cls:LEVEL[lv].cls,rank,rs};
}

export function ago(t,now=Date.now()){const m=Math.round((now-t)/MIN);if(m<1)return"剛剛";if(m<60)return m+" 分鐘前";const h=Math.floor(m/60);if(h<24)return h+" 小時前";return Math.floor(h/24)+" 天前"}

// ===== 缺貨通知補貨群組的規則（2026-12 小橘確認）=====
// ・各大教學館（性工坊交換站，id 開頭 ntuge-）要有 3 個不同的人回報「無庫存」才通知；其他點 1 個人就通知
// ・只算 24 小時內、而且在最後一筆「有庫存」或補貨登記之後的「無庫存」
// ・保底：教學館第一筆「無庫存」之後過了 4 個上班小時（週末、國定假日不算）還沒補也沒湊到門檻，也通知
// ・同一段缺貨只通知一次
export const NOTICE_STREAK_H=24, NOTICE_FALLBACK_H=4;
export const noticeNeed=loc=>loc.startsWith("ntuge-")?3:1;
// reports：這個點的回報 [{lv, at, device}]（device 只用來分辨不同的人，不會顯示）
// 回傳 notify：照規則現在該不該有通知；alreadyNotified：最新一筆回報之前，這段缺貨是否已經達到通知條件（已經通知過）
export function restockNotice(reports,loc,now=Date.now()){
  const need=noticeNeed(loc);
  const rs=reports.filter(r=>(r.loc??loc)===loc&&r.at<=now).sort((a,b)=>b.at-a.at);
  const state=(rows,t)=>{
    const streak=[];for(const r of rows){if(r.lv!=="empty"||t-r.at>NOTICE_STREAK_H*H)break;streak.push(r)}
    if(!streak.length)return{distinct:0,first:null,threshold:false,fallback:false};
    const distinct=new Set(streak.map(r=>r.device)).size, first=streak[streak.length-1].at;
    return{distinct,first,threshold:distinct>=need,fallback:need>1&&workMs(first,t)>=NOTICE_FALLBACK_H*H};
  };
  const cur=state(rs,now);
  const prev=rs.length?state(rs.slice(1),rs[0].at):{threshold:false,fallback:false};
  const notify=cur.threshold||cur.fallback;
  const why=!cur.distinct?"目前不是缺貨":cur.threshold?(need>1?cur.distinct+" 個人回報無庫存":"有人回報無庫存")
    :cur.fallback?"無庫存超過 "+NOTICE_FALLBACK_H+" 個上班小時還沒補貨（"+cur.distinct+" 個人回報）":"已有 "+cur.distinct+"／"+need+" 個人回報無庫存";
  return{need,distinct:cur.distinct,first:cur.first,threshold:cur.threshold,fallback:cur.fallback,notify,alreadyNotified:prev.threshold||prev.fallback,why};
}

