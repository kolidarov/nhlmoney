// Telegram: пользовательское меню и административные команды. Сайт открывается только как продукт.
const express = require('express');
const crypto = require('crypto');
const db = require('./db');
const core = require('./core');
const { PRICES } = require('./payments');
const router = express.Router();
const isAdmin = id => (process.env.TELEGRAM_ADMIN_IDS || '').split(',').map(x=>x.trim()).filter(Boolean).includes(String(id));
const rub = k => `${(Number(k)/100).toFixed(2).replace(/\.00$/,'')} ₽`;
const date = d => new Date(d).toLocaleString('ru-RU',{timeZone:'Europe/Moscow',dateStyle:'medium'});
const esc = s => String(s ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const pendingBroadcast = new Map();

async function tg(method, body) {
  const token=process.env.TELEGRAM_BOT_TOKEN;
  if(!token) throw new Error('TELEGRAM_BOT_TOKEN is not set');
  const r=await fetch(`https://api.telegram.org/bot${token}/${method}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  const data=await r.json().catch(()=>({}));
  if(!r.ok || !data.ok) throw new Error(`Telegram API ${method}: ${data.description || r.status}`);
  return data.result;
}
const send=(chat_id,text,keyboard)=>tg('sendMessage',{chat_id,text,parse_mode:'HTML',disable_web_page_preview:true,reply_markup:keyboard?{inline_keyboard:keyboard}:undefined});
const mainMenu=(admin=false)=>[
  [{text:'👤 Профиль',callback_data:'profile'},{text:'💰 Баланс',callback_data:'balance'}],
  [{text:`30 дней · ${rub(PRICES[30])}`,callback_data:'buy30'},{text:`90 дней · ${rub(PRICES[90])}`,callback_data:'buy90'}],
  [{text:'📜 История',callback_data:'history'}],
  [{text:'🚀 Открыть продукт',callback_data:'product'}],
  ...(admin?[[{text:'🛠 Администрирование',callback_data:'admin'}]]:[])
];
const adminMenu=[
  [{text:'📊 Статистика',callback_data:'admin_stats'},{text:'👥 Последние пользователи',callback_data:'admin_users'}],
  [{text:'📖 Команды администратора',callback_data:'admin_help'}],
  [{text:'⬅️ Главное меню',callback_data:'home'}]
];
// Согласие с условиями: пока пользователь не нажмёт «Подтвердить», бот ничего больше не делает.
const TERMS_TEXT='Нажимая «Подтвердить», вы соглашаетесь: продукт — только интерактивный симулятор. За использование в других целях и последствия отвечаете вы.';
const sendTerms=chat=>send(chat,TERMS_TEXT,[[{text:'✅ Подтвердить',callback_data:'terms_ok'}]]);
async function welcome(chat,from,user,admin,withTrial=true){
  const trial=withTrial?await core.grantTrial(user.id):null;
  const trialText=trial?`\n\n🎁 <b>Пробный период: ${trial.days} дн.</b>\nДоступ открыт до ${date(trial.expiresAt)}. Нажмите «🚀 Открыть продукт», чтобы войти.`:'';
  return send(chat,`<b>Добро пожаловать, ${esc(from.first_name||'пользователь')}!</b>\n\nTelegram-бот управляет вашим аккаунтом, балансом и доступом к продукту.${trialText}`,mainMenu(admin));
}
// Сообщение с запросом подтверждения входа: кнопки видит и может нажать только владелец аккаунта.
async function sendLoginRequest(telegramId, publicId, info = {}) {
  const when = new Date().toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', dateStyle: 'medium', timeStyle: 'short' });
  return send(telegramId,
    `🔐 <b>Запрос входа в продукт</b>\n${when} (МСК)\nIP: <code>${esc(info.ip || '—')}</code>\nУстройство: ${esc(String(info.ua || '—').slice(0, 90))}\n\nЭто вы? Если нет — нажмите «Не я».`,
    [[{ text: '✅ Это я, войти', callback_data: 'la:' + publicId }, { text: '❌ Не я', callback_data: 'ld:' + publicId }]]);
}
async function upsertUser(from){
  const q=await db.query(`INSERT INTO users(telegram_id,username,first_name) VALUES($1,$2,$3)
    ON CONFLICT(telegram_id) DO UPDATE SET username=EXCLUDED.username,first_name=EXCLUDED.first_name RETURNING id,terms_accepted_at`,
    [String(from.id),from.username||null,from.first_name||'']);
  return q.rows[0];
}
async function profileText(user,telegramId){
  const [sub,bal]=await Promise.all([core.getSubscription(user.id),core.getWallet(user.id)]);
  return `<b>Ваш профиль</b>\nTelegram ID: <code>${telegramId}</code>\nБаланс: <b>${rub(bal)}</b>\nДоступ: ${sub?`активен до ${date(sub)}`:'не активен'}`;
}
async function statsText(){
  const q=await db.query(`SELECT COUNT(*)::int AS users, COUNT(*) FILTER(WHERE created_at>NOW()-INTERVAL '24 hours')::int AS new24 FROM users`);
  const active=await db.query('SELECT COUNT(*)::int AS n FROM subscriptions WHERE expires_at>NOW()');
  const wallet=await db.query('SELECT COALESCE(SUM(wallet_balance_kopecks),0)::bigint AS n FROM users');
  return `<b>Статистика</b>\nПользователей: ${q.rows[0].users}\nНовых за 24 часа: ${q.rows[0].new24}\nС активным доступом: ${active.rows[0].n}\nСуммарный баланс: ${rub(wallet.rows[0].n)}`;
}
async function grantCommand(chat,text,adminId){
  const [,tid,ds]=text.trim().split(/\s+/); const days=Number(ds);
  if(!/^\d+$/.test(tid||'')||!Number.isInteger(days)||days<1||days>3650) return send(chat,'Формат: <code>/grant TELEGRAM_ID ДНИ</code>');
  const u=await db.query('SELECT id FROM users WHERE telegram_id=$1',[tid]);
  if(!u.rowCount) return send(chat,'Пользователь ещё не запускал бота командой /start.');
  const done=await core.grantDays(u.rows[0].id,days,adminId);
  await send(chat,`Доступ для <code>${tid}</code> выдан до ${date(done.expiresAt)}.`);
  await send(tid,`Администратор открыл вам доступ на ${days} дн. До: ${date(done.expiresAt)}.`).catch(()=>{});
}
async function topupCommand(chat,text,adminId){
  const [,tid,amountText]=text.trim().split(/\s+/); const amount=Number(String(amountText||'').replace(',','.'));
  if(!/^\d+$/.test(tid||'')||!Number.isFinite(amount)||amount<=0||amount>1000000) return send(chat,'Формат: <code>/topup TELEGRAM_ID СУММА_В_РУБЛЯХ</code>');
  try{
    const result=await core.addBalance(tid,amount,adminId);
    await send(chat,`Баланс <code>${tid}</code> пополнен на ${rub(Math.round(amount*100))}. Новый баланс: ${rub(result.balance)}.`);
    await send(tid,`Ваш баланс пополнен администратором на ${rub(Math.round(amount*100))}. Текущий баланс: ${rub(result.balance)}.`).catch(()=>{});
  }catch(e){if(e.message==='USER_NOT_FOUND') return send(chat,'Пользователь не найден. Он должен сначала отправить /start.'); throw e;}
}
async function userInfo(chat,tid){
  const q=await db.query(`SELECT u.*,s.expires_at FROM users u LEFT JOIN subscriptions s ON s.user_id=u.id WHERE u.telegram_id=$1`,[String(tid)]);
  if(!q.rowCount) return send(chat,'Пользователь не найден.');
  const u=q.rows[0];
  return send(chat,`<b>Пользователь</b>\nID: <code>${u.telegram_id}</code>\nИмя: ${esc(u.first_name)}\nUsername: ${u.username?'@'+esc(u.username):'нет'}\nРегистрация: ${date(u.created_at)}\nБаланс: ${rub(u.wallet_balance_kopecks)}\nДоступ: ${u.expires_at&&new Date(u.expires_at)>new Date()?`до ${date(u.expires_at)}`:'не активен'}`);
}
async function broadcast(chat,adminId,text){
  const message=text.replace(/^\/broadcast\s*/i,'').trim();
  if(!message) return send(chat,'Формат: <code>/broadcast Текст сообщения</code>');
  if(message.length>3500) return send(chat,'Сообщение слишком длинное. Максимум 3500 символов.');
  const key=crypto.randomBytes(6).toString('hex');
  pendingBroadcast.set(String(adminId),{key,message,created:Date.now()});
  return send(chat,`<b>Предпросмотр рассылки</b>\n\n${esc(message)}\n\nОтправить всем пользователям?`,[[{text:'✅ Подтвердить рассылку',callback_data:`bc:${key}`},{text:'Отмена',callback_data:'bc_cancel'}]]);
}
async function doBroadcast(chat,adminId,key){
  const item=pendingBroadcast.get(String(adminId));
  if(!item||item.key!==key||Date.now()-item.created>10*60*1000) return send(chat,'Подтверждение устарело. Создайте рассылку заново.');
  pendingBroadcast.delete(String(adminId));
  const q=await db.query('SELECT telegram_id FROM users ORDER BY id');
  let ok=0,failed=0;
  for(const row of q.rows){try{await send(row.telegram_id,esc(item.message));ok++;}catch{failed++;} await new Promise(r=>setTimeout(r,40));}
  return send(chat,`Рассылка завершена.\nДоставлено: ${ok}\nНе доставлено: ${failed}`);
}
async function handleCallback(cb){
  if(cb.id) await tg('answerCallbackQuery',{callback_query_id:cb.id}).catch(()=>{});
  const chat=cb.from.id; const q=await db.query('SELECT id,terms_accepted_at FROM users WHERE telegram_id=$1',[String(cb.from.id)]);
  if(!q.rowCount) return send(chat,'Сначала отправьте /start.');
  const user=q.rows[0], data=cb.data||'';
  if(data==='terms_ok'){
    if(cb.message) await tg('editMessageReplyMarkup',{chat_id:chat,message_id:cb.message.message_id,reply_markup:{inline_keyboard:[]}}).catch(()=>{});
    const acc=await db.query('UPDATE users SET terms_accepted_at=NOW() WHERE id=$1 AND terms_accepted_at IS NULL RETURNING id',[user.id]);
    return acc.rowCount?welcome(chat,cb.from,user,isAdmin(chat)):send(chat,'<b>Главное меню</b>',mainMenu(isAdmin(chat)));
  }
  if(!user.terms_accepted_at) return sendTerms(chat);
  if(/^l[ad]:[a-f0-9]{16}$/.test(data)){
    const approve=data[1]==='a', done=await core.resolveLoginRequest(data.slice(3),cb.from.id,approve);
    if(cb.message) await tg('editMessageReplyMarkup',{chat_id:chat,message_id:cb.message.message_id,reply_markup:{inline_keyboard:[]}}).catch(()=>{});
    return send(chat,done?(approve?'✅ Вход подтверждён. Вернитесь в приложение.':'🚫 Вход отклонён. Если это были не вы — никому не передавайте свою ссылку.'):'Запрос устарел или уже обработан.');
  }
  if(data.startsWith('admin')||data.startsWith('bc:')||data==='bc_cancel'){
    if(!isAdmin(cb.from.id)) return send(chat,'Недостаточно прав.');
    if(data==='admin') return send(chat,'<b>Администрирование</b>\nВыберите действие.',adminMenu);
    if(data==='admin_stats') return send(chat,await statsText(),adminMenu);
    if(data==='admin_users'){
      const users=await db.query('SELECT telegram_id,first_name,username,created_at FROM users ORDER BY created_at DESC LIMIT 10');
      const lines=users.rows.map(x=>`<code>${x.telegram_id}</code> · ${esc(x.first_name)}${x.username?' (@'+esc(x.username)+')':''}`);
      return send(chat,'<b>Последние 10 пользователей</b>\n'+(lines.join('\n')||'Пока пусто.'),adminMenu);
    }
    if(data==='admin_help') return send(chat,'<b>Команды администратора</b>\n/stats — статистика\n/users — последние пользователи\n/user ID — карточка пользователя\n/topup ID СУММА — пополнить баланс (₽)\n/grant ID ДНИ — выдать доступ\n/revoke ID — отозвать доступ\n/broadcast ТЕКСТ — рассылка с подтверждением',adminMenu);
    if(data==='bc_cancel'){pendingBroadcast.delete(String(cb.from.id));return send(chat,'Рассылка отменена.');}
    if(data.startsWith('bc:')) return doBroadcast(chat,cb.from.id,data.slice(3));
  }
  let msg='';
  switch(data){
    case 'home': return send(chat,'<b>Главное меню</b>',mainMenu(isAdmin(chat)));
    case 'profile': msg=await profileText(user,chat); break;
    case 'balance': msg=`Ваш баланс: <b>${rub(await core.getWallet(user.id))}</b>\nДля пополнения обратитесь к администратору.`; break;
    case 'history':{
      const h=await db.query('SELECT type,amount_kopecks,description,created_at FROM wallet_transactions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 10',[user.id]);
      const p=await db.query("SELECT days,provider,status,created_at FROM payments WHERE user_id=$1 AND provider IN ('manual','wallet','trial') ORDER BY created_at DESC LIMIT 10",[user.id]);
      const lines=[...h.rows.map(x=>`${date(x.created_at)} · ${x.type==='purchase'?'Покупка':x.type==='credit'?'Пополнение':'Операция'} · ${rub(x.amount_kopecks)} · ${esc(x.description)}`),...p.rows.filter(x=>x.provider!=='wallet').map(x=>`${date(x.created_at)} · ${x.provider==='trial'?'Пробный период':'Выдан доступ'} на ${x.days} дн.`)];
      msg=lines.length?'<b>Последние операции</b>\n'+lines.slice(0,10).join('\n'):'Операций пока нет.';break;
    }
    case 'buy30': case 'buy90':{
      const days=data==='buy30'?30:90, result=await core.purchaseDays(user.id,days,PRICES[days]);
      msg=result.insufficient?`Недостаточно средств.\nСтоимость: ${rub(PRICES[days])}\nБаланс: ${rub(result.balance)}\nПополнение пока выполняется администратором.`:`Покупка успешна! Доступ до ${date(result.expiresAt)}. Остаток: ${rub(result.balance)}.`;break;
    }
    case 'product':{
      const exp=await core.getSubscription(user.id);
      if(!exp) msg='Доступ к продукту не активен. Сначала приобретите срок доступа.';
      else msg=`🔗 <b>Ваша личная ссылка</b> (действует до ${date(exp)}):\n${await core.getAccessLink(user.id)}\n\nПри каждом входе бот будет присылать запрос на подтверждение.\nУстановка как приложение: откройте ссылку в Safari (iPhone) или Chrome (Android) → «На экран Домой» / «Установить».`;break;
    }
    default:return;
  }
  return send(chat,msg,mainMenu(isAdmin(chat)));
}
async function handle(update){
  if(update.message?.from&&update.message.chat?.type==='private'){
    const m=update.message, text=(m.text||'').trim(), cmd=text.split(/\s+/)[0].split('@')[0];
    const user=await upsertUser(m.from), admin=isAdmin(m.from.id);
    if(!user.terms_accepted_at) return sendTerms(m.chat.id);
    if(cmd==='/start'||cmd==='/menu') return welcome(m.chat.id,m.from,user,admin,cmd==='/start');
    if(cmd==='/help') return send(m.chat.id,'<b>Команды</b>\n/start — главное меню\n/profile — профиль\n/balance — баланс\n/buy30 или /buy90 — купить доступ\n/history — история\n/product — открыть продукт'+(admin?'\n/admin — администрирование':'') ,mainMenu(admin));
    if(cmd==='/profile') return send(m.chat.id,await profileText(user,m.from.id));
    if(cmd==='/product') return handleCallback({id:'',from:m.from,data:'product'});
    if(cmd==='/history') return handleCallback({id:'',from:m.from,data:'history'});
    if(cmd==='/balance') return send(m.chat.id,`Баланс: <b>${rub(await core.getWallet(user.id))}</b>`);
    if(cmd==='/buy30'||cmd==='/buy90') return handleCallback({id:'',from:m.from,data:cmd==='/buy30'?'buy30':'buy90'});
    if(admin){
      if(cmd==='/admin') return send(m.chat.id,'<b>Администрирование</b>',adminMenu);
      if(cmd==='/stats') return send(m.chat.id,await statsText());
      if(cmd==='/users'){
        const users=await db.query('SELECT telegram_id,first_name,username FROM users ORDER BY created_at DESC LIMIT 10');
        return send(m.chat.id,'<b>Последние пользователи</b>\n'+users.rows.map(x=>`<code>${x.telegram_id}</code> · ${esc(x.first_name)}${x.username?' (@'+esc(x.username)+')':''}`).join('\n'));
      }
      if(cmd==='/user') return userInfo(m.chat.id,text.split(/\s+/)[1]);
      if(cmd==='/grant') return grantCommand(m.chat.id,text,m.from.id);
      if(cmd==='/topup') return topupCommand(m.chat.id,text,m.from.id);
      if(cmd==='/revoke'){
        const tid=text.split(/\s+/)[1]; if(!/^\d+$/.test(tid||'')) return send(m.chat.id,'Формат: <code>/revoke TELEGRAM_ID</code>');
        const done=await core.revokeAccess(tid); return send(m.chat.id,done?`Доступ <code>${tid}</code> отозван.`:'У пользователя нет записи о доступе.');
      }
      if(cmd==='/broadcast') return broadcast(m.chat.id,m.from.id,text);
    }
    return send(m.chat.id,'Неизвестная команда. Отправьте /help.',mainMenu(admin));
  }
  if(update.callback_query) return handleCallback(update.callback_query);
}

router.post('/webhook',async(req,res)=>{
  const token=process.env.TELEGRAM_BOT_TOKEN;
  const expected=crypto.createHash('sha256').update(`${token}:telegram-webhook`).digest('hex');
  if(!token||req.get('x-telegram-bot-api-secret-token')!==expected) return res.sendStatus(401);
  res.sendStatus(200);
  try{await handle(req.body||{});}catch(e){console.error('Telegram update error:',e.message);}
});
async function configureWebhook(baseUrl){
  const token=process.env.TELEGRAM_BOT_TOKEN;
  if(!token) throw new Error('Add TELEGRAM_BOT_TOKEN in Render environment variables.');
  if(!baseUrl) throw new Error('Render external URL is missing.');
  const secret=crypto.createHash('sha256').update(`${token}:telegram-webhook`).digest('hex');
  await tg('setWebhook',{url:`${baseUrl.replace(/\/$/,'')}/telegram/webhook`,secret_token:secret,allowed_updates:['message','callback_query'],drop_pending_updates:false});
  console.log('Telegram webhook configured.');
}
module.exports={router,configureWebhook,sendLoginRequest};
