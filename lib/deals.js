import { all, insert, find, update, remove } from './db.js';
import { logActivity } from './activities.js';
import { formatWhen } from './tz.js';

export const STAGES = ['new', 'contacted', 'meeting_booked', 'proposal', 'won', 'lost'];

export const STAGE_LABELS = {
  new: 'Potential Client',
  contacted: 'Interested',
  meeting_booked: 'Scheduled a Meeting',
  proposal: 'Meeting Went Smooth',
  won: 'Won',
  lost: 'Not Interested',
};

// What the agent records after meeting someone: either they're out, or the
// caller should book another meeting. Each maps to a pipeline stage.
export const FOLLOWUP_OUTCOMES = {
  not_interested: { label: 'Not interested', stage: 'lost' },
  // Still interested: the deal goes back to Contacted so the Caller can book the next meeting.
  // (Called 'Schedule another meeting' until Oct 2026; the key is unchanged so old records still match.)
  follow_up: { label: 'Interested', stage: 'contacted' },
};

function touch(deal) {
  deal.updated_at = new Date().toISOString();
}

// includeDeleted is only for the contact restore/purge flow — a deal is
// soft-deleted alongside its contact (see hideDealsForContact below), the
// same undo story as the contact itself.
export async function listDeals({ stage, contact_id, includeDeleted = false } = {}) {
  let items = await all('deals');
  if (!includeDeleted) items = items.filter((d) => !d.deleted_at);
  if (stage) items = items.filter((d) => d.stage === stage);
  if (contact_id) items = items.filter((d) => d.contact_id === Number(contact_id));
  return items.slice().sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at));
}

export async function getDeal(id) {
  return find('deals', id);
}

export async function getNextMeeting() {
  const upcoming = (await all('deals'))
    .filter((d) => d.stage === 'meeting_booked' && d.scheduled_at && new Date(d.scheduled_at).getTime() > Date.now())
    .sort((a, b) => new Date(a.scheduled_at) - new Date(b.scheduled_at));
  return upcoming[0] || null;
}

export async function createDeal({ contact_id, title, value, stage, created_by, agent_id }) {
  const initialStage = STAGES.includes(stage) ? stage : 'new';
  const deal = await insert('deals', (id) => ({
    id,
    contact_id,
    title: title || 'New deal',
    value: Number(value) || 0,
    stage: initialStage,
    owner: created_by || 'unknown',
    agent_id: agent_id ?? null, // which Agent this meeting is with (set when it is booked)
    zoom_link: '',
    zoom_meeting_id: null,
    scheduled_at: null,
    reschedule_requested: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }));
  await logActivity({
    deal_id: deal.id,
    contact_id,
    type: 'stage_change',
    summary: `Deal created by ${deal.owner} (${STAGE_LABELS[initialStage]})`,
    made_by: created_by,
  });
  return deal;
}

export async function moveStage(id, { stage, changed_by, note }) {
  if (!STAGES.includes(stage)) return null;
  let prev;
  const deal = await update('deals', id, (d) => {
    prev = d.stage;
    d.stage = stage;
    touch(d);
  });
  if (!deal) return null;
  await logActivity({
    deal_id: deal.id,
    contact_id: deal.contact_id,
    type: 'stage_change',
    summary: `${changed_by || 'someone'} moved deal from ${STAGE_LABELS[prev]} to ${STAGE_LABELS[stage]}${
      note ? `: ${note}` : ''
    }`,
    made_by: changed_by,
  });
  return deal;
}

export async function scheduleMeeting(id, { zoom_link, zoom_meeting_id, scheduled_at, changed_by, agent_id }) {
  const deal = await update('deals', id, (d) => {
    // A meeting that already took place (it has an outcome, or its time has
    // passed) is history, not something to overwrite: keep it so it stays on the
    // calendar. One that's still ahead is simply being replaced.
    if (d.scheduled_at && (d.outcome || new Date(d.scheduled_at).getTime() <= Date.now())) {
      d.past_meetings = [
        ...(d.past_meetings || []),
        { scheduled_at: d.scheduled_at, outcome: d.outcome || null, stat_ref: d.stat_ref || null, archived_at: new Date().toISOString() },
      ];
    }
    d.zoom_link = zoom_link;
    d.zoom_meeting_id = zoom_meeting_id || null;
    if (agent_id !== undefined) d.agent_id = agent_id;
    d.scheduled_at = scheduled_at;
    d.stage = 'meeting_booked';
    d.reminded_at = null;
    d.reschedule_requested = null;
    d.outcome = null; // a new meeting: whatever was logged about the last one is history
    d.stat_ref = `deal-${d.id}-${Date.now()}`; // counts as a new interview (see lib/stats.js)
    touch(d);
  });
  if (!deal) return null;
  await logActivity({
    deal_id: deal.id,
    contact_id: deal.contact_id,
    type: 'meeting',
    summary: `${changed_by || 'Caller'} scheduled meeting for ${formatWhen(scheduled_at)}`,
    made_by: changed_by,
    meta: { zoom_link, scheduled_at },
  });
  return deal;
}

export async function rescheduleMeeting(id, { scheduled_at, zoom_link, changed_by }) {
  let prev;
  const deal = await update('deals', id, (d) => {
    prev = d.scheduled_at;
    d.scheduled_at = scheduled_at;
    if (zoom_link) {
      // Manual-mode override: this meeting is no longer the Zoom one we created.
      d.zoom_link = zoom_link;
      d.zoom_meeting_id = null;
    }
    d.reminded_at = null; // new time means the reminder window resets
    d.reschedule_requested = null; // this fulfills any pending request
    d.outcome = null;
    touch(d);
  });
  if (!deal) return null;
  await logActivity({
    deal_id: deal.id,
    contact_id: deal.contact_id,
    type: 'meeting',
    summary: `${changed_by || 'Caller'} confirmed new time — ${
      prev ? formatWhen(prev) : 'unset'
    } to ${formatWhen(scheduled_at)}`,
    made_by: changed_by,
  });
  return deal;
}

// Cancels the meeting without touching the contact/deal itself — clears the
// scheduling info and drops back to "contacted" so it's still a live lead,
// just without a meeting on the books. The actual Zoom meeting is cleaned
// up by the caller (server.js) before this runs, since that needs the
// zoom_meeting_id this function is about to null out.
// Gives a deal (one with no meeting yet) to an Agent.
export async function setDealAgent(id, agentId) {
  return update('deals', id, (d) => {
    d.agent_id = agentId;
  });
}

// Remembers which Google Calendar event mirrors a deal's meeting (null to forget it).
export async function setGoogleEvent(id, eventId) {
  return update('deals', id, (d) => {
    d.google_event_id = eventId || null;
  });
}

export async function cancelMeeting(id, { changed_by } = {}) {
  const deal = await update('deals', id, (d) => {
    d.scheduled_at = null;
    d.zoom_link = '';
    d.zoom_meeting_id = null;
    d.reminded_at = null;
    d.reschedule_requested = null;
    d.outcome = null;
    if (d.stage === 'meeting_booked') d.stage = 'contacted';
    touch(d);
  });
  if (!deal) return null;
  await logActivity({
    deal_id: deal.id,
    contact_id: deal.contact_id,
    type: 'note',
    summary: `${changed_by || 'someone'} deleted the meeting.`,
    made_by: changed_by,
  });
  return deal;
}

export async function markReminded(id) {
  return update('deals', id, (deal) => {
    deal.reminded_at = new Date().toISOString();
  });
}

// The agent flags that a meeting needs to move, with a remark explaining
// why. This does NOT change the time itself — the caller reads the remark and
// picks the actual new slot via rescheduleMeeting().
export async function requestReschedule(id, { remark, requested_by }) {
  const deal = await update('deals', id, (d) => {
    d.reschedule_requested = {
      remark: remark || '',
      requested_by: requested_by || 'agent',
      requested_at: new Date().toISOString(),
    };
    touch(d);
  });
  if (!deal) return null;
  await logActivity({
    deal_id: deal.id,
    contact_id: deal.contact_id,
    type: 'reschedule_request',
    summary: `${requested_by || 'agent'} asked to reschedule${remark ? `: ${remark}` : ''}`,
    made_by: requested_by,
  });
  return deal;
}

// Agent changed their mind: drop the request before the caller has acted on it.
export async function withdrawRescheduleRequest(id, { by }) {
  const deal = await update('deals', id, (d) => {
    d.reschedule_requested = null;
    touch(d);
  });
  if (!deal) return null;
  await logActivity({
    deal_id: deal.id,
    contact_id: deal.contact_id,
    type: 'reschedule_request',
    summary: `${by || 'agent'} withdrew the reschedule request`,
    made_by: by,
  });
  return deal;
}

// Records how the meeting went. Calling it again replaces the outcome — the
// agent can change their mind until the caller acts (scheduling, rescheduling
// or deleting the meeting clears `outcome`, see above).
export async function logFollowUp(id, { outcome, note, changed_by }) {
  const config = FOLLOWUP_OUTCOMES[outcome];
  if (!config) return null;
  const deal = await moveStage(id, { stage: config.stage, changed_by, note: note ? `${config.label} — ${note}` : config.label });
  if (!deal) return null;
  return update('deals', id, (d) => {
    d.outcome = { key: outcome, label: config.label, note: note || '', logged_by: changed_by || 'agent', logged_at: new Date().toISOString() };
    // A closed (lost) deal has no meeting left to move — the Caller's
    // Schedule/Reschedule controls hide once a deal is won or lost, so a
    // reschedule request left open here would point at a control that no
    // longer exists. Clearing it here matches every other place a meeting
    // stops being live (cancel, reschedule) already clearing the same flag.
    // The real Zoom meeting is also cancelled at this point (server.js calls
    // cleanupZoomMeeting when the stage becomes 'lost') — so zoom_link and
    // zoom_meeting_id are cleared too, or the Meetings tab and calendar would
    // keep showing a live-looking "Join" button, and the WhatsApp button
    // would keep offering to send a link that no longer opens anything.
    // scheduled_at is kept: the row still stands as a factual record of when
    // the meeting was to happen, just with nothing left to join.
    if (config.stage === 'lost') {
      d.reschedule_requested = null;
      d.zoom_link = '';
      d.zoom_meeting_id = null;
    }
  });
}

export async function updateDealValue(id, { value, changed_by }) {
  const deal = await update('deals', id, (d) => {
    d.value = Number(value) || 0;
    touch(d);
  });
  if (!deal) return null;
  await logActivity({
    deal_id: deal.id,
    contact_id: deal.contact_id,
    type: 'note',
    summary: `${changed_by || 'someone'} set deal value to ${deal.value}`,
    made_by: changed_by,
  });
  return deal;
}

export async function deleteDeal(id) {
  return remove('deals', id);
}

// Soft-deleting a contact takes its deals down with it (Pipeline/Meetings
// already exclude anything deleted_at) — this just stamps every deal that
// belongs to it, so listDeals()'s default filter hides them.
export async function hideDealsForContact(contactId) {
  const deals = await listDeals({ contact_id: contactId });
  const now = new Date().toISOString();
  for (const d of deals) {
    await update('deals', d.id, (deal) => {
      deal.deleted_at = now;
    });
  }
  return deals.length;
}

// Restoring the contact brings its deals back — but their real Zoom meetings
// were cancelled the moment the contact was deleted (that part genuinely
// can't be undone), so any that were booked come back without a live link:
// scheduled_at stays as a record, but a fresh meeting needs booking to
// actually meet. A deal that was mid-flight (meeting_booked) drops back to
// Contacted, the same place cancelling a meeting normally leaves it.
export async function restoreDealsForContact(contactId) {
  const deals = await listDeals({ contact_id: contactId, includeDeleted: true });
  const mine = deals.filter((d) => d.deleted_at);
  for (const d of mine) {
    await update('deals', d.id, (deal) => {
      deal.deleted_at = null;
      if (deal.zoom_link || deal.zoom_meeting_id) {
        deal.zoom_link = '';
        deal.zoom_meeting_id = null;
        if (deal.stage === 'meeting_booked') deal.stage = 'contacted';
      }
      deal.reschedule_requested = null; // stale either way — nothing left to act on until rebooked
    });
  }
  return mine.length;
}

export async function addNote(id, { note, changed_by, role, author_id }) {
  const deal = await getDeal(id);
  if (!deal) return null;
  await logActivity({ deal_id: deal.id, contact_id: deal.contact_id, type: 'note', summary: note, made_by: changed_by, meta: { remark: true, role: role || null, author_id: author_id ?? null } });
  return deal;
}
