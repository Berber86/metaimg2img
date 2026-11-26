'use strict';
/**
 * app.js — UI-логика MetaImg2Img.
 */
(function () {
  const $ = (id) => document.getElementById(id);

  const slots = {
    source: { file: null, summary: null, url: null },
    target: { file: null, summary: null, url: null },
  };
  let resultUrl = null;

  const els = {
    inputSource: $('inputSource'), inputTarget: $('inputTarget'),
    dropSource: $('dropSource'), dropTarget: $('dropTarget'),
    cardSource: $('cardSource'), cardTarget: $('cardTarget'),
    thumbSource: $('thumbSource'), thumbTarget: $('thumbTarget'),
    nameSource: $('nameSource'), nameTarget: $('nameTarget'),
    subSource: $('subSource'), subTarget: $('subTarget'),
    removeSource: $('removeSource'), removeTarget: $('removeTarget'),
    metaSource: $('metaSource'), metaTarget: $('metaTarget'),
    metaSourceRows: $('metaSourceRows'), metaTargetRows: $('metaTargetRows'),
    metaSourceFields: $('metaSourceFields'), metaTargetFields: $('metaTargetFields'),
    metaSourceCount: $('metaSourceCount'), metaTargetCount: $('metaTargetCount'),
    panelSource: $('panelSource'), panelTarget: $('panelTarget'),
    btnCopy: $('btnCopy'), btnReset: $('btnReset'),
    resultPanel: $('resultPanel'), resultName: $('resultName'),
    btnDownload: $('btnDownload'),
    statCopied: $('statCopied'), statRemoved: $('statRemoved'), statSize: $('statSize'),
    toast: $('toast'),
  };

  // ---------- Вспомогательные функции ----------

  function formatBytes(n) {
    if (n < 1024) return n + ' Б';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' КБ';
    return (n / (1024 * 1024)).toFixed(2) + ' МБ';
  }

  let toastTimer = null;
  function showToast(message) {
    els.toast.textContent = message;
    els.toast.hidden = false;
    requestAnimationFrame(() => els.toast.classList.add('show'));
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      els.toast.classList.remove('show');
      setTimeout(() => { els.toast.hidden = true; }, 250);
    }, 5200);
  }

  function randomSuffix() {
    // случайное число от 1 до 999, с ведущими нулями → 001..999
    const buf = new Uint16Array(1);
    (window.crypto || {}).getRandomValues ? window.crypto.getRandomValues(buf) : (buf[0] = Math.random() * 65536);
    return String((buf[0] % 999) + 1).padStart(3, '0');
  }

  function baseName(filename) {
    const dot = filename.lastIndexOf('.');
    return dot > 0 ? filename.slice(0, dot) : filename;
  }

  // ---------- Приём и разбор файла ----------

  async function isJpeg(file) {
    const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
    return head.length >= 2 && head[0] === 0xFF && head[1] === 0xD8;
  }

  async function acceptFile(role, file) {
    if (!file) return;
    if (!(await isJpeg(file))) {
      showToast(`«${file.name}» не похож на JPEG. Пожалуйста, выберите файл .jpg / .jpeg.`);
      return;
    }
    const slot = slots[role];
    if (slot.url) URL.revokeObjectURL(slot.url);

    let bytes;
    try {
      bytes = new Uint8Array(await file.arrayBuffer());
    } catch (e) {
      showToast('Не удалось прочитать файл.');
      return;
    }

    let summary = null;
    try {
      summary = MetaImg.summarizeJpeg(bytes);
    } catch (e) {
      showToast(e.message || 'Не удалось разобрать JPEG.');
      return;
    }

    slot.file = file;
    slot.summary = summary;
    slot.url = URL.createObjectURL(file);

    if (role === 'source') {
      els.thumbSource.src = slot.url;
      els.nameSource.textContent = file.name;
      els.subSource.textContent = buildSubline(summary, file);
      els.cardSource.hidden = false;
      els.dropSource.hidden = true;
      els.panelSource.classList.add('is-ready');
      renderMeta(els.metaSourceRows, els.metaSourceFields, els.metaSource, els.metaSourceCount, summary);
    } else {
      els.thumbTarget.src = slot.url;
      els.nameTarget.textContent = file.name;
      els.subTarget.textContent = buildSubline(summary, file);
      els.cardTarget.hidden = false;
      els.dropTarget.hidden = true;
      els.panelTarget.classList.add('is-ready');
      renderMeta(els.metaTargetRows, els.metaTargetFields, els.metaTarget, els.metaTargetCount, summary);
    }

    hideResult();
    updateCopyButton();
  }

  function buildSubline(summary, file) {
    const parts = [];
    if (summary.width && summary.height) parts.push(`${summary.width} × ${summary.height} px`);
    parts.push(formatBytes(file.size));
    parts.push(summary.hasMetadata ? `метаданных: ${summary.metadataCount} сегм.` : 'метаданных нет');
    return parts.join('  ·  ');
  }

  function renderMeta(rowsEl, fieldsEl, blockEl, countEl, summary) {
    rowsEl.textContent = '';
    fieldsEl.textContent = '';

    countEl.textContent = summary.metadataCount === 0
      ? 'пусто'
      : `${summary.metadataCount} сегм. · ${formatBytes(summary.rows.reduce((a, r) => a + r.bytes, 0))}`;

    if (!summary.rows.length) {
      const empty = document.createElement('div');
      empty.className = 'meta-empty';
      empty.textContent = 'В файле нет метаданных — только пиксельные данные.';
      rowsEl.appendChild(empty);
    } else {
      for (const row of summary.rows) {
        const div = document.createElement('div');
        div.className = 'meta-row';
        const dot = document.createElement('span');
        dot.className = 'dot dot-' + row.kind;
        const grow = document.createElement('div');
        grow.className = 'grow';
        const label = document.createElement('div');
        label.className = 'meta-label';
        label.textContent = row.label;
        grow.appendChild(label);
        const detailText = row.detail || '';
        if (detailText) {
          const detail = document.createElement('div');
          detail.className = 'meta-detail';
          detail.textContent = detailText;
          grow.appendChild(detail);
        }
        const size = document.createElement('span');
        size.className = 'meta-size';
        size.textContent = formatBytes(row.bytes);
        div.appendChild(dot);
        div.appendChild(grow);
        div.appendChild(size);
        rowsEl.appendChild(div);
      }
    }

    const entries = Object.entries(summary.fields || {});
    for (const [key, value] of entries) {
      const chip = document.createElement('div');
      chip.className = 'field-chip';
      const b = document.createElement('b');
      b.textContent = key;
      const span = document.createElement('span');
      span.textContent = String(value);
      chip.appendChild(b);
      chip.appendChild(span);
      fieldsEl.appendChild(chip);
    }

    blockEl.hidden = false;
  }

  function clearSlot(role) {
    const slot = slots[role];
    if (slot.url) URL.revokeObjectURL(slot.url);
    slot.file = null; slot.summary = null; slot.url = null;

    if (role === 'source') {
      els.inputSource.value = '';
      els.cardSource.hidden = true;
      els.dropSource.hidden = false;
      els.metaSource.hidden = true;
      els.panelSource.classList.remove('is-ready');
      els.thumbSource.removeAttribute('src');
    } else {
      els.inputTarget.value = '';
      els.cardTarget.hidden = true;
      els.dropTarget.hidden = false;
      els.metaTarget.hidden = true;
      els.panelTarget.classList.remove('is-ready');
      els.thumbTarget.removeAttribute('src');
    }
    hideResult();
    updateCopyButton();
  }

  function updateCopyButton() {
    els.btnCopy.disabled = !(slots.source.file && slots.target.file);
  }

  function hideResult() {
    els.resultPanel.hidden = true;
    if (resultUrl) { URL.revokeObjectURL(resultUrl); resultUrl = null; }
  }

  // ---------- Обработка ----------

  async function process() {
    const src = slots.source, tgt = slots.target;
    if (!src.file || !tgt.file) return;

    els.btnCopy.disabled = true;
    try {
      const [srcBytes, tgtBytes] = await Promise.all([
        src.file.arrayBuffer().then(b => new Uint8Array(b)),
        tgt.file.arrayBuffer().then(b => new Uint8Array(b)),
      ]);
      const { bytes, copied, removedFromTarget } = MetaImg.transplantMetadata(srcBytes, tgtBytes);

      const newName = `${baseName(tgt.file.name)}_${randomSuffix()}.jpg`;
      const blob = new Blob([bytes], { type: 'image/jpeg' });
      if (resultUrl) URL.revokeObjectURL(resultUrl);
      resultUrl = URL.createObjectURL(blob);

      els.resultName.textContent = newName;
      els.btnDownload.href = resultUrl;
      els.btnDownload.setAttribute('download', newName);
      els.statCopied.textContent = String(copied.length);
      els.statRemoved.textContent = String(removedFromTarget);
      els.statSize.textContent = formatBytes(bytes.length);
      els.resultPanel.hidden = false;
      els.resultPanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } catch (e) {
      console.error(e);
      showToast('Ошибка: ' + (e && e.message ? e.message : String(e)));
    } finally {
      updateCopyButton();
    }
  }

  function resetAll() {
    clearSlot('source');
    clearSlot('target');
    hideResult();
  }

  // ---------- Привязка событий ----------

  els.inputSource.addEventListener('change', (e) => acceptFile('source', e.target.files && e.target.files[0]));
  els.inputTarget.addEventListener('change', (e) => acceptFile('target', e.target.files && e.target.files[0]));

  function wireDropzone(zone, role) {
    ['dragenter', 'dragover'].forEach((evt) =>
      zone.addEventListener(evt, (e) => { e.preventDefault(); e.stopPropagation(); zone.classList.add('dragover'); })
    );
    ['dragleave', 'dragend', 'drop'].forEach((evt) =>
      zone.addEventListener(evt, (e) => { e.preventDefault(); e.stopPropagation(); zone.classList.remove('dragover'); })
    );
    zone.addEventListener('drop', (e) => {
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) acceptFile(role, file);
    });
    zone.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        (role === 'source' ? els.inputSource : els.inputTarget).click();
      }
    });
  }
  wireDropzone(els.dropSource, 'source');
  wireDropzone(els.dropTarget, 'target');

  // Бросание файла в любое место слева/справа от панели тоже считается
  [els.panelSource, els.panelTarget].forEach((panel, idx) => {
    panel.addEventListener('dragover', (e) => { e.preventDefault(); });
    panel.addEventListener('drop', (e) => {
      e.preventDefault();
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) acceptFile(idx === 0 ? 'source' : 'target', file);
    });
  });

  els.removeSource.addEventListener('click', () => clearSlot('source'));
  els.removeTarget.addEventListener('click', () => clearSlot('target'));
  els.btnCopy.addEventListener('click', process);
  els.btnReset.addEventListener('click', resetAll);
})();
