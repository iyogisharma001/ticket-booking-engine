const form = document.querySelector('#login-form');
const message = document.querySelector('#form-message');
const active = document.querySelector('#active-session');
const nameField = document.querySelector('#name-field');
const nameInput = document.querySelector('#display-name');
const passwordInput = document.querySelector('#password');
const submit = form.querySelector('[type="submit"]');
let mode = 'login';

function setMode(nextMode) {
  mode = nextMode;
  const registering = mode === 'register';
  nameField.hidden = !registering;
  nameInput.required = registering;
  passwordInput.autocomplete = registering ? 'new-password' : 'current-password';
  document.querySelector('#login-title').innerHTML = registering
    ? 'Make room<br><span>for memories.</span>'
    : 'Let’s get you<br><span>in the room.</span>';
  submit.innerHTML = `${registering ? 'Create account' : 'Sign in'} <span>→</span>`;
  document.querySelectorAll('.mode-tab').forEach((tab) => {
    const selected = tab.dataset.mode === mode;
    tab.classList.toggle('active', selected);
    tab.setAttribute('aria-selected', String(selected));
  });
  message.textContent = '';
}

document.querySelectorAll('.mode-tab').forEach((tab) => tab.addEventListener('click', () => setMode(tab.dataset.mode)));

async function loadSession() {
  try {
    const response = await fetch('/api/v1/auth/me', { credentials: 'same-origin' });
    if (!response.ok) return;
    const { data } = await response.json();
    const user = data.user;
    localStorage.setItem('seatline-user', user.id);
    localStorage.setItem('seatline-name', user.displayName);
    active.hidden = false;
    active.replaceChildren();
    const label = document.createElement('span');
    label.textContent = `Signed in as ${user.displayName} (${user.email})`;
    const logout = document.createElement('button');
    logout.type = 'button';
    logout.textContent = 'Sign out';
    logout.addEventListener('click', async () => {
      await fetch('/api/v1/auth/logout', { method: 'POST', credentials: 'same-origin' });
      localStorage.removeItem('seatline-user');
      localStorage.removeItem('seatline-name');
      window.location.reload();
    });
    active.append(label, logout);
  } catch {
    // The form remains usable; show a useful message only if a user submits.
  }
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  message.textContent = '';
  submit.disabled = true;
  submit.textContent = mode === 'register' ? 'Creating account…' : 'Signing in…';
  const body = {
    email: document.querySelector('#email').value.trim().toLowerCase(),
    password: passwordInput.value
  };
  if (mode === 'register') body.displayName = nameInput.value.trim();

  try {
    const response = await fetch(`/api/v1/auth/${mode === 'register' ? 'register' : 'login'}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(body)
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error?.message || 'Could not sign in. Please try again.');
    const user = payload.data.user;
    localStorage.setItem('seatline-user', user.id);
    localStorage.setItem('seatline-name', user.displayName);
    window.location.assign('/');
  } catch (error) {
    message.textContent = error instanceof Error ? error.message : 'Could not sign in. Please try again.';
    submit.disabled = false;
    submit.innerHTML = `${mode === 'register' ? 'Create account' : 'Sign in'} <span>→</span>`;
  }
});

setMode('login');
loadSession();
