// جاي في كام — relay on Cloudflare Workers.
//
// The host phone still runs the whole game. This worker only forwards frames
// between the host's socket and each guest's socket, so two phones on different
// networks can play. One Durable Object per room, keyed by the room code.
//
// Endpoints (identical to the Dart relay in ../gkf-relay/relay.dart):
//   GET  /healthz        -> ok
//   POST /room           -> {"code":"RAB12C"}
//   WS   /ws?room=X&role=host|guest
//
// Frames
//   guest -> host : {"f":"<peer>","d":<any json>}
//   host  -> guest: {"t":"<peer>","d":<any json>}
//   host  -> relay: {"k":"<peer>"}          (kick that guest)
//   relay -> host : {"sys":"peer","id":"<peer>"} / {"sys":"gone","id":"<peer>"}
//   relay -> guest: {"sys":"ok"} / {"sys":"wait"} / {"sys":"no_room"} / {"sys":"host_gone"}

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function pick(n) {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  let s = '';
  for (let i = 0; i < n; i++) s += ALPHABET[b[i] & 31];
  return s;
}

// R + 5 characters, Crockford base32: the same shape the Dart relay hands out.
const roomCode = () => 'R' + pick(5);
const peerId = () => 'p' + pick(5);

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'access-control-allow-origin': '*',
    },
  });
}

// The newest build, so a release never needs a new app build.
// Kept in KV (key "latest") so bumping it is one API call, not a deploy; the
// fallback below is only used when the binding or the key is missing.
async function versionManifest(env) {
  const fallback = {
    code: 41,
    name: '4.1',
    url: 'https://github.com/mohammedyfouda-ai/gkf-app/releases/download/v4.1/gay-fe-kam-v4.1.apk',
    note: 'التحديث بقى من جوه اللعبة',
    size: 0,
  };
  try {
    if (env.VERSIONS) {
      const v = await env.VERSIONS.get('latest', 'json');
      if (v && typeof v.code === 'number') return v;
    }
  } catch (_) {}
  return fallback;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/healthz') {
      return new Response('ok', {
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    }

    if (path === '/version' || path === '/version.json') {
      const body = await versionManifest(env);
      return new Response(JSON.stringify(body), {
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'access-control-allow-origin': '*',
        },
      });
    }

    if (path === '/room' && request.method === 'POST') {
      // ask a room object to reserve the code, so two hosts never share one
      for (let i = 0; i < 8; i++) {
        const code = roomCode();
        const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
        const res = await stub.fetch('https://room/claim', { method: 'POST' });
        const body = await res.json();
        if (body.ok) return json({ code });
      }
      return json({ error: 'could not reserve a room code' }, 503);
    }

    if (path === '/ws') {
      const code = (url.searchParams.get('room') || '').trim().toUpperCase();
      if (!code) return new Response('room required', { status: 400 });
      const role = url.searchParams.get('role') === 'host' ? 'host' : 'guest';
      const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
      const forward = new URL(request.url);
      forward.searchParams.set('room', code);
      forward.searchParams.set('role', role);
      return stub.fetch(new Request(forward, request));
    }

    if (path === '/') {
      return new Response(
        '<h1>جاي في كام relay</h1><p>POST /room for a code, then open /ws?room=CODE&role=host|guest</p>',
        { headers: { 'content-type': 'text/html; charset=utf-8' } },
      );
    }

    return new Response('not found', { status: 404 });
  },
};

export class Room {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === '/claim') {
      const claimed = await this.state.storage.get('claimed');
      if (claimed) return json({ ok: false });
      await this.state.storage.put('claimed', Date.now());
      return json({ ok: true });
    }

    if (url.pathname !== '/ws') return new Response('not found', { status: 404 });

    if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
      return new Response('expected websocket', { status: 426 });
    }

    const role = url.searchParams.get('role') === 'host' ? 'host' : 'guest';
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    if (role === 'guest') {
      const claimed = await this.state.storage.get('claimed');
      if (!claimed) {
        // a code nobody created: say so at once instead of leaving the guest hanging
        this.state.acceptWebSocket(server, ['guest']);
        server.send(JSON.stringify({ sys: 'no_room' }));
        server.close(1000, 'no_room');
        return new Response(null, { status: 101, webSocket: client });
      }

      const id = peerId();
      this.state.acceptWebSocket(server, ['guest']);
      server.serializeAttachment({ role: 'guest', id });

      const hosts = this.state.getWebSockets('host');
      const host = hosts[hosts.length - 1];
      if (host) {
        this._send(host, { sys: 'peer', id });
        this._send(server, { sys: 'ok' });
      } else {
        this._send(server, { sys: 'wait' });
      }
      return new Response(null, { status: 101, webSocket: client });
    }

    // host: one per room, the newest host wins
    for (const old of this.state.getWebSockets('host')) {
      try {
        old.close(1012, 'replaced');
      } catch (_) {}
    }
    this.state.acceptWebSocket(server, ['host']);
    server.serializeAttachment({ role: 'host', id: 'host' });
    if (!(await this.state.storage.get('claimed'))) {
      await this.state.storage.put('claimed', Date.now());
    }

    for (const g of this.state.getWebSockets('guest')) {
      const att = g.deserializeAttachment() || {};
      this._send(server, { sys: 'peer', id: att.id });
      this._send(g, { sys: 'ok' });
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    const att = ws.deserializeAttachment() || {};
    const raw = typeof message === 'string' ? message : new TextDecoder().decode(message);

    let m;
    try {
      m = JSON.parse(raw);
    } catch (_) {
      return;
    }
    if (!m || typeof m !== 'object') return;

    if (att.role === 'host') {
      if (typeof m.k === 'string') {
        const g = this._guest(m.k);
        if (g) {
          try {
            g.close(1000, 'kicked');
          } catch (_) {}
        }
        return;
      }
      if (typeof m.t !== 'string') return;
      const g = this._guest(m.t);
      if (g) this._send(g, { d: m.d === undefined ? null : m.d });
      return;
    }

    const hosts = this.state.getWebSockets('host');
    const host = hosts[hosts.length - 1];
    if (!host) return;
    this._send(host, { f: att.id, d: m });
  }

  async webSocketClose(ws, code, reason, wasClean) {
    await this._drop(ws);
  }

  async webSocketError(ws) {
    await this._drop(ws);
  }

  async _drop(ws) {
    const att = ws.deserializeAttachment() || {};
    try {
      ws.close(1000, 'gone');
    } catch (_) {}
    if (att.role === 'host') {
      for (const g of this.state.getWebSockets('guest')) {
        this._send(g, { sys: 'host_gone' });
        try {
          g.close(1000, 'host_gone');
        } catch (_) {}
      }
      // keep the claim for six hours so a host that reloads the app can rejoin
      await this.state.storage.setAlarm(Date.now() + 6 * 3600 * 1000);
      return;
    }
    const hosts = this.state.getWebSockets('host');
    const host = hosts[hosts.length - 1];
    if (host) this._send(host, { sys: 'gone', id: att.id });
  }

  async alarm() {
    // nobody came back: let the code go, so storage does not pile up
    if (this.state.getWebSockets().length === 0) {
      await this.state.storage.deleteAll();
    }
  }

  _guest(id) {
    for (const g of this.state.getWebSockets('guest')) {
      const att = g.deserializeAttachment() || {};
      if (att.id === id) return g;
    }
    return null;
  }

  _send(ws, obj) {
    try {
      ws.send(JSON.stringify(obj));
    } catch (_) {}
  }
}
