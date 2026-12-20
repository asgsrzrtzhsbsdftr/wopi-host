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

if (!IOPSECRET) { console.error('IOPSECRET fehlt.'); process.exit(1); }
fs.mkdirSync(DATA_DIR, { recursive: true });

const safeName = (n) => path.basename(String(n));
const filePath = (n) => path.join(DATA_DIR, safeName(n));
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const publicCollabora = (req) =>
  (COLLABORA_PUBLIC_URL || `${req.protocol}://${req.hostname}:${COLLABORA_PUBLIC_PORT}`).replace(/\/$/, '');

const app = express();

function formatZero(x,n) {
  while (x.toString().length < n) {
    x = "0" + x;
  }
  return x;
}

function recycleFile(fName) {
  var dateObject = new Date();
  var day = formatZero(dateObject.getDate(),2);
  var month = formatZero(dateObject.getMonth() + 1,2);
  var year = formatZero(dateObject.getFullYear(),4);
  var hours = formatZero(dateObject.getHours(),2);
  var minutes = formatZero(dateObject.getMinutes(),2);
  var seconds = formatZero(dateObject.getSeconds(),2);
  var millis = formatZero(dateObject.getMilliseconds(),3);
  var endung = fName.split(".")[fName.split(".").length-1];
  var recyclePath = path.join(DATA_DIR, "recyclebin", `${year}${month}${day}_${hours}${minutes}${seconds}_${millis}.${endung}`);
  if (!fs.existsSync(recyclePath)) {
    fs.copyFileSync(filePath(fName), `${recyclePath}`);
    fs.rmSync(filePath(fName));
    console.log(`Datei erfolgreich verschoben nach: ${recyclePath}` );
    return true;
  } else {
    console.log(`Recycling der Datei abgebrochen. Datei mit Namen ${recyclePath} bereits vorhanden.`);
    return false;
  }

}

app.use(express.static(path.join(__dirname, 'public')));

// ---------- Dateien auflisten und anlegen ----------
app.get('/listfiles', (req, res) =>
  res.json(fs.readdirSync(DATA_DIR).filter((f) => fs.statSync(filePath(f)).isFile())));

app.post('/upload/:name', express.raw({ type: '*/*', limit: '200mb' }), (req, res) => {
  const p = filePath(req.params.name);
  console.log("Starte Dateiupload fuer Datei: " + p);
  fs.writeFileSync(p, req.body);
  // Auf Gültigkeit prüfen, wie beim Editieren, nur bereits beim Hochladen
  fs.chmodSync(p, 0o666);
  res.sendStatus(201);
});

app.post('/rename/:name', (req, res) => {
  const p = filePath(req.params.name);
  const newname = filePath(req.params.newname)
  console.log("Umbenennen der Datei: " + p);
  fs.writeFileSync(p, req.body);
  if (!fs.existsSync(newname) {
	  fs.renameSync(p, newname);
	  console.log("in " + newname + " abgeschlossen");
	  res.sendStatus(201);
  } else {
	  console.log("abgebrochen, da bereits eine Datei unter " + newname + " existiert.");
	  res.status(400).send(`Eine Datei unter Namen ${esc(newname)} existiert bereits.`);
  }
});

app.post('/new/:name', (req, res) => {
  const template = filePath(req.params.name);
  var count = 0;
  console.log("Kopiere Template " + template);
  do {
	  if (fs.existsSync(filePath(req.params.name))) {
		  count++;
	  }
  console.log("als " + newfile + "ins Arbeitsverzeichnis.");
  fs.writeFileSync(p, req.body);
  fs.chmodSync(p, 0o666);
  res.sendStatus(201);
});

app.post('/delete/:name', (req, res) => {
  const fileName = safeName(req.params.name);
  if (!fs.existsSync(filePath(fileName))) return res.sendStatus(404);
  do {
    loop = !recycleFile(filePath(fileName));
  } while (loop);
  res.sendStatus(201);
  
});

app.get('/download/:name', (req, res) => res.download(filePath(req.params.name)));

// ---------- Collabora-Discovery ----------
let discoveryCache = null;
async function getDiscovery() {
  if (discoveryCache) return discoveryCache;
  const xml = await (await fetch(`${COLLABORA_INTERNAL_URL}/hosting/discovery`)).text();
  discoveryCache = [...xml.matchAll(/<action\b([^>]*?)\/?>/g)].map((m) =>
    Object.fromEntries([...m[1].matchAll(/(\w+)="([^"]*)"/g)].map((a) => [a[1], a[2]])));
  return discoveryCache;
}

// ---------- Editor öffnen über den wopiserver ----------
app.get('/edit/:name', async (req, res) => {
  try {
    const name = safeName(req.params.name);
    if (!fs.existsSync(filePath(name))) return res.sendStatus(404);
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
      viewmode: "VIEW_MODE_READ_WRITE",
      username: "user",
      appname: "Collabora",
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

app.listen(PORT, () => console.log(`Website läuft auf Port ${PORT}, falls nicht anderweitig ueberschrieben`));