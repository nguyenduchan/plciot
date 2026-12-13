#pragma once
// Trang cài đặt bằng điện thoại (mobile.cpp, GET /m) — một file HTML tự chứa, không tải gì từ Internet.
static const char kMobilePage[] = R"HTML(<!doctype html>
<html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Cài đặt gateway</title><link rel="icon" href="data:,">
<style>
:root{--bg:#0f1419;--card:#1a222b;--line:#2a3541;--tx:#e6edf3;--mu:#8b98a5;--ac:#14b8a6;--ok:#22c55e;--bad:#ef4444;--warn:#f59e0b}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--tx);font:16px/1.4 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;padding-bottom:90px}
header{position:sticky;top:0;z-index:5;background:#0b0f14;border-bottom:1px solid var(--line);padding:10px 16px}
header b{font-size:17px}.sub{color:var(--mu);font-size:13px}
.tabs{display:flex;gap:8px;margin-top:8px}.tabs button{flex:1}
main{padding:12px 16px;max-width:640px;margin:auto}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px;margin:12px 0}
h3{margin:0 0 10px;font-size:16px}label{display:block;color:var(--mu);font-size:13px;margin:10px 0 4px}
select,input{width:100%;padding:12px;border-radius:10px;border:1px solid var(--line);background:#0b0f14;color:var(--tx);font-size:16px}
input.err{border-color:var(--bad)}.errtx{color:var(--bad);font-size:13px;margin-top:4px}
button{padding:12px 14px;border-radius:10px;border:1px solid var(--line);background:#24303c;color:var(--tx);font-size:15px;cursor:pointer}
button.pri{background:var(--ac);border-color:var(--ac);color:#04201d;font-weight:600}button.danger{background:#c0392b;border-color:#c0392b;color:#fff;font-weight:600}button.big{width:100%;padding:16px;font-size:17px}
button.sel{background:var(--ac);color:#04201d;border-color:var(--ac)}button.dan{color:#fca5a5}button:disabled{opacity:.5}
.row{display:flex;gap:8px;align-items:center}.row>*{flex:1}
.stepper{display:flex;gap:8px}.stepper button{width:64px;font-size:24px;flex:none}.stepper input{text-align:center;font-size:22px}
.dev .t{font-weight:600}.dev .m{color:var(--mu);font-size:13px}.vals{margin:8px 0;font-variant-numeric:tabular-nums}
.dot{display:inline-block;width:10px;height:10px;border-radius:50%;background:var(--mu);margin-right:6px}.dot.on{background:var(--ok)}.dot.bad{background:var(--bad)}
.probe{margin-top:8px;padding:8px 10px;border-radius:8px;background:#0b0f14;font-size:15px}
.acts{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}.acts button{flex:1;min-width:84px;padding:10px}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:8px}.ch{background:#0b0f14;border:1px solid var(--line);border-radius:10px;padding:10px}
.ch .n{font-size:13px;color:var(--mu)}.ch .nm{font-weight:600;min-height:20px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sheet{position:fixed;inset:0;background:rgba(0,0,0,.55);display:none;z-index:20}.sheet.open{display:block}
.sheet .in{position:absolute;left:0;right:0;bottom:0;max-height:88vh;overflow:auto;background:var(--card);border-radius:18px 18px 0 0;padding:16px 16px 28px;max-width:640px;margin:auto}
.tpl{padding:12px;border:1px solid var(--line);border-radius:10px;margin:6px 0}.tpl.sel{border-color:var(--ac);background:#0f2a28}
.tpl small{color:var(--mu)}.chk{display:flex;align-items:center;gap:10px;padding:8px 0;border-bottom:1px solid var(--line)}.chk input{width:22px;height:22px;flex:none}
.toast{position:fixed;left:16px;right:16px;bottom:16px;padding:14px;border-radius:12px;background:#24303c;z-index:30;display:none;max-width:608px;margin:auto}
.toast.bad{background:#4c1d1d}.toast.ok{background:#14382c}.muted{color:var(--mu);font-size:13px}
.foot{position:fixed;left:0;right:0;bottom:0;background:#0b0f14;border-top:1px solid var(--line);padding:10px 16px;display:flex;gap:8px}
.foot button{flex:1}
</style></head><body>
<header><b>Cài đặt gateway</b> <span id="hdr" class="sub"></span>
<div class="tabs" id="tabs" style="display:none"><button id="tb-wi" class="sel" onclick="tab('wi')">Wi-Fi</button><button id="tb-ac" onclick="tab('ac')">Tài khoản</button><button id="tb-4g" onclick="tab('4g')">Chế độ mạng</button></div></header>
<main id="main"></main>
<div class="foot" id="foot" style="display:none"><button class="pri" onclick="finish()">▶ Chạy bình thường (kết thúc cài đặt)</button><button onclick="logout()">Đăng xuất</button></div>
<div class="sheet" id="sheet" onclick="if(event.target===this)closeSheet()"><div class="in" id="sheetIn"></div></div>
<div class="toast" id="toast"></div>
<script>
let REV=-1,TOKEN=sessionStorage.getItem('mtok')||'',S=null,TAB='wi',SH=null,timer=null;
const $=id=>document.getElementById(id);
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmt=v=>typeof v!=='number'?'—':String(Number.isInteger(v)?v:Number(v.toPrecision(Math.abs(Math.fround(v)-v)<=Math.abs(v)*6e-9&&String(v).replace(/[-.]/g,'').replace(/^0+/,'').length>=9?7:12)));
function toast(m,k){const t=$('toast');t.textContent=m;t.className='toast '+(k||'');t.style.display='block';clearTimeout(t._h);t._h=setTimeout(()=>t.style.display='none',k==='bad'?6000:3000)}
async function api(m,p,b){
  const r=await fetch(p,{method:m,headers:{'Content-Type':'application/json',Authorization:'Bearer '+TOKEN},body:b?JSON.stringify(b):undefined}).catch(()=>null);
  if(!r)return{Ok:false,Msg:'Mất kết nối tới board — điện thoại còn chung mạng với board?'};
  let j={};try{j=await r.json()}catch(e){}
  if(r.status===401&&p!=='/api/m/login'){TOKEN='';sessionStorage.removeItem('mtok');login();}
  if(j.Ok===undefined)j.Ok=r.ok;
  if(j.Err==='rev_conflict'){closeSheet();await refresh();REV=S?S.Rev:REV;render();}
  return j;
}
function login(msg){
  clearInterval(timer);$('tabs').style.display='none';$('foot').style.display='none';$('hdr').textContent='';
  $('main').innerHTML=`<div class="card"><h3>Đăng nhập kỹ thuật viên</h3>
  <p class="muted">1. Nhấn nút <b>BOOT</b> trên board (còi kêu "bíp").<br>2. Nhập tên của bạn rồi bấm Đăng nhập trong vòng 10 phút.<br>Chủ trạm sẽ nhận thông báo ai đã cài đặt.</p>
  <label>Tên kỹ thuật viên</label><input id="nm" autocomplete="name" value="${esc(localStorage.getItem('mname')||'')}">
  <div id="lerr" class="errtx">${esc(msg||'')}</div><p><button class="pri big" onclick="doLogin()">Đăng nhập</button></p></div>`;
}
async function doLogin(){
  const n=$('nm').value.trim();localStorage.setItem('mname',n);
  const j=await api('POST','/api/m/login',{Name:n});
  if(!j.Ok){$('lerr').textContent=j.Msg||j.Err||'Lỗi';return}
  TOKEN=j.Token;sessionStorage.setItem('mtok',TOKEN);start();
}
async function mut(m,p,b){const j=await api(m,p,Object.assign({Rev:S?S.Rev:undefined},b));if(j.Ok){await refresh();REV=S.Rev;}return j}
async function start(){$('tabs').style.display='flex';$('foot').style.display='flex';$('main').innerHTML='<p class="muted">Đang đọc board…</p>';await refresh();render();clearInterval(timer);timer=setInterval(async()=>{if(SH)return;await refresh();
  if(S&&S.Rev!==REV){const lc=S.LastChange;if(REV>=0&&lc&&lc.Rev===S.Rev&&lc.By!==S.Who)toast(`${lc.By} vừa sửa: ${lc.What}`,'ok');REV=S.Rev;render()}else renderLive()},2000)}
async function refresh(){const j=await api('GET','/api/m/state');if(j.Ok)S=j;
  if(S)$('hdr').textContent=`· ${S.Who||''} · Cloud: ${({Connected:'đã nối',Connecting:'đang nối',Disconnected:'mất nối',Disabled:'chưa cài'})[S.Cloud]||S.Cloud}`+(S.Gateway?' · chế độ gateway PC':'')+(S.Techs&&S.Techs.length>1?' · cùng cài: '+S.Techs.join(', '):'')+(S.SafeMode?' · ⚠ an toàn':'')}
function tab(t){TAB=t;for(const k of['wi','ac','4g'])$('tb-'+k).className=t===k?'sel':'';render()}
function render(){if(!S)return;$('main').innerHTML=TAB==='wi'?wiHtml():TAB==='4g'?mdHtml():acHtml()}
function renderLive(){if(!S)return;
  if(TAB==='ac'){const a=S.Account||{};if(!$('ac')||(a.Registered&&$('curl')))$('main').innerHTML=acHtml();else if($('acmsg'))$('acmsg').innerHTML=claimMsg(a);return}   // ô đăng nhập đang hiện thì không vẽ lại (mất chữ đang gõ)
  if(TAB==='4g'){const e=$('mdlive');if(e)e.innerHTML=mdLive();const b=$('mdsv');if(b)b.disabled=!!(S.Modem||{}).Busy;return}   // chỉ vẽ lại phần trạng thái: không đè ô đang gõ
  }
const devs=k=>S.Devices.filter(d=>d.Kind===k);
function openSheet(h){SH=1;$('sheetIn').innerHTML=h;$('sheet').className='sheet open'}
function closeSheet(){SH=null;$('sheet').className='sheet'}
// Hỏi lại TRONG TRANG: cửa sổ "đăng nhập mạng" (captive.apple.com / Android) không hiện confirm()/alert() — confirm() trả false ngay, nút như "chết"
let ASKF=null;
function ask(msg,ok,danger){return new Promise(res=>{ASKF=res;openSheet(`<p style="white-space:pre-wrap;font-size:16px">${esc(msg)}</p>
  <div class="acts"><button class="${danger?'danger':'pri'}" onclick="askDone(true)">${esc(ok||'Đồng ý')}</button><button onclick="askDone(false)">Huỷ</button></div>`)})}
function askDone(v){const f=ASKF;ASKF=null;closeSheet();if(f)f(v)}
// ---------------- Wi-Fi hotspot (board lên internet qua Wi-Fi: hotspot điện thoại / modem nhà)
let WF=null,WL=null;
async function wifiLoad(){WF=await api('GET','/api/m/wifi');if(TAB==='wi'&&!$('wss'))render()}
function wiHtml(){if(!WF){wifiLoad();return'<p class="muted">Đang đọc Wi-Fi…</p>'}
  if(WF.Supported===false)return'<div class="card"><h3>Wi-Fi</h3><p class="muted">Board này không có Wi-Fi.</p></div>';
  const c=WF.Connected;
  return`<div class="card"><h3>Wi-Fi của board</h3>
  <p>${c?`<span class="dot on"></span>Đã nối <b>${esc(WF.Ssid)}</b> · IP ${esc(WF.Ip)} · tín hiệu ${esc(WF.Rssi)} dBm`:(WF.Saved?'<span class="dot bad"></span>Đã lưu mạng nhưng chưa nối được':'Chưa cài Wi-Fi')}</p>
  <p class="muted">Nhập Wi-Fi hotspot điện thoại hoặc Wi-Fi nhà để board có internet. Nối thử thành công mới lưu. Khi board đổi mạng, Wi-Fi cài đặt <b>PLCIOT-…</b> có thể ngắt vài giây — bắt lại rồi mở lại trang.</p>
  <div class="acts"><button onclick="wifiScan()">Quét Wi-Fi quanh đây</button>${WF.Saved?`<button class="dan" onclick="wifiForget()">Quên mạng đã lưu</button>`:''}</div>
  ${WL?(WL.length?WL.map(w=>`<div class="tpl" onclick="wifiPick(this)" data-s="${esc(w.Ssid)}" data-o="${w.Open?1:0}"><b>${esc(w.Ssid)}</b><br><small>${w.Open?'không mật khẩu':'có mật khẩu'} · ${esc(w.Rssi)} dBm</small></div>`).join(''):'<p class="muted">Không thấy mạng nào.</p>'):''}
  <label>Tên Wi-Fi (SSID)</label><input id="wss" autocapitalize="none" autocorrect="off" value="${esc(WF.Ssid||'')}" oninput="wifiSsidChange()">
  <div id="wsprow"><label>Mật khẩu (để trống nếu Wi-Fi không có mật khẩu)</label><input id="wsp" type="password" autocomplete="off"></div>
  <p id="wsopen" class="muted" style="display:none">Mạng này không có mật khẩu — không cần nhập, bấm "Nối và lưu".</p>
  <p><button class="pri big" onclick="wifiSave()">Nối và lưu</button></p></div>`}
// Bấm một mạng trong danh sách → cửa sổ nhập mật khẩu (như trên máy tính) → "Nối" là nối thử + lưu luôn.
let WP=null;
// Tên đang gõ khớp một mạng ĐÃ QUÉT là mạng mở (không mật khẩu) → báo và ẩn ô mật khẩu.
function wifiSsidChange(){const v=($('wss')||{}).value;const w=(WL||[]).find(x=>x.Ssid===v);const open=!!(w&&w.Open);
  const r=$('wsprow'),o=$('wsopen');if(r)r.style.display=open?'none':'';if(o)o.style.display=open?'':'none';if(open&&$('wsp'))$('wsp').value=''}
function wifiPick(el){const s=el.dataset.s,open=el.dataset.o==='1';WP={s,open};$('wss').value=s;wifiSsidChange();
  openSheet(`<h3 style="margin:0 0 8px">${esc(s)}</h3>
  ${open?'<p class="muted">Mạng không có mật khẩu.</p>':`<label>Mật khẩu Wi-Fi</label><input id="wpp" type="password" autocomplete="off" autocapitalize="none" autocorrect="off" style="width:100%">
  <label style="display:flex;gap:8px;align-items:center;margin-top:8px"><input type="checkbox" style="width:auto" onchange="$('wpp').type=this.checked?'text':'password'"> Hiện mật khẩu</label>`}
  <div class="acts"><button class="pri big" onclick="wifiSheetGo()">Nối</button><button onclick="closeSheet()">Huỷ</button></div>`);
  const i=$('wpp');if(i)setTimeout(()=>i.focus(),60)}
async function wifiSheetGo(){const p=$('wpp'),pw=p?p.value:'';if(!WP)return;
  if(!WP.open&&pw.length<8){toast('Mật khẩu Wi-Fi từ 8 ký tự','bad');return}
  const s=WP.s;closeSheet();await wifiConnect(s,pw)}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
// Quét / nối chạy NỀN trên board; lúc đó hotspot cài đặt rớt vài giây → trang hỏi lại, mất kết nối thì thử tiếp (không báo lỗi ngay).
async function wifiScan(){toast('Đang quét Wi-Fi… điện thoại có thể mất kết nối vài giây, trang tự thử lại');await api('POST','/api/m/wifi/scan');
  for(let i=0;i<24;i++){await sleep(1500);const j=await api('GET','/api/m/wifi/scan');
    if(j&&Array.isArray(j.Nets)&&j.Scanning===false&&j.Age>=0&&j.Age<60){WL=j.Nets;$('toast').style.display='none';render();wifiSsidChange();return}}
  toast('Quét Wi-Fi chưa xong — bấm Quét lại hoặc gõ tay tên mạng ở ô bên dưới','bad')}
async function wifiConnect(s,pw){toast('Đang nối "'+s+'"… điện thoại có thể mất kết nối vài giây, trang tự thử lại (tối đa ~40 giây)');
  const j=await api('PUT','/api/m/wifi',{Ssid:s,Password:pw});
  if(j.Ok===false&&j.Err){toast(j.Msg||j.Err,'bad');return}   // board từ chối ngay (sai độ dài, đang bận…); mất kết nối thì j.Err trống → cứ hỏi lại
  for(let i=0;i<28;i++){await sleep(1500);const w=await api('GET','/api/m/wifi');const b=w&&w.Job;
    if(b&&b.Op==='connect'&&b.Ssid===s&&b.Done&&!b.Busy){if($('wsp'))$('wsp').value='';toast(b.Ok?'Đã nối '+s+' và lưu':(b.Msg||b.Err||'Không nối được'),b.Ok?'ok':'bad');WF=w;render();return}}
  toast('Chưa biết kết quả nối — mở lại tab Wi-Fi để xem trạng thái','bad')}
async function wifiSave(){const s=$('wss').value.trim();if(!s){toast('Nhập tên Wi-Fi','bad');return}await wifiConnect(s,$('wsp').value)}
async function wifiForget(){if(!(await ask('Quên mạng Wi-Fi đã lưu? Board sẽ không tự nối Wi-Fi này nữa.','Quên',true)))return;
  const j=await api('PUT','/api/m/wifi',{Ssid:''});toast(j.Ok?'Đã quên mạng':(j.Msg||j.Err),j.Ok?'ok':'bad');await wifiLoad();render()}
// ---------------- modem 4G USR-DR502 trên cổng RS485
const age=s=>s<90?s+' giây trước':s<5400?Math.round(s/60)+' phút trước':Math.round(s/3600)+' giờ trước';
const bars=c=>c<0||c===99||c===undefined?'không rõ':c>21?'mạnh':c>=16?'khá':c>=4?'yếu':'rất yếu';
function mdLive(){const m=S.Modem||{},i=m.Info;if(!m.Enabled)return'';
  const row=(k,v)=>`<div class="chk" style="justify-content:space-between"><span class="muted">${k}</span><b style="text-align:right;word-break:break-all">${v}</b></div>`;
  let h=`<div class="card"><h3>Trạng thái</h3>`;
  if(m.Busy)h+=`<p>⏳ ${esc(m.Step||m.Op||'đang làm…')}</p>`;
  if(m.Err)h+=`<p class="errtx">⚠ ${esc(m.Err)}</p>`;
  if((m.Route||'').includes('g'))h+=`<p><span class="dot ${m.Linked?'on':'bad'}"></span>Đường dữ liệu 4G: <b>${m.Linked?'đang mở':'chưa mở'}</b> <span class="muted">· đã truyền ${((m.TxBytes||0)/1048576).toFixed(2)} MB lên, ${((m.RxBytes||0)/1048576).toFixed(2)} MB xuống từ lúc board khởi động</span></p>`;
  if(i){h+=`<p><span class="dot ${i.Lte?'on':'bad'}"></span><b>${i.Lte?'Đang ở mạng 4G (LTE)':'KHÔNG ở 4G: '+esc(i.Net||'không rõ')}</b> <span class="muted">· ${age(i.AgeSec)}</span></p>`+
    row('Sóng',`${bars(i.Csq)}${i.Dbm!==undefined?' ('+i.Dbm+' dBm)':''}`)+row('Số thuê bao',esc(i.Number||'SIM không ghi số'))+row('ICCID (số SIM)',esc(i.Iccid||'—'))+row('IMEI modem',esc(i.Imei||'—'))+
    row('APN',esc(i.Apn||'—'))+row('Địa chỉ IP 4G',esc(i.Ip||'—'))+row('Chế độ làm việc',esc(i.Mode||'—'))+row('Cấu hình chuẩn',i.Std?'đã đặt':'chưa')+row('Giờ mạng',esc(i.Time||'—'))+row('Firmware modem',esc(i.Version||'—'))}
  else if(!m.Busy)h+='<p class="muted">Chưa đọc được thông tin từ modem.</p>';
  if(m.Restarts)h+=`<p class="muted">Board đã khởi động lại modem ${m.Restarts} lần.</p>`;
  if(m.Clears)h+=`<p class="muted">Board đã khôi phục gốc modem ${m.Clears} lần từ lúc khởi động.</p>`;
  const dis=m.Busy?'disabled':'';
  h+=`<div class="acts"><button ${dis} onclick="mdRun('info')">Đọc thông tin</button><button ${dis} onclick="mdRun('restart')">Khởi động lại modem</button></div>
  <div class="acts"><button ${dis} onclick="mdReset()">Khôi phục gốc modem rồi cấu hình lại</button></div></div>`;
  return h}
function mdHtml(){const m=S.Modem||{},ext=devs('rs485');
  const opt=(list,v)=>list.map(([x,n])=>`<option value="${x}" ${x===v?'selected':''}>${n}</option>`).join('');
  const cur=(m.Route||'dw'),on4=m.Enabled;
  const MODES=[['dw','Dây → Wi-Fi','Mặc định: dùng dây mạng, mất thì sang Wi-Fi. Không dùng 4G.'],['w','Chỉ Wi-Fi','Chỉ đi qua Wi-Fi.'],['g','Chỉ 4G','Chỉ đi qua modem 4G (bật modem nếu chưa bật).'],['dwg','Dây → Wi-Fi → 4G dự phòng','Ưu tiên dây / Wi-Fi, mất cả hai thì dùng 4G.']];
  const eff=(!on4)?cur.replace('g',''):cur;
  const modeCard=`<div class="card"><h3>Chế độ mạng</h3><p>Hiện tại: <b>${esc((MODES.find(x=>x[0]===eff)||[0,'Tuỳ chỉnh'])[1])}</b>${!on4&&cur.includes('g')?' <span class="errtx">— đã chọn 4G nhưng modem chưa bật</span>':''}</p>
  ${MODES.map(([r,n,d])=>`<div class="tpl" onclick="mdMode('${r}')" style="${r===eff?'border:2px solid #0a84ff':''}"><b>${r===eff?'✓ ':''}${n}</b><br><small>${d}</small></div>`).join('')}</div>`;
  return modeCard+`<div class="card"><h3>Modem 4G USR-DR502 · tuỳ chỉnh nâng cao</h3><p class="muted">Nối A↔A, B↔B vào cổng RS485 của board; modem cấp nguồn riêng 9–36 V DC. Modem dùng <b>riêng</b> cổng RS485 (không chung dây với thiết bị Modbus).<br>Mạng của modem: <b>chỉ 4G</b>.<br>Modem đã cài sẵn gì cũng dùng được: board tự dò tốc độ cổng nối tiếp, modem lạ thì khôi phục gốc rồi đặt cấu hình chuẩn.</p>
  ${!m.Enabled&&ext.length?`<p class="errtx">Đang có thiết bị RS485 (${ext.map(d=>esc(d.Title)).join(', ')}) — xoá trước khi bật modem.</p>`:''}
  <label class="chk"><input type="checkbox" id="mden" ${m.Enabled?'checked':''}><span>Dùng modem 4G trên cổng RS485</span></label>
  <label>APN của nhà mạng (Viettel: v-internet)</label><input id="mdapn" autocapitalize="off" value="${esc(m.Apn)}">
  <div class="row"><div><label>Tài khoản APN (thường để trống)</label><input id="mdus" autocapitalize="off" value="${esc(m.User)}"></div><div><label>Mật khẩu APN</label><input id="mdpw" type="password" placeholder="${m.HasPass?'(giữ nguyên)':''}"></div></div>
  <div class="row"><div><label>Xác thực APN</label><select id="mdau">${opt([[0,'Không'],[1,'PAP (1)'],[2,'CHAP (2)']],m.Auth)}</select></div>
  <div><label>Tốc độ cổng nối tiếp</label><select id="mdbd">${opt([115200,57600,38400,19200,9600].map(b=>[b,b]),m.Baud)}</select></div></div>
  <label>Tự kiểm tra số dư + data</label><select id="mdch">${opt([[0,'Tắt (chỉ khi bấm)'],[12,'12 giờ một lần'],[24,'Mỗi ngày'],[168,'Mỗi tuần']],m.CheckHours)}</select>
  <p><button id="mdsv" class="pri" style="width:100%" ${m.Busy?'disabled':''} onclick="mdSave()">Lưu và cấu hình modem</button></p></div><div id="mdlive">${mdLive()}</div>`}
// Chọn chế độ mạng: đặt thứ tự đường nối; có 4G thì tự bật modem; rồi lưu luôn.
async function mdMode(r){if(!(await ask('Đổi chế độ mạng của board? Board sẽ nối lại cloud theo chế độ mới.','Đổi')))return;
  MDR=r;if(r.includes('g'))$('mden').checked=true;await mdSave();MDR=null}
let MDR=null;   // chế độ mạng đang chọn (thứ tự đường nối) — chọn ở thẻ "Chế độ mạng", không có ô riêng
async function mdSave(){const route=MDR||(S.Modem||{}).Route||'dw';
  if(!route)return toast('Chọn ít nhất một đường nối','bad');
  if(route.includes('g')&&!$('mden').checked)return toast('Đã chọn 4G nhưng chưa tích "Dùng modem 4G trên cổng RS485" — tích ô đó rồi lưu','bad');
  if(new Set(route).size!==route.length)return toast('Mỗi đường chỉ chọn một lần','bad');
  const b={Enabled:$('mden').checked,Apn:$('mdapn').value.trim(),User:$('mdus').value.trim(),Auth:+$('mdau').value,Baud:+$('mdbd').value,CheckHours:+$('mdch').value,Route:route};
  if($('mdpw').value||!b.User)b.Pass=$('mdpw').value;
  const j=await api('PUT','/api/m/modem',b);toast(j.Msg||j.Err||'Đã lưu',j.Ok?'ok':'bad');if(!j.Ok)return;await refresh();REV=S.Rev;render()}
async function mdReset(){if(await ask('Xoá mọi cài đặt đang có trong modem (về mặc định của hãng) rồi đặt lại cấu hình chuẩn? Đường 4G đứt khoảng 1–3 phút.','Khôi phục',true))await mdRun('reset')}
async function mdRun(op){const j=await api('POST','/api/m/modem/run',{Op:op});if(!j.Ok)toast(j.Msg||j.Err,'bad');await refresh();renderLive()}
// ---------------- gắn tài khoản chủ trạm (mã 8 số, chủ trạm duyệt trên webapp — điện thoại không nhập mật khẩu)
function acHtml(){const a=S.Account||{};
  const form=`<label>Mã ghép (8 số)</label><input id="ac" inputmode="numeric" autocomplete="one-time-code" maxlength="9" placeholder="1234 5678" style="font-size:28px;letter-spacing:4px;text-align:center">
   <p><button class="pri big" onclick="acLogin()">Gắn gateway vào tài khoản</button></p>
   <p class="muted"><b>Lấy mã:</b> mở webapp (đăng nhập như bình thường) → <b>Cài đặt → Hỗ trợ từ xa → bật cho phép</b>, mã ghép hiện ngay đó. Mã dùng một lần, hết hạn sau 10 phút. Nên tạo mã trước, rồi mới nối Wi-Fi của board. Wi-Fi cài đặt của board không có mật khẩu nên <b>không gõ mật khẩu ở đây</b>; board cần internet (tab Wi-Fi / dây / 4G) để đổi mã.</p>`;
  if(!a.Registered&&a.ClaimUrl)return claimHtml(a)+netHtml();
  return`<div class="card"><h3>Gắn vào tài khoản</h3>${a.Registered?`<p><span class="dot on"></span>Đã gắn tài khoản · <b>${esc(a.Site)}/${esc(a.Device)}</b> · Cloud: ${esc(S.Cloud)}</p>
   <p class="muted">Gắn sang tài khoản khác: nhập mã của tài khoản đó (chủ cũ phải đồng ý trên webapp).</p>${form}`:
   `<p class="muted">Board chưa gắn tài khoản nào nên chưa lên webapp.</p>${form}`}</div>${netHtml()}`}
// ---------------- kích hoạt board chưa có chủ: lưu mã lấy trước, hoặc đưa QR / link cho chủ (không cần mạng lúc này)
// ảnh PNG (không phải SVG) để giữ tay lên là lưu được vào điện thoại, mở lại lúc nào cũng được khi board chưa có chủ
function qrImg(q){if(!q||!q.length)return'';const n=q.length,s=10,m=4*s,w=n*s+2*m,c=document.createElement('canvas');c.width=w;c.height=w+50;
  const g=c.getContext('2d');g.fillStyle='#fff';g.fillRect(0,0,c.width,c.height);g.fillStyle='#000';
  q.forEach((r,y)=>{for(let x=0;x<n;x++)if(r[x]==='1')g.fillRect(m+x*s,m+y*s,s,s)});
  g.font='bold 20px sans-serif';g.textAlign='center';g.fillText('Thêm bộ điều khiển PLCIOT',w/2,w+6);g.font='16px sans-serif';g.fillText('Quét mã này khi có internet',w/2,w+30);
  const u=c.toDataURL('image/png');
  return`<img src="${u}" alt="QR thêm bộ điều khiển" style="width:100%;max-width:260px;display:block;margin:8px auto">
  <p><a href="${u}" download="plciot-qr.png" style="display:block;text-align:center">Lưu ảnh QR</a></p><p class="muted">Không lưu được thì giữ tay lên ảnh, hoặc chụp màn hình.</p>`}
function claimMsg(a){return a.Msg?esc(a.Msg):a.CodeSaved?'Đã lưu mã — board lên mạng là tự gắn.':''}
function claimHtml(a){return`<div class="card"><h3>Có mã kích hoạt</h3><p class="muted">Lấy trước trên webapp: <b>Cài đặt → Gateway → Thêm bộ điều khiển</b> (dùng trong 24 giờ). Chưa cần mạng.</p>
  <input id="ac" inputmode="numeric" autocomplete="one-time-code" maxlength="9" placeholder="1234 5678" style="font-size:28px;letter-spacing:4px;text-align:center">
  <p><button class="pri big" onclick="acSave()">Lưu mã</button></p><p id="acmsg" class="muted">${claimMsg(a)}</p></div>
  <div class="card"><h3>Chưa có mã: lưu QR để thêm sau</h3><p class="muted">Lưu ảnh (tự dùng) hoặc gửi cho chủ. Khi có internet thì quét, đăng nhập và bấm <b>Thêm vào tài khoản</b>. Ảnh dùng được tới khi board có chủ; ai thêm trước thì nhận board.</p>${qrImg(a.Qr)}
  <input id="curl" readonly value="${esc(a.ClaimUrl)}" onclick="this.select()"><p><button style="width:100%" onclick="acCopy()">Chép link</button></p></div>`}
async function acSave(){const c=$('ac').value.replace(/\D/g,'');if(c.length!==8){toast('Nhập đủ mã 8 chữ số','bad');return}
  const j=await api('POST','/api/m/account/code',{Code:c});toast(j.Msg||j.Err,j.Ok?'ok':'bad');if(j.Ok){$('ac').value='';await refresh();renderLive()}}
function acCopy(){const i=$('curl');i.select();i.setSelectionRange(0,999);toast(document.execCommand('copy')?'Đã chép link':'Giữ vào ô link để chép',  'ok')}
async function acLogin(){const c=$('ac').value.replace(/\D/g,'');if(c.length!==8){toast('Nhập đủ mã 8 chữ số','bad');return}
  toast('Đang gắn…');const j=await api('POST','/api/m/account/login',{Code:c});
  if($('ac'))$('ac').value='';await refresh();render();toast(j.Ok?(j.Msg||'Đã gắn tài khoản '+j.User):(j.Msg||j.Err),j.Ok?'ok':'bad')}
function netHtml(){const n=S.Net||{},l=[];if(n.Wifi)l.push(`Wi-Fi <b>${esc(n.Wifi)}</b>`);if(n.Eth)l.push(`dây <b>${esc(n.Eth)}</b>`);
  return`<div class="card"><h3>Địa chỉ board</h3><p>${l.length?l.join(' · '):'Chưa nối mạng nội bộ (chỉ Wi-Fi cài đặt)'}</p>
   <p class="muted">${location.hostname==='192.168.4.1'?'Bạn đang nối Wi-Fi cài đặt của board (không có internet). Đăng nhập tài khoản cần board có internet: nối Wi-Fi hotspot ở tab Wi-Fi (hoặc cắm dây / 4G). ':''}Lần sau: nhấn BOOT → bắt Wi-Fi <b>PLCIOT-…</b> của board, hoặc cùng mạng thì mở https://${esc(n.Wifi||n.Eth||'IP-board')}/m.</p></div>`}
async function finish(){if(S&&S.Account&&!S.Account.Registered&&!(await ask('Board CHƯA gắn tài khoản chủ trạm (chưa lên app). Vẫn chuyển sang chạy bình thường?','Vẫn chạy',true)))return;
  if(!(await ask('Kết thúc cài đặt và chuyển board sang CHẠY BÌNH THƯỜNG?\n\n• Cấu hình đã lưu được giữ, board đọc/điều khiển thiết bị như thường.\n• Phiên cài đặt kết thúc, Wi-Fi cài đặt tắt. Muốn cài lại: nhấn nút BOOT trên board.','▶ Chạy bình thường',false)))return;
  const j=await api('POST','/api/m/finish',{});if(j.Ok){TOKEN='';sessionStorage.removeItem('mtok');clearInterval(timer);$('tabs').style.display='none';$('foot').style.display='none';$('main').innerHTML=`<div class="card"><h3>▶ Board đang chạy bình thường</h3><p>${esc(j.Msg)}</p><p class="muted">Có thể đóng trang này. Điện thoại sẽ tự rời Wi-Fi cài đặt.</p></div>`}else toast(j.Msg||j.Err,'bad')}
async function logout(){await api('POST','/api/m/logout',{});TOKEN='';sessionStorage.removeItem('mtok');login()}
if(TOKEN)start();else login();
</script></body></html>)HTML";
