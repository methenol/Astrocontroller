/** The telescope's album (read from its SD card): browse, download into the library, delete to free space (one or many), ask the agent. */
import { $, esc, lightbox, toast, baseName } from './dom.js';
import { api } from './api.js';
import { on } from './bus.js';
import { state, isPanelActive } from './state.js';
import { draft } from './chat.js';

const TYPE_NAMES = { 0: 'all', 1: 'photos', 2: 'videos', 3: 'burst', 4: 'astro', 5: 'panorama' };
let page = 0;
let seq = 0;
/** the items picked for deleting, across pages and filters: path → whether it is a capture session */
const selected = new Map();
/** the server takes this many paths per delete request */
const DELETE_BATCH = 100;

const deviceFile = (p) => `api/device-file?path=${encodeURIComponent(p)}`;

function tile(m) {
  const file = String(m.filePath ?? '');
  const thumb = m.thumbnailPath || file;
  const label = m.astroTargetName || baseName(file);
  const a = m.astroImageDetails;
  const sub = a ? `${a.shotsStacked ?? '?'}×${a.params?.exp ?? '?'}s · ${a.params?.filter ?? ''}` : m.modificationTime ? new Date(m.modificationTime * 1000).toLocaleString() : '';
  const folder = a?.srcDir ? baseName(String(a.srcDir).replace(/\/$/, '')) : '';
  const astro = a || folder ? 1 : 0;
  const on = selected.has(file);
  return `<div class="tile${on ? ' selected' : ''}" data-path="${esc(file)}" data-astro="${astro}"><span class="pick"><input type="checkbox" data-pick="${esc(file)}" ${on ? 'checked' : ''} aria-label="Select ${esc(label)}"><img loading="lazy" src="${esc(deviceFile(thumb))}" data-full="${esc(file)}" alt=""></span><div class="cap"><b title="${esc(label)}">${esc(label)}</b><span class="muted">${esc(sub)}</span><br>
    <button data-dl="${esc(file)}" title="Save this file to this computer or phone">⇩ download</button>
    ${folder ? `<button data-session="${esc(folder)}" title="Copy the whole session (every frame and the stack) into the library">⇩ session</button>` : `<button data-file="${esc(file)}" title="Copy it into the library on the server">⇩ library</button>`}
    <button data-ask="${esc(file)}">ask agent</button>
    <button class="warn" data-del="${esc(file)}" data-astro="${astro}" title="Delete from the telescope's SD card">delete</button></div></div>`;
}

/** Save an album file in the browser: the server streams it from the telescope. */
function download(file) {
  const a = document.createElement('a');
  a.href = `api/device-file/download?path=${encodeURIComponent(file)}`;
  a.download = baseName(file);
  document.body.append(a);
  a.click();
  a.remove();
  toast(`downloading ${baseName(file)}…`);
}

/**
 * `fresh`: read the telescope again rather than the server's copy of the last minute (new captures).
 * `backIfEmpty`: a page a delete emptied steps back to the last one with items.
 */
export async function loadAlbum(fresh = false, backIfEmpty = false) {
  const mine = ++seq;
  const type = $('#sel-album').value;
  $('#album-page').textContent = String(page + 1);
  $('#album-prev').disabled = page === 0;
  // the telescope can take ~10 s to answer; an empty grid reads as broken
  $('#album').innerHTML = '<p class="muted">loading…</p>';
  try {
    const { counts = [], items = [], pageSize } = await api(`album?type=${encodeURIComponent(type)}&page=${page}${fresh ? '&fresh=1' : ''}`);
    if (mine !== seq) return;
    if (backIfEmpty && !items.length && page > 0) {
      page--;
      return loadAlbum(fresh, true);
    }
    $('#album-counts').textContent = counts.filter((c) => c.count).map((c) => `${TYPE_NAMES[c.mediaType] ?? c.mediaType}: ${c.count}`).join(' · ');
    // a page shorter than a full one is the last
    $('#album-next').disabled = !items.length || (Number(pageSize) > 0 && items.length < Number(pageSize));
    $('#album').innerHTML = items.filter((m) => m && m.filePath).map(tile).join('')
      || (page > 0
        ? '<p class="muted">No more items: this is past the end of the album.</p>'
        : '<p class="muted">Nothing captured yet. Take a Photo from the View screen, or ask the agent for a target.</p>');
  } catch (e) {
    if (mine !== seq) return;
    $('#album').innerHTML = `<p class="muted">${state.telescope?.connected ? esc(e.message) : 'the telescope is offline — reconnect it to read the album'}</p>`;
  }
  showSelection();
}

$('#sel-album').onchange = () => {
  page = 0;
  loadAlbum();
};
$('#album-prev').onclick = () => {
  page = Math.max(0, page - 1);
  loadAlbum();
};
$('#album-next').onclick = () => {
  page++;
  loadAlbum();
};

async function transfer(body, done) {
  try {
    await api('transfer', body);
    toast(done);
  } catch (err) {
    toast(err.message, true);
  }
}

/** The selection bar: how many are picked, and whether there is anything to delete. */
function showSelection() {
  const n = selected.size;
  const pageItems = [...$('#album').querySelectorAll('[data-pick]')];
  const onPage = pageItems.filter((c) => c.checked).length;
  $('#album-sel').textContent = !n ? 'none selected' : `${n} selected${n > onPage ? ` (${n - onPage} on other pages)` : ''}`;
  $('#album-del-sel').disabled = n === 0;
  $('#album-del-sel').textContent = n ? `Delete ${n}` : 'Delete selected';
  $('#album-all').disabled = !pageItems.length || onPage === pageItems.length;
  $('#album-none').disabled = n === 0;
}

function pick(path, astro, on) {
  if (on) selected.set(path, astro);
  else selected.delete(path);
  const tile = [...$('#album').querySelectorAll('.tile')].find((t) => t.dataset.path === path);
  if (tile) {
    tile.classList.toggle('selected', on);
    const box = tile.querySelector('[data-pick]');
    if (box) box.checked = on;
  }
}

/** Delete album items from the SD card (the device's own delete: an astro item takes its whole session). */
async function deleteAlbumItems(paths, astroCount) {
  const what = paths.length === 1 ? baseName(paths[0]) : `${paths.length} items`;
  // the device deletes an astro/burst/panorama capture as its whole package (all frames + stack)
  const extra = astroCount
    ? paths.length === 1
      ? '\n\nThis is a capture session: the whole package goes with it — every raw frame and the stack, not just this image. Transfer it to the library first if you want to keep it.'
      : `\n\n${astroCount} of them ${astroCount === 1 ? 'is a capture session' : 'are capture sessions'}: each goes as a whole package — every raw frame and the stack, not just the image shown. Transfer what you want to keep to the library first.`
    : '';
  if (!confirm(`Delete ${what} from the telescope's SD card?${extra}\n\nThis cannot be undone.`)) return;
  const btn = $('#album-del-sel');
  btn.disabled = true;
  let done = 0;
  const failed = [];
  try {
    for (let i = 0; i < paths.length; i += DELETE_BATCH) {
      const batch = paths.slice(i, i + DELETE_BATCH);
      if (paths.length > DELETE_BATCH) $('#album-sel').textContent = `deleting ${i + 1}–${i + batch.length} of ${paths.length}…`;
      const { outcomes = [] } = await api('album/delete', { paths: batch });
      for (const o of outcomes) {
        if (o.deleted) done++;
        else failed.push(o);
      }
      // what the card no longer has leaves the selection; a refusal stays picked to try again
      const refused = new Set(failed.map((o) => o.filePath ?? o.path));
      for (const p of batch) if (!refused.has(p)) selected.delete(p);
    }
    toast(failed.length ? `${done} of ${paths.length} deleted: ${failed[0].note ?? 'the telescope refused'}` : paths.length === 1 ? 'deleted from the card' : `${done} deleted from the card`, failed.length > 0);
  } catch (err) {
    toast(done ? `${done} of ${paths.length} deleted, then: ${err.message}` : err.message, true);
  }
  loadAlbum(true, true);
}

$('#album-all').onclick = () => {
  for (const t of $('#album').querySelectorAll('.tile')) pick(t.dataset.path, t.dataset.astro === '1', true);
  showSelection();
};
$('#album-none').onclick = () => {
  for (const p of [...selected.keys()]) pick(p, false, false);
  showSelection();
};
$('#album-del-sel').onclick = () => {
  const paths = [...selected.keys()];
  if (paths.length) deleteAlbumItems(paths, [...selected.values()].filter(Boolean).length);
};

$('#album').addEventListener('change', (e) => {
  const box = e.target.closest('[data-pick]');
  if (!box) return;
  const tile = box.closest('.tile');
  pick(box.dataset.pick, tile?.dataset.astro === '1', box.checked);
  showSelection();
});

$('#album').addEventListener('click', (e) => {
  if (e.target.closest('[data-pick]')) return;
  const t = e.target.closest('[data-full], [data-dl], [data-session], [data-file], [data-ask], [data-del]');
  if (!t) return;
  if (t.dataset.dl) download(t.dataset.dl);
  else if (t.dataset.full) lightbox(deviceFile(t.dataset.full), t.dataset.full);
  else if (t.dataset.session) transfer({ session: t.dataset.session }, 'transfer queued — see Library tab');
  else if (t.dataset.file) transfer({ paths: [t.dataset.file] }, 'transfer queued');
  else if (t.dataset.ask) draft(`Look at device:${t.dataset.ask} and assess it (focus, tracking, noise, framing). Suggest improvements for next time.`);
  else if (t.dataset.del) deleteAlbumItems([t.dataset.del], t.dataset.astro === '1' ? 1 : 0);
});

on('tab', (name) => {
  if (name === 'album') loadAlbum();
});
// new captures show up while the album is open
on('album-changed', () => {
  if (isPanelActive('album')) loadAlbum(true);
});
