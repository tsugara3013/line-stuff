const rollHistoryDialog = document.getElementById('cargo-barcode-dialog');
const rollHistoryContent = rollHistoryDialog.querySelector('.cargo-barcode-history');
let rollHistoryRequest;

async function openRollHistory(id, label) {
  rollHistoryRequest?.abort();
  const request = new AbortController();
  rollHistoryRequest = request;
  document.getElementById('cargo-barcode-title').textContent = label;
  rollHistoryContent.textContent = 'Loading movement history...';
  if (!rollHistoryDialog.open) rollHistoryDialog.showModal();
  try {
    const response = await fetch('/api/roll-history?' + new URLSearchParams({ id }), { signal: request.signal });
    const records = await response.json();
    if (!response.ok) throw new Error(records.error);
    if (request.signal.aborted) return;
    if (!records.length) {
      rollHistoryContent.textContent = 'no movement history';
      return;
    }
    const list = document.createElement('ul');
    for (const record of records) {
      const item = document.createElement('li');
      const route = [record.origin, record.customer_name].filter(Boolean).join(' \u2192 ');
      const status = { plan: 'Planned', departs: 'Driving', arrived: 'Arrived', repair: 'Repair', return: 'Returning', finish: 'Finished', cancel: 'Cancelled' };
      const movement = record.transferred ? 'Warehouse transfer' : record.returned ? 'Received back' : status[record.status];
      item.textContent = [record.day, route, movement].filter(Boolean).join(' \u00b7 ') +
        (record.whodid ? ' - (' + record.whodid + ')' : '');
      list.append(item);
    }
    rollHistoryContent.replaceChildren(list);
  } catch (error) {
    if (!request.signal.aborted) rollHistoryContent.textContent = 'Could not load movement history.';
  }
}

rollHistoryDialog.addEventListener('close', () => rollHistoryRequest?.abort());
rollHistoryDialog.addEventListener('click', event => {
  if (event.target !== rollHistoryDialog) return;
  const { left, right, top, bottom } = rollHistoryDialog.getBoundingClientRect();
  if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) rollHistoryDialog.close();
});
