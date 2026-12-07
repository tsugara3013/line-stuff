(() => {
  const trigger = document.getElementById('sales-orders-date');
  const importButton = document.getElementById('sales-orders-import');
  const fileInput = document.getElementById('sales-orders-file');
  const importStatus = document.getElementById('sales-orders-import-status');
  const status = document.getElementById('sales-orders-status');
  const searchToggle = document.getElementById('sales-orders-search-toggle');
  const search = document.getElementById('sales-orders-search');
  const tableRegion = document.querySelector('.sales-orders-table');
  const header = tableRegion.querySelector('thead');
  const body = tableRegion.querySelector('tbody');
  const masthead = document.querySelector('.masthead');
  const hotbar = document.querySelector('.hotbar');
  const bars = new ResizeObserver(() => {
    document.body.style.setProperty('--sales-orders-masthead', masthead.getBoundingClientRect().height + 'px');
    document.body.style.setProperty('--sales-orders-hotbar', hotbar.getBoundingClientRect().height + 'px');
  });
  bars.observe(masthead);
  bars.observe(hotbar);
  const formatter = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Bangkok', dateStyle: 'short' });
  const today = () => formatter.format(new Date());
  const url = new URL(location.href);
  const requested = url.searchParams.get('date') || '';
  let day = /^\d{4}-\d{2}-\d{2}$/.test(requested) && new Date(requested).toJSON()?.slice(0, 10) === requested
    ? requested : null;
  let pending;
  let rows = [];
  let columns = [];
  let chosenColumns;
  const columnsButton = document.getElementById('sales-orders-columns');
  const resetColumns = document.getElementById('sales-orders-reset-columns');
  const picker = document.getElementById('sales-orders-column-picker');
  const saveColumns = document.getElementById('sales-orders-save-columns');
  const columnsStatus = document.getElementById('sales-orders-columns-status');
  const storageKey = 'metacargo.salesOrdersColumns.' + document.querySelector('.hotbar').dataset.preferenceScope;
  const startingColumns = new Set([
    'customer name', 'brand', 'film type', 'grade', 'width', 'thickness', 'length', 'order quantity (roll)'
  ]);
  let savedColumns;
  try {
    const stored = JSON.parse(localStorage.getItem(storageKey));
    if (Array.isArray(stored) && stored.length) savedColumns = new Set(stored);
  } catch {}

  attachPopup(picker, columnsButton, () => { columnsStatus.textContent = ''; });

  function defaultColumns() {
    const preferred = savedColumns || startingColumns;
    const matches = columns.filter(label => preferred.has(label.toLowerCase()));
    if (matches.length) return matches;
    const builtIn = columns.filter(label => startingColumns.has(label.toLowerCase()));
    return builtIn.length ? builtIn : columns.slice(0, 1);
  }

  function renderTable() {
    const visibleColumns = columns.filter(label => chosenColumns.has(label.toLowerCase()));
    header.replaceChildren();
    body.replaceChildren();
    if (!visibleColumns.length) return;
    const headings = header.insertRow();
    for (const label of visibleColumns) {
      const th = document.createElement('th');
      th.scope = 'col';
      th.dataset.column = label.toLowerCase();
      th.textContent = label;
      headings.append(th);
    }
    const query = search.value.trim().toLowerCase();
    const matchingRows = query ? rows.filter(row => [...row.values()].some(value =>
      String(value ?? '').toLowerCase().includes(query))) : rows;
    for (const row of matchingRows) {
      const tr = body.insertRow();
      for (const label of visibleColumns) {
        const cell = tr.insertCell();
        cell.dataset.column = label.toLowerCase();
        cell.textContent = row.get(label) ?? '';
      }
    }
    status.textContent = query
      ? (matchingRows.length ? matchingRows.length.toLocaleString() + ' of ' + rows.length.toLocaleString() + ' order rows' : 'No orders match your search.')
      : rows.length.toLocaleString() + (rows.length === 1 ? ' order row' : ' order rows');
  }

  function updateColumnButtons() {
    const buttons = [...picker.querySelectorAll('button[data-column]')];
    const visibleCount = buttons.filter(button => chosenColumns.has(button.dataset.column)).length;
    for (const button of buttons) {
      const visible = chosenColumns.has(button.dataset.column);
      button.setAttribute('aria-pressed', String(visible));
      button.disabled = visible && visibleCount === 1;
    }
    const defaults = defaultColumns();
    resetColumns.disabled = visibleCount === defaults.length && defaults.every(label => chosenColumns.has(label.toLowerCase()));
  }

  function loadColumnButtons() {
    picker.querySelectorAll('button[data-column]').forEach(button => button.remove());
    if (!columns.some(label => chosenColumns?.has(label.toLowerCase()))) {
      chosenColumns = new Set(defaultColumns().map(label => label.toLowerCase()));
    }
    for (const label of columns) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      const key = label.toLowerCase();
      button.dataset.column = key;
      button.addEventListener('click', () => {
        if (!chosenColumns.delete(key)) chosenColumns.add(key);
        updateColumnButtons();
        renderTable();
      });
      picker.insertBefore(button, saveColumns);
    }
    columnsButton.disabled = !columns.length;
    updateColumnButtons();
  }

  resetColumns.addEventListener('click', () => {
    chosenColumns = new Set(defaultColumns().map(label => label.toLowerCase()));
    updateColumnButtons();
    renderTable();
    columnsButton.focus();
  });

  saveColumns.addEventListener('click', () => {
    try {
      localStorage.setItem(storageKey, JSON.stringify([...chosenColumns]));
      savedColumns = new Set(chosenColumns);
      columnsStatus.textContent = 'Default columns saved.';
      updateColumnButtons();
    } catch {
      columnsStatus.textContent = 'Could not save default columns.';
    }
  });

  const calendar = createDateCalendar({
    trigger,
    label: 'Request delivery date',
    formatValue: value => value.split('-').reverse().join('/'),
    getToday: today,
    allowClear: false,
    onChange(value) { selectDate(value); }
  });

  function updateSelectedDate(value) {
    day = value;
    calendar.setValue(value);
    url.searchParams.set('date', value);
    history.replaceState(history.state, '', url);
  }

  function selectDate(value) {
    updateSelectedDate(value);
    loadOrders();
  }

  async function loadOrders() {
    pending?.abort();
    const request = new AbortController();
    pending = request;
    tableRegion.hidden = true;
    status.textContent = 'Loading sales orders...';
    try {
      const query = day === null ? '' : '?' + new URLSearchParams({ date: day });
      const response = await fetch('/api/sales-orders' + query, { signal: request.signal });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      if (request.signal.aborted) return;
      if (day === null) updateSelectedDate(result.date ?? today());
      rows = result.rows.map(cells => new Map(cells));
      columns = [...new Set(rows.flatMap(row => [...row.keys()]))];
      loadColumnButtons();
      if (!rows.length) {
        status.textContent = 'No sales orders for this date.';
        return;
      }
      renderTable();
      tableRegion.hidden = false;
    } catch (error) {
      if (!request.signal.aborted) status.textContent = error.message || 'Could not load sales orders.';
    }
  }

  function toggleSearch(open) {
    search.hidden = !open;
    searchToggle.setAttribute('aria-expanded', String(open));
    if (open) {
      search.focus();
    } else {
      search.value = '';
      if (!tableRegion.hidden) renderTable();
      searchToggle.focus();
    }
  }

  searchToggle.addEventListener('click', () => toggleSearch(search.hidden));
  search.addEventListener('input', () => { if (!tableRegion.hidden) renderTable(); });
  search.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.isComposing) {
      event.preventDefault();
      toggleSearch(false);
    }
  });

  importButton.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files[0];
    if (!file) return;
    importButton.disabled = true;
    importStatus.textContent = 'Importing sales orders...';
    try {
      const query = new URLSearchParams({ filename: file.name });
      const response = await verifiedFetch('/api/sales-orders?' + query, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: file
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      importStatus.textContent = result.added + ' added, ' + result.skipped + ' already imported.' +
        (result.customersAdded ? ' New customer codes: ' + result.customersAdded + '.' : '');
      selectDate(result.dates.includes(day) ? day : result.dates.at(-1));
    } catch (error) {
      importStatus.textContent = error.message || 'Could not import sales orders.';
    } finally {
      fileInput.value = '';
      importButton.disabled = false;
    }
  });

  calendar.setValue(day ?? today());
  loadOrders();
})();
