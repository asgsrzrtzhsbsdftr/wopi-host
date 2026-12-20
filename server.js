const express = require('express');
const fs = require('fs');
const path = require('path');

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
const filePath = (n) => path.join(DATA_DIR, safeName(n));
const isFile = (p) => fs.existsSync(p) && fs.statSync(p).isFile();
const listFiles = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const publicCollabora = (req) =>
  (COLLABORA_PUBLIC_URL || `${req.protocol}://${req.hostname}:${COLLABORA_PUBLIC_PORT}`).replace(/\/$/, '');
const pad = (x, n) => String(x).padStart(n, '0');

// Verschiebt eine Datei in den Papierkorb: <Zeitstempel>_<Originalname>
function recycleFile(name) {
  const d = new Date();
  const stamp = `${pad(d.getFullYear(), 4)}${pad(d.getMonth() + 1, 2)}${pad(d.getDate(), 2)}` +
    `_${pad(d.getHours(), 2)}${pad(d.getMinutes(), 2)}${pad(d.getSeconds(), 2)}_${pad(d.getMilliseconds(), 3)}`;
  let target = path.join(RECYCLE_DIR, `${stamp}_${name}`);
  for (let i = 1; fs.existsSync(target); i++) target = path.join(RECYCLE_DIR, `${stamp}_${i}_${name}`);
  fs.renameSync(filePath(name), target);
  console.log(`Datei verschoben nach: ${target}`);
}

const app = express();

// Alle Dateinamen aus der URL prüfen (kein "..", keine Unterordner, keine reservierten Namen)
for (const param of ['name', 'newname', 'template']) {
  app.param(param, (req, res, next, value) =>
    isValidName(value) ? next() : res.status(400).type('text/plain').send('Ungültiger Dateiname.'));
}

app.use(express.static(path.join(__dirname, 'public')));

// ---------- Dateien auflisten und verwalten ----------
app.get('/listfiles', (req, res) => res.json(listFiles(DATA_DIR)));

app.get('/templates', (req, res) => res.json(listFiles(TEMPLATE_DIR)));

app.post('/upload/:name', express.raw({ type: '*/*', limit: '200mb' }), (req, res) => {
  const p = filePath(req.params.name);
  const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  console.log('Starte Dateiupload für Datei: ' + p);
  try {
    // Ohne ?overwrite=1 wird eine vorhandene Datei nicht überschrieben
    fs.writeFileSync(p, data, { flag: req.query.overwrite === '1' ? 'w' : 'wx' });
  } catch (e) {
    if (e.code === 'EEXIST') {
      return res.status(409).type('text/plain').send(`Eine Datei namens ${req.params.name} existiert bereits.`);
    }
    throw e;
  }
  fs.chmodSync(p, 0o666);
  res.sendStatus(201);
});

app.post('/rename/:name/:newname', (req, res) => {
  const from = filePath(req.params.name);
  const to = filePath(req.params.newname);
  if (!isFile(from)) return res.sendStatus(404);
  if (fs.existsSync(to)) {
    return res.status(409).type('text/plain').send(`Eine Datei namens ${safeName(req.params.newname)} existiert bereits.`);
  }
  fs.renameSync(from, to);
  console.log(`Umbenannt: ${from} -> ${to}`);
  res.sendStatus(200);
});

// Legt aus einer Vorlage in DATA_DIR/templates eine neue Datei "Neu.ext", "Neu (1).ext", ... an
app.post('/new/:template', (req, res) => {
  const template = path.join(TEMPLATE_DIR, safeName(req.params.template));
  if (!isFile(template)) return res.sendStatus(404);
  const ext = path.extname(template);
  let name = `Neu${ext}`;
  for (let i = 1; fs.existsSync(filePath(name)); i++) name = `Neu (${i})${ext}`;
  fs.copyFileSync(template, filePath(name), fs.constants.COPYFILE_EXCL);
  fs.chmodSync(filePath(name), 0o666);
  console.log(`Vorlage ${template} kopiert nach ${filePath(name)}`);
  res.status(201).json({ name });
});

app.post('/delete/:name', (req, res) => {
  const name = safeName(req.params.name);
  if (!isFile(filePath(name))) return res.sendStatus(404);
  recycleFile(name);
  res.sendStatus(200);
});

app.get('/download/:name', (req, res) => {
  if (!isFile(filePath(req.params.name))) return res.sendStatus(404);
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
app.get('/edit/:name', async (req, res) => {
  try {
    const name = safeName(req.params.name);
    if (!isFile(filePath(name))) return res.sendStatus(404);
    const ext = path.extname(name).slice(1).toLowerCase();
    const actions = await getDiscovery();
    const edit = actions.find((a) => a.ext === ext && a.name === 'edit');
    const view = actions.find((a) => a.ext === ext && a.name === 'view');
    if (!edit && !view) return res.status(400).send(`.${esc(ext)} wird von Collabora nicht unterstützt.`);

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
    if (!r.ok) return res.status(502).send(`wopiserver: HTTP ${r.status} ${esc(await r.text())}`);
    const result = await r.json();

    const appUrl = result['app-url'];
    const form = result['form-parameters'] || {};
    const inputs = Object.entries(form)
      .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('');

    res.send(`<!doctype html><html><head><meta charset="utf-8"><title>${esc(name)}</title>
<style>html,body{margin:0;height:100%}iframe{border:0;width:100%;height:100%}</style></head><body>
<form id="f" target="office" action="${esc(appUrl)}" method="post">${inputs}</form>
<iframe name="office" allow="clipboard-read *; clipboard-write *"></iframe>
<script>document.getElementById("f").submit();</script></body></html>`);
  } catch (e) {
    discoveryCache = null;
    res.status(502).send('Fehler: ' + esc(e.message));
  }
});

// Fehler (z. B. zu große Uploads) ohne Stacktrace an den Client melden
app.use((err, req, res, next) => {
  console.error(err);
  res.status(err.status || 500).type('text/plain').send(err.status === 413 ? 'Datei ist zu groß.' : 'Interner Fehler.');
});

app.listen(PORT, () => console.log(`Website läuft auf Port ${PORT}`));
