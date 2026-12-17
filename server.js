import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// Express 4 does NOT catch rejected promises from async route handlers —
// an unhandled rejection just leaves the request hanging forever with no
// response and no error logged. This patches Express so those rejections
// reach the error-handling middleware below instead.
import 'express-async-errors';

import {
  AuthError,
  createTeamAndAccount,
  joinTeamAndAccount,
  createTeamForAccount,
  joinTeamForAccount,
  leaveTeam,
  login,
  deleteAccount,
  getAccount,
  getTeam,
  sessionInfo,
  forEachTeam,
  requestPasswordReset,
  resetPassword,
  setResetNotificationId,
  formatResetCode,
  teamAgents,
  agentOfDeal,
  firstAgentId,
  setTeamSeats,
  teamMembers,
  removeCallerFromTeam,
  changePassword,
  accountFromSession,
} from './lib/accounts.js';
import { startSession, endSession, setOAuthState, takeOAuthState } from './lib/session.js';
import { hit, clientIp } from './lib/ratelimit.js';
import { withTeam, withAgent, currentTeamId } from './lib/context.js';
import crypto from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import {
  listContacts,
  getContact,
  findContactByPhone,
  createContact,
  updateContact,
  deleteContact,
  restoreContact,
  purgeContact,
  listDeletedContacts,
} from './lib/contacts.js';
import {
  STAGES,
  STAGE_LABELS,
  FOLLOWUP_OUTCOMES,
  listDeals,
  getDeal,
  getNextMeeting,
  createDeal,
  moveStage,
  scheduleMeeting,
  cancelMeeting,
  setGoogleEvent,
  setDealAgent,
  rescheduleMeeting,
  requestReschedule,
  logFollowUp,
  withdrawRescheduleRequest,
  updateDealValue,
  addNote,
  deleteDeal,
  hideDealsForContact,
  restoreDealsForContact,
} from './lib/deals.js';
import { listActivities, logActivity, deleteActivitiesFor } from './lib/activities.js';
import { fetchLeads } from './lib/sheets.js';
import {
  notifyScheduled,
  notifyRescheduleConfirmed,
  notifyRescheduleRequested,
  notifyMeetingDeleted,
  notifyOutcome,
  notifyRemark,
} from './lib/notify.js';
import { listNotifications, markRead, markDone, markAllRead, unreadCount, deleteNotificationsFor, deleteNotification, createNotification, resolveZoomRescheduleRequests, findOpenNotification, reviseNotification } from './lib/notifications.js';
import { readZoomLog, readAgentZoomLog, ownerOfEntry, syncZoomLog, setZoomOutcome, forgetZoomMeeting } from './lib/zoomlog.js';
import { recordOnce, recordEvent, recordZoomMeetingsSeen, forgetMeeting, backfillDealRefs, monthlyAnalytics, attendanceMap, attendanceStatus, setAttendance, recordRescheduleRequest, withdrawRescheduleCount, settleRescheduleRequest } from './lib/stats.js';
import { buildIcs, googleCalendarLink } from './lib/calendar.js';
import { formatWhen, sgMonthRange, sgNow, TEAM_TZ_PARAM, wallClockProblem } from './lib/tz.js';
import { checkAndSendReminders } from './lib/reminders.js';
import * as zoom from './lib/zoom.js';
import * as gcal from './lib/gcal.js';
import { emailConfigured, sendEmail, resetCodeEmail } from './lib/mail.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.disable('x-powered-by');

// ---------- Browser-side protections ----------
// The Content-Security-Policy is the safety net under the page's own escaping: even if some text someone typed
// (a contact's name, a Zoom meeting title, a calendar invite) ever slipped into the page unescaped, the browser
// would refuse to run it as a script, load anything from another site, or let another site frame this one.
// (Styles may be inline: the page colours things per Agent with style="…".)
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');
app.use((req, res, next) => {
  res.set({
    'Content-Security-Policy': CSP,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  });
  if (req.secure || req.headers['x-forwarded-proto'] === 'https') res.set('Strict-Transport-Security', 'max-age=31536000');
  // Nothing under /api or /auth is ever worth keeping in a browser or proxy cache: it is all someone's private data.
  if (req.path.startsWith('/api/') || req.path.startsWith('/auth/')) res.set('Cache-Control', 'no-store');
  next();
});

// A request that changes something must come from this site's own page. The session cookie is already SameSite=Lax
// (so other sites' forms can't carry it), and the API only reads JSON; this is a third lock on the same door: a
// browser says where a request came from (Origin / Sec-Fetch-Site), and anything not from here is refused.
// Requests with neither header (curl, server-to-server) aren't browsers and carry no browser cookies to abuse.
app.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  const site = req.headers['sec-fetch-site'];
  const origin = req.headers.origin;
  let bad = Boolean(site) && site !== 'same-origin' && site !== 'none';
  if (!bad && origin) {
    try {
      bad = new URL(origin).host !== req.headers.host;
    } catch {
      bad = true;
    }
  }
  if (bad) return res.status(403).json({ error: 'Request blocked: it did not come from this site.' });
  next();
});

app.use(express.json({ limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Throttle by network address: a cap on how fast one place can try logins, sign-ups, reset codes and invite codes.
// (Per-account limits sit next to the password checks in lib/accounts.js; these stop one address spraying many accounts.)
const ipLimit = (name, limit, windowSec) => async (req, res, next) => {
  const r = await hit([name, clientIp(req)], { limit, windowSec });
  if (r.ok) return next();
  res.set('Retry-After', String(r.retryAfterSec));
  res.status(429).json({ error: 'Too many attempts from here — wait a few minutes and try again.' });
};

// A fingerprint of the page files this server is serving. A browser tab left open across an update
// is still running the old page; it compares this with the one it loaded with and offers a refresh.
// Public on purpose (it reveals nothing but "has the page changed").
const publicDir = path.join(__dirname, 'public');
const PAGE_VERSION = crypto
  .createHash('sha1')
  .update(
    readdirSync(publicDir)
      .filter((f) => /\.(html|js|css)$/.test(f))
      .sort()
      .map((f) => readFileSync(path.join(publicDir, f)))
      .join('\n')
  )
  .digest('hex')
  .slice(0, 12);
app.get('/api/version', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ version: PAGE_VERSION });
});

// Best-effort: free up the agent's Zoom account when a deal falls through.
// Awaited on purpose — on Vercel the function can be frozen the moment the
// response goes out, which would silently leave the Zoom meeting behind.
//
// Every Agent has their own Zoom account, so a meeting is always removed from the Zoom of the Agent it was
// booked with (`agentId`, else the deal's own Agent) — never another Agent's, whoever is asking.
const inAgent = (agentId, fn) => withAgent(agentId, fn);
const roster = () => teamAgents(currentTeamId());

async function cleanupZoomMeeting(dealBefore, agentId) {
  if (!dealBefore?.zoom_meeting_id) return;
  const owner = agentId !== undefined ? agentId : await agentOfDeal(dealBefore);
  if (owner == null) return;
  try {
    await inAgent(owner, async () => {
      if (await zoom.isConnected()) await zoom.deleteMeeting(dealBefore.zoom_meeting_id);
    });
  } catch (err) {
    console.error('[zoom] cleanup failed', err.message);
  }
}

// Mirrors a booked meeting onto the Agent's Google Calendar (when connected with
// permission to write). Never throws and never undoes a booking: returns null when
// all is well or when there's no calendar to update, or a short message the Caller
// is shown when the meeting is booked but the calendar couldn't be updated.
async function syncGoogleEvent(deal, contact, eventId) {
  const owner = await agentOfDeal(deal); // the event goes on the calendar of the Agent the meeting is with
  if (owner == null) return null;
  return inAgent(owner, () => syncGoogleEventAs(deal, contact, eventId));
}

async function syncGoogleEventAs(deal, contact, eventId) {
  const st = await gcal.status();
  if (!st.connected) return null;
  if (st.needs_reconnect) return 'Booked, but not added to Google Calendar: the Agent needs to reconnect it.';
  if (!st.can_write) return 'Booked, but not added to Google Calendar: it is connected read-only — ask the Agent to click "Allow adding meetings" in their top bar.';
  try {
    const name = contact?.name || 'client';
    const id = await gcal.upsertEvent({
      eventId,
      summary: `Call with ${name}`,
      description: [
        deal.zoom_link ? `Zoom: ${deal.zoom_link}` : null,
        contact?.phone ? `Phone: ${contact.phone}` : null,
        'Booked in Schedule Hub',
      ].filter(Boolean).join('\n'),
      startISO: deal.scheduled_at,
      dealId: deal.id,
    });
    if (id !== deal.google_event_id) await setGoogleEvent(deal.id, id);
    return null;
  } catch (err) {
    console.error('[gcal] sync failed', err.message);
    return 'Booked, but it could not be added to Google Calendar. Try Reschedule again, or tell the Agent.';
  }
}

// Removes the mirrored event when a meeting is cancelled. Best-effort, awaited
// for the same reason as cleanupZoomMeeting.
async function dropGoogleEvent(deal, agentId) {
  if (!deal?.google_event_id) return;
  const owner = agentId !== undefined ? agentId : await agentOfDeal(deal);
  try {
    if (owner != null) {
      await inAgent(owner, async () => {
        const st = await gcal.status();
        if (st.connected && !st.needs_reconnect && st.can_write) await gcal.deleteEvent(deal.google_event_id);
      });
    }
  } catch (err) {
    console.error('[gcal] delete failed', err.message);
  }
  await setGoogleEvent(deal.id, null);
}

// Meetings the agent booked directly in Zoom (interviews, etc.) rather than
// through the CRM pipeline — shown read-only alongside CRM meetings so the
// Meetings tab reflects the agent's real calendar, not just sales deals.
//
// One Agent's own Zoom at a time (`agentId`; an Agent calling this passes their own id). Callers who
// look at several Agents use zoomOnlyForAgents() below.
async function getZoomOnlyMeetings(linkedZoomMeetingIds, agentId) {
  if (agentId == null) return [];
  const agentName = (await roster()).find((a) => a.id === agentId)?.name || null;
  const items = await inAgent(agentId, () => getZoomOnlyMeetingsAs(linkedZoomMeetingIds));
  return items.map((m) => ({ ...m, agent_id: agentId, agent_name: agentName }));
}

async function zoomOnlyForAgents(linkedZoomMeetingIds, agentIds) {
  const out = [];
  for (const id of agentIds) out.push(...(await getZoomOnlyMeetings(linkedZoomMeetingIds, id)));
  return out;
}

async function getZoomOnlyMeetingsAs(linkedZoomMeetingIds) {
  if (!(await zoom.isConnected())) return [];

  // Zoom's list is only what's still upcoming. If it can't be reached, fall back
  // on what we remembered so the calendar doesn't lose its history too.
  let live = null;
  try {
    live = (await zoom.listMeetings()).filter((m) => !linkedZoomMeetingIds.has(m.id));
    await recordZoomMeetingsSeen(live.map((m) => m.id));
  } catch (err) {
    console.error('[zoom] list meetings failed', err.message);
  }
  let log;
  if (live) {
    log = await syncZoomLog(live);
  } else {
    const now = Date.now();
    const entries = await readAgentZoomLog();
    log = { byId: new Map(entries.map((e) => [String(e.zoom_id), e])), past: entries.filter((e) => new Date(e.start_time).getTime() <= now) };
  }

  // With no deal to hang state on, an open request or logged outcome for one
  // of these lives in the notifications — surface it so the agent can edit it.
  const open = await listNotifications({ status: 'new' });
  const latest = (type) => {
    const byMeeting = new Map();
    open.filter((n) => n.type === type && n.meta?.zoom_meeting_id != null).forEach((n) => {
      if (!byMeeting.has(String(n.meta.zoom_meeting_id))) byMeeting.set(String(n.meta.zoom_meeting_id), n); // newest first
    });
    return byMeeting;
  };
  const requests = latest('reschedule_requested');
  const outcomes = latest('meeting_outcome');

  const shape = (zoomId, topic, startTime, joinUrl, isPast) => {
    const req = isPast ? null : requests.get(String(zoomId));
    const openOutcome = outcomes.get(String(zoomId));
    const kept = log.byId.get(String(zoomId))?.outcome;
    const key = kept?.key || openOutcome?.meta?.outcome;
    return {
      id: `zoom-${zoomId}`,
      source: 'zoom',
      title: topic,
      zoom_link: joinUrl,
      scheduled_at: startTime,
      contact: null,
      owner: 'Zoom',
      reschedule_requested: req ? { remark: req.meta.remark, requested_by: req.from_name, requested_at: req.created_at } : null,
      // Kept with the meeting so it still shows once the meeting is over; only
      // editable while the caller hasn't acted on it (their notification is open).
      outcome: key ? { key, label: FOLLOWUP_OUTCOMES[key]?.label || key, note: kept?.note ?? openOutcome?.meta?.note ?? '' } : null,
      outcome_editable: Boolean(openOutcome),
    };
  };

  const liveShaped = (live || []).map((m) => shape(m.id, m.topic, m.start_time, m.join_url, false));
  const pastShaped = log.past
    .filter((e) => !linkedZoomMeetingIds.has(e.zoom_id))
    .map((e) => shape(e.zoom_id, e.topic, e.start_time, '', true));
  return liveShaped.concat(pastShaped);
}

// Earlier meetings on a deal that were replaced by a newer booking — they
// happened, so they stay on the calendar as history.
async function pastMeetingsOf(deals) {
  const out = [];
  for (const d of deals) {
    const agentId = await agentOfDeal(d);
    const contact = (d.past_meetings || []).length ? await getContact(d.contact_id) : null;
    (d.past_meetings || []).forEach((h, i) =>
      out.push({
        id: `hist-${d.id}-${i}`,
        source: 'history',
        deal_id: d.id,
        scheduled_at: h.scheduled_at,
        zoom_link: '',
        contact,
        owner: d.owner,
        outcome: h.outcome || null,
        reschedule_requested: null,
        stat_ref: h.stat_ref || null,
        agent_id: agentId,
      })
    );
  }
  return out;
}

// The key a meeting's attendance is stored under. A deal's current meeting uses its stat_ref
// (legacy deals get theirs from backfillDealRefs); an earlier meeting on a deal uses the ref it
// had when it was replaced, or its position in the deal's history if it predates that; a
// Zoom-only meeting uses its Zoom id.
const attendanceRef = {
  deal: (d) => d.stat_ref || `deal-${d.id}-legacy`,
  history: (d, i) => d.past_meetings?.[i]?.stat_ref || `hist-${d.id}-${i}`,
  zoom: (id) => `zoom-${id}`,
};

// Adds `attendance` ('attended' | 'not_attended' | null) and `attendance_set` (true when the
// Agent chose it himself rather than it being implied by a logged outcome) to meeting rows.
async function withAttendance(items) {
  const answers = await attendanceMap();
  return items.map((m) => {
    let ref;
    if (m.source === 'zoom') ref = attendanceRef.zoom(String(m.id).replace('zoom-', ''));
    else if (m.source === 'history') ref = m.stat_ref || `hist-${m.deal_id}-${String(m.id).split('-')[2]}`;
    else ref = attendanceRef.deal(m);
    const rec = answers.get(ref);
    return { ...m, attendance: attendanceStatus(rec, m.outcome), attendance_set: Boolean(rec) };
  });
}

// Books a meeting on a deal: creates the real Zoom meeting when Zoom is
// connected (or uses the manual link), stamps the deal, and tells the other
// role. Shared by "schedule" on an existing deal and "add contact + schedule".
// Throws an error carrying an HTTP status so each caller can report it.
// Which Agent a booking is with. The Caller picks one when the team has several; with a single Agent
// that Agent is used without asking; a deal that already has one keeps it. Several Agents and no choice
// is an error, never a guess. (Nobody to book with at all — no Agent has joined yet — is allowed only with
// a hand-typed Zoom link, and the meeting then belongs to nobody until an Agent is chosen.)
async function resolveBookingAgent(requested, deal) {
  const agents = await roster();
  if (requested != null && requested !== '') {
    const id = Number(requested);
    if (!agents.some((a) => a.id === id)) throw Object.assign(new Error('That Agent is not in this team.'), { status: 400 });
    return id;
  }
  const current = deal ? await agentOfDeal(deal) : null;
  if (current != null) return current;
  if (agents.length === 1) return agents[0].id;
  if (agents.length === 0) return null;
  throw Object.assign(new Error('Choose which Agent this is with.'), { status: 400 });
}

async function bookMeeting(deal, contact, { scheduled_at, zoom_link, changed_by, agent_id }) {
  const agentId = await resolveBookingAgent(agent_id, deal);
  const previousAgent = await agentOfDeal(deal); // who held the meeting this deal already had, if any
  const previousMeetingId = deal.zoom_meeting_id; // a meeting this deal already had, if any
  let link = zoom_link;
  let meetingId = null;
  // The Zoom meeting is created on the chosen Agent's own account, and only theirs.
  if (!link && agentId != null && (await inAgent(agentId, () => zoom.isConnected()))) {
    try {
      const meeting = await inAgent(agentId, () =>
        zoom.createMeeting({ topic: `Call with ${contact?.name || 'client'}`, startTime: scheduled_at })
      );
      link = meeting.joinUrl;
      meetingId = meeting.id;
    } catch (err) {
      throw Object.assign(new Error(`Zoom meeting creation failed: ${err.message}`), { status: 502 });
    }
  }
  if (!link) {
    const who = agentId != null ? (await roster()).find((a) => a.id === agentId)?.name : null;
    throw Object.assign(
      new Error(
        who
          ? `${who} has not connected Zoom, so no meeting can be created on their account. Paste a Zoom link, or ask ${who} to connect Zoom.`
          : 'zoom_link required (or connect Zoom to auto-generate one)'
      ),
      { status: 400 }
    );
  }

  const booked = await scheduleMeeting(deal.id, { zoom_link: link, zoom_meeting_id: meetingId, scheduled_at, changed_by, agent_id: agentId });
  // Scheduling again on a deal that already had a Zoom meeting replaces it:
  // delete the old one so only the new meeting is left — in the Agent's Zoom it was on.
  if (previousMeetingId && previousMeetingId !== meetingId) await cleanupZoomMeeting({ zoom_meeting_id: previousMeetingId }, previousAgent);
  await recordOnce('fixed', booked.stat_ref);
  await notifyScheduled(booked, changed_by);
  // A meeting still ahead is being replaced, so move its calendar event; one that already
  // happened is history, so it keeps its event and this one gets a new event of its own.
  const held = deal.outcome || (deal.scheduled_at && new Date(deal.scheduled_at).getTime() <= Date.now());
  // Moved to a different Agent: the old Agent's calendar loses the event, the new one gets its own.
  const agentChanged = previousAgent != null && previousAgent !== agentId;
  if (agentChanged && !held) await dropGoogleEvent(deal, previousAgent);
  const calendar_warning = await syncGoogleEvent(booked, contact, held || agentChanged ? null : deal.google_event_id);
  const fresh = (await getDeal(booked.id)) || booked; // now carrying the calendar event id
  return calendar_warning ? { ...fresh, calendar_warning } : fresh;
}

// ---------- Accounts & teams ----------
// Public: sign up (start a team, or join one with its invite code) and log in.
// Everything registered after the gate below needs a valid session.
async function respondWithSession(req, res, { account, team }, status = 200) {
  await startSession(req, res, account.id, account.session_epoch || 0);
  res.status(status).json(await sessionInfo(account, team));
}

app.post('/api/auth/signup', ipLimit('signup-ip', 20, 3600), async (req, res) => {
  const body = req.body || {};
  const result = body.mode === 'join' ? await joinTeamAndAccount(body) : await createTeamAndAccount(body);
  await respondWithSession(req, res, result, 201);
});

app.post('/api/auth/login', ipLimit('login-ip', 60, 900), async (req, res) => {
  await respondWithSession(req, res, await login(req.body || {}));
});

app.post('/api/auth/logout', (req, res) => {
  endSession(req, res);
  res.json({ ok: true });
});

// Forgot password, step 1: no email in this app, so the code goes to whoever
// else is in the account's team as an in-app notification, for them to relay
// out of band. Always answers the same generic way — it never says whether the
// email matched an account, let alone whether that account has a teammate.
app.post('/api/auth/forgot-password', ipLimit('forgot-ip', 20, 3600), async (req, res) => {
  const emailOn = emailConfigured();
  const result = await requestPasswordReset(req.body?.email, { emailOn });
  // Email first: it goes straight to the person, so nobody else needs to be involved. Awaited, because on Vercel
  // the function can be frozen the moment the response goes out.
  let emailed = false;
  if (result.notified && emailOn) {
    emailed = await sendEmail({ to: result.accountEmail, ...resetCodeEmail({ name: result.accountName, code: result.code, minutes: result.minutes }) });
  }
  // The bell card is the backup — used when email is off or didn't go through, and only if a teammate can pass it on.
  if (result.notified && !emailed && result.hasTeammate && result.teamId) {
    await withTeam(result.teamId, async () => {
      const message = `${result.accountName} forgot their password. Give them this code (valid ${15} minutes): ${formatResetCode(result.code)}`;
      let notif = result.priorNotificationId ? await reviseNotification(result.priorNotificationId, { message }) : null;
      // To the whole team: the person locked out may be an Agent, and the teammate who can pass the code on
      // may be another Agent as well as a Caller.
      if (!notif) notif = await createNotification({ type: 'password_reset', message, from_name: result.accountName, everyone: true });
      await setResetNotificationId(result.accountId, notif.id);
    });
  }
  res.json({
    ok: true,
    // The same words whatever happened, so this never reveals whether an email is registered.
    message: emailOn
      ? 'If that email belongs to an account, we have just sent it a 6-digit code. Check your inbox and spam folder. If nothing arrives in a few minutes, a teammate may be able to find the code in their bell.'
      : "If that email belongs to an account with a teammate already signed in, they now have a code to pass on to you.",
  });
});

// What the login screen needs to know to word the Forgot password steps correctly. Public, and reveals nothing private.
app.get('/api/auth/config', (req, res) => res.json({ email_reset: emailConfigured() }));

// Forgot password, step 2: the code plus a new password.
app.post('/api/auth/reset-password', ipLimit('reset-ip', 30, 3600), async (req, res) => {
  const result = await resetPassword(req.body || {});
  if (result.notificationId && result.account.team_id) {
    await withTeam(result.account.team_id, () => markDone(result.notificationId));
  }
  await respondWithSession(req, res, result);
});

// The logged-in account, or a 401. These account routes sit above the gate
// because they must also work for someone who's between teams.
async function sessionAccount(req, res) {
  const account = await accountFromSession(req, res);
  if (!account) throw new AuthError('not_logged_in', 401);
  return account;
}

app.get('/api/auth/me', async (req, res) => {
  const account = await sessionAccount(req, res);
  res.json(await sessionInfo(account, account.team_id ? await getTeam(account.team_id) : null));
});

// Someone with a login but no team (they just left one) starts or joins one.
app.post('/api/auth/team', ipLimit('team-ip', 30, 3600), async (req, res) => {
  const account = await sessionAccount(req, res);
  const body = req.body || {};
  const { account: seated, team } =
    body.mode === 'join' ? await joinTeamForAccount(account, body) : await createTeamForAccount(account, body);
  res.status(201).json(await sessionInfo(seated, team));
});

// Leave the team but keep the login.
// An Agent's Zoom and Google Calendar are their own personal accounts: when they leave the team (or delete
// their login) those connections go with them, so nothing of theirs lingers for someone else to use.
async function dropAgentConnections(left, accountId) {
  if (left?.role !== 'agent') return;
  await withTeam(left.teamId, () =>
    withAgent(accountId, async () => {
      for (const step of [zoom.disconnect, zoom.removeCustomApp, gcal.disconnect]) {
        try {
          await step();
        } catch (err) {
          console.error('[leave] could not clear a connection', err.message);
        }
      }
    })
  );
}

app.post('/api/auth/leave', async (req, res) => {
  const account = await sessionAccount(req, res);
  const left = await leaveTeam(account);
  await dropAgentConnections(left, account.id);
  await withTeam(left.teamId, () =>
    createNotification({
      type: 'member_left',
      message: `${left.name} (${left.role === 'agent' ? 'Agent' : 'Caller'}) left the team. Share the invite code to fill the seat.`,
    })
  );
  res.json(await sessionInfo(await getAccount(account.id), null));
});

// Change your own password (asks for the current one).
app.post('/api/auth/change-password', async (req, res) => {
  const account = await sessionAccount(req, res);
  const updated = await changePassword(account, req.body?.current_password, req.body?.new_password);
  // Every other browser that was signed in is now signed out; this one stays in with a fresh cookie.
  await startSession(req, res, updated.id, updated.session_epoch || 0);
  res.json({ ok: true });
});

// Delete the login itself (asks for the password again).
app.delete('/api/auth/account', async (req, res) => {
  const account = await sessionAccount(req, res);
  const left = await deleteAccount(account, req.body?.password);
  await dropAgentConnections(left, account.id);
  if (left) {
    await withTeam(left.teamId, () =>
      createNotification({
        type: 'member_left',
        message: `${left.name} (${left.role === 'agent' ? 'Agent' : 'Caller'}) deleted their account and left the team. Share the invite code to fill the seat.`,
      })
    );
  }
  endSession(req, res);
  res.json({ ok: true });
});

// ---------- Reminders ----------
// Locally, a setInterval keeps checking in the background (see below).
// On Vercel there's no persistent process to run a timer in, so this same
// check is instead triggered by Vercel Cron hitting this route (configured
// in vercel.json). Protected by CRON_SECRET so randoms can't spam it. It has
// no user behind it, so it runs the check for every team in turn.
app.get('/api/cron/reminders', async (req, res) => {
  if (process.env.CRON_SECRET) {
    const given = Buffer.from(String(req.headers.authorization || ''));
    const wanted = Buffer.from(`Bearer ${process.env.CRON_SECRET}`);
    if (given.length !== wanted.length || !crypto.timingSafeEqual(given, wanted)) return res.status(401).json({ error: 'unauthorized' });
  } else if (!(await hit(['cron-open'], { limit: 1, windowSec: 60 })).ok) {
    // No CRON_SECRET is set, so anyone can reach this address. It is harmless to run (it only raises each reminder once)
    // but it does call Zoom for every team, so at least don't let it be hammered. Set CRON_SECRET to close it fully.
    return res.status(429).json({ error: 'slow down' });
  }
  await checkAllTeamsReminders();
  res.json({ ok: true });
});

async function checkAllTeamsReminders() {
  await forEachTeam(async () => {
    await checkAndSendReminders();
    // Note any Zoom-only interviews before they pass and drop out of Zoom's list.
    try {
      const linked = new Set((await listDeals()).filter((d) => d.zoom_meeting_id).map((d) => d.zoom_meeting_id));
      for (const a of await roster()) await getZoomOnlyMeetings(linked, a.id);
    } catch (err) {
      console.error('[stats] zoom sync failed', err.message);
    }
  });
}

// ---------- The gate ----------
// From here down every request must carry a valid session. It also puts the
// request "inside" the caller's team, which is what keeps one team's contacts,
// deals and Zoom link invisible to another.
app.use(async (req, res, next) => {
  const account = await accountFromSession(req, res);
  if (!account) {
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'not_logged_in' });
    return res.redirect('/');
  }
  if (!account.team_id) {
    // Logged in but not in a team (just left one): nothing here to show them.
    if (req.path.startsWith('/api/')) return res.status(403).json({ error: 'no_team' });
    return res.redirect('/');
  }
  req.user = account;
  // Who did something is whoever is logged in — never a name the browser sent.
  if (req.body && typeof req.body === 'object') {
    for (const key of ['changed_by', 'requested_by', 'made_by', 'deleted_by', 'created_by']) {
      if (key in req.body) req.body[key] = account.name;
    }
    const problem = cleanTextFields(req.body);
    if (problem) return res.status(400).json({ error: problem });
  }
  withTeam(account.team_id, () => withAgent(account.role === 'agent' ? account.id : null, next));
});

// Text the browser sends gets stored and shown to teammates, so it must really be text, and a sensible size: an
// object or list where a name should be (which would break every page that lists contacts), or a megabyte of notes,
// is refused. A Zoom link must be an https address with nothing in it that could break out of the page.
const TEXT_FIELDS = { name: 200, phone: 40, email: 200, company: 200, notes: 2000, note: 1000, remark: 1000, topic: 300, zoom_link: 500, outcome: 40, stage: 40, scheduled_at: 40, scheduled_local: 40, status: 20, kind: 20 };
function cleanTextFields(body) {
  for (const [key, max] of Object.entries(TEXT_FIELDS)) {
    if (!(key in body) || body[key] == null) continue;
    if (typeof body[key] === 'number') body[key] = String(body[key]);
    if (typeof body[key] !== 'string') return `"${key}" must be text.`;
    body[key] = body[key].replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, max);
  }
  if (typeof body.zoom_link === 'string') {
    body.zoom_link = body.zoom_link.trim();
    if (body.zoom_link && !/^https:\/\/[^\s"'<>`\\]+$/i.test(body.zoom_link)) {
      return 'That Zoom link does not look right — it should start with https:// and have no spaces.';
    }
  }
  return null;
}

// A Zoom meeting id is just digits. Anything else in that place in the address could steer a request meant for one
// meeting at a different part of the Zoom account, so it never gets near Zoom.
app.param('meetingId', (req, res, next, value) => {
  if (!/^\d{1,15}$/.test(value)) return res.status(400).json({ error: 'That is not a Zoom meeting id.' });
  next();
});

// Server-side role check for the routes each role's page is built around, so
// hiding a tab is not the only thing stopping the other role.
function requireRole(role) {
  return (req, res, next) => {
    if (req.user.role !== role) {
      return res.status(403).json({ error: `Only the ${role === 'agent' ? 'Agent' : 'Caller'} can do this.` });
    }
    next();
  };
}
// With exactly one Agent in the team every new deal is theirs without anyone choosing.
async function soleAgentId() {
  const agents = await roster();
  return agents.length === 1 ? agents[0].id : null;
}

// Whose Zoom a Zoom-only meeting is on, when a Caller acts on it: the Agent the page says, else the one the
// meeting was remembered under, else the team's only Agent. Never a guess between several.
async function zoomMeetingOwner(zoomId, requested) {
  const agents = await roster();
  let id = requested != null && requested !== '' ? Number(requested) : null;
  if (id == null) {
    const logged = (await readZoomLog()).find((e) => String(e.zoom_id) === String(zoomId));
    if (logged) id = await ownerOfEntry(logged);
  }
  if (id == null && agents.length === 1) id = agents[0].id;
  if (id == null || !agents.some((a) => a.id === id)) {
    throw Object.assign(new Error("Say which Agent's Zoom this meeting is on."), { status: 400 });
  }
  return id;
}

// For the browser pages Zoom and Google send people back to: if the person signed in here isn't an Agent
// (say a Caller is logged in on that browser), go home with a plain message instead of showing raw JSON.
const agentOnlyPage = (service) => (req, res, next) => {
  if (req.user.role === 'agent') return next();
  const reason = `You are signed in to Schedule Hub as a Caller, and only an Agent can connect ${service}. Log out, log in as the Agent whose ${service} this is, then click Connect from the top bar.`;
  res.redirect(`/?${service.toLowerCase().startsWith('zoom') ? 'zoom' : 'google'}=error&reason=${encodeURIComponent(reason)}`);
};

const callerOnly = requireRole('caller');
const agentOnly = requireRole('agent');

// ---------- Who may see what ----------
// A team can have several Agents. Each Agent sees only the meetings (and so the contacts) that are with
// them; Callers see all of the team's, and can narrow the view to some Agents with ?agents=1,2.
const isAgent = (req) => req.user.role === 'agent';

async function dealsVisibleTo(req, deals) {
  if (!isAgent(req)) return deals;
  const mine = [];
  for (const d of deals) if ((await agentOfDeal(d)) === req.user.id) mine.push(d);
  return mine;
}

// Contacts an Agent may see: the ones with a meeting (or a deal) assigned to them.
async function contactIdsOf(req, { includeDeleted = false } = {}) {
  const deals = await dealsVisibleTo(req, await listDeals({ includeDeleted }));
  return new Set(deals.map((d) => d.contact_id));
}

// Which Agents a Caller is looking at: every Agent unless ?agents= lists some.
async function selectedAgentIds(req) {
  const ids = (await roster()).map((a) => a.id);
  if (isAgent(req)) return [req.user.id];
  const asked = String(req.query.agents ?? '').split(',').map((s) => s.trim()).filter(Boolean).map(Number);
  return req.query.agents === undefined ? ids : ids.filter((id) => asked.includes(id));
}

// A deal narrowed to the chosen Agents; deals with no Agent yet are always shown to Callers (they are theirs to assign).
async function dealMatchesAgents(deal, agentIds) {
  const owner = await agentOfDeal(deal);
  return owner == null || agentIds.includes(owner);
}

// Names the Agent on meeting rows so Callers can tell whose is whose.
async function withAgentNames(items) {
  const agents = await roster();
  const name = (id) => agents.find((a) => a.id === id)?.name || null;
  const out = [];
  for (const m of items) {
    if (m.source === 'zoom' || m.source === 'history' || m.source === 'google') {
      out.push({ ...m, agent_name: m.agent_name ?? name(m.agent_id) });
    } else {
      const id = await agentOfDeal(m);
      out.push({ ...m, agent_id: id, agent_name: name(id) });
    }
  }
  return out;
}

// An Agent can only open their own deals and contacts, whatever id they type.
app.use('/api/deals/:id', async (req, res, next) => {
  if (!isAgent(req) || !/^\d+$/.test(req.params.id)) return next();
  const deal = await getDeal(req.params.id);
  if (!deal || (await agentOfDeal(deal)) !== req.user.id) return res.status(404).json({ error: 'not found' });
  next();
});
app.use('/api/contacts/:id', async (req, res, next) => {
  if (!isAgent(req) || !/^\d+$/.test(req.params.id)) return next();
  if (!(await contactIdsOf(req, { includeDeleted: true })).has(Number(req.params.id))) return res.status(404).json({ error: 'not found' });
  next();
});

// The team's size: how many Callers and Agents it has room for. Callers can change it; it can't drop below
// who is already in.
app.put('/api/team/seats', callerOnly, async (req, res) => {
  const team = await setTeamSeats(await getTeam(req.user.team_id), req.body || {});
  res.json(await sessionInfo(await getAccount(req.user.id), team));
});

// An Agent can take a Caller out of the team (the Caller keeps their login and can join another team).
// The team's contacts and meetings stay with the team; the seat opens up for whoever holds the invite code.
app.post('/api/team/members/:id/remove', agentOnly, async (req, res) => {
  const removed = await removeCallerFromTeam(req.user, req.params.id);
  await createNotification({
    type: 'member_left',
    message: `${removed.by} removed ${removed.name} (Caller) from the team. Share the invite code to fill the seat.`,
  });
  res.json(await sessionInfo(await getAccount(req.user.id), await getTeam(req.user.team_id)));
});

app.get('/api/leads', callerOnly, async (req, res) => res.json(await fetchLeads()));

app.post('/api/leads/import', callerOnly, async (req, res) => {
  const created_by = req.body?.created_by || 'caller';
  const leads = await fetchLeads();
  const created = [];
  for (const lead of leads) {
    if (!lead.phone || (await findContactByPhone(lead.phone))) continue;
    const contact = await createContact({
      name: lead.name,
      phone: lead.phone,
      notes: lead.notes,
      source: 'google_sheet',
      created_by,
    });
    const deal = await createDeal({ contact_id: contact.id, title: `${contact.name} — new lead`, created_by, agent_id: await soleAgentId() });
    created.push({ contact, deal });
  }
  res.json({ imported: created.length, created });
});

// ---------- Contacts ----------
// A remark is a note someone wrote on a meeting. Older remarks were saved without a marker, so anything logged as a
// note that isn't one of the system's own ("deleted the meeting", "set deal value") counts as one.
// Who wrote an activity: what was recorded with it, else looked up by name among the team's members (older remarks).
async function authorResolver() {
  const members = await teamMembers(currentTeamId());
  return (a) => {
    const byMeta = a.meta?.role ? { by_role: a.meta.role, by_id: a.meta.author_id ?? null } : null;
    if (byMeta) return byMeta;
    const m = members.find((x) => x.name === a.made_by);
    return { by_role: m?.role || null, by_id: m?.role === 'agent' ? m.id : null };
  };
}

const isRemark = (a) => a.type === 'note' && (a.meta?.remark || !/ deleted the meeting\.$| set deal value to /.test(a.summary || ''));

app.get('/api/contacts', async (req, res) => {
  let contacts = await listContacts({ q: req.query.q });
  if (isAgent(req)) {
    const mine = await contactIdsOf(req);
    contacts = contacts.filter((c) => mine.has(c.id));
  }
  // Each contact shows the notes typed on it, the remarks left on its meetings, and (for Callers) which Agent it is with.
  const visibleDeals = await dealsVisibleTo(req, await listDeals());
  const agents = await roster();
  const remarks = new Map();
  const authorOf = await authorResolver();
  for (const a of await listActivities()) {
    if (a.contact_id == null || !isRemark(a)) continue;
    if (!remarks.has(a.contact_id)) remarks.set(a.contact_id, []);
    remarks.get(a.contact_id).push({ text: a.summary, by: a.made_by, at: a.at, ...authorOf(a) });
  }
  const out = [];
  for (const c of contacts) {
    const deal = visibleDeals.filter((d) => d.contact_id === c.id)[0]; // newest first
    const agentId = deal ? await agentOfDeal(deal) : null;
    out.push({
      ...c,
      remarks: (remarks.get(c.id) || []).slice(0, 5),
      deal_id: deal?.id ?? null,
      has_meeting: Boolean(deal?.scheduled_at),
      agent_id: agentId,
      agent_name: agents.find((a) => a.id === agentId)?.name || null,
    });
  }
  res.json(out);
});

// Lets the form warn about a duplicate number while it's still being typed.
app.get('/api/contacts/duplicate', callerOnly, async (req, res) => {
  const existing = await findContactByPhone(req.query.phone, { excludeId: req.query.exclude });
  res.json({ existing: existing ? { id: existing.id, name: existing.name, phone: existing.phone } : null });
});

function duplicatePhoneResponse(res, existing) {
  return res.status(409).json({
    error: 'duplicate_phone',
    message: `${existing.name} already has this number (${existing.phone}).`,
    existing: { id: existing.id, name: existing.name, phone: existing.phone },
  });
}

// Refuses any time-setting request whose typed wall-clock and stored instant disagree
// (see wallClockProblem in lib/tz.js).
const timeChecked = (req, res, next) => {
  const problem = wallClockProblem(req.body);
  if (problem) return res.status(409).json({ error: problem });
  next();
};

app.post('/api/contacts', callerOnly, timeChecked, async (req, res) => {
  const { name, phone, email, company, notes, created_by, scheduled_at, zoom_link, agent_id } = req.body;
  if (!name) return res.status(400).json({ error: 'name required' });
  const duplicate = await findContactByPhone(phone);
  if (duplicate) return duplicatePhoneResponse(res, duplicate);
  // Validate the Agent before saving anything, so a wrong choice never leaves a half-made contact behind.
  let chosenAgent = null;
  try {
    // With several Agents a contact must be given to one, meeting or not — an Agent only sees contacts that are
    // with them, so one with no Agent would be invisible to every Agent.
    chosenAgent = await resolveBookingAgent(agent_id, null);
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
  const contact = await createContact({ name, phone, email, company, notes, created_by });
  let deal = await createDeal({ contact_id: contact.id, title: `${contact.name}`, created_by, agent_id: chosenAgent });
  // Optional: book the meeting in the same step. If Zoom refuses, the contact
  // is still saved (nothing to roll back) and the error is handed back so the
  // caller can retry the booking from the deal.
  let meeting_error = null;
  if (scheduled_at) {
    try {
      deal = await bookMeeting(deal, contact, { scheduled_at, zoom_link, changed_by: created_by, agent_id: chosenAgent });
    } catch (err) {
      meeting_error = err.message;
    }
  }
  res.status(201).json({ contact, deal, meeting_error });
});

// Must be registered before '/api/contacts/:id' below, or Express would match
// "deleted" as an :id and this route would never be reached.
app.get('/api/contacts/deleted', async (req, res) => {
  const deleted = await listDeletedContacts();
  if (!isAgent(req)) return res.json(deleted);
  const mine = await contactIdsOf(req, { includeDeleted: true });
  res.json(deleted.filter((c) => mine.has(c.id)));
});

app.get('/api/contacts/:id', async (req, res) => {
  const contact = await getContact(req.params.id);
  if (!contact) return res.status(404).json({ error: 'not found' });
  res.json(contact);
});

app.patch('/api/contacts/:id', async (req, res) => {
  if (req.body?.phone) {
    const duplicate = await findContactByPhone(req.body.phone, { excludeId: req.params.id });
    if (duplicate) return duplicatePhoneResponse(res, duplicate);
  }
  const contact = await updateContact(req.params.id, req.body || {});
  if (!contact) return res.status(404).json({ error: 'not found' });
  res.json(contact);
});

// Deletes a contact — softly. It disappears from the Contacts list, Pipeline
// and Meetings along with its deals, and any real Zoom meetings those deals
// held are cancelled right away (that part can't be undone — Arron's actual
// calendar has to reflect it immediately). Everything else (the contact
// record, its deals, notes and activity history) stays and can be brought
// back from Contacts → Deleted. Open to both roles, same as it always was —
// removing a bad record isn't Caller-only the way adding one is.
app.delete('/api/contacts/:id', async (req, res) => {
  const contact = await getContact(req.params.id);
  if (!contact) return res.status(404).json({ error: 'not found' });
  const deals = await listDeals({ contact_id: contact.id });
  for (const deal of deals) {
    await cleanupZoomMeeting(deal);
    await dropGoogleEvent(deal);
    await forgetMeeting(deal.stat_ref);
  }
  await hideDealsForContact(contact.id);
  await deleteContact(contact.id, req.body?.deleted_by);
  // Only worth a heads-up if it wiped out meetings on someone's calendar. Sent
  // after the cascade, with no deal/contact ids, so the cascade can't eat it.
  const cancelled = deals.filter((d) => d.scheduled_at).length;
  if (cancelled) {
    const by = req.body?.deleted_by;
    await createNotification({
      type: 'contact_deleted',
      deal_id: null,
      contact_id: null,
      message: `${by || 'Someone'} deleted ${contact.name}, which cancelled ${cancelled} booked meeting${cancelled > 1 ? 's' : ''}. Restorable from Contacts → Deleted.`,
      from_name: by,
    });
  }
  res.json({ deleted: true, contact_id: contact.id, deals_removed: deals.length });
});

// The Deleted view and its two actions: bring a contact back, or remove it
// (and its deals/activities/notifications) for good. Open to both roles,
// matching the delete route itself.
app.post('/api/contacts/:id/restore', async (req, res) => {
  const contact = await getContact(req.params.id);
  if (!contact?.deleted_at) return res.status(404).json({ error: 'not found' });
  const restoredDeals = await restoreDealsForContact(contact.id);
  const restored = await restoreContact(contact.id);
  res.json({ ...restored, deals_restored: restoredDeals });
});

app.delete('/api/contacts/:id/forever', async (req, res) => {
  const contact = await getContact(req.params.id);
  if (!contact?.deleted_at) return res.status(404).json({ error: 'Only an already-deleted contact can be removed for good.' });
  const deals = await listDeals({ contact_id: contact.id, includeDeleted: true });
  for (const deal of deals) {
    await deleteDeal(deal.id);
    await deleteActivitiesFor({ deal_id: deal.id });
    await deleteNotificationsFor({ deal_id: deal.id });
  }
  await deleteActivitiesFor({ contact_id: contact.id });
  await deleteNotificationsFor({ contact_id: contact.id });
  await purgeContact(contact.id);
  res.json({ purged: true, contact_id: contact.id });
});

// ---------- Deals / pipeline ----------
app.get('/api/deals', async (req, res) => {
  const deals = await dealsVisibleTo(req, await listDeals({ stage: req.query.stage, contact_id: req.query.contact_id }));
  const withExtras = await Promise.all(
    deals.map(async (d) => ({
      ...d,
      contact: await getContact(d.contact_id),
    }))
  );
  res.json(withExtras);
});
app.get('/api/deals/next', async (req, res) => {
  const upcoming = (await dealsVisibleTo(req, await listDeals({ stage: 'meeting_booked' })))
    .filter((d) => d.scheduled_at && new Date(d.scheduled_at).getTime() > Date.now())
    .sort((a, b) => new Date(a.scheduled_at) - new Date(b.scheduled_at));
  const deal = upcoming[0] || null;
  res.json(deal ? { ...deal, contact: await getContact(deal.contact_id) } : null);
});
app.get('/api/stages', (req, res) => res.json(STAGES.map((s) => ({ key: s, label: STAGE_LABELS[s] }))));

// Any deal with a scheduled time, regardless of pipeline stage — a
// dedicated "Meetings" view instead of hunting through kanban columns.
app.get('/api/meetings', async (req, res) => {
  const when = req.query.when || 'all';
  const now = Date.now();
  const inRange = (m) => {
    const t = new Date(m.scheduled_at).getTime();
    return when === 'upcoming' ? t > now : when === 'past' ? t <= now : true;
  };
  // An Agent: only their own. A Caller: every Agent's, or just the ones picked with ?agents=.
  const agentIds = await selectedAgentIds(req);
  const everyDeal = [];
  for (const d of await dealsVisibleTo(req, await listDeals())) if (await dealMatchesAgents(d, agentIds)) everyDeal.push(d);
  const allDeals = everyDeal.filter((d) => d.scheduled_at);
  const withContacts = await Promise.all(
    allDeals
      .filter(inRange)
      // A lost deal's real Zoom meeting is already cancelled — there's nothing
      // left to attend, even if its stored time technically hasn't passed yet.
      .filter((d) => when !== 'upcoming' || d.stage !== 'lost')
      .map(async (d) => ({ ...d, contact: await getContact(d.contact_id) }))
  );
  const linkedIds = new Set(allDeals.filter((d) => d.zoom_meeting_id).map((d) => d.zoom_meeting_id));
  const zoomOnly = (await zoomOnlyForAgents(linkedIds, agentIds)).filter(inRange);
  const history = (await pastMeetingsOf(everyDeal)).filter(inRange);
  const combined = withContacts.concat(zoomOnly, history);
  combined.sort((a, b) => new Date(a.scheduled_at) - new Date(b.scheduled_at));
  res.json(await withAgentNames(await withAttendance(combined)));
});

app.get('/api/deals/:id', async (req, res) => {
  const deal = await getDeal(req.params.id);
  if (!deal) return res.status(404).json({ error: 'not found' });
  const [withAtt] = await withAttendance([deal]);
  const [named] = await withAgentNames([withAtt]);
  const authorOf = await authorResolver();
  res.json({
    ...named,
    contact: await getContact(deal.contact_id),
    activities: (await listActivities({ deal_id: deal.id })).map((a) => ({ ...a, ...authorOf(a) })),
  });
});

// The Agent states whether an interview was attended. Works on any meeting that has
// already started — current, earlier on the same deal, or booked directly in Zoom — and
// can be changed any time; the Analytics page follows it. status "unset" clears it.
app.post('/api/attendance', agentOnly, async (req, res) => {
  const { kind, deal_id, index, zoom_id, status } = req.body || {};
  if (!['attended', 'not_attended', 'unset'].includes(status)) return res.status(400).json({ error: 'status must be attended, not_attended or unset' });
  let ref;
  let at;
  if (kind === 'zoom') {
    if (!/^\d+$/.test(String(zoom_id))) return res.status(400).json({ error: 'zoom_id required' });
    ref = attendanceRef.zoom(zoom_id);
    const logged = (await readZoomLog()).find((e) => String(e.zoom_id) === String(zoom_id));
    if (logged && (await ownerOfEntry(logged)) !== req.user.id) return res.status(404).json({ error: 'not found' });
    at = logged?.start_time || req.body.scheduled_at;
  } else if (kind === 'deal' || kind === 'history') {
    let deal = await getDeal(deal_id);
    if (!deal || (await agentOfDeal(deal)) !== req.user.id) return res.status(404).json({ error: 'not found' });
    if (kind === 'deal') {
      if (!deal.scheduled_at) return res.status(400).json({ error: 'This deal has no meeting.' });
      if (!deal.stat_ref) {
        await backfillDealRefs([deal]);
        deal = await getDeal(deal_id);
      }
      ref = attendanceRef.deal(deal);
      at = deal.scheduled_at;
    } else {
      const h = deal.past_meetings?.[Number(index)];
      if (!h) return res.status(404).json({ error: 'not found' });
      ref = attendanceRef.history(deal, Number(index));
      at = h.scheduled_at;
    }
  } else {
    return res.status(400).json({ error: 'kind must be deal, history or zoom' });
  }
  const when = new Date(at).getTime();
  if (Number.isNaN(when)) return res.status(400).json({ error: 'meeting time unknown' });
  if (when > Date.now()) return res.status(400).json({ error: "That meeting hasn't happened yet." });
  await setAttendance(ref, status === 'unset' ? null : status, new Date(when).toISOString(), req.user.name);
  res.json({ ref, attendance: status === 'unset' ? null : status });
});

app.post('/api/deals/:id/stage', async (req, res) => {
  const before = await getDeal(req.params.id);
  const deal = await moveStage(req.params.id, req.body || {});
  if (!deal) return res.status(404).json({ error: 'invalid deal or stage' });
  if (deal.stage === 'lost') {
    await cleanupZoomMeeting(before);
    await dropGoogleEvent(before);
  }
  res.json(deal);
});

app.post('/api/deals/:id/schedule', callerOnly, timeChecked, async (req, res) => {
  const { zoom_link, scheduled_at, changed_by, agent_id } = req.body;
  if (!scheduled_at) return res.status(400).json({ error: 'scheduled_at required' });
  const existing = await getDeal(req.params.id);
  if (!existing) return res.status(404).json({ error: 'not found' });
  try {
    res.json(await bookMeeting(existing, await getContact(existing.contact_id), { scheduled_at, zoom_link, changed_by, agent_id }));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Give a contact (one with no meeting booked yet) to an Agent. Once a meeting is booked the Agent is the one it was
// booked with; to change that, delete the meeting and book it again with the other Agent.
app.post('/api/deals/:id/assign', callerOnly, async (req, res) => {
  const deal = await getDeal(req.params.id);
  if (!deal) return res.status(404).json({ error: 'not found' });
  if (deal.scheduled_at) return res.status(409).json({ error: 'A meeting is already booked with that Agent. Delete it and book again to change the Agent.' });
  const id = Number(req.body?.agent_id);
  if (!(await roster()).some((a) => a.id === id)) return res.status(400).json({ error: 'That Agent is not in this team.' });
  await setDealAgent(deal.id, id);
  res.json({ ok: true, agent_id: id });
});

// Deletes the meeting (cancels the real Zoom meeting first) but keeps the
// contact/deal — distinct from deleting the contact entirely.
app.delete('/api/deals/:id/meeting', callerOnly, async (req, res) => {
  const before = await getDeal(req.params.id);
  if (!before) return res.status(404).json({ error: 'not found' });
  await cleanupZoomMeeting(before);
  await dropGoogleEvent(before);
  await forgetMeeting(before.stat_ref);
  const deal = await cancelMeeting(req.params.id, { changed_by: req.body?.changed_by });
  if (before.scheduled_at) await notifyMeetingDeleted(before, req.body?.changed_by);
  res.json(deal);
});

app.post('/api/deals/:id/reschedule', callerOnly, timeChecked, async (req, res) => {
  const { scheduled_at, zoom_link, changed_by } = req.body;
  if (!scheduled_at) return res.status(400).json({ error: 'scheduled_at required' });
  const existing = await getDeal(req.params.id);
  if (!existing) return res.status(404).json({ error: 'not found' });

  // If this meeting's Zoom event is ours to manage, just move its time —
  // the join link stays exactly the same, nothing to re-share.
  const owner = await agentOfDeal(existing);
  if (!zoom_link && owner != null && existing.zoom_meeting_id && (await inAgent(owner, () => zoom.isConnected()))) {
    try {
      await inAgent(owner, () => zoom.updateMeetingTime(existing.zoom_meeting_id, { startTime: scheduled_at }));
    } catch (err) {
      return res.status(502).json({ error: `Zoom meeting update failed: ${err.message}` });
    }
  }

  // Switching to a link typed in by hand: the Zoom meeting we made is no longer
  // the one in use, so remove it rather than leave it in the agent's Zoom.
  if (zoom_link && existing.zoom_meeting_id) await cleanupZoomMeeting(existing);

  await backfillDealRefs([existing]);
  const deal = await rescheduleMeeting(req.params.id, { scheduled_at, zoom_link, changed_by });
  // Counted when the Agent flagged it; only count here if the Caller moved it unprompted.
  const dealRef = (await getDeal(deal.id)).stat_ref;
  if (!(await settleRescheduleRequest(dealRef))) await recordEvent('rescheduled', dealRef, existing.scheduled_at);
  await notifyRescheduleConfirmed(deal, changed_by);
  const calendar_warning = await syncGoogleEvent(deal, await getContact(deal.contact_id), existing.google_event_id);
  const fresh = (await getDeal(deal.id)) || deal;
  res.json(calendar_warning ? { ...fresh, calendar_warning } : fresh);
});

// The agent flags a problem with a remark; the caller is the one who
// actually picks the new time via the /reschedule route above.
app.post('/api/deals/:id/request-reschedule', agentOnly, async (req, res) => {
  const { remark, requested_by } = req.body;
  if (!remark) return res.status(400).json({ error: 'remark required' });
  const before = await getDeal(req.params.id);
  if (!before) return res.status(404).json({ error: 'not found' });
  const isEdit = Boolean(before.reschedule_requested);
  const deal = await requestReschedule(req.params.id, { remark, requested_by });
  // The Agent indicating a reschedule is what counts as "interview rescheduled" in Analytics.
  if (!before.stat_ref) await backfillDealRefs([before]);
  await recordRescheduleRequest((await getDeal(deal.id)).stat_ref, before.scheduled_at);
  // Sending again while the caller hasn't acted just changes the wording of the
  // request they already have, instead of piling up a second one.
  const open = isEdit ? await findOpenNotification({ type: 'reschedule_requested', deal_id: deal.id }) : null;
  if (open) {
    const contact = await getContact(deal.contact_id);
    await reviseNotification(open.id, {
      message: `${requested_by} changed the reschedule request for ${contact?.name || 'a client'}: "${remark}". Needs a new time.`,
    });
  } else {
    await notifyRescheduleRequested(deal, remark, requested_by);
  }
  res.json(deal);
});

// The agent changed their mind before the caller picked a new time.
app.delete('/api/deals/:id/request-reschedule', agentOnly, async (req, res) => {
  const before = await getDeal(req.params.id);
  if (!before?.reschedule_requested) return res.status(404).json({ error: 'There is no open reschedule request.' });
  const by = req.user.name;
  const deal = await withdrawRescheduleRequest(req.params.id, { by });
  await withdrawRescheduleCount((await getDeal(deal.id)).stat_ref);
  const open = await findOpenNotification({ type: 'reschedule_requested', deal_id: deal.id });
  if (open) await markDone(open.id);
  const contact = await getContact(deal.contact_id);
  await createNotification({
    type: 'reschedule_withdrawn',
    deal_id: deal.id,
    contact_id: deal.contact_id,
    message: `${by} withdrew the reschedule request for ${contact?.name || 'a client'} — the meeting stays as booked.`,
    from_name: by,
  });
  res.json(deal);
});

// Meetings booked directly in Zoom have no deal to attach a reschedule flag
// to, so this just raises a notification for whoever manages the calendar —
// they'll need to move it in Zoom itself, this app has no reach into it.
app.post('/api/zoom-meetings/:meetingId/request-reschedule', agentOnly, async (req, res) => {
  const { remark, requested_by, topic, scheduled_at } = req.body;
  if (!remark) return res.status(400).json({ error: 'remark required' });
  const when = scheduled_at ? formatWhen(scheduled_at) : 'the scheduled time';
  const meta = { zoom_meeting_id: req.params.meetingId, topic: topic || null, scheduled_at: scheduled_at || null, remark, agent_id: req.user.id };
  const logged = (await readZoomLog()).find((e) => String(e.zoom_id) === String(req.params.meetingId));
  await recordRescheduleRequest(`zoom-${req.params.meetingId}`, scheduled_at || logged?.start_time);
  const open = await findOpenNotification({ type: 'reschedule_requested', zoom_meeting_id: req.params.meetingId });
  if (open) {
    await reviseNotification(open.id, {
      message: `${requested_by} changed the reschedule request for "${topic || 'a Zoom meeting'}" (${when}): "${remark}". Needs a new time.`,
      meta,
    });
  } else {
    await createNotification({
      type: 'reschedule_requested',
      deal_id: null,
      contact_id: null,
      message: `${requested_by || 'Someone'} asked to reschedule "${topic || 'a Zoom meeting'}" (${when}): "${remark}". Needs a new time.`,
      from_name: requested_by,
      meta,
    });
  }
  res.json({ ok: true });
});

app.delete('/api/zoom-meetings/:meetingId/request-reschedule', agentOnly, async (req, res) => {
  const open = await findOpenNotification({ type: 'reschedule_requested', zoom_meeting_id: req.params.meetingId });
  if (!open) return res.status(404).json({ error: 'There is no open reschedule request.' });
  await markDone(open.id);
  await withdrawRescheduleCount(`zoom-${req.params.meetingId}`);
  const by = req.user.name;
  await createNotification({
    type: 'reschedule_withdrawn',
    deal_id: null,
    contact_id: null,
    message: `${by} withdrew the reschedule request for "${req.body?.topic || open.meta?.topic || 'a Zoom meeting'}" — the meeting stays as booked.`,
    from_name: by,
  });
  res.json({ ok: true });
});

app.get('/api/followup-outcomes', (req, res) => {
  res.json(Object.entries(FOLLOWUP_OUTCOMES).map(([key, v]) => ({ key, label: v.label })));
});

// Same idea as a deal's meeting follow-up, but for a Zoom-only meeting with
// no deal to update the stage on — this just records how it went.
app.post('/api/zoom-meetings/:meetingId/outcome', agentOnly, async (req, res) => {
  const { outcome, note, made_by, topic, scheduled_at } = req.body;
  const config = FOLLOWUP_OUTCOMES[outcome];
  if (!config) return res.status(400).json({ error: 'invalid outcome' });
  const when = scheduled_at ? formatWhen(scheduled_at) : 'the scheduled time';
  const meta = { zoom_meeting_id: req.params.meetingId, outcome, note: note || '', topic: topic || null, scheduled_at: scheduled_at || null, agent_id: req.user.id };
  const noteText = note ? ` Notes: ${note}` : '';
  // Logging again while the caller hasn't acted on it replaces the earlier entry.
  const open = await findOpenNotification({ type: 'meeting_outcome', zoom_meeting_id: req.params.meetingId });
  if (open) {
    await reviseNotification(open.id, {
      message: `${made_by} changed the outcome of "${topic || 'a Zoom meeting'}" (${when}) to: ${config.label}.${noteText}`,
      meta,
    });
  } else {
    await createNotification({
      type: 'meeting_outcome',
      deal_id: null,
      contact_id: null,
      message: `${made_by || 'Someone'} logged "${topic || 'a Zoom meeting'}" (${when}) as: ${config.label}.${noteText}`,
      from_name: made_by,
      meta,
    });
  }
  await setZoomOutcome(req.params.meetingId, { topic, start_time: scheduled_at }, { key: outcome, note: note || '', logged_at: new Date().toISOString() });
  await recordOnce('attended', `zoom-${req.params.meetingId}`);
  res.json({ ok: true });
});

app.post('/api/zoom-meetings/:meetingId/reschedule', callerOnly, timeChecked, async (req, res) => {
  const { scheduled_at, changed_by, topic } = req.body || {};
  if (!scheduled_at) return res.status(400).json({ error: 'scheduled_at required' });
  let owner;
  try {
    owner = await zoomMeetingOwner(req.params.meetingId, req.body?.agent_id);
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
  if (!(await inAgent(owner, () => zoom.isConnected()))) return res.status(400).json({ error: 'Zoom not connected' });
  try {
    await inAgent(owner, () => zoom.updateMeetingTime(req.params.meetingId, { startTime: scheduled_at }));
  } catch (err) {
    return res.status(502).json({ error: `Zoom reschedule failed: ${err.message}` });
  }
  await createNotification({
    type: 'rescheduled',
    deal_id: null,
    contact_id: null,
    message: `${changed_by || 'Someone'} moved "${topic || 'a Zoom meeting'}" to ${formatWhen(scheduled_at)}.`,
    from_name: changed_by,
    for_agent: owner,
  });
  await resolveZoomRescheduleRequests(req.params.meetingId);
  await recordOnce('fixed', `zoom-${req.params.meetingId}`);
  const zRef = `zoom-${req.params.meetingId}`;
  if (!(await settleRescheduleRequest(zRef))) {
    const logged = (await readZoomLog()).find((e) => String(e.zoom_id) === String(req.params.meetingId));
    await recordEvent('rescheduled', zRef, logged?.start_time);
  }
  res.json({ ok: true });
});

app.delete('/api/zoom-meetings/:meetingId', callerOnly, async (req, res) => {
  let owner;
  try {
    owner = await zoomMeetingOwner(req.params.meetingId, req.body?.agent_id);
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
  if (!(await inAgent(owner, () => zoom.isConnected()))) return res.status(400).json({ error: 'Zoom not connected' });
  try {
    await inAgent(owner, () => zoom.deleteMeeting(req.params.meetingId));
  } catch (err) {
    return res.status(502).json({ error: `Zoom delete failed: ${err.message}` });
  }
  const { deleted_by, topic, scheduled_at } = req.body || {};
  await createNotification({
    type: 'meeting_deleted',
    deal_id: null,
    contact_id: null,
    message: `${deleted_by || 'Someone'} deleted "${topic || 'a Zoom meeting'}"${
      scheduled_at ? ` (${formatWhen(scheduled_at)})` : ''
    } from Zoom.`,
    from_name: deleted_by,
    for_agent: owner,
  });
  await resolveZoomRescheduleRequests(req.params.meetingId);
  await forgetMeeting(`zoom-${req.params.meetingId}`);
  await forgetZoomMeeting(req.params.meetingId); // deleted on purpose: not history
  res.json({ ok: true });
});

app.post('/api/deals/:id/followup', agentOnly, async (req, res) => {
  const { outcome, note, changed_by } = req.body;
  const before = await getDeal(req.params.id);
  if (!before) return res.status(404).json({ error: 'not found' });
  // Only while there's a meeting to log, or an earlier outcome to change (the
  // caller booking, moving or deleting the meeting clears it — then it's locked).
  if (before.stage !== 'meeting_booked' && !before.outcome) {
    return res.status(400).json({ error: 'There is no meeting to log an outcome for.' });
  }
  const isEdit = Boolean(before.outcome);
  const deal = await logFollowUp(req.params.id, { outcome, note, changed_by });
  if (!deal) return res.status(400).json({ error: 'invalid deal or outcome' });
  if (deal.stage === 'lost') {
    await cleanupZoomMeeting(before);
    await dropGoogleEvent(before);
  }
  await backfillDealRefs([before]);
  await recordOnce('attended', (await getDeal(deal.id)).stat_ref);
  const label = FOLLOWUP_OUTCOMES[outcome].label;
  const open = isEdit ? await findOpenNotification({ type: 'meeting_outcome', deal_id: deal.id }) : null;
  if (open) {
    const contact = await getContact(deal.contact_id);
    await reviseNotification(open.id, {
      message: `${changed_by} changed the outcome of the meeting with ${contact?.name || 'a client'} to: ${label}.${note ? ` Notes: ${note}` : ''}`,
    });
  } else {
    await notifyOutcome(deal, label, note, changed_by);
  }
  res.json(deal);
});

app.post('/api/deals/:id/value', async (req, res) => {
  const deal = await updateDealValue(req.params.id, req.body || {});
  if (!deal) return res.status(404).json({ error: 'not found' });
  res.json(deal);
});


// Either role can leave a remark on a meeting (an Agent only on their own, see the gate above); the other side is told.
app.post('/api/deals/:id/note', async (req, res) => {
  const note = String(req.body?.note || '').trim().slice(0, 1000);
  if (!note) return res.status(400).json({ error: 'Write something first.' });
  req.body.note = note;
  // Who wrote it is recorded with the remark: their role, and which Agent if they are one.
  const deal = await addNote(req.params.id, { ...req.body, role: req.user.role, author_id: req.user.id });
  if (!deal) return res.status(404).json({ error: 'not found' });
  if (req.body?.note) await notifyRemark(deal, req.body.note, req.body.changed_by);
  res.json(deal);
});

app.get('/api/deals/:id/activities', async (req, res) => res.json(await listActivities({ deal_id: req.params.id })));

// ---------- Calendar export ----------
app.get('/api/deals/:id/calendar.ics', async (req, res) => {
  const deal = await getDeal(req.params.id);
  if (!deal || !deal.scheduled_at) return res.status(404).send('No scheduled meeting for this deal.');
  const contact = await getContact(deal.contact_id);
  const ics = buildIcs({
    uid: `deal-${deal.id}`,
    title: `Call with ${contact?.name || 'client'}`,
    description: deal.zoom_link ? `Zoom: ${deal.zoom_link}` : '',
    location: deal.zoom_link,
    start: deal.scheduled_at,
  });
  res.set('Content-Type', 'text/calendar; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="deal-${deal.id}.ics"`);
  res.send(ics);
});

app.get('/api/deals/:id/calendar-link', async (req, res) => {
  const deal = await getDeal(req.params.id);
  if (!deal || !deal.scheduled_at) return res.status(404).json({ error: 'no scheduled meeting' });
  const contact = await getContact(deal.contact_id);
  res.json({
    googleCalendarUrl: googleCalendarLink({
      title: `Call with ${contact?.name || 'client'}`,
      description: deal.zoom_link ? `Zoom: ${deal.zoom_link}` : '',
      location: deal.zoom_link,
      start: deal.scheduled_at,
    }),
    icsUrl: `/api/deals/${deal.id}/calendar.ics`,
  });
});

// ---------- Summary: reschedule requests (Caller's Summary) ----------
// What the agent has asked to move, and why. Deal-based requests come from the
// deals themselves (they clear as soon as the Caller picks a new time);
// requests on Zoom-only meetings exist only as notifications, so those are
// read from the still-open ones.
app.get('/api/summary/reschedule-requests', async (req, res) => {
  const agents = await roster();
  const agentName = (id) => agents.find((a) => a.id === id)?.name || null;
  const deals = (await dealsVisibleTo(req, await listDeals())).filter((d) => d.reschedule_requested);
  const items = await Promise.all(
    deals.map(async (d) => ({
      agent_id: await agentOfDeal(d),
      agent_name: agentName(await agentOfDeal(d)),
      kind: 'deal',
      deal_id: d.id,
      name: (await getContact(d.contact_id))?.name || 'unknown',
      scheduled_at: d.scheduled_at,
      remark: d.reschedule_requested.remark,
      requested_by: d.reschedule_requested.requested_by,
      requested_at: d.reschedule_requested.requested_at,
    }))
  );
  const zoomRequests = isAgent(req)
    ? []
    : (await listNotifications({ role: 'caller', status: 'new' })).filter((n) => n.type === 'reschedule_requested' && n.meta?.zoom_meeting_id != null);
  zoomRequests.forEach((n) =>
    items.push({
      agent_id: n.meta.agent_id ?? null,
      agent_name: agentName(n.meta.agent_id),
      kind: 'zoom',
      notification_id: n.id,
      zoom_meeting_id: n.meta.zoom_meeting_id,
      name: n.meta.topic || 'Zoom meeting',
      scheduled_at: n.meta.scheduled_at,
      remark: n.meta.remark,
      requested_by: n.from_name,
      requested_at: n.created_at,
    })
  );
  items.sort((a, b) => new Date(b.requested_at) - new Date(a.requested_at));
  res.json(items);
});

app.get('/api/summary/activities', async (req, res) => {
  const limit = Number(req.query.limit) || 12;
  let every = await listActivities();
  if (isAgent(req)) {
    const mine = await dealsVisibleTo(req, await listDeals({ includeDeleted: true }));
    const dealIds = new Set(mine.map((d) => d.id));
    const contactIds = new Set(mine.map((d) => d.contact_id));
    every = every.filter((a) => (a.deal_id != null && dealIds.has(a.deal_id)) || (a.contact_id != null && contactIds.has(a.contact_id)));
  }
  const activities = every.slice(0, limit);
  const withContacts = await Promise.all(
    activities.map(async (a) => ({ ...a, contact: a.contact_id ? await getContact(a.contact_id) : null }))
  );
  res.json(withContacts);
});

// Every meeting in a month, so the Summary calendar (both roles) can show
// which days have meetings without one request per day.
// The agent's Google Calendar events for a stretch of time, ready to sit next to
// the Zoom meetings. Anything that is really one of the Zoom meetings already
// listed (a Google event with a Zoom link, e.g. from Zoom's Calendar add-on) is
// dropped so it isn't shown twice. Only the caller gets these: the agent wants a
// clean calendar of Zoom meetings, so nothing from Google is ever sent to him.
async function googleCalendarItems({ from, to, knownZoomIds, knownEventIds = new Set() }) {
  const events = await gcal.listEvents({ from, to });
  return events
    // Events this app made for its own meetings are already shown as those meetings.
    .filter((e) => !knownEventIds.has(e.event_id) && !e.zoom_ids.some((id) => knownZoomIds.has(id)))
    .map(({ zoom_ids, transparent, event_id, ...e }) => e);
}

const ZOOM_ID_IN_LINK = /zoom\.us\/(?:j|my|w)\/(\d{8,})/i;

app.get('/api/summary/month', async (req, res) => {
  const [y, m] = (req.query.month || '').split('-').map(Number);
  // The month as Singapore reads it, not as this server's clock does — on Vercel
  // that's UTC, which would put a meeting at 1am on the 1st in the wrong month.
  const now = sgNow();
  const year = y || now.year;
  const monthIndex = m ? m - 1 : now.monthIndex;
  const { start: monthStart, end: monthEnd } = sgMonthRange(year, monthIndex);
  const inMonth = (meeting) => {
    const t = new Date(meeting.scheduled_at).getTime();
    return t >= monthStart.getTime() && t < monthEnd.getTime();
  };

  // Every deal with a meeting on it, whatever stage it's in now — logging an
  // outcome moves the deal on, but the meeting still happened and stays put.
  // An Agent sees only their own; a Caller sees every Agent's, or just the ones ticked (?agents=1,2).
  const agentIds = await selectedAgentIds(req);
  const everyDeal = [];
  for (const d of await dealsVisibleTo(req, await listDeals())) if (await dealMatchesAgents(d, agentIds)) everyDeal.push(d);
  const allDeals = everyDeal.filter((d) => d.scheduled_at);
  const withContacts = await Promise.all(allDeals.filter(inMonth).map(async (d) => ({ ...d, contact: await getContact(d.contact_id) })));

  const linkedIds = new Set(allDeals.filter((d) => d.zoom_meeting_id).map((d) => d.zoom_meeting_id));
  const zoomAll = await zoomOnlyForAgents(linkedIds, agentIds);
  const zoomOnly = zoomAll.filter(inMonth);
  const history = (await pastMeetingsOf(everyDeal)).filter(inMonth);

  // Padded a day each side; the browser only draws the days of the month it's showing.
  const knownZoomIds = new Set(
    [...linkedIds].map(String).concat(
      zoomAll.map((m) => m.id.replace('zoom-', '')),
      everyDeal.map((d) => (d.zoom_link || '').match(ZOOM_ID_IN_LINK)?.[1]).filter(Boolean)
    )
  );
  // Callers also get each ticked Agent's Google Calendar (the Agent's own view stays Zoom-only).
  const google = [];
  if (req.user.role === 'caller') {
    const names = await roster();
    const knownEventIds = new Set(everyDeal.map((d) => d.google_event_id).filter(Boolean));
    for (const id of agentIds) {
      const items = await inAgent(id, () =>
        googleCalendarItems({
          from: new Date(monthStart.getTime() - 86400000),
          to: new Date(monthEnd.getTime() + 86400000),
          knownZoomIds,
          knownEventIds,
        })
      );
      const name = names.find((a) => a.id === id)?.name || null;
      // Ids stay as they always were; with several Agents they get the Agent appended so two calendars never clash.
      google.push(...items.map((e) => ({ ...e, agent_id: id, agent_name: name, id: agentIds.length > 1 ? `${e.id}@${id}` : e.id })));
    }
  }

  const combined = withContacts.concat(zoomOnly, history, google);
  combined.sort((a, b) => new Date(a.scheduled_at) - new Date(b.scheduled_at));
  res.json(await withAgentNames(combined));
});

// The Agent's Analytics page, one month at a time: interviews fixed, attended and
// rescheduled, and how the ones he logged turned out (see lib/stats.js). `tz` is
// the browser's timezone offset so a month starts and ends where the viewer thinks it does.
app.get('/api/analytics', agentOnly, async (req, res) => {
  const deals = await dealsVisibleTo(req, await listDeals());
  await backfillDealRefs(deals);
  // Pick up any interviews booked straight in this Agent's Zoom that we haven't counted yet.
  await getZoomOnlyMeetings(new Set((await listDeals()).filter((d) => d.zoom_meeting_id).map((d) => d.zoom_meeting_id)), req.user.id);
  // Always Singapore's months. (A browser used to send its own offset here, which
  // let a device on another timezone see different month totals.)
  res.json(await monthlyAnalytics({ month: req.query.month, tz: TEAM_TZ_PARAM, agentId: req.user.id }));
});

// ---------- In-app notifications (replaces the old WhatsApp pings) ----------
app.get('/api/notifications', async (req, res) =>
  res.json(await listNotifications({ unreadOnly: req.query.unread === 'true', role: req.user.role, userId: req.user.id, status: req.query.status }))
);
app.get('/api/notifications/unread-count', async (req, res) => res.json({ count: await unreadCount({ role: req.user.role, userId: req.user.id }) }));
// Notifications addressed to a particular Agent can't be touched by the team's other Agents.
app.use('/api/notifications/:id', async (req, res, next) => {
  if (!/^\d+$/.test(req.params.id)) return next();
  const seen = await listNotifications({ role: req.user.role, userId: req.user.id });
  if (!seen.some((n) => n.id === Number(req.params.id))) return res.status(404).json({ error: 'not found' });
  next();
});
app.post('/api/notifications/:id/read', async (req, res) => {
  const n = await markRead(req.params.id);
  if (!n) return res.status(404).json({ error: 'not found' });
  res.json(n);
});
app.post('/api/notifications/:id/done', async (req, res) => {
  const n = await markDone(req.params.id);
  if (!n) return res.status(404).json({ error: 'not found' });
  res.json(n);
});
app.delete('/api/notifications/:id', async (req, res) => {
  const removed = await deleteNotification(req.params.id);
  if (!removed) return res.status(404).json({ error: 'not found' });
  res.json({ ok: true });
});
app.post('/api/notifications/read-all', async (req, res) => {
  await markAllRead({ role: req.user.role, userId: req.user.id });
  res.json({ ok: true });
});

// ---------- Zoom (the agent's own personal account) ----------
app.get('/auth/zoom', agentOnlyPage('Zoom'), async (req, res) => {
  if (!(await zoom.isConfigured())) return res.status(400).send('Zoom not configured — set ZOOM_CLIENT_ID / ZOOM_CLIENT_SECRET in .env.');
  const choices = await zoom.appChoices();
  if (!choices.length) return res.status(400).send('There is no Zoom app set up for your account yet — use "Own Zoom app" in the top bar, or ask whoever manages the site.');
  const appKey = String(req.query.app || choices[0].key);
  if (!choices.some((c) => c.key === appKey)) return res.status(400).send('Unknown Zoom app.');
  // The chosen app rides inside the state, which is checked against the cookie on the way back.
  const state = `${crypto.randomBytes(16).toString('hex')}.${appKey}`;
  setOAuthState(req, res, state);
  res.redirect(await zoom.buildAuthorizeUrl(state, appKey));
});

// Sends the browser home with the reason an OAuth connection failed, so the alert can say
// why instead of "check the server logs". Only ever shown to the signed-in Agent.
function oauthFailed(res, service, reason) {
  const clean = String(reason || 'unknown error').replace(/\s+/g, ' ').slice(0, 300);
  res.redirect(`/?${service}=error&reason=${encodeURIComponent(clean)}`);
}
function oauthReturnProblem(query, expected) {
  const { code, error, error_description, state } = query;
  if (error) return `${error}${error_description ? ` — ${error_description}` : ''}`;
  if (!code) {
    // Names only, never values — enough to tell "opened the address directly" from "Zoom sent something unexpected".
    const got = Object.keys(query).join(', ');
    return `Zoom did not send back a sign-in code (it sent: ${got || 'nothing'}). Start from the Connect Zoom button in this app, in one tab, and complete Zoom's sign-in — don't open the callback address yourself or use Zoom's own "Add app" / "Local test" buttons.`;
  }
  if (!state || !expected) return 'the sign-in session expired or the browser blocked cookies — try again in the same tab';
  if (state !== expected) return 'the sign-in did not match this browser session — try again';
  return null;
}

app.get('/auth/zoom/callback', agentOnlyPage('Zoom'), async (req, res) => {
  const { code } = req.query;
  const expected = takeOAuthState(req, res);
  const problem = oauthReturnProblem(req.query, expected);
  if (problem) return oauthFailed(res, 'zoom', problem);
  try {
    await zoom.exchangeCode(code, String(req.query.state).split('.')[1]); // state was verified above
    res.redirect('/?zoom=connected');
  } catch (err) {
    console.error('[zoom] oauth callback failed', err);
    oauthFailed(res, 'zoom', err.message);
  }
});

app.get('/api/zoom/status', async (req, res) => {
  if (isAgent(req)) {
    return res.json({
      configured: await zoom.isConfigured(),
      connected: await zoom.isConnected(),
      email: await zoom.connectedEmail(),
      apps: await zoom.appChoices(),
      custom: await zoom.customAppInfo(), // this Agent's own Zoom app, if any (never its Secret)
      redirect_uri: zoom.redirectUri(),
    });
  }
  // A Caller sees whether each Agent has connected Zoom (never anything of the connection itself), so the
  // booking form knows whether a meeting can be created on the chosen Agent's account.
  const agents = [];
  for (const a of await roster()) {
    agents.push({
      id: a.id,
      name: a.name,
      connected: await inAgent(a.id, () => zoom.isConnected()),
      email: await inAgent(a.id, () => zoom.connectedEmail()),
    });
  }
  res.json({ configured: agents.some((a) => a.connected), connected: agents.some((a) => a.connected), email: null, agents });
});

// A team keeping its own Zoom app's credentials. Agent only; the Secret is stored encrypted
// and is never returned by any route.
app.put('/api/zoom/app', agentOnly, async (req, res) => {
  const clientId = String(req.body?.client_id || '').trim();
  const clientSecret = String(req.body?.client_secret || '').trim();
  const label = String(req.body?.label || '').trim().slice(0, 40);
  if (clientId.length < 8 || clientId.length > 100 || /\s/.test(clientId)) return res.status(400).json({ error: 'That does not look like a Zoom Client ID.' });
  if (clientSecret.length < 8 || clientSecret.length > 200 || /\s/.test(clientSecret)) return res.status(400).json({ error: 'That does not look like a Zoom Client Secret.' });
  await zoom.saveCustomApp({ clientId, clientSecret, label });
  res.json({ custom: await zoom.customAppInfo() });
});

app.delete('/api/zoom/app', agentOnly, async (req, res) => {
  await zoom.removeCustomApp();
  res.status(204).end();
});

app.post('/api/zoom/disconnect', agentOnly, async (req, res) => {
  await zoom.disconnect();
  res.json({ ok: true });
});

// ---------- Google Calendar (the agent's own calendar, read-only) ----------
app.get('/auth/google', agentOnlyPage('Google Calendar'), (req, res) => {
  if (!gcal.isConfigured()) return res.status(400).send('Google Calendar is not set up — set GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET.');
  const state = crypto.randomBytes(16).toString('hex');
  setOAuthState(req, res, state, 'google');
  res.redirect(gcal.buildAuthorizeUrl(state));
});

app.get('/auth/google/callback', agentOnlyPage('Google Calendar'), async (req, res) => {
  const { code } = req.query;
  const expected = takeOAuthState(req, res, 'google');
  const problem = oauthReturnProblem(req.query, expected);
  if (problem) return oauthFailed(res, 'google', problem);
  try {
    await gcal.exchangeCode(code);
    res.redirect('/?google=connected');
  } catch (err) {
    console.error('[gcal] oauth callback failed', err);
    oauthFailed(res, 'google', err.message);
  }
});

app.get('/api/google/status', async (req, res) => {
  if (isAgent(req)) return res.json(await gcal.status());
  const agents = [];
  for (const a of await roster()) agents.push({ id: a.id, name: a.name, ...(await inAgent(a.id, () => gcal.status())) });
  res.json({ configured: gcal.isConfigured(), connected: agents.some((x) => x.connected), needs_reconnect: agents.some((x) => x.needs_reconnect), email: null, agents });
});

app.post('/api/google/disconnect', agentOnly, async (req, res) => {
  await gcal.disconnect();
  res.json({ ok: true });
});

// Catches anything that reaches here — a failed Redis call, a bad Zoom
// response, whatever — and returns a clean error instead of hanging.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err instanceof AuthError) return res.status(err.status).json({ error: err.message }); // expected: wrong password, full team...
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'That request could not be read.' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'That is too much to send at once.' });
  console.error('[unhandled]', err);
  res.status(500).json({ error: err.message || 'Internal server error' });
});

const PORT = process.env.PORT || 3000;
if (!process.env.VERCEL) {
  app.listen(PORT, () => {
    console.log(`schedule-hub listening on http://localhost:${PORT}`);
  });

  // Proactive reminders: check every 5 minutes for meetings coming up within
  // the reminder window (default 60 min) and raise a notification once per
  // meeting. Only makes sense with a long-running process, hence the guard.
  const REMINDER_CHECK_MS = 5 * 60 * 1000;
  checkAllTeamsReminders().catch((err) => console.error('[reminders] startup check failed', err));
  setInterval(() => {
    checkAllTeamsReminders().catch((err) => console.error('[reminders] check failed', err));
  }, REMINDER_CHECK_MS);
}

export default app;
