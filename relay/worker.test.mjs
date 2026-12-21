// Запуск: node --test relay/worker.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { parseBatch } from './worker.js';
import { gzipSync } from 'node:zlib';

function kv() {
  const m = new Map();
  return { m, get: async k => (m.has(k) ? m.get(k) : null), put: async (k, v) => { m.set(k, v); } };
}
const mkEnv = () => ({ KV: kv(), BOT_TOKEN: '111:SECRETTOKEN', REPORT_CHAT: '-100500', HOOK_SECRET: 'hooksecret_hooksecret_hooksecret' });
const secret = 'a'.repeat(48);

let sentToTg = [];
globalThis.fetch = async (u, init) => {
  sentToTg.push({ u, init });
  if (u.endsWith('/sendMessage')) return new Response(JSON.stringify({ ok: true, result: { message_id: 1500 + sentToTg.length } }));
  if (u.endsWith('/sendDocument')) return new Response(JSON.stringify({ ok: true, result: { message_id: 777 } }));
  if (u.endsWith('/getChatMember')) { const b = JSON.parse(init.body); return new Response(JSON.stringify({ ok: true, result: { status: b.user_id === 42 ? 'creator' : 'member' } })); }
  if (u.endsWith('/getFile')) return new Response(JSON.stringify({ ok: true, result: { file_path: 'docs/a.txt' } }));
  if (u.includes('/file/bot')) return new Response(globalThis.__fileText || '');
  if (u.endsWith('/setWebhook')) return new Response(JSON.stringify({ ok: true }));
  return new Response('{}');
};

async function sendReport(env, sec = secret, ip = '1.1.1.1') {
  const f = new FormData();
  f.append('secret', sec); f.append('version', '1.4.42'); f.append('os', 'Windows');
  f.append('file', new File(['журнал'], 'r.txt'));
  return worker.fetch(new Request('https://w.dev/report', { method: 'POST', body: f, headers: { 'cf-connecting-ip': ip } }), env);
}
const hook = (env, msg, sec = env.HOOK_SECRET) =>
  worker.fetch(new Request('https://w.dev/hook', { method: 'POST', body: JSON.stringify({ message: msg }), headers: { 'x-telegram-bot-api-secret-token': sec } }), env);
const replies = (env, items) =>
  worker.fetch(new Request('https://w.dev/replies', { method: 'POST', body: JSON.stringify({ items }) }), env).then(r => r.json());

test('полный путь: отчёт → ответ автора → программа получает', async () => {
  const env = mkEnv(); sentToTg = [];
  const r = await (await sendReport(env)).json();
  assert.equal(r.ok, true); assert.match(r.no, /^\d{5}$/);
  assert.ok(sentToTg[0].u.includes('/bot111:SECRETTOKEN/sendDocument'));
  assert.equal(sentToTg[0].init.body.get('chat_id'), '-100500');
  assert.ok(sentToTg[0].init.body.get('caption').includes('Отчёт №' + r.no));

  assert.equal((await hook(env, { message_id: 900, date: 5, chat: { id: -100500 }, text: 'Выйди и войди заново', reply_to_message: { message_id: 777 } })).status, 200);
  const got = await replies(env, [{ no: r.no, secret, after: 0 }]);
  assert.equal(got.replies.length, 1);
  assert.equal(got.replies[0].text, 'Выйди и войди заново');
  assert.equal(got.replies[0].id, 900);
  // после «after» ничего нового
  assert.equal((await replies(env, [{ no: r.no, secret, after: 900 }])).replies.length, 0);
  // второй ответ, и ответ на ответ
  await hook(env, { message_id: 901, chat: { id: -100500 }, text: 'И ещё', reply_to_message: { message_id: 900 } });
  assert.equal((await replies(env, [{ no: r.no, secret, after: 900 }])).replies[0].text, 'И ещё');
});

test('чужой секрет и чужой номер ничего не получают', async () => {
  const env = mkEnv();
  const r = await (await sendReport(env)).json();
  await hook(env, { message_id: 900, chat: { id: -100500 }, text: 'личное', reply_to_message: { message_id: 777 } });
  assert.equal((await replies(env, [{ no: r.no, secret: 'b'.repeat(48), after: 0 }])).replies.length, 0);
  assert.equal((await replies(env, [{ no: '12345', secret, after: 0 }])).replies.length, 0);
  assert.equal((await replies(env, [{ no: 'abc', secret: 'zz', after: 0 }])).replies.length, 0);
});

test('вебхук без секрета и сообщения из других групп игнорируются', async () => {
  const env = mkEnv();
  const r = await (await sendReport(env)).json();
  assert.equal((await hook(env, {}, 'wrong')).status, 403);
  await hook(env, { message_id: 901, chat: { id: -999 }, text: 'чужая группа', reply_to_message: { message_id: 777 } });
  await hook(env, { message_id: 902, chat: { id: -100500 }, text: 'не ответ на отчёт', reply_to_message: { message_id: 5 } });
  await hook(env, { message_id: 903, chat: { id: -100500 }, text: 'не reply' });
  assert.equal((await replies(env, [{ no: r.no, secret, after: 0 }])).replies.length, 0);
});

test('лимит отчётов с одного адреса и плохой запрос', async () => {
  const env = mkEnv();
  for (let i = 0; i < 6; i++) assert.equal((await sendReport(env, secret, '2.2.2.2')).status, 200);
  assert.equal((await sendReport(env, secret, '2.2.2.2')).status, 429);
  assert.equal((await sendReport(env, secret, '3.3.3.3')).status, 200);
  assert.equal((await sendReport(env, 'короткий', '4.4.4.4')).status, 400);
});

test('/setup подключает вебхук только по ключу', async () => {
  const env = mkEnv(); sentToTg = [];
  assert.equal((await worker.fetch(new Request('https://w.dev/setup?key=bad'), env)).status, 403);
  const ok = await worker.fetch(new Request('https://w.dev/setup?key=' + env.HOOK_SECRET), env);
  assert.equal(ok.status, 200);
  const sent = JSON.parse(sentToTg[0].init.body);
  assert.equal(sent.url, 'https://w.dev/hook'); assert.equal(sent.secret_token, env.HOOK_SECRET);
});

test('сжатый отчёт распаковывается и уходит в Telegram обычным текстом', async () => {
  const env = mkEnv(); sentToTg = [];
  const f = new FormData();
  f.append('secret', secret); f.append('gz', '1');
  f.append('file', new File([gzipSync(Buffer.from('сжатый журнал'))], 'r.txt.gz'));
  const r = await (await worker.fetch(new Request('https://w.dev/report', { method: 'POST', body: f, headers: { 'cf-connecting-ip': '9.9.9.9' } }), env)).json();
  assert.equal(r.ok, true);
  assert.equal(await sentToTg[0].init.body.get('document').text(), 'сжатый журнал');
});

test('«бомба» и битый архив отклоняются', async () => {
  const env = mkEnv();
  for (const [data, ip] of [[gzipSync(Buffer.alloc(5 * 1024 * 1024)), '8.8.8.1'], [Buffer.from('не архив'), '8.8.8.2']]) {
    const f = new FormData();
    f.append('secret', secret); f.append('gz', '1'); f.append('file', new File([data], 'r.gz'));
    const res = await worker.fetch(new Request('https://w.dev/report', { method: 'POST', body: f, headers: { 'cf-connecting-ip': ip } }), env);
    assert.equal(res.status, 400);
  }
});

test('parseBatch: разные заголовки, текст под ними, пустые пропускаются', () => {
  const src = `Вот ответы:\n\n**№12345**\nВыйди и войди заново.\nПотом повтори.\n\n### Отчёт №12346 (Windows)\nПерезагрузи компьютер.\n\nreport-12347.txt\n\n#12348: Короткий ответ в одной строке\n№12349 — Ещё один`;
  const r = parseBatch(src);
  assert.deepEqual(r.map(x => x.no), ['12345', '12346', '12348', '12349']);
  assert.equal(r[0].text, 'Выйди и войди заново.\nПотом повтори.');
  assert.equal(r[1].text, 'Перезагрузи компьютер.');
  assert.equal(r[2].text, 'Короткий ответ в одной строке');
});

test('/answer: нужен ключ; ответ уходит в программу и в группу под отчётом', async () => {
  const env = mkEnv(); sentToTg = [];
  const r = await (await sendReport(env)).json();
  const post = (b) => worker.fetch(new Request('https://w.dev/answer', { method: 'POST', body: JSON.stringify(b) }), env);
  assert.equal((await post({ key: 'нет', no: r.no, text: 'x' })).status, 403);
  assert.equal((await post({ key: env.HOOK_SECRET, no: '99999', text: 'x' })).status, 404);
  assert.equal((await post({ key: env.HOOK_SECRET, no: r.no, text: '   ' })).status, 400);
  sentToTg = [];
  const ok = await (await post({ key: env.HOOK_SECRET, no: r.no, text: 'Выйди и войди заново' })).json();
  assert.equal(ok.ok, true);
  const sent = JSON.parse(sentToTg[0].init.body);
  assert.ok(sentToTg[0].u.endsWith('/sendMessage'));
  assert.equal(sent.reply_to_message_id, 777);
  assert.equal(sent.chat_id, '-100500');
  const got = await replies(env, [{ no: r.no, secret, after: 0 }]);
  assert.equal(got.replies.length, 1);
  assert.equal(got.replies[0].text, 'Выйди и войди заново');
});

test('/answer: если группа не приняла сообщение, человек всё равно получает ответ', async () => {
  const env = mkEnv();
  const r = await (await sendReport(env)).json();
  const old = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('net'); };
  const res = await (await worker.fetch(new Request('https://w.dev/answer', { method: 'POST', body: JSON.stringify({ key: env.HOOK_SECRET, no: r.no, text: 'Ответ' }) }), env)).json();
  globalThis.fetch = old;
  assert.equal(res.ok, true); assert.ok(res.warn);
  assert.equal((await replies(env, [{ no: r.no, secret, after: 0 }])).replies[0].text, 'Ответ');
});

test('/send отдаёт страницу', async () => {
  const res = await worker.fetch(new Request('https://w.dev/send'), mkEnv());
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes('Отправка ответов') && html.includes('const parseBatch'));
});

test('пачка прямо в группе: админ — отправляется, обычный участник — нет, файл .txt тоже работает', async () => {
  const env = mkEnv();
  const a = await (await sendReport(env, secret, '2.2.2.2')).json();
  const b = await (await sendReport(env, 'b'.repeat(48), '3.3.3.3')).json();
  const batch = `№${a.no}\nОтвет первому\n\n№${b.no}\nОтвет второму\n\n№99999\nНесуществующий`;
  const mk = (from, extra) => ({ message_id: 2000, chat: { id: -100500 }, from: { id: from }, ...extra });
  // обычный участник
  sentToTg = [];
  await hook(env, mk(7, { text: batch }));
  assert.equal((await replies(env, [{ no: a.no, secret, after: 0 }])).replies.length, 0);
  // админ, текстом
  sentToTg = [];
  await hook(env, mk(42, { text: batch }));
  assert.equal((await replies(env, [{ no: a.no, secret, after: 0 }])).replies[0].text, 'Ответ первому');
  assert.equal((await replies(env, [{ no: b.no, secret: 'b'.repeat(48), after: 0 }])).replies[0].text, 'Ответ второму');
  const last = JSON.parse(sentToTg[sentToTg.length - 1].init.body);
  assert.ok(last.text.includes('Отправлено ответов: 2') && last.text.includes('99999'));
  // админ, файлом
  const c = await (await sendReport(env, 'd'.repeat(48), '6.6.6.6')).json();
  globalThis.__fileText = `№${c.no}\nИз файла`;
  await hook(env, mk(42, { document: { file_id: 'f', file_size: 50 } }));
  assert.equal((await replies(env, [{ no: c.no, secret: 'd'.repeat(48), after: 0 }])).replies[0].text, 'Из файла');
});

test('повторная пачка: тем, кому уже отвечали, второй ответ не уходит', async () => {
  const env = mkEnv();
  const a = await (await sendReport(env, secret, '4.4.4.4')).json();
  const b = await (await sendReport(env, 'c'.repeat(48), '5.5.5.5')).json();
  const mk = text => ({ message_id: 3000, chat: { id: -100500 }, from: { id: 42 }, text });
  // на «a» уже ответили вручную через «Ответить»
  await hook(env, { message_id: 2900, chat: { id: -100500 }, text: 'Вручную', reply_to_message: { message_id: 777 } });
  const batch = `№${a.no}\nПачкой\n\n№${b.no}\nПачкой\n\n№${b.no}\nДубль в той же пачке`;
  sentToTg = [];
  await hook(env, mk(batch));
  assert.equal((await replies(env, [{ no: a.no, secret, after: 0 }])).replies.length, 1);
  assert.equal((await replies(env, [{ no: b.no, secret: 'c'.repeat(48), after: 0 }])).replies.length, 1);
  assert.ok(JSON.parse(sentToTg[sentToTg.length - 1].init.body).text.includes('уже отвечали'));
  // та же пачка второй раз — ничего нового
  await hook(env, mk(batch));
  assert.equal((await replies(env, [{ no: b.no, secret: 'c'.repeat(48), after: 0 }])).replies.length, 1);
  // со страницы /send можно отправить повторно только явно
  const post = body => worker.fetch(new Request('https://w.dev/answer', { method: 'POST', body: JSON.stringify(body) }), env);
  const r1 = await post({ key: env.HOOK_SECRET, no: b.no, text: 'ещё' });
  assert.equal(r1.status, 409); assert.equal((await r1.json()).already, true);
  assert.equal((await post({ key: env.HOOK_SECRET, no: b.no, text: 'ещё', force: true })).status, 200);
});

test('/diag: только по ключу, показывает группу и права бота, токен не светится', async () => {
  const env = mkEnv();
  const old = globalThis.fetch;
  globalThis.fetch = async (u) => {
    if (u.endsWith('/getMe')) return new Response(JSON.stringify({ ok: true, result: { id: 5, username: 'bot_x' } }));
    if (u.endsWith('/getChat')) return new Response(JSON.stringify({ ok: false, description: 'group chat was upgraded to a supergroup chat', parameters: { migrate_to_chat_id: -100777 } }));
    if (u.endsWith('/getChatMember')) return new Response(JSON.stringify({ ok: true, result: { status: 'administrator' } }));
    return new Response(JSON.stringify({ ok: true, result: { url: 'https://w.dev/hook' } }));
  };
  assert.equal((await worker.fetch(new Request('https://w.dev/diag?key=x'), env)).status, 403);
  const txt = await (await worker.fetch(new Request('https://w.dev/diag?key=' + env.HOOK_SECRET), env)).text();
  globalThis.fetch = old;
  assert.ok(txt.includes('@bot_x') && txt.includes('-100777') && txt.includes('administrator'));
  assert.ok(!txt.includes('SECRETTOKEN'));
});
