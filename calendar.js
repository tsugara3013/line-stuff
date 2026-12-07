function positionPopover(popover, button) {
  if (popover.hidden) return;
  if (popover.classList.contains('day-calendar') && matchMedia('(max-width: 500px)').matches) {
    popover.style.removeProperty('left');
    popover.style.removeProperty('top');
    return;
  }
  const anchor = button.getBoundingClientRect();
  const left = Math.max(8, Math.min(anchor.left, document.documentElement.clientWidth - popover.offsetWidth - 8));
  const top = anchor.bottom + popover.offsetHeight + 14 <= window.innerHeight
    ? anchor.bottom + 6
    : Math.max(8, anchor.top - popover.offsetHeight - 6);
  popover.style.left = left + 'px';
  popover.style.top = top + 'px';
}

function attachPopup(panel, trigger, prepare = () => {}) {
  const position = () => positionPopover(panel, trigger);
  function close(restoreFocus = false) {
    panel.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    if (restoreFocus) trigger.focus({ preventScroll: true });
  }

  trigger.setAttribute('aria-controls', panel.id);
  trigger.setAttribute('aria-expanded', 'false');
  trigger.addEventListener('click', () => {
    if (!panel.hidden) return close();
    prepare();
    panel.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    position();
    const target = panel.querySelector('[aria-pressed="true"]:not(:disabled)') ||
      Array.from(panel.querySelectorAll('button:not(:disabled)')).find(button => button.getClientRects().length);
    target?.focus({ preventScroll: true });
  });
  document.addEventListener('pointerdown', event => {
    if (!panel.hidden && !panel.contains(event.target) && !trigger.contains(event.target)) close();
  });
  document.addEventListener('keydown', event => {
    if (!panel.hidden && event.key === 'Escape') {
      event.preventDefault();
      close(true);
    }
  });
  window.addEventListener('resize', position);
  window.addEventListener('scroll', position, true);
  return close;
}

const monthFormat = new Intl.DateTimeFormat('en', { month: 'long', year: 'numeric' });
const dayFormat = new Intl.DateTimeFormat('en', { dateStyle: 'full' });
const shortFormat = new Intl.DateTimeFormat('en', { day: 'numeric', month: 'short', year: 'numeric' });

function dateKey(date) {
  return [String(date.getFullYear()).padStart(4, '0'), date.getMonth() + 1, date.getDate()]
    .map(part => String(part).padStart(2, '0')).join('-');
}

function calendarDate(year, month, day) {
  const date = new Date(0);
  date.setFullYear(year, month, day);
  date.setHours(12, 0, 0, 0);
  return date;
}

function createDateCalendar({ trigger: dayButton, label, onChange,
  emptyLabel = 'Any day', getToday = () => dateKey(new Date()), getInitialDay = () => '',
  allowClear = true, formatValue }) {
  document.body.insertAdjacentHTML('beforeend', `
    <div id="day-calendar" class="day-calendar" hidden role="dialog" aria-labelledby="calendar-title">
    <div class="calendar-mobile-actions">
      <button type="button" id="calendar-close">Close</button>
    </div>
    <div class="calendar-header">
      <button type="button" id="calendar-prev" aria-label="Previous month">Prev</button>
      <h2 id="calendar-title" aria-live="polite"></h2>
      <button type="button" id="calendar-next" aria-label="Next month">Next</button>
    </div>
    <div class="calendar-grid" aria-hidden="true">
      <span>Su</span><span>Mo</span><span>Tu</span><span>We</span><span>Th</span><span>Fr</span><span>Sa</span>
    </div>
    <div class="calendar-grid calendar-days" id="calendar-days"></div>
    <div class="calendar-footer">
      <button type="button" id="calendar-clear">Clear date</button>
      <button type="button" id="calendar-today">Today</button>
    </div>
  </div>
  `);
  const calendar = document.getElementById('day-calendar');
  const getCalendarElement = id => calendar.querySelector('#' + id);
  const clear = getCalendarElement('calendar-clear');
  clear.hidden = !allowClear;
  dayButton.classList.add('day-trigger');
  dayButton.setAttribute('aria-haspopup', 'dialog');
  let valueSelected = '';
  let month;

  function setValue(value) {
    valueSelected = value;
    const text = value ? shortFormat.format(new Date(value + 'T12:00:00')) : emptyLabel;
    dayButton.textContent = value && formatValue ? formatValue(value) : text;
    dayButton.setAttribute('aria-label', label + ', ' + text);
  }

  function chooseDay(value) {
    setValue(value);
    closeCalendar(true);
    onChange(value);
  }

  function renderCalendar() {
    const grid = getCalendarElement('calendar-days');
    const year = month.getFullYear();
    const monthIndex = month.getMonth();
    const lastDay = calendarDate(year, monthIndex + 1, 0).getDate();
    const today = getToday();
    getCalendarElement('calendar-title').textContent = monthFormat.format(month);
    getCalendarElement('calendar-clear').disabled = !valueSelected;
    grid.replaceChildren();

    for (let offset = 0; offset < month.getDay(); offset++) {
      grid.append(document.createElement('span'));
    }
    for (let day = 1; day <= lastDay; day++) {
      const date = calendarDate(year, monthIndex, day);
      const value = dateKey(date);
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = day;
      button.setAttribute('aria-label', dayFormat.format(date));
      button.setAttribute('aria-pressed', String(value === valueSelected));
      if (value === today) button.setAttribute('aria-current', 'date');
      button.onclick = () => chooseDay(value);
      grid.append(button);
    }
    positionPopover(calendar, dayButton);
  }

  const closeCalendar = attachPopup(calendar, dayButton, () => {
    const initial = new Date((valueSelected || getInitialDay() || getToday()) + 'T12:00:00');
    month = calendarDate(initial.getFullYear(), initial.getMonth(), 1);
    renderCalendar();
  });

  for (const [id, direction] of [['calendar-prev', -1], ['calendar-next', 1]]) {
    getCalendarElement(id).onclick = () => {
      const next = calendarDate(month.getFullYear(), month.getMonth() + direction, 1);
      if (next.getFullYear() < 1 || next.getFullYear() > 9999) return;
      month = next;
      renderCalendar();
    };
  }
  getCalendarElement('calendar-close').onclick = () => closeCalendar(true);
  clear.onclick = () => chooseDay('');
  getCalendarElement('calendar-today').onclick = () => chooseDay(getToday());
  setValue('');
  return { setValue };
}
