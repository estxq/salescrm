const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

// A click that fires an API call must not accept a second click before the
// first finishes — a fast double-click (or clicking again because the first
// one felt slow over a bad connection) would otherwise submit the same
// action twice: two Zoom meetings booked, two "moved the meeting to…"
// notifications, and so on. This disables the button for the call's
// duration; re-enabling a button already removed from the DOM is harmless.
function guardClick(el, handler) {
  return async (e) => {
    if (!el || el.disabled) return;
    el.disabled = true;
    try {
      await handler(e);
    } finally {
      el.disabled = false;
    }
  };
}

// The periodic poll replaces whole sections' innerHTML — without this, it
// would silently wipe out an inline edit form (reschedule, contact edit)
// the moment 20s pass, discarding whatever the user was mid-typing.
let openInlineForms = 0;
function inlineFormOpened() {
  openInlineForms += 1;
}
function inlineFormClosed() {
  openInlineForms = Math.max(0, openInlineForms - 1);
}

function showConnBanner() {
  const b = $('#conn-banner');
  if (b) b.hidden = false;
}
function hideConnBanner() {
  const b = $('#conn-banner');
  if (b) b.hidden = true;
}

async function api(path, opts) {
  let res;
  try {
    res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts });
  } catch (err) {
    showConnBanner(); // couldn't reach the server at all
    throw err;
  }
  if (res.status === 401 && !path.startsWith('/api/auth/')) {
    // Session expired or logged out in another tab — back to the login screen.
    location.reload();
    throw Object.assign(new Error('Signed out'), { status: 401 });
  }
  if (res.status >= 500) showConnBanner();
  else hideConnBanner();
  if (res.status === 403 && (await res.clone().json().catch(() => null))?.error === 'no_team') {
    location.reload(); // left the team in another tab — back to the team picker
    throw Object.assign(new Error('Not in a team'), { status: 403 });
  }
  if (!res.ok) {
    // A 4xx is the server answering "no" (e.g. duplicate phone number) — not a
    // connection problem, so hand the caller the details instead.
    const body = await res.json().catch(() => null);
    throw Object.assign(new Error(body?.message || body?.error || `${path} -> ${res.status}`), { status: res.status, body });
  }
  return res.status === 204 ? null : res.json();
}

// Every time shown or typed goes through public/time.js, which pins it to
// Singapore time — never the device's own timezone (see the note there).
function fmtWhen(iso) {
  if (!iso) return 'not scheduled yet';
  return sgFormat(iso, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

// The team confirms meetings over WhatsApp, not email — this builds a
// click-to-chat link (wa.me) prefilled with a confirmation message so
// whoever's calling the client can send it in one tap instead of typing
// the same thing out every time.
//
// WhatsApp needs the full international number. Local Singapore numbers are
// saved as 8 digits ("93838015"), so add the 65 they're missing — without it
// the link opens a chat with the wrong (invalid) number.
function whatsappLink(phone, message) {
  if (!phone) return null;
  let digits = phone.replace(/[^0-9]/g, '');
  if (digits.startsWith('0065')) digits = digits.slice(2);
  if (digits.length === 8) digits = `65${digits}`;
  if (!digits) return null;
  return `https://wa.me/${digits}${message ? `?text=${encodeURIComponent(message)}` : ''}`;
}

// The Caller sends the meeting details first; the Agent follows up nearer the
// date as a reminder — same link, different wording and button label.
function sendLabel() {
  return currentRole === 'agent' ? 'Send reminder' : 'Send details';
}
function confirmMeetingMessage(name, scheduledAt, zoomLink) {
  const when = sgFormat(scheduledAt, { weekday: 'long', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const zoom = zoomLink ? ` Zoom link: ${zoomLink}` : '';
  return currentRole === 'agent'
    ? `Hi ${name || 'there'}, a quick reminder about our meeting on ${when}.${zoom}`
    : `Hi ${name || 'there'}, here are the details for our meeting on ${when}.${zoom}`;
}

// Who's logged in — set by startApp() once /api/auth/me answers. The server
// takes the actor's name from the session anyway; this is for display.
let ME = null;
function currentUser() {
  return ME ? ME.user.name : 'someone';
}

// Who wrote a remark, as a small badge: "Caller" (grey), or "Agent" in that Agent's colour. The name always shows;
// with several Agents it is what tells them apart.
function authorBadge(name, role, agentId) {
  if (role === 'agent') return `<span class="r-badge r-agent" style="--c:${agentColor(agentId)}"><i></i>${escapeHtml(name)} · Agent</span>`;
  if (role === 'caller') return `<span class="r-badge r-caller">${escapeHtml(name)} · Caller</span>`;
  return `<span class="r-badge">${escapeHtml(name)}</span>`;
}

// ---------- Agents ----------
// A team can have several Agents. Each has their own colour here, so a Caller can tell whose meeting is
// whose on the calendar and in the lists.
const AGENT_COLORS = ['#2563eb', '#16a34a', '#d97706', '#9333ea', '#dc2626', '#0891b2', '#be185d', '#4d7c0f', '#7c3aed', '#b45309'];
const agentRoster = () => (ME?.members || []).filter((m) => m.role === 'agent');
const multiAgent = () => agentRoster().length > 1;
function agentColor(id) {
  const i = agentRoster().findIndex((a) => a.id === id);
  return AGENT_COLORS[(i < 0 ? 0 : i) % AGENT_COLORS.length];
}
const agentNameOf = (id) => agentRoster().find((a) => a.id === id)?.name || null;

// Whether a meeting with this Agent can get its Zoom link made automatically: only if that Agent has
// connected their Zoom. (An Agent asks about themself; a Caller asks about the one chosen — or the only
// one the team has.)
function zoomConnectedFor(agentId) {
  if (currentRole === 'agent') return Boolean(ZOOM_STATUS.connected);
  const list = ZOOM_STATUS.agents || [];
  const a = agentId ? list.find((x) => String(x.id) === String(agentId)) : list.length === 1 ? list[0] : null;
  return Boolean(a?.connected);
}

// Which Agents a Caller has ticked to look at (Summary calendar and Meetings share it), remembered per team in
// this browser. Everything ticked by default.
let agentFilter = null; // { ticked: Set, known: Set } — null until first needed
function filterKey() {
  return `agentFilter:${ME?.team?.id}:${ME?.user?.id}`;
}
function selectedAgents() {
  const ids = agentRoster().map((a) => a.id);
  if (agentFilter === null) {
    let saved = null;
    try {
      saved = JSON.parse(localStorage.getItem(filterKey()) || 'null');
    } catch {
      // private window or old value: start with everyone ticked
    }
    agentFilter = { ticked: new Set(saved?.ticked ?? ids), known: new Set(saved?.known ?? ids) };
  }
  // An Agent who joined after the choice was saved starts ticked.
  return ids.filter((id) => agentFilter.ticked.has(id) || !agentFilter.known.has(id));
}
function agentsQuery() {
  if (currentRole !== 'caller' || !multiAgent()) return '';
  const ticked = selectedAgents();
  return ticked.length === agentRoster().length ? '' : `&agents=${ticked.join(',')}`;
}
function renderAgentFilter(el) {
  const show = currentRole === 'caller' && multiAgent();
  el.hidden = !show;
  if (!show) return;
  const ticked = new Set(selectedAgents());
  el.innerHTML =
    '<span class="af-label">Show</span>' +
    agentRoster()
      .map(
        (a) =>
          `<button type="button" class="af-chip${ticked.has(a.id) ? ' on' : ''}" data-id="${a.id}" style="--c:${agentColor(a.id)}" aria-pressed="${ticked.has(a.id)}"><i></i>${escapeHtml(a.name)}</button>`
      )
      .join('') +
    `<button type="button" class="af-all">${ticked.size === agentRoster().length ? 'None' : 'All'}</button>`;
  el.querySelectorAll('.af-chip').forEach((btn) =>
    btn.addEventListener('click', () => {
      const id = Number(btn.dataset.id);
      const next = new Set(selectedAgents());
      next.has(id) ? next.delete(id) : next.add(id);
      setAgentFilter(next);
    })
  );
  el.querySelector('.af-all').addEventListener('click', () =>
    setAgentFilter(ticked.size === agentRoster().length ? new Set() : new Set(agentRoster().map((a) => a.id)))
  );
}
function setAgentFilter(set) {
  agentFilter = { ticked: set, known: new Set(agentRoster().map((a) => a.id)) };
  try {
    localStorage.setItem(filterKey(), JSON.stringify({ ticked: [...agentFilter.ticked], known: [...agentFilter.known] }));
  } catch {
    // private window: still works for this visit
  }
  refresh();
}

// ---------- tabs (sidebar icons + page-head tabs both drive the same state) ----------
function activateTab(tab) {
  $$('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  $$('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${tab}`));
  refresh();
}

$$('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => activateTab(btn.dataset.tab));
});

// Each role's actual job maps to a different subset of the app: the caller
// dials leads, logs outcomes, schedules meetings and sends emails, the agent
// attends meetings and tracks performance. Everyone still
// hits the same open API underneath — this is a decluttering convenience,
// not access control (there's no real auth in this app).
const ROLE_TABS = {
  caller: ['summary', 'meetings', 'contacts', 'pipeline'],
  agent: ['summary', 'meetings', 'contacts', 'analytics'],
};

let currentRole = 'agent';

function applyRoleVisibility(role) {
  currentRole = role;
  const allowed = ROLE_TABS[role] || ROLE_TABS.agent;
  $$('.tab-btn[data-tab]').forEach((btn) => {
    btn.hidden = !allowed.includes(btn.dataset.tab);
  });
  const activeBtn = document.querySelector('.page-head .tab-btn.active');
  if (activeBtn && activeBtn.hidden) activateTab('summary');
  renderZoomStatus(); // Zoom connect/disconnect controls are agent-only
  renderGoogleStatus(); // and so is Google Calendar's
  // Adding contacts is Caller's job (they're the one bringing in fresh
  // leads) — the Agent only needs to look someone up, not create records.
  $$('.add-contact-control').forEach((el) => {
    el.hidden = role !== 'caller';
  });
  if (role !== 'caller') setContactsView('list');
  // Both roles get the month calendar on Summary so they see the same picture
  // of the interview schedule. The Agent gets the next-meeting list on top; the
  // Caller instead gets Arron's reschedule requests beside it — that's the only
  // thing on Summary he needs to act on.
  const isCaller = role === 'caller';
  $('#requests-card').hidden = !isCaller;
  $('#calendar-card').hidden = false;
  $('#calendar-upcoming').hidden = isCaller;
  $('#summary-grid').classList.toggle('caller-summary', isCaller);
  if ($('#tab-summary').classList.contains('active')) renderSummaryTab();
  refreshNotifCount(); // the bell only counts what's addressed to this role
}

$('#global-search').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  const q = e.target.value.trim();
  activateTab('contacts');
  setContactsView('list');
  $('#contact-search').value = q;
  renderContactsTab(q);
});

// ---------- Google Calendar (the agent's own calendar, read-only) ----------
// The agent connects their own calendar once (only its owner can give that
// permission), but the events are shown to the Caller only, on the Summary
// calendar next to the Zoom meetings — the agent's own calendar stays Zoom-only.
let GOOGLE_STATUS = { configured: false, connected: false, email: null, needs_reconnect: false };

async function loadGoogleStatus() {
  GOOGLE_STATUS = await api('/api/google/status');
  // A Caller of a one-Agent team sees that Agent's connection as before.
  if (currentRole === 'caller' && GOOGLE_STATUS.agents?.length === 1) GOOGLE_STATUS = { ...GOOGLE_STATUS, ...GOOGLE_STATUS.agents[0] };
  renderGoogleStatus();
}

// A Caller with several Agents: one pill saying how many have connected Google Calendar, listing each on hover.
function callerAgentsPill(list, what, connectedOf) {
  const ok = list.filter(connectedOf).length;
  const title = list.map((a) => `${a.name}: ${connectedOf(a) ? 'connected' : 'not connected'}`).join('\n');
  return `<span class="zoom-pill ${ok === list.length ? 'zoom-on' : 'zoom-off'}" title="${escapeHtml(title)}">${what} · ${ok} of ${list.length} Agents</span>`;
}

function renderGoogleStatus() {
  const el = $('#gcal-status');
  const isAgent = currentRole === 'agent';
  const g = GOOGLE_STATUS;
  if (!isAgent && g.agents?.length > 1) {
    el.innerHTML = g.configured ? callerAgentsPill(g.agents, 'Google', (a) => a.connected && !a.needs_reconnect) : '';
    return;
  }
  if (!g.configured) {
    el.innerHTML = ''; // nothing to offer until it's set up
  } else if (g.connected && g.needs_reconnect) {
    // Only the agent can fix this (it's their Google login), but the caller is
    // the one who'll actually notice events have gone missing from the
    // calendar — so they get told why, even though they can't act on it.
    el.innerHTML = isAgent
      ? '<a href="/auth/google" class="zoom-pill zoom-connect" title="Google stopped renewing the connection, or the calendar permission wasn\'t granted — reconnecting fixes both.">Reconnect Google Calendar</a>'
      : '<span class="zoom-pill zoom-off" title="Ask the Agent to reconnect it from their account.">Google Calendar disconnected — ask the Agent</span>';
  } else if (g.connected) {
    // Connected before meetings could be written: reading works, adding needs one more approval.
    const allowAdding = isAgent && !g.can_write
      ? '<a href="/auth/google" class="zoom-pill zoom-connect" title="Lets meetings your Caller books appear on your Google Calendar. One more approval on Google\'s page.">Allow adding meetings</a>'
      : '';
    el.innerHTML = isAgent
      ? `<span class="zoom-pill zoom-on" title="${g.can_write ? 'Meetings your Caller books are added to this calendar, and the Caller can see it. ' : 'Visible to the Caller only. '}It is not shown on your own Schedule Hub calendar.">${g.can_write ? 'Syncing meetings' : 'Shared with Caller'} · ${escapeHtml(g.email || 'Google')}</span>${allowAdding}<button id="gcal-disconnect" class="zoom-disconnect">Stop sharing</button>`
      : `<span class="zoom-pill zoom-on" title="The Agent's Google Calendar, shown on the Summary calendar">Google · ${escapeHtml(g.email || 'connected')}</span>`;
    $('#gcal-disconnect')?.addEventListener('click', guardClick($('#gcal-disconnect'), async () => {
      if (!confirm('Stop sharing your Google Calendar with the Caller? Its events will disappear from their calendar until you connect it again.')) return;
      await api('/api/google/disconnect', { method: 'POST' });
      await loadGoogleStatus();
    }));
  } else {
    el.innerHTML = isAgent
      ? '<a href="/auth/google" class="zoom-pill zoom-connect" title="Lets your Caller see your Google Calendar. It will not appear on your own calendar.">Share Google Calendar with Caller</a>'
      : '';
  }
}

// ---------- Zoom (the agent's own personal account) ----------
let ZOOM_STATUS = { configured: false, connected: false, email: null };

// A team can keep its own Zoom app's Client ID + Secret here instead of the site's shared app,
// so a Zoom account outside the shared app's owner can still connect. The Secret is sent once,
// stored encrypted on the server, and never shown again.
function openOwnZoomAppModal() {
  const c = ZOOM_STATUS.custom;
  $('#modal-body').innerHTML = `
    <h2>Your own Zoom app</h2>
    <p class="hint">Use this if your Zoom account can't connect through the site's shared Zoom app. Create a <em>General App</em> (User-managed) at marketplace.zoom.us → Develop, add this Redirect URL, then paste its Client ID and Secret below.</p>
    <div class="mactions"><input id="za-redirect" readonly value="${escapeHtml(ZOOM_STATUS.redirect_uri || '')}" style="flex:1" /></div>
    ${c ? `<p class="hint">Saved: <strong>${escapeHtml(c.label)}</strong> · Client ID ${escapeHtml(c.client_id)} · the Secret is stored encrypted and can't be shown again.</p>` : ''}
    <div class="mactions"><input id="za-id" placeholder="Client ID" autocomplete="off" style="flex:1" /></div>
    <div class="mactions"><input id="za-secret" type="password" placeholder="Client Secret" autocomplete="new-password" style="flex:1" /></div>
    <div class="mactions"><input id="za-label" placeholder="Name (optional, e.g. Esther's Zoom app)" maxlength="40" style="flex:1" /></div>
    <div class="mactions">
      <button id="za-save" class="primary">${c ? 'Replace' : 'Save'}</button>
      ${c ? '<button id="za-remove" class="danger">Remove</button>' : ''}
    </div>
    <p class="hint">After saving, pick it in the Zoom menu at the top and click <strong>Connect Zoom</strong>.</p>`;
  $('#modal-overlay').hidden = false;
  $('#za-save').addEventListener('click', guardClick($('#za-save'), async () => {
    const client_id = $('#za-id').value.trim();
    const client_secret = $('#za-secret').value.trim();
    if (!client_id || !client_secret) return alert('Enter both the Client ID and the Client Secret.');
    try {
      await api('/api/zoom/app', { method: 'PUT', body: JSON.stringify({ client_id, client_secret, label: $('#za-label').value.trim() }) });
    } catch (err) {
      return alert(err.message);
    }
    closeModal();
    await loadZoomStatus();
    alert('Saved. Choose it in the Zoom menu and click Connect Zoom.');
  }));
  if ($('#za-remove')) {
    $('#za-remove').addEventListener('click', guardClick($('#za-remove'), async () => {
      if (!confirm('Remove your own Zoom app? If Zoom is connected through it, it will be disconnected.')) return;
      await api('/api/zoom/app', { method: 'DELETE' });
      closeModal();
      await loadZoomStatus();
    }));
  }
}

async function loadZoomStatus() {
  ZOOM_STATUS = await api('/api/zoom/status');
  // A Caller of a one-Agent team sees that Agent's connection as before.
  if (currentRole === 'caller' && ZOOM_STATUS.agents?.length === 1) ZOOM_STATUS = { ...ZOOM_STATUS, ...ZOOM_STATUS.agents[0], configured: true };
  renderZoomStatus();
}

// The Agent a new contact's meeting is with, as picked in the form (or the team's only Agent).
function contactFormAgent() {
  const sel = $('#contact-form [name=agent_id]');
  return sel && !$('#cf-agent-row').hidden ? sel.value : agentRoster().length === 1 ? String(agentRoster()[0].id) : '';
}

// Fills the "Agent" dropdown on the new-contact form (Callers of a team with several Agents only), keeping the choice.
function renderContactAgentSelect() {
  const row = $('#cf-agent-row');
  const sel = $('#contact-form [name=agent_id]');
  const show = currentRole === 'caller' && multiAgent();
  row.hidden = !show;
  if (!show) return;
  const keep = sel.value;
  sel.innerHTML =
    '<option value="">Choose an Agent…</option>' +
    agentRoster()
      .map((a) => `<option value="${a.id}">${escapeHtml(a.name)}${zoomConnectedFor(a.id) ? '' : ' (Zoom not connected)'}</option>`)
      .join('');
  sel.value = keep;
}

function renderZoomStatus() {
  renderContactAgentSelect();
  const formConnected = zoomConnectedFor(currentRole === 'agent' ? null : contactFormAgent() || null);
  const wantsManualLink = !formConnected;
  const scheduling = !!$('#contact-form [name=scheduled_at]').value;
  $('#cf-zoom-row').hidden = !(wantsManualLink && scheduling);
  $('#cf-zoom-hint').hidden = !(formConnected && scheduling);
  const el = $('#zoom-status');
  const canManage = currentRole === 'agent'; // it's the agent's own personal Zoom account
  if (!canManage && ZOOM_STATUS.agents?.length > 1) {
    el.innerHTML = callerAgentsPill(ZOOM_STATUS.agents, 'Zoom', (a) => a.connected);
    return;
  }
  if (!ZOOM_STATUS.configured) {
    el.innerHTML = '<span class="zoom-pill zoom-off" title="Set ZOOM_CLIENT_ID / ZOOM_CLIENT_SECRET in .env to enable">Zoom not connected</span>';
    if (canManage) {
      el.insertAdjacentHTML('beforeend', '<button id="zoom-own-app" class="zoom-disconnect">Own Zoom app</button>');
      $('#zoom-own-app').addEventListener('click', openOwnZoomAppModal);
    }
    return;
  }
  if (ZOOM_STATUS.connected) {
    el.innerHTML = `<span class="zoom-pill zoom-on">${escapeHtml(ZOOM_STATUS.email || 'Zoom connected')}</span>${
      canManage ? '<button id="zoom-disconnect" class="zoom-disconnect">Disconnect</button>' : ''
    }`;
    if (canManage) {
      el.insertAdjacentHTML('beforeend', '<button id="zoom-own-app" class="zoom-disconnect">Own Zoom app</button>');
      $('#zoom-own-app').addEventListener('click', openOwnZoomAppModal);
      $('#zoom-disconnect').addEventListener('click', async () => {
        if (!confirm('Disconnect Zoom? New meetings will need a manual link until you reconnect.')) return;
        await api('/api/zoom/disconnect', { method: 'POST' });
        await loadZoomStatus();
      });
    }
  } else if (canManage) {
    // With more than one Zoom app configured, the Agent picks the one their Zoom account can sign in to.
    const apps = ZOOM_STATUS.apps || [];
    el.innerHTML =
      apps.length === 0
        ? '<span class="zoom-pill zoom-off" title="No shared Zoom app is set up for your account. Use Own Zoom app to add your own.">No Zoom app for you yet</span>'
        : apps.length > 1
        ? `<select id="zoom-app" class="zoom-app-pick" title="Which Zoom app to connect through">${apps
            .map((a) => `<option value="${a.key}">${escapeHtml(a.label)}</option>`)
            .join('')}</select><a id="zoom-connect-link" href="/auth/zoom?app=${apps[0].key}" class="zoom-pill zoom-connect">Connect Zoom</a>`
        : '<a href="/auth/zoom" class="zoom-pill zoom-connect">Connect Zoom</a>';
    el.insertAdjacentHTML('beforeend', '<button id="zoom-own-app" class="zoom-disconnect">Own Zoom app</button>');
    $('#zoom-own-app').addEventListener('click', openOwnZoomAppModal);
    if (apps.length > 1) {
      $('#zoom-app').addEventListener('change', (e) => {
        $('#zoom-connect-link').href = `/auth/zoom?app=${encodeURIComponent(e.target.value)}`;
      });
    }
  } else {
    el.innerHTML = '<span class="zoom-pill zoom-off">Zoom not connected (ask the agent)</span>';
  }
}

// ---------- Notifications (replaces the old WhatsApp pings) ----------
async function refreshNotifCount() {
  try {
    const { count } = await api(`/api/notifications/unread-count?role=${currentRole}`);
    const badge = $('#notif-count');
    if (count > 0) {
      badge.textContent = count > 9 ? '9+' : count;
      badge.hidden = false;
    } else {
      badge.hidden = true;
    }
  } catch (err) {
    console.error(err);
  }
}

// "New" is everything not yet marked done; "Old" is what's been marked done.
let notifTab = 'new';
// The list is newest-first, so page 1 is always the latest; Next walks back in time.
const NOTIF_PAGE_SIZE = 5;
let notifPage = 1;

async function renderNotifDropdown() {
  $$('.notif-tab').forEach((t) => t.classList.toggle('active', t.dataset.notifTab === notifTab));
  $('#notif-mark-all').hidden = notifTab !== 'new';
  const notifs = await api(`/api/notifications?role=${currentRole}&status=${notifTab}`);
  const el = $('#notif-list');
  const pages = Math.max(1, Math.ceil(notifs.length / NOTIF_PAGE_SIZE));
  notifPage = Math.min(Math.max(1, notifPage), pages); // e.g. marking the last one on a page done
  $('#notif-pager').hidden = pages <= 1;
  $('#notif-page-label').textContent = `Page ${notifPage} of ${pages}`;
  $('#notif-prev').disabled = notifPage <= 1;
  $('#notif-next').disabled = notifPage >= pages;
  if (!notifs.length) {
    el.innerHTML = `<div class="empty">${
      notifTab === 'new' ? 'No new notifications.' : 'Nothing here yet. Notifications you mark as done show up here.'
    }</div>`;
    return;
  }
  $('#notif-dropdown').scrollTop = 0; // a new page starts at its top
  el.innerHTML = notifs
    .slice((notifPage - 1) * NOTIF_PAGE_SIZE, notifPage * NOTIF_PAGE_SIZE)
    .map(
      (n) => {
        // A teammate's password reset code gets its own card: a clear title, the code big, and a Copy button.
        const resetCode = n.type === 'password_reset' ? (n.message.match(/(\d{3} \d{3})/) || [])[1] : null;
        const who = resetCode ? (n.message.match(/^(.*?) forgot their password/) || [])[1] : null;
        return `
      <div class="notif-item ${n.read_at ? '' : 'unread'}${n.done_at ? ' is-old' : ''}${n.from_role ? ` from-${n.from_role}` : ''}${resetCode ? ' is-reset' : ''}" data-id="${n.id}" data-deal="${n.deal_id || ''}" data-type="${n.type}">
        ${
          resetCode
            ? `<div class="n-reset-title">🔑 Password reset code</div>
        <div class="n-msg">${escapeHtml(who || 'A teammate')} can't log in. Send them this code — it works for 15 minutes:</div>
        <div class="n-reset-code"><code>${resetCode}</code><button type="button" class="n-copy" data-code="${resetCode}">Copy</button></div>`
            : `${n.from_name ? `<span class="n-from">From ${escapeHtml(n.from_name)}</span>` : ''}
        <div class="n-msg">${escapeHtml(n.message)}</div>`
        }
        <div class="n-row-bottom">
          <div class="n-when">${fmtWhen(n.created_at)}</div>
          ${n.done_at ? '<span class="n-done-label">Done</span>' : `<button class="notif-done-btn" data-id="${n.id}">Mark as done</button>`}
        </div>
      </div>`;
      }
    )
    .join('');
  $$('#notif-list .n-copy').forEach((btn) =>
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      copyText(btn.dataset.code, btn);
    })
  );
  $$('#notif-list .notif-item').forEach((item) => {
    item.addEventListener('click', guardClick(item, async (e) => {
      if (e.target.closest('.notif-done-btn') || e.target.closest('.n-copy')) return;
      await api(`/api/notifications/${item.dataset.id}/read`, { method: 'POST' });
      $('#notif-dropdown').hidden = true;
      refreshNotifCount();
      if (item.dataset.deal) {
        activateTab(currentRole === 'agent' ? 'meetings' : 'pipeline'); // the Agent has no Pipeline tab
        openDealModal(item.dataset.deal);
      } else if (item.dataset.type === 'reschedule_requested') {
        activateTab('meetings'); // Zoom-only meeting: no deal to open, the Reschedule button lives here
      }
    }));
  });
  // Marking done doesn't delete it — it moves to the Old tab as history.
  $$('#notif-list .notif-done-btn').forEach((btn) => {
    btn.addEventListener('click', guardClick(btn, async (e) => {
      e.stopPropagation();
      await api(`/api/notifications/${btn.dataset.id}/done`, { method: 'POST' });
      refreshNotifCount();
      renderNotifDropdown();
    }));
  });
}

$$('.notif-tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    notifTab = tab.dataset.notifTab;
    notifPage = 1;
    renderNotifDropdown();
  });
});
$('#notif-prev').addEventListener('click', (e) => { e.stopPropagation(); notifPage--; renderNotifDropdown(); });
$('#notif-next').addEventListener('click', (e) => { e.stopPropagation(); notifPage++; renderNotifDropdown(); });

$('#notif-bell').addEventListener('click', async () => {
  const dd = $('#notif-dropdown');
  dd.hidden = !dd.hidden;
  if (!dd.hidden) {
    notifTab = 'new'; // always open on what needs attention...
    notifPage = 1; // ...and on the newest of it
    await renderNotifDropdown();
  }
});

$('#notif-mark-all').addEventListener('click', guardClick($('#notif-mark-all'), async (e) => {
  e.stopPropagation();
  await api('/api/notifications/read-all', { method: 'POST', body: JSON.stringify({ role: currentRole }) });
  renderNotifDropdown();
  refreshNotifCount();
}));

document.addEventListener('click', (e) => {
  if (!e.target.closest('.notif-wrap')) $('#notif-dropdown').hidden = true;
});

// =====================================================================
// SUMMARY (Agent: month calendar + next meetings. Caller: reschedule requests + month calendar)
// =====================================================================
function fmtTime(iso) {
  return sgTime(iso);
}

// One card's fetch failing (or the server being mid-restart) must never
// leave the others stuck on "Loading..." forever — each card fails on its
// own and offers a manual retry instead of the whole tab hanging.
function withRetry(el, fn) {
  return fn().catch((err) => {
    console.error(err);
    el.innerHTML = '<div class="empty">Couldn\'t load this — <a href="#" data-retry>retry</a>.</div>';
    el.querySelector('[data-retry]')?.addEventListener('click', (e) => {
      e.preventDefault();
      el.innerHTML = 'Loading…';
      withRetry(el, fn);
    });
  });
}

function escapeHtml(text) {
  return String(text ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Anything someone typed, or another service sent (a contact's name, a Zoom meeting's title, a calendar event, a
// link) is TEXT, never page markup: it goes through escapeHtml before it is placed in the page, and a link only
// ever becomes clickable if it is an ordinary web address — not "javascript:…" or similar.
function safeUrl(url) {
  try {
    const u = new URL(String(url ?? ''));
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : '#';
  } catch {
    return '#';
  }
}
const linkHref = (url) => escapeHtml(safeUrl(url));

// Caller's Summary: what Arron has asked to move and why. Deal meetings open
// the deal to pick a new time; Zoom-only ones live in the Meetings tab.
async function renderRequestsCard() {
  const el = $('#requests-body');
  await withRetry(el, async () => {
    const items = await api('/api/summary/reschedule-requests');
    if (!items.length) {
      el.innerHTML = '<div class="empty">No reschedule requests from your Agents.</div>';
      return;
    }
    el.innerHTML = items
      .map(
        (r, i) => `
      <div class="request-item" data-idx="${i}">
        <div class="request-top">
          <span class="request-name">${escapeHtml(r.name)}</span>
          <span class="request-when">${r.scheduled_at ? fmtWhen(r.scheduled_at) : ''}</span>
        </div>
        <div class="request-remark">${r.remark ? `“${escapeHtml(r.remark)}”` : '<em>No reason given</em>'}</div>
        <div class="request-foot">
          <span class="request-by">${escapeHtml(r.requested_by || 'Agent')} · ${fmtWhen(r.requested_at)}</span>
          <span class="request-actions">
            ${
              r.kind === 'deal'
                ? '<button class="request-open primary">Reschedule</button>'
                : '<button class="request-meetings">Open in Meetings</button><button class="request-done">Mark as done</button>'
            }
          </span>
        </div>
      </div>`
      )
      .join('');
    $$('#requests-body .request-item').forEach((row) => {
      const r = items[Number(row.dataset.idx)];
      row.querySelector('.request-open')?.addEventListener('click', () => openDealModal(r.deal_id));
      row.querySelector('.request-meetings')?.addEventListener('click', () => activateTab('meetings'));
      const doneBtn = row.querySelector('.request-done');
      doneBtn?.addEventListener('click', guardClick(doneBtn, async () => {
        await api(`/api/notifications/${r.notification_id}/done`, { method: 'POST' });
        renderRequestsCard();
        refreshNotifCount();
      }));
    });
  });
}

// ---------- Month calendar (Summary, both roles) ----------
// The calendar grid works in plain calendar dates (a local Date is used only as
// a container for year/month/day) — what makes them Singapore's is that "today"
// and the day each meeting sits on both come from time.js, not from the device.
const sgMonthStart = () => {
  const t = sgToday();
  return new Date(t.y, t.m - 1, 1);
};
let calendarMonth = sgMonthStart();
const WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
// Every event of a day is listed; a busy day's list scrolls inside its own cell (see .cal-day-events).

function sameDay(a, b) {
  return a.toDateString() === b.toDateString();
}

// Zoom-only meetings have no deal to open a modal for — Join is the only
// thing to do with them, so a click just opens the link instead.
function openCalendarMeeting(meeting) {
  if (meeting.source === 'google') {
    if (meeting.external_url) window.open(safeUrl(meeting.external_url), '_blank', 'noopener');
    return;
  }
  if (meeting.source === 'zoom') {
    if (meeting.zoom_link) window.open(safeUrl(meeting.zoom_link), '_blank', 'noopener');
  } else {
    openDealModal(meeting.deal_id || meeting.id); // earlier meetings open their deal
  }
}

async function renderCalendarUpcoming() {
  const el = $('#calendar-upcoming-list');
  const heading = $('#calendar-upcoming-heading');
  await withRetry(el, async () => {
    const all = await api('/api/meetings?when=upcoming');
    if (!all.length) {
      heading.textContent = 'Upcoming';
      el.innerHTML = '<div class="empty">Nothing coming up.</div>';
      return;
    }
    // Just the nearest upcoming date's meetings — one meeting there shows
    // one, two shows two, rather than padding out to a fixed count.
    const nearestDay = sgDayKey(all[0].scheduled_at);
    const upcoming = all.filter((m) => sgDayKey(m.scheduled_at) === nearestDay);
    heading.textContent = `Upcoming — ${sgDate(all[0].scheduled_at, { weekday: 'long', month: 'short', day: 'numeric' })}`;
    el.innerHTML = upcoming
      .map((m) => {
        const isZoomOnly = m.source === 'zoom';
        const name = isZoomOnly ? m.title : m.contact?.name ? `Call with ${m.contact.name}` : 'Meeting';
        const waLink =
          !isZoomOnly && m.contact?.phone
            ? whatsappLink(m.contact.phone, confirmMeetingMessage(m.contact.name, m.scheduled_at, m.zoom_link))
            : null;
        return `
        <div class="upcoming-item" data-idx="${upcoming.indexOf(m)}">
          <span class="u-when">${fmtTime(m.scheduled_at)}</span>
          <span class="u-name">${escapeHtml(name)}</span>
          ${waLink ? `<a href="${waLink}" target="_blank" rel="noopener" class="u-whatsapp">${sendLabel()}</a>` : ''}
          ${m.zoom_link ? `<a href="${linkHref(m.zoom_link)}" target="_blank" rel="noopener" class="u-join">Join</a>` : ''}
        </div>`;
      })
      .join('');
    $$('#calendar-upcoming-list .upcoming-item').forEach((item) => {
      item.addEventListener('click', (e) => {
        if (e.target.closest('.u-join') || e.target.closest('.u-whatsapp')) return;
        openCalendarMeeting(upcoming[Number(item.dataset.idx)]);
      });
    });
  });
}

async function renderCalendarCard() {
  const grid = $('#calendar-grid');
  $('#calendar-month-label').textContent = calendarMonth.toLocaleDateString(undefined, {
    month: 'long',
    year: 'numeric',
  });
  await withRetry(grid, async () => {
    const monthParam = `${calendarMonth.getFullYear()}-${String(calendarMonth.getMonth() + 1).padStart(2, '0')}`;
    renderAgentFilter($('#calendar-agent-filter'));
    const meetings = await api(`/api/summary/month?month=${monthParam}${agentsQuery()}`);
    const byDay = {};
    meetings.forEach((m) => {
      // Which Singapore day it falls on. (An all-day event is stored as noon UTC,
      // which is 8pm the same date in Singapore, so it lands on its own date too.)
      const sp = sgParts(m.scheduled_at);
      const d = new Date(sp.y, sp.m - 1, sp.d);
      if (d.getMonth() !== calendarMonth.getMonth() || d.getFullYear() !== calendarMonth.getFullYear()) return;
      (byDay[d.getDate()] = byDay[d.getDate()] || []).push(m);
    });
    Object.values(byDay).forEach((list) =>
      list.sort((a, b) => (b.all_day ? 1 : 0) - (a.all_day ? 1 : 0) || new Date(a.scheduled_at) - new Date(b.scheduled_at))
    );

    const firstOfMonth = new Date(calendarMonth.getFullYear(), calendarMonth.getMonth(), 1);
    const daysInMonth = new Date(calendarMonth.getFullYear(), calendarMonth.getMonth() + 1, 0).getDate();
    const leadingBlanks = firstOfMonth.getDay();
    const sgt = sgToday();
    const today = new Date(sgt.y, sgt.m - 1, sgt.d);

    let cells = WEEKDAY_LABELS.map((w) => `<div class="cal-weekday">${w}</div>`).join('');
    for (let i = 0; i < leadingBlanks; i++) cells += '<div class="cal-day empty"></div>';
    for (let day = 1; day <= daysInMonth; day++) {
      const cellDate = new Date(calendarMonth.getFullYear(), calendarMonth.getMonth(), day);
      const dayMeetings = byDay[day] || [];
      const visible = dayMeetings;
      const classes = ['cal-day'];
      if (sameDay(cellDate, today)) classes.push('today');
      const eventsHtml = visible
        .map((m, i) => {
          const isZoomOnly = m.source === 'zoom';
          const isGoogle = m.source === 'google';
          const name = isZoomOnly || isGoogle ? m.title : m.contact?.name || 'Meeting';
          const past = new Date(m.scheduled_at).getTime() <= Date.now();
          // Hovering shows the whole entry, since a long title can be cut to fit the day box.
          const fullText = `${m.all_day ? '' : `${fmtTime(m.scheduled_at)} `}${name}${m.agent_name && currentRole === 'caller' && multiAgent() ? ` (${m.agent_name})` : ''}${m.outcome ? ` — ${outcomeLabel(m.outcome)}` : ''}`;
          const tip = ` title="${escapeHtml(fullText)}"`;
          const cls = ['cal-event', past ? 'past' : '', isGoogle ? 'google' : ''].filter(Boolean).join(' ');
          const time = m.all_day ? '' : `${fmtTime(m.scheduled_at)} `;
          // With several Agents, each one's meetings carry their colour down the left edge.
          const colour = currentRole === 'caller' && multiAgent() && m.agent_id ? ` style="border-left:3px solid ${agentColor(m.agent_id)}"` : '';
          const who = m.agent_name && currentRole === 'caller' && multiAgent() ? `${m.agent_name} · ` : '';
          return `<div class="${cls}" data-day="${day}" data-idx="${i}"${tip}${colour}>${time}${escapeHtml(name)}${who ? ` <span class="cal-who">(${escapeHtml(m.agent_name)})</span>` : ''}</div>`;
        })
        .join('');
      cells += `
        <div class="${classes.join(' ')}">
          <span class="cal-day-num">${day}</span>
          <div class="cal-day-events" tabindex="${visible.length > 3 ? 0 : -1}" aria-label="Events on day ${day}">
            ${eventsHtml}
          </div>
        </div>`;
    }
    grid.style.setProperty('--cal-rows', Math.ceil((leadingBlanks + daysInMonth) / 7)); // 5 or 6 weeks: the day boxes share the screen height
    grid.innerHTML = cells;
    const legend = $('#calendar-legend');
    const showLegend = currentRole === 'caller' && GOOGLE_STATUS.connected && !GOOGLE_STATUS.needs_reconnect;
    legend.hidden = !showLegend;
    if (showLegend) {
      legend.innerHTML = '<span><i class="lg lg-zoom"></i>Zoom &amp; CRM meetings</span><span><i class="lg lg-google"></i>Google Calendar</span>';
    }

    $$('#calendar-grid .cal-event').forEach((chip) => {
      const meeting = (byDay[Number(chip.dataset.day)] || [])[Number(chip.dataset.idx)];
      if (!meeting) return;
      chip.addEventListener('click', () => openCalendarMeeting(meeting));
    });
  });
}

$('#cal-prev').addEventListener('click', () => {
  calendarMonth = new Date(calendarMonth.getFullYear(), calendarMonth.getMonth() - 1, 1);
  renderCalendarCard();
});
$('#cal-next').addEventListener('click', () => {
  calendarMonth = new Date(calendarMonth.getFullYear(), calendarMonth.getMonth() + 1, 1);
  renderCalendarCard();
});
$('#cal-today').addEventListener('click', () => {
  calendarMonth = sgMonthStart();
  renderCalendarCard();
});

async function renderSummaryTab() {
  if (currentRole === 'agent') {
    await Promise.all([renderCalendarUpcoming(), renderCalendarCard()]);
  } else {
    await Promise.all([renderRequestsCard(), renderCalendarCard()]);
  }
}

// =====================================================================
// MEETINGS (every scheduled deal, independent of pipeline stage)
// =====================================================================
let meetingsWhen = 'upcoming'; // opens on what's coming; Past, then All, follow
let meetingsSortAsc = true;

const AVATAR_COLORS = ['#2563eb', '#16a34a', '#d97706', '#dc2626', '#7c3aed', '#0891b2'];

function initials(name) {
  const parts = (name || '?').trim().split(/\s+/);
  return parts.slice(0, 2).map((w) => w[0]?.toUpperCase() || '').join('') || '?';
}

function avatarColor(name) {
  let hash = 0;
  for (const ch of name || '') hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return AVATAR_COLORS[hash % AVATAR_COLORS.length];
}

function avatarHtml(name) {
  return `<span class="avatar" style="background:${avatarColor(name || '')}" title="${escapeHtml(name || 'Unassigned')}">${escapeHtml(initials(name))}</span>`;
}

function fmtDateOnly(iso) {
  return sgDate(iso, { month: 'short', day: 'numeric', year: 'numeric' });
}

// Outcomes saved before the rename still say "Schedule another meeting" in their stored label,
// so show the current name by key.
const OUTCOME_LABELS = { not_interested: 'Not interested', follow_up: 'Interested' };
const outcomeLabel = (o) => OUTCOME_LABELS[o?.key] || o?.label || '';

// Browsers without CSS field-sizing keep a dropdown as wide as its longest option, which leaves a gap
// beside shorter choices ("Attended"). Size those to the chosen word instead.
function fitSelect(sel) {
  if (CSS.supports?.('field-sizing', 'content')) return;
  const probe = document.createElement('span');
  const cs = getComputedStyle(sel);
  probe.style.cssText = `position:absolute;visibility:hidden;white-space:nowrap;font:${cs.font}`;
  probe.textContent = sel.options[sel.selectedIndex]?.text || '';
  document.body.appendChild(probe);
  sel.style.width = `${Math.ceil(probe.getBoundingClientRect().width) + 46}px`; // text + padding both sides
  probe.remove();
}
function fitSelects(root = document) {
  // (the dropdown in a Meetings row is deliberately one fixed size; see style.css)
  root.querySelectorAll('.mactions select, .attend-select-modal, .inline-zoom-action select').forEach((sel) => {
    fitSelect(sel);
    if (!sel.dataset.fit) {
      sel.dataset.fit = '1';
      sel.addEventListener('change', () => fitSelect(sel));
    }
  });
}

// A short confirmation that fades by itself, for actions that otherwise show no sign of having worked.
let toastTimer;
function showToast(message) {
  let el = $('#toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    el.className = 'toast';
    el.setAttribute('role', 'status');
    document.body.appendChild(el);
  }
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
}

// Did the interview happen? The Agent answers per meeting, on any that has already started,
// and can change it later. The Analytics page counts from this.
function attendanceSelectHtml(d, cls = 'attend-select') {
  const v = d.attendance || '';
  const opt = (val, label) => `<option value="${val}"${v === val ? ' selected' : ''}>${label}</option>`;
  return `<select class="${cls}" data-id="${d.id}" title="Did this interview happen? Feeds your Analytics.">${opt('', 'Attendance…')}${opt('attended', 'Attended')}${opt('not_attended', 'Not attended')}</select>`;
}

// The dropdown plus its Update button. Choosing only changes the dropdown; the answer is saved
// (and "saved" shown) when Update is pressed. The button stays greyed out until something differs.
function attendanceControlHtml(d, selectCls, btnCls, btnLabel) {
  return `<span class="attend-wrap">${attendanceSelectHtml(d, selectCls)}<button type="button" class="${btnCls}" data-id="${d.id}" disabled>${btnLabel}</button></span>`;
}

function bindAttendance(root, selectSel, btnSel, getMeeting, afterSave) {
  root.querySelectorAll(selectSel).forEach((sel) => {
    const btn = sel.parentElement.querySelector(btnSel);
    const d = getMeeting(sel);
    const sync = () => {
      btn.disabled = sel.value === (d.attendance || '');
    };
    sel.addEventListener('click', (e) => e.stopPropagation());
    btn.addEventListener('click', (e) => e.stopPropagation());
    sel.addEventListener('change', sync);
    btn.addEventListener('click', guardClick(btn, async () => {
      if (await saveAttendance(sel, d)) afterSave?.();
      setTimeout(sync, 50); // after guardClick re-enables the button, so a saved answer leaves it greyed out
    }));
  });
}

// What to send for a meeting row/deal: the server works out the rest itself.
function attendancePayload(d, status) {
  const base = { status: status || 'unset' };
  if (d.source === 'zoom') return { ...base, kind: 'zoom', zoom_id: String(d.id).replace('zoom-', ''), scheduled_at: d.scheduled_at };
  if (d.source === 'history') return { ...base, kind: 'history', deal_id: d.deal_id, index: Number(String(d.id).split('-')[2]) };
  return { ...base, kind: 'deal', deal_id: d.id };
}

// Returns true when saved.
async function saveAttendance(select, d) {
  const previous = d.attendance || '';
  select.disabled = true;
  try {
    await api('/api/attendance', { method: 'POST', body: JSON.stringify(attendancePayload(d, select.value)) });
    d.attendance = select.value || null;
    showToast('Attendance updated');
    return true;
  } catch (err) {
    select.value = previous;
    alert(err.message);
    return false;
  } finally {
    select.disabled = false;
  }
}

async function renderMeetingsTab() {
  $('#tab-meetings').classList.toggle('agent-attendance', currentRole === 'agent'); // room for dropdown + Update side by side
  renderAgentFilter($('#meetings-agent-filter'));
  const deals = await api(`/api/meetings?when=${meetingsWhen}${agentsQuery()}`);
  if (!meetingsSortAsc) deals.reverse();
  const hasZoomOnly = deals.some((d) => d.source === 'zoom');
  if (hasZoomOnly) await ensureFollowupOutcomes();
  const body = $('#meetings-body');
  if (!deals.length) {
    body.innerHTML = '<div class="empty" style="padding:16px">No meetings here.</div>';
    return;
  }
  body.innerHTML = deals
    .map((d) => {
      const isZoomOnly = d.source === 'zoom';
      const isHistory = d.source === 'history'; // an earlier meeting on a deal, replaced by a newer booking
      const isPast = new Date(d.scheduled_at).getTime() <= Date.now();
      const name = isZoomOnly ? d.title : d.contact?.name ? `Call with ${d.contact.name}` : 'Meeting';
      const flags =
        (d.reschedule_requested
          ? `<span class="badge-warning" title="${escapeHtml(d.reschedule_requested.remark)}">Reschedule requested</span>`
          : '') + (d.outcome ? `<span class="badge-outcome">${escapeHtml(outcomeLabel(d.outcome))}</span>` : '');
      // A Caller of a team with several Agents sees whose meeting each one is.
      const agentChip =
        currentRole === 'caller' && multiAgent() && d.agent_name
          ? `<div class="mt-agent" style="--c:${agentColor(d.agent_id)}"><i></i>${escapeHtml(d.agent_name)}</div>`
          : '';
      return `
      <div class="meetings-row${isPast ? ' is-past' : ''}" data-id="${d.id}" ${isHistory ? `data-deal-id="${d.deal_id}"` : ''} ${isZoomOnly ? 'data-zoom-only="1"' : ''}>
        <div class="mt-name">${escapeHtml(name)}${agentChip}${flags ? `<div class="mt-flags">${flags}</div>` : ''}</div>
        <div class="mt-join">${
          isHistory
            ? ''
            : d.zoom_link
            ? `<a href="${linkHref(d.zoom_link)}" target="_blank" rel="noopener" class="join-btn">Join</a>`
            : '<span class="join-btn join-disabled">Join</span>'
        }</div>
        <div class="mt-date"><div>${fmtDateOnly(d.scheduled_at)}</div><div class="mt-time">${fmtTime(d.scheduled_at)}</div></div>
        <div class="mt-attendee">${isZoomOnly ? '' : avatarHtml(d.contact?.name)}</div>
        <div class="mt-owner">${isZoomOnly ? '<span class="hint">Zoom</span>' : avatarHtml(d.owner)}</div>
        <div class="mt-actions">${currentRole === 'agent' && isPast ? attendanceControlHtml(d, 'attend-select', 'attend-update', 'Update') : ''}${
          isHistory
            ? ''
            : isZoomOnly
            ? currentRole === 'agent'
              ? // Once a Zoom meeting is over there's nothing left to move, but the outcome can still be logged.
                `${
                  isPast
                    ? ''
                    : `<button class="zoom-resched-request-btn" data-id="${d.id}">${d.reschedule_requested ? 'Edit request' : 'Request reschedule'}</button>`
                }${
                  d.outcome && !d.outcome_editable
                    ? ''
                    : `<button class="zoom-outcome-btn" data-id="${d.id}">${d.outcome ? 'Edit outcome' : 'Log outcome'}</button>`
                }`
              : isPast
              ? ''
              : `<button class="resched-btn" data-id="${d.id}">Reschedule</button>
               <button class="zoom-delete-btn" data-id="${d.id}">Delete meeting</button>`
            : `${
                // Not interested closed the deal and cancelled the real Zoom meeting —
                // sending "confirming our meeting" to someone who said they aren't
                // interested would be actively wrong, so no Send button for it.
                d.contact?.phone && d.stage !== 'lost'
                  ? `<a href="${whatsappLink(
                      d.contact.phone,
                      confirmMeetingMessage(d.contact.name, d.scheduled_at, d.zoom_link)
                    )}" target="_blank" rel="noopener" class="mt-whatsapp-btn">${sendLabel()}</a>`
                  : ''
              }${
                currentRole === 'agent'
                  ? ''
                  : `<button class="resched-btn" data-id="${d.id}">Reschedule</button>
               <button class="crm-delete-btn" data-id="${d.id}">Delete meeting</button>`
              }`
        }</div>
      </div>`;
    })
    .join('');
  $$('#meetings-body .meetings-row').forEach((row) => {
    row.addEventListener('click', (e) => {
      if (row.dataset.zoomOnly) return; // no linked deal to open
      if (
        e.target.closest('.join-btn') ||
        e.target.closest('.resched-btn') ||
        e.target.closest('.inline-resched') ||
        e.target.closest('.mt-whatsapp-btn') ||
        e.target.closest('.crm-delete-btn') ||
        e.target.closest('.attend-wrap')
      )
        return;
      openDealModal(row.dataset.dealId || row.dataset.id);
    });
  });
  fitSelects($('#meetings-body'));
  bindAttendance($('#meetings-body'), '.attend-select', '.attend-update', (sel) => deals.find((x) => String(x.id) === sel.dataset.id));
  // Zoom-only meetings (booked directly in Zoom, not via the CRM pipeline)
  // have no deal to attach state to — both actions just raise a
  // notification instead of changing anything server-side for the meeting.
  $$('#meetings-body .zoom-resched-request-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const row = btn.closest('.meetings-row');
      if (row.querySelector('.inline-zoom-action')) return;
      const meeting = deals.find((d) => String(d.id) === btn.dataset.id);
      const existing = meeting?.reschedule_requested;
      const zoomId = btn.dataset.id.replace('zoom-', '');
      const form = document.createElement('div');
      form.className = 'inline-zoom-action';
      form.innerHTML = `
        <input type="text" class="iza-remark" placeholder="Reason (e.g. running late, need to push)" style="flex:1" value="${escapeHtml(existing?.remark || '')}" />
        <button class="iza-save primary">${existing ? 'Update' : 'Send'}</button>
        ${existing ? '<button class="iza-withdraw danger">Withdraw</button>' : ''}
        <button class="iza-cancel">Cancel</button>
      `;
      row.appendChild(form);
      inlineFormOpened();
      const close = () => {
        inlineFormClosed();
        form.remove();
      };
      form.querySelector('.iza-cancel').addEventListener('click', (ev) => {
        ev.stopPropagation();
        close();
      });
      const withdrawBtn = form.querySelector('.iza-withdraw');
      withdrawBtn?.addEventListener('click', guardClick(withdrawBtn, async (ev) => {
        ev.stopPropagation();
        await api(`/api/zoom-meetings/${zoomId}/request-reschedule`, {
          method: 'DELETE',
          body: JSON.stringify({ topic: meeting?.title }),
        });
        close();
        renderMeetingsTab();
      }));
      const izaSaveBtn = form.querySelector('.iza-save');
      izaSaveBtn.addEventListener('click', guardClick(izaSaveBtn, async (ev) => {
        ev.stopPropagation();
        const remark = form.querySelector('.iza-remark').value.trim();
        if (!remark) return;
        await api(`/api/zoom-meetings/${zoomId}/request-reschedule`, {
          method: 'POST',
          body: JSON.stringify({
            remark,
            requested_by: currentUser(),
            topic: meeting?.title,
            scheduled_at: meeting?.scheduled_at,
          }),
        });
        close();
        renderMeetingsTab();
      }));
    });
  });
  $$('#meetings-body .zoom-outcome-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const row = btn.closest('.meetings-row');
      if (row.querySelector('.inline-zoom-action')) return;
      const meeting = deals.find((d) => String(d.id) === btn.dataset.id);
      const existing = meeting?.outcome;
      const form = document.createElement('div');
      form.className = 'inline-zoom-action';
      form.innerHTML = `
        <select class="iza-outcome">${FOLLOWUP_OUTCOMES_CACHE.map(
          (o) => `<option value="${o.key}"${existing?.key === o.key ? ' selected' : ''}>${o.label}</option>`
        ).join('')}</select>
        <input type="text" class="iza-note" placeholder="Notes (optional)" style="flex:1" value="${escapeHtml(existing?.note || '')}" />
        <button class="iza-save primary">${existing ? 'Update' : 'Save'}</button>
        <button class="iza-cancel">Cancel</button>
      `;
      row.appendChild(form);
      inlineFormOpened();
      form.querySelector('.iza-cancel').addEventListener('click', (ev) => {
        ev.stopPropagation();
        inlineFormClosed();
        form.remove();
      });
      const izaOutcomeSaveBtn = form.querySelector('.iza-save');
      izaOutcomeSaveBtn.addEventListener('click', guardClick(izaOutcomeSaveBtn, async (ev) => {
        ev.stopPropagation();
        const outcome = form.querySelector('.iza-outcome').value;
        const note = form.querySelector('.iza-note').value.trim();
        const zoomId = btn.dataset.id.replace('zoom-', '');
        await api(`/api/zoom-meetings/${zoomId}/outcome`, {
          method: 'POST',
          body: JSON.stringify({
            outcome,
            note,
            made_by: currentUser(),
            topic: meeting?.title,
            scheduled_at: meeting?.scheduled_at,
          }),
        });
        inlineFormClosed();
        form.remove();
        renderMeetingsTab();
      }));
    });
  });
  $$('#meetings-body .crm-delete-btn').forEach((btn) => {
    btn.addEventListener('click', guardClick(btn, async (e) => {
      e.stopPropagation();
      const meeting = deals.find((d) => String(d.id) === btn.dataset.id);
      if (!confirm(`Delete the meeting with ${meeting?.contact?.name || 'this contact'}? This cancels the Zoom meeting and removes it from the calendar. The contact stays.`)) return;
      await api(`/api/deals/${btn.dataset.id}/meeting`, { method: 'DELETE', body: JSON.stringify({ changed_by: currentUser() }) });
      renderMeetingsTab();
    }));
  });
  $$('#meetings-body .zoom-delete-btn').forEach((btn) => {
    btn.addEventListener('click', guardClick(btn, async (e) => {
      e.stopPropagation();
      const meeting = deals.find((d) => String(d.id) === btn.dataset.id);
      if (!confirm(`Delete "${meeting?.title || 'this meeting'}"? This cancels it in Zoom for everyone invited.`)) return;
      const zoomId = btn.dataset.id.replace('zoom-', '');
      await api(`/api/zoom-meetings/${zoomId}`, {
        method: 'DELETE',
        body: JSON.stringify({ deleted_by: currentUser(), topic: meeting?.title, scheduled_at: meeting?.scheduled_at, agent_id: meeting?.agent_id }),
      });
      renderMeetingsTab();
    }));
  });
  // A real <input type="datetime-local"> instead of window.prompt() — prompt()
  // isn't available in every embedding context (confirmed failing in some),
  // so this quick action can't depend on it.
  $$('#meetings-body .resched-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const row = btn.closest('.meetings-row');
      if (row.querySelector('.inline-resched')) return;
      const form = document.createElement('div');
      form.className = 'inline-resched';
      form.innerHTML = `
        <input type="datetime-local" class="ir-time" title="Singapore time" />
        <span class="hint tz-hint">Singapore time</span>
        <button class="ir-save primary">Save</button>
        <button class="ir-cancel">Cancel</button>
      `;
      row.appendChild(form);
      inlineFormOpened();
      form.querySelector('.ir-cancel').addEventListener('click', (ev) => {
        ev.stopPropagation();
        inlineFormClosed();
        form.remove();
      });
      const irSaveBtn = form.querySelector('.ir-save');
      irSaveBtn.addEventListener('click', guardClick(irSaveBtn, async (ev) => {
        ev.stopPropagation();
        const val = form.querySelector('.ir-time').value;
        if (!val) return;
        const zoomOnly = String(btn.dataset.id).startsWith('zoom-');
        const meeting = zoomOnly ? deals.find((d) => String(d.id) === btn.dataset.id) : null;
        const moved = await api(
          zoomOnly
            ? `/api/zoom-meetings/${btn.dataset.id.replace('zoom-', '')}/reschedule`
            : `/api/deals/${btn.dataset.id}/reschedule`,
          {
            method: 'POST',
            body: JSON.stringify({
              scheduled_at: sgInputToISO(val),
              scheduled_local: val,
              changed_by: currentUser(),
              topic: meeting?.title,
              agent_id: meeting?.agent_id, // whose Zoom a Zoom-only meeting is on
            }),
          }
        );
        if (moved?.calendar_warning) alert(moved.calendar_warning);
        inlineFormClosed();
        renderMeetingsTab();
      }));
    });
  });
}

$$('.meet-subtab').forEach((btn) => {
  btn.addEventListener('click', () => {
    $$('.meet-subtab').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    meetingsWhen = btn.dataset.when;
    renderMeetingsTab();
  });
});

$('#meetings-sort').addEventListener('click', () => {
  meetingsSortAsc = !meetingsSortAsc;
  $('#meetings-sort').textContent = meetingsSortAsc ? '↑ Oldest first' : '↓ Newest first';
  renderMeetingsTab();
});

// =====================================================================
// PIPELINE
// =====================================================================
let STAGES_CACHE = [];

async function renderPipelineTab() {
  if (!STAGES_CACHE.length) STAGES_CACHE = await api('/api/stages');

  const next = await api('/api/deals/next');
  const nextCard = $('#next-card');
  nextCard.innerHTML = next
    ? `<strong>Next up:</strong> ${escapeHtml(next.contact?.name || '')} — ${fmtWhen(next.scheduled_at)}<br/>${
        next.zoom_link ? `Zoom: ${escapeHtml(next.zoom_link)}` : ''
      }`
    : 'No upcoming scheduled meetings.';

  const deals = await api('/api/deals');
  const board = $('#board');
  board.innerHTML = '';

  STAGES_CACHE.forEach((stage) => {
    const col = document.createElement('div');
    col.className = 'board-col';
    col.dataset.stage = stage.key;
    const inStage = deals.filter((d) => d.stage === stage.key);
    col.innerHTML = `<div class="board-col-head"><span>${stage.label}</span><span>${inStage.length}</span></div>`;

    col.addEventListener('dragover', (e) => { e.preventDefault(); col.classList.add('drag-over'); });
    col.addEventListener('dragleave', () => col.classList.remove('drag-over'));
    col.addEventListener('drop', async (e) => {
      e.preventDefault();
      col.classList.remove('drag-over');
      const dealId = e.dataTransfer.getData('text/plain');
      if (!dealId) return;
      await api(`/api/deals/${dealId}/stage`, {
        method: 'POST',
        body: JSON.stringify({ stage: stage.key, changed_by: currentUser() }),
      });
      refresh();
    });

    inStage.forEach((deal) => col.appendChild(dealCard(deal)));
    board.appendChild(col);
  });
}

function dealCard(deal) {
  const card = document.createElement('div');
  card.className = 'deal-card';
  card.draggable = true;
  card.dataset.id = deal.id;
  card.innerHTML = `
    <div class="dname">${escapeHtml(deal.contact?.name || 'unknown')}</div>
    <div class="dwhen">${deal.stage === 'meeting_booked' ? fmtWhen(deal.scheduled_at) : ''}</div>
    ${deal.reschedule_requested ? '<div class="badge-warning">Reschedule requested</div>' : ''}
  `;
  card.addEventListener('dragstart', (e) => {
    e.dataTransfer.setData('text/plain', deal.id);
    card.classList.add('dragging');
  });
  card.addEventListener('dragend', () => card.classList.remove('dragging'));
  card.addEventListener('click', () => openDealModal(deal.id));
  return card;
}

let FOLLOWUP_OUTCOMES_CACHE = [];
async function ensureFollowupOutcomes() {
  if (!FOLLOWUP_OUTCOMES_CACHE.length) FOLLOWUP_OUTCOMES_CACHE = await api('/api/followup-outcomes');
  return FOLLOWUP_OUTCOMES_CACHE;
}

async function openDealModal(id, opts = {}) {
  const deal = await api(`/api/deals/${id}`);
  await ensureFollowupOutcomes();
  await loadZoomStatus();
  const contact = deal.contact || {};

  const calendarLinks = deal.scheduled_at
    ? await api(`/api/deals/${id}/calendar-link`).catch(() => null)
    : null;

  // The agent's job is to attend the meeting, not manage the pipeline —
  // give them the essentials (who/how to reach them, the join link) plus a
  // way to flag a reschedule, and leave calling/scheduling/emailing to
  // the caller, who owns those.
  const isAgent = currentRole === 'agent';
  // Remarks left on this meeting, newest first (the server returns the deal's activity log).
  const dealRemarks = (deal.activities || []).filter(
    (a) => a.type === 'note' && (a.meta?.remark || !/ deleted the meeting\.$| set deal value to /.test(a.summary || ''))
  );

  const body = `
    <h2>${escapeHtml(contact.name || '')}</h2>
    <div class="mnotes">${escapeHtml(contact.phone || '')} ${contact.email ? '· ' + escapeHtml(contact.email) : ''}</div>
    ${contact.notes ? `<div class="mnotes c-notes"><span class="c-label">Notes</span> ${escapeHtml(contact.notes)}</div>` : ''}
    ${
      dealRemarks.length
        ? `<div class="c-remarks"><div class="c-label">Remarks</div>${dealRemarks
            .map((r) => `<div class="c-remark">${authorBadge(r.made_by, r.by_role, r.by_id)} <span class="c-label">${fmtWhen(r.at)}</span> ${escapeHtml(r.summary)}</div>`)
            .join('')}</div>`
        : ''
    }
    ${deal.zoom_link ? `<div class="mnotes" style="margin-top:6px">Zoom link: <a href="${linkHref(deal.zoom_link)}" target="_blank" rel="noopener">${escapeHtml(deal.zoom_link)}</a></div>` : ''}
    ${
      opts.justBooked
        ? `<div class="banner-success">Meeting saved.${
            contact.phone ? ` Send ${escapeHtml(contact.name || 'the client')} the details:` : ' There is no phone number on file to text them.'
          }</div>`
        : ''
    }
    ${
      contact.phone && deal.scheduled_at && deal.stage !== 'lost'
        ? `<a href="${whatsappLink(
            contact.phone,
            confirmMeetingMessage(contact.name, deal.scheduled_at, deal.zoom_link)
          )}" target="_blank" rel="noopener" class="whatsapp-btn" style="margin-top:8px">${sendLabel()} to client</a>`
        : ''
    }
    ${
      (deal.past_meetings || []).length
        ? `<div class="mnotes" style="margin-top:8px">Earlier meetings: ${deal.past_meetings
            .map((h) => `${fmtWhen(h.scheduled_at)}${h.outcome ? ` (${escapeHtml(outcomeLabel(h.outcome))})` : ''}`)
            .join(' · ')}</div>`
        : ''
    }
    ${
      deal.outcome
        ? `<div class="mnotes" style="margin-top:8px">Outcome: <strong>${escapeHtml(outcomeLabel(deal.outcome))}</strong>${
            deal.outcome.note ? ` — ${escapeHtml(deal.outcome.note)}` : ''
          } <span class="hint">(${escapeHtml(deal.outcome.logged_by)}, ${fmtWhen(deal.outcome.logged_at)})</span></div>`
        : ''
    }

    ${
      deal.reschedule_requested
        ? `<div class="banner-warning">
            <strong>Reschedule requested</strong> by ${escapeHtml(deal.reschedule_requested.requested_by)} (${fmtWhen(deal.reschedule_requested.requested_at)}):
            <em>"${escapeHtml(deal.reschedule_requested.remark)}"</em>${isAgent ? ' — waiting for the Caller to set a new time.' : ' — pick a new time below to resolve it.'}
          </div>`
        : ''
    }

    ${
      isAgent
        ? ''
        : ['won', 'lost'].includes(deal.stage)
        ? ''
        : `<div class="section-head"><h2>${deal.stage === 'meeting_booked' ? 'Reschedule' : 'Schedule meeting'}</h2>${
            deal.stage === 'meeting_booked' && deal.agent_name && multiAgent() ? `<span class="hint">with ${escapeHtml(deal.agent_name)}</span>` : ''
          }</div>
    <div class="mactions">
      ${
        multiAgent() && deal.stage !== 'meeting_booked'
          ? `<select id="m-agent" aria-label="Which Agent the meeting is with"><option value="">Choose an Agent…</option>${agentRoster()
              .map((a) => `<option value="${a.id}"${deal.agent_id === a.id ? ' selected' : ''}>${escapeHtml(a.name)}${zoomConnectedFor(a.id) ? '' : ' (Zoom not connected)'}</option>`)
              .join('')}</select>`
          : ''
      }
      <input id="m-time" type="datetime-local" title="Singapore time" />
      <span class="hint tz-hint">Singapore time</span>
      <input id="m-zoom" placeholder="Zoom link" value="${escapeHtml(deal.zoom_link || '')}"${zoomConnectedFor(deal.agent_id ?? null) ? ' hidden' : ''} />
      <button id="m-schedule" class="primary">${deal.stage === 'meeting_booked' ? 'Reschedule' : 'Schedule'}</button>
      ${deal.stage === 'meeting_booked' ? '<button id="m-delete-meeting" class="danger">Delete meeting</button>' : ''}
    </div>
    <div id="m-zoom-hint" class="hint"${zoomConnectedFor(deal.agent_id ?? null) ? '' : ' hidden'}>${
      deal.zoom_meeting_id
        ? 'The Zoom meeting will be moved to the new time — same join link.'
        : "A Zoom meeting will be created automatically on the Agent's connected account."
    }</div>
    ${
      calendarLinks
        ? `<div class="mnotes"><a href="${calendarLinks.googleCalendarUrl}" target="_blank" rel="noopener">Add to Google Calendar</a> · <a href="${calendarLinks.icsUrl}">Download .ics</a></div>`
        : ''
    }`
    }

    <div class="section-head"><h2>Remarks</h2><span class="hint">${isAgent ? 'Visible to the Caller' : 'Visible to the Agent'}</span></div>
    <div class="mactions">
      <input id="m-remark" placeholder="Write a remark…" maxlength="1000" style="flex:1" />
      <button id="m-add-remark">Save remark</button>
    </div>

    ${
      !isAgent || !(deal.stage === 'meeting_booked' || deal.reschedule_requested)
        ? ''
        : deal.reschedule_requested
        ? `<div class="section-head"><h2>Reschedule request</h2><span class="hint">You can change or withdraw it until the Caller sets a new time</span></div>
    <div class="mactions">
      <input id="m-resched-remark" value="${escapeHtml(deal.reschedule_requested.remark)}" style="flex:1" />
      <button id="m-request-reschedule">Update request</button>
      <button id="m-withdraw-request" class="danger">Withdraw</button>
    </div>`
        : `<div class="section-head"><h2>Request reschedule</h2><span class="hint">Flags it for the Caller, who sets the new time</span></div>
    <div class="mactions">
      <input id="m-resched-remark" placeholder="Reason (e.g. running late, client asked to push)" style="flex:1" />
      <button id="m-request-reschedule">Send request</button>
    </div>`
    }

    ${
      isAgent && deal.scheduled_at && new Date(deal.scheduled_at).getTime() <= Date.now()
        ? `<div class="section-head"><h2>Interview attendance</h2></div>
    <div class="mactions">${attendanceControlHtml(deal, 'attend-select-modal', 'attend-update-modal primary', 'Update attendance')}</div>`
        : ''
    }

    ${
      isAgent && (deal.stage === 'meeting_booked' || deal.outcome)
        ? `<div class="section-head"><h2>${deal.outcome ? 'Meeting outcome' : 'Meeting follow-up'}</h2></div>
    <div class="mactions">
      <select id="m-followup-outcome">${FOLLOWUP_OUTCOMES_CACHE.map(
        (o) => `<option value="${o.key}"${deal.outcome?.key === o.key ? ' selected' : ''}>${o.label}</option>`
      ).join('')}</select>
      <input id="m-followup-note" placeholder="Notes (optional)" value="${escapeHtml(deal.outcome?.note || '')}" />
      <button id="m-log-followup" class="primary">${deal.outcome ? 'Update outcome' : 'Log outcome'}</button>
    </div>`
        : ''
    }

  `;

  $('#modal-body').innerHTML = body;
  $('#modal-overlay').hidden = false;
  fitSelects($('#modal-body'));
  // Saved: close the window (like the outcome) so it's clear it went through; the toast says so.
  bindAttendance($('#modal-body'), '.attend-select-modal', '.attend-update-modal', () => deal, () => {
    closeModal();
    refresh();
  });

  if ($('#m-add-remark')) {
    $('#m-add-remark').addEventListener('click', guardClick($('#m-add-remark'), async () => {
      const note = $('#m-remark').value.trim();
      if (!note) return;
      await api(`/api/deals/${id}/note`, {
        method: 'POST',
        body: JSON.stringify({ note, changed_by: currentUser() }),
      });
      openDealModal(id);
      showToast('Remark saved');
    }));
  }

  if ($('#m-agent')) {
    // Whether a Zoom link has to be pasted depends on whose Zoom the meeting will be on.
    $('#m-agent').addEventListener('change', (e) => {
      const ok = zoomConnectedFor(e.target.value || null);
      $('#m-zoom').hidden = ok;
      $('#m-zoom-hint').hidden = !ok;
    });
  }

  if ($('#m-schedule')) {
    $('#m-schedule').addEventListener('click', guardClick($('#m-schedule'), async () => {
      const time = $('#m-time').value;
      if (!time) return alert('Pick a time.');
      const zoomInput = $('#m-zoom');
      const agentId = $('#m-agent') ? $('#m-agent').value : deal.agent_id ?? '';
      if (multiAgent() && !agentId) return alert('Choose which Agent this meeting is with.');
      const zoomLink = zoomInput && !zoomInput.hidden ? zoomInput.value.trim() : '';
      if (!zoomConnectedFor(agentId || null) && !zoomLink) {
        const who = agentId ? agentNameOf(Number(agentId)) : null;
        return alert(who ? `${who} has not connected Zoom, so a meeting can't be created on their account. Paste a Zoom link, or ask ${who} to connect Zoom.` : 'Need a Zoom link (or connect Zoom in the top bar to auto-generate one).');
      }
      const endpoint = deal.stage === 'meeting_booked' ? 'reschedule' : 'schedule';
      const payload = { scheduled_at: sgInputToISO(time), scheduled_local: time, changed_by: currentUser() };
      if (agentId) payload.agent_id = Number(agentId);
      if (zoomLink) payload.zoom_link = zoomLink;
      const booked = await api(`/api/deals/${id}/${endpoint}`, { method: 'POST', body: JSON.stringify(payload) });
      if (booked?.calendar_warning) alert(booked.calendar_warning);
      refresh();
      openDealModal(id, { justBooked: true }); // straight on to sending the client the details
    }));
  }

  if ($('#m-delete-meeting')) {
    $('#m-delete-meeting').addEventListener('click', guardClick($('#m-delete-meeting'), async () => {
      if (!confirm('Delete this meeting? This cancels the Zoom meeting and removes it from the calendar — the contact and deal stay.')) return;
      await api(`/api/deals/${id}/meeting`, { method: 'DELETE', body: JSON.stringify({ changed_by: currentUser() }) });
      closeModal(); refresh();
    }));
  }

  if ($('#m-request-reschedule')) {
    $('#m-request-reschedule').addEventListener('click', guardClick($('#m-request-reschedule'), async () => {
      const remark = $('#m-resched-remark').value.trim();
      if (!remark) return alert('Add a short reason.');
      await api(`/api/deals/${id}/request-reschedule`, {
        method: 'POST',
        body: JSON.stringify({ remark, requested_by: currentUser() }),
      });
      openDealModal(id); refresh();
    }));
  }

  if ($('#m-withdraw-request')) {
    $('#m-withdraw-request').addEventListener('click', guardClick($('#m-withdraw-request'), async () => {
      await api(`/api/deals/${id}/request-reschedule`, { method: 'DELETE' });
      openDealModal(id); refresh();
    }));
  }

  if ($('#m-log-followup')) {
    $('#m-log-followup').addEventListener('click', guardClick($('#m-log-followup'), async () => {
      const updating = Boolean(deal.outcome);
      await api(`/api/deals/${id}/followup`, {
        method: 'POST',
        body: JSON.stringify({
          outcome: $('#m-followup-outcome').value,
          note: $('#m-followup-note').value,
          changed_by: currentUser(),
        }),
      });
      // Saved: close the window and say so, rather than redrawing it looking unchanged.
      closeModal();
      refresh();
      showToast(updating ? 'Outcome updated' : 'Outcome saved');
    }));
  }

}

function closeModal() {
  $('#modal-overlay').hidden = true;
  $('#modal-body').innerHTML = '';
}
$('#modal-close').addEventListener('click', closeModal);
$('#modal-overlay').addEventListener('click', (e) => { if (e.target.id === 'modal-overlay') closeModal(); });

// =====================================================================
// CONTACTS
// =====================================================================
async function renderContactsTab(q) {
  const contacts = await api(`/api/contacts${q ? `?q=${encodeURIComponent(q)}` : ''}`);
  const el = $('#contacts-list');
  el.innerHTML = '';
  if (!contacts.length) el.innerHTML = '<div class="empty">No contacts yet.</div>';
  contacts.forEach((c) => {
    const card = document.createElement('div');
    card.className = 'card';
    card.innerHTML = `
      <strong>${escapeHtml(c.name)}</strong>${c.duplicate_phone ? '<span class="dup-tag">Duplicate number</span>' : ''}
      <div class="mnotes">${escapeHtml([c.phone, c.email].filter(Boolean).join(' · ')) || '<em>no phone/email on file</em>'}</div>
      ${c.notes ? `<div class="mnotes c-notes"><span class="c-label">Notes</span> ${escapeHtml(c.notes)}</div>` : ''}
      ${
        (c.remarks || []).length
          ? `<div class="c-remarks">${c.remarks
              .map((r) => `<div class="c-remark">${authorBadge(r.by, r.by_role, r.by_id)} <span class="c-label">${fmtWhen(r.at)}</span> ${escapeHtml(r.text)}</div>`)
              .join('')}</div>`
          : ''
      }
      ${
        currentRole === 'caller' && multiAgent()
          ? c.agent_id
            ? `<div class="mt-agent" style="--c:${agentColor(c.agent_id)}"><i></i>With ${escapeHtml(c.agent_name || 'an Agent')}</div>`
            : `<div class="c-unassigned">Not given to an Agent yet, so no Agent can see this contact.
                ${c.deal_id ? `<select class="c-assign" aria-label="Give this contact to an Agent"><option value="">Give to an Agent…</option>${agentRoster().map((a) => `<option value="${a.id}">${escapeHtml(a.name)}</option>`).join('')}</select>` : ''}</div>`
          : ''
      }
    `;
    const assignSel = card.querySelector('.c-assign');
    if (assignSel) {
      assignSel.addEventListener('change', async () => {
        if (!assignSel.value) return;
        assignSel.disabled = true;
        try {
          await api(`/api/deals/${c.deal_id}/assign`, { method: 'POST', body: JSON.stringify({ agent_id: Number(assignSel.value) }) });
          showToast(`Given to ${agentNameOf(Number(assignSel.value))}`);
          renderContactsTab($('#contact-search').value);
        } catch (err) {
          assignSel.disabled = false;
          assignSel.value = '';
          alert(err.message);
        }
      });
    }
    const actions = document.createElement('div');
    actions.className = 'mactions';
    const editBtn = document.createElement('button');
    editBtn.textContent = 'Edit contact info';
    editBtn.addEventListener('click', () => {
      if (card.querySelector('.inline-edit')) return;
      const form = document.createElement('div');
      form.className = 'inline-edit';
      form.innerHTML = `
        <input class="ie-phone" placeholder="Phone" value="${escapeHtml(c.phone || '')}" />
        <input class="ie-email" placeholder="Email" value="${escapeHtml(c.email || '')}" />
        <input class="ie-notes" placeholder="Notes" value="${escapeHtml(c.notes || '')}" style="flex:1" />
        <button class="ie-save primary">Save</button>
        <button class="ie-cancel">Cancel</button>
        <button class="ie-delete danger">Delete contact</button>
      `;
      card.appendChild(form);
      inlineFormOpened();
      form.querySelector('.ie-cancel').addEventListener('click', () => {
        inlineFormClosed();
        form.remove();
      });
      const ieSaveBtn = form.querySelector('.ie-save');
      ieSaveBtn.addEventListener('click', guardClick(ieSaveBtn, async () => {
        try {
          await api(`/api/contacts/${c.id}`, {
            method: 'PATCH',
            body: JSON.stringify({
              phone: form.querySelector('.ie-phone').value,
              email: form.querySelector('.ie-email').value,
              notes: form.querySelector('.ie-notes').value,
            }),
          });
        } catch (err) {
          if (err.status === 409) return alert(err.message); // number already belongs to another contact
          throw err;
        }
        inlineFormClosed();
        renderContactsTab($('#contact-search').value);
      }));
      // Available to all three roles — unlike adding a contact (Caller's
      // job), removing a bad record is something anyone should be able to do.
      const ieDeleteBtn = form.querySelector('.ie-delete');
      ieDeleteBtn.addEventListener('click', guardClick(ieDeleteBtn, async () => {
        if (
          !confirm(
            `Delete ${c.name}? This cancels any real Zoom meeting they have booked right away — that part can't be undone. The contact and their deal history can be restored afterwards from Contacts → Deleted.`
          )
        )
          return;
        await api(`/api/contacts/${c.id}`, { method: 'DELETE', body: JSON.stringify({ deleted_by: currentUser() }) });
        inlineFormClosed();
        renderContactsTab($('#contact-search').value);
      }));
    });
    const chatLink = whatsappLink(c.phone);
    if (chatLink) {
      const textBtn = document.createElement('a');
      textBtn.className = 'contact-text-btn';
      textBtn.textContent = 'Text';
      textBtn.href = chatLink;
      textBtn.target = '_blank';
      textBtn.rel = 'noopener';
      actions.appendChild(textBtn);
    }
    actions.appendChild(editBtn);

    card.appendChild(actions);
    el.appendChild(card);
  });
}

$('#contact-search').addEventListener('input', (e) => renderContactsTab(e.target.value));

// ---------- Contacts: "All contacts" and "New contact" are separate views ----------
function setContactsView(view) {
  $$('.contacts-subtab').forEach((b) => b.classList.toggle('active', b.dataset.contactsView === view));
  $('#contacts-view-list').hidden = view !== 'list';
  $('#contacts-view-new').hidden = view !== 'new';
  $('#contacts-view-deleted').hidden = view !== 'deleted';
  if (view === 'deleted') renderDeletedContactsTab();
}
$$('.contacts-subtab[data-contacts-view]').forEach((b) => b.addEventListener('click', () => setContactsView(b.dataset.contactsView)));
// "Deleted" isn't Caller-only like "New contact" — restoring a mis-deleted
// contact should work for whichever role notices, same as deleting one does.
$('#contacts-deleted-btn').addEventListener('click', () => setContactsView('deleted'));
$('#contacts-deleted-back').addEventListener('click', () => setContactsView('list'));

// Every soft-deleted contact, each with Restore (brings the contact + its
// deal history back — any real Zoom meeting stays cancelled, see the delete
// confirm's wording) and Delete forever (the old, actually-permanent removal,
// gated behind having deleted it first).
async function renderDeletedContactsTab() {
  const el = $('#contacts-deleted-list');
  el.innerHTML = 'Loading…';
  const contacts = await api('/api/contacts/deleted');
  if (!contacts.length) {
    el.innerHTML = '<div class="empty">Nothing in here.</div>';
    return;
  }
  el.innerHTML = '';
  contacts.forEach((c) => {
    const card = document.createElement('div');
    card.className = 'card';
    card.innerHTML = `
      <strong>${escapeHtml(c.name)}</strong>
      <div class="mnotes">${escapeHtml([c.phone, c.email].filter(Boolean).join(' · ') || 'no phone/email on file')}</div>
      <div class="mnotes">Deleted by ${escapeHtml(c.deleted_by || 'someone')}, ${fmtWhen(c.deleted_at)}</div>
    `;
    const actions = document.createElement('div');
    actions.className = 'mactions';
    const restoreBtn = document.createElement('button');
    restoreBtn.className = 'primary';
    restoreBtn.textContent = 'Restore';
    restoreBtn.addEventListener(
      'click',
      guardClick(restoreBtn, async () => {
        const res = await api(`/api/contacts/${c.id}/restore`, { method: 'POST' });
        if (res.deals_restored) {
          alert(
            `${c.name} is back, with ${res.deals_restored} deal${res.deals_restored > 1 ? 's' : ''}. Any that had a booked meeting will need a fresh one — the Zoom meeting itself couldn't be brought back.`
          );
        }
        renderDeletedContactsTab();
      })
    );
    const purgeBtn = document.createElement('button');
    purgeBtn.className = 'danger';
    purgeBtn.textContent = 'Delete forever';
    purgeBtn.addEventListener(
      'click',
      guardClick(purgeBtn, async () => {
        if (!confirm(`Permanently delete ${c.name}? This erases the contact, their deals and their history for good — there's no undo from here.`)) return;
        await api(`/api/contacts/${c.id}/forever`, { method: 'DELETE' });
        renderDeletedContactsTab();
      })
    );
    actions.append(restoreBtn, purgeBtn);
    card.appendChild(actions);
    el.appendChild(card);
  });
}

// Warn about a duplicate phone number as it's typed (the server enforces it too).
function showPhoneWarning(existing) {
  const box = $('#cf-phone-warning');
  $('#cf-submit').disabled = Boolean(existing);
  if (!existing) {
    box.hidden = true;
    return;
  }
  box.innerHTML = `<strong>${escapeHtml(existing.name)}</strong> already has this number (${escapeHtml(existing.phone)}). <a href="#" id="cf-view-existing">View contact</a>`;
  box.hidden = false;
  $('#cf-view-existing').addEventListener('click', (e) => {
    e.preventDefault();
    $('#contact-search').value = existing.phone;
    setContactsView('list');
    renderContactsTab(existing.phone);
  });
}
let phoneCheckTimer;
$('#contact-form [name=phone]').addEventListener('input', (e) => {
  clearTimeout(phoneCheckTimer);
  const phone = e.target.value.trim();
  if (!phone) return showPhoneWarning(null);
  phoneCheckTimer = setTimeout(async () => {
    try {
      const { existing } = await api(`/api/contacts/duplicate?phone=${encodeURIComponent(phone)}`);
      if (e.target.value.trim() === phone) showPhoneWarning(existing); // ignore stale answers
    } catch (err) {
      console.error(err);
    }
  }, 300);
});

// The Zoom link / hint / button label only matter once a meeting time is picked.
$('#contact-form [name=scheduled_at]').addEventListener('input', (e) => {
  $('#cf-submit').textContent = e.target.value ? 'Add contact & schedule meeting' : 'Add contact';
  renderZoomStatus();
});
$('#contact-form [name=agent_id]').addEventListener('change', renderZoomStatus); // the Zoom link box depends on whose Zoom it is

$('#cf-result-done').addEventListener('click', () => {
  $('#cf-result').hidden = true;
  $('#contact-search').value = '';
  setContactsView('list');
  renderContactsTab();
});

$('#contact-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target;
  const when = form.scheduled_at.value;
  const zoomLink = form.zoom_link.value.trim();
  const agentId = contactFormAgent();
  // With several Agents every contact goes to one, meeting or not: an Agent only sees contacts that are with them.
  if (multiAgent() && !agentId) return alert('Choose which Agent this contact is with.');
  if (when && !zoomConnectedFor(agentId || null) && !zoomLink) {
    const who = agentId ? agentNameOf(Number(agentId)) : null;
    return alert(who ? `${who} has not connected Zoom, so a meeting can't be created on their account. Paste a Zoom link, or ask ${who} to connect Zoom.` : 'Paste a Zoom link for this meeting (Zoom is not connected to create one automatically).');
  }
  let res;
  try {
    res = await api('/api/contacts', {
      method: 'POST',
      body: JSON.stringify({
        name: form.name.value,
        phone: form.phone.value,
        email: form.email.value,
        notes: form.notes.value,
        created_by: currentUser(),
        scheduled_at: when ? sgInputToISO(when) : undefined,
        scheduled_local: when || undefined,
        zoom_link: zoomLink || undefined,
        agent_id: agentId ? Number(agentId) : undefined,
      }),
    });
  } catch (err) {
    if (err.status === 400 && err.body?.error) return alert(err.body.error);
    if (err.status === 409) return showPhoneWarning(err.body.existing); // someone else already has this number
    throw err;
  }
  form.reset();
  showPhoneWarning(null);
  $('#cf-submit').textContent = 'Add contact';
  renderZoomStatus();
  if (res.meeting_error) alert(`Contact added, but the meeting wasn't booked: ${res.meeting_error}\nOpen them from the Pipeline to try scheduling again.`);
  else if (res.deal?.calendar_warning) alert(res.deal.calendar_warning);
  // A meeting was booked with the contact: the Caller sends the client the
  // details first, so offer that now instead of jumping away.
  if (res.deal?.scheduled_at && !res.meeting_error) {
    const send = $('#cf-result-send');
    $('#cf-result-text').textContent = `${res.contact.name} was added and the meeting is booked.`;
    if (res.contact.phone) {
      send.href = whatsappLink(res.contact.phone, confirmMeetingMessage(res.contact.name, res.deal.scheduled_at, res.deal.zoom_link));
      send.textContent = `${sendLabel()} to ${res.contact.name}`;
      send.hidden = false;
    } else {
      send.hidden = true;
      $('#cf-result-text').textContent += ' There is no phone number on file to text them.';
    }
    $('#cf-result').hidden = false;
    return;
  }
  // Back to the list so the new contact is right there (clear any search that would hide it).
  $('#contact-search').value = '';
  setContactsView('list');
  renderContactsTab();
});

$('#import-leads-btn').addEventListener('click', guardClick($('#import-leads-btn'), async () => {
  const res = await api('/api/leads/import', { method: 'POST', body: JSON.stringify({ created_by: currentUser() }) });
  alert(`Imported ${res.imported} new lead(s) as contacts + deals.`);
  renderContactsTab();
  refresh();
}));

// =====================================================================
// ANALYTICS (dependency-free inline SVG charts)
// =====================================================================
// Short forms of the stage labels for the chart's x-axis, where full
// phrases like "Scheduled a Meeting" would crowd narrow bars.
// One colour per pipeline stage, running cool to warm as a deal progresses.
// Bar colours for the two outcomes the agent can log.
const OUTCOME_COLORS = { not_interested: '#f87171', follow_up: '#6366f1' };

// The Agent's numbers, one month at a time: interviews put in the diary, ones he
// actually went to, how many were moved, and how the ones he logged turned out
// (lib/stats.js). Everything is counted in the month it happened.
let analyticsMonth = null; // 'YYYY-MM'; null = this month

const monthName = (key, opts = { month: 'long', year: 'numeric' }) => {
  const [y, m] = key.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString(undefined, opts);
};
const thisMonthKey = () => sgNowMonthKey();
const shiftMonthKey = (key, delta) => {
  const [y, m] = key.split('-').map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
};

async function renderAnalyticsTab() {
  const params = new URLSearchParams({ tz: String(TEAM_TZ_PARAM) });
  if (analyticsMonth) params.set('month', analyticsMonth);
  const a = await api(`/api/analytics?${params}`);
  analyticsMonth = a.month;
  const [selYear, selMonth] = a.month.split('-').map(Number);
  const [curYear, curMonth] = a.current_month.split('-').map(Number);

  $('#analytics-month-label').textContent = monthName(a.month);
  $('#an-today').hidden = a.month === a.current_month;

  // Year and month pickers. The year list grows by itself as years go by; months
  // that haven't happened yet in the current year can't be picked.
  $('#an-year').innerHTML = a.years.map((y) => `<option value="${y}"${y === selYear ? ' selected' : ''}>${y}</option>`).join('');
  $('#an-month').innerHTML = Array.from({ length: 12 }, (_, i) => {
    const label = new Date(2000, i, 1).toLocaleDateString(undefined, { month: 'long' });
    const future = selYear === curYear && i + 1 > curMonth;
    return `<option value="${i + 1}"${i + 1 === selMonth ? ' selected' : ''}${future ? ' disabled' : ''}>${label}</option>`;
  }).join('');

  const prevName = monthName(shiftMonthKey(a.month, -1), { month: 'short' });
  const versus = (now, before) =>
    now === before ? `Same as ${prevName}` : `${now > before ? '▲' : '▼'} ${Math.abs(now - before)} vs ${prevName}`;
  const card = (label, detail, now, before) => `
    <div class="stat-card">
      <div class="sval">${now}</div>
      <div class="slabel">${label}</div>
      <div class="sdetail">${detail}</div>
      <div class="ssub">${versus(now, before)}</div>
    </div>`;
  $('#stat-cards').innerHTML =
    card('Interviews fixed', 'Put in the diary', a.fixed, a.previous.fixed) +
    card('Interviews attended', 'Ones you marked as attended', a.attended, a.previous.attended) +
    card('Interviews rescheduled', 'Ones you flagged for rescheduling', a.rescheduled, a.previous.rescheduled);

  const max = Math.max(1, ...a.outcomes.map((o) => o.count));
  $('#stage-chart').innerHTML = `<div class="stage-bars">${a.outcomes
    .map(
      (o) => `
      <div class="stage-row">
        <div class="stage-label">${o.label}</div>
        <div class="stage-track"><div class="stage-fill" style="width:${(o.count / max) * 100}%;background:${OUTCOME_COLORS[o.key] || '#94a3b8'}"></div></div>
        <div class="stage-count${o.count ? '' : ' zero'}">${o.count}</div>
      </div>`
    )
    .join('')}</div>`;

  // Every month of the chosen year, with a total; click a row to open that month.
  const num = (n) => `<td class="${n ? '' : 'zero'}">${n}</td>`;
  const sum = (key) => a.months.reduce((total, m) => total + m[key], 0);
  $('#months-title').textContent = `Monthly ${selYear}`;
  $('#months-table').innerHTML =
    `<thead><tr><th>Month</th><th>Fixed</th><th>Attended</th><th>Rescheduled</th><th>Not interested</th><th>Interested</th></tr></thead><tbody>${a.months
      .map(
        (m) =>
          `<tr data-month="${m.month}" class="${m.month === a.month ? 'selected' : ''}"><th>${monthName(m.month, { month: 'long' })}</th>${num(m.fixed)}${num(m.attended)}${num(m.rescheduled)}${num(m.not_interested)}${num(m.follow_up)}</tr>`
      )
      .join('')}</tbody><tfoot><tr><th>${selYear} total</th>${num(sum('fixed'))}${num(sum('attended'))}${num(sum('rescheduled'))}${num(sum('not_interested'))}${num(sum('follow_up'))}</tr></tfoot>`;
  $$('#months-table tbody tr').forEach((row) =>
    row.addEventListener('click', () => {
      analyticsMonth = row.dataset.month;
      renderAnalyticsTab();
    })
  );
}

// Picking a year or month: keep the other one, but never land on a month that hasn't happened.
function pickAnalyticsMonth() {
  const year = Number($('#an-year').value);
  let month = Number($('#an-month').value);
  const [curYear, curMonth] = thisMonthKey().split('-').map(Number);
  if (year === curYear && month > curMonth) month = curMonth;
  analyticsMonth = `${year}-${String(month).padStart(2, '0')}`;
  renderAnalyticsTab();
}
$('#an-month').addEventListener('change', pickAnalyticsMonth);
$('#an-year').addEventListener('change', pickAnalyticsMonth);
$('#an-today').addEventListener('click', () => {
  analyticsMonth = null;
  renderAnalyticsTab();
});

// =====================================================================
async function refresh() {
  const active = $('.tab-panel.active').id;
  try {
    if (active === 'tab-summary') await renderSummaryTab();
    if (active === 'tab-pipeline') await renderPipelineTab();
    if (active === 'tab-meetings') await renderMeetingsTab();
    if (active === 'tab-contacts') await renderContactsTab($('#contact-search').value);
    if (active === 'tab-analytics') await renderAnalyticsTab();
  } catch (err) {
    console.error(err);
  }
}

$('#conn-retry').addEventListener('click', () => {
  hideConnBanner();
  refresh();
  refreshNotifCount();
});

// =====================================================================
// LOGIN / TEAMS
// =====================================================================
const AUTH_MODES = {
  login: {
    blurb: 'Log in to your team.',
    submit: 'Log in',
    fields: ['email', 'password', 'login-forgot'],
  },
  create: {
    blurb: 'Start a team: choose how many Callers and Agents it will have, then send them the invite code. Your data stays private to your team.',
    submit: 'Create team',
    fields: ['name', 'team_name', 'role', 'seats', 'email', 'password'],
  },
  join: {
    blurb: 'Your team already made? Enter the invite code they sent you.',
    submit: 'Join team',
    fields: ['name', 'invite_code', 'role', 'email', 'password'],
  },
};
let authMode = 'login';
// Set when someone is logged in but between teams (they just left one): the
// same screen then only asks which team, not who they are.
let teamlessUser = null;

// "Forgot password" has no email to send to — the code goes to whoever else
// is on the team, as a notification, for them to relay out of band. Two
// phases within the same 'forgot' auth mode: ask for the email, then ask for
// the code + a new password.
// When the site can send email (the server says so), the code is emailed straight to the person and nobody else is
// involved; otherwise it appears in teammates' bells as before.
let EMAIL_RESET = false;
fetch('/api/auth/config').then((r) => r.json()).then((c) => (EMAIL_RESET = Boolean(c.email_reset))).catch(() => {});
const FORGOT_PHASES = {
  request: {
    blurb: () =>
      EMAIL_RESET
        ? "Enter the email you signed up with and click Send code. We'll email you a 6-digit code."
        : "Type the email you log in with. It's only used to find your account — no email is sent to you. Click Send code, then ask a teammate to open their bell, find the code, and send it to you.",
    submit: 'Send code',
    fields: ['email'],
  },
  verify: {
    blurb: () =>
      EMAIL_RESET
        ? "We've emailed you a 6-digit code (check your spam folder too). Type it here and choose a new password. The code works for 15 minutes."
        : 'Ask a teammate to open their bell, find the "Password reset code", and send it to you. Type it here and choose a new password. The code works for 15 minutes.',
    submit: 'Reset password',
    fields: ['email', 'reset_code', 'new_password', 'resend'],
  },
};
let forgotPhase = 'request';

function renderForgotPhase() {
  const cfg = FORGOT_PHASES[forgotPhase];
  $$('#auth-form [data-auth-field]').forEach((el) => {
    el.hidden = !cfg.fields.includes(el.dataset.authField);
  });
  $('#auth-code-label').textContent = EMAIL_RESET ? 'Code from your email' : 'Code from your teammate';
  // The email only identifies the account; without email sending, nothing is sent to it.
  $('#auth-email-label').textContent = EMAIL_RESET ? 'Your login email' : 'Your login email (so we know which account)';
  $('#auth-blurb').textContent = cfg.blurb();
  $('#auth-submit').textContent = cfg.submit;
  $('#auth-error').hidden = true;
}

function setAuthMode(mode) {
  authMode = mode;
  $('.auth-tabs').hidden = mode === 'forgot';
  $('#auth-forgot-head').hidden = mode !== 'forgot';
  $('#auth-notice').hidden = true;
  if (mode === 'forgot') {
    forgotPhase = 'request';
    renderForgotPhase();
    return;
  }
  const cfg = AUTH_MODES[mode];
  $('#auth-email-label').textContent = 'Email';
  $$('.auth-tab').forEach((t) => t.classList.toggle('active', t.dataset.authMode === mode));
  const fields = teamlessUser ? cfg.fields.filter((f) => !['email', 'password', 'login-forgot'].includes(f)) : cfg.fields;
  $$('#auth-form [data-auth-field]').forEach((el) => {
    el.hidden = !fields.includes(el.dataset.authField);
  });
  $('.auth-tab[data-auth-mode=login]').hidden = Boolean(teamlessUser);
  $('#auth-who').hidden = !teamlessUser;
  if (teamlessUser) {
    $('#auth-who-text').textContent = `Signed in as ${teamlessUser.name} (${teamlessUser.email}) — not in a team.`;
    $('#auth-form [name=name]').value = $('#auth-form [name=name]').value || teamlessUser.name;
  }
  $('#auth-blurb').textContent = cfg.blurb;
  $('#auth-submit').textContent = cfg.submit;
  $('#auth-form [name=password]').autocomplete = mode === 'login' ? 'current-password' : 'new-password';
  $('#auth-error').hidden = true;
}

function showAuthScreen() {
  $('#app-shell').hidden = true;
  $('#auth-screen').hidden = false;
  setAuthMode('login');
}

function showTeamPicker(info) {
  teamlessUser = info.user;
  $('#app-shell').hidden = true;
  $('#auth-screen').hidden = false;
  setAuthMode('join');
}
$('#auth-logout').addEventListener('click', async () => {
  try {
    await api('/api/auth/logout', { method: 'POST' });
  } finally {
    location.reload();
  }
});

$$('.auth-tab').forEach((tab) => tab.addEventListener('click', () => setAuthMode(tab.dataset.authMode)));
$('#auth-forgot-open').addEventListener('click', () => setAuthMode('forgot'));
$('#auth-forgot-back').addEventListener('click', () => setAuthMode('login'));

// Same request every time, whichever phase triggers it — the server always
// answers the same way regardless of what's actually true, so there's nothing
// here to branch on besides success/failure of the request itself.
async function sendResetCode(email) {
  const res = await api('/api/auth/forgot-password', { method: 'POST', body: JSON.stringify({ email }) });
  const notice = $('#auth-notice');
  notice.textContent = res.message;
  notice.hidden = false;
  return res;
}

$('#auth-forgot-resend').addEventListener('click', async (e) => {
  const errorEl = $('#auth-error');
  errorEl.hidden = true;
  e.target.disabled = true;
  try {
    await sendResetCode($('#auth-form [name=email]').value);
  } catch {
    errorEl.textContent = 'Something went wrong — try again.';
    errorEl.hidden = false;
  } finally {
    e.target.disabled = false;
  }
});

async function handleForgotSubmit(form) {
  const errorEl = $('#auth-error');
  const submit = $('#auth-submit');
  errorEl.hidden = true;
  submit.disabled = true;
  try {
    if (forgotPhase === 'request') {
      await sendResetCode(form.email.value);
      forgotPhase = 'verify';
      renderForgotPhase();
      $('#auth-notice').hidden = false; // renderForgotPhase doesn't touch it — keep the message up
      $('#auth-form [name=reset_code]').focus();
    } else {
      const info = await api('/api/auth/reset-password', {
        method: 'POST',
        body: JSON.stringify({ email: form.email.value, code: form.reset_code.value, new_password: form.new_password.value }),
      });
      form.reset();
      forgotPhase = 'request';
      if (!info.team) return showTeamPicker(info);
      teamlessUser = null;
      await startApp(info);
    }
  } catch (err) {
    errorEl.textContent = err.status === 401 || err.status === 400 || err.status === 409 || err.status === 429 ? err.message : 'Something went wrong — try again.';
    errorEl.hidden = false;
  } finally {
    submit.disabled = false;
  }
}

$('#auth-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (authMode === 'forgot') return handleForgotSubmit(e.target);
  const errorEl = $('#auth-error');
  const submit = $('#auth-submit');
  const form = new FormData(e.target);
  errorEl.hidden = true;
  submit.disabled = true;
  try {
    const payload = Object.fromEntries(form.entries());
    const info = teamlessUser
      ? await api('/api/auth/team', { method: 'POST', body: JSON.stringify({ ...payload, mode: authMode }) })
      : authMode === 'login'
      ? await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ email: payload.email, password: payload.password }) })
      : await api('/api/auth/signup', { method: 'POST', body: JSON.stringify({ ...payload, mode: authMode }) });
    if (!info.team) {
      // Logged in, but their account isn't in a team (they left it earlier).
      e.target.reset();
      return showTeamPicker(info);
    }
    // Offer the browser's password manager the credentials (Chrome/Edge; other
    // browsers pick the form up on their own from the autocomplete attributes).
    // The password itself is never stored by this app — only by the browser.
    if (!teamlessUser && window.PasswordCredential && navigator.credentials?.store) {
      try {
        await navigator.credentials.store(new PasswordCredential({ id: payload.email, password: payload.password, name: info.user.name }));
      } catch {
        // not allowed in this context — the form autofill route still works
      }
    }
    e.target.reset();
    teamlessUser = null;
    await startApp(info);
  } catch (err) {
    errorEl.textContent = err.status === 401 || err.status === 400 || err.status === 409 || err.status === 429 ? err.message : 'Something went wrong — try again.';
    errorEl.hidden = false;
  } finally {
    submit.disabled = false;
  }
});

const ROLE_LABEL = { caller: 'Caller', agent: 'Agent' };

// The two team-size sliders (Callers, Agents) show their number beside them.
const SEAT_LIMITS = { caller: 5, agent: 10 };
function bindSeatSliders(root, { callers = 'callers', agents = 'agents' } = {}) {
  [[callers, 'seat-callers-out'], [agents, 'seat-agents-out']].forEach(([name, outId]) => {
    const input = root.querySelector(`[name=${name}]`);
    const out = root.querySelector(`#${outId}`);
    if (!input || !out) return;
    const sync = () => (out.textContent = input.value);
    input.addEventListener('input', sync);
    sync();
  });
}
bindSeatSliders($('#auth-form'));

// "2 Agents and 1 Caller" from open-seat counts.
function seatsPhrase(open) {
  const parts = [];
  if (open.agent) parts.push(`${open.agent} Agent${open.agent > 1 ? 's' : ''}`);
  if (open.caller) parts.push(`${open.caller} Caller${open.caller > 1 ? 's' : ''}`);
  return parts.join(' and ');
}

function copyText(text, btn) {
  const done = () => {
    const original = btn.textContent;
    btn.textContent = 'Copied';
    setTimeout(() => (btn.textContent = original), 1500);
  };
  if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(done, done);
  else done();
}

function renderAccount() {
  const { user, team, invite } = ME;
  $('#page-user-name').textContent = user.name;
  $('#account-label').textContent = `${user.name} · ${ROLE_LABEL[user.role]}`;
  $('#am-name').textContent = `${user.name} (${ROLE_LABEL[user.role]})`;
  $('#am-email').textContent = user.email;
  $('#am-team').textContent = team.name;
  // The code is permanent, so the account menu always shows it — only the
  // wording (and the top banner nudging you to send it) depends on whether a
  // seat happens to be open right now.
  $('#am-invite').hidden = false;
  const anyOpen = invite.open.agent + invite.open.caller > 0;
  $('#am-invite-blurb').textContent = anyOpen
    ? `Still room for ${seatsPhrase(invite.open)}. They join with this code:`
    : "Your team's invite code — keep it, in case you ever need to bring in a replacement:";
  $('#am-invite-code').textContent = invite.code;
  // Everyone in the team, so a Caller can see who the Agents are.
  $('#am-members').innerHTML =
    `<div class="am-sub">Team (${ME.members.length} of ${team.seats.caller + team.seats.agent}):</div>` +
    ME.members
      .map(
        (m) =>
          `<div class="am-member">${m.role === 'agent' ? `<i style="background:${agentColor(m.id)}"></i>` : '<i class="caller-dot"></i>'}${escapeHtml(m.name)}<span>${ROLE_LABEL[m.role]}</span>${
            // An Agent can take a Caller out of the team.
            user.role === 'agent' && m.role === 'caller' ? `<button type="button" class="am-remove" data-id="${m.id}" data-name="${escapeHtml(m.name)}">Remove</button>` : ''
          }</div>`
      )
      .join('');
  $$('#am-members .am-remove').forEach((btn) =>
    btn.addEventListener('click', guardClick(btn, async () => {
      if (!confirm(`Remove ${btn.dataset.name} from the team?\n\nThey keep their login but lose access to this team's contacts and meetings. The seat opens up, and anyone with the invite code can take it.`)) return;
      try {
        ME = await api(`/api/team/members/${btn.dataset.id}/remove`, { method: 'POST' });
      } catch (err) {
        return alert(err.message);
      }
      renderAccount();
      showToast(`${btn.dataset.name} was removed`);
    }))
  );
  $('#am-seats-open').hidden = user.role !== 'caller';
  const showBanner = anyOpen && sessionStorage.getItem('inviteBannerDismissed') !== '1';
  $('#invite-banner').hidden = !showBanner;
  if (anyOpen) {
    $('#ib-role').textContent = `your ${seatsPhrase(invite.open)}`;
    $('#ib-code').textContent = invite.code;
  }
}

// Change how many Callers and Agents the team has room for. It can grow any time and shrink to who is already in.
$('#am-seats-open').addEventListener('click', () => {
  const have = { caller: ME.members.filter((m) => m.role === 'caller').length, agent: ME.members.filter((m) => m.role === 'agent').length };
  $('#account-menu').hidden = true;
  $('#modal-body').innerHTML = `
    <h2>Team size</h2>
    <p class="hint">How many people your team has room for. Everyone joins with the same invite code. You can't go below the people already in the team (${have.caller} Caller${have.caller === 1 ? '' : 's'}, ${have.agent} Agent${have.agent === 1 ? '' : 's'}).</p>
    <div id="seat-form" class="auth-seats">
      <label class="seat-row"><span>Callers</span><input type="range" name="callers" min="${have.caller}" max="${SEAT_LIMITS.caller}" value="${ME.team.seats.caller}" /><output id="seat-callers-out"></output></label>
      <label class="seat-row"><span>Agents</span><input type="range" name="agents" min="${have.agent}" max="${SEAT_LIMITS.agent}" value="${ME.team.seats.agent}" /><output id="seat-agents-out"></output></label>
    </div>
    <div class="mactions"><button id="seat-save" class="primary">Save</button></div>`;
  $('#modal-overlay').hidden = false;
  bindSeatSliders($('#seat-form'));
  $('#seat-save').addEventListener('click', guardClick($('#seat-save'), async () => {
    try {
      ME = await api('/api/team/seats', {
        method: 'PUT',
        body: JSON.stringify({ callers: Number($('#seat-form [name=callers]').value), agents: Number($('#seat-form [name=agents]').value) }),
      });
    } catch (err) {
      return alert(err.message);
    }
    closeModal();
    renderAccount();
    showToast('Team size updated');
  }));
});

$('#account-btn').addEventListener('click', () => {
  const menu = $('#account-menu');
  menu.hidden = !menu.hidden;
});
document.addEventListener('click', (e) => {
  if (!e.target.closest('.account-wrap')) $('#account-menu').hidden = true;
});
$('#am-copy').addEventListener('click', (e) => copyText($('#am-invite-code').textContent, e.target));
$('#ib-copy').addEventListener('click', (e) => copyText($('#ib-code').textContent, e.target));
$('#ib-dismiss').addEventListener('click', () => {
  sessionStorage.setItem('inviteBannerDismissed', '1');
  $('#invite-banner').hidden = true;
});
// Change your own password (asks for the current one first).
$('#am-pw-open').addEventListener('click', () => {
  $('#am-pw-open').hidden = true;
  $('#am-pw-form').hidden = false;
  $('#am-pw-current').focus();
});
function closePasswordForm() {
  $('#am-pw-form').hidden = true;
  $('#am-pw-open').hidden = false;
  $('#am-pw-current').value = '';
  $('#am-pw-new').value = '';
  $('#am-pw-error').hidden = true;
}
$('#am-pw-cancel').addEventListener('click', closePasswordForm);
$('#am-pw-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errorEl = $('#am-pw-error');
  errorEl.hidden = true;
  const save = e.target.querySelector('.am-pw-confirm');
  save.disabled = true;
  try {
    await api('/api/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ current_password: $('#am-pw-current').value, new_password: $('#am-pw-new').value }),
    });
    closePasswordForm();
    showToast('Password changed');
  } catch (err) {
    errorEl.textContent = [400, 403, 429].includes(err.status) ? err.message : 'Something went wrong — try again.';
    errorEl.hidden = false;
  } finally {
    save.disabled = false;
  }
});

// Leaving the team: keeps the login, drops the seat. Reloading lands on the
// "pick a team" screen.
$('#am-leave-open').addEventListener('click', () => {
  $('#am-leave-open').hidden = true;
  $('#am-leave-form').hidden = false;
});
$('#am-leave-cancel').addEventListener('click', () => {
  $('#am-leave-form').hidden = true;
  $('#am-leave-open').hidden = false;
});
$('#am-leave-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  await api('/api/auth/leave', { method: 'POST' });
  location.reload();
});

// Deleting your own account: asks for the password again, removes only the
// login (the team's data stays), then reloads to the login screen.
$('#am-delete-open').addEventListener('click', () => {
  $('#am-delete-open').hidden = true;
  $('#am-delete-form').hidden = false;
  $('#am-delete-password').focus();
});
$('#am-delete-cancel').addEventListener('click', () => {
  $('#am-delete-form').hidden = true;
  $('#am-delete-open').hidden = false;
  $('#am-delete-password').value = '';
  $('#am-delete-error').hidden = true;
});
$('#am-delete-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errorEl = $('#am-delete-error');
  errorEl.hidden = true;
  try {
    await api('/api/auth/account', { method: 'DELETE', body: JSON.stringify({ password: $('#am-delete-password').value }) });
    location.reload();
  } catch (err) {
    errorEl.textContent = err.status === 403 ? err.message : 'Something went wrong — try again.';
    errorEl.hidden = false;
  }
});
$('#logout-btn').addEventListener('click', async () => {
  try {
    await api('/api/auth/logout', { method: 'POST' });
  } finally {
    location.reload(); // wipes every bit of the previous person's screen state
  }
});

// Picks up a teammate joining (the invite code stops being needed) without a reload.
async function refreshMe() {
  try {
    const res = await fetch('/api/auth/me');
    if (res.status === 401) return location.reload();
    if (res.ok) {
      const before = agentRoster().map((a) => a.id).join();
      ME = await res.json();
      if (!ME.team) return location.reload(); // removed from the team elsewhere
      renderAccount();
      if (agentRoster().map((a) => a.id).join() !== before) {
        // An Agent joined or left: the Agent dropdowns, filters and pills all depend on who is in the team.
        agentFilter = null;
        loadZoomStatus().catch(() => {});
        loadGoogleStatus().catch(() => {});
        if (openInlineForms === 0) refresh();
      }
    }
  } catch (err) {
    console.error(err);
  }
}

let pollTimer = null;
// Only a notice: nothing here depends on the device's timezone any more, but a
// Caller typing "1pm" while their computer says it's somewhere else deserves to
// know the app reads it as Singapore time.
function renderTzBanner() {
  const show = deviceTimezoneDiffers() && sessionStorage.getItem('tzBannerDismissed') !== '1';
  $('#tz-banner').hidden = !show;
  if (show) $('#tz-device').textContent = deviceUtcLabel();
}
$('#tz-dismiss').addEventListener('click', () => {
  sessionStorage.setItem('tzBannerDismissed', '1');
  $('#tz-banner').hidden = true;
});

async function startApp(info) {
  ME = info;
  renderTzBanner();
  $('#auth-screen').hidden = true;
  $('#app-shell').hidden = false;
  renderAccount();
  applyRoleVisibility(info.user.role);
  await loadZoomStatus();
  await loadGoogleStatus();
  await refreshNotifCount();
  await refresh();
  if (!pollTimer) {
    pollTimer = setInterval(() => {
      if (openInlineForms === 0) refresh(); // don't stomp on an in-progress edit
      refreshNotifCount();
      refreshMe();
      loadGoogleStatus().catch(() => {});
      if (currentRole === 'caller') loadZoomStatus().catch(() => {}); // Agents connect Zoom on their own time
    }, 20000);
  }
}

// A tab left open across an update keeps running the old page, so changes seem not to have happened.
// Remember which version this page loaded with; when the tab is looked at again (or every few minutes),
// ask the server, and if it has moved on offer a refresh. Never reloads by itself, so nothing typed is lost.
let loadedVersion = null;
async function checkPageVersion() {
  try {
    const { version } = await (await fetch('/api/version', { cache: 'no-store' })).json();
    if (loadedVersion === null) loadedVersion = version;
    else if (version !== loadedVersion && !$('#update-banner')) {
      const b = document.createElement('div');
      b.id = 'update-banner';
      b.className = 'update-banner';
      b.innerHTML = 'A new version of Schedule Hub is available. <button type="button" id="update-refresh">Refresh now</button>';
      document.body.prepend(b);
      $('#update-refresh').addEventListener('click', () => location.reload());
    }
  } catch {
    // offline or mid-deploy: try again next time
  }
}
checkPageVersion();
document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && checkPageVersion());
setInterval(checkPageVersion, 5 * 60 * 1000);

// Whatever page the browser has cached, show the Meetings tabs as Upcoming, Past, All with Upcoming selected.
(function orderMeetingTabs() {
  const bar = $$('.meet-subtab')[0]?.parentElement;
  if (!bar) return;
  ['upcoming', 'past', 'all'].forEach((when) => {
    const btn = bar.querySelector(`.meet-subtab[data-when="${when}"]`);
    if (btn) bar.appendChild(btn);
  });
  $$('.meet-subtab').forEach((b) => b.classList.toggle('active', b.dataset.when === meetingsWhen));
})();

(async function init() {
  const params = new URLSearchParams(location.search);
  const zoomResult = params.get('zoom');
  const googleResult = params.get('google');
  const failReason = params.get('reason');
  if (zoomResult || googleResult) history.replaceState({}, '', location.pathname);

  let res;
  try {
    res = await fetch('/api/auth/me');
  } catch (err) {
    showConnBanner();
    $('#app-shell').hidden = false;
    return;
  }
  if (!res.ok) return showAuthScreen();
  const info = await res.json();
  if (!info.team) return showTeamPicker(info);
  await startApp(info);
  if (zoomResult === 'connected') alert('Zoom connected.');
  else if (zoomResult === 'error') alert(`Zoom connection failed${failReason ? `: ${failReason}` : ' — check the server logs.'}`);
  if (googleResult === 'connected') alert('Google Calendar connected. Meetings your Caller books will be added to it, and the Caller can see it — it will not appear on your own Schedule Hub calendar.');
  else if (googleResult === 'error') alert(`Google Calendar connection failed${failReason ? `: ${failReason}` : ' — check the server logs.'}`);
})();
