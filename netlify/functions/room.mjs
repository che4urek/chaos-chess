import { getStore } from '@netlify/blobs';

const CODE_ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const HDR = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store, no-cache, must-revalidate'
};

function ok(data, status = 200) {
  return new Response(JSON.stringify({ ok: true, ...data }), { status, headers: HDR });
}
function fail(error, status = 200) {
  return new Response(JSON.stringify({ ok: false, error }), { status, headers: HDR });
}
function mkCode() {
  let s = '';
  for (let i = 0; i < 4; i++) s += CODE_ABC[Math.floor(Math.random() * CODE_ABC.length)];
  return s;
}
function cleanCode(raw) {
  return String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
}

export default async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('', { status: 204, headers: HDR });
  }

  let store;
  try {
    store = getStore({ name: 'chaos-chess-rooms', consistency: 'strong' });
  } catch (err) {
    return fail('Netlify Blobs не подключён: ' + (err?.message || String(err)), 500);
  }

  const url = new URL(req.url);

  // Fast read-only poll or health check via GET
  if (req.method === 'GET') {
    if (url.searchParams.get('ping')) {
      return ok({ mode: 'netlify-blobs', ts: Date.now() });
    }
    const code = cleanCode(url.searchParams.get('code'));
    if (code.length < 4) return fail('Неверный код комнаты');
    const room = await store.get(code, { type: 'json' });
    if (!room) return fail('Комната закрыта или не найдена');
    return ok({ room });
  }

  if (req.method !== 'POST') return fail('Метод не поддерживается', 405);

  let body;
  try {
    body = await req.json();
  } catch {
    return fail('Некорректный JSON', 400);
  }

  const action = body?.action;
  const cid = String(body?.cid || '').slice(0, 40);
  const now = Date.now();

  if (action === 'ping') {
    return ok({ mode: 'netlify-blobs', ts: now });
  }

  if (action === 'create') {
    if (!cid) return fail('Нет cid');
    let code = mkCode();
    for (let i = 0; i < 6; i++) {
      const ex = await store.get(code, { type: 'json' });
      if (!ex || now - (ex.updatedAt || 0) > 3600000) break;
      code = mkCode();
    }
    const room = {
      code,
      createdAt: now,
      updatedAt: now,
      hostId: cid,
      guestId: null,
      rules: body.rules || {},
      match: null,
      events: [],
      rematchReq: false
    };
    await store.setJSON(code, room);
    return ok({ role: 'host', room });
  }

  const code = cleanCode(body?.code);
  if (code.length < 4) return fail('Введите код комнаты (4 символа)');

  const room = await store.get(code, { type: 'json' });
  if (!room) return fail(`Комната ${code} не найдена или уже закрыта`);

  if (action === 'join') {
    if (!cid) return fail('Нет cid');
    if (room.hostId === cid) {
      room.updatedAt = now;
      await store.setJSON(code, room);
      return ok({ role: 'host', room });
    }
    if (room.guestId === cid) {
      room.updatedAt = now;
      await store.setJSON(code, room);
      return ok({ role: 'guest', room });
    }
    if (!room.guestId) {
      room.guestId = cid;
      room.updatedAt = now;
      await store.setJSON(code, room);
      return ok({ role: 'guest', room });
    }
    return fail('В этой комнате уже играют двое');
  }

  if (action === 'rules') {
    if (room.hostId !== cid) return fail('Только хост меняет правила');
    room.rules = body.rules || room.rules;
    room.updatedAt = now;
    await store.setJSON(code, room);
    return ok({ room });
  }

  if (action === 'start') {
    if (room.hostId !== cid) return fail('Только хост запускает игру');
    const nextId = (room.match?.id || 0) + 1;
    room.rules = body.rules || room.rules;
    room.match = {
      id: nextId,
      seed: body.seed | 0,
      hostColor: body.hostColor === 'b' ? 'b' : 'w',
      rules: room.rules,
      startedAt: now
    };
    room.events = [];
    room.rematchReq = false;
    room.updatedAt = now;
    await store.setJSON(code, room);
    return ok({ room });
  }

  if (action === 'event') {
    if (cid !== room.hostId && cid !== room.guestId) return fail('Вы не участник комнаты');
    if (!room.match || room.match.id !== body.matchId) return fail('Матч уже обновлён');
    const seq = Number(body.seq);
    if (!Number.isInteger(seq) || seq < 0) return fail('Неверный seq');
    if (seq === room.events.length) {
      room.events.push({ seq, from: cid, t: body.ev?.t, m: body.ev?.m || null, ts: now });
      room.updatedAt = now;
      await store.setJSON(code, room);
    }
    return ok({ room });
  }

  if (action === 'rematch') {
    if (cid !== room.guestId && cid !== room.hostId) return fail('Вы не участник комнаты');
    room.rematchReq = true;
    room.updatedAt = now;
    await store.setJSON(code, room);
    return ok({ room });
  }

  if (action === 'lobby') {
    if (room.hostId !== cid) return fail('Только хост может вернуть в лобби');
    room.match = null;
    room.events = [];
    room.rematchReq = false;
    room.updatedAt = now;
    await store.setJSON(code, room);
    return ok({ room });
  }

  if (action === 'leave') {
    if (room.hostId === cid) {
      await store.delete(code);
      return ok({ deleted: true });
    }
    if (room.guestId === cid) {
      room.guestId = null;
      room.rematchReq = false;
      room.updatedAt = now;
      await store.setJSON(code, room);
    }
    return ok({ left: true });
  }

  return fail('Неизвестное действие');
};

export const config = {
  path: '/api/room'
};
