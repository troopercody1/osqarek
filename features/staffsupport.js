// Staff support (SS-XXXXXX): the "Help Center > Staff account" page and its requests.
//
// Public pages (no login, like the locked-login pages in features/security.js):
//   GET  /support/staff                 "Staff account": the list of staff support topics (locked login, password help, ...)
//   GET  /support/staff/new?topic=ID    the request form for one topic
//   POST /support/staff                 open a request  -> SS-XXXXXX
//   POST /support/staff/lookup          "Find my requests" (same proof as opening one)
//   GET  /support/staff/:id             the request thread (private link ?key=... or the same browser session)
//   POST /support/staff/:id/reply       add a reply (reopens a solved request)
//   POST /support/staff/:id/verify      type the identity-check code the support team DM'd to the member
//
// Dashboard owners only (Settings -> Account security lists them; /settings/security/* stays reachable in maintenance mode):
//   GET  /settings/security/staff/:id          thread + reply box + identity check
//   POST /settings/security/staff/:id/reply    reply / "send & solve" / reopen
//   POST /settings/security/staff/:id/delete   delete the request and its conversation
//   (the "Send verification code" button posts to /settings/security/verify-send/:id in features/security.js)
//
// Proof of who you are: the staff username plus the FIRST 2 digits and the LAST 4 digits of the Staff ID
// (ID format 12345-ABCDEF-1234 -> "12" and "1234"). The whole ID is never typed into these pages. The digits are checked
// against the decrypted ID by staffid.js partsMatch(). Wrong checks are throttled per login (5 per hour) on top of the per-IP
// limits in security.js, because 2 + 4 digits is a weaker proof than the full ID. A request never locks or suspends a login.
//
// "Contact ownership" requests are private to the dashboard owners: the owners are DM'd straight away and nothing about them
// (not even the username) goes to the mod log. Every other topic is announced in the mod log without its text, and DMs owners
// only when SECURITY_TICKET_DM_OWNERS=true (same switch as the SEC- requests).
//
// Identity check: from a request page an owner (or the bot support team with /security verify) can DM a one-time code to the
// Discord account linked to the login; the member types it on their request page and the request is stamped "Identity verified".
const crypto = require('crypto');
const { truncate } = require('./util');

// Topics shown on the Staff account page. "Locked login" is the existing SEC- flow, so it is listed there but not here.
// "Staff ID help" is also a SEC- request (created in POST /support/staff): solving it regenerates the Staff ID.
const TOPICS = [
    { id: 'password', icon: '🔑', name: 'Password help', desc: 'Forgot your password, or your temporary password does not work.' },
    { id: 'staffid', icon: '🪪', name: 'Staff ID help', desc: 'You think your Staff ID leaked, or you want a new one issued. A new Staff ID is generated when the request is solved.' },
    { id: 'access', icon: '🧭', name: 'Rank & dashboard access', desc: 'A dashboard page is missing, or your rank or permissions look wrong.' },
    { id: 'tools', icon: '🛠️', name: 'Staff commands & tools', desc: 'A staff command or a dashboard tool is not working for you.' },
    { id: 'general', icon: '💬', name: 'General staff support', desc: 'Anything else about being staff that is not covered above.' },
    { id: 'ownership', icon: '👑', name: 'Contact ownership', desc: 'A private message to the owners: only dashboard owners can read it.' },
];
const TOPIC = Object.fromEntries(TOPICS.map((t) => [t.id, t]));

const SUBJECT_MAX = 100;
const MAX_OPEN_PER_LOGIN = 5;
const CHECK_FAILS = { windowMs: 3600000, max: 5 }; // wrong Staff ID digit checks per login
const GENERIC_FAIL = 'That username and those Staff ID digits do not match a staff login.';

function register(ctx, h) {
    const { app } = ctx;
    const now = () => Date.now();
    const tickets = () => h.staffTickets();
    const digits = (v, n) => String(v ?? '').replace(/\D/g, '').slice(0, n);
    const botName = () => ctx.client?.user?.username || "OsQarek's Universe";
    const memberLink = (t) => `${h.baseUrl()}/support/staff/${t.id}?key=${t.key}`;
    const ownerLink = (t) => `${h.baseUrl()}/settings/security/staff/${t.id}`;
    const accountOf = (t) => ctx.getAdminUsers().find((a) => a.id === t.accountId) || null;
    const openCount = (accountId) => Object.values(tickets()).filter((t) => t.accountId === accountId && t.status !== 'solved').length;
    const mine = (accountId) => Object.values(tickets()).filter((t) => t.accountId === accountId).sort((a, b) => b.updatedAt - a.updatedAt);
    const countMsgs = (t) => t.messages.filter((m) => m.from !== 'event').length;
    const replyHits = new Map(); // ticket id -> [timestamps]

    const render = (res, view) => { res.set({ 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' }); return res.render('staff-support', view); };
    const base = () => ({
        mode: 'hub', botName: botName(), topics: TOPICS, topic: null, error: null, msg: null, isNew: false,
        ticket: null, account: null, accountState: {}, tickets: [], verify: null, memberUrl: null, selfId: null,
        form: { username: '', subject: '', body: '' }, limits: { max: h.TICKET_MSG_MAX, subject: SUBJECT_MAX },
        STATUS_LABEL: h.STATUS_LABEL, TOPIC,
    });

    // Same session-or-link rule as the SEC- requests.
    const allowed = (req, ticket, key) => {
        if (!ticket) return false;
        if (h.keyMatches(ticket, key)) { (req.session.ssKeys = req.session.ssKeys || {})[ticket.id] = ticket.key; return true; }
        return !!req.session?.ssKeys && h.keyMatches(ticket, req.session.ssKeys[ticket.id]);
    };
    const thread = (req, ticket, extra = {}) => {
        const account = accountOf(ticket);
        return { ...base(), mode: 'thread', ticket, account, topic: TOPIC[ticket.category] || null, verify: h.verifyState(account, ticket), ...extra };
    };

    // username + first 2 + last 4 digits -> { account } or { error }. Shared by "open a request" and "find my requests".
    async function checkProof(req, username, first2, last4) {
        const ip = h.normIp(req.ip);
        if (!username || !/^\d{2}$/.test(first2) || !/^\d{4}$/.test(last4)) return { error: 'Enter your staff username, the first 2 digits and the last 4 digits of your Staff ID.' };
        const account = h.findAccount(username);
        if (!account) { h.addStrikeSoft(ip); return { error: GENERIC_FAIL }; }
        const s = h.sec(account);
        const t = now();
        s.ssFails = (s.ssFails || []).filter((x) => t - x < CHECK_FAILS.windowMs);
        if (s.ssFails.length >= CHECK_FAILS.max) return { error: 'Too many incorrect Staff ID checks for this login. Try again in an hour, or ask an owner on Discord.' };
        const ok = h.idTools()?.partsMatch(account, first2, last4);
        if (ok === null) return { error: "This login's Staff ID can't be checked right now. Ask an owner on Discord to reissue it." };
        if (!ok) {
            s.ssFails.push(t);
            h.addStrikeSoft(ip);
            await h.persist();
            return { error: GENERIC_FAIL };
        }
        if (s.ssFails.length) { s.ssFails = []; await h.persist(); }
        return { account };
    }

    function newId() {
        const all = tickets();
        let id;
        do { id = 'SS-' + crypto.randomBytes(3).toString('hex').toUpperCase(); } while (all[id]);
        return id;
    }
    function prune() {
        const all = tickets();
        const ids = Object.keys(all);
        if (ids.length <= h.TICKET_KEEP) return;
        ids.sort((a, b) => (all[a].status === 'solved' ? 0 : 1) - (all[b].status === 'solved' ? 0 : 1) || all[a].updatedAt - all[b].updatedAt);
        for (const id of ids.slice(0, ids.length - h.TICKET_KEEP)) { delete all[id]; replyHits.delete(id); }
    }

    // ---------- public pages ----------
    app.get('/support/staff', (req, res) => render(res, { ...base(), mode: 'hub' }));

    app.get('/support/staff/new', (req, res) => {
        const topic = TOPIC[String(req.query.topic || '')];
        if (String(req.query.topic || '') === 'login') return res.redirect('/support/security');
        if (!topic) return res.redirect('/support/staff');
        render(res, { ...base(), mode: 'form', topic });
    });

    app.post('/support/staff', async (req, res) => {
        const topic = TOPIC[String(req.body.topic || '')] || null;
        const form = { username: h.cleanText(req.body.username, 64), subject: h.cleanText(req.body.subject, SUBJECT_MAX).replace(/\s+/g, ' '), body: h.cleanText(req.body.message, h.TICKET_MSG_MAX) };
        const fail = (error) => render(res, { ...base(), mode: topic ? 'form' : 'hub', topic, error, form });
        if (req.body.website) return fail('Something went wrong. Please try again.'); // honeypot
        if (!topic) return fail('Pick a topic first.');
        if (form.subject.length < 3) return fail('Give your request a short subject.');
        if (form.body.length < 10) return fail('Please describe the problem in a bit more detail.');

        const proof = await checkProof(req, form.username, digits(req.body.first2, 2), digits(req.body.last4, 4));
        if (proof.error) return fail(proof.error);
        const account = proof.account;
        if (openCount(account.id) >= MAX_OPEN_PER_LOGIN) return fail(`You already have ${MAX_OPEN_PER_LOGIN} open staff requests. Use "Find my requests" below the topics and reply on one of them.`);

        // Staff ID help is a SEC- request: same private link, same identity check, and solving it regenerates the Staff ID.
        if (topic.id === 'staffid') {
            if (h.openTicketFor(account.id)) return fail('You already have an open SEC- request for this login. Use the private link that was sent to your Discord DMs, or reply on it.');
            const sec = h.createTicket(account, { from: 'member', name: account.username, body: `${form.subject}\n\n${form.body}`, ip: req.ip, kind: 'staffid' });
            h.addTicketMessage(sec, 'event', 'System', 'Staff ID help request. Marking this request solved regenerates the Staff ID and DMs the new one.');
            (req.session.secKeys = req.session.secKeys || {})[sec.id] = sec.key;
            h.event(`Staff ID help request ${sec.id} opened for login "${account.username}".`);
            h.logToModLog('🪪 Staff ID Help Request', `**${sec.id}** · dashboard login **${account.username}**\n${h.secStaffLink(sec)}`, 0x5865F2);
            await h.persist();
            h.dmUser(account.discordId, h.ticketEmbed(`🪪 Staff ID help request ${sec.id} opened`,
                `Your Staff ID help request **${truncate(form.subject, 100)}** was received.\nWhen it is marked solved, your Staff ID is regenerated and the new one is DM'd to you.\n\n**Read and answer replies (private link, don't share it):**\n${h.secMemberLink(sec)}\n\nIf this wasn't you, tell an owner.`)).catch(() => { });
            h.notifyOwners(h.ticketEmbed(`🪪 ${sec.id}: Staff ID help`,
                `**${account.username}** (${account.rank}) opened a Staff ID help request.\n\n**${truncate(form.subject, 100)}**\n> ${truncate(form.body, 500)}\n\nRead, reply or verify them: ${h.secStaffLink(sec)}`)).catch(() => { });
            return res.redirect(`/support/security/${sec.id}?key=${sec.key}&new=1`);
        }

        const t = now();
        const ticket = {
            id: newId(), accountId: account.id, username: account.username, key: crypto.randomBytes(16).toString('hex'),
            category: topic.id, subject: form.subject, status: 'open', createdBy: 'member', createdAt: t, updatedAt: t, ip: h.maskIp(req.ip),
            messages: [{ from: 'member', name: account.username, body: form.body, at: t }],
        };
        tickets()[ticket.id] = ticket;
        prune();
        (req.session.ssKeys = req.session.ssKeys || {})[ticket.id] = ticket.key;

        const ownership = topic.id === 'ownership';
        if (!ownership) {
            h.event(`Staff support request ${ticket.id} (${topic.name}) opened for login "${account.username}".`);
            h.logToModLog('📨 Staff Support Request', `**${ticket.id}** · ${topic.name} · dashboard login **${account.username}**\n${ownerLink(ticket)}`, 0x5865F2);
        }
        await h.persist();

        h.dmUser(account.discordId, h.ticketEmbed(`📨 Staff support request ${ticket.id} opened`,
            `Your request **${truncate(ticket.subject, 100)}** (${topic.name}) was received.\n\n**Read and answer replies (private link, don't share it):**\n${memberLink(ticket)}\n\nIf this wasn't you, tell an owner.`)).catch(() => { });
        h.notifyOwners(h.ticketEmbed(`${ownership ? '👑' : '📨'} ${ticket.id}: ${ownership ? 'message for ownership' : topic.name}`,
            `**${account.username}** (${account.rank}) opened a staff support request.\n\n**${truncate(ticket.subject, 100)}**\n> ${truncate(form.body, 500)}\n\nRead, reply or verify them: ${ownerLink(ticket)}`, ownership ? 0xFFC857 : 0x5865F2), ownership).catch(() => { });
        res.redirect(`/support/staff/${ticket.id}?key=${ticket.key}&new=1`);
    });

    // "Find my requests": same proof as opening one (username + first 2 + last 4 digits).
    app.post('/support/staff/lookup', async (req, res) => {
        const username = h.cleanText(req.body.username, 64);
        const fail = (error) => render(res, { ...base(), mode: 'hub', error, form: { username, subject: '', body: '' } });
        if (req.body.website) return fail('Something went wrong. Please try again.'); // honeypot
        const proof = await checkProof(req, username, digits(req.body.first2, 2), digits(req.body.last4, 4));
        if (proof.error) return fail(proof.error);
        const list = mine(proof.account.id);
        if (!list.length) return fail('That login has no staff support requests yet. Pick a topic above to open one.');
        req.session.ssKeys = req.session.ssKeys || {};
        for (const t of list) req.session.ssKeys[t.id] = t.key; // the proof opens all of this login's requests in this browser session
        render(res, { ...base(), mode: 'list', account: proof.account, tickets: list, countMsgs });
    });

    app.get('/support/staff/:id', (req, res) => {
        const ticket = tickets()[String(req.params.id).toUpperCase()];
        if (!allowed(req, ticket, req.query.key)) return render(res, { ...base(), mode: 'hub', error: 'That request was not found, or the link is incomplete. Use the full link from your Discord DM, or "Find my requests".' });
        render(res, thread(req, ticket, { isNew: req.query.new === '1', msg: req.query.sent === '1' ? 'Reply sent.' : (req.query.verified === '1' ? 'Thank you, your identity was verified.' : null) }));
    });

    app.post('/support/staff/:id/reply', async (req, res) => {
        const ticket = tickets()[String(req.params.id).toUpperCase()];
        if (!allowed(req, ticket, req.body.key)) return res.redirect('/support/staff');
        const fail = (error) => render(res, thread(req, ticket, { error }));
        const body = h.cleanText(req.body.body, h.TICKET_MSG_MAX);
        if (!body) return fail('Write a message first.');
        if (countMsgs(ticket) >= h.TICKET_MAX_MESSAGES) return fail('This request reached its message limit. Ask an owner for help.');
        const t = now();
        const arr = (replyHits.get(ticket.id) || []).filter((x) => t - x < h.TICKET_REPLY_LIMIT.windowMs);
        if (arr.length >= h.TICKET_REPLY_LIMIT.max) return fail('You are sending messages too fast. Please wait a few minutes.');
        arr.push(t); replyHits.set(ticket.id, arr);

        h.addTicketMessage(ticket, 'member', ticket.username, body);
        ticket.status = 'open';
        await h.persist();
        const ownership = ticket.category === 'ownership';
        if (!ownership) h.logToModLog('💬 Staff Support Reply', `**${ticket.username}** replied on **${ticket.id}**.\n${ownerLink(ticket)}`, 0x5865F2);
        h.notifyOwners(h.ticketEmbed(`💬 ${ticket.id}: new message`, `**${ticket.username}** replied:\n\n> ${truncate(body, 500)}\n\n${ownerLink(ticket)}`), ownership).catch(() => { });
        res.redirect(`/support/staff/${ticket.id}?sent=1`);
    });

    // The member types the identity-check code that was DM'd to their Discord.
    app.post('/support/staff/:id/verify', async (req, res) => {
        const ticket = tickets()[String(req.params.id).toUpperCase()];
        if (!allowed(req, ticket, req.body.key)) return res.redirect('/support/staff');
        const account = accountOf(ticket);
        const code = String(req.body.code || '').replace(/\s+/g, '');
        const fail = (error) => { h.addStrikeSoft(h.normIp(req.ip)); return render(res, thread(req, ticket, { error })); };
        if (!account || !/^\d{6}$/.test(code)) return fail(h.VERIFY_FAIL_MSG.invalid);
        let r;
        try { r = await h.checkVerifyOtp(account, code, { ticket, via: 'website' }); } catch (err) { console.error('❌ [staff support] identity check failed:', err.message); return render(res, thread(req, ticket, { error: 'Something went wrong. Please try again.' })); }
        if (r.ok) return res.redirect(`/support/staff/${ticket.id}?verified=1`);
        return fail(h.VERIFY_FAIL_MSG[r.reason] || h.VERIFY_FAIL_MSG.invalid);
    });

    // ---------- dashboard owners ----------
    const guard = (req, res, next) => {
        if (!req.session?.user) return res.redirect('/login');
        if (!h.isOwnerSession(req)) return res.status(403).send('Only dashboard owners can open this page.');
        next();
    };
    const staffName = (req) => req.session.user.username;
    const back = (res, key, text, to) => res.redirect(`${to}?${key}=${encodeURIComponent(text)}`);
    const ticketOr404 = (req, res) => {
        const ticket = tickets()[String(req.params.id).toUpperCase()];
        if (!ticket) { res.status(404).send('Request not found.'); return null; }
        return ticket;
    };

    app.get('/settings/security/staff/:id', guard, (req, res) => {
        const ticket = ticketOr404(req, res);
        if (!ticket) return;
        const account = accountOf(ticket);
        res.set('Cache-Control', 'no-store');
        res.render('staff-support', {
            ...base(), mode: 'owner', ticket, account, accountState: account ? h.sec(account) : {}, topic: TOPIC[ticket.category] || null,
            verify: h.verifyState(account, ticket), memberUrl: memberLink(ticket), selfId: req.session.staffId,
            msg: String(req.query.msg || '').slice(0, 200) || null, error: String(req.query.err || '').slice(0, 200) || null,
        });
    });

    app.post('/settings/security/staff/:id/reply', guard, async (req, res) => {
        const ticket = ticketOr404(req, res);
        if (!ticket) return;
        const to = `/settings/security/staff/${ticket.id}`;
        const account = accountOf(ticket);
        const action = String(req.body.action || 'reply');
        const body = h.cleanText(req.body.body, h.TICKET_MSG_MAX);
        if (action === 'reopen') {
            ticket.status = 'open'; h.addTicketMessage(ticket, 'event', 'System', `Reopened by ${staffName(req)}.`);
            await h.persist(); return back(res, 'msg', 'Reopened.', to);
        }
        // Older SS- Staff ID help requests: marking one solved regenerates the Staff ID (once). New ones are SEC- requests.
        const solveRotate = async (wasSolved) => {
            if (wasSolved || ticket.category !== 'staffid' || !account) return '';
            const r = await h.rotateStaffId(account, staffName(req));
            if (!r.rotated) { h.addTicketMessage(ticket, 'event', 'System', '⚠️ The Staff ID could not be regenerated (Staff ID system unavailable).'); return ' The Staff ID could NOT be regenerated.'; }
            h.addTicketMessage(ticket, 'event', 'System', `🪪 Staff ID regenerated${r.delivered ? ' and sent to the member by DM' : ' (the DM was not delivered yet; an owner can reveal or reissue it)'}.`);
            return r.delivered ? ' The Staff ID was regenerated and DM\'d.' : ' The Staff ID was regenerated (DM not delivered yet).';
        };
        if (action === 'solve' && !body) {
            const wasSolved = ticket.status === 'solved';
            ticket.status = 'solved'; h.addTicketMessage(ticket, 'event', 'System', `Marked solved by ${staffName(req)}.`);
            const extra = await solveRotate(wasSolved);
            await h.persist(); return back(res, 'msg', `Marked solved.${extra}`, to);
        }
        if (!body) return back(res, 'err', 'Write a message first.', to);
        if (countMsgs(ticket) >= h.TICKET_MAX_MESSAGES) return back(res, 'err', 'Message limit reached for this request.', to);
        const wasSolved2 = ticket.status === 'solved';
        h.addTicketMessage(ticket, 'staff', staffName(req), body);
        ticket.status = action === 'solve' ? 'solved' : 'awaiting';
        let extra2 = '';
        if (action === 'solve') { h.addTicketMessage(ticket, 'event', 'System', `Marked solved by ${staffName(req)}.`); extra2 = await solveRotate(wasSolved2); }
        await h.persist();
        const sent = account?.discordId ? await h.dmUser(account.discordId, h.ticketEmbed(`💬 Reply to ${ticket.id}`, `${ticket.category === 'ownership' ? 'The owners' : 'The support team'} answered your request:\n\n> ${truncate(body, 900)}\n\nOpen your private link from the first DM, or:\n${memberLink(ticket)}`)) : false;
        back(res, 'msg', (sent ? "Reply sent and the member was DM'd." : 'Reply saved. The member has no Discord DM available, so give them their link (shown on this page).') + extra2, to);
    });

    app.post('/settings/security/staff/:id/delete', guard, async (req, res) => {
        const ticket = ticketOr404(req, res);
        if (!ticket) return;
        delete tickets()[ticket.id];
        replyHits.delete(ticket.id);
        if (ticket.category !== 'ownership') {
            h.event(`Staff support request ${ticket.id} deleted by ${staffName(req)}.`);
            h.logToModLog('🗑️ Staff Support Request Deleted', `**${ticket.id}** (login **${ticket.username}**) was deleted by **${staffName(req)}**.`, 0xED4245);
        }
        await h.persist();
        back(res, 'msg', `Deleted ${ticket.id}.`, '/settings/security');
    });
}

module.exports = { register, TOPICS };
