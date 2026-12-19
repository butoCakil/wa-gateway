const path=require('path');const fs=require('fs');const assert=require('assert');
/**
 * Uji multi-nomor tanpa WhatsApp dan tanpa broker MQTT (Baileys & MQTT tiruan):
 * dua akun (bawaan + 'toko' dari accounts.json), pemetaan app ke nomor,
 * route query per nomor, abaikan pesan antar-nomor sendiri, menu /app per
 * nomor, logout -> account_offline (tidak dialihkan), muat ulang accounts.json.
 *   node test/multi-nomor.js
 */
const os=require('os');
const G=path.resolve(__dirname,'..')+'/';
const T=fs.mkdtempSync(path.join(os.tmpdir(),'multi-nomor-'));
process.chdir(T);
Object.assign(process.env,{MQTT_URL:'mqtt://x',REGISTERED_APPS:'kitacatat,api,api/toko',MENU_HIDDEN_APPS:'api',DB_PATH:T+'/m.db',
 AUTH_DIR:T+'/auth',MEDIA_DIR:T+'/media',SEND_DELAY_MIN_MS:'0',SEND_DELAY_MAX_MS:'0',REPLY_WAIT_SECONDS:'0',LOG_LEVEL:'silent',
 ACCOUNTS_FILE:T+'/accounts.json',DOTENV_CONFIG_QUIET:'true'});
const acc=(status)=>fs.writeFileSync(T+'/accounts.json',JSON.stringify({accounts:[{id:'toko',phone:'62857000',label:'Toko',status,apps:['api/toko']}]}));
acc('active');
const pubs=[];const lastQ={};let handlers;
require.cache[require.resolve(G+'src/mqtt/client')]={exports:{createMqttClient:()=>({setHandlers:(h)=>{handlers=h},publish:(t,o)=>{pubs.push([t,o]);if(t.startsWith('wa/route/query/'))lastQ[t]=o.request_id;},end:async()=>{}})}};
const cbs={};const sent=[];
require.cache[require.resolve(G+'src/baileys/connection')]={exports:{startBaileys:(o)=>{cbs[o.config.accountId]=o;o.authDirSeen=o.config.authDir;return{stop(){o.stopped=true}}}}};
const mk=(acc,id,lid)=>({user:{id,lid},sendMessage:async(j,c)=>{sent.push([acc,j,c.text])},sendPresenceUpdate:async()=>{},readMessages:async()=>{}});
require(G+'src/index.js');
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
const ack=(app)=>pubs.filter(p=>p[0]===`wa/outbound/${app}/ack`).map(p=>p[1]).pop();
(async()=>{
  assert.deepStrictEqual(Object.keys(cbs).sort(),['default','toko']);
  assert.strictEqual(cbs.toko.authDirSeen,'auth_akun/toko');
  cbs.default.onStatus('online');cbs.default.onSocketReady(mk('default','6285111:1@s.whatsapp.net','999:1@lid'));
  cbs.toko.onStatus('online');cbs.toko.onSocketReady(mk('toko','62857000:2@s.whatsapp.net','888:2@lid'));
  assert.ok(pubs.some(p=>p[0]==='wa/account/toko/status'&&p[1].status==='online'));
  assert.ok(pubs.some(p=>p[0]==='wa/gateway/status'&&p[1].status==='online'));
  assert.ok(!pubs.some(p=>p[0]==='wa/gateway/status'&&p[1].account==='toko'));
  // 1. klien toko kirim sebelum u1 pernah chat nomor toko
  handlers.onOutbound('api',{to:'u1@lid',text:'a',client_id:'toko',request_id:'r1'}); await sleep(200);
  assert.strictEqual(ack('api').reason,'no_inbound_history');
  // 2. u1 chat nomor toko -> route query HANYA ke api/toko
  const inb=(a,from,text,phone)=>cbs[a].onMessage({from,phone_number:phone||null,text,timestamp:new Date().toISOString(),message_id:'m'+Math.random()});
  inb('toko','u1@lid','halo toko','62811'); await sleep(100);
  const queried=pubs.filter(p=>p[0].startsWith('wa/route/query/')).map(p=>p[0]);
  assert.ok(queried.every(q=>q==='wa/route/query/api/toko'), 'query hanya ke api/toko: '+queried);
  if(queried.length) handlers.onRouteReply('api/toko',{request_id:lastQ['wa/route/query/api/toko'],is_user:false}); await sleep(100);
  assert.ok(pubs.some(p=>p[0]==='wa/inbound/api/toko'&&p[1].text==='halo toko'));
  assert.ok(!pubs.some(p=>p[0]==='wa/inbound/kitacatat'));
  handlers.onOutbound('api',{to:'u1@lid',text:'balasan toko',client_id:'toko',request_id:'r2'}); await sleep(200);
  assert.deepStrictEqual(sent.pop(),['toko','u1@lid','balasan toko']);
  // 3. kitacatat lewat nomor bawaan
  inb('default','u2@lid','halo','62822'); await sleep(100);
  handlers.onRouteReply('kitacatat',{request_id:lastQ['wa/route/query/kitacatat'],is_user:true}); await sleep(100);
  handlers.onOutbound('kitacatat',{to:'u2@lid',text:'dari default',request_id:'r3'}); await sleep(200);
  assert.deepStrictEqual(sent.pop(),['default','u2@lid','dari default']);
  // 4. pesan dari nomor gateway sendiri diabaikan (lid & nomor)
  const n=pubs.length; inb('toko','999@lid','x'); inb('default','zzz@lid','y','62857000'); await sleep(100);
  assert.strictEqual(pubs.length,n);
  // 5. menu /app di nomor bawaan tidak menampilkan app toko
  inb('default','u2@lid','/app'); await sleep(200);
  assert.ok(/hanya ada satu aplikasi: kitacatat/.test(sent.pop()[2]));
  // 6. toko logout -> gagal account_offline, tidak lewat default
  cbs.toko.onSocketDown(); cbs.toko.onStatus('offline',{reason:'logged-out'});
  handlers.onOutbound('api',{to:'u1@lid',text:'b',client_id:'toko',request_id:'r4'}); await sleep(200);
  assert.strictEqual(ack('api').reason,'account_offline'); assert.strictEqual(sent.length,0);
  // 7. accounts.json -> disabled: unit dihentikan, tetap account_offline
  await sleep(1100); acc('disabled'); await sleep(3500);
  assert.ok(cbs.toko.stopped); assert.ok(pubs.some(p=>p[0]==='wa/account/toko/status'&&p[1].status==='stopped'));
  handlers.onOutbound('api',{to:'u1@lid',text:'c',client_id:'toko',request_id:'r5'}); await sleep(100);
  assert.strictEqual(ack('api').reason,'account_offline');
  // 8. aktif lagi -> unit baru dijalankan
  delete cbs.toko; acc('active'); await sleep(3500); assert.ok(cbs.toko);
  // 9. log per akun
  const D=require(G+'node_modules/better-sqlite3');const db=new D(T+'/m.db',{readonly:true});
  console.log(db.prepare('SELECT account_id,direction,status,COUNT(*) n FROM message_log GROUP BY 1,2,3').all());
  console.log('MULTI LULUS');process.exit(0);
})().catch(e=>{console.error(e);process.exit(1)});
