// 判斷規則：網頁與 Worker（LINE Bot）共用這一份，改這裡兩邊一起生效
export const LEVEL={full:{t:"充足",d:"盒內還有很多",cls:"s-full"},low:{t:"剩少量",d:"只剩幾片",cls:"s-low"},empty:{t:"已用完",d:"盒子是空的",cls:"s-empty"}};
export const KINDS=[]; // 回報不再選種類或尺寸（2026-12 拿掉）；舊回報裡的種類仍保留在資料庫與 CSV
export const STALE_H=6, CONFLICT_MIN=60, COOLDOWN_MIN=5;
export const MIN=60e3, H=60*MIN;

// 最新一筆為準；與前一筆相隔 60 分鐘內且說法不同 → 回報不一致；超過 6 小時沒人回報 → 待確認
// rulings：AI 對「回報不一致」的裁決（見 src/agent.js 的 arbitrate），只補充說明，不會改掉灰色的「回報不一致」
export function status(reports,id,now=Date.now(),rulings=[]){
  const rs=reports.filter(r=>r.loc===id).sort((a,b)=>b.at-a.at);
  if(!rs.length)return{key:"none",label:"尚無回報",cls:"s-unk",rank:3,rs};
  const [a,b]=rs, age=now-a.at;
  if(age>STALE_H*H)return{key:"stale",label:"待確認",why:"超過 "+STALE_H+" 小時沒人回報，上次是「"+LEVEL[a.lv].t+"」",cls:"s-unk",rank:2,rs};
  // 補充端 QR 碼的補貨登記：以補貨的人為準，不算回報不一致
  if(a.restock)return{key:"full",label:LEVEL.full.t,why:"補貨人員 "+ago(a.at,now)+"補過貨",cls:LEVEL.full.cls,rank:0,rs};
  if(b&&a.lv!==b.lv&&a.at-b.at<CONFLICT_MIN*MIN&&(a.lv==="empty")!==(b.lv==="empty"))
  {
    const r=rulings.filter(x=>x.loc===id&&x.at>=a.at).pop(), v=r&&LEVEL[r.verdict];
    return{key:"conflict",label:"回報不一致",why:"一小時內有人說「"+LEVEL[a.lv].t+"」、有人說「"+LEVEL[b.lv].t+"」"+(r?"。AI 判斷："+(v?"較可能是「"+v.t+"」，":"")+r.reason:""),cls:"s-unk",rank:2,rs};
  }
  const rank={full:0,low:1,empty:4}[a.lv];
  return{key:a.lv,label:LEVEL[a.lv].t,cls:LEVEL[a.lv].cls,rank,rs};
}

export function ago(t,now=Date.now()){const m=Math.round((now-t)/MIN);if(m<1)return"剛剛";if(m<60)return m+" 分鐘前";const h=Math.floor(m/60);if(h<24)return h+" 小時前";return Math.floor(h/24)+" 天前"}
