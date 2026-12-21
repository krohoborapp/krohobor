// Посредник «Дима Крохобор» (Cloudflare Worker).
// 1) Принимает отчёты из программы и кладёт их в закрытую группу автора. Ключ бота живёт только здесь.
// 2) Видит, когда автор отвечает (Reply) на сообщение с отчётом, и запоминает ответ.
// 3) Отдаёт ответ программе, которая знает секретный ключ своего отчёта.
//
// Что нужно задать в Cloudflare (подробно — в relay/ИНСТРУКЦИЯ.md):
//   KV-хранилище с именем привязки KV
//   секреты: BOT_TOKEN (ключ бота), REPORT_CHAT (номер группы), HOOK_SECRET (длинная случайная строка)
// 4) Страница /send: автор вставляет сюда пачку готовых ответов («№12345 … ответ …»), проверяет и отправляет
//    каждый одним нажатием — ответ уходит человеку в программу и записывается в группу под его отчётом.

const DAY = 86400;
const KEEP = 90 * DAY;            // сколько хранить отчёт и ответы
const MAX_FILE = 2 * 1024 * 1024; // отчёт — это текст, больше 2 МБ не берём
const HOUR_LIMIT = 6;             // отчётов с одного адреса в час
const MAX_ITEMS = 30;             // сколько отчётов можно проверить за один запрос
const MAX_REPLY = 3500;           // обрезаем слишком длинный ответ

const json = (o, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

async function sha256(s) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
}

function same(a, b) { // сравнение без подсказок по времени
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

// распаковка с потолком размера (защита от «бомбы»)
async function gunzip(bytes, max) {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  const parts = []; let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) throw new Error('too big');
    parts.push(value);
  }
  const out = new Uint8Array(total); let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

const validSecret = s => typeof s === 'string' && /^[0-9a-f]{32,128}$/.test(s);
const validNo = s => typeof s === 'string' && /^\d{5,8}$/.test(s);

async function handleReport(request, env) {
  const ip = request.headers.get('cf-connecting-ip') || 'x';
  const rlKey = 'rl:' + await sha256(ip);
  const used = parseInt(await env.KV.get(rlKey) || '0', 10);
  if (used >= HOUR_LIMIT) return json({ ok: false, error: 'Слишком много отчётов подряд. Попробуй через час.' }, 429);

  let form;
  try { form = await request.formData(); } catch { return json({ ok: false, error: 'Не разобрал отчёт' }, 400); }
  const secret = form.get('secret');
  const file = form.get('file');
  if (!validSecret(secret) || !file || typeof file === 'string') return json({ ok: false, error: 'Отчёт неполный' }, 400);
  if (file.size > MAX_FILE) return json({ ok: false, error: 'Отчёт слишком большой' }, 413);
  let bytes = new Uint8Array(await file.arrayBuffer());
  if (form.get('gz') === '1') { // программа сжимает отчёт, чтобы он проходил даже через «16 КБ»
    try { bytes = await gunzip(bytes, MAX_FILE); } catch { return json({ ok: false, error: 'Не смог распаковать отчёт' }, 400); }
  }
  const version = String(form.get('version') || '').slice(0, 20);
  const osName = String(form.get('os') || '').slice(0, 30);

  // свободный номер из пяти цифр
  let no = '';
  for (let i = 0; i < 20; i++) {
    const n = String(10000 + Math.floor(Math.random() * 90000));
    if (!(await env.KV.get('rep:' + n))) { no = n; break; }
  }
  if (!no) return json({ ok: false, error: 'Не нашёл свободный номер, попробуй ещё раз' }, 503);

  const out = new FormData();
  out.append('chat_id', env.REPORT_CHAT);
  out.append('caption', `Отчёт №${no}\nДима Крохобор ${version} · ${osName}`);
  out.append('document', new File([bytes], `report-${no}.txt`, { type: 'text/plain' }));
  let tg;
  try {
    const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendDocument`, { method: 'POST', body: out });
    tg = await r.json();
  } catch { return json({ ok: false, error: 'Не получилось передать отчёт в Telegram' }, 502); }
  if (!tg || !tg.ok) {
    console.log('sendDocument не прошёл:', JSON.stringify({ description: tg && tg.description, parameters: tg && tg.parameters }));
    return json({ ok: false, error: 'Telegram не принял отчёт', detail: tg && tg.description }, 502);
  }

  const msgId = tg.result.message_id;
  await env.KV.put('rep:' + no, JSON.stringify({ h: await sha256(secret), msg: msgId, replies: [] }), { expirationTtl: KEEP });
  await env.KV.put('msg:' + msgId, no, { expirationTtl: KEEP });
  await env.KV.put(rlKey, String(used + 1), { expirationTtl: 3600 });
  return json({ ok: true, no });
}


// Разбор пачки ответов: заголовок «№12345» (или «Отчёт №12345», «#12345», «report-12345.txt») и текст ответа под ним.
export function parseBatch(text) {
  const head = /^[\s>*#_`-]*(?:отч[её]т\s*)?(?:№|n°|#|report[-_ ]?)\s*(\d{5,8})(?:\.txt)?(?:[\s*_`]*[:：—–-]\s*(.*)|[\s*_`]*(?:[(\[].*)?)$/i;
  const items = []; let cur = null;
  for (const line of String(text || '').replace(/\r/g, '').split('\n')) {
    const m = head.exec(line);
    if (m) { cur = { no: m[1], text: (m[2] || '').trim() }; items.push(cur); continue; }
    if (cur) cur.text += (cur.text ? '\n' : '') + line;
  }
  return items.map(i => ({ no: i.no, text: i.text.trim() })).filter(i => i.text);
}

// Автор отправляет ответ на отчёт со страницы /send: он попадает в программу и дублируется в группу под отчётом.
async function handleAnswer(request, env) {
  let b;
  try { b = await request.json(); } catch { return json({ ok: false, error: 'Не разобрал запрос' }, 400); }
  if (!same(String(b.key || ''), env.HOOK_SECRET || '')) return json({ ok: false, error: 'Неверный ключ' }, 403);
  const no = String(b.no || '');
  const text = String(b.text || '').trim().slice(0, MAX_REPLY);
  if (!validNo(no) || !text) return json({ ok: false, error: 'Нет номера отчёта или текста' }, 400);
  const res = await deliverAnswer(env, no, text, !b.force);
  return json(res, res.status || 200);
}

// Кладёт ответ в отчёт (человек получит его в программе) и дублирует в группу ответом под отчётом.
async function deliverAnswer(env, no, text, skipAnswered) {
  const raw = await env.KV.get('rep:' + no);
  if (!raw) return { ok: false, status: 404, error: 'Отчёта №' + no + ' нет (удалён или номер неверный)' };
  const rep = JSON.parse(raw);
  // уже отвечали (ответом из группы или раньше этой пачкой) — второй раз человеку не шлём
  if (skipAnswered && rep.replies.length) return { ok: false, status: 409, already: true, error: 'Уже отвечали на этот отчёт' };

  let id = 0, warn = '';
  try {
    const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: env.REPORT_CHAT, text, reply_to_message_id: rep.msg, allow_sending_without_reply: true }),
    });
    const t = await r.json();
    if (t && t.ok) id = t.result.message_id; else warn = 'в группу не записалось';
  } catch { warn = 'в группу не записалось'; }
  if (!id) id = rep.replies.reduce((m, r) => Math.max(m, r.id), 0) + 1;

  rep.replies.push({ id, text, ts: Math.floor(Date.now() / 1000) });
  rep.replies = rep.replies.slice(-20);
  await env.KV.put('rep:' + no, JSON.stringify(rep), { expirationTtl: KEEP });
  await env.KV.put('msg:' + id, no, { expirationTtl: KEEP });
  return { ok: true, warn };
}

// Пачка ответов, брошенная прямо в группу (текстом или файлом .txt) администратором группы.
async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return r.json();
}
async function isGroupAdmin(env, userId) {
  try {
    const r = await tg(env, 'getChatMember', { chat_id: env.REPORT_CHAT, user_id: userId });
    return !!(r && r.ok && ['creator', 'administrator'].includes(r.result.status));
  } catch { return false; }
}
async function batchText(env, m) {
  let text = (m.text || m.caption || '');
  if (m.document && m.document.file_id && (m.document.file_size || 0) <= 1024 * 1024) {
    try {
      const f = await tg(env, 'getFile', { file_id: m.document.file_id });
      if (f && f.ok) {
        const r = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${f.result.file_path}`);
        text = (text ? text + '\n' : '') + await r.text();
      }
    } catch {}
  }
  return text;
}
async function handleBatchFromGroup(m, env) {
  const text = await batchText(env, m);
  const items = parseBatch(text);
  if (!items.length || !m.from || !(await isGroupAdmin(env, m.from.id))) return;
  const ok = [], bad = [], skipped = [], seen = new Set();
  for (const it of items.slice(0, 40)) {
    if (seen.has(it.no)) { skipped.push(it.no); continue; } // тот же номер дважды в одной пачке
    seen.add(it.no);
    const r = await deliverAnswer(env, it.no, it.text.slice(0, MAX_REPLY), true);
    if (r.ok) ok.push(it.no);
    else if (r.already) skipped.push(it.no);
    else bad.push(it.no + ' (' + (r.status === 404 ? 'нет такого отчёта' : r.error) + ')');
  }
  const msg = '✅ Отправлено ответов: ' + ok.length
    + (skipped.length ? '\n↩️ Пропущены, уже отвечали: ' + skipped.join(', ') : '')
    + (bad.length ? '\n⚠️ Не отправлены: ' + bad.join(', ') : '');
  await tg(env, 'sendMessage', { chat_id: env.REPORT_CHAT, text: msg, reply_to_message_id: m.message_id, allow_sending_without_reply: true });
}

const SEND_PAGE = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Ответы на отчёты</title><style>
body{font:15px/1.45 system-ui,sans-serif;background:#16161a;color:#eee;margin:0;padding:18px;max-width:900px;margin:auto}
h1{font-size:20px} textarea,input{width:100%;box-sizing:border-box;background:#222228;color:#eee;border:1px solid #444;border-radius:8px;padding:9px;font:inherit}
textarea{min-height:90px} button{background:#f2c230;color:#111;border:0;border-radius:8px;padding:9px 14px;font-weight:700;cursor:pointer}
button.g{background:#333;color:#eee} button:disabled{opacity:.45;cursor:default}
.card{background:#202026;border:1px solid #3a3a42;border-radius:12px;padding:12px;margin:12px 0}.card.ok{border-color:#3fa764}.card.err{border-color:#d9534f}
.row{display:flex;gap:10px;align-items:center;margin-top:8px;flex-wrap:wrap}.st{font-size:13px;color:#aaa}.no{font-weight:700}
</style></head><body>
<h1>Отправка ответов на отчёты</h1>
<p class="st">1) Вставь ключ (один раз, он запомнится в этом браузере). 2) Вставь всё, что ответил Gemini, в формате «№12345», а под номером ответ. 3) Проверь карточки, поправь текст и отправь.</p>
<input id="key" type="password" placeholder="Ключ (HOOK_SECRET)" autocomplete="off">
<p><textarea id="src" style="min-height:160px" placeholder="№12345&#10;Выйди из аккаунта и войди заново.&#10;&#10;№12346&#10;..."></textarea></p>
<div class="row"><button id="parse">Разобрать</button><button id="all" class="g" disabled>Отправить все отмеченные</button><span class="st" id="sum"></span></div>
<div id="list"></div>
<script>
const parseBatch = ${parseBatch.toString()};
const $ = id => document.getElementById(id);
try { $('key').value = localStorage.getItem('sendKey') || ''; } catch (e) {}
const cards = [];
function mark() { const n = cards.filter(c => !c.done && c.chk.checked).length; $('all').disabled = !n; $('sum').textContent = cards.length ? ('Всего: ' + cards.length + ', отправлено: ' + cards.filter(c => c.done).length) : ''; }
async function send(c) {
  if (c.done) return true;
  const key = $('key').value.trim(); if (!key) { alert('Вставь ключ'); return false; }
  try { localStorage.setItem('sendKey', key); } catch (e) {}
  c.btn.disabled = true; c.st.textContent = 'Отправляю…';
  try {
    let r = await fetch('/answer', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key, no: c.no, text: c.ta.value }) });
    let j = await r.json();
    if (j.already && confirm('На отчёт №' + c.no + ' уже отвечали. Отправить ещё один ответ?')) {
      r = await fetch('/answer', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key, no: c.no, text: c.ta.value, force: true }) });
      j = await r.json();
    }
    if (j.ok) { c.done = true; c.el.className = 'card ok'; c.st.textContent = '✓ Отправлено' + (j.warn ? ' (' + j.warn + ')' : ''); c.chk.checked = false; c.chk.disabled = true; c.ta.disabled = true; mark(); return true; }
    c.el.className = 'card err'; c.st.textContent = '✗ ' + (j.error || 'Не вышло');
  } catch (e) { c.el.className = 'card err'; c.st.textContent = '✗ Нет связи'; }
  c.btn.disabled = false; mark(); return false;
}
$('parse').onclick = () => {
  const items = parseBatch($('src').value); $('list').textContent = ''; cards.length = 0;
  if (!items.length) { $('list').textContent = 'Не нашёл ни одного ответа. Каждый ответ должен начинаться со строки «№12345».'; mark(); return; }
  for (const it of items) {
    const el = document.createElement('div'); el.className = 'card';
    const head = document.createElement('div'); head.className = 'row';
    const chk = document.createElement('input'); chk.type = 'checkbox'; chk.checked = true; chk.style.width = 'auto'; chk.onchange = mark;
    const no = document.createElement('span'); no.className = 'no'; no.textContent = 'Отчёт №' + it.no;
    const st = document.createElement('span'); st.className = 'st';
    head.append(chk, no, st);
    const ta = document.createElement('textarea'); ta.value = it.text;
    const row = document.createElement('div'); row.className = 'row';
    const btn = document.createElement('button'); btn.textContent = 'Отправить';
    row.append(btn); el.append(head, ta, row); $('list').append(el);
    const c = { no: it.no, el, chk, st, ta, btn, done: false }; cards.push(c); btn.onclick = () => send(c);
  }
  mark();
};
$('all').onclick = async () => { $('all').disabled = true; for (const c of cards) if (!c.done && c.chk.checked) await send(c); mark(); };
</script></body></html>`;

// Telegram присылает сюда каждое сообщение в группе. Нас интересуют только ответы (Reply) на отчёты.
async function handleHook(request, env) {
  if (!same(request.headers.get('x-telegram-bot-api-secret-token') || '', env.HOOK_SECRET || '')) {
    return new Response('no', { status: 403 });
  }
  let up;
  try { up = await request.json(); } catch { return new Response('ok'); }
  const m = up && up.message;
  // запоминаем, из какой группы бот видел последнее чужое сообщение (для /diag: вдруг номер группы в настройках неверный)
  if (m && m.chat && String(m.chat.id) !== String(env.REPORT_CHAT)) {
    try { await env.KV.put('lastchat', JSON.stringify({ id: m.chat.id, title: m.chat.title || '', type: m.chat.type || '' }), { expirationTtl: 7 * DAY }); } catch {}
  }
  if (m && !m.reply_to_message && String(m.chat && m.chat.id) === String(env.REPORT_CHAT) && !(m.from && m.from.is_bot)) {
    await handleBatchFromGroup(m, env);
    return new Response('ok');
  }
  if (!m || !m.reply_to_message || String(m.chat && m.chat.id) !== String(env.REPORT_CHAT)) return new Response('ok');
  const text = (m.text || m.caption || '').trim();
  if (!text) return new Response('ok');

  // ответ мог быть и на сообщение-ответ: ищем отчёт по цепочке
  let no = await env.KV.get('msg:' + m.reply_to_message.message_id);
  if (!no) return new Response('ok');
  const raw = await env.KV.get('rep:' + no);
  if (!raw) return new Response('ok');
  const rep = JSON.parse(raw);
  if (!rep.replies.some(r => r.id === m.message_id)) {
    rep.replies.push({ id: m.message_id, text: text.slice(0, MAX_REPLY), ts: (m.date || Math.floor(Date.now() / 1000)) });
    rep.replies = rep.replies.slice(-20);
    await env.KV.put('rep:' + no, JSON.stringify(rep), { expirationTtl: KEEP });
  }
  // ответ на ответ тоже считается этим же отчётом
  await env.KV.put('msg:' + m.message_id, no, { expirationTtl: KEEP });
  return new Response('ok');
}

async function handleReplies(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ ok: false }, 400); }
  const items = Array.isArray(body.items) ? body.items.slice(0, MAX_ITEMS) : [];
  const replies = [];
  for (const it of items) {
    if (!it || !validNo(it.no) || !validSecret(it.secret)) continue;
    const raw = await env.KV.get('rep:' + it.no);
    if (!raw) continue;
    const rep = JSON.parse(raw);
    if (!same(rep.h, await sha256(it.secret))) continue; // чужой номер без ключа ничего не получит
    const after = Number.isFinite(it.after) ? it.after : 0;
    for (const r of rep.replies) if (r.id > after) replies.push({ no: it.no, id: r.id, text: r.text, ts: r.ts });
  }
  return json({ ok: true, replies });
}

// Диагностика: /diag?key=<HOOK_SECRET> показывает, видит ли бот группу и какие у него права (ключ бота не показывается).
async function handleDiag(url, env) {
  if (!same(url.searchParams.get('key') || '', env.HOOK_SECRET || '')) return new Response('no', { status: 403 });
  const out = [];
  const me = await tg(env, 'getMe', {});
  out.push('Бот: ' + (me.ok ? '@' + me.result.username : 'не отвечает — ' + me.description));
  out.push('Номер группы в настройках: ' + (env.REPORT_CHAT || 'НЕ ЗАДАН'));
  const chat = await tg(env, 'getChat', { chat_id: env.REPORT_CHAT });
  if (chat.ok) {
    out.push('Группа найдена: «' + chat.result.title + '», тип: ' + chat.result.type + ', номер: ' + chat.result.id);
    if (String(chat.result.id) !== String(env.REPORT_CHAT)) out.push('⚠️ Номер группы изменился. Новый номер: ' + chat.result.id);
  } else {
    out.push('Группа не найдена: ' + chat.description);
    if (chat.parameters && chat.parameters.migrate_to_chat_id) out.push('⚠️ Группа стала супергруппой. Новый номер: ' + chat.parameters.migrate_to_chat_id + ' — замени им секрет REPORT_CHAT в Cloudflare.');
  }
  if (me.ok) {
    const mem = await tg(env, 'getChatMember', { chat_id: (chat.parameters && chat.parameters.migrate_to_chat_id) || env.REPORT_CHAT, user_id: me.result.id });
    out.push('Бот в группе: ' + (mem.ok ? mem.result.status : 'нет данных — ' + mem.description));
  }
  try {
    const lc = JSON.parse(await env.KV.get('lastchat') || 'null');
    if (lc) out.push('Бот недавно получал сообщения из другой группы: «' + lc.title + '», номер: ' + lc.id + ' (' + lc.type + '). Если отчёты должны идти именно туда, впиши этот номер в REPORT_CHAT.');
  } catch {}
  const wh = await tg(env, 'getWebhookInfo', {});
  if (wh.ok) out.push('Вебхук: ' + (wh.result.url ? 'подключён' : 'НЕ подключён') + (wh.result.last_error_message ? '; последняя ошибка: ' + wh.result.last_error_message : ''));
  return new Response(out.join('\n'), { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
}

// Один раз открыть /setup?key=<HOOK_SECRET> — и бот начнёт присылать сюда ответы из группы.
async function handleSetup(url, env) {
  if (!same(url.searchParams.get('key') || '', env.HOOK_SECRET || '')) return new Response('no', { status: 403 });
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/setWebhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: `${url.origin}/hook`, secret_token: env.HOOK_SECRET, allowed_updates: ['message'] }),
  });
  const t = await r.json();
  return new Response(t.ok ? 'Готово: бот подключён к посреднику.' : 'Не получилось: ' + (t.description || 'неизвестная ошибка'),
    { status: t.ok ? 200 : 500, headers: { 'content-type': 'text/plain; charset=utf-8' } });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (request.method === 'POST' && url.pathname === '/report') return await handleReport(request, env);
      if (request.method === 'POST' && url.pathname === '/hook') return await handleHook(request, env);
      if (request.method === 'POST' && url.pathname === '/replies') return await handleReplies(request, env);
      if (request.method === 'GET' && url.pathname === '/setup') return await handleSetup(url, env);
      if (request.method === 'GET' && url.pathname === '/diag') return await handleDiag(url, env);
      if (request.method === 'GET' && url.pathname === '/send') return new Response(SEND_PAGE, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY' } });
      if (request.method === 'POST' && url.pathname === '/answer') return await handleAnswer(request, env);
      if (url.pathname === '/') return new Response('Дима Крохобор: посредник работает.', { headers: { 'content-type': 'text/plain; charset=utf-8' } });
    } catch (e) {
      return json({ ok: false, error: 'Сбой посредника' }, 500);
    }
    return new Response('not found', { status: 404 });
  },
};
