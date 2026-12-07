const selectedRolls = (() => {
  const panel = document.getElementById('selected-roll-panel');
  const header = panel.querySelector('.selected-roll-header');
  const count = document.getElementById('selected-roll-count');
  const toggle = document.getElementById('selected-roll-toggle');
  const content = document.getElementById('selected-roll-content');
  const list = document.getElementById('selected-roll-list');
  const clear = document.getElementById('selected-roll-clear');
  const show = document.getElementById('selected-roll-show');
  const rollIdsToggle = document.getElementById('selected-roll-ids-only');
  const copyAll = document.getElementById('selected-roll-copy');
  const copyStatus = document.getElementById('selected-roll-copy-status');
  let rollIdsOnly = false;
  const onInventory = location.pathname === '/inventory';
  if (onInventory) show.setAttribute('aria-pressed', 'false');
  const key = 'metacargo.selectedRolls.' + panel.dataset.preferenceScope;
  const rolls = new Map();
  const dragType = 'application/x-metacargo-selected-roll';
  const transparentDragImage = new Image(1, 1);
  transparentDragImage.className = 'selected-roll-native-drag-image';
  transparentDragImage.alt = '';
  transparentDragImage.setAttribute('aria-hidden', 'true');
  const transparentPixel = document.createElement('canvas');
  transparentPixel.width = transparentPixel.height = 1;
  transparentDragImage.src = transparentPixel.toDataURL();
  document.body.append(transparentDragImage);
  const desktop = matchMedia('(hover: hover) and (pointer: fine) and (min-width: 501px)');
  const positionKey = key + '.position';
  const visibilityKey = key + '.visible';
  const visibilitySetting = document.getElementById('show-selected-roll-panel');
  let panelEnabled = true;

  function readVisibility() {
    try {
      panelEnabled = localStorage.getItem(visibilityKey) !== 'off';
    } catch {}
    if (visibilitySetting) visibilitySetting.checked = panelEnabled;
  }

  visibilitySetting?.addEventListener('change', () => {
    const status = document.getElementById('selected-roll-preference-status');
    try {
      if (visibilitySetting.checked) localStorage.removeItem(visibilityKey);
      else localStorage.setItem(visibilityKey, 'off');
      readVisibility();
      refresh();
      status.hidden = true;
    } catch {
      visibilitySetting.checked = panelEnabled;
      status.textContent = 'Could not save this preference.';
      status.hidden = false;
    }
  });
  let position;
  try {
    const saved = JSON.parse(sessionStorage.getItem(positionKey));
    if (Number.isFinite(saved?.x) && Number.isFinite(saved?.y)) position = saved;
  } catch {}
  let drag;

  function readSaved() {
    try {
      const saved = JSON.parse(localStorage.getItem(key));
      rolls.clear();
      if (Array.isArray(saved)) {
        for (const row of saved) {
          if (Number.isInteger(row?.inventory_row_id)) rolls.set(row.inventory_row_id, row);
        }
      }
    } catch {
      // Keep the current selection when browser storage is unavailable.
    }
  }

  function positionPanel(x, y) {
    const rect = panel.getBoundingClientRect();
    position = {
      x: Math.max(8, Math.min(x, innerWidth - rect.width - 8)),
      y: Math.max(32, Math.min(y, innerHeight - rect.height - 8))
    };
    panel.style.left = position.x + 'px';
    panel.style.top = position.y + 'px';
  }

  function setRollDragImage(event, label) {
    const { width, left } = label.getBoundingClientRect();
    event.dataTransfer.setDragImage(transparentDragImage, 0, 0);

    const preview = label.cloneNode(true);
    preview.className = 'selected-roll-drag-preview';
    preview.removeAttribute('title');
    preview.draggable = false;
    preview.setAttribute('aria-hidden', 'true');
    preview.style.width = width + 'px';
    document.body.append(preview);
    const offsetX = event.clientX - left;

    function move(pointer) {
      preview.style.left = (pointer.clientX - offsetX) + 'px';
      preview.style.top = (pointer.clientY + 12) + 'px';
    }

    function clearPreview() {
      preview.remove();
      document.removeEventListener('dragover', move);
      document.removeEventListener('drop', clearPreview, true);
      label.removeEventListener('dragend', clearPreview);
      window.removeEventListener('pagehide', clearPreview);
    }

    move(event);
    document.addEventListener('dragover', move);
    document.addEventListener('drop', clearPreview, true);
    label.addEventListener('dragend', clearPreview);
    window.addEventListener('pagehide', clearPreview);
  }

  function refresh() {
    panel.hidden = !panelEnabled || !rolls.size;
    count.textContent = rolls.size.toLocaleString() + (rolls.size === 1 ? ' row is selected' : ' rows are selected');
    list.replaceChildren();
    if (content.hidden || panel.hidden) {
      if (desktop.matches && position && !panel.hidden) positionPanel(position.x, position.y);
      return;
    }
    for (const row of rolls.values()) {
      const item = document.createElement('li');
      item.addEventListener('contextmenu', event => openInventoryRowMenu(event, row, false));
      const label = document.createElement('div');
      label.draggable = desktop.matches && Boolean(row.roll_id);
      if (label.draggable) label.title = 'Drag into a Cargo item group';
      label.addEventListener('dragstart', event => {
        if (!label.draggable || !desktop.matches || !event.dataTransfer) return;
        event.dataTransfer.effectAllowed = 'copy';
        event.dataTransfer.setData(dragType, String(row.inventory_row_id));
        setRollDragImage(event, label);
        closeInventoryRowMenu();
      });
      const barcode = document.createElement('strong');
      barcode.textContent = row.barcode || 'No barcode';
      const rollId = document.createElement('span');
      rollId.className = 'selected-roll-id-text';
      rollId.textContent = 'Roll ID ' + (row.roll_id || '\u2014');
      if (rollIdsOnly) {
        barcode.classList.add('selected-roll-id-text');
        barcode.textContent = row.roll_id || 'No roll ID';
        label.append(barcode);
      } else {
        label.append(barcode, rollId);
      }
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'selected-roll-remove';
      remove.textContent = '\u2212';
      remove.title = 'Deselect roll';
      remove.dataset.rollKey = row.inventory_row_id;
      remove.setAttribute('aria-label', 'Deselect roll ' + (row.roll_id || row.barcode));
      item.append(label, remove);
      list.append(item);
    }
    if (desktop.matches && position) positionPanel(position.x, position.y);
  }

  function save() {
    try {
      if (rolls.size) localStorage.setItem(key, JSON.stringify([...rolls.values()]));
      else localStorage.removeItem(key);
    } catch {
      // The current page can still use the in-memory selection.
    }
    refresh();
  }

  function notify() {
    document.dispatchEvent(new Event('selected-rolls-changed'));
  }

  toggle.addEventListener('click', () => {
    content.hidden = !content.hidden;
    toggle.setAttribute('aria-expanded', String(!content.hidden));
    toggle.setAttribute('aria-label', content.hidden ? 'Show selected rows' : 'Hide selected rows');
    refresh();
  });

  show.addEventListener('click', () => {
    if (onInventory) document.dispatchEvent(new Event('inventory-toggle-selected'));
    else document.getElementById('selected-roll-jump').showModal();
  });

  rollIdsToggle.addEventListener('click', () => {
    rollIdsOnly = !rollIdsOnly;
    rollIdsToggle.setAttribute('aria-pressed', String(rollIdsOnly));
    copyStatus.hidden = true;
    refresh();
  });

  copyAll.addEventListener('click', async () => {
    const field = rollIdsOnly ? 'roll_id' : 'barcode';
    const label = rollIdsOnly ? 'roll ID' : 'barcode';
    const values = [...rolls.values()].map(row => row[field]).filter(Boolean);
    copyStatus.hidden = false;
    if (!values.length) {
      copyStatus.textContent = 'No ' + label + 's to copy.';
      return;
    }
    try {
      await navigator.clipboard.writeText(values.join('\n'));
      copyStatus.textContent = 'Copied ' + values.length + ' ' + label + (values.length === 1 ? '.' : 's.');
    } catch {
      copyStatus.textContent = 'Could not copy to the clipboard.';
    }
  });

  function clearSelection() {
    rolls.clear();
    save();
    notify();
  }

  clear.addEventListener('click', clearSelection);
  document.getElementById('selected-roll-close').addEventListener('click', clearSelection);

  list.addEventListener('click', event => {
    const button = event.target.closest('button[data-roll-key]');
    if (!button) return;
    const index = [...list.children].indexOf(button.closest('li'));
    rolls.delete(Number(button.dataset.rollKey));
    save();
    notify();
    if (rolls.size) (list.children[Math.min(index, rolls.size - 1)]?.querySelector('button') || toggle).focus();
  });

  header.addEventListener('pointerdown', event => {
    if (!desktop.matches || event.pointerType === 'touch' || event.button !== 0 || event.target.closest('button')) return;
    const rect = panel.getBoundingClientRect();
    drag = { id: event.pointerId, x: event.clientX - rect.left, y: event.clientY - rect.top };
    header.setPointerCapture(event.pointerId);
    event.preventDefault();
  });
  header.addEventListener('pointermove', event => {
    if (drag?.id === event.pointerId) positionPanel(event.clientX - drag.x, event.clientY - drag.y);
  });
  header.addEventListener('lostpointercapture', () => {
    drag = undefined;
    if (!position) return;
    try { sessionStorage.setItem(positionKey, JSON.stringify(position)); } catch {}
  });
  window.addEventListener('resize', () => {
    if (desktop.matches && position && !panel.hidden) positionPanel(position.x, position.y);
  });
  window.addEventListener('storage', event => {
    if (event.key === visibilityKey || event.key === null) {
      readVisibility();
      refresh();
    }
    if (event.key !== key && event.key !== null) return;
    readSaved();
    refresh();
    notify();
  });
  window.addEventListener('pageshow', event => {
    if (!event.persisted) return;
    readVisibility();
    readSaved();
    refresh();
    notify();
  });

  document.querySelector('main')?.after(panel);
  readVisibility();
  readSaved();
  refresh();
  function deselect(id) {
    if (!rolls.delete(id)) return;
    save();
    notify();
  }

  desktop.addEventListener('change', refresh);
  return { rolls, save, refresh, dragType, deselect };
})();
