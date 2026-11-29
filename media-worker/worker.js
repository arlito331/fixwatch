// FixWatch media service — stores big video clips in Cloudflare R2.
//
// The app encrypts every clip on the phone before it leaves (AES-GCM, in
// 8 MB pieces), so this service only ever sees ciphertext. Reading is open
// (like the public GitHub repo the photos live in); writing and deleting
// need the same access code the app already uses to save to GitHub, checked
// against GitHub: it must be allowed to push to the FixWatch repo.
//
// Routes
//   GET    /m/<key>                         download a clip (Range supported)
//   DELETE /m/<key>                         delete a clip              (auth)
//   POST   /mpu/create?key=<key>            start a multipart upload   (auth)
//   PUT    /mpu/part?key&uploadId&part=N    upload one piece           (auth)
//   POST   /mpu/complete?key&uploadId       finish: body {parts:[…]}   (auth)
//   DELETE /mpu/abort?key&uploadId          give up on an upload       (auth)

const REPO = 'arlito331/fixwatch';
const KEY_RE = /^v\/[A-Za-z0-9._-]{1,80}\/[A-Za-z0-9._-]{1,120}$/;
const AUTH_TTL_MS = 10 * 60 * 1000;
const authCache = new Map();   // sha256(token) -> expiry time, per worker instance

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, PUT, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, Range',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, ETag, Accept-Ranges',
  'Access-Control-Max-Age': '86400',
};
const json = (obj, status = 200) => new Response(JSON.stringify(obj), {status, headers: {...CORS, 'Content-Type': 'application/json'}});
const fail = (msg, status) => json({error: msg}, status);

async function sha256(s){
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}
async function authorized(req){
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get('Authorization') || '');
  if (!m) return false;
  const h = await sha256(m[1]);
  const exp = authCache.get(h);
  if (exp && exp > Date.now()) return true;
  const r = await fetch(`https://api.github.com/repos/${REPO}`, {headers: {
    'Authorization': `Bearer ${m[1]}`, 'Accept': 'application/vnd.github+json', 'User-Agent': 'fixwatch-media',
  }});
  if (!r.ok) return false;
  const repo = await r.json();
  if (!(repo.permissions && repo.permissions.push)) return false;
  authCache.set(h, Date.now() + AUTH_TTL_MS);
  return true;
}

export default {
  async fetch(req, env){
    if (req.method === 'OPTIONS') return new Response(null, {status: 204, headers: CORS});
    const url = new URL(req.url);
    const q = url.searchParams;

    if (url.pathname.startsWith('/m/')){
      const key = decodeURIComponent(url.pathname.slice(3));
      if (!KEY_RE.test(key)) return fail('bad key', 400);
      if (req.method === 'GET' || req.method === 'HEAD'){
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
      if (req.method === 'DELETE'){
        if (!(await authorized(req))) return fail('access code not accepted', 401);
        await env.MEDIA.delete(key);
        return json({ok: true});
      }
      return fail('method not allowed', 405);
    }

    if (url.pathname.startsWith('/mpu/')){
      if (!(await authorized(req))) return fail('access code not accepted', 401);
      const key = q.get('key') || '';
      if (!KEY_RE.test(key)) return fail('bad key', 400);
      const action = url.pathname.slice(5);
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
          const part = await up.uploadPart(n, req.body);
          return json(part);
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

    return new Response('FixWatch media service', {headers: CORS});
  },
};
