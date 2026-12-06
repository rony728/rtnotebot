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
  const request = (path, { uid, method = 'GET', withHeader = true } = {}) => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const headers = { Origin: origin };
    if (withHeader) headers['X-RTNote-Request'] = '1';
    if (uid) headers.Cookie = `rtnote_session=${signToken({ id: uid, username: 'testuser' })}`;
    return fetch(origin + '/api/reminders' + path, { method, headers });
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
  } finally {
    telegram.sendMessage = send;
    await new Promise((resolve) => server.close(resolve));
    await db.close();
  }
});
