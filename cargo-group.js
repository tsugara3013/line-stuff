const deliveryLocation = new URL(location.href);
const deliveryCode = deliveryLocation.searchParams.get('delivery');
const deliveryDate = deliveryLocation.searchParams.get('date');

if (deliveryCode && /^\d{4}-\d{2}-\d{2}$/.test(deliveryDate)) {
  const boardPath = deliveryLocation.pathname === '/vehicle/delivery' ? '/vehicle' : '/cargo';
  const boardQuery = new URLSearchParams({ date: deliveryDate });
  let leaving = false;
  function freezeCargoControls(plan) {
    const groupForm = document.querySelector('.cargo-barcode-form');
    const list = document.getElementById('cargo-item-groups');
    const customer = Number(new URL(groupForm?.action || list?.dataset.listUrl || location.href, location.href).searchParams.get('customer'));
    if (plan?.status === 'departs' && plan.detour_arrived_at && !plan.completed_stops?.includes(customer)) return;
    if (plan?.status && plan.status !== 'plan' && document.querySelector('.cargo-add-group, #cargo-group-delete-mode, .cargo-barcode-form:not([hidden])')) {
      leaving = true;
      location.reload();
    }
  }

  function returnToBoard(message) {
    if (leaving) return;
    leaving = true;
    const notice = new URLSearchParams({ planNotice: message });
    location.replace(boardPath + '?' + boardQuery + '#' + notice);
  }

  function watchDelivery() {
    const url = new URL('/ws/cargo/board?' + boardQuery, location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(url);
    socket.addEventListener('message', async event => {
      if (leaving) return;
      const message = JSON.parse(event.data);
      if (message.type === 'cargo.plan.ready') {
        try {
          const response = await fetch('/api' + boardPath + '?' + boardQuery, { cache: 'no-store' });
          if (!response.ok || socket.readyState !== WebSocket.OPEN) return;
          const { deliveries } = await response.json();
          const plan = deliveries.find(item => item.delivery_code === deliveryCode);
          if (plan?.edit_by) {
            returnToBoard(plan.edit_by + ' is editing this plan.');
          } else {
            freezeCargoControls(plan);
          }
        } catch (error) {
          console.error('Could not check the delivery status:', error);
        }
        return;
      }
      if (message.code !== deliveryCode) return;
      if (message.type === 'cargo.plan.updated') {
        if (message.warehouseLoadChanged) {
          leaving = true;
          location.reload();
        } else {
          freezeCargoControls({ status: message.stage });
        }
      }
      if (message.type === 'cargo.plan.locked') {
        returnToBoard(message.editor + ' is editing this plan.');
      } else if (message.type === 'cargo.plan.cancelled' && message.receiving) {
        location.reload();
      } else if (message.type === 'cargo.plan.cancelled') {
        returnToBoard('This plan was cancelled by ' + (message.by || 'another user') + '.');
      }
    });
    socket.addEventListener('close', () => {
      if (!leaving) setTimeout(watchDelivery, 2000);
    });
  }

  watchDelivery();
}

const returnReport = document.querySelector('.cargo-return-forms')?.closest('details');
if (returnReport) {
  const all = returnReport.querySelector('[data-return-all]');
  const groups = [...returnReport.querySelectorAll('input[name="group"]')];
  all?.addEventListener('change', () => groups.forEach(group => { group.checked = all.checked; }));
  returnReport.addEventListener('change', event => {
    if (event.target.name !== 'group') return;
    const count = groups.filter(group => group.checked).length;
    all.checked = count === groups.length;
    all.indeterminate = count > 0 && count < groups.length;
  });
  returnReport.addEventListener('invalid', event => {
    const section = event.target.closest('.cargo-return-choice');
    if (section) section.open = true;
  }, true);
  returnReport.addEventListener('click', event => {
    if (event.target.matches('[data-add-return]')) {
      const section = event.target.closest('details');
      const entries = section.querySelector('[data-return-entries]');
      entries.append(section.querySelector('template').content.cloneNode(true));
      entries.lastElementChild.querySelector('input').focus();
    } else if (event.target.matches('[data-remove-return]')) {
      const entry = event.target.closest('.cargo-return-entry');
      const add = entry.closest('details').querySelector('[data-add-return]');
      entry.remove();
      add.focus();
    }
  });
}

const returnScanners = [...document.querySelectorAll('.cargo-return-scan-mode')];
if (returnScanners.length) {
  let autoReceive = deliveryLocation.searchParams.get('scanMode') !== 'manual';
  let submitting = false;
  let scanTimer;
  const syncScanMode = () => {
    for (const toggle of returnScanners) {
      toggle.textContent = autoReceive ? 'Auto' : 'Manual';
      toggle.setAttribute('aria-pressed', String(autoReceive));
      toggle.form.elements.scanMode.value = autoReceive ? 'auto' : 'manual';
    }
  };
  syncScanMode();
  for (const toggle of returnScanners) {
    const form = toggle.form;
    const input = form.elements.identifier;
    function scheduleReceipt() {
      clearTimeout(scanTimer);
      if (autoReceive && !submitting && input.value.trim()) {
        scanTimer = setTimeout(() => form.requestSubmit(), 180);
      }
    }
    toggle.addEventListener('click', () => {
      autoReceive = !autoReceive;
      syncScanMode();
      scheduleReceipt();
      input.focus();
    });
    input.addEventListener('input', event => {
      if (!event.isComposing) scheduleReceipt();
    });
    input.addEventListener('compositionend', scheduleReceipt);
    input.addEventListener('blur', () => clearTimeout(scanTimer));
    form.addEventListener('submit', event => {
      clearTimeout(scanTimer);
      if (submitting || !input.value.trim()) {
        event.preventDefault();
        return;
      }
      submitting = true;
      form.querySelector('button[type="submit"], button:not([type])').disabled = true;
    });
  }
  window.addEventListener('pageshow', () => {
    submitting = false;
    for (const toggle of returnScanners) {
      toggle.form.querySelector('button[type="submit"], button:not([type])').disabled = false;
    }
    const lastTag = deliveryLocation.searchParams.get('receiveTag');
    returnScanners.find(toggle => toggle.form.elements.tag.value === lastTag)?.form.elements.identifier.focus();
  });
}

const groupForm = document.querySelector('.cargo-add-group');
const groupProgress = document.getElementById('cargo-add-group-progress');
if (groupForm && groupProgress) {
  const button = groupForm.querySelector('button');
  groupForm.addEventListener('submit', event => {
    if (groupProgress.open) {
      event.preventDefault();
      return;
    }
    button.disabled = true;
    groupProgress.showModal();
  });
  groupProgress.addEventListener('cancel', event => event.preventDefault());
  window.addEventListener('pageshow', () => {
    groupProgress.close();
    button.disabled = false;
  });
}

const stageForms = document.querySelectorAll('.vehicle-stage-form');
if (stageForms.length) {
  const dialog = document.getElementById('vehicle-start-confirm');
  const title = dialog.querySelector('h2');
  const description = dialog.querySelector('p');
  const confirm = dialog.querySelector('button[value="start"]');
  const keep = dialog.querySelector('button[value="keep"]');
  let activeForm;

  stageForms.forEach(form => {
    const button = form.querySelector('button');
    const initiallyDisabled = button.disabled;
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (dialog.open || button.disabled) return;
      activeForm = form;
      title.textContent = form.dataset.title;
      description.textContent = form.dataset.description;
      description.hidden = !form.dataset.description;
      dialog.querySelector('.vehicle-course-choices, .vehicle-stage-options, .vehicle-skip-note')?.remove();
      if (form.elements.skipConfirmed) {
        form.elements.skipConfirmed.value = '';
        form.elements.skipNote.value = '';
      }
      const template = form.querySelector('.vehicle-skip-note-template, .vehicle-stage-choice');
      const firstStep = form.querySelector('.vehicle-skip-note-template') || template;
      if (firstStep) description.after(firstStep.content.cloneNode(true));
      confirm.textContent = form.dataset.confirm;
      confirm.disabled = Boolean(!form.elements.skipConfirmed && form.elements.stageChoice && !dialog.querySelector('fieldset:not([disabled]) input[type="radio"]'));
      keep.formNoValidate = true;
      dialog.returnValue = '';
      dialog.showModal();
    });
    window.addEventListener('pageshow', () => { button.disabled = initiallyDisabled; });
  });
  dialog.addEventListener('click', event => {
    const type = event.target.closest('[data-course-type]');
    if (!type) return;
    const choices = type.closest('.vehicle-course-choices');
    choices.querySelectorAll('[data-course-type]').forEach(button => {
      button.setAttribute('aria-pressed', String(button === type));
    });
    choices.querySelectorAll('fieldset').forEach((fieldset, index) => {
      const enabled = index === Number(type.dataset.courseType);
      fieldset.hidden = fieldset.disabled = !enabled;
    });
    confirm.disabled = false;
  });

  dialog.querySelector('form').addEventListener('submit', event => {
    if (event.submitter !== confirm || !activeForm?.elements.skipConfirmed || activeForm.elements.skipConfirmed.value) return;
    event.preventDefault();
    activeForm.elements.skipNote.value = dialog.querySelector('textarea').value;
    activeForm.elements.skipConfirmed.value = '1';
    dialog.querySelector('.vehicle-skip-note').remove();
    description.hidden = true;
    description.after(activeForm.querySelector('.vehicle-stage-choice').content.cloneNode(true));
    const warehouse = dialog.querySelector('legend').textContent === 'Return warehouse';
    title.textContent = warehouse ? 'Choose a return warehouse' : 'Choose the next customer';
    confirm.textContent = warehouse ? 'Confirm return' : 'Confirm next customer';
    confirm.disabled = !dialog.querySelector('input[type="radio"]');
    keep.focus();
  });
  dialog.addEventListener('close', async () => {
    if (dialog.returnValue !== 'start' || !activeForm) return;
    if (activeForm.elements.stageChoice) activeForm.elements.stageChoice.value = dialog.querySelector('input:checked:not(:disabled)').value;
    const note = activeForm.elements.repairNote;
    if (note) note.value = dialog.querySelector('textarea').value;
    const form = activeForm;
    const button = form.querySelector('button');
    button.disabled = true;
    if (!await submitVerifiedForm(form)) button.disabled = false;
  });
}

const groupConfirm = document.getElementById('cargo-group-confirm');
function confirmGroupDelete(message, buttonLabel = 'Delete group') {
  groupConfirm.querySelector('p').textContent = message;
  groupConfirm.querySelector('button[value="delete"]').textContent = buttonLabel;
  groupConfirm.returnValue = 'keep';
  return new Promise(resolve => {
    groupConfirm.addEventListener('close', () => resolve(groupConfirm.returnValue === 'delete'), { once: true });
    groupConfirm.showModal();
  });
}

const groupNotice = document.getElementById('cargo-group-notice');
function showGroupNotice(message) {
  groupNotice.querySelector('h2').textContent = message;
  if (!groupNotice.open) groupNotice.showModal();
}
const deletedNotice = new URLSearchParams(location.hash.slice(1)).get('groupNotice');
if (deletedNotice && groupNotice) {
  history.replaceState(null, '', location.pathname + location.search);
  showGroupNotice(deletedNotice);
}

const itemGroups = document.getElementById('cargo-item-groups');
if (itemGroups) {
  const listUrl = itemGroups.dataset.listUrl;
  const refreshUrl = new URL(listUrl, location.href);
  const focusRoll = deliveryLocation.searchParams.get('focusRoll');
  if (focusRoll) refreshUrl.searchParams.set('focusRoll', focusRoll);
  const socketUrl = new URL(listUrl, location.href);
  socketUrl.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  socketUrl.pathname = socketUrl.pathname.startsWith('/vehicle/') ? '/ws/vehicle/group' : '/ws/cargo/group';
  let refresh;

  function watchGroupList() {
    const socket = new WebSocket(socketUrl);
    socket.addEventListener('message', async event => {
      const { type } = JSON.parse(event.data);
      if (type !== 'cargo.group.ready' && type !== 'cargo.group.list.updated') return;
      refresh?.abort();
      const request = new AbortController();
      refresh = request;
      try {
        const response = await fetch(refreshUrl, { signal: request.signal, cache: 'no-store' });
        if (!response.ok) return;
        const html = new DOMParser().parseFromString(await response.text(), 'text/html');
        const updated = html.getElementById(itemGroups.id);
        if (updated && !request.signal.aborted && itemGroups.innerHTML !== updated.innerHTML) {
          itemGroups.replaceChildren(...updated.childNodes);
        }
      } catch (error) {
        if (!request.signal.aborted) console.error('Could not refresh the item group list:', error);
      }
    });
    socket.addEventListener('close', () => setTimeout(watchGroupList, 3000));
  }

  window.addEventListener('pagehide', () => refresh?.abort());
  watchGroupList();
}

const groupDeleteMode = document.getElementById('cargo-group-delete-mode');
if (groupDeleteMode) {
  const groupList = groupDeleteMode.closest('section');
  let deleting = false;
  groupDeleteMode.addEventListener('click', () => {
    const enabled = groupDeleteMode.getAttribute('aria-pressed') !== 'true';
    groupDeleteMode.setAttribute('aria-pressed', String(enabled));
    groupList.classList.toggle('cargo-group-delete-mode', enabled);
  });
  groupList.addEventListener('click', async event => {
    if (!groupList.classList.contains('cargo-group-delete-mode')) return;
    const link = event.target.closest('.cargo-item-group');
    if (!link) return;
    event.preventDefault();
    const form = link.nextElementSibling;
    if (deleting || !form?.matches('.cargo-group-list-delete')) return;
    deleting = true;
    try {
      const headers = { Accept: 'application/json' };
      const current = await fetch(form.action, { headers, cache: 'no-store' });
      const group = await current.json();
      if (!current.ok) throw new Error(group.error);
      const question = group.editor
        ? group.editor + ' is currently editing this group. Kick them out and delete the group?'
        : 'Delete ' + link.textContent + ' and return its rolls to inventory?';
      if (!await confirmGroupDelete(question, group.editor ? 'Kick out and delete' : 'Delete group')) return;
      if (!form.isConnected) {
        showGroupNotice('The item group list changed. Select the group again.');
        return;
      }
      const body = new URLSearchParams(new FormData(form));
      if (group.editor) {
        body.set('confirmedEditor', group.editor);
        body.set('confirmedLock', group.confirmation);
      }
      const response = await verifiedFetch(form.action, { method: 'POST', headers, body });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      location.assign(result.back);
    } catch (error) {
      showGroupNotice(error.message);
    } finally {
      deleting = false;
    }
  });
  window.addEventListener('pageshow', () => { deleting = false; });
}

const barcodeForm = document.querySelector('.cargo-barcode-form');

if (barcodeForm) {
  const input = barcodeForm.elements.barcode;
  const deleteGroup = document.getElementById('cargo-delete-group');
  const editToken = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte =>
    byte.toString(16).padStart(2, '0')).join('');
  let ownsLock = false;
  let blocked = false;
  let lockTimer;
  let leavingGroup = false;
  let deletingOwnGroup = false;

  function changeLock(action) {
    return fetch(barcodeForm.action, {
      method: 'POST', headers: jsonHeaders, keepalive: action === 'release',
      body: new URLSearchParams({ groupLock: action, editToken })
    });
  }
  setInterval(() => {
    if (ownsLock && !leavingGroup) changeLock('renew').then(response => {
      if (!response.ok) return refreshBarcodes();
    }).catch(() => {});
  }, 25000);
  window.addEventListener('pagehide', () => {
    if (ownsLock) {
      ownsLock = false;
      changeLock('release').catch(() => {});
    }
  });

  deleteGroup?.addEventListener('click', async () => {
    if (!await confirmGroupDelete('Delete this item group and return its rolls to inventory?')) return;
    deleteGroup.disabled = true;
    deletingOwnGroup = true;
    try {
      const response = await verifiedFetch(barcodeForm.action, {
        method: 'POST',
        headers: jsonHeaders,
        body: new URLSearchParams({ deleteGroup: '1', editToken })
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      location.assign(result.back);
    } catch (error) {
      status.textContent = error.message;
      deletingOwnGroup = false;
      deleteGroup.disabled = false;
    }
  });
  const mode = document.getElementById('cargo-barcode-mode');
  const status = document.getElementById('cargo-barcode-status');
  const list = document.getElementById('cargo-group-barcodes');
  const desktopRollMenu = matchMedia('(hover: hover) and (pointer: fine)');
  const displayToggle = document.getElementById('cargo-roll-id-toggle');
  let showRollIds = false;

  function updateRollLabel(button) {
    const { barcode, rollId } = button.dataset;
    button.textContent = showRollIds ? rollId || barcode : barcode || rollId;
  }

  displayToggle.addEventListener('click', () => {
    showRollIds = !showRollIds;
    displayToggle.setAttribute('aria-pressed', String(showRollIds));
    displayToggle.textContent = showRollIds ? 'Show barcodes' : 'Show roll IDs';
    list.querySelectorAll('.cargo-barcode-link').forEach(updateRollLabel);
  });

  list.addEventListener('click', async event => {
    const remove = event.target.closest('.cargo-roll-delete');
    if (remove) {
      if (remove.disabled) return;
      remove.disabled = true;
      status.textContent = '';
      try {
        const response = await verifiedFetch(barcodeForm.action, {
          method: 'POST',
          headers: jsonHeaders,
          body: new URLSearchParams({ deleteRoll: remove.dataset.deleteRoll, editToken })
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Could not delete the roll.');
        if (result.back) {
          location.assign(result.back);
          return;
        }
        await refreshBarcodes();
      } catch (error) {
        status.textContent = error.message;
        remove.disabled = false;
      }
      return;
    }
    const button = event.target.closest('.cargo-barcode-link');
    if (!button || (event.detail > 0 && desktopRollMenu.matches)) return;
    openRollHistory(button.dataset.rollKey, button.textContent);
  });

  list.addEventListener('contextmenu', event => {
    const row = event.target.closest('li');
    const button = row?.querySelector('.cargo-barcode-link');
    if (!button || event.target.closest('.cargo-roll-delete')) return;
    openInventoryRowMenu(event, {
      barcode: button.dataset.barcode,
      roll_id: button.dataset.rollId,
      inventory_row_id: button.dataset.rollKey
    }, false);
  });


  const jsonHeaders = { Accept: 'application/json' };
  let auto = true;
  let busy = false;
  let timer;
  let latestRefresh = 0;

  async function refreshBarcodes() {
    const refresh = ++latestRefresh;
    const response = await fetch(barcodeForm.action, { headers: { ...jsonHeaders, 'X-Group-Edit-Token': editToken }, cache: 'no-store' });
    if (!response.ok) throw new Error('Could not refresh the barcode list.');
    const { rolls, canDeleteGroup, editor, expires, ownsLock: owner } = await response.json();
    if (refresh !== latestRefresh) return;
    if (leavingGroup) return;
    ownsLock = owner;
    blocked = Boolean(editor && !owner);
    input.disabled = mode.disabled = blocked;
    const lockStatus = document.getElementById('cargo-group-lock-status');
    lockStatus.textContent = blocked ? editor + ' is currently editing this group.' : '';
    clearTimeout(lockTimer);
    if (blocked) {
      lockTimer = setTimeout(() => refreshBarcodes().catch(() => {}), Math.max(100, expires - Date.now() + 100));
    }
    if (deleteGroup) deleteGroup.disabled = blocked || !canDeleteGroup;
    list.replaceChildren(...rolls.map(roll => {
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'cargo-barcode-link';
      button.dataset.barcode = roll.barcode;
      button.dataset.rollId = roll.rollId;
      button.dataset.rollKey = roll.id;
      updateRollLabel(button);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'cargo-roll-delete';
      remove.dataset.deleteRoll = roll.id;
      remove.disabled = blocked || !roll.canDelete;
      remove.textContent = '−';
      remove.title = 'Delete roll';
      remove.setAttribute('aria-label', 'Delete roll ' + (roll.rollId || roll.barcode));
      item.append(button, remove);
      return item;
    }));
  }

  async function submitBarcode(droppedRoll) {
    clearTimeout(timer);
    const entered = droppedRoll?.roll_id ?? input.value;
    if (busy || blocked || leavingGroup || !entered.trim()) return;
    busy = true;
    status.textContent = '';
    try {
      const response = await verifiedFetch(barcodeForm.action, {
        method: 'POST',
        headers: jsonHeaders,
        body: new URLSearchParams({ barcode: entered, editToken })
      });
      if (!response.ok) {
        const result = await response.json();
        if (result.duplicateIdentifier) {
          if (!droppedRoll && input.value === entered) input.value = '';
          showGroupNotice(entered.trim() + ' was not unique.');
          await refreshBarcodes();
          return;
        }
        await refreshBarcodes();
        throw new Error(result.error || 'Could not save the barcode.');
      }
      if (!droppedRoll && input.value === entered) input.value = '';
      if (droppedRoll) selectedRolls.deselect(droppedRoll.inventory_row_id);
      await refreshBarcodes();
    } catch (error) {
      if (droppedRoll) showGroupNotice(entered.trim() + ' could not be added. ' + error.message);
      else status.textContent = error.message;
    } finally {
      busy = false;
      if (auto && (droppedRoll || input.value !== entered) && input.value.trim()) scheduleAuto();
    }
  }

  function scheduleAuto() {
    clearTimeout(timer);
    if (auto && input.value.trim()) timer = setTimeout(submitBarcode, 180);
  }

  mode.addEventListener('click', () => {
    auto = !auto;
    mode.textContent = auto ? 'Auto' : 'Manual';
    scheduleAuto();
    input.focus();
  });
  input.addEventListener('input', event => {
    if (!event.isComposing) scheduleAuto();
  });
  input.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    submitBarcode();
  });
  barcodeForm.addEventListener('submit', event => {
    event.preventDefault();
    submitBarcode();
  });

  if (deliveryLocation.pathname === '/cargo/delivery' && !barcodeForm.hidden) {
    const dropArea = barcodeForm.closest('.cargo-delivery-page');
    const isSelectedRoll = event => Array.from(event.dataTransfer?.types || []).includes(selectedRolls.dragType);
    const clearDropHighlight = () => barcodeForm.classList.remove('cargo-roll-drop-ready');
    dropArea.addEventListener('dragover', event => {
      if (!isSelectedRoll(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = blocked || busy || leavingGroup ? 'none' : 'copy';
      barcodeForm.classList.toggle('cargo-roll-drop-ready', event.dataTransfer.dropEffect === 'copy');
    });
    dropArea.addEventListener('dragleave', event => {
      if (!dropArea.contains(event.relatedTarget)) clearDropHighlight();
    });
    document.addEventListener('dragend', clearDropHighlight);
    dropArea.addEventListener('drop', event => {
      if (!isSelectedRoll(event)) return;
      event.preventDefault();
      clearDropHighlight();
      const id = Number(event.dataTransfer.getData(selectedRolls.dragType));
      const row = selectedRolls.rolls.get(id);
      if (!row?.roll_id || leavingGroup) return;
      if (blocked || busy) {
        showGroupNotice(blocked ? 'Another user is editing this group.' : 'Wait for the current scan to finish and try again.');
        return;
      }
      submitBarcode(row);
    });
  }

  const socketUrl = new URL(barcodeForm.action);
  socketUrl.protocol = socketUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  socketUrl.pathname = socketUrl.pathname.startsWith('/vehicle/') ? '/ws/vehicle/group' : '/ws/cargo/group';

  function connect() {
    const socket = new WebSocket(socketUrl);
    socket.addEventListener('message', event => {
      const { type, by } = JSON.parse(event.data);
      if (type === 'cargo.group.deleted') {
        if (deletingOwnGroup) return;
        leavingGroup = true;
        const back = document.querySelector('.cargo-delivery-back').href;
        const notice = new URLSearchParams({ groupNotice: by + ' deleted this group.' });
        location.replace(back + '#' + notice);
        return;
      }
      if (type === 'cargo.group.updated' || type === 'cargo.group.ready') {
        refreshBarcodes().catch(error => { status.textContent = error.message; });
      }
    });
    socket.addEventListener('close', () => setTimeout(connect, 3000));
  }

  connect();
}

document.addEventListener('change', async event => {
  const check = event.target.closest('input[data-instruction-key]');
  if (!check) return;
  const status = check.closest('label').nextElementSibling;
  const checked = check.checked;
  check.disabled = true;
  status.textContent = '';
  try {
    const response = await verifiedFetch(check.dataset.instructionUrl, {
      method: 'POST',
      headers: { Accept: 'application/json' },
      body: new URLSearchParams({ key: check.dataset.instructionKey, checked: checked ? '1' : '0' })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    check.checked = result.checked;
  } catch (error) {
    check.checked = !checked;
    status.textContent = error.message || 'Unable to save this check. Try again.';
  } finally {
    check.disabled = false;
  }
});
