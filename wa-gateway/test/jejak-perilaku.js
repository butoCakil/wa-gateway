/**
 * Jejak perilaku gateway tanpa WhatsApp dan tanpa broker MQTT.
 *
 * MQTT dan Baileys diganti tiruan, lalu skenario tetap dijalankan:
 * pesan masuk nomor baru -> route query -> diteruskan, balasan app,
 * no_inbound_history, app tak terdaftar, payload salah, menu /app, pindah
 * app, dan push dari app yang tidak aktif. Hasilnya JSON (topik terbit,
 * pesan terkirim, isi message_log/sessions/held_messages).
 *
 * Dipakai untuk memastikan perombakan tidak mengubah perilaku:
 *   git worktree add /tmp/lama origin/main
 *   ln -s "$PWD/node_modules" /tmp/lama/wa-gateway/node_modules
 *   node test/jejak-perilaku.js /tmp/lama/wa-gateway /tmp/lama.db > lama.json
 *   node test/jejak-perilaku.js .                    /tmp/baru.db > baru.json
 *   diff lama.json baru.json   # hanya message_id acak yang boleh beda
 */

const path=require('path');const G=path.resolve(process.argv[2])+'/';
process.env.MQTT_URL='mqtt://x';process.env.REGISTERED_APPS='kitacatat,api';
process.env.DB_PATH=process.argv[3];const os=require('os');process.env.AUTH_DIR=path.join(os.tmpdir(),'jejak-auth');process.env.MEDIA_DIR=path.join(os.tmpdir(),'jejak-media');
process.env.SEND_DELAY_MIN_MS='0';process.env.SEND_DELAY_MAX_MS='0';process.env.REPLY_WAIT_SECONDS='1';
process.env.LOG_LEVEL='silent';process.env.DOTENV_CONFIG_QUIET='true';
const trace=[];const strip=(o)=>JSON.parse(JSON.stringify(o,(k,v)=>['timestamp','request_id','created_at','last_activity_at'].includes(k)?undefined:v));
let handlers;
require.cache[require.resolve(G+'src/mqtt/client')]={exports:{createMqttClient:()=>({setHandlers:(h)=>{handlers=h},publish:(t,o,opts)=>{trace.push(['pub',t,strip(o)]);if(t.startsWith('wa/route/query/'))lastQ[t]=o.request_id;},end:async()=>{}})}};
const lastQ={};let cb;
require.cache[require.resolve(G+'src/baileys/connection')]={exports:{startBaileys:(o)=>{cb=o;return{stop(){}}}}};
const sock={sendMessage:async(j,c)=>{trace.push(['send',j,c])},sendPresenceUpdate:async()=>{},readMessages:async()=>{},presenceSubscribe:async()=>{}};
require(G+'src/index.js');
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
(async()=>{
  cb.onStatus('online');cb.onSocketReady(sock);
  const inb=(from,text)=>cb.onMessage({from,phone_number:'628111',text,timestamp:new Date().toISOString(),message_id:'m'+Math.random(),push_name:'U'});
  inb('u1@lid','halo'); await sleep(300);
  for(const app of ['kitacatat','api']){const id=lastQ['wa/route/query/'+app]; handlers.onRouteReply(app,{request_id:id,is_user:app==='kitacatat'});}
  await sleep(300);
  handlers.onOutbound('kitacatat',{to:'u1@lid',text:'balas',request_id:'r1'}); await sleep(500);
  handlers.onOutbound('kitacatat',{to:'u9@lid',text:'x',request_id:'r2'}); await sleep(300);
  handlers.onOutbound('tidakada',{to:'u1@lid',text:'x'}); handlers.onOutbound('api',{to:'u1@lid'});
  inb('u1@lid','/app'); await sleep(500);
  inb('u1@lid','2'); await sleep(500);
  handlers.onOutbound('kitacatat',{to:'u1@lid',text:'push dari app tidak aktif',request_id:'r3'}); await sleep(500);
  const D=require(G+'node_modules/better-sqlite3');const db=new D(process.env.DB_PATH,{readonly:true});
  trace.push(['log',db.prepare('SELECT direction,phone_number,app_name,status FROM message_log ORDER BY id').all()]);
  trace.push(['sessions',db.prepare('SELECT phone_number,active_app FROM sessions ORDER BY phone_number').all()]);
  trace.push(['held',db.prepare('SELECT lid,session_app,text FROM held_messages').all()]);
  console.log(JSON.stringify(trace,null,1));process.exit(0);
})();
