const writeVerificationDialog = document.getElementById('write-verification');
const writeVerificationEndpoint = '/api/write-verification';
let verificationPending;

async function verifiedFetch(resource, options) {
  const response = await fetch(resource, options);
  if (response.status !== 428 || !writeVerificationDialog) return response;
  const failure = await response.clone().json().catch(() => null);
  if (!failure?.verificationRequired) return response;
  if (!await verifyWrite()) throw new Error('Verification cancelled.');
  return fetch(resource, options);
}

function verifyWrite() {
  verificationPending ??= (async () => {
    const status = await fetch(writeVerificationEndpoint).then(response => {
      if (!response.ok) throw new Error('Sign in again before changing data.');
      return response.json();
    });
    if (status.verified) return true;

    const dialog = writeVerificationDialog;
    const passwordForm = document.getElementById('write-password-form');
    const lineOptions = document.getElementById('write-line-verification');
    const codeForm = document.getElementById('write-line-code-form');
    const sendCode = document.getElementById('write-send-line-code');
    const feedback = document.getElementById('write-verification-status');
    let checking = false;
    passwordForm.reset();
    codeForm.reset();
    feedback.textContent = '';
    codeForm.hidden = true;
    lineOptions.hidden = !status.lineAvailable;
    const buttons = [passwordForm.querySelector('button'), codeForm.querySelector('button'), sendCode];

    async function verify(action, data = new URLSearchParams()) {
      if (checking) return;
      checking = true;
      buttons.forEach(button => { button.disabled = true; });
      feedback.textContent = '';
      try {
        data.set('action', action);
        const response = await fetch(writeVerificationEndpoint, { method: 'POST', body: data });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error);
        if (!dialog.open) return;
        if (result.verified) dialog.close('verified');
        if (result.sent) {
          codeForm.hidden = false;
          feedback.textContent = 'Check your linked LINE chat for the six-digit code.';
          codeForm.elements.code.focus();
        }
      } catch (error) {
        if (dialog.open) feedback.textContent = error.message || 'Verification failed. Try again.';
      } finally {
        checking = false;
        buttons.forEach(button => { button.disabled = false; });
      }
    }

    return new Promise(resolve => {
      passwordForm.onsubmit = event => {
        event.preventDefault();
        verify('password', new URLSearchParams(new FormData(passwordForm)));
      };
      sendCode.onclick = () => verify('line-send');
      codeForm.onsubmit = event => {
        event.preventDefault();
        verify('line-code', new URLSearchParams(new FormData(codeForm)));
      };
      dialog.returnValue = 'cancel';
      dialog.addEventListener('close', () => {
        passwordForm.reset();
        codeForm.reset();
        resolve(dialog.returnValue === 'verified');
      }, { once: true });
      dialog.showModal();
    });
  })().finally(() => { verificationPending = undefined; });
  return verificationPending;
}

async function submitVerifiedForm(form) {
  try {
    if (!await verifyWrite()) return false;
    form.submit();
    return true;
  } catch (error) {
    showWriteError(form, error.message);
    return false;
  }
}

function showWriteError(form, message) {
  let status = form.querySelector('.write-action-error');
  if (!status) {
    status = document.createElement('p');
    status.className = 'write-action-error';
    status.setAttribute('role', 'alert');
    form.append(status);
  }
  status.textContent = message;
}

if (writeVerificationDialog) {
  const verifiedSubmits = new WeakSet();
  const pendingForms = new WeakSet();
  document.addEventListener('submit', async event => {
    const form = event.target;
    if (!form.matches('form[data-verify-write]') || verifiedSubmits.delete(form)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (pendingForms.has(form)) return;
    pendingForms.add(form);
    try {
      if (await verifyWrite() && form.isConnected) {
        verifiedSubmits.add(form);
        try { form.requestSubmit(event.submitter || undefined); }
        finally { verifiedSubmits.delete(form); }
      }
    } catch (error) {
      showWriteError(form, error.message);
    } finally {
      pendingForms.delete(form);
    }
  }, true);
}
