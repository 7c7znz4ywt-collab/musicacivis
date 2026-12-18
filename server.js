// Tomp3 · servidor mínimo (solo Node 18+, sin dependencias)
const http = require('http'), fs = require('fs'), path = require('path');
const dns = require('dns').promises, net = require('net');
const { Readable } = require('stream');

const PORT = process.env.PORT || 3000;
const MAX_BYTES = 200 * 1024 * 1024;
const BLOCKED = ['youtube.com', 'youtu.be', 'youtube-nocookie.com', 'googlevideo.com'];

const BROWSER = {
  'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,audio/mpeg,audio/*;q=0.8,*/*;q=0.7',
  'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8'
};
const isBlocked = h => BLOCKED.some(b => h === b || h.endsWith('.' + b));

function isPrivate(ip) {
  if (net.isIPv6(ip)) return ip === '::1' || /^f[cd]/i.test(ip) || /^fe80/i.test(ip);
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) ||
         (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

// Convierte enlaces para compartir de Dropbox y Drive en enlaces de descarga
function normalize(u) {
  const h = u.hostname;
  if (h === 'www.dropbox.com' || h === 'dropbox.com') { u.searchParams.set('dl', '1'); u.searchParams.delete('raw'); }
  if (h === 'drive.google.com') {
    const m = u.pathname.match(/\/file\/d\/([^/]+)/) || null;
    const id = m ? m[1] : u.searchParams.get('id');
    if (id) return new URL('https://drive.google.com/uc?export=download&id=' + id);
  }
  return u;
}


// Enlaces de Suno: la página abre la canción, el audio está en cdn1.suno.ai
const isSuno = h => h === 'suno.com' || h.endsWith('.suno.com');
async function resolveSuno(u) {
  const ID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
  let id = (u.pathname.match(/\/song\/([0-9a-f-]{36})/i) || [])[1], title = '', status = 0;
  try {
    const r = await fetch(u, { redirect: 'follow', headers: { ...BROWSER, 'Referer': 'https://suno.com/' } });
    status = r.status;
    if (!isSuno(new URL(r.url).hostname)) throw new Error('Ese enlace no está permitido.');
    const html = await r.text();
    if (!id) { const m = r.url.match(/\/song\/([0-9a-f-]{36})/i) || html.match(/cdn\d*\.suno\.ai\/([0-9a-f-]{36})/i) || html.match(/\/song\/([0-9a-f-]{36})/i); id = m && m[1]; }
    const t = html.match(/<meta[^>]+property="og:title"[^>]+content="([^"]*)"/i);
    title = t ? t[1].replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'") : '';
    title = title.replace(/\s*[|\-–]\s*Suno.*$/i, '').replace(/[\\/:*?"<>|]/g, '').trim();
  } catch (e) { if (!id) throw e; }
  if (!id) throw new Error(status === 403 || status === 429 ? 'Suno ha rechazado la petición del servidor (error ' + status + ').' : 'No encontré la canción en ese enlace de Suno. Comprueba que sea pública.');
  return { url: new URL('https://cdn1.suno.ai/' + id + '.mp3'), title };
}

async function check(u) {
  if (!/^https?:$/.test(u.protocol)) throw new Error('Usa un enlace http o https.');
  if (isBlocked(u.hostname.toLowerCase())) throw new Error('Los enlaces de YouTube no se admiten.');
  const addrs = await dns.lookup(u.hostname, { all: true });
  if (addrs.some(a => isPrivate(a.address))) throw new Error('Ese enlace no está permitido.');
}

async function proxy(req, res, target) {
  const fail = (code, msg) => { res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(msg); };
  try {
    let u; try { u = new URL(target); } catch { return fail(400, 'Ese enlace no es válido.'); }
    let title = '';
    if (isSuno(u.hostname.toLowerCase())) { const x = await resolveSuno(u); u = x.url; title = x.title; }
    let r;
    for (let i = 0; i < 5; i++) {               // sigue redirecciones comprobando cada destino
      u = normalize(u);
      await check(u);
      r = await fetch(u, { redirect: 'manual', headers: { ...BROWSER, ...(isSuno(u.hostname) || /(^|\.)suno\.ai$/.test(u.hostname) ? { 'Referer': 'https://suno.com/', 'Origin': 'https://suno.com' } : {}) } });
      if (r.status >= 300 && r.status < 400 && r.headers.get('location')) { u = new URL(r.headers.get('location'), u); continue; }
      break;
    }
    if (!r.ok) return fail(502, /suno\.ai$/.test(u.hostname) && (r.status === 403 || r.status === 429) ? 'Suno ha rechazado la descarga desde el servidor (error ' + r.status + '). Descarga la canción desde Suno (⋯ → Download → MP3 Audio) y suéltala arriba.' : 'El sitio respondió con error ' + r.status + '.');
    const type = (r.headers.get('content-type') || '').toLowerCase();
    if (type.includes('text/html')) return fail(415, 'Ese enlace abre una página web, no un archivo de audio. Usa un enlace directo al archivo.');
    const len = +r.headers.get('content-length') || 0;
    if (len > MAX_BYTES) return fail(413, 'El archivo es demasiado grande (máximo 200 MB).');
    const hd = { 'Content-Type': type || 'application/octet-stream' };
    if (title) hd['X-Title'] = encodeURIComponent(title);
    res.writeHead(200, hd);
    let n = 0;
    const src = Readable.fromWeb(r.body);
    src.on('data', c => { n += c.length; if (n > MAX_BYTES) { src.destroy(); res.destroy(); } });
    src.on('error', () => res.destroy());
    src.pipe(res);
  } catch (e) {
    fail(400, e.message || 'No se pudo descargar el enlace.');
  }
}

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/proxy') return proxy(req, res, url.searchParams.get('url') || '');
  fs.readFile(path.join(__dirname, 'index.html'), (err, data) => {
    if (err) { res.writeHead(500); return res.end('Error'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(data);
  });
}).listen(PORT, () => console.log('Tomp3 listo en http://localhost:' + PORT));
