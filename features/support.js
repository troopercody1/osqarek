// Help Center threads: members reply to their own support requests from the website, staff reply
// from Settings → Support requests, and every request carries a status, a created date and a
// last-activity date.
//
// Statuses (stored in request.status):
//   open      Open                    staff still need to answer (new request, or the member replied)
//   awaiting  Awaiting your reply     staff answered, ball is in the member's court
//   solved    Solved                  closed. A member reply reopens it.
//
// Request shape (db.supportRequests[]):
//   { id, type, discord, discordId, avatar, email, subject, message, status, createdAt, updatedAt,
//     messages: [{ id, from: 'member' | 'staff' | 'system', name, body, at }] }
// Requests saved before threads existed are upgraded on first read (see normalize()).
// Requests opened through the ticket system (features/tickets.js) also carry `ticket: {...}`. Their website
// replies and status changes are announced on the internal bus ('support:message' / 'support:status') so the
// ticket channel can mirror them.
//
// Member routes (Discord login from /support/login, only the request's owner gets in):
//   GET  /support/requests/:id            thread page
//   POST /support/requests/:id/reply      add a reply (reopens a solved request)
//   POST /support/requests/:id/solve      mark as solved
//   POST /support/requests/:id/verify     type the identity-check code the support team DM'd to the requester
// Staff routes (admin rank, same gate as the Mailbox):
//   GET  /settings/support                all requests, filterable by status
//   GET  /settings/support/:id            thread + reply box
//   POST /settings/support/:id/reply      reply (optionally "and mark solved")
//   POST /settings/support/:id/status     set Open / Awaiting reply / Solved
//   POST /settings/support/:id/verify-send  DM a one-time identity-check code to the requester's Discord account
//   POST /settings/support/:id/verify-code  confirm a code the requester read back to staff
//   POST /settings/support/:id/delete     OWNERS ONLY: permanently delete the request (and its ticket channel, if it still exists)
const crypto = require('crypto');
const mailbox = require('./mail');
const { bus } = require('./context');

const ID_RE = /^SR-[0-9A-F]{6}$/;
const MAX_BODY = 3000;          // characters per message
const MAX_MESSAGES = 60;        // member + staff messages per request (system lines don't count)
const TICKET_MAX_MESSAGES = 150; // tickets are live chats, so they get a bigger thread
const limitFor = (r) => (r.ticket ? TICKET_MAX_MESSAGES : MAX_MESSAGES);
const REPLY_LIMIT = 8;          // member replies ...
const REPLY_WINDOW = 10 * 60000; // ... per 10 minutes, per Discord account

// Identity check (send code / verify code). State lives on the request itself (r.idCheck) and the result is stamped
// on it (r.verifiedAt / verifiedBy / verifiedVia). The code only proves the requester controls the Discord account.
const VERIFY_TTL_MS = 10 * 60000;
const VERIFY_MAX_TRIES = 3;
const VERIFY_RESEND_MS = 60000;
const VERIFY_MAX_SENDS_PER_HOUR = 5;
const verifyHash = (r, code) => crypto.createHmac('sha256', process.env.SESSION_SECRET || 'fallback-secret').update(`identity:${r.id}:${r.discordId}:${code}`).digest('hex');
const VERIFY_SEND_MSG = {
    no_discord: 'This request has no linked Discord account (it was sent while logged out), so a code can\'t be sent.',
    cooldown: 'A code was just sent. Wait a minute before sending another.',
    limit: 'Too many codes were sent for this request in the last hour.',
    dm_failed: "The code couldn't be delivered (their Discord DMs may be closed).",
};
const VERIFY_FAIL_MSG = { expired: 'Invalid or expired code. Ask the support team to send a new one.', invalid: 'Invalid or expired code.', too_many: 'Too many wrong codes. That code is no longer valid, so ask the support team to send a new one.' };

const STATUS = {
    open:     { member: 'Open',                memberHint: 'Waiting for staff',         staff: 'Open' },
    awaiting: { member: 'Awaiting your reply', memberHint: 'Staff are waiting on you',  staff: 'Awaiting member' },
    solved:   { member: 'Solved',              memberHint: 'This request is closed',    staff: 'Solved' },
};
const LEGACY_STATUS = { progress: 'open', resolved: 'solved', closed: 'solved' };

const clean = (v, max) => String(v || '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').replace(/\r\n/g, '\n').trim().slice(0, max);
const noPing = (v) => String(v).replace(/@/g, '@\u200b'); // user text must never ping anyone via webhook/DM
const newMsgId = () => 'm' + crypto.randomBytes(4).toString('hex');

const fullFmt = new Intl.DateTimeFormat('en-US', { dateStyle: 'long', timeStyle: 'short', timeZone: 'UTC' });
const full = (ms) => fullFmt.format(new Date(ms)) + ' UTC';
function ago(ms) {
    const s = Math.max(0, (Date.now() - ms) / 1000);
    const unit = (n, w) => `${n} ${w}${n === 1 ? '' : 's'} ago`;
    if (s < 60) return 'just now';
    const m = Math.floor(s / 60); if (m < 60) return unit(m, 'minute');
    const h = Math.floor(m / 60); if (h < 24) return unit(h, 'hour');
    const d = Math.floor(h / 24); if (d < 30) return unit(d, 'day');
    if (d < 365) return unit(Math.floor(d / 30), 'month');
    return unit(Math.floor(d / 365), 'year');
}
const avatarUrl = (id, hash) => (id && hash ? `https://cdn.discordapp.com/avatars/${id}/${hash}.${String(hash).startsWith('a_') ? 'gif' : 'png'}?size=64` : null);

// Upgrades an older request in place: adds the thread, maps old statuses, fills updatedAt.
function normalize(r) {
    if (!Array.isArray(r.messages)) {
        r.messages = [{ id: 'm0', from: 'member', name: r.discord, body: r.message || '', at: r.createdAt }];
    }
    if (!STATUS[r.status]) r.status = LEGACY_STATUS[r.status] || 'open';
    if (!r.updatedAt) r.updatedAt = r.messages.length ? r.messages[r.messages.length - 1].at : r.createdAt;
    return r;
}
const countOpen = (list) => (list || []).filter((r) => normalize(r).status === 'open').length;

function registerRoutes(app, { getDb, getClient, isAdminRank, safeSave, sendDiscordWebhook, legalLocals, baseUrl }) {
    const requests = () => { const db = getDb(); if (!Array.isArray(db.supportRequests)) db.supportRequests = []; return db.supportRequests; };
    const find = (id) => { const r = ID_RE.test(String(id)) ? requests().find((x) => x.id === id) : null; return r ? normalize(r) : null; };
    const threadUrl = (r) => `${baseUrl}/support/requests/${r.id}`;
    const back = (res, path, msg, isErr) => res.redirect(`${path}?${isErr ? 'err' : 'msg'}=${encodeURIComponent(msg)}`);
    const flash = (req) => ({ msg: clean(req.query.msg, 200) || null, err: clean(req.query.err, 200) || null });

    const addMessage = (r, from, name, body) => {
        const at = Date.now();
        const msg = { id: newMsgId(), from, name, body, at };
        r.messages.push(msg);
        r.updatedAt = at;
        if (r.ticket) bus.emit('support:message', r, msg); // mirrored into the ticket channel
    };
    const addEvent = (r, text) => addMessage(r, 'system', '', text);
    const setStatus = (r, status) => { r.status = status; r.updatedAt = Date.now(); if (r.ticket) bus.emit('support:status', r, status); };
    const realMessages = (r) => r.messages.filter((m) => m.from !== 'system').length;


    // ── Identity check: staff send a one-time code to the requester's Discord DMs ──
    const verifyState = (r) => {
        const c = r.idCheck;
        const pending = !!(c && c.exp > Date.now());
        return {
            pending, expiresAt: pending ? c.exp : null, sentBy: pending ? c.by : null,
            verified: !!r.verifiedAt, verifiedAt: r.verifiedAt || null, verifiedBy: r.verifiedBy || null, verifiedVia: r.verifiedVia || null,
            canSend: !!r.discordId,
        };
    };
    async function sendVerifyOtp(r, by) {
        if (!r.discordId) return { ok: false, reason: 'no_discord' };
        const t = Date.now();
        if (r.idCheck && t - (r.idCheck.sentAt || 0) < VERIFY_RESEND_MS) return { ok: false, reason: 'cooldown' };
        const sends = (r.idCheckSends || []).filter((x) => t - x < 3600000);
        if (sends.length >= VERIFY_MAX_SENDS_PER_HOUR) { r.idCheckSends = sends; return { ok: false, reason: 'limit' }; }
        const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
        let delivered = false;
        try {
            const user = await getClient()?.users.fetch(r.discordId);
            await user?.send({ embeds: [{
                title: '🛡️ Identity check from the support team', color: 0x5865F2,
                description: `**${noPing(by).slice(0, 80)}** from the support team asked to confirm it's really you on request **${r.id}**.\n\n` +
                    `Your code: **\`${code}\`**\nIt expires <t:${Math.floor((t + VERIFY_TTL_MS) / 1000)}:R> and works once.\n\n` +
                    `**What to do:** type it on your request page (${threadUrl(r)}), or read it to the support member who is helping you.\n` +
                    `**If you didn't contact support or weren't contacted by them, don't use it.** Ignore this message.\n` +
                    `It doesn't change anything on your account. Never share it anywhere else.`,
                footer: { text: `${r.id} · ${r.subject}`.slice(0, 200) }, timestamp: new Date().toISOString(),
            }] });
            delivered = !!user;
        } catch { delivered = false; }
        if (!delivered) return { ok: false, reason: 'dm_failed' };
        sends.push(t);
        r.idCheckSends = sends;
        r.idCheck = { hash: verifyHash(r, code), exp: t + VERIFY_TTL_MS, tries: 0, sentAt: t, by: String(by).slice(0, 80) };
        addEvent(r, `🛡️ Identity-check code sent to the requester's Discord DMs by ${by}.`);
        await safeSave();
        return { ok: true };
    }
    // reason: 'expired' | 'invalid' | 'too_many'
    async function checkVerifyOtp(r, code, via) {
        const t = Date.now();
        const c = r.idCheck;
        if (!c || c.exp < t) { r.idCheck = null; await safeSave(); return { ok: false, reason: 'expired' }; }
        c.tries += 1;
        const expected = Buffer.from(c.hash, 'hex');
        const actual = Buffer.from(verifyHash(r, String(code)), 'hex');
        if (expected.length === actual.length && crypto.timingSafeEqual(expected, actual)) {
            r.verifiedAt = t; r.verifiedBy = c.by; r.verifiedVia = via;
            r.idCheck = null;
            addEvent(r, `✅ Identity verified: a one-time code sent by ${c.by} to the requester's Discord account was ${via === 'website' ? 'entered by the requester on this page' : 'read back to the support team'}.`);
            await safeSave();
            return { ok: true };
        }
        if (c.tries >= VERIFY_MAX_TRIES) { r.idCheck = null; await safeSave(); return { ok: false, reason: 'too_many' }; }
        await safeSave();
        return { ok: false, reason: 'invalid' };
    }
    const cleanCode = (v) => String(v || '').replace(/\s+/g, '');

    // ── Tell the member staff answered (Discord DM and/or email, whichever works) ──
    async function notifyMember(r, { title, text, solved }) {
        if (r.discordId) {
            try {
                const user = await getClient()?.users.fetch(r.discordId);
                await user?.send({ embeds: [{
                    title, color: solved ? 0x57F287 : 0x5865F2,
                    description: noPing(text).slice(0, 1500) + `\n\n[Open your request](${threadUrl(r)})`,
                    footer: { text: `${r.id} · ${r.subject}`.slice(0, 200) }, timestamp: new Date().toISOString(),
                }] });
            } catch { /* DMs closed: they still get the email, and the thread is on the site */ }
        }
        mailbox.sendRequesterReplyNotice(r, { body: text, solved, url: r.discordId ? threadUrl(r) : null }).catch(() => {});
    }
    // ── Tell staff the member wrote back ──
    function notifyStaff(r, body, reopened) {
        sendDiscordWebhook({
            title: `${reopened ? '🔁 Reopened' : '💬 New reply on'} ${r.id}`,
            message: noPing(`**${r.discord}** · ${r.subject}\n\n${body.slice(0, 1500)}`),
            color: reopened ? 0xFEE75C : 0x5865F2,
        }).catch(() => {});
        mailbox.sendStaffReplyNotice(r, body).catch(() => {});
    }

    // ════════════════════ MEMBER SIDE ════════════════════
    const _replyHits = new Map(); // discordId -> [timestamps]
    const rateLimited = (id) => {
        const now = Date.now();
        const hits = (_replyHits.get(id) || []).filter((t) => now - t < REPLY_WINDOW);
        if (hits.length >= REPLY_LIMIT) return true;
        hits.push(now); _replyHits.set(id, hits);
        return false;
    };
    // Only the Discord account that submitted the request may open it; anyone else gets a plain 404.
    const mine = (req, res) => {
        const member = req.session.supportMember;
        if (!member) { res.redirect('/support/login?next=/support/my-requests'); return null; }
        const r = find(req.params.id);
        if (!r || !r.discordId || r.discordId !== member.id) {
            res.status(404).send('<h1>404</h1><p>Request not found. <a href="/support/my-requests">My Help Requests</a></p>');
            return null;
        }
        return r;
    };

    app.get('/support/requests/:id', (req, res) => {
        const r = mine(req, res); if (!r) return;
        const member = req.session.supportMember;
        res.render('support-thread', {
            ...legalLocals(), member, r, STATUS, ago, full,
            memberAvatar: avatarUrl(member.id, member.avatar), ...flash(req),
            limits: { max: MAX_BODY }, verify: verifyState(r),
        });
    });

    // The member types the identity-check code the support team DM'd to them.
    app.post('/support/requests/:id/verify', async (req, res) => {
        const r = mine(req, res); if (!r) return;
        const path = `/support/requests/${r.id}`;
        const code = cleanCode(req.body.code);
        if (!/^\d{6}$/.test(code)) return back(res, path, VERIFY_FAIL_MSG.invalid, true);
        let out;
        try { out = await checkVerifyOtp(r, code, 'website'); } catch (err) { console.error('❌ [support] identity check failed:', err.message); return back(res, path, 'Something went wrong. Please try again.', true); }
        if (out.ok) return back(res, path, 'Thank you, your identity was verified.');
        back(res, path, VERIFY_FAIL_MSG[out.reason] || VERIFY_FAIL_MSG.invalid, true);
    });

    app.post('/support/requests/:id/reply', async (req, res) => {
        const r = mine(req, res); if (!r) return;
        const path = `/support/requests/${r.id}`;
        const member = req.session.supportMember;
        const body = clean(req.body.body, MAX_BODY);
        if (body.length < 2) return back(res, path, 'Write a reply before sending.', true);
        if (realMessages(r) >= limitFor(r)) return back(res, path, 'This thread is full. Please submit a new request and mention this reference.', true);
        if (rateLimited(member.id)) return back(res, path, 'You are sending replies too quickly. Please wait a few minutes.', true);

        const reopened = r.status === 'solved';
        if (member.avatar) r.avatar = member.avatar;
        addMessage(r, 'member', member.username, body);
        if (reopened) addEvent(r, 'Request reopened by the requester');
        setStatus(r, 'open');
        await safeSave();
        notifyStaff(r, body, reopened);
        back(res, path, reopened ? 'Reply sent. Your request has been reopened.' : 'Reply sent.');
    });

    app.post('/support/requests/:id/solve', async (req, res) => {
        const r = mine(req, res); if (!r) return;
        const path = `/support/requests/${r.id}`;
        if (r.status !== 'solved') {
            addEvent(r, 'Marked as solved by the requester');
            setStatus(r, 'solved');
            await safeSave();
            sendDiscordWebhook({ title: `✅ Solved by requester ${r.id}`, message: noPing(`**${r.discord}** · ${r.subject}`), color: 0x57F287 }).catch(() => {});
        }
        back(res, path, 'Marked as solved. You can reply any time to reopen it.');
    });

    // ════════════════════ STAFF SIDE ════════════════════
    const guard = (req, res, next) => {
        if (!isAdminRank(req.session?.user)) return res.status(403).send('<h1>403 Forbidden</h1><p>Access denied.</p>');
        next();
    };
    const isOwner = (req) => req.session?.user?.id === 'admin' && req.session.user.rank === 'owner';
    const staffRender = (req, res, extra) => res.render('support-staff', {
        user: req.session.user, isOwner: isOwner(req), STATUS, ago, full, avatarUrl, view: 'list', list: [], counts: {}, filter: 'all', r: null,
        ...flash(req), ...extra,
    });

    app.get('/settings/support', guard, (req, res) => {
        const all = requests().map(normalize);
        const counts = { all: all.length, open: 0, awaiting: 0, solved: 0 };
        all.forEach((r) => { counts[r.status]++; });
        const filter = ['open', 'awaiting', 'solved'].includes(req.query.status) ? req.query.status : 'all';
        const q = clean(req.query.q, 100).toLowerCase();
        const list = all
            .filter((r) => filter === 'all' || r.status === filter)
            .filter((r) => !q || [r.id, r.subject, r.discord, r.email, r.type].some((v) => String(v || '').toLowerCase().includes(q)))
            .sort((a, b) => b.updatedAt - a.updatedAt);
        staffRender(req, res, { view: 'list', list, counts, filter, q });
    });

    app.get('/settings/support/:id', guard, (req, res) => {
        const r = find(req.params.id);
        if (!r) return back(res, '/settings/support', 'That request was not found.', true);
        staffRender(req, res, { view: 'thread', r, max: MAX_BODY, verify: verifyState(r) });
    });

    app.post('/settings/support/:id/reply', guard, async (req, res) => {
        const r = find(req.params.id);
        if (!r) return back(res, '/settings/support', 'That request was not found.', true);
        const path = `/settings/support/${r.id}`;
        const body = clean(req.body.body, MAX_BODY);
        if (!body) return back(res, path, 'Write a reply before sending.', true);
        if (realMessages(r) >= limitFor(r)) return back(res, path, 'This thread has reached its message limit.', true);

        const solve = req.body.solve === '1';
        addMessage(r, 'staff', req.session.user.username || 'Staff', body); // members only ever see "Support Team"
        if (solve) addEvent(r, 'Marked as solved by support');
        setStatus(r, solve ? 'solved' : 'awaiting');
        await safeSave();
        console.log(`💬 [support] ${req.session.user.username} replied to ${r.id}${solve ? ' (solved)' : ''}`);
        notifyMember(r, { title: solve ? 'Your request was solved' : 'New reply to your request', text: body, solved: solve });
        back(res, path, solve ? 'Reply sent and request marked as solved.' : 'Reply sent. Status is now "Awaiting member".');
    });

    app.post('/settings/support/:id/verify-send', guard, async (req, res) => {
        const r = find(req.params.id);
        if (!r) return back(res, '/settings/support', 'That request was not found.', true);
        const path = `/settings/support/${r.id}`;
        const out = await sendVerifyOtp(r, `${req.session.user.username || 'Staff'} (support)`);
        if (!out.ok) return back(res, path, VERIFY_SEND_MSG[out.reason] || 'Could not send the code.', true);
        console.log(`🛡️ [support] ${req.session.user.username} sent an identity-check code on ${r.id}`);
        back(res, path, 'Verification code sent to the requester\'s Discord DMs. Ask them to type it on their request page, or read it to you and confirm it below.');
    });

    // Staff confirm a code the requester read back to them.
    app.post('/settings/support/:id/verify-code', guard, async (req, res) => {
        const r = find(req.params.id);
        if (!r) return back(res, '/settings/support', 'That request was not found.', true);
        const path = `/settings/support/${r.id}`;
        const code = cleanCode(req.body.code);
        if (!/^\d{6}$/.test(code)) return back(res, path, VERIFY_FAIL_MSG.invalid, true);
        const out = await checkVerifyOtp(r, code, 'support');
        if (out.ok) return back(res, path, 'Identity verified.');
        back(res, path, VERIFY_FAIL_MSG[out.reason] || VERIFY_FAIL_MSG.invalid, true);
    });

    app.post('/settings/support/:id/delete', guard, async (req, res) => {
        if (!isOwner(req)) return back(res, '/settings/support', 'Only dashboard owners can delete tickets.', true);
        const r = find(req.params.id);
        if (!r) return back(res, '/settings/support', 'That request was not found.', true);
        // A ticket whose Discord channel still exists (open, or waiting out its close delay): remove the channel too.
        const channelId = r.ticket && r.ticket.channelId;
        if (channelId) {
            try {
                const ch = await getClient()?.channels.fetch(channelId).catch(() => null);
                if (ch) await ch.delete(`Ticket ${r.id} deleted by ${req.session.user.username}`);
            } catch (err) { console.error(`⚠️ [support] could not delete channel for ${r.id}:`, err.message); }
        }
        const list = requests();
        const i = list.indexOf(r);
        if (i !== -1) list.splice(i, 1);
        await safeSave();
        console.log(`🗑️ [support] ${req.session.user.username} deleted ${r.id}`);
        back(res, '/settings/support', `Deleted ${r.id}.`);
    });

    app.post('/settings/support/:id/status', guard, async (req, res) => {
        const r = find(req.params.id);
        if (!r) return back(res, '/settings/support', 'That request was not found.', true);
        const path = `/settings/support/${r.id}`;
        const next = String(req.body.status || '');
        if (!STATUS[next]) return back(res, path, 'Unknown status.', true);
        if (next !== r.status) {
            const wasSolved = r.status === 'solved';
            addEvent(r, `Status changed to ${STATUS[next].member} by support`);
            setStatus(r, next);
            await safeSave();
            if (next === 'solved') notifyMember(r, { title: 'Your request was solved', text: 'Support marked your request as solved. If you still need help, reply on the request page and it will reopen.', solved: true });
            else if (wasSolved) notifyMember(r, { title: 'Your request was reopened', text: 'Support reopened your request.', solved: false });
        }
        back(res, path, `Status set to ${STATUS[next].staff}.`);
    });
}

module.exports = { registerRoutes, normalize, countOpen, ago, full, avatarUrl, STATUS, MAX_BODY, MAX_MESSAGES, TICKET_MAX_MESSAGES, limitFor };
