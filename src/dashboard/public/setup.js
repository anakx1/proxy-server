'use strict';

const form = document.getElementById('setup-form');
const errorBox = document.getElementById('setup-error');

function showError(message) {
  errorBox.textContent = message;
  errorBox.hidden = false;
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  errorBox.hidden = true;

  const data = new FormData(form);
  const password = String(data.get('password') || '');
  const confirm = String(data.get('confirm') || '');

  if (password !== confirm) {
    showError('Passwords do not match');
    return;
  }

  const button = form.querySelector('button');
  button.disabled = true;

  try {
    const response = await fetch('/api/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({
        token: data.get('token'),
        username: data.get('username'),
        password,
      }),
    });

    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.message || 'Setup failed');

    window.location.href = '/';
  } catch (err) {
    showError(err.message);
    button.disabled = false;
  }
});
