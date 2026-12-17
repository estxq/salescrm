# Schedule Hub

A small in-house CRM for a caller / agent team, inspired by the parts of
HubSpot Sales Hub that were actually going to get used: a contact list, a
deal pipeline, real Zoom meetings, and a reporting dashboard. Everything — scheduling, remarks,
reschedule requests, notifications — happens on this dashboard. There is no
external chat integration; it's a single shared source of truth.

## What's in it

- **Accounts and teams**: nothing loads until you log in. Someone
  **creates a team** (email, password, whether they're a Caller or an Agent, and
  two sliders for how many **Callers** (1–5) and **Agents** (1–10) the team will
  have) and gets an **invite code**; everyone else chooses **Join a team**, enters
  the code and takes a free seat of the role they pick. When the seats are full
  nobody else can join, and anyone else who wants to use the app makes their own
  team. The size can be changed later (account menu → **Team size…**, Callers
  only): it can grow any time and shrink down to who is already in. Teams are fully
  separate: contacts, deals, notifications and the Zoom connections are stored
  per team, and the data layer refuses to read them without a team, so one team
  can't see another's.
- **Several Agents in one team**: every Agent connects **their own** Zoom and
  Google Calendar, and sees only the meetings that are with them. A Caller sees
  everything and picks **which Agent** each meeting is with (a dropdown on the
  new-contact form and in the meeting window; with a single Agent it's automatic).
  The Zoom meeting is then created on *that Agent's* Zoom account and tied to them,
  the Google Calendar event goes on *their* calendar, and the notification goes to
  *them* alone. On the Summary calendar and the Meetings list a Caller can tick
  which Agents to show — one, some or all at once; each Agent has a colour, and the
  Agents' Google Calendars appear (read-only) next to their Zoom meetings. An
  Agent's Analytics count only their own interviews.
- **Role-based views**: your role is fixed by your account, and it's enforced
  on the server, not just by hiding tabs. Caller sees Summary, Meetings,
  Contacts, Pipeline and handles calling and scheduling (adding contacts,
  scheduling, rescheduling, deleting meetings); Agent sees Summary, Meetings,
  Contacts, Analytics (no Pipeline) and just attends the meetings (requesting
  reschedules, logging follow-ups, connecting Zoom). Calling the other role's
  endpoints returns 403. Names on notes, bookings and notifications come from
  the logged-in account, never from what the browser sends.
- **Summary** (the landing page): both roles get the same month calendar of
  meetings (CRM meetings plus Zoom-only ones like interviews). The **Agent**
  also gets an "Upcoming" list of the next day's meetings above it. The
  **Caller** gets no upcoming list — instead a **Reschedule requests** card
  beside the calendar showing only what Arron has asked to move and his
  reason. A request on a CRM meeting opens the deal to pick the new time; a
  request on a Zoom-only meeting has a "Mark as done" (it also clears itself
  once the Caller moves or deletes that Zoom meeting in Meetings).
- **Google Calendar for the caller** (optional): the agent connects their own
  Google account once ("Share Google Calendar with Caller", top bar — only the
  calendar's owner can grant that), and their events then appear in green on the
  **caller's** Summary calendar next to the Zoom meetings. The agent's own
  calendar stays a clean calendar of Zoom meetings: the server never sends him
  the Google events, and he can stop sharing at any time. It's read-only — the
  app can't create, change or delete anything in Google. Only the primary
  calendar is read; cancelled and declined events are skipped; a Google event
  that is really one of the Zoom meetings (e.g. made by Zoom's Calendar add-on)
  isn't shown twice. Needs `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` — setup
  steps in `.env.example`. Two distinct ways this can go wrong show up
  identically to the agent as **"Reconnect Google Calendar"** (and to the
  caller as a plain "ask the Agent" notice, since only the account's owner can
  fix it): Google refusing to renew the login (revoked, or a test-mode app's
  weekly expiry), and a stored login that simply predates the calendar scope
  being added to the consent screen — connected and showing an email, but the
  events call itself gets refused, which otherwise looks exactly like an empty
  calendar with no explanation. Reconnecting (a fresh consent screen) fixes
  both. The rest of the calendar carries on regardless.
- **Meetings that have happened stay on the calendar** (greyed out, and in
  Meetings → Past) instead of disappearing. That covers a meeting whose deal
  moved on after an outcome was logged, an earlier meeting replaced when another
  one was booked for the same contact (kept on the deal as history), and
  Zoom-only interviews — Zoom stops listing those the moment they end, so the app
  remembers each one it sees (`lib/zoomlog.js`). The agent can still log or
  change an outcome on one that's over. A Zoom meeting deleted before it happened
  isn't kept, and a meeting that came and went without the app ever seeing it (or
  the daily job) can't be recovered.
- **Pipeline** (kanban): New Lead → Contacted → Meeting Booked → Proposal →
  Won / Lost. Drag a card between columns, or click it to open full deal
  detail — and a complete timestamped activity timeline, so there's nothing
  to scroll back through.
- **Zoom, on the agent's own account**: connect once ("Connect Zoom" in the
  top bar), and scheduling a meeting automatically creates a real Zoom
  meeting on that account — no copy-pasting links. Rescheduling moves the
  same Zoom meeting's time via the API, so the join link never changes.
  Marking a deal Lost deletes its Zoom meeting to keep the calendar clean.
  Without Zoom connected, scheduling falls back to a manual link field.
- **In-app notifications**: a bell icon in the top bar with an unread count.
  New bookings, reschedule requests, confirmed reschedules, and upcoming-
  meeting reminders all land here — click one to jump straight to the deal.
  Each one is addressed to the other role (the caller's actions go to the
  agent and vice versa) and tagged with who sent it. "Mark as done" moves a
  notification from the **New** tab to the **Old** tab, where it stays as
  history.
- **Scheduling moves the deal along**: a new contact starts as a Potential
  Client and the caller books a meeting when they're interested, either in
  the deal modal or straight from the New contact form. Booking moves the
  deal to Scheduled a Meeting; other stage changes happen by dragging cards
  on the Pipeline board, or via the agent's meeting follow-up.
- **Remarks**: a plain "Remarks" box on every deal for anything that doesn't
  fit anywhere else — logged straight to the activity timeline
  with who wrote it and when.
- **Reschedule requests, not silent edits**: the agent can't rebook the
  caller's calendar, so "Agent: ask to reschedule" doesn't change the time
  itself — it flags the deal with a remark and raises a notification for the caller
  (who can be sent an updated or withdrawn request until they act). The
  deal card gets a "⚠ reschedule requested" badge and the Caller's Summary
  lists it, until the caller picks the actual new time via "Caller: confirm
  new time" — which is what notifies the agent of the change.
- **Meeting follow-up** (agent only): after a meeting the agent logs how it
  went with just two choices — **Not interested** (→ Lost, and the Zoom meeting
  is removed) or **Interested** (→ back to Contacted, for the
  caller to book) — plus an optional note. It works the same on Zoom-only
  meetings. Marking Not interested cancels the real Zoom meeting immediately
  and clears the deal's own copy of that link, so nothing in the CRM keeps
  offering a "Join" or "Send" for a meeting that's actually gone — it also
  stops counting as "upcoming" even if its stored time technically hasn't
  passed, though it stays visible everywhere else as a record of what was
  scheduled.
- **Changing your mind (agent)**: a reschedule request or a logged outcome can
  be edited — or the request withdrawn — for as long as the caller hasn't acted
  on it. Editing revises the caller's existing notification instead of adding
  another. It locks once the caller books, moves or deletes that meeting (or
  marks the notification done, for Zoom-only meetings). Meetings rows show a
  "Reschedule requested" tag and the logged outcome, aligned on the same line.
  Logging **Not interested** closes the deal, which also hides the Caller's
  Schedule/Reschedule controls (below) — so a still-open reschedule request
  is cleared at the same moment, rather than left pointing at a control that
  just disappeared. **Interested** keeps the deal open and
  leaves a genuinely still-open request alone.
- **Analytics** (agent — his only stats page, no Pipeline), **one month at a
  time**, chosen with **Year** and **Month** dropdowns (it opens on the current
  month; a new year appears in the list by itself, and earlier years and months
  stay available; months that haven't happened yet can't be picked). For the
  chosen month it shows interviews fixed, interviews attended (ones he logged an
  outcome on) and reschedules made — each compared with the month before — plus a
  bar chart of how the meetings he logged turned out: **Not interested** vs
  **Interested**, and a "Monthly" table of every month of that year with a
  yearly total (click a row to open that month). Each number is counted in the
  month it happened — booked, outcome logged, moved — using the viewer's
  timezone. The counters come from a small event log (`lib/stats.js`); the chart
  counts what he currently has logged, so changing an outcome moves the bar.
  Interviews booked straight in Zoom are counted the first time the app sees them
  (whenever either of you opens it, or the daily job).
- **Sending the client the details**: the caller sends the meeting details first
  ("Send details" — right after booking, in the Meetings list and the deal
  window), and the agent reconfirms nearer the date ("Send reminder", different
  wording). Both open WhatsApp with the message ready.
- **Only one Zoom meeting per interview**: rescheduling moves the same Zoom
  meeting (so the join link stays the same). Booking again on a deal that
  already had one, or switching it to a hand-typed link, deletes the old Zoom
  meeting so only the new one is left.
- **Proactive reminders**: a background check runs every 5 minutes (and
  once at startup) and raises a notification when a scheduled meeting is
  within `REMINDER_WINDOW_MIN` (default 60) minutes out. Each meeting is
  reminded once; rescheduling resets it.
- **Calendar export**: every scheduled meeting also gets a "Add to Google
  Calendar" link and a downloadable `.ics` file, for anyone who wants it in
  their own calendar app too.
- **Contacts**: "All contacts" and "New contact" are separate views. Search
  ignores capitalisation and stray spaces and understands phone numbers
  however they're typed. Adding or editing a contact is refused (with a link
  to the existing one) if the phone number already belongs to someone —
  `91234567`, `6591234567` and `+65 9123 4567` all count as the same number —
  and contacts that already share a number are tagged "Duplicate number".
  Leads can also be imported from a Google Sheet (deduped the same way).
  **Deleting a contact is undoable**: it's a soft delete — the contact,
  its deals, notes and activity history all stay, just hidden from the
  normal views, and can be brought back any time from Contacts → Deleted
  (open to both roles, like deleting itself already was). "Delete forever"
  in that same view is the one truly permanent option, and only works on
  something already soft-deleted. The one part that can't be undone is any
  real Zoom meeting the contact had — that's cancelled immediately on
  delete, same as before, so Arron's actual calendar is never left showing
  a meeting the CRM has hidden. Restoring a deal that had one drops it back
  to Contacted with no live link, ready to rebook fresh (a new Zoom
  meeting means a new join link — the old one really is gone).
- **Zoom**: create an OAuth app at marketplace.zoom.us (Develop → Build App
  → General App), set its redirect URL to match `ZOOM_REDIRECT_URI`, and
  grant it meeting read/write/update/delete + user-read scopes. Put the
  Client ID/Secret in `.env`, restart, then open `/auth/zoom` in the app and
  sign in with **the agent's own Zoom account** to connect it. See the
  comments in `.env.example` for exact scope names.
- **Google Sheets**: make the leads sheet "anyone with the link can view",
  enable the Sheets API on a Google Cloud project, create an API key, set
  `GOOGLE_SHEETS_ID` + `GOOGLE_SHEETS_API_KEY`. Expected columns: Name,
  Phone, Notes, Status.
- **Reminders / calendar links**: set `BASE_URL` to your real public URL
  once this isn't running on localhost, and `REMINDER_WINDOW_MIN` to change
  how far ahead the reminder notification fires (default 60 minutes).

## If something looks stuck on "Loading…"

Every API call surfaces failures with a red banner at the top of the page
("Connection issue — retrying in the background") instead of failing
silently — if you see a card stuck loading with no banner, that's a real
bug worth reporting, not just the server being temporarily restarted. Each
Summary card also fails independently with its own "retry" link, so one
slow or broken endpoint can't freeze the other.

Every button that fires an API call (schedule, reschedule, delete, log an
outcome, save a remark, import leads, mark a notification done…) disables
itself for the length of that call, so a fast double-click — or clicking
again because the first click felt slow — can't submit the same action
twice (two Zoom meetings booked, two duplicate notifications, and so on).

## Deploying to Vercel

The app auto-detects Vercel and switches its data layer accordingly — no
code changes needed, just a couple of things to set up in the Vercel
dashboard once:

1. **Push this repo to GitHub** (if not already) and import it as a new
   Vercel project — it's a standard Express app under `api/index.js` +
   `vercel.json`, Vercel's Node runtime handles the rest.
2. **Add a Redis store**: Project → Storage → Marketplace → search
   "Upstash" (or "Redis") → create + connect it to this project. Vercel
   injects `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`
   automatically — the moment those exist, `lib/db.js` and `lib/zoom.js`
   switch from local JSON files to Redis on their own. Without this step,
   every write on Vercel would silently fail to persist between requests.
3. **Set environment variables** in Project → Settings → Environment
   Variables: same ones as `.env.example` (`ZOOM_CLIENT_ID/SECRET`,
   `ZOOM_REDIRECT_URI` pointed at your real `https://your-app.vercel.app/auth/zoom/callback`,
   `BASE_URL`, `GOOGLE_SHEETS_*`, `REMINDER_WINDOW_MIN`, and a
   random `CRON_SECRET`).
4. **Reminders on the Hobby plan**: `vercel.json` schedules
   `/api/cron/reminders` once a day (`0 0 * * *`) — that's the finest
   granularity Vercel's free tier allows for Cron. A once-daily check
   against a 60-minute reminder window will miss most meetings. Two ways
   around it: upgrade to Vercel Pro (cron can run every minute), or point a
   free external pinger (e.g. cron-job.org, or a scheduled GitHub Action in
   your own repo) at `https://your-app.vercel.app/api/cron/reminders` every
   5–10 minutes instead — send `Authorization: Bearer <CRON_SECRET>` and
   it'll work exactly the same way.

Locally, none of this matters: `npm start` keeps using JSON files on disk
and an in-process 5-minute timer, exactly as before.

## Data model

Plain JSON files under `data/` (`contacts.json`, `deals.json`,
`activities.json`, `notifications.json`, `accounts.json`, `teams.json`, plus a
per-team copy of each, and `zoom_account`) via `lib/db.js`'s tiny generic collection store when
running locally — good enough for one small team testing on a laptop. On
Vercel the same collections live in Upstash Redis instead (see above),
since serverless functions can't reliably write to disk.

## Accounts, sessions and teams

Passwords are hashed with scrypt (Node's built-in `crypto`, no extra
dependency) and never leave the server. A login sets an `HttpOnly`,
`SameSite=Lax` (and `Secure` over HTTPS) cookie signed with a secret — set
`SESSION_SECRET` to choose your own, otherwise one is generated once and kept
in the same store as the data. Sessions last 90 days and renew themselves whenever you use the app (so you stay logged in on that browser); the app never stores your password — your browser's password manager can, and the login form is set up for that. Five wrong passwords
lock an account for 15 minutes.

Accounts and teams live in shared `accounts` / `teams` collections; everything
else is keyed per team (`t<teamId>:contacts` and so on, `t1_contacts.json`
locally). Connections are per **Agent**: `t<teamId>:zoom_account:a<agentId>` (and the
same for Google Calendar and an Agent's own Zoom app). A team made before teams could have
several Agents kept one connection under `t<teamId>:zoom_account`; it belongs to the
team's first Agent, who picks it up automatically (and it is moved to their own key
on the next save). A deal carries `agent_id`; one without it (older, or not booked yet)
belongs to the team's only Agent, or to nobody until a Caller chooses.

**Data from before teams existed** (the original single-team data, including
its Zoom connection) is handed to the **first team ever created**, once. On a
deployment that already has data, sign up right after deploying so it goes to
you. The old un-prefixed copies are left in place as a backup (the Zoom token
is moved, not copied).

**Zoom is per Agent.** A new Agent starts with no Zoom connection; they
click "Connect Zoom" and sign in with their own account, and every meeting
booked with them (and every Zoom-only interview shown for them) comes from that
account — never another Agent's, whoever is asking. An Agent who hasn't connected can
still be booked with a pasted Zoom link. One thing outside this app: a Zoom OAuth app in development mode can
only be authorised by the Zoom account that created it — for other teams'
agents to connect their own Zoom, the app has to be published on the Zoom
Marketplace.

**Password reset by email.** Set `RESEND_API_KEY` and `EMAIL_FROM` (a sender you have verified with Resend) and "Forgot
password?" emails a 6-digit code (valid 15 minutes) straight to the address on the account, so nobody else is involved and a
person alone in their team can recover too. The screen words itself to match. If the provider is down or the settings are
missing, the code falls back to the teammates' bell card. The answer to "Forgot password?" is the same whether or not the
address is registered, and the code is never sent in the HTTP response.

**Making "forgot password" easier.** The Forgot password screen says plainly to ask a teammate to open their bell and send the
code; the code shows in the bell as its own card ("Password reset code", the code in large type, a Copy button). Logged-in
people can change their own password from the account menu (**Change password**, asks for the current one; wrong guesses count
toward the same 15-minute lockout as logging in). There is still no email, so a person alone in their team can't get a code.

**Notes and remarks reach the Agent.** The notes typed on the new-contact form and the remarks a Caller leaves on a meeting
show on the Agent's contact (Contacts tab) and in the meeting window; either role can edit a contact's notes later
(Contacts → Edit contact info). With several Agents every contact is given to one (the Agent dropdown is required),
because an Agent only sees contacts that are with them; a contact that somehow has none shows a yellow "Not given to an
Agent yet" box to the Caller with a **Give to an Agent** dropdown. The password-reset code from "Forgot password?" goes to
the whole team (other Agents included), not only the other role.

**Removing a Caller.** An Agent can take a Caller out of the team from the account menu (team list → **Remove** beside the Caller, after a confirmation). The Caller keeps their login but loses access to the team's data, the seat opens, and the invite code can fill it. Agents can't be removed this way, and only the Agent's own team is affected (`POST /api/team/members/:id/remove`).

**Leaving a team** (account menu → Leave team) removes you from it but keeps
your login: the team, its data and its invite code stay, your teammates get a
notification and see the invite code again for the free seat, and you land on a
screen to join or start another team. An Agent's own Zoom and Google Calendar
connections (personal accounts) are removed when they leave or delete their login.

**Deleting your account** (account menu → Delete my account, confirmed with
your password) removes only your login. The team's contacts, meetings, Zoom
connection and invite code stay, so someone holding the code can take the
free seat — that's also how a teammate is replaced. If you were in a team,
deleting also counts as leaving it: your teammate gets the same notification
as an explicit "Leave team" would give, so they know the seat is open.

**Forgot password**, with no email service: the "Forgot password?" link on the
login screen sends a 6-digit code not to an inbox, but to whoever else is on
the account's team, as an in-app notification (`type: 'password_reset'`) —
they relay it out of band (WhatsApp, in person), the same trust everything
else here already runs on. The code expires after 15 minutes, locks out after
6 wrong tries, and re-requesting it before it's used revises the same
notification instead of piling up more. Every response is worded identically
whether or not the email matches anything, so the flow can't be used to check
who has an account. **Limitation:** a solo account, or one whose only
teammate is also locked out, has no one to relay a code — they need whoever
manages the deployment.

Not included: email verification (there's no email service), so double-check
your address when signing up.

**Interview attendance is the Agent's own answer.** On any meeting that has already
started (Meetings tab → each past row, or the deal window) the Agent picks *Attended* or
*Not attended*, and can change it any time — current meetings, earlier meetings that were
replaced by a new booking, and meetings booked directly in Zoom. Analytics' "Interviews
attended" counts those answers. A meeting with no answer keeps the old rule (an outcome was
logged, so he went); giving an answer overrides that. **Every Analytics count is dated by the
interview's own (Zoom) date** — fixed, attended and the Not interested / Interested outcomes
fall in the month the meeting takes place, never the day it was booked, marked or edited, and
follow the meeting if it is later moved. **Interviews rescheduled** counts the moment the Agent
flags a meeting for rescheduling (his reschedule request), in the month of the interview he
flagged: editing the request doesn't add another, withdrawing it takes the count back, and the
Caller then setting the new time doesn't count a second time — but a Caller moving a meeting
nobody asked to move still counts once. Stored in the `attendance` collection, one record per meeting
(`lib/stats.js`); `POST /api/attendance`.

**Meetings booked in Schedule Hub are added to the Agent's Google Calendar.** When the
Agent's Google Calendar is connected with permission to write, each meeting the Caller
books, moves, deletes or cancels (including the Agent logging "Not interested", or a contact
being deleted) is created, moved or removed as an event "Call with <name>" with the Zoom
link and phone in the description. No attendees are added, so Google never emails the
client. Only events the app created are ever changed; their ids are kept on the deal. A
Google failure never undoes a booking: the Caller gets a short warning instead. The
Caller's Summary calendar hides those events (they already show as the meeting) but still
shows the Agent's other Google events. Needs the `.../auth/calendar.events` scope on the
Google consent screen; an older read-only connection keeps working for viewing and the
Agent sees an "Allow adding meetings" button to approve writing.

**Who can connect which Zoom account.** Every Agent connects their own Zoom, kept
separately per Agent. A Zoom app that isn't published only lets in accounts inside its owner's
Zoom account, so there are three ways to cover different teams: publish one Zoom app (best
long-term — one Client ID for everyone); add extra shared apps in the environment
(`ZOOM_CLIENT_ID_2`… up to `_20`, picked in the Zoom menu — and with `ZOOM_APP_EMAILS_N` listing the Schedule Hub login emails an app is for, each Agent sees only their own app, not a numbered list); or let a team save its **own**
Zoom app's Client ID + Secret in the app (Agent → **Own Zoom app**), stored per team with the
Secret encrypted (AES-256-GCM, key `ZOOM_CRED_KEY`, never sent back to the browser). A
connection remembers which app made it, so its token refreshes with the same credentials.

**Every time is Singapore time, whatever the device says.** A meeting is one
real moment, and both people must see the same clock time for it. Two things
used to break that: a Caller whose laptop/phone wasn't set to Singapore typed
"1:00 pm", the browser read it in *their* zone, and the Agent (in Singapore)
saw it 2 hours early; and text baked into a notification on the server used the
server's zone (UTC on Vercel). Now:

- `public/time.js` is the only place the browser handles time. Times typed into
  the schedule/reschedule/new-contact fields are read as Singapore time
  (`sgInputToISO`), shown times are formatted in Singapore time (`sgFormat`,
  `sgTime`, `sgDate`), and the calendar buckets meetings into days/months by
  Singapore date. The inputs are labelled "Singapore time", and a notice
  appears if the device's own timezone differs.
- `lib/tz.js` does the same on the server: notification/activity text
  (`formatWhen`), month ranges for the calendar, and analytics months.
- **Every request that sets a meeting time is cross-checked on the server.** The
  browser sends the instant *and* the wall-clock text typed (`scheduled_local`);
  if they don't describe the same Singapore moment — or the request comes from an
  old cached page that doesn't send it — the server refuses and saves nothing
  (`wallClockProblem` in `lib/tz.js`). Zoom is checked too: after creating or
  moving a meeting the app reads it back from Zoom and refuses (and removes a
  just-created meeting) if Zoom didn't store exactly that moment.
- Notifications are paged 5 at a time, newest first, with Newer/Older buttons.
- Singapore has no daylight saving, so a fixed UTC+8 is exact. For a team in
  another timezone, change `TEAM_TZ`/`TEAM_OFFSET_MIN` in `public/time.js` and
  `TEAM_TIMEZONE`/`TEAM_OFFSET_MIN` in `lib/tz.js` together.
- `npm run test:tz` runs the multi-timezone tests and a lint that fails if
  anyone reintroduces a device-timezone call (`toLocaleString`,
  `getTimezoneOffset`, `new Date(<typed value>)`) outside those two files.

Meetings booked *before* this fix by a Caller on a non-Singapore device were
stored 2 hours early (for UTC+10). Fix them by having the Caller use
Meetings → Reschedule and re-enter the right time; that also moves the real
Zoom meeting.

## Security

What the app does to keep a team's data safe, and what to set on the host.

**In the page.** Everything typed by a person or sent by another service (a contact's name, notes, a Zoom meeting's
title, a Google Calendar event, a link) is treated as text and escaped before it is shown; a link only becomes
clickable if it is an `https:`/`http:` address. A `Content-Security-Policy` backs that up: scripts may only come from
this site, nothing can be framed by another site, and no other site can be contacted from the page. A Zoom link typed
into a booking must be an `https://` address with no spaces or quotes, or the server refuses it.

**Sign-in.**
- Passwords are stored as salted scrypt hashes, 8–200 characters.
- Wrong passwords are limited three ways: 5 in a row locks the account for 15 minutes; a second, *atomic* counter
  (10 tries per 15 minutes per email) stops a burst of simultaneous guesses getting past that lock; and each network
  address is limited too (logins, sign-ups, reset codes and invite-code tries). The same limits cover "change password"
  and "delete my account".
- A password reset code works for 15 minutes with 6 guesses per code, and 10 guesses in total per hour however many
  codes are requested, with at most 5 codes an hour per account.
- Changing or resetting a password signs out every other browser (the session cookie carries a `session_epoch` that
  must match the account's). Cookies from before this existed keep working until the password is next changed.

**Requests.** Anything that changes data must come from the site's own page (`Origin` / `Sec-Fetch-Site` are checked,
on top of the `SameSite=Lax` cookie). Text fields must really be text, of a sensible length. A Zoom meeting id in an
address must be digits only (otherwise it could aim a call at a different part of the Zoom account). API answers are
never cached. Agents only see their own contacts, meetings, notifications and numbers, and only Callers can read the
leads sheet.

**Set these on Vercel** (Settings → Environment Variables):
- `CRON_SECRET` — **important.** Without it, anyone who knows the address can trigger the reminders job (it is rate
  limited to once a minute, but should be locked). Any long random string; Vercel Cron then sends it automatically.
- `SESSION_SECRET` — a long random string. Without it a signing secret is generated and kept in the same database as
  the data; setting it keeps the signing key out of the database. (Changing it signs everyone out once.)
- `ZOOM_CRED_KEY` — a long random string, so teams' own Zoom app secrets are encrypted with a key that isn't stored next
  to them. Keep it stable: changing it means teams must re-enter their Secret.

Tests: `test/security.test.mjs` (run from a copy with an empty `data/`, like the others) tries each attack above and
checks it fails.

