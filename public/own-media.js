'use strict';
(() => {
  const $ = id => document.getElementById(id);
  const MAX_SIDE = 480, MAX_CACHE = 24 * 1024 * 1024, MAX_FILES = 2000;
  const records = new Map(), previews = new Map(), pending = [], visible = new Set();
  let generation = 0, active = 0, bytes = 0, nextId = 0, viewerUrl = null;
  function targetSize(w, h) {
    if (!(w > 0 && h > 0 && Number.isFinite(w) && Number.isFinite(h))) throw Error('Dimensiones inválidas');
    const scale = Math.min(1, MAX_SIDE / Math.max(w, h));
    return [Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale))];
  }
  function waitFor(element, event, action, timeout = 12000) {
    return new Promise((resolve, reject) => {
      let timer;
      const done = (error) => { clearTimeout(timer); element.removeEventListener(event, ok); element.removeEventListener('error', fail); error ? reject(error) : resolve(); };
      const ok = () => done(), fail = () => done(Error('Formato no compatible'));
      element.addEventListener(event, ok, {once:true}); element.addEventListener('error', fail, {once:true});
      timer = setTimeout(() => done(Error('Vista previa no disponible')), timeout);
      try { action(); } catch (error) { done(error); }
    });
  }
  async function makePreview(file) {
    const url = URL.createObjectURL(file), video = file.type.startsWith('video/');
    const media = document.createElement(video ? 'video' : 'img');
    try {
      if (video) {
        media.muted = true; media.playsInline = true; media.preload = 'metadata';
        await waitFor(media, 'loadedmetadata', () => { media.src = url; });
        const time = Number.isFinite(media.duration) && media.duration > 0.2 ? Math.min(1, media.duration / 3) : 0;
        if (time > 0) await waitFor(media, 'seeked', () => { media.currentTime = time; });
        if (media.readyState < 2) await waitFor(media, 'loadeddata', () => {});
      } else await waitFor(media, 'load', () => { media.src = url; });
      const [w,h] = targetSize(video ? media.videoWidth : media.naturalWidth, video ? media.videoHeight : media.naturalHeight);
      const canvas = document.createElement('canvas'); canvas.width = w; canvas.height = h;
      const context = canvas.getContext('2d', {alpha:false}); if (!context) throw Error('Vista previa no disponible');
      context.drawImage(media, 0, 0, w, h);
      return await new Promise((resolve,reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(Error('Vista previa no disponible')), 'image/jpeg', 0.84));
    } finally { if (video) { media.pause(); media.removeAttribute('src'); media.load(); } URL.revokeObjectURL(url); }
  }
  function report() { $('status').textContent = records.size ? records.size + ' archivos seleccionados · ' + active + ' vistas previas en proceso' : 'No hay archivos seleccionados.'; }
  function cachePreview(record, blob) {
    // Keep only bounded local thumbnails; never create a network request.
    if (blob.size > MAX_CACHE) return;
    for (const [id, item] of previews) {
      if (bytes + blob.size <= MAX_CACHE) break;
      if (visible.has(id)) continue;
      URL.revokeObjectURL(item.url); bytes -= item.bytes; previews.delete(id);
      const old = records.get(id); if (old) { old.image?.remove(); old.image = null; old.label.textContent = 'Vista previa'; }
    }
    if (bytes + blob.size > MAX_CACHE) return;
    const url = URL.createObjectURL(blob); previews.set(record.id, {url,bytes:blob.size}); bytes += blob.size;
    const image = document.createElement('img'); image.alt = 'Vista previa de ' + record.file.name; image.decoding = 'async'; image.src = url;
    record.tile.insertBefore(image,record.tile.firstChild); record.image = image; record.label.textContent = '';
  }
  function queue(record) {
    if (!record || record.queued || record.working || record.failed || previews.has(record.id)) return;
    record.queued = true; pending.push(record); pump();
  }
  function pump() {
    // Two bounded local jobs; prefer visible files over old imports.
    while (active < 2 && pending.length) {
      const first = pending.findIndex(r => visible.has(r.id));
      const r = pending.splice(first < 0 ? 0 : first, 1)[0]; r.queued = false;
      if (r.generation !== generation || !records.has(r.id)) continue;
      active++; r.working = true;
      makePreview(r.file).then(blob => {
        if (r.generation === generation && records.has(r.id)) cachePreview(r,blob);
      }, () => { if (r.generation === generation && records.has(r.id)) { r.failed = true; r.label.textContent = 'Abrir original'; } })
      .finally(() => { active--; r.working = false; report(); pump(); });
    }
    report();
  }
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const id = Number(entry.target.dataset.id);
      if (entry.isIntersecting) { visible.add(id); queue(records.get(id)); }
      else visible.delete(id);
    }
  }, {rootMargin:'180px'});
  function closeViewer() {
    const original = $('original'), video = original.querySelector('video');
    if (video) { video.pause(); video.removeAttribute('src'); video.load(); }
    original.replaceChildren();
    if (viewerUrl) URL.revokeObjectURL(viewerUrl); viewerUrl = null;
    if ($('viewer').open) $('viewer').close();
  }
  function openOriginal(record) {
    closeViewer(); viewerUrl = URL.createObjectURL(record.file);
    const media = document.createElement(record.file.type.startsWith('video/') ? 'video' : 'img');
    if (media.tagName === 'VIDEO') { media.controls = true; media.playsInline = true; media.preload = 'metadata'; }
    else media.alt = record.file.name;
    media.src = viewerUrl; $('original').replaceChildren(media); $('filename').textContent = record.file.name; $('viewer').showModal();
  }
  function add(files) {
    for (const file of files) {
      if (records.size >= MAX_FILES) break;
      if (!/^(image|video)\//.test(file.type)) continue;
      const id = ++nextId, tile = document.createElement('button'), label = document.createElement('small');
      tile.type = 'button'; tile.className = 'tile'; tile.dataset.id = String(id); tile.setAttribute('aria-label','Abrir '+file.name);
      label.textContent = 'Vista previa'; tile.append(label);
      if (file.type.startsWith('video/')) { const play = document.createElement('span'); play.className = 'play'; play.textContent = '▶'; tile.append(play); }
      const record = {id,file,tile,label,generation}; records.set(id,record); tile.onclick = () => openOriginal(record);
      $('gallery').append(tile); observer.observe(tile);
    }
    report();
  }
  function clear() {
    generation++; closeViewer(); observer.disconnect(); pending.length = 0; visible.clear();
    for (const item of previews.values()) URL.revokeObjectURL(item.url);
    previews.clear(); records.clear(); bytes = 0; $('gallery').replaceChildren(); report();
  }
  $('files').addEventListener('change', e => { add(e.target.files); e.target.value = ''; });
  $('clear').onclick = clear; $('close').onclick = closeViewer; $('viewer').addEventListener('close', closeViewer);
  window.addEventListener('pagehide',clear,{once:true});
})();