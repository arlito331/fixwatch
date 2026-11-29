// FixWatch media service (Cloudflare Worker + R2 bucket).
//
// 1. Media storage. Photos (+ small previews) and long video clips live in
//    R2. The app encrypts everything on the phone first (AES-GCM), so this
//    service only ever holds ciphertext. Reading is open, like the public
//    GitHub repo; writing needs an access code.
// 2. Personal access codes. Each person gets their own code ("fw-…") that
//    Ariel makes and can turn off in the app. Saves to the GitHub repo go
//    through /gh/ here, using one GitHub key kept on this service, so no
//    GitHub key has to live on anyone's phone. Commits say who saved.
//    A GitHub key with push access to the repo still works as a code (that
//    is how the master sets this up the first time).
//
// Routes
//   GET    /m/<key>                       download (Range supported)
//   DELETE /m/<key>                       delete                      (master)
//   PUT    /put?key=<key>                 upload a small file (photo) (code)
//   POST   /mpu/create?key=<key>          start a multipart upload    (code)
//   PUT    /mpu/part?key&uploadId&part=N  upload one piece            (code)
//   POST   /mpu/complete?key&uploadId     finish: body {parts:[…]}    (code)
//   DELETE /mpu/abort?key&uploadId        give up on an upload        (code)
//   ANY    /gh/contents/<path>            GitHub contents API proxy   (code; DELETE = master)
//   GET    /me                            who this code belongs to    (code)
//   GET    /admin/codes                   list codes                  (master)
//   POST   /admin/codes  {name, role}     make a code (shown once)    (master)
//   DELETE /admin/codes?id=<id>           turn a code off             (master)
//   POST   /admin/github-key              store the caller's GitHub key as the
//                                         one /gh/ uses               (master, GitHub key only)
//   GET    /admin/status                  is the GitHub key set?      (master)

const REPO = 'arlito331/fixwatch';
const MEDIA_KEY_RE = /^(v|p)\/[A-Za-z0-9._-]{1,80}\/[A-Za-z0-9._-]{1,140}$/;
const CODES_KEY = 'admin/codes.json';
const GHKEY_KEY = 'admin/github-key';
const ROLES = ['master', 'field', 'territory'];
const GH_TTL_MS = 10 * 60 * 1000;
const ghCache = new Map();   // sha256(github key) -> expiry, per worker instance

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, PUT, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, Range, Accept, X-GitHub-Api-Version',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, ETag, Accept-Ranges, Retry-After, X-RateLimit-Remaining',
  'Access-Control-Max-Age': '86400',
};
const json = (obj, status = 200) => new Response(JSON.stringify(obj), {status, headers: {...CORS, 'Content-Type': 'application/json'}});
const fail = (msg, status) => json({error: msg, message: msg}, status);

async function sha256(s){
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}
const isGithubKey = t => /^gh[a-z]_|^github_pat_/i.test(t);
async function loadCodes(env){
  const o = await env.MEDIA.get(CODES_KEY);
  return o ? await o.json() : [];
}
async function saveCodes(env, list){
  await env.MEDIA.put(CODES_KEY, JSON.stringify(list), {httpMetadata: {contentType: 'application/json'}});
}
function newCode(){
  const abc = 'abcdefghjkmnpqrstuvwxyz23456789';   // no 0/o/1/l/i to mix up
  const r = crypto.getRandomValues(new Uint8Array(12));
  const s = [...r].map(b => abc[b % abc.length]).join('');
  return `fw-${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`;
}

// Who is calling: {name, role, githubKey?} or null.
async function who(req, env){
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get('Authorization') || '');
  if (!m) return null;
  const token = m[1];
  if (isGithubKey(token)){
    const h = await sha256(token);
    const exp = ghCache.get(h);
    if (!(exp && exp > Date.now())){
      const r = await fetch(`https://api.github.com/repos/${REPO}`, {headers: {
        'Authorization': `Bearer ${token}`, 'Accept': 'application/vnd.github+json', 'User-Agent': 'fixwatch-media',
      }});
      if (!r.ok) return null;
      const repo = await r.json();
      if (!(repo.permissions && repo.permissions.push)) return null;
      ghCache.set(h, Date.now() + GH_TTL_MS);
    }
    return {name: 'master', role: 'master', githubKey: token};
  }
  if (!/^fw-[a-z0-9-]{10,}$/i.test(token)) return null;
  const h = await sha256(token.toLowerCase());
  const c = (await loadCodes(env)).find(x => x.hash === h && !x.off);
  return c ? {name: c.name, role: c.role} : null;
}

async function githubProxy(req, env, me, rest){
  if (!rest.startsWith('contents/')) return fail('not allowed', 403);
  if (req.method === 'DELETE' && me.role !== 'master') return fail('Only the master account can delete.', 403);
  let key = me.githubKey;
  if (!key){
    const o = await env.MEDIA.get(GHKEY_KEY);
    key = o ? (await o.text()).trim() : '';
  }
  // Not the caller's fault — never a 401, which would make the app forget a good code.
  if (!key) return fail('Team codes are not switched on yet — Ariel needs to open Team & storage once.', 503);
  const url = new URL(req.url);
  const headers = {
    'Authorization': `Bearer ${key}`,
    'Accept': req.headers.get('Accept') || 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'fixwatch-media',
  };
  let body;
  if (req.method === 'PUT' || req.method === 'DELETE' || req.method === 'POST'){
    const text = await req.text();
    if (text){
      try {
        const j = JSON.parse(text);
        if (j.message && !me.githubKey) j.message = `${j.message} — ${me.name}`;
        body = JSON.stringify(j);
      } catch (e){ body = text; }
      headers['Content-Type'] = 'application/json';
    }
  }
  const up = await fetch(`https://api.github.com/repos/${REPO}/${rest}${url.search}`, {method: req.method, headers, body});
  const out = new Headers(CORS);
  for (const h of ['Content-Type', 'Retry-After', 'X-RateLimit-Remaining', 'ETag']) if (up.headers.get(h)) out.set(h, up.headers.get(h));
  // GitHub rejecting the stored key is our problem, not the caller's code.
  const status = (up.status === 401 && !me.githubKey) ? 503 : up.status;
  return new Response(up.body, {status, headers: out});
}

async function admin(req, env, me, action){
  if (me.role !== 'master') return fail('Only the master account can do this.', 403);
  const q = new URL(req.url).searchParams;
  if (action === 'status' && req.method === 'GET'){
    return json({githubKey: !!(await env.MEDIA.head(GHKEY_KEY))});
  }
  if (action === 'github-key' && req.method === 'POST'){
    if (!me.githubKey) return fail('Sign in with the GitHub access code to do this.', 403);
    await env.MEDIA.put(GHKEY_KEY, me.githubKey);
    return json({ok: true});
  }
  if (action === 'codes'){
    const list = await loadCodes(env);
    if (req.method === 'GET'){
      return json(list.map(({id, name, role, created, off}) => ({id, name, role, created, off: !!off})));
    }
    if (req.method === 'POST'){
      const {name, role} = await req.json().catch(() => ({}));
      const nm = String(name || '').trim().slice(0, 40);
      if (!nm) return fail('Give the code a name.', 400);
      if (!ROLES.includes(role)) return fail('Unknown role.', 400);
      const code = newCode();
      const entry = {id: crypto.randomUUID().slice(0, 8), name: nm, role, created: new Date().toISOString(), hash: await sha256(code)};
      list.push(entry);
      await saveCodes(env, list);
      return json({id: entry.id, name: nm, role, created: entry.created, code});
    }
    if (req.method === 'DELETE'){
      const c = list.find(x => x.id === q.get('id'));
      if (!c) return fail('No such code.', 404);
      c.off = new Date().toISOString();
      await saveCodes(env, list);
      return json({ok: true});
    }
  }
  return fail('unknown action', 404);
}

export default {
  async fetch(req, env){
    if (req.method === 'OPTIONS') return new Response(null, {status: 204, headers: CORS});
    const url = new URL(req.url);
    const q = url.searchParams;
    const path = url.pathname;

    if (path.startsWith('/m/') && (req.method === 'GET' || req.method === 'HEAD')){
      const key = decodeURIComponent(path.slice(3));
      if (!MEDIA_KEY_RE.test(key)) return fail('bad key', 400);
      const obj = await env.MEDIA.get(key, {range: req.headers, onlyIf: req.headers});
      if (!obj) return fail('not found', 404);
      const headers = new Headers(CORS);
      obj.writeHttpMetadata(headers);
      headers.set('ETag', obj.httpEtag);
      headers.set('Accept-Ranges', 'bytes');
      headers.set('Cache-Control', 'public, max-age=31536000, immutable');
      if (!('body' in obj)) return new Response(null, {status: 304, headers});
      let status = 200;
      if (obj.range && req.headers.has('Range')){
        const start = obj.range.offset || 0;
        const len = obj.range.length != null ? obj.range.length : obj.size - start;
        headers.set('Content-Range', `bytes ${start}-${start + len - 1}/${obj.size}`);
        headers.set('Content-Length', String(len));
        status = 206;
      } else headers.set('Content-Length', String(obj.size));
      return new Response(req.method === 'HEAD' ? null : obj.body, {status, headers});
    }
    if (path === '/') return new Response('FixWatch media service', {headers: CORS});

    // Everything below needs a code.
    const me = await who(req, env);
    if (!me) return fail('access code not accepted', 401);

    if (path === '/me') return json({name: me.name, role: me.role});
    if (path.startsWith('/gh/')) return githubProxy(req, env, me, path.slice(4));
    if (path.startsWith('/admin/')) return admin(req, env, me, path.slice(7));

    if (path.startsWith('/m/') && req.method === 'DELETE'){
      if (me.role !== 'master') return fail('Only the master account can delete.', 403);
      const key = decodeURIComponent(path.slice(3));
      if (!MEDIA_KEY_RE.test(key)) return fail('bad key', 400);
      await env.MEDIA.delete(key);
      return json({ok: true});
    }

    const key = q.get('key') || '';
    if (path === '/put' && req.method === 'PUT'){
      if (!MEDIA_KEY_RE.test(key) || !req.body) return fail('bad key', 400);
      const obj = await env.MEDIA.put(key, req.body, {httpMetadata: {contentType: 'application/octet-stream'}});
      return json({key: obj.key, size: obj.size});
    }

    if (path.startsWith('/mpu/')){
      if (!MEDIA_KEY_RE.test(key)) return fail('bad key', 400);
      const action = path.slice(5);
      try {
        if (action === 'create' && req.method === 'POST'){
          const up = await env.MEDIA.createMultipartUpload(key, {httpMetadata: {contentType: 'application/octet-stream'}});
          return json({key: up.key, uploadId: up.uploadId});
        }
        const uploadId = q.get('uploadId') || '';
        if (!uploadId) return fail('missing uploadId', 400);
        const up = env.MEDIA.resumeMultipartUpload(key, uploadId);
        if (action === 'part' && req.method === 'PUT'){
          const n = parseInt(q.get('part') || '', 10);
          if (!(n >= 1 && n <= 10000) || !req.body) return fail('bad part', 400);
          return json(await up.uploadPart(n, req.body));
        }
        if (action === 'complete' && req.method === 'POST'){
          const {parts} = await req.json();
          const obj = await up.complete(parts);
          return json({key: obj.key, size: obj.size, etag: obj.httpEtag});
        }
        if (action === 'abort' && req.method === 'DELETE'){
          await up.abort();
          return json({ok: true});
        }
      } catch (e){
        return fail(String(e && e.message || e), 400);
      }
      return fail('unknown action', 404);
    }
    return fail('not found', 404);
  },
};
