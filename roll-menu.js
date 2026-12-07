const inventoryRowMenu = document.getElementById('inventory-row-menu');
const inventoryRowQr = document.getElementById('inventory-row-qr');
const inventoryRowBarcode = document.getElementById('inventory-row-barcode');
const inventoryRowFeedback = document.getElementById('inventory-row-feedback');
const inventoryDeliveryButton = inventoryRowMenu.querySelector('[data-action="delivery"]');
let inventoryRowActions;
let inventoryDeliveryRequest;
let inventoryRowFeedbackTimer;

function closeInventoryRowMenu() {
  inventoryDeliveryRequest?.abort();
  inventoryRowMenu.hidden = true;
}

function openInventoryRowMenu(event, row, groupedView) {
  if (!matchMedia('(hover: hover) and (pointer: fine)').matches || event.pointerType === 'touch') return;
  event.preventDefault();
  inventoryDeliveryRequest?.abort();
  const single = !groupedView || row.amount === 1;
  inventoryRowActions = {
    barcode: single && (groupedView ? row.single_barcode : row.barcode),
    roll_id: single && row.roll_id,
    history: single && row.inventory_row_id
  };
  for (const button of inventoryRowMenu.querySelectorAll('button')) {
    button.disabled = !inventoryRowActions[button.dataset.action];
    button.title = single ? '' : 'Turn off Group to choose an individual roll.';
  }
  const barcode = inventoryRowActions.barcode;
  inventoryRowBarcode.textContent = barcode || '';
  inventoryRowBarcode.hidden = !barcode;
  inventoryRowQr.hidden = !barcode;
  if (barcode) {
    inventoryRowQr.src = '/api/inventory/barcode-qr?' + new URLSearchParams({ barcode });
  } else {
    inventoryRowQr.removeAttribute('src');
  }
  inventoryRowMenu.hidden = false;
  if (inventoryRowActions.history) loadInventoryDelivery(inventoryRowActions.history);
  inventoryRowMenu.style.left = Math.max(0, Math.min(event.clientX, innerWidth - inventoryRowMenu.offsetWidth)) + 'px';
  inventoryRowMenu.style.top = Math.max(0, Math.min(event.clientY, innerHeight - inventoryRowMenu.offsetHeight)) + 'px';
  if (event.button !== 2) {
    inventoryRowMenu.querySelector('button:enabled')?.focus({ preventScroll: true });
  }
}

async function loadInventoryDelivery(id) {
  const request = new AbortController();
  inventoryDeliveryRequest = request;
  try {
    const response = await fetch('/api/inventory/delivery?' + new URLSearchParams({ id }), { signal: request.signal });
    if (!response.ok) return;
    const { href } = await response.json();
    if (request.signal.aborted || !href) return;
    inventoryRowActions.delivery = href;
    inventoryDeliveryButton.disabled = false;
  } catch {
    // Leave the action disabled when the assignment cannot be loaded.
  }
}

inventoryRowMenu.addEventListener('click', async event => {
  const action = event.target.closest('button')?.dataset.action;
  if (!action || !inventoryRowActions[action]) return;
  closeInventoryRowMenu();
  if (action === 'delivery') {
    document.dispatchEvent(new Event('inventory-delivery-jump'));
    location.assign(inventoryRowActions.delivery);
    return;
  }
  if (action === 'history') {
    openRollHistory(inventoryRowActions.history, inventoryRowActions.barcode || inventoryRowActions.roll_id);
    return;
  }
  try {
    await navigator.clipboard.writeText(String(inventoryRowActions[action]));
    inventoryRowFeedback.textContent = action === 'barcode' ? 'Barcode copied.' : 'Roll ID copied.';
  } catch {
    inventoryRowFeedback.textContent = 'Could not copy to the clipboard.';
  }
  inventoryRowFeedback.hidden = false;
  clearTimeout(inventoryRowFeedbackTimer);
  inventoryRowFeedbackTimer = setTimeout(() => { inventoryRowFeedback.hidden = true; }, 2000);
});
document.addEventListener('pointerdown', event => {
  if (!inventoryRowMenu.contains(event.target)) closeInventoryRowMenu();
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') closeInventoryRowMenu();
});
window.addEventListener('scroll', closeInventoryRowMenu, true);
window.addEventListener('resize', closeInventoryRowMenu);

