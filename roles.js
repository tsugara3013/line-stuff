const roles = document.querySelector('.role-settings');
const dialog = document.getElementById('role-edit-dialog');
const form = document.getElementById('role-edit-form');
const input = document.getElementById('role-edit-value');
const title = document.getElementById('role-edit-title');
const account = document.getElementById('role-edit-account');
const choices = document.getElementById('role-level-choices');
const status = document.getElementById('role-edit-status');
const close = document.getElementById('role-edit-close');
const save = form.querySelector('[type=submit]');
let selected;

roles.addEventListener('click', event => {
  const cell = event.target.closest('.role-cell');
  if (!cell) return;
  const username = cell.closest('tr').dataset.username;
  const field = cell.dataset.field;
  selected = { username, field };
  title.textContent = 'Edit ' + field;
  account.textContent = username;
  input.value = cell.dataset.value;
  input.inputMode = field === 'level' ? 'numeric' : 'text';
  choices.hidden = field !== 'level';
  status.textContent = '';
  dialog.showModal();
});

choices.addEventListener('click', event => {
  const choice = event.target.closest('[data-level]');
  if (choice) input.value = choice.dataset.level;
});
close.addEventListener('click', () => dialog.close());
dialog.addEventListener('cancel', event => {
  if (save.disabled) event.preventDefault();
});
form.addEventListener('submit', async event => {
  event.preventDefault();
  if (!selected || save.disabled) return;
  save.disabled = true;
  close.disabled = true;
  status.textContent = '';
  try {
    const response = await verifiedFetch('/api/roles', {
      method: 'POST',
      headers: { 'X-Role-CSRF': form.elements.csrf.value },
      body: new URLSearchParams({ ...selected, value: input.value })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'The change could not be saved.');
    location.reload();
  } catch (error) {
    status.textContent = error.message;
  } finally {
    save.disabled = false;
    close.disabled = false;
  }
});
