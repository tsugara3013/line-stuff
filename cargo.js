const boardPath = location.pathname === '/vehicle' ? '/vehicle' : '/cargo';
const dateButton = document.getElementById('cargo-date');
const vehicleTrips = document.getElementById('vehicle-trips');
const completedTrips = document.getElementById('vehicle-completed');
const vehicleStages = { plan: 'Plan', departs: 'Departs', arrived: 'Arrived Waiting', repair: 'Repair', return: 'Return', finish: 'Finish Delivery', cancel: 'Cancel' };
const status = document.getElementById('cargo-status');
const typeFilter = document.getElementById('cargo-type-filter');
let tripFilter = 'all';
let deliveries = [];
let planSocket;
let socketDay;
let editOverlayTimer;
const stages = new Map(Array.from(document.querySelectorAll('[data-stage]'), stage => [stage.dataset.stage, stage]));
const bangkokDate = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Bangkok', year: 'numeric', month: '2-digit', day: '2-digit' });
let request;
function today() {
  const parts = Object.fromEntries(bangkokDate.formatToParts(new Date()).map(({ type, value }) => [type, value]));
  return [parts.year, parts.month, parts.day].join('-');
}
const savedDate = new URLSearchParams(location.search).get('date') || '';
let selectedDate = /^\d{4}-\d{2}-\d{2}$/.test(savedDate) && !savedDate.startsWith('0000-') &&
  new Date(savedDate).toJSON()?.slice(0, 10) === savedDate ? savedDate : today();
const deliveryCalendar = createDateCalendar({
  trigger: dateButton,
  label: 'Delivery date',
  formatValue: value => value.split('-').reverse().join('/'),
  getToday: today,
  allowClear: false,
  onChange(value) {
    selectedDate = value;
    loadCargo();
  }
});

function watchPlanBoard(day) {
  socketDay = day;
  planSocket?.close();
  const url = new URL('/ws/cargo/board', location.href);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('date', day);
  if (vehicleTrips) url.searchParams.set('vehicle', '1');
  const socket = new WebSocket(url);
  planSocket = socket;
  socket.addEventListener('message', event => {
    if (socket !== planSocket) return;
    const message = JSON.parse(event.data);
    if (['cargo.plan.ready', 'cargo.plan.created', 'cargo.plan.updated'].includes(message.type)) {
      loadCargo();
      return;
    }
    if (message.type === 'cargo.plan.cancelled') {
      document.dispatchEvent(new CustomEvent('cargo-plan-cancelled', { detail: message }));
      loadCargo();
      return;
    }
    if (!['cargo.plan.locked', 'cargo.plan.unlocked'].includes(message.type)) return;
    const delivery = deliveries.find(item => item.delivery_code === message.code);
    if (delivery) {
      delivery.edit_by = message.editor;
      delivery.edit_expires_at = message.expires;
      renderCargo();
    }
  });
  socket.addEventListener('close', () => {
    if (socket !== planSocket) return;
    setTimeout(() => {
      if (socket === planSocket && day === selectedDate) watchPlanBoard(day);
    }, 2000);
  });
}

(vehicleTrips || stages.get('plan'))?.addEventListener('click', event => {
  if (!event.target.closest('.cargo-card[aria-disabled=true]')) return;
  event.preventDefault();
  event.stopImmediatePropagation();
}, true);

function updateDrivingTimer(timer) {
  const seconds = Math.max(0, Math.floor((Date.now() - Number(timer.dataset.departedAt)) / 1000));
  const parts = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  timer.textContent = parts.map(part => String(part).padStart(2, '0')).join(':');
  timer.setAttribute('aria-label', timer.dataset.label + ' ' + timer.textContent);
}

let drivingTimerInterval;
function renderDelivery(delivery, day) {
  const card = document.createElement('a');
  const query = new URLSearchParams({ date: day, delivery: delivery.delivery_code });
  card.href = boardPath + '/delivery?' + query;
  card.className = 'cargo-card';
  if (delivery.status === 'repair') card.classList.add('cargo-card-repair');
  const route = document.createElement('span');
  route.className = 'cargo-route';
  const oneWay = delivery.trip_type === 'one-way';
  const pickup = delivery.trip_type === 'pickup';
  const count = delivery.customer_count;
  const destination = oneWay || pickup ? delivery.destination : count + (count === 1 ? ' customer' : ' customers');
  for (const text of pickup ? [destination, 'at', delivery.origin] : [delivery.origin, '\u2192', destination]) {
    const part = document.createElement('span');
    part.textContent = text;
    route.append(part);
  }
  const driver = document.createElement('span');
  driver.className = 'cargo-driver';
  driver.textContent = pickup ? 'Customer pickup' : 'Driver ' + delivery.driver + (oneWay ? '' : ' \u00b7 Round ' + delivery.round_number);
  if (oneWay) {
    const tag = document.createElement('span');
    tag.className = 'cargo-trip-tag';
    tag.textContent = 'One-way';
    card.append(tag);
  }
  card.append(route, driver);
  if (delivery.planned_departure) {
    const departure = document.createElement('span');
    departure.className = 'cargo-trip-tag';
    departure.textContent = 'Planned departure ' + delivery.planned_departure;
    card.append(departure);
  }
  if (delivery.pending_returns > 0) {
    card.classList.add('cargo-card-pending-returns');
    const pending = document.createElement('span');
    pending.className = 'cargo-trip-tag';
    pending.textContent = delivery.pending_returns + (delivery.pending_returns === 1 ? ' pending return' : ' pending returns');
    card.append(pending);
  }
  const timerLabel = { departs: 'Driving', arrived: 'At destination', repair: 'Repairing', return: 'Returning' }[delivery.status];
  const departedAt = Date.parse(delivery.stage_started_at || delivery.departed_at);
  if (timerLabel && Number.isFinite(departedAt)) {
    const timer = document.createElement('span');
    timer.className = 'cargo-driving-timer';
    timer.dataset.departedAt = departedAt;
    timer.dataset.label = timerLabel;
    updateDrivingTimer(timer);
    card.insertBefore(timer, driver);
    drivingTimerInterval ??= setInterval(() => {
      document.querySelectorAll('.cargo-driving-timer').forEach(updateDrivingTimer);
    }, 1000);
  }
  if (delivery.detour_warehouse) {
    const detour = document.createElement('span');
    detour.className = 'cargo-trip-tag';
    detour.textContent = (delivery.detour_arrived_at ? 'At warehouse: ' : 'Warehouse detour: ') + delivery.detour_warehouse;
    card.append(detour);
  }
  if (delivery.status === 'repair' && delivery.repair_note) {
    const note = document.createElement('span');
    note.className = 'cargo-repair-note';
    note.textContent = delivery.repair_note;
    card.append(note);
  }
  if (delivery.status === 'plan' && delivery.edit_by && Date.parse(delivery.edit_expires_at) > Date.now()) {
    const overlay = document.createElement('span');
    overlay.className = 'cargo-edit-overlay';
    overlay.textContent = delivery.edit_by + ' is editing';
    card.setAttribute('aria-disabled', 'true');
    card.append(overlay);
  }
  return card;
}

const bangkokTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Bangkok', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});

function renderCargoTile(card, delivery) {
  const finished = delivery.status === 'finish';
  const finishAt = Date.parse(delivery.stage_started_at);
  const time = finished
    ? (Number.isFinite(finishAt) ? bangkokTime.format(finishAt) : null)
    : delivery.actual_departure;
  const tile = document.createElement('div');
  tile.className = 'cargo-card-tile';
  tile.append(card);
  if (time) {
    const departure = document.createElement('span');
    departure.className = 'cargo-card-departure';
    departure.textContent = (finished ? 'Finish time ' : 'Actual departure ') + time;
    tile.append(departure);
  }
  return tile;
}

function clearCargoCards() {
  clearInterval(drivingTimerInterval);
  drivingTimerInterval = undefined;
  if (vehicleTrips) {
    vehicleTrips.replaceChildren();
    vehicleTrips.hidden = true;
    completedTrips.hidden = true;
    completedTrips.querySelector('.vehicle-trips').replaceChildren();
  }
  for (const stage of stages.values()) {
    stage.replaceChildren();
    stage.hidden = true;
  }
}

function renderCargo() {
  clearTimeout(editOverlayTimer);
  clearCargoCards();
  const expiries = deliveries.filter(item => item.edit_by).map(item => Date.parse(item.edit_expires_at));
  const future = expiries.filter(expiry => expiry > Date.now());
  if (future.length) editOverlayTimer = setTimeout(renderCargo, Math.max(1, Math.min(...future) - Date.now() + 1));
  const visible = deliveries.filter(delivery => tripFilter === 'all' || (delivery.trip_type || 'customer') === tripFilter);
  if (vehicleTrips) {
    const choices = [];
    const completed = [];
    for (const delivery of visible) {
      const card = renderDelivery(delivery, selectedDate);
      const stage = document.createElement('span');
      stage.className = 'source';
      stage.textContent = vehicleStages[delivery.status] || delivery.status;
      card.prepend(stage);
      if (delivery.start_blocked && !card.hasAttribute('aria-disabled')) {
        const overlay = document.createElement('span');
        overlay.className = 'cargo-edit-overlay';
        overlay.textContent = 'Finish your active trip first';
        card.setAttribute('aria-disabled', 'true');
        card.append(overlay);
      }
      const done = ['finish', 'cancel'].includes(delivery.status);
      (done ? completed : choices).push(renderCargoTile(card, delivery));
    }
    vehicleTrips.replaceChildren(...choices);
    vehicleTrips.hidden = !choices.length;
    completedTrips.querySelector('.vehicle-trips').replaceChildren(...completed);
    completedTrips.hidden = !completed.length;
    status.textContent = choices.length > 1 ? 'Choose a trip.' : visible.length ? '' : 'No trips assigned for this date.';
    return;
  }
  for (const delivery of visible) {
    const stage = stages.get(delivery.status);
    if (!stage) continue;
    stage.append(renderCargoTile(renderDelivery(delivery, selectedDate), delivery));
    stage.hidden = false;
  }
  status.textContent = visible.length ? '' : tripFilter === 'all' ? 'No deliveries for this date.' : 'No matching deliveries for this date.';
}

typeFilter?.addEventListener('click', event => {
  const button = event.target.closest('[data-trip-filter]');
  if (!button) return;
  tripFilter = button.dataset.tripFilter;
  for (const choice of typeFilter.querySelectorAll('button')) choice.setAttribute('aria-pressed', String(choice === button));
  if (!request) renderCargo();
});

async function loadCargo() {
  request?.abort();
  deliveries = [];
  clearCargoCards();
  const params = new URLSearchParams({ date: selectedDate });
  history.replaceState(null, '', '?' + params);
  const controller = new AbortController();
  request = controller;
  if (socketDay !== selectedDate) watchPlanBoard(selectedDate);
  status.textContent = 'Loading deliveries\u2026';
  try {
    const response = await fetch('/api' + boardPath + '?' + params, { signal: controller.signal });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Unable to load deliveries.');
    if (controller.signal.aborted) return;
    deliveries = result.deliveries;
    renderCargo();
  } catch (error) {
    if (!controller.signal.aborted) status.textContent = error.message;
  } finally {
    if (request === controller) request = undefined;
  }
}

if (boardPath === '/cargo') {
  const exportMode = document.getElementById('cargo-export-mode');
  const finishStage = stages.get('finish');
  const exportDialog = document.getElementById('cargo-export-dialog');

  function setExportMode(enabled) {
    exportMode.setAttribute('aria-pressed', String(enabled));
    finishStage.classList.toggle('cargo-export-mode', enabled);
  }

  exportMode.addEventListener('click', () => setExportMode(exportMode.getAttribute('aria-pressed') !== 'true'));
  finishStage.addEventListener('click', async event => {
    const card = event.target.closest('.cargo-card');
    if (!card || exportMode.hidden || exportMode.getAttribute('aria-pressed') !== 'true') return;
    event.preventDefault();
    if (card.classList.contains('cargo-card-pending-returns')) {
      showCargoNotice('The receive is not confirm yet');
      return;
    }
    if (exportMode.disabled || exportDialog.open) return;
    exportMode.disabled = true;
    try {
      const body = new URL(card.href).searchParams;
      const result = await verifiedFetch('/api/cargo/export', { method: 'POST', body });
      if (!result.ok) {
        const failure = await result.json();
        if (failure.pendingReturns) {
          showCargoNotice('The receive is not confirm yet');
          return;
        }
        throw new Error(failure.error || 'Could not verify the export.');
      }
      setExportMode(false);
      exportMode.disabled = false;
      exportDialog.showModal();
    } catch (error) {
      status.textContent = error.message;
    } finally {
      exportMode.disabled = false;
    }
  });
  exportDialog.addEventListener('close', () => exportMode.focus());

  const deleteMode = document.getElementById('cargo-delete-mode');
  const editMode = document.getElementById('cargo-edit-mode');
  let openingPlan = false;

  function setEditMode(enabled) {
    if (enabled) setDeleteMode(false);
    editMode.setAttribute('aria-pressed', String(enabled));
    planStage.classList.toggle('cargo-edit-mode', enabled);
  }
  const planStage = stages.get('plan');
  const cancelDialog = document.getElementById('cargo-cancel-dialog');
  const cancelDelivery = document.getElementById('cargo-cancel-delivery');
  let cancelling = false;

  function setDeleteMode(enabled) {
    if (enabled) setEditMode(false);
    deleteMode.setAttribute('aria-pressed', String(enabled));
    planStage.classList.toggle('cargo-delete-mode', enabled);
  }

  editMode.addEventListener('click', () => setEditMode(editMode.getAttribute('aria-pressed') !== 'true'));
  deleteMode.addEventListener('click', () => setDeleteMode(deleteMode.getAttribute('aria-pressed') !== 'true'));
  planStage.addEventListener('click', async event => {
    const card = event.target.closest('.cargo-card');
    if (!card) return;
    if (editMode.getAttribute('aria-pressed') === 'true') {
      event.preventDefault();
      if (openingPlan || createDialog.open) return;
      openingPlan = true;
      editMode.disabled = deleteMode.disabled = true;
      try {
        const query = new URL(card.href).searchParams;
        status.textContent = 'Loading plan...';
        const response = await verifiedFetch('/api/cargo/plan', { method: 'POST', body: query });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Unable to load this plan.');
        if (selectedDate !== query.get('date')) {
          releasePlanLock(query.get('date'), result.plan.delivery_code, result.token);
          return;
        }
        status.textContent = '';
        setEditMode(false);
        openCreateDialog({ ...result.plan, token: result.token }, query.get('date'));
      } catch (error) {
        status.textContent = error.message;
      } finally {
        openingPlan = false;
        editMode.disabled = deleteMode.disabled = false;
      }
      return;
    }
    if (deleteMode.getAttribute('aria-pressed') !== 'true') return;
    event.preventDefault();
    if (cancelling || cancelDialog.open) return;
    cancelDelivery.textContent = card.querySelector('.cargo-driver').textContent;
    cancelDialog.returnValue = '';
    const decision = new Promise(resolve => {
      cancelDialog.addEventListener('close', () => resolve(cancelDialog.returnValue), { once: true });
    });
    cancelDialog.showModal();
    if (await decision !== 'cancel') {
      card.focus();
      return;
    }

    cancelling = true;
    deleteMode.disabled = true;
    try {
      const params = new URL(card.href).searchParams;
      const response = await verifiedFetch('/api/cargo/cancel', { method: 'POST', body: params });
      if (!response.ok) {
        const result = await response.json();
        if (response.status === 409) await loadCargo();
        throw new Error(result.error || 'Unable to cancel the delivery.');
      }
      setDeleteMode(false);
      await loadCargo();
    } catch (error) {
      status.textContent = error.message;
    } finally {
      cancelling = false;
      deleteMode.disabled = false;
      deleteMode.focus();
    }
  });



  const uploadDialog = document.getElementById('cargo-upload-dialog');
  const uploadForm = document.getElementById('cargo-upload-form');
  const uploadStatus = document.getElementById('cargo-upload-status');
  const uploadSubmit = uploadForm.querySelector('[type=submit]');

  document.getElementById('cargo-upload-excel').addEventListener('click', () => {
    uploadForm.reset();
    uploadStatus.textContent = '';
    uploadDialog.showModal();
  });
  document.getElementById('cargo-upload-close').addEventListener('click', () => uploadDialog.close());
  uploadForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (uploadSubmit.disabled) return;
    const file = uploadForm.elements.workbook.files[0];
    if (!file) return;
    uploadSubmit.disabled = true;
    uploadStatus.textContent = 'Uploading workbook…';
    try {
      const query = new URLSearchParams({ filename: file.name });
      const response = await verifiedFetch('/api/cargo/workbooks?' + query, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: file
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Workbook upload failed.');
      uploadForm.reset();
      uploadStatus.textContent = result.filename + ' was saved for later import.';
    } catch (error) {
      uploadStatus.textContent = error.message;
    } finally {
      uploadSubmit.disabled = false;
    }
  });



  const createDialog = document.getElementById('cargo-create-dialog');
  const createForm = document.getElementById('cargo-create-form');
  const createStatus = document.getElementById('cargo-create-status');
  const driverField = createForm.elements.driver;
  let drivers = new Map();
  let lastDefaults = {};
  let driverRequest;

  async function loadDrivers(current = '') {
    driverRequest?.abort();
    const controller = new AbortController();
    driverRequest = controller;
    driverField.disabled = true;
    submitCreate.disabled = true;
    driverField.replaceChildren(driverField.options[0]);
    if (current) {
      driverField.add(new Option(current + ' (current)', current));
      driverField.value = current;
    }
    createStatus.textContent = 'Loading drivers...';
    try {
      const response = await fetch('/api/cargo/drivers', { signal: controller.signal });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not load drivers.');
      if (controller.signal.aborted) return;
      drivers = new Map(result.drivers.map(driver => [driver.username, driver]));
      driverField.replaceChildren(driverField.options[0]);
      for (const username of drivers.keys()) driverField.add(new Option(username, username));
      if (current && !drivers.has(current)) driverField.add(new Option(current + ' (current)', current));
      driverField.value = current;
      createStatus.textContent = drivers.size || current ? '' : 'No accounts have the driver role. Ask an admin to assign it.';
    } catch (error) {
      if (!controller.signal.aborted) createStatus.textContent = error.message;
    } finally {
      if (driverRequest === controller) {
        driverField.disabled = false;
        submitCreate.disabled = editUnavailable;
        driverRequest = undefined;
      }
    }
  }

  driverField.addEventListener('change', () => {
    if (tripType !== 'one-way') return;
    const defaults = drivers.get(driverField.value)?.defaults || {};
    for (const name of ['origin', 'destination', 'vehicle']) {
      const field = createForm.elements[name];
      if (!field.value || field.value === lastDefaults[name]) field.value = defaults[name] ?? '';
    }
    lastDefaults = defaults;
    previewCustomer(createForm.elements.destination);
  });
  const customerFields = document.getElementById('cargo-customer-fields');
  const addCustomer = document.getElementById('cargo-add-customer');
  const cancelCreate = document.getElementById('cargo-create-cancel');
  const transferPreset = document.getElementById('cargo-transfer-preset');
  const customerFormButton = document.getElementById('cargo-customer-form');
  const pickupFormButton = document.getElementById('cargo-pickup-form');
  const roundField = document.getElementById('cargo-round-field');
  const destinationField = document.getElementById('cargo-destination-field');
  const customersField = document.getElementById('cargo-customers-field');
  let tripType = 'one-way';
  const submitCreate = createForm.querySelector('[type=submit]');
  const maxCustomers = 20;
  let createDate;
  let editingPlan;
  let editRenewal;
  let editUnavailable = false;

  function releasePlanLock(date, delivery, token) {
    fetch('/api/cargo/plan/release', { method: 'POST', keepalive: true,
      body: new URLSearchParams({ date, delivery, token })
    }).catch(() => {});
  }

  function closePlanLock() {
    clearInterval(editRenewal);
    if (editingPlan) releasePlanLock(createDate, editingPlan.delivery_code, editingPlan.token);
    editingPlan = null;
  }

  function markEditUnavailable(message, cancelled = false) {
    if (!createDialog.open || editUnavailable) return;
    editUnavailable = true;
    clearInterval(editRenewal);
    submitCreate.disabled = true;
    createStatus.textContent = message;
    if (cancelled) window.alert(message);
  }

  async function renewPlanLock() {
    const plan = editingPlan;
    if (!plan || !createDialog.open || cancelCreate.disabled) return;
    try {
      const body = new URLSearchParams({ date: createDate, delivery: plan.delivery_code, token: plan.token });
      const response = await verifiedFetch('/api/cargo/plan', { method: 'POST', body });
      const result = await response.json();
      if (plan === editingPlan && !response.ok && !cancelCreate.disabled) {
        markEditUnavailable(result.error || 'The edit lock is unavailable. Open the plan again.', result.cancelled);
      }
    } catch {
      // Let the lease expire if the connection stays down. Saving still verifies it.
    }
  }

  document.addEventListener('cargo-plan-cancelled', event => {
    const { code, day, by } = event.detail;
    if (editingPlan?.delivery_code === code && createDate === day) {
      markEditUnavailable((by || 'Another user') + ' already cancelled this plan.', true);
    }
  });
  window.addEventListener('pagehide', () => {
    if (!editingPlan) return;
    closePlanLock();
    if (createDialog.open) createDialog.close();
  });

  const customerLookups = new WeakMap();
  function previewCustomer(input) {
    const preview = input.name === 'destination' ? document.getElementById('cargo-destination-match')
      : input.parentElement.querySelector('.cargo-customer-match');
    const previous = customerLookups.get(input);
    clearTimeout(previous?.timer);
    previous?.controller.abort();
    preview.hidden = true;
    preview.replaceChildren();
    const value = input.value.trim();
    if (input.disabled || !value) return;
    const controller = new AbortController();
    const lookup = { controller, timer: setTimeout(async () => {
      try {
        const query = new URLSearchParams({ value, tripType });
        const response = await fetch('/api/cargo/customer-lookup?' + query, { signal: controller.signal });
        if (!response.ok) return;
        const { customer } = await response.json();
        if (controller.signal.aborted || !input.isConnected || input.value.trim() !== value || !customer) return;
        preview.hidden = false;
        if (customer.ambiguous) {
          preview.textContent = 'More than one customer matches. Enter the customer code.';
          return;
        }
        const title = document.createElement('strong');
        title.textContent = customer.name + (customer.code ? ' (' + customer.code + ')' : '');
        preview.append(title);
        if (customer.remarks.length) {
          const list = document.createElement('ul');
          list.setAttribute('aria-label', 'Usual remarks');
          for (const remark of customer.remarks) {
            const entry = document.createElement('li');
            entry.textContent = remark.note;
            list.append(entry);
          }
          preview.append(list);
        }
      } catch (error) {
        if (error.name !== 'AbortError') console.error('Could not look up the customer:', error);
      }
    }, 200) };
    customerLookups.set(input, lookup);
  }

  createForm.addEventListener('input', event => {
    if (event.target.matches('input[name="customer"], input[name="destination"]')) previewCustomer(event.target);
  });

  function addCustomerField() {
    const field = document.createElement('input');
    field.name = 'customer';
    field.maxLength = 80;
    field.placeholder = 'Name or customer code';
    field.setAttribute('aria-label', 'Customer ' + (customerFields.children.length + 1));
    field.required = customerFields.children.length === 0;
    const row = document.createElement('div');
    const panel = document.getElementById('cargo-customer-instructions').content.cloneNode(true);
    const notes = panel.querySelector('textarea');
    notes.setAttribute('aria-label', 'Instructions for customer ' + (customerFields.children.length + 1));
    const preview = document.createElement('div');
    preview.className = 'cargo-customer-match';
    preview.hidden = true;
    preview.setAttribute('aria-live', 'polite');
    row.append(field, preview, panel);
    customerFields.append(row);
    addCustomer.disabled = customerFields.children.length >= maxCustomers;
    return field;
  }

  function showCreateForm(type) {
    tripType = type;
    const oneWay = type === 'one-way';
    const pickup = type === 'pickup';
    const singleStop = oneWay || pickup;
    createForm.reset();
    createForm.querySelectorAll('.add-panel[open]').forEach(panel => { panel.open = false; });
    document.getElementById('cargo-origin-label').textContent = pickup ? 'Warehouse' : 'From';
    document.getElementById('cargo-destination-label').textContent = pickup ? 'Customer' : 'Destination';
    for (const name of ['driver', 'vehicle', 'plannedDeparture', 'instructions']) {
      const field = createForm.elements[name];
      const container = field.closest('.add-panel') || field.closest('label');
      container.hidden = pickup;
      field.disabled = pickup;
    }
    if (pickup) {
      driverRequest?.abort();
      driverRequest = undefined;
      submitCreate.disabled = false;
    }
    lastDefaults = {};
    customerFields.replaceChildren();
    roundField.hidden = singleStop;
    createForm.elements.round.disabled = singleStop;
    destinationField.hidden = !singleStop;
    document.getElementById('cargo-destination-instructions').hidden = !oneWay;
    createForm.elements.destinationInstruction.disabled = !oneWay;
    createForm.elements.destination.disabled = !singleStop;
    previewCustomer(createForm.elements.destination);
    customersField.hidden = singleStop;
    customersField.disabled = singleStop;
    if (!singleStop) addCustomerField();
    transferPreset.setAttribute('aria-pressed', String(oneWay));
    customerFormButton.setAttribute('aria-pressed', String(!singleStop));
    pickupFormButton.setAttribute('aria-pressed', String(pickup));
    createStatus.textContent = '';
  }
  function changePreset(type) {
    const wasPickup = tripType === 'pickup';
    showCreateForm(type);
    if (wasPickup && type !== 'pickup') loadDrivers();
  }
  transferPreset.addEventListener('click', () => changePreset('one-way'));
  customerFormButton.addEventListener('click', () => changePreset('customer'));
  pickupFormButton.addEventListener('click', () => changePreset('pickup'));


  addCustomer.addEventListener('click', () => addCustomerField().focus());

  function openCreateDialog(plan = null, day = selectedDate) {
    if (createDialog.open) return;
    editingPlan = plan;
    editUnavailable = false;
    createDate = day;
    showCreateForm(plan?.trip_type || tripType);
    document.getElementById('cargo-create-title').textContent = plan ? 'Edit delivery' : 'Create delivery';
    submitCreate.textContent = plan ? 'Save changes' : 'Create delivery';
    transferPreset.disabled = customerFormButton.disabled = pickupFormButton.disabled = Boolean(plan);
    document.getElementById('cargo-create-date').textContent = day.split('-').reverse().join('/');
    if (plan) {
      createForm.elements.origin.value = plan.origin;
      createForm.elements.instructions.value = plan.instructions || '';
      createForm.elements.vehicle.value = plan.vehicle_type || '';
      createForm.elements.plannedDeparture.value = plan.planned_departure || '';
      if (tripType === 'one-way' || tripType === 'pickup') {
        createForm.elements.destination.value = plan.stop_codes?.[0] || plan.stops[0] || '';
        previewCustomer(createForm.elements.destination);
        createForm.elements.destinationInstruction.value = plan.stop_instructions?.[0] || '';
      } else {
        createForm.elements.round.value = plan.round_number;
        customerFields.replaceChildren();
        const names = plan.stops.length ? plan.stops : [''];
        names.forEach((name, index) => {
          const field = addCustomerField();
          field.value = plan.stop_codes?.[index] || name;
          previewCustomer(field);
          field.parentElement.querySelector('textarea').value = plan.stop_instructions?.[index] || '';
        });
      }
    }
    createDialog.showModal();
    if (tripType !== 'pickup') loadDrivers(plan?.driver || '');
    if (plan) editRenewal = setInterval(renewPlanLock, 25000);
  }
  document.getElementById('cargo-create').addEventListener('click', () => {
    if (!openingPlan) openCreateDialog();
  });
  createDialog.addEventListener('close', () => {
    if (!createDialog.open) {
      driverRequest?.abort();
      closePlanLock();
    }
  });
  cancelCreate.addEventListener('click', () => createDialog.close());
  createDialog.addEventListener('cancel', event => {
    if (cancelCreate.disabled) event.preventDefault();
  });

  createForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (submitCreate.disabled || (tripType !== 'pickup' && (driverField.disabled || (!drivers.has(driverField.value) && driverField.value !== editingPlan?.driver)))) return;
    const body = new URLSearchParams(new FormData(createForm));
    body.set('date', createDate);
    body.set('tripType', tripType);
    if (editingPlan) {
      body.set('delivery', editingPlan.delivery_code);
      body.set('token', editingPlan.token);
    }
    submitCreate.disabled = true;
    cancelCreate.disabled = true;
    transferPreset.disabled = customerFormButton.disabled = pickupFormButton.disabled = true;
    createStatus.textContent = 'Saving delivery\u2026';
    try {
      const response = await verifiedFetch(editingPlan ? '/api/cargo/edit' : '/api/cargo', { method: 'POST', body });
      const result = await response.json();
      if (!response.ok) {
        if (result.cancelled) {
          markEditUnavailable(result.error, true);
          return;
        }
        throw new Error(result.error || 'Unable to save the delivery.');
      }
      createDialog.close();
      if (tripFilter !== 'all' && tripFilter !== tripType) {
        typeFilter.querySelector('[data-trip-filter="' + tripType + '"]').click();
      }
      await loadCargo();
      const plan = stages.get('plan');
      const card = Array.from(plan.querySelectorAll('.cargo-card')).find(item =>
        new URL(item.href).searchParams.get('delivery') === result.deliveryCode);
      card?.focus();
    } catch (error) {
      createStatus.textContent = error.message;
    } finally {
      submitCreate.disabled = editUnavailable;
      cancelCreate.disabled = false;
      transferPreset.disabled = customerFormButton.disabled = pickupFormButton.disabled = Boolean(editingPlan);
    }
  });
}

function showCargoNotice(message) {
  const dialog = document.createElement('dialog');
  dialog.className = 'cargo-note cargo-create-dialog cargo-plan-notice';
  dialog.setAttribute('aria-labelledby', 'cargo-plan-notice-message');
  dialog.innerHTML = '<h2 id="cargo-plan-notice-message"></h2><form method="dialog"><button autofocus>OK</button></form>';
  dialog.querySelector('h2').textContent = message;
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
}
const planNotice = new URLSearchParams(location.hash.slice(1)).get('planNotice');
if (planNotice) showCargoNotice(planNotice);
deliveryCalendar.setValue(selectedDate);
loadCargo();
