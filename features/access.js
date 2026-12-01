// Per-user access control: switch the bot (everything) or just Modmail off for specific people, by Discord user ID.
// Staff are NOT exempt (see the Terms, section 4). The only exception is the hard-coded Bot Owner (botowner.js).
//
// Storage (db.accessBlocks): { [discordUserId]: { bot: bool, modmail: bool, reason, by, at } }
//   bot      the bot ignores this person everywhere: slash commands, buttons, forms, menus, DMs (Modmail),
//            @mention AI replies and the suggestion / confession channels. Auto-moderation and moderation actions
//            still apply to them, and the dashboard is not affected (dashboard access is managed in Staff Access).
//   modmail  only DMs to the bot are ignored (nothing is relayed to staff, no reply is sent).
// People banned with the older /userignore command (db.ignoredUsers) count as "bot" blocks and are listed here too.
//
// Dashboard (admin rank, same gate as the Mailbox):
//   GET  /settings/access          list + add form
//   POST /settings/access/set      add or change a block (Discord user ID, scopes, optional reason)
//   POST /settings/access/remove   lift every block for a Discord user ID
// Who can be blocked from the dashboard: anyone except the Bot Owner and yourself. A person who also has a staff login can
// only be changed by someone of a HIGHER rank (owner > admin > mod); the Bot Owner's login may change any staff login.

const { isBotOwner } = require('../botowner');

const ID_RE = /^\d{17,20}$/;
const RANK_VALUE = { owner: 3, admin: 2, mod: 1 };
const MAX_REASON = 200;

const clean = (v, max) => String(v || '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, max);

function blocks(db) {
    if (!db.accessBlocks || typeof db.accessBlocks !== 'object' || Array.isArray(db.accessBlocks)) db.accessBlocks = {};
    return db.accessBlocks;
}

// scope: 'bot' (everything) or 'modmail' (DMs to the bot). A bot-wide block also covers Modmail.
function isBlocked(db, userId, scope = 'bot') {
    if (!db || !userId) return false;
    const id = String(userId);
    if (isBotOwner(id)) return false;
    if (Array.isArray(db.ignoredUsers) && db.ignoredUsers.includes(id)) return true; // old /userignore ban = bot-wide
    const entry = db.accessBlocks && db.accessBlocks[id];
    if (!entry) return false;
    return scope === 'modmail' ? !!(entry.bot || entry.modmail) : !!entry.bot;
}

// Everything currently blocked, newest first, with the staff login (if any) that matches each ID.
function list(db, staffAccounts = []) {
    const out = [];
    const seen = new Set();
    for (const [id, e] of Object.entries(db.accessBlocks || {})) {
        if (!e || (!e.bot && !e.modmail)) continue;
        seen.add(id);
        out.push({ id, bot: !!e.bot, modmail: !!e.modmail, reason: e.reason || '', by: e.by || '', at: e.at || 0, legacy: false });
    }
    for (const id of (db.ignoredUsers || [])) {
        const sid = String(id);
        if (seen.has(sid)) continue;
        out.push({ id: sid, bot: true, modmail: false, reason: 'Banned with /userignore', by: '', at: 0, legacy: true });
    }
    out.sort((a, b) => (b.at || 0) - (a.at || 0));
    return out.map(e => {
        const staff = staffAccounts.find(u => u.discordId && String(u.discordId) === e.id) || null;
        return { ...e, staffUsername: staff ? staff.username : null, staffRank: staff ? staff.rank : null };
    });
}

function registerRoutes(app, { getDb, getClient, isAdminRank, getAdminUsers, currentStaff, isBotOwnerLogin, safeSave }) {
    const back = (res, { err = null, msg = null } = {}) =>
        res.redirect('/settings/access?' + (err ? 'err=' + encodeURIComponent(err) : 'msg=' + encodeURIComponent(msg || 'Done')));

    // May `actor` (a staff login) change the access of the person with this Discord ID?
    function canManage(req, targetId) {
        const actor = currentStaff(req);
        if (!actor) return 'Your staff login could not be found. Sign in again.';
        if (isBotOwner(targetId)) return 'The Bot Owner can\'t be blocked.';
        if (actor.discordId && String(actor.discordId) === targetId) return 'You can\'t change your own access.';
        const targetStaff = getAdminUsers().find(u => u.discordId && String(u.discordId) === targetId);
        if (targetStaff && !isBotOwnerLogin(req) && (RANK_VALUE[targetStaff.rank] || 0) >= (RANK_VALUE[actor.rank] || 0)) {
            return `That Discord ID belongs to a${targetStaff.rank === 'admin' ? 'n' : ''} ${targetStaff.rank} login. You can only change access for staff ranked below you.`;
        }
        return null;
    }

    app.get('/settings/access', (req, res) => {
        if (!isAdminRank(req.session.user)) return res.status(403).send('<h1>403 Forbidden</h1><p>Access denied.</p>');
        const db = getDb();
        const client = getClient();
        const entries = list(db, getAdminUsers());
        res.render('settings-access', {
            entries,
            botName: client?.user?.username || 'the bot',
            modmailOn: db.modmailEnabled !== false,
            msg: String(req.query.msg || '').slice(0, 200) || null,
            err: String(req.query.err || '').slice(0, 300) || null
        });
    });

    app.post('/settings/access/set', async (req, res) => {
        if (!isAdminRank(req.session.user)) return res.status(403).send('Forbidden');
        const db = getDb();
        const id = clean(req.body.userId, 30);
        if (!ID_RE.test(id)) return back(res, { err: 'Enter a valid Discord user ID (17–20 digits). Turn on Developer Mode in Discord, then right-click a user → Copy User ID.' });
        const denied = canManage(req, id);
        if (denied) return back(res, { err: denied });

        const bot = req.body.bot === 'on';
        const modmail = req.body.modmail === 'on';
        if (!bot && !modmail) return back(res, { err: 'Pick at least one thing to disable (the entire bot, or Modmail only).' });

        const reason = clean(req.body.reason, MAX_REASON);
        const store = blocks(db);
        const previous = store[id];
        const legacy = Array.isArray(db.ignoredUsers) ? db.ignoredUsers.slice() : null;
        store[id] = { bot, modmail: bot ? false : modmail, reason, by: req.session.user.username || 'staff', at: Date.now() };
        // A bot-wide block replaces the old /userignore entry for the same person; a modmail-only block must not leave it behind.
        if (legacy) db.ignoredUsers = legacy.filter(x => String(x) !== id);
        try { await safeSave(); }
        catch (err) {
            if (previous) store[id] = previous; else delete store[id];
            if (legacy) db.ignoredUsers = legacy;
            console.error('❌ [access] Failed to save:', err.message);
            return back(res, { err: 'Could not save the change. Please try again.' });
        }
        console.log(`🚫 [access] ${req.session.user.username} set ${bot ? 'BOT-WIDE' : 'MODMAIL-ONLY'} block on ${id}${reason ? ` (reason: ${reason})` : ''}`);
        return back(res, { msg: `${id} is now blocked from ${bot ? 'the entire bot' : 'Modmail'}.` });
    });

    app.post('/settings/access/remove', async (req, res) => {
        if (!isAdminRank(req.session.user)) return res.status(403).send('Forbidden');
        const db = getDb();
        const id = clean(req.body.userId, 30);
        if (!ID_RE.test(id)) return back(res, { err: 'That Discord ID is not valid.' });
        const targetStaff = getAdminUsers().find(u => u.discordId && String(u.discordId) === id);
        // Lifting a block follows the same rank rule, so a blocked staff member can't unblock themselves or a peer.
        const denied = canManage(req, id);
        if (denied) return back(res, { err: denied });

        const store = blocks(db);
        const previous = store[id];
        const legacy = Array.isArray(db.ignoredUsers) ? db.ignoredUsers.slice() : null;
        if (!previous && !(legacy && legacy.some(x => String(x) === id))) return back(res, { err: 'That person has no block to remove.' });
        delete store[id];
        if (legacy) db.ignoredUsers = legacy.filter(x => String(x) !== id);
        try { await safeSave(); }
        catch (err) {
            if (previous) store[id] = previous;
            if (legacy) db.ignoredUsers = legacy;
            console.error('❌ [access] Failed to save:', err.message);
            return back(res, { err: 'Could not save the change. Please try again.' });
        }
        console.log(`✅ [access] ${req.session.user.username} lifted the block on ${id}${targetStaff ? ` (staff login "${targetStaff.username}")` : ''}`);
        return back(res, { msg: `${id} can use the bot again.` });
    });
}

module.exports = { isBlocked, list, registerRoutes, ID_RE };
