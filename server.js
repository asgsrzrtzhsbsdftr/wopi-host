const express = require('express');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || '/var/wopi_local_storage';
const WOPISERVER_URL = (process.env.WOPISERVER_URL || 'http://wopiserver:8880').replace(/\/$/, '');
const IOPSECRET = process.env.IOPSECRET;
// Wie diese Website Collabora intern erreicht (nur für die Discovery)
const COLLABORA_INTERNAL_URL = (process.env.COLLABORA_INTERNAL_URL || 'http://collabora:9980').replace(/\/$/, '');
// Wie der Browser Collabora erreicht: entweder fester Wert oder Hostname der Anfrage + Port
const COLLABORA_PUBLIC_URL = process.env.COLLABORA_PUBLIC_URL || '';
const COLLABORA_PUBLIC_PORT = process.env.COLLABORA_PUBLIC_PORT || '9980';

const RECYCLE_DIR = path.join(DATA_DIR, 'recyclebin');
const TEMPLATE_DIR = path.join(DATA_DIR, 'templates'); // Vorlagen für /new
const RESERVED = new Set(['', '.', '..', 'recyclebin', 'templates']);

if (!IOPSECRET) { console.error('IOPSECRET fehlt.'); process.exit(1); }
for (const dir of [DATA_DIR, RECYCLE_DIR, TEMPLATE_DIR]) fs.mkdirSync(dir, { recursive: true });

const safeName = (n) => path.basename(String(n));
const isValidName = (n) => {
  const s = String(n);
  return s === path.basename(s) && !s.includes('\0') && !RESERVED.has(s);
};
const HIDDEN_NAME_ERROR = 'Dateinamen dürfen nicht mit einem Punkt beginnen.';
const filePath = (n) => path.join(DATA_DIR, safeName(n));
const isFile = (p) => fs.existsSync(p) && fs.statSync(p).isFile();
const listFiles = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && !e.name.startsWith('.')) // ausgeblendete Dateien, z. B. .~lock.*#
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const publicCollabora = (req) =>
  (COLLABORA_PUBLIC_URL || `${req.protocol}://${req.hostname}:${COLLABORA_PUBLIC_PORT}`).replace(/\/$/, '');
const pad = (x, n) => String(x).padStart(n, '0');

// true, solange der wopiserver eine nicht abgelaufene Sperre auf der Datei hält (xattr user.iop.lock).
// Braucht "getfattr" im Container (Paket "attr").
function isLocked(p) {
  let raw;
  try {
    raw = execFileSync('getfattr', ['--only-values', '-n', 'user.iop.lock', '--', p],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, LC_ALL: 'C' } });
  } catch (e) {
    if (String(e.stderr).includes('No such attribute')) return false;
    throw e; // Sperre nicht prüfbar: lieber abbrechen als eine geöffnete Datei anfassen
  }
  try {
    return JSON.parse(Buffer.from(raw, 'base64url').toString()).expiration.seconds > Date.now() / 1000;
  } catch {
    return true; // unlesbare Sperre wie eine gültige behandeln
  }
}
const sendLocked = (res, name) => fail(res, 423, `${name} ist gerade zum Bearbeiten geöffnet. Bitte zuerst schließen.`);

// Verschiebt eine Datei in den Papierkorb: <Zeitstempel>_<Originalname>
function recycleFile(name) {
  const d = new Date();
  const stamp = `${pad(d.getFullYear(), 4)}${pad(d.getMonth() + 1, 2)}${pad(d.getDate(), 2)}` +
    `_${pad(d.getHours(), 2)}${pad(d.getMinutes(), 2)}${pad(d.getSeconds(), 2)}_${pad(d.getMilliseconds(), 3)}`;
  let target = path.join(RECYCLE_DIR, `${stamp}_${name}`);
  for (let i = 1; fs.existsSync(target); i++) target = path.join(RECYCLE_DIR, `${stamp}_${i}_${name}`);
  fs.renameSync(filePath(name), target);
  return target;
}

// ---------- Protokoll ----------
// Eine Zeile pro Aufruf: Zeitpunkt, was der Anwender wollte, Ergebnis und Dauer.
const log = (msg) => console.log(`${new Date().toISOString()} ${String(msg).replace(/[\u0000-\u001f\u007f]+/g, ' ')}`);

// Beschreibt die Aktion einer Route und schreibt die Meldung, sobald die Antwort abgeschlossen ist
const action = (describe) => (req, res, next) => {
  res.locals.action = describe(req);
  next();
};
function logRequests(req, res, next) {
  const start = Date.now();
  res.once('close', () => {
    const what = res.locals.action || `${req.method} ${req.originalUrl}`;
    const result = !res.writableFinished ? 'abgebrochen'
      : res.statusCode < 400 ? 'erfolgreich'
      : `fehlgeschlagen (HTTP ${res.statusCode}${res.locals.reason ? ': ' + res.locals.reason : ''})`;
    const detail = res.locals.detail ? `, ${res.locals.detail}` : '';
    log(`${what}: ${result}${detail} [${Date.now() - start} ms]`);
  });
  next();
}
// Fehlerantwort an den Client, der Grund landet auch im Protokoll
function fail(res, status, reason) {
  res.locals.reason = reason;
  return res.status(status).type('text/plain').send(reason);
}

const app = express();

// Alle Dateinamen aus der URL prüfen (kein "..", keine Unterordner, keine reservierten Namen)
for (const param of ['name', 'newname', 'template']) {
  app.param(param, (req, res, next, value) =>
    isValidName(value) ? next() : fail(res, 400, 'Ungültiger Dateiname.'));
}

app.use(express.static(path.join(__dirname, 'public')));
app.use(logRequests);

// ---------- Dateien auflisten und verwalten ----------
app.get('/listfiles', action(() => 'Dateiliste abrufen'), (req, res) => {
  const files = listFiles(DATA_DIR);
  res.locals.detail = `Anzahl: ${files.length}`;
  res.json(files);
});

app.get('/templates', action(() => 'Vorlagenliste abrufen'), (req, res) => {
  const templates = listFiles(TEMPLATE_DIR);
  res.locals.detail = `Anzahl: ${templates.length}`;
  res.json(templates);
});

app.post('/upload/:name', action((req) => `Hochladen von „${req.params.name}“`), express.raw({ type: '*/*', limit: '200mb' }), (req, res) => {
  const p = filePath(req.params.name);
  if (safeName(req.params.name).startsWith('.')) return fail(res, 400, HIDDEN_NAME_ERROR);
  const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (req.query.overwrite === '1' && isFile(p) && isLocked(p)) return sendLocked(res, req.params.name);
  try {
    // Ohne ?overwrite=1 wird eine vorhandene Datei nicht überschrieben
    fs.writeFileSync(p, data, { flag: req.query.overwrite === '1' ? 'w' : 'wx' });
  } catch (e) {
    if (e.code === 'EEXIST') {
      return fail(res, 409, `Eine Datei namens ${req.params.name} existiert bereits.`);
    }
    throw e;
  }
  fs.chmodSync(p, 0o666);
  res.locals.detail = `${data.length} Bytes`;
  res.sendStatus(201);
});

app.post('/rename/:name/:newname', action((req) => `Umbenennen von „${req.params.name}“ in „${req.params.newname}“`), (req, res) => {
  const from = filePath(req.params.name);
  const to = filePath(req.params.newname);
  if (safeName(req.params.newname).startsWith('.')) return fail(res, 400, HIDDEN_NAME_ERROR);
  if (!isFile(from)) return fail(res, 404, 'Datei nicht gefunden.');
  if (fs.existsSync(to)) {
    return fail(res, 409, `Eine Datei namens ${safeName(req.params.newname)} existiert bereits.`);
  }
  if (isLocked(from)) return sendLocked(res, safeName(req.params.name));
  fs.renameSync(from, to);
  res.sendStatus(200);
});

// Legt aus einer Vorlage in DATA_DIR/templates eine neue Datei "Neu.ext", "Neu (1).ext", ... an
app.post('/new/:template', action((req) => `Neue Datei aus Vorlage „${req.params.template}“ anlegen`), (req, res) => {
  const template = path.join(TEMPLATE_DIR, safeName(req.params.template));
  if (!isFile(template)) return fail(res, 404, 'Vorlage nicht gefunden.');
  const ext = path.extname(template);
  let name = `Neu${ext}`;
  for (let i = 1; fs.existsSync(filePath(name)); i++) name = `Neu (${i})${ext}`;
  fs.copyFileSync(template, filePath(name), fs.constants.COPYFILE_EXCL);
  fs.chmodSync(filePath(name), 0o666);
  res.locals.detail = `angelegt als „${name}“`;
  res.status(201).json({ name });
});

app.post('/delete/:name', action((req) => `Löschen von „${req.params.name}“`), (req, res) => {
  const name = safeName(req.params.name);
  if (!isFile(filePath(name))) return fail(res, 404, 'Datei nicht gefunden.');
  if (isLocked(filePath(name))) return sendLocked(res, name);
  res.locals.detail = `im Papierkorb als „${path.basename(recycleFile(name))}“`;
  res.sendStatus(200);
});

app.get('/download/:name', action((req) => `Herunterladen von „${req.params.name}“`), (req, res) => {
  if (!isFile(filePath(req.params.name))) return fail(res, 404, 'Datei nicht gefunden.');
  res.download(filePath(req.params.name));
});

// ---------- Collabora-Discovery ----------
let discoveryCache = null;
async function getDiscovery() {
  if (discoveryCache) return discoveryCache;
  const r = await fetch(`${COLLABORA_INTERNAL_URL}/hosting/discovery`);
  if (!r.ok) throw new Error(`Collabora-Discovery: HTTP ${r.status}`);
  const xml = await r.text();
  discoveryCache = [...xml.matchAll(/<action\b([^>]*?)\/?>/g)].map((m) =>
    Object.fromEntries([...m[1].matchAll(/(\w+)="([^"]*)"/g)].map((a) => [a[1], a[2]])));
  return discoveryCache;
}

// ---------- Editor öffnen über den wopiserver ----------
app.get('/edit/:name', action((req) => `Öffnen von „${req.params.name}“ in Collabora`), async (req, res) => {
  try {
    const name = safeName(req.params.name);
    if (!isFile(filePath(name))) return fail(res, 404, 'Datei nicht gefunden.');
    const ext = path.extname(name).slice(1).toLowerCase();
    const actions = await getDiscovery();
    const edit = actions.find((a) => a.ext === ext && a.name === 'edit');
    const view = actions.find((a) => a.ext === ext && a.name === 'view');
    if (!edit && !view) return fail(res, 400, `.${ext} wird von Collabora nicht unterstützt.`);

    // Host der Collabora-URLs durch die vom Browser erreichbare Adresse ersetzen
    const pub = new URL(publicCollabora(req));
    const rebase = (src) => { const u = new URL(src); u.protocol = pub.protocol; u.host = pub.host; return u.toString(); };

    const q = new URLSearchParams({
      fileid: name,
      viewmode: 'VIEW_MODE_READ_WRITE',
      username: 'user',
      appname: 'Collabora',
      folderurl: `${req.protocol}://${req.get('host')}/`,
    });
    if (edit) q.set('appurl', rebase(edit.urlsrc));
    if (view) q.set('appviewurl', rebase(view.urlsrc));

    const r = await fetch(`${WOPISERVER_URL}/wopi/iop/openinapp?${q}`, {
      headers: { Authorization: `Bearer ${IOPSECRET}`, TokenHeader: 'local' },
    });
    if (!r.ok) return fail(res, 502, `wopiserver: HTTP ${r.status} ${await r.text()}`);
    const result = await r.json();

    // vector=true: Collabora zeichnet das Dokument im Browser statt mit Server-Kacheln (experimentell)
    const baseUrl = result['app-url'];
    const appUrl = `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}vector=true`;
    const form = result['form-parameters'] || {};
    const inputs = Object.entries(form)
      .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('');

        res.send(`<!doctype html><html lang="de"><head><meta charset="utf-8"><title>${esc(name)}</title>
<style>
html,body{margin:0;height:100%}
iframe{display:block;border:0;width:100%;height:100%}
#back{position:fixed;top:0;left:0;z-index:1;width:48px;height:40px;
  display:flex;align-items:center;justify-content:center;
  background:#fff;color:#1c2024;font:24px/1 system-ui,sans-serif;text-decoration:none}
#back:hover{background:#e8eaed}
#back:focus-visible{outline:3px solid #f2a900;outline-offset:-3px}
</style></head><body>
<a id="back" href="/" title="Zurück zu den Dokumenten" aria-label="Zurück zu den Dokumenten">&#8592;</a>
<form id="f" target="office" action="${esc(appUrl)}" method="post">${inputs}</form>
<iframe name="office" allow="clipboard-read *; clipboard-write *"></iframe>
<script>document.getElementById("f").submit();</script></body></html>`);
  } catch (e) {
    discoveryCache = null;
    console.error(e);
    fail(res, 502, 'Fehler: ' + e.message);
  }
});

// Fehler (z. B. zu große Uploads) ohne Stacktrace an den Client melden
app.use((err, req, res, next) => {
  console.error(err);
  res.locals.reason = err.message;
  res.status(err.status || 500).type('text/plain').send(err.status === 413 ? 'Datei ist zu groß.' : 'Interner Fehler.');
});

app.listen(PORT, () => log(`Website läuft auf Port ${PORT}`));
