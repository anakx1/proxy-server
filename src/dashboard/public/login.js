'use strict';

const form = document.getElementById('login-form');
const errorBox = document.getElementById('login-error');

function showError(message) {
  errorBox.textContent = message;
  errorBox.hidden = false;
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  errorBox.hidden = true;

  const data = new FormData(form);
  const button = form.querySelector('button');
  button.disabled = true;

  try {
    const response = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ username: data.get('username'), password: data.get('password') }),
    });

    const body = await response.json().catch(() => ({}));

    if (!response.ok) {
      if (response.status === 429) {
        const retry = Math.ceil((body.retryAfterMs || 0) / 1000);
        throw new Error(`Too many attempts. Try again in ${retry || 60}s.`);
      }
      throw new Error(body.message || 'Sign in failed');
    }

    window.location.href = '/';
  } catch (err) {
    showError(err.message);
    button.disabled = false;
  }
});
