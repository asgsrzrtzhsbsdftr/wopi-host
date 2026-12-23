const $ = (id) => document.getElementById(id);
const say = (msg) => { $('status').textContent = msg; };

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

async function api(url, options) {
  const r = await fetch(url, options);
  if (!r.ok) {
    const err = new Error(((await r.text()) || `HTTP ${r.status}`).trim());
    err.status = r.status;
    throw err;
  }
  return r;
}

// Dateinamen werden nur per textContent bzw. encodeURIComponent eingesetzt, nie als HTML.
function row(name) {
  const enc = encodeURIComponent(name);
  const img = el('img', { src: 'images/delete.png', alt: '' });
  const del = el('button', { type: 'button', className: 'icon', title: 'In den Papierkorb verschieben' }, img);
  del.setAttribute('aria-label', `${name} in den Papierkorb verschieben`);
  img.addEventListener('error', () => { del.textContent = 'Löschen'; });
  del.addEventListener('click', () => remove(name));
  const ren = el('button', { type: 'button', className: 'icon link', textContent: 'Umbenennen' });
  ren.setAttribute('aria-label', `${name} umbenennen`);
  ren.addEventListener('click', () => rename(name));
  return el('tr', {},
    el('td', { className: 'name', textContent: name }),
    el('td', {}, el('a', { href: `/edit/${enc}`, textContent: 'Bearbeiten' })),
    el('td', {}, el('a', { href: `/download/${enc}`, textContent: 'Herunterladen' })),
    el('td', {}, ren),
    el('td', {}, del));
}

async function load() {
  try {
    const files = await (await api('/listfiles')).json();
    $('files').replaceChildren(...files.map(row));
    $('empty').hidden = files.length > 0;
  } catch (e) {
    say(`Die Dateiliste konnte nicht geladen werden: ${e.message}`);
  }
}

async function loadTemplates() {
  let list = [];
  let hint = 'Keine Vorlagen vorhanden';
  try {
    list = await (await api('/templates')).json();
  } catch {
    hint = 'Vorlagen nicht ladbar';
  }
  const options = list.map((t) => el('option', { value: t, textContent: t }));
  $('tpl').replaceChildren(...(options.length ? options : [el('option', { value: '', textContent: hint })]));
  $('tpl').disabled = $('newBtn').disabled = list.length === 0;
}

async function upload() {
  const f = $('up').files[0];
  if (!f) { say('Bitte zuerst eine Datei auswählen.'); return; }
  const url = '/upload/' + encodeURIComponent(f.name);
  const send = (u) => api(u, { method: 'POST', body: f });
  try {
    try {
      await send(url);
    } catch (e) {
      if (e.status !== 409) throw e;
      if (!confirm(`„${f.name}“ existiert bereits. Überschreiben?`)) { say('Hochladen abgebrochen.'); return; }
      await send(url + '?overwrite=1');
    }
    $('up').value = '';
    say(`„${f.name}“ wurde hochgeladen.`);
  } catch (e) {
    say(`Hochladen fehlgeschlagen: ${e.message}`);
  }
  load();
}

async function remove(name) {
  try {
    await api('/delete/' + encodeURIComponent(name), { method: 'POST' });
    say(`„${name}“ liegt jetzt im Papierkorb.`);
  } catch (e) {
    say(`Verschieben in den Papierkorb fehlgeschlagen: ${e.message}`);
  }
  load();
}

async function rename(name) {
  let newName = prompt(`Neuer Name für „${name}“:`, name)?.trim();
  if (!newName || newName === name) return;
  // Ohne Endung eingegeben: bisherige Endung behalten
  const dot = name.lastIndexOf('.');
  if (dot > 0 && !newName.includes('.')) newName += name.slice(dot);
  if (newName === name) return;
  if (/[\/\\]/.test(newName) || newName === '.' || newName === '..') { say('Ungültiger Dateiname.'); return; }
  try {
    await api(`/rename/${encodeURIComponent(name)}/${encodeURIComponent(newName)}`, { method: 'POST' });
    say(`„${name}“ heißt jetzt „${newName}“.`);
  } catch (e) {
    say(`Umbenennen fehlgeschlagen: ${e.message}`);
  }
  load();
}

async function createNew() {
  const template = $('tpl').value;
  if (!template) return;
  try {
    const { name } = await (await api('/new/' + encodeURIComponent(template), { method: 'POST' })).json();
    say(`„${name}“ wurde angelegt.`);
  } catch (e) {
    say(`Anlegen fehlgeschlagen: ${e.message}`);
  }
  load();
}

$('uploadBtn').addEventListener('click', upload);
$('newBtn').addEventListener('click', createNew);
load();
loadTemplates();
