import { api, session, element as el, feedback, stamp } from './common.js';

const account = session();
const role = document.querySelector('main').dataset.role;
if (!account || account.actor.role !== role) {
  location.replace('/');
} else {
  start().catch(error => {
    if (error.status === 401) { sessionStorage.removeItem('sw.session'); location.replace('/'); }
    else feedback(error.message, true);
  });
}

async function start() {
  const actor = (await api('/session')).data;
  document.querySelector('#org').textContent = actor.name;
  document.querySelector('#signout').onclick = async () => {
    try {
      await api('/session', { method:'DELETE' });
      sessionStorage.removeItem('sw.session');
      location.assign('/');
    } catch (err) { feedback(err.message, true); }
  };
  const storage = 'sw.action.' + actor.id;
  const cards = new Map();
  let pending = JSON.parse(sessionStorage.getItem(storage) || 'null');
  let busy = false;
  let generation = 0;
  let lastHolds = '';
  let latest;
  let suggestedPickupTimes = false;
  const pollStatus = document.querySelector('#poll-status');
  const button = (label, fn, cls='secondary') => {
    const b = el('button', label, cls);
    b.type = 'button';
    b.onclick = fn;
    return b;
  };
  function clearFieldError(input) {
    if (input.nextElementSibling?.classList.contains('field-error')) input.nextElementSibling.remove();
    input.removeAttribute('aria-invalid');
    input.removeAttribute('aria-describedby');
  }
  function fieldError(input, message) {
    clearFieldError(input);
    const error = el('small', message, 'field-error');
    error.id = 'field-error-' + crypto.randomUUID();
    input.insertAdjacentElement('afterend', error);
    input.setAttribute('aria-invalid', 'true');
    input.setAttribute('aria-describedby', error.id);
    input.focus();
    feedback(message, true);
  }
  function actionError(error) {
    return ({
      insufficient_stock:'That quantity is no longer available. Check the updated stock and try a smaller amount.',
      window_not_started:'Collection has not started. Check the pickup start time.',
      window_closed:'This pickup window has closed. Choose another open listing.',
      hold_expired:'This hold expired. If collection is still open, make a new reservation.',
      invalid_quantity:'Enter a positive whole quantity.',
      invalid_window:'Choose a pickup deadline after the start and the current collection time.'
    })[error.code] || error.message;
  }
  function save(value) {
    pending = value;
    if (value) sessionStorage.setItem(storage, JSON.stringify(value));
    else sessionStorage.removeItem(storage);
    const area = document.querySelector('#uncertain');
    area.replaceChildren();
    if (pending && !busy) area.append(el('p','Confirmation is pending for “' + pending.label + '”.'),
      button('Retry this action', () => run(pending)));
  }
  function mutation(path, body, label, success, context) {
    if (busy) return;
    if (pending) { feedback('Retry the pending action before starting another.', true); return; }
    return run({ path, body, key:crypto.randomUUID(), label, success, context });
  }
  async function race(id) {
    if (busy || pending) { feedback('Finish the pending action first.', true); return; }
    const row = latest.listings.find(x => x.id === id);
    if (!row || row.available !== 5) {
      feedback('Prepare the race with an open 20-portion listing. Reserve 15 as Kula so exactly five remain.', true);
      return;
    }
    await run({ race:id, label:'Two-kitchen race', requests:[
      { actor:'hope', name:'Hope Table Kitchen (B)', key:crypto.randomUUID() },
      { actor:'eagle', name:'Eagle Street Meals (C)', key:crypto.randomUUID() }
    ] });
  }
  async function runRace(intent) {
    const unresolved = intent.requests.filter(entry => !entry.result);
    const tokens = await Promise.all(unresolved.map(async entry =>
      (await api('/session', { method:'POST', body:{ identity:entry.actor } })).data.token));
    // Launch both real requests before awaiting either response. The tab token stays intact.
    const results = await Promise.allSettled(unresolved.map(async (entry, index) => {
      try {
        const response = await api('/listings/' + intent.race + '/reservations', {
          method:'POST', token:tokens[index], key:entry.key, body:{ quantity:5 }
        });
        entry.result = response.status + ' · held 5 (reservation #' + response.data.id + ')';
      } catch (err) {
        if (!err.status || err.status >= 500) throw err;
        entry.result = err.status + ' · ' + err.code + ' · ' + err.message;
      }
    }));
    const lines = intent.requests.map(entry => entry.name + ' — ' + (entry.result || 'awaiting confirmation')).join('\n');
    const output = cards.get(intent.race)?.querySelector('.race-result');
    if (output) output.textContent = lines;
    if (results.some(r => r.status === 'rejected')) throw new Error('One race response was lost. Retry to retrieve the recorded result.');
    return lines;
  }
  async function run(intent) {
    if (busy) return;
    busy = true;
    ++generation;
    save(intent);
    toggleButtons(true);
    feedback(intent.race ? 'Sending both kitchen requests…' : intent.label + '…');
    try {
      let message = intent.success;
      if (intent.race) message = await runRace(intent);
      else {
        const { data } = await api(intent.path, { method:'POST', body:intent.body, key:intent.key });
        if (intent.path === '/listings') {
          document.querySelector('#create').reset();
          document.querySelector('.create').open = false;
        }
        if (data.state === 'HELD') {
          message = intent.context
            ? 'Reserved ' + data.quantity + ' ' + intent.context.unit + ' of ' + intent.context.description +
              ' from ' + intent.context.donor + '. Collect at ' + intent.context.address +
              ' before ' + stamp(data.expires_at) + ' (Africa/Windhoek). Ask the donor to confirm the handover. Reservation #' + data.id + '.'
            : message + ' Reservation #' + data.id + '.';
        }
      }
      save(null);
      feedback(message);
    } catch (error) {
      if (error.status && error.status < 500) save(null);
      feedback(actionError(error), true);
    } finally {
      busy = false;
      save(pending);
      toggleButtons(false);
      await refresh();
    }
  }
  function toggleButtons(value) {
    for (const b of document.querySelectorAll('.desk button, #signout')) b.disabled = value;
  }
  function reservationLine(hold, donor) {
    const line = el('div', undefined, donor ? 'row' : 'hold');
    const info = el('div');
    const stateLabel = { HELD:'Awaiting collection', COLLECTED:'Collected', CANCELLED:'Cancelled', EXPIRED:'Expired' }[hold.state] || hold.state;
    info.append(el('strong', donor ? hold.kitchen : hold.description),
      el('small', '#' + hold.id + ' · ' + hold.quantity + ' ' + hold.unit + ' · ' + stateLabel));
    if (!donor) info.append(el('small', 'Collect from ' + hold.donor + ' · ' + hold.address));
    if (hold.state === 'HELD') {
      info.append(el('small','Hold ends ' + stamp(hold.expires_at) + ' · Africa/Windhoek'));
      const op = donor ? 'handover' : 'cancel';
      const label = donor ? 'Confirm handover' : 'Cancel hold';
      const success = donor
        ? 'Confirmed ' + hold.quantity + ' ' + hold.unit + ' of ' + hold.description + ' collected by ' + hold.kitchen +
          '. The listing totals now show them as collected.'
        : 'Cancelled reservation #' + hold.id + '. ' + hold.quantity + ' ' + hold.unit + ' of ' + hold.description +
          ' were released for another kitchen to claim before the pickup deadline.';
      line.append(info,button(label, () => mutation('/reservations/' + hold.id + '/' + op, {}, label, success)));
    } else line.append(info);
    return line;
  }

  function makeCard(row, demo) {
    const card = el('article', undefined, 'card');
    // Only static markup is interpolated here. All database values use textContent.
    card.innerHTML = '<div class="card-body"><p class="card-meta"></p><div class="card-title"><h3></h3><span class="chip"></span></div><p class="window-status"></p><p class="pickup"></p><div class="metrics"></div><div class="bookings"></div></div><div class="actions"></div>';
    const actions = card.querySelector('.actions');
    if (role === 'kitchen') {
      const form = el('form', undefined, 'reserve');
      form.noValidate = true;
      const label = el('label', 'Portions to reserve');
      const qty = el('input');
      qty.type='number'; qty.name='quantity'; qty.min='1'; qty.step='1'; qty.required=true; qty.value='1';
      qty.addEventListener('input', () => clearFieldError(qty));
      label.append(qty);
      const send = el('button','Reserve','primary');
      form.append(label,send);
      form.onsubmit = e => {
        e.preventDefault();
        const available = latest?.listings.find(x => x.id === row.id)?.available ?? 0;
        if (!Number.isSafeInteger(qty.valueAsNumber) || qty.valueAsNumber < 1) {
          fieldError(qty, 'Enter a positive whole quantity.');
          return;
        }
        if (qty.valueAsNumber > available) {
          fieldError(qty, 'Only ' + available + ' ' + row.unit + ' currently available. Choose a smaller quantity.');
          return;
        }
        mutation('/listings/' + row.id + '/reservations', { quantity:qty.valueAsNumber },'Reserve portions','Portions reserved.',
          { description:row.description, unit:row.unit, donor:row.donor, address:row.address });
      };
      const output = el('div',undefined,'race-result');
      output.setAttribute('role','status');
      actions.append(form);
      if (demo && actor.id === 'kula' && row.total === 20) {
        const raceButton = button('Run the two-kitchen race', () => race(row.id));
        raceButton.classList.add('race-button');
        actions.append(raceButton, el('span', '', 'demo-help'));
      }
      actions.append(output);
    } else {
      const history = el('details', undefined,'ledger');
      history.append(el('summary','Inventory history'),el('ol'));
      card.querySelector('.card-body').append(history);
      if (demo) actions.append(button('Jump to pickup deadline', () => mutation('/demo/listings/' + row.id + '/deadline',{},
        'Jump to pickup deadline','Demo clock advanced. All due listings have been reconciled.')),
        el('small','Advances the shared demo clock for all tabs and listings.'));
    }
    return card;
  }
  function windowState(row, now) {
    if (row.closed_at !== null) return { key:'closed', label:'Closed',
      detail:'Collection ended. ' + row.collected + ' ' + row.unit + ' collected; ' + row.written_off + ' written off.' };
    if (now < row.pickup_start) return { key:'upcoming', label:'Upcoming',
      detail:'Collection starts ' + stamp(row.pickup_start) + ' · Africa/Windhoek.' };
    if (row.collected === row.total) return { key:'collected', label:'All collected',
      detail:'All ' + row.total + ' ' + row.unit + ' were handed over. The window closes ' +
        stamp(row.pickup_end) + ' · Africa/Windhoek.' };
    if (row.available === 0) return { key:'full', label:'No portions available',
      detail:'Remaining portions are held by kitchens. A cancelled hold may return before the deadline.' };
    return { key:'open', label:'Open now',
      detail:row.available + ' ' + row.unit + ' available to reserve before the deadline.' };
  }
  function updateCard(row, now, demo) {
    let card = cards.get(row.id);
    if (!card) {
      card = makeCard(row, demo);
      cards.set(row.id,card);
      document.querySelector('#listings').append(card);
    }
    const state = windowState(row, now);
    const version = JSON.stringify([row,state.key]);
    if (version === card.lastVersion) return;
    card.lastVersion = version;
    card.querySelector('.card-meta').textContent = row.donor + ' · Listing #' + row.id + ' · ' + row.total + ' ' + row.unit + ' listed';
    card.querySelector('h3').textContent = row.description;
    const chip = card.querySelector('.chip');
    chip.textContent = state.label;
    chip.className = 'chip ' + state.key;
    card.dataset.windowState = state.key;
    card.querySelector('.window-status').textContent = state.detail;
    card.querySelector('.pickup').textContent = 'Pickup: ' + row.address + '\nWindow: ' + stamp(row.pickup_start) + ' – ' + stamp(row.pickup_end) + ' · Africa/Windhoek';
    const metrics = [['Available',row.available],['Held',row.held],['Collected',row.collected],['Written off',row.written_off]];
    const grid = card.querySelector('.metrics');
    grid.setAttribute('aria-label','Inventory in ' + row.unit + ', total ' + row.total);
    grid.replaceChildren(...metrics.map(([name,n]) => {
      const m = el('div'); m.append(el('strong',String(n)),el('span',name)); return m;
    }));
    if (role === 'kitchen') {
      const quantity = card.querySelector('.reserve input');
      const reserveButton = card.querySelector('.reserve button');
      // Keep a typed quantity intact during polling; the server checks current stock on submit.
      reserveButton.disabled = row.available === 0;
      reserveButton.textContent = row.available === 0 ? 'Fully reserved' : 'Reserve';
      const raceButton = card.querySelector('.race-button');
      const demoHelp = card.querySelector('.demo-help');
      if (raceButton) {
        raceButton.disabled = row.available !== 5;
        demoHelp.textContent = row.available === 5
          ? 'Hope Table and Eagle Street will each request these five portions. Your Kula session stays open.'
          : 'For the race: use a fresh 20-portion listing, then reserve 15 as Kula so five remain.';
      }
    }
    if (role === 'donor') {
      card.querySelector('.bookings').replaceChildren(el('h3','Reservations'),
        ...(row.reservations.length ? row.reservations.map(h => reservationLine({...h,unit:row.unit,description:row.description},true)) : [el('p','No kitchen has reserved this listing yet.','empty-note')]));
      card.querySelector('.ledger ol').replaceChildren(...row.events.map(event => el('li',stamp(event.at) + ' · ' + event.kind +
        ' · ' + event.quantity + ' ' + row.unit + ' · available change ' + (event.available_delta>0?'+':'') + event.available_delta)));
      card.querySelector('.actions').hidden = !demo || row.closed_at !== null;
    }
  }
  function arrangeKitchen(rows) {
    const container = document.querySelector('#listings');
    const onlyAvailable = document.querySelector('#available-only').checked;
    const sort = document.querySelector('#listing-sort').value;
    const sorted = [...rows].sort((a,b) => sort === 'deadline'
      ? a.pickup_end - b.pickup_end || b.available - a.available || a.id - b.id
      : b.available - a.available || a.pickup_end - b.pickup_end || a.id - b.id);
    // Moving a focused form during polling would interrupt typing.
    if (!document.activeElement?.closest('.reserve')) {
      for (const [index,row] of sorted.entries()) {
        const card = cards.get(row.id);
        if (container.children[index] !== card) container.insertBefore(card, container.children[index] || null);
      }
    }
    for (const row of rows) cards.get(row.id).hidden = onlyAvailable && row.available === 0;
    const shown = rows.filter(row => !onlyAvailable || row.available > 0).length;
    document.querySelector('#count').textContent = shown + ' of ' + rows.length + ' ' +
      (rows.length === 1 ? 'pickup window' : 'pickup windows') + ' shown';
    document.querySelector('#filter-empty').hidden = !onlyAvailable || shown !== 0 || rows.length === 0;
  }
  async function refresh() {
    if (busy) return;
    const pass = ++generation;
    try {
      const [board, holds] = await Promise.all([api('/listings'), role==='kitchen' ? api('/reservations') : null]);
      if (pass !== generation || busy) return;
      latest = board.data;
      pollStatus.textContent = '';
      pollStatus.classList.remove('error');
      if (role === 'donor') {
        const guide = document.querySelector('#demo-guide');
        guide.hidden = !latest.demo || latest.listings.some(row => row.closed_at === null);
      }
      if (role === 'donor' && !suggestedPickupTimes) {
        const form = document.querySelector('#create');
        const windhoekInput = time => new Date(time + 2 * 60 * 60_000).toISOString().slice(0, 16);
        if (!form.elements.start.value) form.elements.start.value = windhoekInput(latest.now - 60_000);
        if (!form.elements.end.value) form.elements.end.value = windhoekInput(latest.now + 2 * 60 * 60_000);
        suggestedPickupTimes = true;
      }
      document.querySelector('#clock-label').textContent = latest.demo ? 'Demo clock' : 'Local time';
      document.querySelector('#clock').textContent = stamp(latest.now);
      document.querySelector('#count').textContent = latest.listings.length + (latest.listings.length === 1 ? ' listing' : ' listings');
      for (const [id,card] of cards) {
        if (!latest.listings.some(row => row.id === id)) { card.remove(); cards.delete(id); }
      }
      const container = document.querySelector('#listings');
      if (latest.listings.length) container.querySelector('.empty')?.remove();
      for (const row of latest.listings) updateCard(row,latest.now,latest.demo);
      if (role === 'donor') {
        const priority = { open:0, full:1, collected:2, upcoming:3, closed:4 };
        for (const [index,row] of [...latest.listings].sort((a,b) =>
          priority[windowState(a,latest.now).key] - priority[windowState(b,latest.now).key] || b.id - a.id).entries()) {
          const card = cards.get(row.id);
          if (container.children[index] !== card) container.insertBefore(card, container.children[index] || null);
        }
      } else arrangeKitchen(latest.listings);
      if (!cards.size && !container.querySelector('.empty[data-ready]')) {
        container.querySelector('.empty')?.remove();
        const empty = el('div', undefined, 'empty');
        empty.dataset.ready = 'true';
        if (role === 'donor') empty.append(el('p','No listings yet. Open “Offer surplus food” above to publish your first pickup window.'));
        else if (latest.demo) {
          empty.append(el('p','No pickup windows are open. In another tab, sign in as Sunrise Bakery Demo and offer 20 portions. Return here as Kula to reserve 15.'));
          const link = el('a','Open donor sign-in in a new tab','text-link');
          link.href = '/#signin';
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          empty.append(link);
        } else empty.append(el('p','No pickup windows are open right now. Check again soon.'));
        container.append(empty);
      }
      if (holds && JSON.stringify(holds.data) !== lastHolds) {
        lastHolds = JSON.stringify(holds.data);
        document.querySelector('#holds').replaceChildren(...(holds.data.length ? holds.data.map(h => reservationLine(h,false)) : [el('p','No reservations yet. Choose a quantity from an open pickup window above.','empty')]));
      }
    } catch (err) {
      if (err.status === 401) { sessionStorage.removeItem('sw.session'); location.replace('/'); }
      else {
        pollStatus.textContent = 'Availability could not refresh. We will try again in a moment. ' + err.message;
        pollStatus.classList.add('error');
      }
    }
  }
  if (role === 'donor') {
    const form = document.querySelector('#create');
    document.querySelector('#offer-again').onclick = () => {
      document.querySelector('.create').open = true;
      if (!form.elements.quantity.value) form.elements.quantity.value = '20';
      form.elements.description.focus();
    };
    form.noValidate = true;
    form.addEventListener('input', e => {
      if (e.target.matches('input')) clearFieldError(e.target);
    });
    form.onsubmit = e => {
      e.preventDefault();
      const f = new FormData(form);
      for (const [name, limit, label] of [
        ['description',160,'food description'],['unit',32,'unit'],['address',240,'pickup address']
      ]) {
        const value = String(f.get(name) || '').trim();
        if (!value || value.length > limit) {
          fieldError(form.elements[name], 'Enter a ' + label + ' (up to ' + limit + ' characters).');
          return;
        }
      }
      const quantity = Number(f.get('quantity'));
      if (!Number.isSafeInteger(quantity) || quantity < 1) {
        fieldError(form.elements.quantity, 'Enter a positive whole quantity.');
        return;
      }
      const start = Date.parse(f.get('start') + '+02:00');
      const end = Date.parse(f.get('end') + '+02:00');
      if (!Number.isFinite(start)) {
        fieldError(form.elements.start, 'Choose a pickup start time in Africa/Windhoek.');
        return;
      }
      if (!Number.isFinite(end) || end <= start || end <= (latest?.now ?? Date.now())) {
        fieldError(form.elements.end, 'Choose a deadline after the start and the current collection time.');
        return;
      }
      // Contemporary Windhoek pickup dates use UTC+02:00 regardless of the browser's own zone.
      mutation('/listings',{ description:f.get('description'),unit:f.get('unit'),quantity,
        address:f.get('address'),pickup_start:start,pickup_end:end },
      'Publish listing','Listing published. Kitchens can reserve portions while its pickup window is open.');
    };
  }
  if (role === 'kitchen') {
    for (const control of ['#listing-sort','#available-only']) {
      document.querySelector(control).addEventListener('change', () => {
        if (latest) arrangeKitchen(latest.listings);
      });
    }
  }
  save(pending);
  await refresh();
  setInterval(refresh, 3000);
}
