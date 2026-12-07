const customerSearch = document.getElementById('customer-search');
if (customerSearch) {
  const empty = document.getElementById('customer-search-empty');
  const customers = Array.from(document.querySelectorAll('#customer-list li'), row => ({
    row, searchable: row.textContent.toLowerCase()
  }));
  function filterCustomers() {
    const query = customerSearch.value.trim().toLowerCase();
    let matches = 0;
    for (const customer of customers) {
      const visible = customer.searchable.includes(query);
      customer.row.hidden = !visible;
      if (visible) matches++;
    }
    empty.hidden = matches !== 0;
  }
  customerSearch.addEventListener('input', filterCustomers);
  window.addEventListener('pageshow', filterCustomers);
}

const remarkConfirm = document.getElementById('customer-remark-confirm');
if (remarkConfirm) {
  let deleteForm;
  document.querySelector('.customer-remark-list').addEventListener('submit', event => {
    if (!event.target.matches('.customer-remark-delete')) return;
    event.preventDefault();
    deleteForm = event.target;
    remarkConfirm.returnValue = 'keep';
    remarkConfirm.showModal();
  });
  remarkConfirm.addEventListener('close', () => {
    if (remarkConfirm.returnValue === 'delete') submitVerifiedForm(deleteForm);
    deleteForm = null;
  });
}

const remarkEditor = document.getElementById('customer-remark-edit');
if (remarkEditor) {
  const form = remarkEditor.querySelector('form');
  document.querySelector('.customer-remark-list').addEventListener('click', event => {
    const edit = event.target.closest('[data-edit-remark]');
    if (!edit) return;
    form.elements.remarkId.value = edit.dataset.editRemark;
    form.elements.revision.value = edit.dataset.remarkRevision;
    form.elements.usualRemark.value = edit.closest('li').querySelector('.customer-remark-text').textContent;
    remarkEditor.showModal();
  });
  remarkEditor.querySelector('[data-close-remark-edit]').addEventListener('click', () => remarkEditor.close());
}
