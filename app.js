const columns = [
  ['day', 'Day'], ['film_type', 'Film Type'], ['brand', 'Brand'], ['grade', 'Grade'],
  ['width', 'Width', 'mm'], ['thickness', 'Thickness', 'µm'], ['length', 'Length', 'm'],
  ['barcode', 'Barcode'], ['roll_id', 'Roll ID'], ['inventory', 'Inventory'], ['destination', 'Destination']
];

const get = id => document.getElementById(id);
const refreshButton = get('refresh-inventory');
const importButton = get('import-inventory');
const importDialog = get('inventory-import-dialog');
const importFile = get('inventory-import-file');
const importStatus = get('inventory-import-status');

importButton.addEventListener('click', () => importDialog.showModal());
importFile.addEventListener('change', () => {
  const file = importFile.files[0];
  importStatus.hidden = !file;
  if (file) {
    importStatus.textContent = /\.xlsx?$/i.test(file.name)
      ? file.name + ' selected.'
      : 'Choose an .xls or .xlsx file.';
  }
});
importDialog.addEventListener('close', () => {
  importFile.value = '';
  importStatus.hidden = true;
});

const refreshStatus = get('refresh-status');
const progress = get('inventory-progress');
let refreshing = false;

const scheduledStockStatus = get('scheduled-stock-status');
let scheduledStockUpdating = false;
let previewTimer;

function renderScheduledStockStatus() {
  scheduledStockStatus.textContent = scheduledStockUpdating || previewTimer !== undefined
    ? 'Scheduled stock update in progress' : '';
}

window.previewStockUpdate = function (seconds = 10) {
  clearTimeout(previewTimer);
  const duration = Number.isFinite(seconds) ? Math.min(Math.max(seconds, 0), 60) : 10;
  previewTimer = duration > 0 ? setTimeout(() => {
    previewTimer = undefined;
    renderScheduledStockStatus();
  }, duration * 1000) : undefined;
  renderScheduledStockStatus();
};

function watchScheduledStockUpdate() {
  const url = new URL('/ws/inventory', location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(url);
  socket.addEventListener('message', event => {
    const { type, updating } = JSON.parse(event.data);
    if (type === 'inventory.ready' || type === 'inventory.stock-update') {
      scheduledStockUpdating = updating === true;
      renderScheduledStockStatus();
    }
  });
  socket.addEventListener('close', () => {
    scheduledStockUpdating = false;
    renderScheduledStockStatus();
    setTimeout(watchScheduledStockUpdate, 3000);
  });
}

watchScheduledStockUpdate();

progress.addEventListener('cancel', event => event.preventDefault());

function blockSearchAction(event) {
  if (!progress.classList.contains('inventory-search-progress') || event.key === 'Tab') return;
  event.preventDefault();
  event.stopImmediatePropagation();
}

for (const type of ['keydown', 'beforeinput', 'pointerdown', 'click']) {
  document.addEventListener(type, blockSearchAction, true);
}

function lockSearchInputs(locked) {
  for (const input of inputs.values()) {
    if (input.type === 'search') input.readOnly = locked;
  }
}

function showInventoryProgress(title, detail, allowTabs = false) {
  get('inventory-progress-title').textContent = title;
  get('inventory-progress-detail').textContent = detail;
  if (progress.open) return;
  if (allowTabs) {
    progress.classList.add('inventory-search-progress');
    lockSearchInputs(true);
    progress.setAttribute('open', '');
  } else {
    progress.showModal();
  }
}

async function finishInventoryProgress(minimumDisplay) {
  const painted = new Promise(resolve => {
    // Hidden or throttled tabs may skip animation frames.
    const fallback = setTimeout(resolve, 250);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      clearTimeout(fallback);
      resolve();
    }));
  });
  await Promise.all([painted, minimumDisplay]);
  if (progress.classList.contains('inventory-search-progress')) {
    progress.removeAttribute('open');
    progress.classList.remove('inventory-search-progress');
    lockSearchInputs(false);
  } else {
    progress.close();
  }
}


refreshButton.addEventListener('click', async () => {
  if (refreshing) return;
  refreshing = true;
  clearTimeout(timer);
  showInventoryProgress('Updating inventory', 'Checking for new stock. This may take a few minutes.');
  refreshButton.disabled = true;
  refreshButton.textContent = 'Updating...';
  refreshStatus.hidden = true;
  try {
    let response = await verifiedFetch('/api/inventory/refresh', { method: 'POST' });
    let result = await response.json();
    while (response.status === 202) {
      await new Promise(resolve => setTimeout(resolve, 2000));
      response = await fetch('/api/inventory/refresh?id=' + encodeURIComponent(result.id));
      result = await response.json();
    }
    if (!response.ok) throw new Error(result.error || 'Stock import failed.');
    showInventoryProgress('Loading inventory', 'Getting the latest results.');
    await load();
    if (Number.isInteger(result.inserted)) {
      refreshStatus.textContent = result.inserted === 0 ? 'No new rolls' :
        result.inserted.toLocaleString() + (result.inserted === 1 ? ' roll imported' : ' rolls imported');
      refreshStatus.hidden = false;
    }
  } catch (error) {
    refreshStatus.textContent = error.message;
    refreshStatus.hidden = false;
  } finally {
    refreshButton.textContent = 'Update';
    refreshButton.disabled = false;
    await finishInventoryProgress();
    refreshing = false;
  }
});

const filters = get('filters');
const mobileFilters = get('mobile-filters');
mobileFilters.addEventListener('click', () => {
  const expanded = filters.classList.toggle('mobile-expanded');
  mobileFilters.setAttribute('aria-expanded', String(expanded));
});
const headings = get('headings');
const body = get('rows');
const masthead = document.querySelector('.masthead');
const table = body.closest('table');
const tableRegion = table.parentElement;
new ResizeObserver(() => {
  tableRegion.style.setProperty('--masthead-height', masthead.getBoundingClientRect().height + 'px');
}).observe(masthead);

const selected = selectedRolls.rolls;
let showingSelected = new URLSearchParams(location.search).get('selected') === '1' && selected.size > 0;
const showSelectedButton = get('selected-roll-show');

const inputs = new Map();
let rows = [];
let total = 0;
let page = 1;
let pageSize = 50;
let request;
let timer;
let loading = true;
let previewAllowed = true;
const previewRowsByMode = new Map();
let showingPreview = false;

const dayInput = document.createElement('input');
dayInput.type = 'hidden';
const dayButton = document.createElement('button');
dayButton.type = 'button';
const clearDayButton = document.createElement('button');
clearDayButton.type = 'button';
clearDayButton.className = 'inventory-clear-day';
clearDayButton.textContent = '\u00d7';
clearDayButton.setAttribute('aria-label', 'Clear selected date');
clearDayButton.title = 'Clear selected date';
clearDayButton.hidden = true;

function updateDayFilter(value) {
  dayInput.value = value;
  clearDayButton.hidden = !value;
}

function clearDayFilter() {
  dayCalendar.setValue('');
  updateDayFilter('');
}
const dayCalendar = createDateCalendar({
  trigger: dayButton,
  label: 'Filter by day',
  onChange(value) {
    updateDayFilter(value);
    scheduleSearch();
  },
  getInitialDay: () => rows[0]?.day
});
clearDayButton.addEventListener('click', () => {
  clearDayFilter();
  dayButton.focus();
  scheduleSearch();
});
const columnPicker = get('column-picker');
const columnButton = get('show-columns');
const groupButton = get('group-inventory');
let grouped = matchMedia('(max-width: 500px)').matches;
const resetColumns = get('reset-columns');
const columnGroup = get('inventory-columns');
const columnPreferenceKey = 'metacargo.inventoryColumns.' + document.querySelector('.hotbar').dataset.preferenceScope;
let defaultHiddenColumns = new Set(['destination']);
try {
  const saved = JSON.parse(localStorage.getItem(columnPreferenceKey));
  if (Array.isArray(saved)) {
    const knownHiddenColumns = new Set(columns.filter(([key]) => saved.includes(key)).map(([key]) => key));
    if (knownHiddenColumns.size < columns.length) defaultHiddenColumns = knownHiddenColumns;
  }
} catch {
  // Use the built-in layout when browser storage is unavailable.
}
const hiddenColumns = new Set(defaultHiddenColumns);
const columnControls = new Map();
const columnWeights = { day: 1.35, barcode: 2.8, roll_id: 1.8, inventory: 1.15 };
let visibleColumns = columns;

attachPopup(columnPicker, columnButton);

function sizeInventoryColumns() {
  const selection = columnGroup.firstElementChild;
  const available = tableRegion.clientWidth - selection.offsetWidth;
  const totalWeight = visibleColumns.reduce((sum, [key]) => sum + (columnWeights[key] ?? 1), 0);
  visibleColumns.forEach(([key], index) => {
    const share = (columnWeights[key] ?? 1) / totalWeight;
    columnGroup.children[index + 1].style.width = Math.floor(available * share) + 'px';
  });
}

function groupingKeys() {
  return visibleColumns.map(([key]) => key).filter(key => key !== 'day' && key !== 'roll_id');
}

function updateVisibleColumns(regroup = true) {
  const destinationVisibilityChanged = visibleColumns.some(([key]) => key === 'destination') === hiddenColumns.has('destination');
  visibleColumns = columns.filter(([key]) => !hiddenColumns.has(key));
  const selection = document.createElement('col');
  selection.className = 'selection-column';
  columnGroup.replaceChildren(selection);
  for (const column of visibleColumns) {
    columnGroup.append(document.createElement('col'));
  }
  for (const [key, { button, cell, heading }] of columnControls) {
    const hidden = hiddenColumns.has(key);
    cell.hidden = hidden;
    heading.hidden = hidden;
    button.setAttribute('aria-pressed', String(!hidden));
    button.disabled = !hidden && visibleColumns.length === 1;
  }
  get('toolbar-cell').colSpan = visibleColumns.length + 1;
  resetColumns.disabled = hiddenColumns.size === defaultHiddenColumns.size &&
    [...hiddenColumns].every(key => defaultHiddenColumns.has(key));
  sizeInventoryColumns();
  if (regroup && (grouped || destinationVisibilityChanged)) {
    clearTimeout(timer);
    page = 1;
    load();
  } else {
    renderRows();
  }
}

resetColumns.onclick = () => {
  hiddenColumns.clear();
  for (const key of defaultHiddenColumns) hiddenColumns.add(key);
  updateVisibleColumns();
  columnButton.focus();
};


filters.insertCell();
const selectionHeading = document.createElement('th');
selectionHeading.scope = 'col';
const selectAll = document.createElement('input');
selectAll.type = 'checkbox';
selectAll.setAttribute('aria-label', 'Select all rolls on this page');
selectionHeading.dataset.label = 'Select page';
selectionHeading.append(selectAll);
headings.append(selectionHeading);

for (const [key, label, unit] of columns) {
  const cell = filters.insertCell();
  cell.className = key;
  cell.dataset.label = label;
  if (key === 'day') {
    const dayControls = document.createElement('div');
    dayControls.className = 'inventory-day-controls';
    dayControls.append(dayButton, clearDayButton);
    cell.append(dayControls);
    inputs.set(key, dayInput);
  } else {
    const input = document.createElement('input');
    input.type = 'search';
    input.setAttribute('aria-label', 'Filter by ' + label);
    input.placeholder = 'Search';
    input.maxLength = 120;
    input.addEventListener('input', scheduleSearch);
    cell.append(input);
    inputs.set(key, input);
  }
  const heading = document.createElement('th');
  heading.scope = 'col';
  heading.className = key;
  heading.textContent = label;
  if (unit) {
    const suffix = document.createElement('small');
    suffix.textContent = ' ' + unit;
    heading.append(suffix);
  }
  headings.append(heading);

  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  button.onclick = () => {
    if (!hiddenColumns.delete(key)) hiddenColumns.add(key);
    updateVisibleColumns();
  };
  columnPicker.append(button);
  columnControls.set(key, { button, cell, heading });
}

const saveColumnDefaults = document.createElement('button');
saveColumnDefaults.type = 'button';
saveColumnDefaults.className = 'column-picker-save';
saveColumnDefaults.textContent = 'Save as default';
const columnSaveStatus = document.createElement('span');
columnSaveStatus.className = 'column-picker-status';
columnSaveStatus.setAttribute('role', 'status');
columnSaveStatus.hidden = true;
saveColumnDefaults.addEventListener('click', () => {
  try {
    localStorage.setItem(columnPreferenceKey, JSON.stringify([...hiddenColumns]));
    defaultHiddenColumns = new Set(hiddenColumns);
    resetColumns.disabled = true;
    columnSaveStatus.textContent = 'Default columns saved.';
  } catch {
    columnSaveStatus.textContent = 'Could not save default columns.';
  }
  columnSaveStatus.hidden = false;
});
columnButton.addEventListener('click', () => { columnSaveStatus.hidden = true; });
columnPicker.append(saveColumnDefaults, columnSaveStatus);

function displayedInventoryRows() {
  return showingSelected ? [...selected.values()] : rows;
}

function updateControls(message) {
  const displayed = displayedInventoryRows();
  const groupedView = grouped && !showingSelected;
  showSelectedButton.setAttribute('aria-pressed', String(showingSelected));
  showSelectedButton.textContent = showingSelected ? 'Show all results' : 'Show selected';
  const visibleSelected = groupedView ? 0 : displayed.filter(row => selected.has(row.inventory_row_id)).length;
  selectAll.hidden = groupedView;
  selectAll.disabled = groupedView || loading || !displayed.length;
  selectAll.checked = displayed.length > 0 && visibleSelected === displayed.length;
  selectAll.indeterminate = visibleSelected > 0 && visibleSelected < displayed.length;
  get('summary').textContent = showingSelected ? selected.size.toLocaleString() + ' selected' : message || (showingPreview ? 'Inventory preview' : total.toLocaleString() + (grouped ? ' groups' : ' rolls'));
  get('range').textContent = !showingSelected && !showingPreview && rows.length
    ? ((page - 1) * pageSize + 1) + '–' + ((page - 1) * pageSize + rows.length) + ' of ' + total.toLocaleString()
    : '';
  get('page-size').disabled = showingSelected;
  get('previous').disabled = showingSelected || loading || page <= 1;
  get('next').disabled = showingSelected || loading || page * pageSize >= total;
}

function render(message) {
  renderRows(message ?? 'No rolls match your filters.');
  updateControls(message);
}

document.addEventListener('inventory-delivery-jump', () => {
    history.replaceState({ ...history.state, inventoryReturn: {
      filters: Object.fromEntries(Array.from(inputs, ([key, input]) => [key, input.value])),
      grouped, hiddenColumns: [...hiddenColumns], page, pageSize: get('page-size').value, previewAllowed
    } }, '');
});

updateVisibleColumns(false);
new ResizeObserver(sizeInventoryColumns).observe(tableRegion);

function renderRows(message = body.querySelector('.empty')?.textContent) {
  closeInventoryRowMenu();
  body.replaceChildren();
  const displayed = displayedInventoryRows();
  const groupedView = grouped && !showingSelected;
  if (!displayed.length) {
    const empty = body.insertRow().insertCell();
    empty.colSpan = visibleColumns.length + 1;
    empty.className = 'empty';
    empty.textContent = message || 'No rolls match your filters.';
  }
  for (const row of displayed) {
    const tr = body.insertRow();
    tr.addEventListener('contextmenu', event => {
      if (!loading) openInventoryRowMenu(event, row, groupedView);
    });
    const selectionCell = tr.insertCell();
    selectionCell.dataset.label = 'Select roll';
    if (!groupedView) {
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = selected.has(row.inventory_row_id);
      checkbox.setAttribute('aria-label', 'Select roll ' + row.roll_id);
      checkbox.onchange = () => {
        if (checkbox.checked) selected.set(row.inventory_row_id, row);
        else selected.delete(row.inventory_row_id);
        selectedRolls.save();
        if (showingSelected) refreshSelectedView();
        else updateControls();
      };
      selectionCell.append(checkbox);
    }
    for (const [key] of visibleColumns) {
      const cell = tr.insertCell();
      const value = groupedView && key === 'roll_id' ? row.amount : row[key];
      cell.textContent = value == null || value === '' ? '-' : value;
      if (value != null && value !== '') cell.title = String(value);
      cell.className = key;
      cell.dataset.label = columnControls.get(key).button.textContent;
    }
  }
}

function replaceResults(nextRows, message) {
  if (nextRows.length < rows.length) {
    const distance = table.getBoundingClientRect().top - masthead.getBoundingClientRect().bottom;
    if (distance < 0) window.scrollBy({ top: distance, behavior: 'instant' });
  }
  rows = nextRows;
  if (!grouped) {
    for (const row of rows) {
      if (selected.has(row.inventory_row_id)) selected.set(row.inventory_row_id, row);
    }
  }
  selectedRolls.refresh();
  render(message);
}

async function load() {
  request?.abort();
  if (showingSelected) {
    loading = false;
    render();
    return;
  }
  const controller = new AbortController();
  request = controller;
  const query = new URLSearchParams();
  const unassignedOnly = hiddenColumns.has('destination');
  for (const [key, input] of inputs) {
    if ((!grouped || key !== 'roll_id') && (!unassignedOnly || key !== 'destination') && input.value.trim()) {
      query.set(key, input.value.trim());
    }
  }
  if (query.size) previewAllowed = false;
  showingPreview = !query.size && previewAllowed;
  const groupBy = groupingKeys().join(',');
  const previewKey = (grouped ? 'groups:' + groupBy : 'rolls') + (unassignedOnly ? ':unassigned' : '');
  const previewRows = previewRowsByMode.get(previewKey);
  if (showingPreview && previewRows) {
    loading = false;
    total = previewRows.length;
    get('source').hidden = !total;
    replaceResults(previewRows, total ? undefined : 'Choose a day or enter a search to see inventory.');
    return;
  }
  if (showingPreview) query.set('preview', '1');
  if (!query.size) {
    loading = false;
    total = 0;
    get('source').hidden = true;
    replaceResults([], 'Choose a day or enter a search to see inventory.');
    return;
  }
  if (grouped) {
    query.set('grouped', '1');
    query.set('groupBy', groupBy);
  }
  if (unassignedOnly) query.set('unassignedOnly', '1');
  query.set('page', page);
  query.set('pageSize', get('page-size').value);
  loading = true;
  updateControls('Loading inventory…');
  try {
    const response = await fetch('/api/inventory?' + query, { signal: controller.signal });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    if (controller.signal.aborted) return;
    ({ total, pageSize } = data);
    if (showingPreview) previewRowsByMode.set(previewKey, data.rows);
    get('source').textContent = 'PostgreSQL';
    get('source').hidden = false;
    loading = false;
    replaceResults(data.rows, showingPreview && !data.rows.length ? 'Choose a day or enter a search to see inventory.' : undefined);
  } catch (error) {
    if (controller.signal.aborted) return;
    loading = false;
    total = 0;
    get('source').hidden = true;
    replaceResults([], error.message || 'Unable to load inventory.');
  }
}

function scheduleSearch() {
  if (showingSelected) return;
  previewAllowed = false;
  request?.abort();
  if (showingPreview) {
    showingPreview = false;
    total = 0;
    replaceResults([], 'Updating filters...');
  }
  clearTimeout(timer);
  loading = true;
  updateControls('Updating filters…');
  timer = setTimeout(() => {
    page = 1;
    load();
  }, 220);
}

function renderGrouping() {
  const groupedView = grouped && !showingSelected;
  groupButton.disabled = showingSelected;
  groupButton.setAttribute('aria-pressed', String(groupedView));
  const { button, heading } = columnControls.get('roll_id');
  heading.textContent = button.textContent = groupedView ? 'Amount' : 'Roll ID';
  const barcodeColumn = columnControls.get('barcode');
  const barcodeLabel = groupedView ? 'Date' : 'Barcode';
  barcodeColumn.heading.textContent = barcodeColumn.button.textContent = barcodeColumn.cell.dataset.label = barcodeLabel;
  inputs.get('barcode').setAttribute('aria-label', 'Filter by ' + barcodeLabel);
  inputs.get('roll_id').hidden = groupedView;
}

groupButton.addEventListener('click', () => {
  grouped = !grouped;
  renderGrouping();
  clearTimeout(timer);
  page = 1;
  total = 0;
  rows = [];
  render('Loading inventory…');
  load();
});


filters.addEventListener('keydown', async event => {
  if (event.key !== 'Enter' || event.isComposing || !event.target.matches('input[type="search"]')) return;
  event.preventDefault();
  if (progress.open || showingSelected) return;

  clearTimeout(timer);
  page = 1;
  if (!Array.from(inputs).some(([key, input]) => (!grouped || key !== 'roll_id') && input.value.trim())) {
    await load();
    return;
  }
  showInventoryProgress('Searching inventory', 'Waiting for the search results.', true);
  const minimumDisplay = new Promise(resolve => setTimeout(resolve, 650));
  try {
    await load();
  } finally {
    await finishInventoryProgress(minimumDisplay);
  }
});


selectAll.onchange = () => {
  for (const row of displayedInventoryRows()) {
    if (selectAll.checked) selected.set(row.inventory_row_id, row);
    else selected.delete(row.inventory_row_id);
  }
  selectedRolls.save();
  refreshSelectedView();
};
function setSelectedView(enabled) {
  showingSelected = enabled && selected.size > 0;
  clearTimeout(timer);
  const url = new URL(location.href);
  if (showingSelected) url.searchParams.set('selected', '1');
  else url.searchParams.delete('selected');
  history.replaceState(history.state, '', url);
  renderGrouping();
  load();
}
function refreshSelectedView() {
  if (showingSelected && !selected.size) setSelectedView(false);
  else {
    renderRows();
    updateControls();
  }
}
document.addEventListener('inventory-toggle-selected', () => setSelectedView(!showingSelected));
document.addEventListener('selected-rolls-changed', refreshSelectedView);
get('clear').onclick = () => {
  previewAllowed = false;
  clearTimeout(timer);
  for (const input of inputs.values()) input.value = '';
  clearDayFilter();
  page = 1;
  load();
};
get('page-size').onchange = () => {
  clearTimeout(timer);
  page = 1;
  load();
};
get('previous').onclick = () => { page--; load(); };
get('next').onclick = () => { page++; load(); };
function restoreInventorySearch() {
  const { inventoryReturn, ...rest } = history.state || {};
  if (!inventoryReturn) return false;
  history.replaceState(rest, '');
  clearTimeout(timer);
  grouped = inventoryReturn.grouped;
  hiddenColumns.clear();
  for (const key of inventoryReturn.hiddenColumns) hiddenColumns.add(key);
  for (const [key, input] of inputs) input.value = inventoryReturn.filters[key] ?? '';
  dayCalendar.setValue(dayInput.value);
  updateDayFilter(dayInput.value);
  page = inventoryReturn.page;
  get('page-size').value = inventoryReturn.pageSize;
  previewAllowed = inventoryReturn.previewAllowed;
  renderGrouping();
  updateVisibleColumns(false);
  load();
  return true;
}

window.addEventListener('pageshow', event => {
  if (event.persisted) restoreInventorySearch();
});
if (!restoreInventorySearch()) {
  renderGrouping();
  load();
}
