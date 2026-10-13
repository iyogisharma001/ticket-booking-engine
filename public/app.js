const SHOW_ID_DEMO = 'c46d41d5-c343-4ec1-9987-1f05a6743b83';
const PRICE_CENTS = 2500;
let userId = localStorage.getItem('seatline-user') || `guest-${crypto.randomUUID()}`;
localStorage.setItem('seatline-user', userId);

const state = { shows: [], show: null, seats: [], selected: new Set(), waiting: false, admitted: false, hold: null, paymentKey: null, countdown: null };
const $ = (selector) => document.querySelector(selector);
const showGrid = $('#shows');
const notice = $('#notice');

async function api(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { 'x-user-id': userId, ...(options.body ? { 'content-type': 'application/json' } : {}), ...(options.headers || {}) }
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error?.message || `Request failed (${response.status})`);
  return result.data;
}

function prettyDate(dateValue) {
  const date = new Date(dateValue);
  return date.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}

function showNotice(message, kind = 'success') {
  notice.textContent = message;
  notice.className = `notice ${kind}`;
  notice.hidden = false;
  window.setTimeout(() => { notice.hidden = true; }, 5500);
}

function renderShows() {
  if (!state.shows.length) {
    showGrid.innerHTML = '<div class="loading-card">No upcoming events found.</div>';
    return;
  }
  showGrid.innerHTML = state.shows.map((show, index) => `
    <article class="show-card">
      <div class="show-art art-${index % 3}"><span class="art-number">0${index + 1}</span><span class="art-label">${escapeHtml(show.venue.toUpperCase())}</span></div>
      <div class="show-body">
        <div class="show-meta"><span>${escapeHtml(prettyDate(show.starts_at))}</span><i></i><span>${escapeHtml(show.venue)}</span></div>
        <h3>${escapeHtml(show.title)}</h3>
        <div class="show-footer"><div><div class="show-price">₹${Math.round((show.price_cents || PRICE_CENTS) / 100).toLocaleString('en-IN')} <small>/ ticket</small></div><div class="seat-availability">${show.available_seats} seats available</div></div><button class="show-button" data-show-id="${escapeHtml(show.id)}">Choose seats →</button></div>
      </div>
    </article>`).join('');
  showGrid.querySelectorAll('[data-show-id]').forEach((button) => button.addEventListener('click', () => openShow(button.dataset.showId)));
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}

async function openShow(showId) {
  try {
    state.show = state.shows.find((item) => item.id === showId);
    state.selected.clear(); state.waiting = false; state.admitted = false; state.hold = null; state.paymentKey = null;
    $('#booking').hidden = false;
    $('#booking-title').innerHTML = 'Choose your seats<span>.</span>';
    $('#selected-show-title').textContent = state.show.title;
    $('#selected-show-meta').textContent = `${prettyDate(state.show.starts_at)} · ${state.show.venue}`;
    $('#queue-status').textContent = '';
    $('#queue-panel').hidden = false;
    $('#join-queue').hidden = false;
    $('#hold-panel').hidden = true;
    $('#pay-button').hidden = false;
    $('#pay-button').disabled = false;
    $('#pay-button').innerHTML = 'Pay & verify automatically <span>→</span>';
    $('#hold-button').hidden = false;
    $('#booking-status').textContent = '';
    $('#booking').scrollIntoView({ behavior: 'smooth', block: 'start' });
    await loadSeats();
    updateSummary();
  } catch (error) { showNotice(error.message, 'error'); }
}

async function loadSeats() {
  state.seats = await api(`/api/v1/shows/${state.show.id}/seats`);
  renderSeats();
}

function renderSeats() {
  const map = $('#seat-map');
  map.innerHTML = state.seats.map((seat) => {
    const taken = seat.status !== 'AVAILABLE';
    const selected = state.selected.has(seat.seatId);
    const css = taken ? 'taken' : selected ? 'selected' : 'available';
    return `<button class="seat ${css}" data-seat="${escapeHtml(seat.seatId)}" ${taken || !state.admitted || state.hold ? 'disabled' : ''} aria-label="Seat ${escapeHtml(seat.seatId)} ${taken ? 'taken' : selected ? 'selected' : 'available'}">${escapeHtml(seat.seatId)}</button>`;
  }).join('');
  map.querySelectorAll('.seat.available,.seat.selected').forEach((button) => button.addEventListener('click', () => toggleSeat(button.dataset.seat)));
}

function toggleSeat(seatId) {
  if (!state.admitted || state.hold) return;
  if (state.selected.has(seatId)) state.selected.delete(seatId);
  else if (state.selected.size < 8) state.selected.add(seatId);
  else { showNotice('You can select up to 8 seats per booking.', 'error'); return; }
  renderSeats(); updateSummary();
}

function updateSummary() {
  const seats = [...state.selected].sort();
  $('#selected-seats-label').textContent = seats.length ? seats.join(', ') : 'None yet';
  $('#ticket-count').textContent = String(seats.length);
  $('#total-price').textContent = `₹${(seats.length * PRICE_CENTS / 100).toLocaleString('en-IN')}`;
  $('#hold-button').disabled = !state.admitted || seats.length === 0 || Boolean(state.hold);
}

async function joinQueue() {
  const button = $('#join-queue'); button.disabled = true; button.textContent = 'Joining queue…';
  try {
    const result = await api(`/api/v1/shows/${state.show.id}/waiting-room`, { method: 'POST' });
    state.waiting = true;
    displayQueue(result);
    if (result.state === 'WAITING') pollQueue();
  } catch (error) {
    $('#queue-status').textContent = error.message;
    $('#queue-status').className = 'inline-status waiting';
    button.disabled = false; button.innerHTML = 'Try again <span>→</span>';
  }
}

function displayQueue(result) {
  const status = $('#queue-status');
  const button = $('#join-queue');
  if (result.state === 'ADMITTED') {
    state.admitted = true;
    status.textContent = 'You’re in! Choose up to 8 available seats below.';
    status.className = 'inline-status admitted';
    button.hidden = true;
    renderSeats(); updateSummary();
  } else {
    status.textContent = `You’re in the queue · position ${result.position}. We’ll check your place automatically.`;
    status.className = 'inline-status waiting';
    button.textContent = 'Waiting for admission…';
    button.disabled = true;
  }
}

function pollQueue() {
  if (!state.show || !state.waiting || state.admitted) return;
  window.setTimeout(async () => {
    if (!state.show || !state.waiting || state.admitted) return;
    try {
      const result = await api(`/api/v1/shows/${state.show.id}/waiting-room`);
      displayQueue(result);
      if (!state.admitted) pollQueue();
    } catch { pollQueue(); }
  }, 5000);
}

async function createHold() {
  const button = $('#hold-button'); button.disabled = true; button.innerHTML = 'Reserving seats…';
  try {
    state.hold = await api('/api/v1/holds', { method: 'POST', body: JSON.stringify({ showId: state.show.id, seatIds: [...state.selected] }) });
    state.paymentKey = null;
    $('#booking-status').textContent = 'Your seats are reserved. Complete the mock payment before the timer ends.';
    $('#booking-status').className = 'booking-status success';
    $('#hold-panel').hidden = false;
    button.hidden = true;
    renderSeats();
    startCountdown(new Date(state.hold.expiresAt));
  } catch (error) {
    $('#booking-status').textContent = error.message;
    $('#booking-status').className = 'booking-status error';
    button.innerHTML = 'Reserve selected seats <span>→</span>';
    button.disabled = false;
    await loadSeats();
  }
}

function startCountdown(expiresAt) {
  window.clearInterval(state.countdown);
  const tick = () => {
    const remaining = Math.max(0, Math.floor((expiresAt.getTime() - Date.now()) / 1000));
    $('#hold-countdown').textContent = `${String(Math.floor(remaining / 60)).padStart(2, '0')}:${String(remaining % 60).padStart(2, '0')}`;
    if (remaining === 0) {
      window.clearInterval(state.countdown);
      $('#booking-status').textContent = 'Your hold expired. Refresh the event to check seat availability.';
      $('#booking-status').className = 'booking-status error';
    }
  };
  tick(); state.countdown = window.setInterval(tick, 1000);
}

async function pay() {
  const button = $('#pay-button'); button.disabled = true; button.innerHTML = 'Processing payment…';
  try {
    if (!state.paymentKey) state.paymentKey = `seatline-${state.hold.holdId}-${crypto.randomUUID()}`;
    const payment = await api(`/api/v1/holds/${state.hold.holdId}/payments`, { method: 'POST', headers: { 'Idempotency-Key': state.paymentKey } });
    if (payment.checkoutUrl) {
      window.location.assign(payment.checkoutUrl);
      return;
    }
    if (payment.status === 'SUCCEEDED') {
      $('#booking-status').textContent = `Booking confirmed! Payment reference ${payment.gatewayRef}. Your seats are yours.`;
      $('#booking-status').className = 'booking-status success';
      $('#booking-title').innerHTML = 'You’re going<span>.</span>';
      window.clearInterval(state.countdown);
      $('#hold-panel .hold-live').lastChild.textContent = ' PAYMENT VERIFIED · BOOKING CONFIRMED';
      $('#hold-countdown').closest('p').textContent = 'Your booking is confirmed.';
      $('#pay-button').hidden = true;
      $('.gateway-note').textContent = `Automatically verified by ${payment.gateway === 'stripe' ? 'Stripe test mode' : 'the demo gateway'} · No manual check needed`;
      showNotice('Booking confirmed. Have the best night!', 'success');
    } else {
      $('#booking-status').textContent = `${payment.failureReason || 'Payment failed.'} Your seats have been released. Select seats again to retry.`;
      $('#booking-status').className = 'booking-status error';
      $('#hold-panel').hidden = true;
      $('#hold-button').hidden = false;
      $('#hold-button').innerHTML = 'Reserve selected seats <span>→</span>';
      state.hold = null; state.paymentKey = null; state.selected.clear();
      await loadSeats(); updateSummary();
    }
  } catch (error) {
    $('#booking-status').textContent = error.message;
    $('#booking-status').className = 'booking-status error';
    button.disabled = false; button.innerHTML = 'Try payment again <span>→</span>';
  }
}

async function handleStripeReturn() {
  const params = new URLSearchParams(window.location.search);
  const paymentId = params.get('stripe_payment') || params.get('stripe_cancelled');
  if (!paymentId) return;
  const wasCancelled = params.has('stripe_cancelled');
  try {
    let payment;
    if (wasCancelled) {
      payment = await api(`/api/v1/payments/${paymentId}/cancel`, { method: 'POST' });
    } else {
      for (let attempt = 0; attempt < 12; attempt += 1) {
        payment = await api(`/api/v1/payments/${paymentId}`);
        if (payment.status !== 'PROCESSING') break;
        await new Promise((resolve) => window.setTimeout(resolve, 1000));
      }
    }
    if (payment?.status === 'SUCCEEDED') showNotice('Stripe verified your payment and confirmed the booking.', 'success');
    else if (payment?.status === 'FAILED' || payment?.status === 'REFUNDED') showNotice('Payment was not completed; your seat reservation has been released.', 'error');
    else showNotice('Payment is still being verified. Refresh in a moment to see the final result.', 'success');
  } catch (error) {
    showNotice(`Could not verify payment yet: ${error.message}`, 'error');
  } finally {
    window.history.replaceState({}, '', `${window.location.pathname}${window.location.hash}`);
  }
}

async function init() {
  try {
    const session = await fetch('/api/v1/auth/me', { credentials: 'same-origin' });
    if (session.ok) {
      const { data } = await session.json();
      userId = data.user.id;
      localStorage.setItem('seatline-user', userId);
      localStorage.setItem('seatline-name', data.user.displayName);
      $('#user-label').textContent = `Hi, ${data.user.displayName}`;
    } else {
      const displayName = localStorage.getItem('seatline-name');
      $('#user-label').textContent = displayName ? `Hi, ${displayName}` : `Guest · ${userId.slice(-6)}`;
    }
    await handleStripeReturn();
    state.shows = await api('/api/v1/shows');
    renderShows();
  } catch (error) {
    showGrid.innerHTML = `<div class="loading-card">${escapeHtml(error.message)} — check that the API is running.</div>`;
    showNotice('Could not load events. Check Docker Compose and refresh this page.', 'error');
  }
}

$('#join-queue').addEventListener('click', joinQueue);
$('#hold-button').addEventListener('click', createHold);
$('#pay-button').addEventListener('click', pay);
$('#close-booking').addEventListener('click', () => { $('#booking').hidden = true; state.show = null; window.clearInterval(state.countdown); $('#events').scrollIntoView({ behavior: 'smooth' }); });
init();
