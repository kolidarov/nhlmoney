require('dotenv').config();
const express=require('express');
const helmet=require('helmet');
const path=require('path');
const fs=require('fs');
const db=require('./db');
const core=require('./core');
const bot=require('./bot');
const ROOT=__dirname;
const PUBLIC=path.join(ROOT,'public');
const PRIVATE=path.join(ROOT,'private');
const PORT=Number(process.env.PORT||3000);
const IS_PROD=process.env.NODE_ENV==='production';
if(!process.env.PUBLIC_BASE_URL&&process.env.RENDER_EXTERNAL_URL) process.env.PUBLIC_BASE_URL=process.env.RENDER_EXTERNAL_URL;
const app=express();
app.set('trust proxy',1);
app.use(helmet({contentSecurityPolicy:false}));
app.use((_req,res,next)=>{res.set('X-Robots-Tag','noindex, nofollow');next();});
app.use(express.urlencoded({extended:false,limit:'10kb'}));
app.use(express.json({limit:'100kb'}));
const wrap=fn=>(req,res,next)=>Promise.resolve(fn(req,res,next)).catch(next);
app.use((req,_res,next)=>{
  req.cookies={};
  for(const part of (req.headers.cookie||'').split(';')){const i=part.indexOf('=');if(i>0){try{req.cookies[part.slice(0,i).trim()]=decodeURIComponent(part.slice(i+1).trim());}catch{}}}
  next();
});
app.use(wrap(async(req,_res,next)=>{
  req.user=null; const t=req.cookies.session;
  if(t&&/^[a-f0-9]{64}$/.test(t)){
    const q=await db.query(`SELECT u.id,u.first_name,s.expires_at AS sub_expires FROM sessions se JOIN users u ON u.id=se.user_id LEFT JOIN subscriptions s ON s.user_id=u.id WHERE se.token_hash=$1 AND se.expires_at>NOW()`,[core.sha(t)]);
    if(q.rowCount){req.user=q.rows[0];req.user.active=!!(req.user.sub_expires&&new Date(req.user.sub_expires)>new Date());}
  }
  next();
}));
const setSession=(res,token)=>res.cookie('session',token,{httpOnly:true,secure:IS_PROD,sameSite:'lax',maxAge:core.SESSION_DAYS*86400000,path:'/'});
const hits=new Map();
function tooMany(ip){const now=Date.now();let h=hits.get(ip);if(!h||h.reset<now){h={n:0,reset:now+60000};hits.set(ip,h);}return ++h.n>10;}
const page=(title,body)=>`<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><link rel="manifest" href="/manifest.webmanifest"><link rel="apple-touch-icon" href="/icon-180.png"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="Билеты"><meta name="theme-color" content="#6fc1fd"><title>${title}</title><style>body{font-family:-apple-system,"Segoe UI",Roboto,Arial,sans-serif;max-width:393px;margin:0 auto;padding:56px 24px;color:#1b1b1b}p{color:#555;line-height:1.45}button{width:100%;padding:14px;border:0;border-radius:12px;background:#1685d8;color:#fff;font-size:17px;font-weight:600}input{width:100%;box-sizing:border-box;padding:14px;margin:8px 0 12px;border:1px solid #ccc;border-radius:12px;font-size:16px}button:disabled{opacity:.6}</style></head><body>${body}</body></html>`;
app.get('/health',wrap(async(_req,res)=>{await db.query('SELECT 1');res.json({ok:true,database:'connected',telegram:'webhook-service'});}));
app.get('/login',(req,res)=>{
  res.set('Cache-Control','no-store');const token=String(req.query.token||'');
  if(!/^[a-f0-9]{64}$/.test(token))return res.status(400).send(page('Ошибка','<h2>Некорректная ссылка</h2><p>Запросите новую у Telegram-бота.</p>'));
  res.send(page('Вход в продукт',`<h2>Вход в продукт</h2><p>Нажмите кнопку ниже, чтобы продолжить. Ссылка одноразовая.</p><form method="post" action="/login"><input type="hidden" name="token" value="${token}"><button type="submit">Войти</button></form>`));
});
app.post('/login',wrap(async(req,res)=>{
  const token=String(req.body?.token||'');const userId=/^[a-f0-9]{64}$/.test(token)?await core.consumeToken(token):null;
  if(!userId)return res.status(401).send(page('Ошибка','<h2>Ссылка истекла</h2><p>Запросите новую в Telegram-боте.</p>'));
  setSession(res,await core.createSession(userId));res.redirect(303,'/');
}));
app.post('/api/login-code',wrap(async(req,res)=>{
  if(tooMany(req.ip))return res.status(429).json({error:'Слишком много попыток. Подождите минуту.'});
  const code=core.normalizeCode(req.body?.code);const userId=code.length===10?await core.consumeToken(code):null;
  if(!userId)return res.status(401).json({error:'Код неверный или устарел.'});
  setSession(res,await core.createSession(userId));res.json({ok:true});
}));
const LR_COOKIE='lr';
const loginPage=key=>page('Вход в продукт',`<h2>Вход в продукт</h2>
<p>${key?'Нажмите кнопку — бот пришлёт в Telegram запрос на подтверждение входа.':'Вставьте личную ссылку из Telegram-бота — бот пришлёт запрос на подтверждение входа.'}</p>
${key?'':'<input id="key" placeholder="Личная ссылка из бота" autocomplete="off" autocapitalize="off" spellcheck="false">'}
<button id="go" type="button">Войти через Telegram</button>
<p id="st" role="status"></p>
<script>
(function(){
  var fixed=${JSON.stringify(key||'')};
  var go=document.getElementById('go'),st=document.getElementById('st');
  function say(t){st.textContent=t;}
  function poll(){
    fetch('/api/login-status',{credentials:'same-origin',cache:'no-store'}).then(function(r){return r.json();}).then(function(d){
      if(d.status==='ok'){say('Готово, открываем…');location.replace('/');return;}
      if(d.status==='pending'){setTimeout(poll,2000);return;}
      go.disabled=false;
      say(d.status==='denied'?'Вход отклонён в Telegram.':'Время ожидания истекло. Попробуйте ещё раз.');
    }).catch(function(){setTimeout(poll,3000);});
  }
  go.onclick=function(){
    var key=fixed;
    if(!key){var m=(document.getElementById('key').value||'').toLowerCase().match(/[a-f0-9]{48}/);key=m?m[0]:'';}
    if(!key){say('Это не похоже на ссылку из бота.');return;}
    go.disabled=true;say('Отправляем запрос в Telegram…');
    fetch('/api/login-request',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify({key:key})})
      .then(function(r){return r.json().then(function(d){return {ok:r.ok,d:d};});})
      .then(function(x){if(!x.ok){go.disabled=false;say(x.d.error||'Ошибка.');return;}say('Подтвердите вход в Telegram — сообщение уже в чате с ботом.');poll();})
      .catch(function(){go.disabled=false;say('Нет связи. Попробуйте ещё раз.');});
  };
  if('serviceWorker' in navigator)navigator.serviceWorker.register('/sw.js').catch(function(){});
})();
</script>`);
app.get('/a/:key',wrap(async(req,res)=>{
  res.set('Cache-Control','no-store');
  const u=await core.findUserByKey(req.params.key);
  if(!u)return res.status(404).send(page('Ссылка недействительна','<h2>Ссылка недействительна</h2><p>Откройте актуальную ссылку в Telegram-боте («🚀 Открыть продукт»).</p>'));
  if(!u.active)return res.status(403).send(page('Доступ закончился','<h2>Доступ закончился</h2><p>Ссылка перестала действовать. Продлите доступ в Telegram-боте — там будет новая ссылка.</p>'));
  res.send(loginPage(req.params.key));
}));
app.post('/api/login-request',wrap(async(req,res)=>{
  res.set('Cache-Control','no-store');
  if(tooMany(req.ip))return res.status(429).json({error:'Слишком много попыток. Подождите минуту.'});
  const u=await core.findUserByKey(String(req.body?.key||''));
  if(!u)return res.status(404).json({error:'Ссылка недействительна. Возьмите актуальную в Telegram-боте.'});
  if(!u.active)return res.status(403).json({error:'Доступ закончился. Продлите его в Telegram-боте.'});
  const ua=req.get('user-agent')||'',r=await core.createLoginRequest(u.id,req.ip,ua);
  if(r.tooMany)return res.status(429).json({error:'Слишком много запросов. Подождите несколько минут.'});
  try{await bot.sendLoginRequest(u.telegram_id,r.publicId,{ip:req.ip,ua});}
  catch(e){console.error('Login request send failed:',e.message);return res.status(502).json({error:'Не удалось отправить запрос в Telegram. Откройте бота и нажмите /start.'});}
  res.cookie(LR_COOKIE,r.secret,{httpOnly:true,secure:IS_PROD,sameSite:'lax',maxAge:5*60000,path:'/'});
  res.json({ok:true});
}));
app.get('/api/login-status',wrap(async(req,res)=>{
  res.set('Cache-Control','no-store');
  const r=await core.claimLoginRequest(req.cookies[LR_COOKIE]);
  if(r.status==='ok'){setSession(res,await core.createSession(r.userId));res.clearCookie(LR_COOKIE,{path:'/'});}
  res.json({status:r.status});
}));
app.get('/api/me',(req,res)=>{res.set('Cache-Control','no-store');if(!req.user)return res.status(401).json({error:'Не выполнен вход'});res.json({firstName:req.user.first_name,active:req.user.active,expiresAt:req.user.sub_expires});});
app.post('/api/logout',wrap(async(req,res)=>{if(req.cookies.session)await db.query('DELETE FROM sessions WHERE token_hash=$1',[core.sha(req.cookies.session)]);res.clearCookie('session',{path:'/'});res.json({ok:true});}));
app.get('/',(req,res)=>{
  res.set('Cache-Control','no-store');
  if(!req.user)return res.send(loginPage(''));
  if(!req.user.active)return res.status(403).send(page('Доступ не активен','<h2>Доступ не активен</h2><p>Продлите доступ через Telegram-бота.</p>'));
  res.sendFile(path.join(PRIVATE,'index.html'));
});
const requireSub=(req,res,next)=>req.user?.active?next():res.sendStatus(401);
app.use('/files',requireSub,(_req,res,next)=>{res.set('Cache-Control','private, no-store');next();},express.static(PRIVATE,{index:false,dotfiles:'ignore'}));
app.use(express.static(PUBLIC,{index:false}));
app.use('/telegram',bot.router);
app.use((_req,res)=>res.status(404).send('Не найдено'));
app.use((err,_req,res,_next)=>{console.error('Request error:',err.message);res.status(500).send('Ошибка сервера');});
(async()=>{
  if(!process.env.TELEGRAM_BOT_TOKEN)throw new Error('TELEGRAM_BOT_TOKEN is required. Add it in Render Environment.');
  if(!process.env.TELEGRAM_ADMIN_IDS||!/^\d+(,\s*\d+)*$/.test(process.env.TELEGRAM_ADMIN_IDS))throw new Error('TELEGRAM_ADMIN_IDS must contain your numeric Telegram ID.');
  await db.query(fs.readFileSync(path.join(ROOT,'schema.sql'),'utf8'));
  const server=app.listen(PORT,async()=>{
    console.log(`Product API listening on ${PORT}`);
    try{await bot.configureWebhook(process.env.PUBLIC_BASE_URL);}
    catch(e){console.error('Webhook setup failed:',e.message);server.close(()=>process.exit(1));}
  });
  const cleanup=setInterval(()=>{
    for(const [k,v] of hits)if(v.reset<Date.now())hits.delete(k);
    db.query("DELETE FROM sessions WHERE expires_at<NOW(); DELETE FROM login_tokens WHERE expires_at<NOW()-INTERVAL '1 day'; DELETE FROM login_requests WHERE expires_at<NOW()-INTERVAL '1 day'").catch(e=>console.error('Cleanup failed:',e.message));
  },3600000);cleanup.unref();
})().catch(e=>{console.error('Startup failed:',e.message);process.exit(1);});
