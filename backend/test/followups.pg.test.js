'use strict';

// Explicit opt-in: start a disposable PostgreSQL cluster on a private Unix
// socket, initialize schema.sql and pass RTNOTE_TEST_PG_SOCKET=/tmp/.../socket.
const test = require('node:test');
const assert = require('node:assert/strict');

test('ciclo horario, completar por la API y aislamiento de usuarios', {
  skip: !process.env.RTNOTE_TEST_PG_SOCKET,
  timeout: 15_000,
}, async () => {
  const socket = process.env.RTNOTE_TEST_PG_SOCKET;
  assert.match(socket, /^\/tmp\/rtnote-test\.[\w]+\/socket$/);
  Object.assign(process.env, {
    DB_HOST: socket, DB_PORT: '5432', DB_NAME: 'rtnote_test', DB_USER: 'rtnote_test',
    DB_PASSWORD: 'isolated', DB_SSL: 'false', JWT_SECRET: 'test-only-'.repeat(5),
    TELEGRAM_BOT_TOKEN: '', TELEGRAM_API_BASE: 'http://127.0.0.1:1',
    NODE_ENV: 'test', SCHEDULER_ENABLED: 'false',
  });
  const express = require('express');
  const db = require('../src/config/db');
  const { signToken } = require('../src/middlewares/auth');
  const { csrfProtection } = require('../src/middlewares/csrf');
  const { errorHandler } = require('../src/middlewares/errorHandler');
  const telegram = require('../src/services/telegramService');
  const scheduler = require('../src/services/scheduler');

  const send = telegram.sendMessage;
  const messages = [];
  let holdSend = null;
  telegram.sendMessage = async (id, body) => {
    messages.push({ id, body });
    if (holdSend) await holdSend();
  };

  const app = express();
  app.use(express.json());
  app.use('/api', csrfProtection, require('../src/routes'));
  app.use(errorHandler);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const request = (path, { uid, method = 'GET', withHeader = true, body } = {}) => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const headers = { Origin: origin };
    if (withHeader) headers['X-RTNote-Request'] = '1';
    if (uid) headers.Cookie = `rtnote_session=${signToken({ id: uid, username: 'testuser' })}`;
    if (body) headers['Content-Type'] = 'application/json';
    return fetch(origin + '/api/reminders' + path, { method, headers, body: body && JSON.stringify(body) });
  };
  try {
    assert.equal((await db.query('SELECT current_database() AS name')).rows[0].name, 'rtnote_test');
    const { rows: [owner, other] } = await db.query(
      `INSERT INTO users (username,password_hash,approval_status,telegram_chat_id)
       VALUES ('testowner','x','approved',1001), ('testother','x','approved',1002) RETURNING id`);
    const { rows: [first, early, archived, later, race] } = await db.query(
      `INSERT INTO reminders (user_id,title,scheduled_at,status,notify_30m_before) VALUES
       ($1, 'normal <x>', NOW() - INTERVAL '1 minute','pending',FALSE),
       ($1, 'preaviso', NOW() + INTERVAL '20 minutes','pending',TRUE),
       ($1, 'histórico', NOW() - INTERVAL '10 days','sent',FALSE),
       ($1, 'futuro', NOW() + INTERVAL '2 days','pending',FALSE),
       ($1, 'en tránsito', NOW() + INTERVAL '2 days','pending',FALSE) RETURNING id`, [owner.id]);

    const row = async (item) => (await db.query('SELECT * FROM reminders WHERE id=$1', [item.id])).rows[0];
    const finish = (item, uid = owner.id, withHeader = true) =>
      request(`/${item.id}/complete`, { method: 'PUT', uid, withHeader });

    assert.equal((await finish(later, other.id)).status, 404);
    assert.equal((await finish(later, owner.id, false)).status, 403);
    assert.equal((await finish(later)).status, 200);

    const firstTick = await scheduler.processDueReminders();
    assert.equal(firstTick.sent, 1);
    assert.equal(firstTick.pre30m_sent, 1);
    assert.equal(messages.length, 2);
    const result = await row(first);
    assert.equal(result.status, 'pending');
    assert.ok(Math.abs(result.next_followup_at - result.sent_at - 3600000) < 30);
    const pre = await row(early);
    assert.ok(Math.abs(pre.next_followup_at - pre.sent_30m_at - 3600000) < 30);
    assert.equal(pre.sent_at, null);
    assert.equal((await row(archived)).next_followup_at, null);
    assert.equal((await scheduler.processDueReminders()).sent, 0);

    // The primary notice still goes out after a pre-alert and does not reset
    // the hourly cadence already started by that pre-alert.
    await db.query("UPDATE reminders SET scheduled_at=NOW()-INTERVAL '1 second' WHERE id=$1", [early.id]);
    assert.equal((await scheduler.processDueReminders()).sent, 1);
    assert.equal((await row(early)).next_followup_at.getTime(), pre.next_followup_at.getTime());

    await db.query("UPDATE reminders SET next_followup_at=NOW()-INTERVAL '2 hours 5 minutes' WHERE id=$1", [first.id]);
    assert.equal((await scheduler.processDueReminders()).sent, 1);
    assert.match(messages.at(-1).body,/Sigue pendiente: normal &lt;x&gt;/);
    assert.match(messages.at(-1).body,/Marcar como completada/);
    const after = await row(first);
    assert.equal(after.sent_at.getTime(), result.sent_at.getTime());
    assert.ok(after.next_followup_at > new Date());
    assert.equal((await scheduler.processDueReminders()).sent, 0);

    assert.equal((await finish(first)).status, 200);
    const completed = await row(first);
    assert.equal(completed.status, 'completed');
    assert.equal(completed.next_followup_at, null);
    assert.equal((await finish(first)).status, 200);
    assert.equal((await row(first)).completed_at.getTime(), completed.completed_at.getTime());
    const history = await (await request('?view=history', { uid: owner.id })).json();
    assert.ok(history.reminders.some(r => r.id === first.id && r.status === 'completed'));
    assert.ok(history.reminders.some(r => r.id === archived.id && r.status === 'sent'));

    await db.query("UPDATE reminders SET scheduled_at=NOW()-INTERVAL '1 second' WHERE id=$1", [race.id]);
    let entered;
    let release;
    const began = new Promise((resolve) => { entered = resolve; });
    const held = new Promise((resolve) => { release = resolve; });
    holdSend = () => { entered(); return held; };
    const tick = scheduler.processDueReminders();
    await began;
    const completing = finish(race);
    release();
    assert.equal((await completing).status, 200);
    assert.equal((await tick).sent, 1);
    assert.equal((await row(race)).status, 'completed');
    assert.equal((await scheduler.processDueReminders()).sent, 0);
    assert.equal(messages.length, 5);

    const year = new Date().getUTCFullYear() + 1;
    const change = (item, body, uid = owner.id) => request(`/${item.id}`, { uid, body, method: 'PUT' });

    // Un histórico se puede corregir sin reiniciarlo, o reactivar con nueva fecha.
    let edit = await change(archived, { title: 'Histórico corregido' });
    assert.equal(edit.status, 200);
    assert.equal((await edit.json()).reminder.status, 'sent');
    assert.equal((await change(first, { scheduled_at: '2020-01-01T09:00' })).status, 400);
    assert.equal((await change(first, { scheduled_at: `${year}-12-20T09:00` }, other.id)).status, 404);
    edit = await change(first, { scheduled_at: `${year}-12-20T09:00` });
    assert.equal(edit.status, 200);
    const reopened = (await edit.json()).reminder;
    assert.equal(reopened.status, 'pending');
    assert.equal(reopened.completed_at, null);
    assert.equal(reopened.sent_at, null);
    assert.equal(reopened.next_followup_at, null);

    const monthlyBody = {
      title: 'Pagar carro', scheduled_at: `${year}-12-30T19:30`,
      recurring_monthly: true, notify_30m_before: true,
    };
    assert.equal((await request('', { uid: owner.id, method: 'POST', body: { ...monthlyBody, recurring_monthly: 'true' } })).status, 400);
    const created = await request('', { uid: owner.id, method: 'POST', body: monthlyBody });
    assert.equal(created.status, 201);
    const december = (await created.json()).reminder;
    assert.equal(december.monthly_day, 30);

    // Dos clics/llamadas simultáneos solo crean una ocurrencia pendiente.
    const both = await Promise.all([finish(december), finish(december)]);
    assert.deepEqual(both.map(r => r.status), [200, 200]);
    const completions = await Promise.all(both.map(r => r.json()));
    assert.equal(completions.filter(r => r.next_reminder).length, 1);
    const jan = completions.find(r => r.next_reminder).next_reminder;
    assert.equal(jan.scheduled_at_local, `${year+1}-01-30T19:30:00-06:00`);
    assert.equal(jan.notify_30m_before, true);
    assert.equal((await row(december)).status, 'completed');

    const feb = (await (await finish(jan)).json()).next_reminder;
    const last = new Date(Date.UTC(year+1, 2, 0)).getUTCDate();
    assert.equal(feb.scheduled_at_local, `${year+1}-02-${last}T19:30:00-06:00`);
    const timeOnly = await change(feb, { scheduled_at: `${year+1}-02-${last}T16:00` });
    assert.equal((await timeOnly.json()).reminder.monthly_day, 30);
    const mar = (await (await finish(feb)).json()).next_reminder;
    assert.equal(mar.scheduled_at_local, `${year+1}-03-30T16:00:00-06:00`);

    const old = await change(december, { scheduled_at: `${year}-12-29T19:30` });
    assert.equal((await old.json()).reminder.recurring_monthly, false);
    assert.equal((await row(mar)).status, 'pending');

    // Un cambio de día dentro del mes mostrado de una mensual vencida no exige
    // ir al mes actual en el selector ni darla por completada.
    const { parseDateInput, toLocalISO } = require('../src/utils/time');
    const now = new Date();
    const [y, m] = toLocalISO(now).slice(0, 7).split('-').map(Number);
    const previousMonth = new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7);
    const thisMonth = new Date(Date.UTC(y, m - 1, 1)).toISOString().slice(0, 7);
    const followingMonth = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7);
    await db.query(
      `UPDATE reminders SET scheduled_at=$2, monthly_day=13, sent_at=NOW()-INTERVAL '1 day',
          next_followup_at=NOW()+INTERVAL '1 hour', attempts=2 WHERE id=$1`,
      [mar.id, parseDateInput(`${previousMonth}-13T19:34`)]
    );
    const sameSeries = (await row(mar)).monthly_series_id;
    assert.equal((await change(mar, { scheduled_at: `${previousMonth}-30T19:34`, recurring_monthly: false })).status, 400);
    const corrected = await change(mar, { scheduled_at: `${previousMonth}-14T19:34`, recurring_monthly: true });
    assert.equal(corrected.status, 200);
    const shifted = await corrected.json();
    const expected = parseDateInput(`${thisMonth}-14T19:34`) > now ? thisMonth : followingMonth;
    assert.equal(shifted.rolled_forward, true);
    assert.equal(shifted.reminder.id, mar.id);
    assert.equal(shifted.reminder.status, 'pending');
    assert.equal(shifted.reminder.monthly_day, 14);
    assert.equal(shifted.reminder.scheduled_at_local, `${expected}-14T19:34:00-06:00`);
    assert.equal(shifted.reminder.completed_at, null);
    assert.equal(shifted.reminder.sent_at, null);
    assert.equal(shifted.reminder.next_followup_at, null);
    assert.equal((await row(mar)).monthly_series_id, sameSeries);
    assert.equal((await scheduler.processDueReminders()).sent, 0);
    assert.equal(messages.length, 5);
  } finally {
    telegram.sendMessage = send;
    await new Promise((resolve) => server.close(resolve));
    await db.close();
  }
});
