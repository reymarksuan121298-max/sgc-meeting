import http from 'node:http';
import crypto from 'node:crypto';

const PORT = Number(process.env.MOCK_SUPABASE_PORT || 54321);
const HOST = process.env.MOCK_SUPABASE_HOST || '127.0.0.1';
const URL_HOST = HOST.includes(':') && !HOST.startsWith('[') ? `[${HOST}]` : HOST;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers':
    'apikey, authorization, content-type, prefer, x-client-info, content-profile, accept-profile, x-retry-count, range',
  'Access-Control-Expose-Headers': 'content-range',
};

// In-memory PostgREST tables
const db = {
  rooms: [],
  room_messages: [],
};

// In-memory Realtime state
// topics: Map<topic, Map<connId, { conn, joinRef, selfBroadcast, ackBroadcast, presenceKey }>>
const topics = new Map();
// presences: Map<topic, Map<presenceKey, { connId, meta }>>
const topicPresences = new Map();

let nextConnSeq = 1;
let nextPhxRefSeq = 1;

function nextPhxRef() {
  return `phx-${nextPhxRefSeq++}`;
}

function sendJson(res, statusCode, data, extraHeaders = {}) {
  const body = data === null ? '' : JSON.stringify(data);
  res.writeHead(statusCode, {
    ...CORS_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    ...extraHeaders,
  });
  res.end(body);
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function applyPostgrestFilters(rows, searchParams) {
  let result = rows.slice();

  for (const [key, value] of searchParams.entries()) {
    if (key === 'select' || key === 'order' || key === 'limit' || key === 'offset') {
      continue;
    }
    if (value.startsWith('eq.')) {
      const expected = value.slice(3);
      result = result.filter((row) => String(row[key]) === expected);
    } else if (value.startsWith('neq.')) {
      const unexpected = value.slice(4);
      result = result.filter((row) => String(row[key]) !== unexpected);
    } else if (value === 'is.null') {
      result = result.filter((row) => row[key] === null || row[key] === undefined);
    }
  }

  const orderParam = searchParams.get('order');
  if (orderParam) {
    const [col, dir = 'asc'] = orderParam.split('.');
    const desc = dir.toLowerCase() === 'desc';
    result.sort((a, b) => {
      const av = a[col];
      const bv = b[col];
      if (av === bv) return 0;
      if (av === null || av === undefined) return desc ? 1 : -1;
      if (bv === null || bv === undefined) return desc ? -1 : 1;
      const cmp = String(av).localeCompare(String(bv));
      return desc ? -cmp : cmp;
    });
  }

  const offsetParam = searchParams.get('offset');
  const limitParam = searchParams.get('limit');
  const offset = offsetParam ? Number(offsetParam) : 0;
  const limit = limitParam ? Number(limitParam) : result.length;
  return result.slice(offset, offset + limit);
}

function projectColumns(row, selectParam) {
  if (!selectParam || selectParam.trim() === '*') {
    return { ...row };
  }
  const cols = selectParam
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean);
  const projected = {};
  for (const col of cols) {
    if (col in row) {
      projected[col] = row[col];
    }
  }
  return projected;
}

function sendPostgrestResponse(req, res, statusCode, rows, searchParams) {
  const accept = (req.headers['accept'] || '').toLowerCase();
  const prefer = (req.headers['prefer'] || '').toLowerCase();
  const wantsObject = accept.includes('application/vnd.pgrst.object+json');
  const selectParam = searchParams.get('select');
  const projected = rows.map((row) => projectColumns(row, selectParam));

  if (req.method !== 'GET' && !prefer.includes('return=representation') && !wantsObject) {
    res.writeHead(statusCode === 200 ? 204 : statusCode, CORS_HEADERS);
    res.end();
    return;
  }

  if (wantsObject) {
    if (projected.length !== 1) {
      sendJson(res, 406, {
        code: 'PGRST116',
        details: `The result contains ${projected.length} rows`,
        hint: null,
        message: 'JSON object requested, multiple (or no) rows returned',
      });
      return;
    }
    res.writeHead(statusCode, {
      ...CORS_HEADERS,
      'Content-Type': 'application/vnd.pgrst.object+json; charset=utf-8',
    });
    res.end(JSON.stringify(projected[0]));
    return;
  }

  sendJson(res, statusCode, projected);
}

async function handleRestRequest(req, res, url) {
  const tableName = url.pathname.replace(/^\/rest\/v1\//, '').split('/')[0];
  if (tableName !== 'rooms' && tableName !== 'room_messages') {
    sendJson(res, 404, { message: `Unknown table: ${tableName}` });
    return;
  }

  if (req.method === 'GET') {
    const matched = applyPostgrestFilters(db[tableName], url.searchParams);
    sendPostgrestResponse(req, res, 200, matched, url.searchParams);
    return;
  }

  if (req.method === 'POST') {
    const payload = await readRequestBody(req);
    const items = Array.isArray(payload) ? payload : [payload];
    const inserted = [];

    for (const item of items) {
      if (tableName === 'rooms') {
        const duplicate = db.rooms.some((r) => r.code === item.code);
        if (duplicate) {
          sendJson(res, 409, {
            code: '23505',
            details: `Key (code)=(${item.code}) already exists.`,
            hint: null,
            message: 'duplicate key value violates unique constraint "rooms_code_key"',
          });
          return;
        }
        const row = {
          id: item.id || crypto.randomUUID(),
          code: item.code,
          title: item.title || 'Instant Meeting',
          host_id: item.host_id,
          passcode_hash: item.passcode_hash ?? null,
          is_locked: Boolean(item.is_locked ?? false),
          ended_at: item.ended_at ?? null,
          created_at: item.created_at || new Date().toISOString(),
        };
        db.rooms.push(row);
        inserted.push(row);
      } else {
        const row = {
          id: item.id || crypto.randomUUID(),
          room_id: item.room_id,
          sender_id: item.sender_id,
          sender_name: item.sender_name,
          content: item.content,
          created_at: item.created_at || new Date().toISOString(),
        };
        db.room_messages.push(row);
        inserted.push(row);
      }
    }

    sendPostgrestResponse(req, res, 201, inserted, url.searchParams);
    return;
  }

  if (req.method === 'PATCH') {
    const patch = await readRequestBody(req);
    const matched = applyPostgrestFilters(db[tableName], url.searchParams);
    for (const row of matched) {
      Object.assign(row, patch);
    }
    sendPostgrestResponse(req, res, 200, matched, url.searchParams);
    return;
  }

  if (req.method === 'DELETE') {
    const matched = new Set(applyPostgrestFilters(db[tableName], url.searchParams));
    const deleted = [];
    db[tableName] = db[tableName].filter((row) => {
      if (matched.has(row)) {
        deleted.push(row);
        return false;
      }
      return true;
    });
    sendPostgrestResponse(req, res, 200, deleted, url.searchParams);
    return;
  }

  sendJson(res, 405, { message: 'Method not allowed' });
}

// RFC-6455 frame encoder
function encodeWsFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf)
    ? payloadBuf
    : Buffer.from(payloadBuf, 'utf8');
  const len = payload.length;

  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  return Buffer.concat([header, payload]);
}

function sendWsMessage(conn, joinRef, ref, topic, event, payload) {
  if (conn.closed || conn.socket.destroyed) {
    return;
  }
  const framePayload = conn.isV2
    ? JSON.stringify([joinRef ?? null, ref ?? null, topic, event, payload])
    : JSON.stringify({
        join_ref: joinRef ?? null,
        ref: ref ?? null,
        topic,
        event,
        payload,
      });
  conn.socket.write(encodeWsFrame(0x1, Buffer.from(framePayload, 'utf8')));
}

function buildPresenceStateForTopic(topic) {
  const map = topicPresences.get(topic);
  if (!map) {
    return {};
  }
  const state = {};
  for (const [key, entry] of map.entries()) {
    state[key] = { metas: [entry.meta] };
  }
  return state;
}

function broadcastToTopic(topic, event, payload, excludeConnId = null) {
  const subscribers = topics.get(topic);
  if (!subscribers) {
    return;
  }
  for (const sub of subscribers.values()) {
    if (excludeConnId && sub.conn.id === excludeConnId) {
      continue;
    }
    sendWsMessage(sub.conn, null, null, topic, event, payload);
  }
}

function removeConnFromTopic(conn, topic) {
  const subscribers = topics.get(topic);
  if (subscribers) {
    subscribers.delete(conn.id);
    if (subscribers.size === 0) {
      topics.delete(topic);
    }
  }

  const presMap = topicPresences.get(topic);
  if (presMap) {
    const leaves = {};
    for (const [key, entry] of Array.from(presMap.entries())) {
      if (entry.connId === conn.id) {
        leaves[key] = { metas: [entry.meta] };
        presMap.delete(key);
      }
    }
    if (presMap.size === 0) {
      topicPresences.delete(topic);
    }
    if (Object.keys(leaves).length > 0) {
      broadcastToTopic(topic, 'presence_diff', { joins: {}, leaves });
    }
  }
}

function decodeRealtimeMessage(opcode, payloadBuffer) {
  if (opcode === 0x1) {
    const parsed = JSON.parse(payloadBuffer.toString('utf8'));
    if (Array.isArray(parsed)) {
      const [join_ref, ref, topic, event, payload] = parsed;
      return { join_ref, ref, topic, event, payload };
    }
    return {
      join_ref: parsed.join_ref ?? null,
      ref: parsed.ref ?? null,
      topic: parsed.topic,
      event: parsed.event,
      payload: parsed.payload ?? {},
    };
  }

  if (opcode === 0x2) {
    // @supabase/realtime-js Serializer v2 binary userBroadcastPush (kind === 3)
    if (payloadBuffer.length < 7) {
      return null;
    }
    const kind = payloadBuffer[0];
    if (kind !== 3) {
      return null;
    }
    const joinRefLen = payloadBuffer[1];
    const refLen = payloadBuffer[2];
    const topicLen = payloadBuffer[3];
    const userEventLen = payloadBuffer[4];
    const metadataLen = payloadBuffer[5];
    const encodingType = payloadBuffer[6];

    let offset = 7;
    const joinRef =
      joinRefLen > 0
        ? payloadBuffer.subarray(offset, offset + joinRefLen).toString('utf8')
        : null;
    offset += joinRefLen;

    const ref =
      refLen > 0
        ? payloadBuffer.subarray(offset, offset + refLen).toString('utf8')
        : null;
    offset += refLen;

    const topic = payloadBuffer
      .subarray(offset, offset + topicLen)
      .toString('utf8');
    offset += topicLen;

    const userEvent = payloadBuffer
      .subarray(offset, offset + userEventLen)
      .toString('utf8');
    offset += userEventLen;

    offset += metadataLen; // skip optional metadata

    const bodyBuf = payloadBuffer.subarray(offset);
    const decodedPayload =
      encodingType === 1
        ? JSON.parse(bodyBuf.toString('utf8'))
        : bodyBuf;

    return {
      join_ref: joinRef,
      ref,
      topic,
      event: 'broadcast',
      payload: {
        type: 'broadcast',
        event: userEvent,
        payload: decodedPayload,
      },
    };
  }

  return null;
}

function handleRealtimeMessage(conn, msg) {
  if (!msg || !msg.topic || !msg.event) {
    return;
  }

  const { join_ref, ref, topic, event, payload } = msg;

  if (topic === 'phoenix' && event === 'heartbeat') {
    sendWsMessage(conn, null, ref, 'phoenix', 'phx_reply', {
      status: 'ok',
      response: {},
    });
    return;
  }

  if (event === 'access_token') {
    sendWsMessage(conn, join_ref, ref, topic, 'phx_reply', {
      status: 'ok',
      response: {},
    });
    return;
  }

  if (event === 'phx_join') {
    if (!topics.has(topic)) {
      topics.set(topic, new Map());
    }
    const config = payload?.config || {};
    const selfBroadcast = Boolean(config?.broadcast?.self);
    const ackBroadcast = Boolean(config?.broadcast?.ack);
    const presenceKey =
      typeof config?.presence?.key === 'string' && config.presence.key.length > 0
        ? config.presence.key
        : conn.id;

    topics.get(topic).set(conn.id, {
      conn,
      joinRef: join_ref ?? null,
      selfBroadcast,
      ackBroadcast,
      presenceKey,
    });
    conn.joinedTopics.add(topic);

    sendWsMessage(conn, join_ref, ref, topic, 'phx_reply', {
      status: 'ok',
      response: {},
    });

    sendWsMessage(
      conn,
      null,
      null,
      topic,
      'presence_state',
      buildPresenceStateForTopic(topic),
    );
    return;
  }

  if (event === 'phx_leave') {
    conn.joinedTopics.delete(topic);
    removeConnFromTopic(conn, topic);
    sendWsMessage(conn, join_ref, ref, topic, 'phx_reply', {
      status: 'ok',
      response: {},
    });
    return;
  }

  if (event === 'presence') {
    const subscribers = topics.get(topic);
    const sub = subscribers?.get(conn.id);
    const presenceKey = sub?.presenceKey || conn.id;

    if (!topicPresences.has(topic)) {
      topicPresences.set(topic, new Map());
    }
    const presMap = topicPresences.get(topic);

    if (payload?.event === 'track') {
      const prev = presMap.get(presenceKey);
      const meta = {
        ...(payload.payload || {}),
        phx_ref: nextPhxRef(),
        ...(prev ? { phx_ref_prev: prev.meta.phx_ref } : {}),
      };
      presMap.set(presenceKey, { connId: conn.id, meta });

      sendWsMessage(conn, join_ref, ref, topic, 'phx_reply', {
        status: 'ok',
        response: {},
      });

      const diff = {
        joins: { [presenceKey]: { metas: [meta] } },
        leaves: prev ? { [presenceKey]: { metas: [prev.meta] } } : {},
      };
      broadcastToTopic(topic, 'presence_diff', diff);
      return;
    }

    if (payload?.event === 'untrack') {
      const prev = presMap.get(presenceKey);
      if (prev && prev.connId === conn.id) {
        presMap.delete(presenceKey);
      }

      sendWsMessage(conn, join_ref, ref, topic, 'phx_reply', {
        status: 'ok',
        response: {},
      });

      if (prev) {
        broadcastToTopic(topic, 'presence_diff', {
          joins: {},
          leaves: { [presenceKey]: { metas: [prev.meta] } },
        });
      }
      return;
    }
  }

  if (event === 'broadcast') {
    const sub = topics.get(topic)?.get(conn.id);
    if (sub?.ackBroadcast) {
      sendWsMessage(conn, join_ref, ref, topic, 'phx_reply', {
        status: 'ok',
        response: {},
      });
    }

    const broadcastPayload = {
      type: 'broadcast',
      event: payload?.event ?? 'signal',
      payload: payload?.payload ?? payload,
    };

    const excludeConnId = sub?.selfBroadcast ? null : conn.id;
    broadcastToTopic(topic, 'broadcast', broadcastPayload, excludeConnId);
  }
}

function attachWebSocketConnection(req, socket, head) {
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.destroy();
    return;
  }

  socket.allowHalfOpen = false;

  const reqUrl = new URL(req.url || '/', `http://${URL_HOST}:${PORT}`);
  const vsn = reqUrl.searchParams.get('vsn') || '2.0.0';
  const accept = crypto
    .createHash('sha1')
    .update(key + WS_GUID)
    .digest('base64');

  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n'),
  );

  const conn = {
    id: `conn-${nextConnSeq++}`,
    socket,
    isV2: vsn.startsWith('2'),
    joinedTopics: new Set(),
    closed: false,
  };

  let rxBuffer = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
  let fragmentedOpcode = null;
  let fragmentedChunks = [];

  const cleanup = () => {
    if (conn.closed) {
      return;
    }
    conn.closed = true;
    for (const topic of Array.from(conn.joinedTopics)) {
      removeConnFromTopic(conn, topic);
    }
    conn.joinedTopics.clear();
  };

  socket.on('end', () => {
    cleanup();
    if (!socket.destroyed) {
      socket.end();
    }
  });
  socket.on('close', cleanup);
  socket.on('error', cleanup);

  socket.on('data', (chunk) => {
    rxBuffer = Buffer.concat([rxBuffer, chunk]);

    while (rxBuffer.length >= 2) {
      const b0 = rxBuffer[0];
      const b1 = rxBuffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (rxBuffer.length < offset + 2) {
          break;
        }
        payloadLen = rxBuffer.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (rxBuffer.length < offset + 8) {
          break;
        }
        const bigLen = rxBuffer.readBigUInt64BE(offset);
        payloadLen = Number(bigLen);
        offset += 8;
      }

      let maskKey = null;
      if (masked) {
        if (rxBuffer.length < offset + 4) {
          break;
        }
        maskKey = rxBuffer.subarray(offset, offset + 4);
        offset += 4;
      }

      if (rxBuffer.length < offset + payloadLen) {
        break;
      }

      const payload = Buffer.from(rxBuffer.subarray(offset, offset + payloadLen));
      rxBuffer = rxBuffer.subarray(offset + payloadLen);

      if (masked && maskKey) {
        for (let i = 0; i < payload.length; i += 1) {
          payload[i] ^= maskKey[i & 3];
        }
      }

      // Control frames (may arrive interleaved between fragmented data frames)
      if (opcode === 0x8) {
        if (!socket.destroyed) {
          socket.write(encodeWsFrame(0x8, payload.subarray(0, 2)));
          socket.end();
        }
        cleanup();
        return;
      }

      if (opcode === 0x9) {
        if (!socket.destroyed) {
          socket.write(encodeWsFrame(0xA, payload));
        }
        continue;
      }

      if (opcode === 0xA) {
        continue;
      }

      // Data frames (text 0x1, binary 0x2, continuation 0x0)
      let completeOpcode = opcode;
      let completePayload = payload;

      if (opcode !== 0x0 && !fin) {
        fragmentedOpcode = opcode;
        fragmentedChunks = [payload];
        continue;
      } else if (opcode === 0x0) {
        if (fragmentedOpcode === null) {
          continue;
        }
        fragmentedChunks.push(payload);
        if (!fin) {
          continue;
        }
        completeOpcode = fragmentedOpcode;
        completePayload = Buffer.concat(fragmentedChunks);
        fragmentedOpcode = null;
        fragmentedChunks = [];
      }

      try {
        const msg = decodeRealtimeMessage(completeOpcode, completePayload);
        if (msg) {
          handleRealtimeMessage(conn, msg);
        }
      } catch {
        // Ignore malformed client message in mock server
      }
    }
  });
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'OPTIONS') {
      const requestedHeaders = req.headers['access-control-request-headers'];
      const allowHeaders =
        typeof requestedHeaders === 'string' && requestedHeaders.trim().length > 0
          ? `${CORS_HEADERS['Access-Control-Allow-Headers']}, ${requestedHeaders}`
          : CORS_HEADERS['Access-Control-Allow-Headers'];
      res.writeHead(204, {
        ...CORS_HEADERS,
        'Access-Control-Allow-Headers': allowHeaders,
      });
      res.end();
      return;
    }

    const url = new URL(req.url || '/', `http://${URL_HOST}:${PORT}`);

    if (url.pathname === '/health') {
      sendJson(res, 200, { ok: true, rooms: db.rooms.length });
      return;
    }

    if (url.pathname.startsWith('/rest/v1/')) {
      await handleRestRequest(req, res, url);
      return;
    }

    sendJson(res, 404, { message: 'Not found' });
  } catch (err) {
    sendJson(res, 500, {
      message: err instanceof Error ? err.message : 'Internal Server Error',
    });
  }
});

server.on('upgrade', (req, socket, head) => {
  let url;
  try {
    url = new URL(req.url || '/', `http://${URL_HOST}:${PORT}`);
  } catch {
    socket.destroy();
    return;
  }
  if (url.pathname.startsWith('/realtime/v1/websocket')) {
    attachWebSocketConnection(req, socket, head);
    return;
  }
  socket.destroy();
});

server.listen(PORT, HOST, () => {
  console.log(`Mock Supabase server listening at http://${URL_HOST}:${PORT}`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
  });
}
