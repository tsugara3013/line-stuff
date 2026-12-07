const toggle = document.getElementById('menu-backdrop-toggle');
const choices = document.querySelector('.menu-choices');
const preferenceKey = 'metacargo.menuBackdrops.' + choices.dataset.preferenceScope;
let enabled = true;
try {
  enabled = localStorage.getItem(preferenceKey) !== 'off';
} catch {}

function updateBackdrops() {
  choices.dataset.backdrops = enabled ? 'on' : 'off';
  toggle.setAttribute('aria-pressed', String(enabled));
  toggle.title = enabled ? 'Hide menu backdrops' : 'Show menu backdrops';
}

toggle.addEventListener('click', () => {
  enabled = !enabled;
  updateBackdrops();
  try {
    localStorage.setItem(preferenceKey, choices.dataset.backdrops);
  } catch {}
});
updateBackdrops();
toggle.hidden = false;

const accountNotice = document.querySelector('.account-created[data-expires]');
if (accountNotice) {
  const removeExpiredNotice = () => {
    if (Date.now() >= Number(accountNotice.dataset.expires)) accountNotice.remove();
  };
  setTimeout(removeExpiredNotice, Math.max(0, Number(accountNotice.dataset.expires) - Date.now()));
  window.addEventListener('pageshow', removeExpiredNotice);
  document.addEventListener('visibilitychange', removeExpiredNotice);
}
