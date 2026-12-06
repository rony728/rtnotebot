'use strict';

const { randomUUID } = require('node:crypto');
const db = require('../config/db');
const { HttpError, asyncHandler } = require('../utils/http');
const { readBoolean } = require('../utils/validation');
const { TZ, parseDateInput, formatDisplay, toLocalISO, getZonedParts, nextMonthlyAt } = require('../utils/time');

const STATUSES = ['pending', 'sent', 'completed', 'cancelled', 'failed'];
const TITLE_MAX = 150;
const DESCRIPTION_MAX = 2000;
const MAX_FUTURE_MS = 5 * 365 * 24 * 60 * 60 * 1000; // 5 años
const MAX_PENDING_PER_USER = 1000;

const COLUMNS = `id, title, description, scheduled_at, status, attempts, last_error,
                 sent_at, next_followup_at, completed_at, notify_30m_before, notify_15m_before, sent_30m_at, sent_15m_at,
                 monthly_day, monthly_series_id, created_at, updated_at`;

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

const serialize = (r) => ({
  id: r.id,
  title: r.title,
  description: r.description,
  status: r.status,
  scheduled_at: r.scheduled_at.toISOString(), // UTC
  scheduled_at_local: toLocalISO(r.scheduled_at), // ISO con -06:00
  scheduled_at_display: formatDisplay(r.scheduled_at), // DD/MM/YYYY hh:mm A
  timezone: TZ,
  attempts: r.attempts,
  last_error: r.last_error,
  sent_at: r.sent_at ? r.sent_at.toISOString() : null,
  sent_at_display: r.sent_at ? formatDisplay(r.sent_at) : null,
  next_followup_at: r.next_followup_at ? r.next_followup_at.toISOString() : null,
  next_followup_at_display: r.next_followup_at ? formatDisplay(r.next_followup_at) : null,
  completed_at: r.completed_at ? r.completed_at.toISOString() : null,
  completed_at_display: r.completed_at ? formatDisplay(r.completed_at) : null,
  notify_30m_before: Boolean(r.notify_30m_before),
  notify_15m_before: Boolean(r.notify_15m_before),
  sent_30m_at: r.sent_30m_at ? r.sent_30m_at.toISOString() : null,
  sent_15m_at: r.sent_15m_at ? r.sent_15m_at.toISOString() : null,
  recurring_monthly: r.monthly_day !== null,
  monthly_day: r.monthly_day,
  created_at: r.created_at.toISOString(),
  updated_at: r.updated_at.toISOString(),
});

const parseId = (raw) => {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0 || id > 2_147_483_647) {
    throw new HttpError(400, 'id de recordatorio inválido');
  }
  return id;
};

const validateTitle = (value, errors) => {
  if (typeof value !== 'string' || !value.trim()) {
    errors.push('title es obligatorio');
    return undefined;
  }
  const title = value.trim();
  if (title.length > TITLE_MAX) errors.push(`title admite máximo ${TITLE_MAX} caracteres`);
  return title;
};

const validateDescription = (value, errors) => {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    errors.push('description debe ser texto');
    return null;
  }
  const desc = value.trim();
  if (desc.length > DESCRIPTION_MAX) {
    errors.push(`description admite máximo ${DESCRIPTION_MAX} caracteres`);
  }
  return desc || null;
};

const validateScheduledAt = (value, errors, { allowPast = false, now = Date.now() } = {}) => {
  if (value === undefined || value === null || value === '') {
    errors.push('scheduled_at es obligatorio');
    return undefined;
  }
  const date = parseDateInput(value);
  if (!date) {
    errors.push(
      'scheduled_at inválido. Usa ISO-8601, p. ej. "2026-10-13T08:30" (hora de Honduras) ' +
        'o "2026-10-13T14:30:00Z"'
    );
    return undefined;
  }
  if (!allowPast && date.getTime() <= now) errors.push('Elige una fecha y hora futuras (hora de Honduras).');
  if (date.getTime() - now > MAX_FUTURE_MS) errors.push('scheduled_at no puede superar 5 años');
  return date;
};

/** Distingue 404 (no existe / no es del usuario) de 409 (estado no permite la acción). */
const assertExistsOrConflict = async (id, userId, conflictMessage) => {
  const { rows } = await db.query('SELECT status FROM reminders WHERE id = $1 AND user_id = $2', [
    id,
    userId,
  ]);
  if (!rows[0]) throw new HttpError(404, 'Recordatorio no encontrado');
  throw new HttpError(409, conflictMessage(rows[0].status));
};

/* ------------------------------------------------------------------ */
/*  Controladores                                                      */
/* ------------------------------------------------------------------ */

/**
 * GET /api/reminders
 * Query:
 *   view=upcoming  -> solo pendientes (más próximos primero)
 *   view=history   -> enviados, cancelados y fallidos (más recientes primero)
 *   status=pending,sent -> filtro explícito por estado(s)
 *   limit (1-200, def. 100), offset (def. 0)
 */
const list = asyncHandler(async (req, res) => {
  const { view, status } = req.query;
  let statuses = null;

  if (view !== undefined) {
    if (view === 'upcoming') statuses = ['pending'];
    else if (view === 'history') statuses = ['sent', 'completed', 'cancelled', 'failed'];
    else throw new HttpError(400, 'view debe ser "upcoming" o "history"');
  }

  if (status !== undefined) {
    const requested = String(status)
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const invalid = requested.filter((s) => !STATUSES.includes(s));
    if (invalid.length || !requested.length) {
      throw new HttpError(400, `status inválido. Valores permitidos: ${STATUSES.join(', ')}`);
    }
    statuses = statuses ? statuses.filter((s) => requested.includes(s)) : requested;
  }

  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 100, 1), 200);
  const offset = Math.max(Number.parseInt(req.query.offset, 10) || 0, 0);

  const params = [req.user.id];
  let where = 'user_id = $1';
  if (statuses) {
    params.push(statuses);
    where += ` AND status = ANY($${params.length}::text[])`;
  }
  params.push(limit, offset);

  const [listResult, countResult] = await Promise.all([
    db.query(
      `SELECT ${COLUMNS} FROM reminders
        WHERE ${where}
        ORDER BY (status = 'pending') DESC,
                 CASE WHEN status = 'pending' THEN scheduled_at END ASC,
                 scheduled_at DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    ),
    db.query(
      `SELECT status, COUNT(*)::int AS total FROM reminders WHERE user_id = $1 GROUP BY status`,
      [req.user.id]
    ),
  ]);

  const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  for (const row of countResult.rows) counts[row.status] = row.total;

  res.json({
    timezone: TZ,
    counts,
    pagination: { limit, offset, returned: listResult.rowCount },
    reminders: listResult.rows.map(serialize),
  });
});

/** GET /api/reminders/:id */
const getOne = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);
  const { rows } = await db.query(
    `SELECT ${COLUMNS} FROM reminders WHERE id = $1 AND user_id = $2`,
    [id, req.user.id]
  );
  if (!rows[0]) throw new HttpError(404, 'Recordatorio no encontrado');
  res.json({ reminder: serialize(rows[0]) });
});

/**
 * POST /api/reminders
 * Body: { title, description?, scheduled_at, notify_30m_before?, notify_15m_before?, recurring_monthly? }
 * scheduled_at sin offset ("2026-10-13T08:30") se interpreta como hora de Honduras.
 */
const create = asyncHandler(async (req, res) => {
  const body = req.body || {};
  const errors = [];
  const title = validateTitle(body.title, errors);
  const description = validateDescription(body.description, errors);
  const scheduledAt = validateScheduledAt(body.scheduled_at, errors);
  if (errors.length) throw new HttpError(400, 'Datos inválidos', errors);

  const { rows: pending } = await db.query(
    `SELECT COUNT(*)::int AS total FROM reminders WHERE user_id = $1 AND status = 'pending'`,
    [req.user.id]
  );
  if (pending[0].total >= MAX_PENDING_PER_USER) {
    throw new HttpError(429, `Límite de ${MAX_PENDING_PER_USER} recordatorios pendientes alcanzado`);
  }

  const notify30m = readBoolean(body.notify_30m_before, 'notify_30m_before', errors);
  const notify15m = readBoolean(body.notify_15m_before, 'notify_15m_before', errors);
  const recurring = readBoolean(body.recurring_monthly, 'recurring_monthly', errors);
  if (errors.length) throw new HttpError(400, 'Datos inválidos', errors);

  const now = Date.now();
  const diffMs = scheduledAt.getTime() - now;
  // Si al guardar faltan menos de 30 o 15 minutos, marcar automáticamente sent_*_at = NOW() para evitar alertas extemporáneas
  const sent30mAt = notify30m && diffMs < 30 * 60 * 1000 ? new Date() : null;
  const sent15mAt = notify15m && diffMs < 15 * 60 * 1000 ? new Date() : null;

  const { rows } = await db.query(
    `INSERT INTO reminders (user_id, title, description, scheduled_at, notify_30m_before, notify_15m_before, sent_30m_at, sent_15m_at, monthly_day, monthly_series_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING ${COLUMNS}`,
    [req.user.id, title, description, scheduledAt, notify30m, notify15m, sent30mAt, sent15mAt,
      recurring ? getZonedParts(scheduledAt).day : null, recurring ? randomUUID() : null]
  );
  res.status(201).json({ reminder: serialize(rows[0]) });
});

const withTransaction = async (work) => {
  const client = await db.getClient();
  try {
    await client.query('BEGIN');
    const value = await work(client);
    await client.query('COMMIT');
    return value;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
};

/** Editar metadatos conserva el estado; una nueva fecha válida reabre el historial. */
const update = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);
  const body = req.body || {};
  const result = await withTransaction(async (client) => {
    const { rows: [current] } = await client.query(
      `SELECT ${COLUMNS} FROM reminders WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [id, req.user.id]
    );
    if (!current) throw new HttpError(404, 'Recordatorio no encontrado');
    const errors = [];
    const reopening = current.status !== 'pending' && body.scheduled_at !== undefined;
    const now = new Date();
    const recurring = body.recurring_monthly === undefined ? !reopening && current.monthly_day !== null
      : readBoolean(body.recurring_monthly, 'recurring_monthly', errors);
    // Al editar una mensual activa, una fecha anterior sirve para elegir el
    // día y la hora de la serie, no para intentar enviar al pasado.
    const canRoll = current.status === 'pending' && current.monthly_day !== null && recurring;
    const requested = body.scheduled_at === undefined
      ? current.scheduled_at
      : validateScheduledAt(body.scheduled_at, errors, { allowPast: canRoll, now: now.getTime() });
    const title = body.title === undefined ? current.title : validateTitle(body.title, errors);
    const description = body.description === undefined
      ? current.description : validateDescription(body.description, errors);
    const notify30 = body.notify_30m_before === undefined ? current.notify_30m_before
      : readBoolean(body.notify_30m_before, 'notify_30m_before', errors);
    const notify15 = body.notify_15m_before === undefined ? current.notify_15m_before
      : readBoolean(body.notify_15m_before, 'notify_15m_before', errors);
    if (errors.length) throw new HttpError(400, 'Datos inválidos', errors);
    if (!['title', 'description', 'scheduled_at', 'notify_30m_before', 'notify_15m_before', 'recurring_monthly']
      .some((key) => body[key] !== undefined)) {
      throw new HttpError(400, 'Envía al menos un campo para actualizar');
    }
    if (current.status !== 'pending' && !reopening &&
        body.recurring_monthly !== undefined && recurring !== (current.monthly_day !== null)) {
      throw new HttpError(400, 'Elige una nueva fecha para reactivar y cambiar la recurrencia');
    }
    if (reopening) {
      const { rows: [{ total }] } = await client.query(
        "SELECT COUNT(*)::int AS total FROM reminders WHERE user_id = $1 AND status = 'pending'", [req.user.id]
      );
      if (total >= MAX_PENDING_PER_USER) throw new HttpError(429, 'Límite de recordatorios pendientes alcanzado');
    }
    const sameCalendarDate = toLocalISO(requested).slice(0, 10) === toLocalISO(current.scheduled_at).slice(0, 10);
    const monthDay = recurring
      ? (!reopening && current.monthly_day && sameCalendarDate ? current.monthly_day : getZonedParts(requested).day)
      : null;
    const rolledForward = canRoll && body.scheduled_at !== undefined && requested <= now;
    const scheduled = rolledForward ? nextMonthlyAt(requested, monthDay, now) : requested;
    const rescheduled = reopening || rolledForward || scheduled.getTime() !== current.scheduled_at.getTime();
    // Reutilizar una tarea histórica no modifica el próximo mes de una serie existente.
    const seriesId = recurring ? ((!reopening && current.monthly_series_id) || randomUUID()) : null;
    const diff = scheduled - now;
    const preAt = (wasEnabled, enabled, sentAt, minutes) =>
      !rescheduled && wasEnabled === enabled ? sentAt : (enabled && diff < minutes * 60000 ? now : null);

    const updated = await client.query(
      `UPDATE reminders SET title = $3, description = $4, scheduled_at = $5,
          notify_30m_before = $6, notify_15m_before = $7, sent_30m_at = $8, sent_15m_at = $9,
          monthly_day = $10, monthly_series_id = $11,
          status = CASE WHEN $12 THEN 'pending' ELSE status END,
          completed_at = CASE WHEN $12 THEN NULL ELSE completed_at END,
          attempts = CASE WHEN $13 THEN 0 ELSE attempts END,
          last_error = CASE WHEN $13 THEN NULL ELSE last_error END,
          locked_until = CASE WHEN $13 THEN NULL ELSE locked_until END,
          sent_at = CASE WHEN $13 THEN NULL ELSE sent_at END,
          next_followup_at = CASE WHEN $13 THEN NULL ELSE next_followup_at END
        WHERE id = $1 AND user_id = $2 RETURNING ${COLUMNS}`,
      [id, req.user.id, title, description, scheduled, notify30, notify15,
        preAt(current.notify_30m_before, notify30, current.sent_30m_at, 30),
        preAt(current.notify_15m_before, notify15, current.sent_15m_at, 15),
        monthDay, seriesId, reopening, rescheduled]
    );
    return { reminder: serialize(updated.rows[0]), rolled_forward: rolledForward };
  });
  res.json(result);
});

/**
 * DELETE /api/reminders/:id
 *   - Por defecto: CANCELA (soft delete) un recordatorio pendiente.
 *   - ?permanent=true: elimina físicamente el registro (cualquier estado).
 */
const remove = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);
  const permanent = String(req.query.permanent).toLowerCase() === 'true';

  if (permanent) {
    const { rowCount } = await db.query('DELETE FROM reminders WHERE id = $1 AND user_id = $2', [
      id,
      req.user.id,
    ]);
    if (!rowCount) throw new HttpError(404, 'Recordatorio no encontrado');
    return res.json({ message: 'Recordatorio eliminado definitivamente', id });
  }

  const { rows } = await db.query(
    `UPDATE reminders SET status = 'cancelled', locked_until = NULL, next_followup_at = NULL
      WHERE id = $1 AND user_id = $2 AND status = 'pending'
      RETURNING ${COLUMNS}`,
    [id, req.user.id]
  );

  if (!rows[0]) {
    await assertExistsOrConflict(
      id,
      req.user.id,
      (status) =>
        `El recordatorio ya no está pendiente (estado: ${status}). ` +
        'Usa ?permanent=true para eliminarlo definitivamente'
    );
  }
  return res.json({ message: 'Recordatorio cancelado', reminder: serialize(rows[0]) });
});

/** PUT /api/reminders/:id/complete: solo el dueño y solo por acción manual. */
const complete = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);
  const data = await withTransaction(async (client) => {
    const { rows: [current] } = await client.query(
      `SELECT ${COLUMNS} FROM reminders WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [id, req.user.id]
    );
    if (!current) throw new HttpError(404, 'Recordatorio no encontrado');
    if (current.status === 'cancelled') {
      throw new HttpError(409, 'No se puede completar un recordatorio cancelado');
    }
    if (current.status === 'completed') {
      return { reminder: serialize(current), next_reminder: null };
    }
    const { rows: [done] } = await client.query(
      `UPDATE reminders SET status = 'completed', completed_at = clock_timestamp(),
           next_followup_at = NULL, locked_until = NULL, last_error = NULL
        WHERE id = $1 AND user_id = $2 RETURNING ${COLUMNS}`,
      [id, req.user.id]
    );

    let next = null;
    if (done.monthly_day) {
      const scheduled = nextMonthlyAt(done.scheduled_at, done.monthly_day, done.completed_at);
      const diff = scheduled - done.completed_at;
      const { rows: [created] } = await client.query(
        `INSERT INTO reminders (user_id, title, description, scheduled_at, notify_30m_before, notify_15m_before,
                               sent_30m_at, sent_15m_at, monthly_day, monthly_series_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT (monthly_series_id) WHERE status = 'pending' AND monthly_series_id IS NOT NULL
         DO NOTHING
         RETURNING ${COLUMNS}`,
        [req.user.id, done.title, done.description, scheduled, done.notify_30m_before, done.notify_15m_before,
          done.notify_30m_before && diff < 30 * 60000 ? done.completed_at : null,
          done.notify_15m_before && diff < 15 * 60000 ? done.completed_at : null,
          done.monthly_day, done.monthly_series_id]
      );
      if (created) next = serialize(created);
    }
    return { reminder: serialize(done), next_reminder: next };
  });
  res.json(data);
});

module.exports = { list, getOne, create, update, remove, complete };
