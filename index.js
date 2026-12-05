process.env.TZ = 'Europe/London';
const crypto = require('crypto');
const defaultBannedWords = require('./default-banned-words.js');
const { commandNames: DEPLOYED_COMMAND_NAMES } = require('./commands');
const commandHandlers = require('./commands').handlers;
const confessionChannel = require('./commands/confessions/channel');
const riskManager = require('./features/risk');
const { deployCommands } = require('./deploy-commands.js');
const { extractUserIds, isTempChannelBlocked, buildTempChannelOverwrites } = require('./commands/tempChannelUtils');
// Answer key used to auto-grade the multiple-choice section of the
// co-owner application. Keyed by the form field name (e.g. q11_arguing_staff)
// so it lines up 1:1 with req.body when the application is submitted.
const coOwnerAnswerKey = require('./views/handlers/co-owner-answers.json');
// Named admin/staff logins for the settings dashboard, replacing the old
// single shared ADMIN_PASS. These live in the same database as everything
// else (db.adminUsers — saved to Redis/database.json via safeSave(), same
// as settings/cases/bannedWords), not a separate file.
// Shape: [{ id, username, password (scrypt hash, never plain text), rank: "owner" | "admin" | "mod", passwordChanged, discordId, ... }]
// Ranks (highest first):
//   owner - full /settings access. Can add and revoke admins and mods (anyone ranked below them) and edit admins/mods.
//           Owners can't add, edit or revoke other owners: only the Bot Owner's login can add or revoke owners.
//           The Bot Owner's own login can never be revoked.
//   admin - full /settings access, but in Staff Access can only add and edit mods.
//   mod   - normal dashboard only (/config etc.), no /settings.
// "passwordChanged": false (or missing) forces that account to pick a new
// password the next time it logs in.
const DEFAULT_ADMIN_USERS = [
    { username: 'me', password: '123456', rank: 'owner', passwordChanged: false }
];
// --- Staff ID ---
// Every staff login gets a private Staff ID (5 numbers-6 letters-4 numbers) the moment it is ranked in the dashboard;
// existing logins are backfilled by getAdminUsers(). The username is public (login only); the Staff ID is the
// recovery secret (unlock, security requests). Stored encrypted (AES-256-GCM, owners can read it back) plus a salted
// hash for checking — see features/staffid.js. Set STAFF_ID_KEY in the environment to keep the key off the database.
const staffIdTools = require('./features/staffid')(() => db);
const STAFF_RANKS = ['owner', 'admin', 'mod'];
const RANK_LABEL = { owner: 'Owner', admin: 'Admin', mod: 'Mod' };
const normalizeRank = (r) => (STAFF_RANKS.includes(r) ? r : 'mod');

// --- Password hashing ---
// Staff passwords are never stored in plain text: each is kept as "scrypt$<salt hex>$<hash hex>"
// (Node's built-in scrypt with a random 16-byte salt per password, no extra dependency). Logins compare
// in constant time. Any plain-text password left over from older versions is hashed automatically by
// getAdminUsers() (below), so no manual migration is needed.
const SCRYPT_PREFIX = 'scrypt$';
const scryptAsync = require('util').promisify(crypto.scrypt);
const isHashedPassword = (v) => typeof v === 'string' && v.startsWith(SCRYPT_PREFIX);
function hashPasswordSync(plain) {
    const salt = crypto.randomBytes(16);
    return SCRYPT_PREFIX + salt.toString('hex') + '$' + crypto.scryptSync(String(plain), salt, 64).toString('hex');
}
async function hashPassword(plain) {
    const salt = crypto.randomBytes(16);
    return SCRYPT_PREFIX + salt.toString('hex') + '$' + (await scryptAsync(String(plain), salt, 64)).toString('hex');
}
// Never throws; false for a wrong password or a malformed/legacy stored value.
async function verifyPassword(plain, stored) {
    if (!isHashedPassword(stored)) return false;
    const [, saltHex, hashHex] = stored.split('$');
    if (!saltHex || !hashHex) return false;
    const expected = Buffer.from(hashHex, 'hex');
    const actual = await scryptAsync(String(plain), Buffer.from(saltHex, 'hex'), expected.length);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}
// Checked against when the username doesn't exist, so a bad username takes as long as a bad password.
const DUMMY_PASSWORD_HASH = hashPasswordSync(crypto.randomBytes(8).toString('hex'));
// Returns db.adminUsers, self-healing (like db.bannedWords does) by seeding
// the default account if the list is ever missing or emptied out. Also:
//  - one-time migration: before owner/admin/mod existed, "admin" was the top, un-revocable rank, so
//    existing "admin" logins become "owner" (db.staffRanksV2 marks that this has run);
//  - gives every login a stable `id` so usernames can be edited without breaking sessions.
function getAdminUsers() {
    if (!Array.isArray(db.adminUsers) || db.adminUsers.length === 0) {
        db.adminUsers = DEFAULT_ADMIN_USERS.map(u => ({ ...u }));
        db.staffRanksV2 = true;
    }
    if (!db.staffRanksV2) {
        db.adminUsers.forEach(u => { if (u.rank === 'admin') u.rank = 'owner'; });
        db.staffRanksV2 = true;
    }
    let hashedLegacy = false;
    db.adminUsers.forEach(u => {
        if (!u.id) u.id = crypto.randomBytes(8).toString('hex');
        u.rank = normalizeRank(u.rank);
        if (staffIdTools.migrate(u, db.adminUsers)) hashedLegacy = true; // new login / predates Staff IDs / plain-text ID -> hash it; reuse the "persist right away" path below
        if (!isHashedPassword(u.password)) { // plain text from an older version (or the seeded default)
            u.password = hashPasswordSync(u.password == null ? crypto.randomBytes(8).toString('hex') : u.password);
            hashedLegacy = true;
        }
    });
    // Persist right away so the plain text doesn't linger in the database until some unrelated save.
    // Only once the bot is connected (the real database is loaded by then), never on the empty startup placeholder.
    if (hashedLegacy && client?.readyAt) Promise.resolve().then(() => safeSave());
    return db.adminUsers;
}
// True for owner + admin: anyone who may open /settings (and the pages gated with it).
function isAdminRank(sessionUser) {
    return sessionUser?.id === 'admin' && (sessionUser?.rank === 'owner' || sessionUser?.rank === 'admin');
}
function isOwnerRank(sessionUser) {
    return sessionUser?.id === 'admin' && sessionUser?.rank === 'owner';
}
// What a staff login of rank `actorRank` may do in Settings -> Staff Access.
// The Bot Owner's dashboard login: an owner login whose linked Discord ID is the hard-coded Bot Owner (botowner.js).
function isBotOwnerAccount(account) {
    return !!(account && account.rank === 'owner' && account.discordId && require('./botowner').isBotOwner(account.discordId));
}
// Owners add admins and mods (ranked below them); only the Bot Owner's login can also add owners.
function assignableRanks(actorRank, actorIsBotOwner = false) {
    if (actorRank === 'owner') return actorIsBotOwner ? ['owner', 'admin', 'mod'] : ['admin', 'mod'];
    if (actorRank === 'admin') return ['mod'];
    return [];
}
// Owners can revoke anyone ranked below them (admins, mods). The Bot Owner's login can revoke every login, owners
// included. Nobody can revoke their own login, and the Bot Owner's login can't be revoked by anyone.
function canRevokeStaff(actor, target) {
    if (!actor || !target || actor.id === target.id) return false;
    if (isBotOwnerAccount(target)) return false;
    if (isBotOwnerAccount(actor)) return true;
    return actor.rank === 'owner' && target.rank !== 'owner';
}
function canEditStaff(actor, target) {
    if (!actor) return false;
    if (actor.id === target.id) return true;
    if (actor.rank === 'owner') return target.rank !== 'owner'; // owners can't edit other owners
    if (actor.rank === 'admin') return target.rank === 'mod';
    return false;
}

// --- Staff credentials (managed from /settings → Staff Access) ---
// Each staff login is a db.adminUsers entry:
//   { username, password, rank, passwordChanged, discordId, discordTag, createdBy, createdAt }
// `discordId` is the Discord user the credential belongs to; the bot DMs that user when the login is
// added, edited or revoked. Owner logins can't be revoked from the dashboard (the revoke route refuses
// them), so nobody can lock the owners out.
const STAFF_USERNAME_RE = /^[A-Za-z0-9_.-]{3,24}$/;
const DISCORD_ID_RE = /^\d{17,20}$/;
// Sends a DM from the bot. Returns false (never throws) if the user has DMs closed / can't be found.
async function dmStaffMember(discordId, payload) {
    try {
        const user = await client.users.fetch(discordId);
        await user.send(payload);
        return true;
    } catch (err) {
        console.error(`⚠️ [staff] Could not DM ${discordId}:`, err.message);
        return false;
    }
}

// DMs a staff member their (plain) Staff ID. Returns true when delivered.
async function sendStaffIdDm(u, plainId, reissued = false, note = null) {
    return dmStaffMember(u.discordId, {
        embeds: [new EmbedBuilder()
            .setColor(0x5865F2)
            .setTitle(reissued ? '🪪 Your Staff ID was reissued' : '🪪 Your Staff ID')
            .setDescription(`Your staff login **${u.username}** (${RANK_LABEL[u.rank] || u.rank}) for the **${client?.user?.username || 'bot'}** dashboard ${reissued ? 'has a **new** Staff ID. Any earlier one no longer works.' : 'now has a Staff ID.'}`)
            .addFields(
                { name: 'Staff ID', value: `||\`${plainId}\`||`, inline: true },
                ...(note ? [{ name: 'Why', value: String(note).slice(0, 500) }] : []),
                { name: 'What it is', value: 'This is your **private recovery code**. Your username is only for logging in; you need this Staff ID (with your username) to unlock your account or open a security support request. **Never share it with anyone, including staff.** Support staff can\'t see it: if you lose it, an owner has to reissue it.' }
            )
            .setTimestamp()],
        allowedMentions: { parse: [] }
    });
}
// DMs each staff member their Staff ID once (existing logins that just got one, or logins whose Discord ID was
// just linked). Marks staffIdDmAt only when the DM was delivered, so closed DMs are retried on the next run.
// The ID is decrypted for the DM; if it can't be (hash-only ID from the earlier build, or the key changed) a new one is issued.
let _staffIdDmRunning = false;
async function dmPendingStaffIds() {
    if (_staffIdDmRunning) return;
    _staffIdDmRunning = true;
    try {
        const accounts = getAdminUsers();
        let changed = false;
        for (const u of accounts) {
            if (!u.discordId || u.staffIdDmAt) continue;
            let plain = staffIdTools.reveal(u);
            if (!plain) { plain = staffIdTools.issue(u, accounts, 'System (re-issued, unreadable)'); changed = true; }
            if (await sendStaffIdDm(u, plain)) { u.staffIdDmAt = Date.now(); changed = true; }
        }
        if (changed) await safeSave();
    } catch (err) {
        console.error('❌ [staff id] DM run failed:', err.message);
    } finally { _staffIdDmRunning = false; }
}

// Dashboard mailbox (IMAP read + SMTP reply) and the status-alert email helper.
const mailbox = require('./features/mail');
const { sendStatusChangeEmail } = mailbox;

// Help Center threads: member replies, staff replies, statuses (Open / Awaiting your reply / Solved).
const supportThreads = require('./features/support');
const access = require('./features/access'); // per-user bot / Modmail blocks (Settings -> Access control)
const training = require('./features/training'); // staff training quizzes (/train, Settings -> Staff training)
const helpCenter = require('./features/helpcenter');

// Runs slash-command registration in the background. This is intentionally
// NOT awaited/blocking anywhere in startup — if Discord's API is slow or
// unreachable this can fail/timeout without preventing the web server from
// binding its port or the bot from logging in.
function deployCommandsSafe() {
    deployCommands().catch((err) => {
        console.error('⚠️ Background command deployment failed (bot/dashboard unaffected):', err.message || err);
    });
}

const dns = require('dns');
if (typeof dns.setDefaultResultOrder === 'function') {
    dns.setDefaultResultOrder('ipv4first');
    console.log('🌐 DNS result order set to ipv4first (workaround for hosts with broken IPv6 routing to Discord).');
}

// --- ONE-TIME NETWORK PROBE ---
// Directly hits Discord's REST API with a hard 8s timeout, bypassing discord.js entirely,
// to prove/disprove whether this host's egress can reach Discord at all.
(function probeDiscordConnectivity() {
    const https = require('https');
    const start = Date.now();
    const req = https.get('https://discord.com/api/v10/gateway', { timeout: 8000 }, (res) => {
        console.log(`🩺 [probe] Reached discord.com — status ${res.statusCode} in ${Date.now() - start}ms`);
        res.resume();
    });
    req.on('timeout', () => {
        console.error(`🩺 [probe] TIMED OUT after ${Date.now() - start}ms reaching discord.com — egress to Discord is likely blocked/blackholed on this host.`);
        req.destroy();
    });
    req.on('error', (err) => {
        console.error(`🩺 [probe] ERROR reaching discord.com after ${Date.now() - start}ms:`, err.message);
    });
})();

require('dotenv').config();
const fs = require('fs');
const path = require('path');
// (crypto is required at the top of the file)
const express = require('express');
const dayjs = require('dayjs');
const relativeTime = require('dayjs/plugin/relativeTime');
const { getLavalink } = require('./commands/music/lavalink');
const { Redis } = require('@upstash/redis');
const session = require('express-session');
const axios = require('axios');

// Discord (and the Cloudflare edge in front of it) will occasionally return
// 429s to fresh/shared hosting IPs, including on OAuth token exchange. This
// retries a handful of times, honoring whatever retry-after it's given
// (falling back to a short delay), instead of failing the user's login on
// the first transient rate limit.
async function postWithRateLimitRetry(url, body, options, { maxRetries = 2 } = {}) {
    for (let attempt = 0; ; attempt++) {
        try {
            return await axios.post(url, body, options);
        } catch (err) {
            const status = err.response?.status;
            const retryAfterHeader = Number(err.response?.headers?.['retry-after']);
            const retryAfterBody = Number(err.response?.data?.retry_after);
            const waitSeconds = retryAfterHeader || retryAfterBody || 2;
            if (status === 429 && attempt < maxRetries) {
                console.warn(`⚠️ 429 from ${url}, retrying in ${waitSeconds}s (attempt ${attempt + 1}/${maxRetries})...`);
                await new Promise((r) => setTimeout(r, Math.min(waitSeconds, 15) * 1000));
                continue;
            }
            throw err;
        }
    }
}

// --- INITIALIZATION ---
const app = express();
app.set('trust proxy', 1);
// Anti-abuse: per-IP rate limits + temporary IP blocks. Must run before everything else (features/security.js).
const security = require('./features/security');
app.use(security.middleware);

// Redis Init
let redis;
if (process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) {
    redis = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN });
    console.log("✅ Upstash Redis client initialized.");
}

// Global Variables

global.botErrors = global.botErrors || [];
global.botLogs = global.botLogs || [];
global.db = global.db || { settings: {}, reviewedUsers: [], reactionRoles: [], bannedWords: [], cases: [], dmThreads: {}, coOwnerApplications: [], modApplications: [], aiEnabled: true, musicEnabled: true, modmailEnabled: true, automodEnabled: true, welcomeEnabled: true, remindersEnabled: true, moderationEnabled: true, utilitiesEnabled: true, funEnabled: true, quizEnabled: true, staffToolsEnabled: true };

// Error Handling
process.on('uncaughtException', (err) => console.error('CRITICAL DASHBOARD ERROR:', err));
process.on('unhandledRejection', (reason, promise) => console.error('Unhandled Promise Rejection:', reason));

const PORT = process.env.PORT || 3000;
const GUILD_ID = process.env.GUILD_ID || '771423231114084353';
const ALLOWED_ROLES = ["850513944329191445", "1511810524818440243", "771423764511981599", "850513087399329823", "801828933800296478", "772558550555295794"];
// Base URL used to build absolute, shareable links (e.g. the co-owner application
// status page). Override with PUBLIC_BASE_URL in .env if the domain changes.
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || 'https://osqarek-universe-ivym.onrender.com').replace(/\/$/, '');

let client;

async function safeSave() {
    try { await db.save(); console.log("💾 Database synced."); } catch (e) { console.error("❌ Sync failed:", e.message); }
}

// Works out the co-owner application score: auto-graded MC section +
// whatever staff has manually marked on the free-response questions.
// Falls back to grading against the answer key on the fly for older
// applications saved before auto-grading/marking existed.
function computeCoOwnerScore(application) {
    let mcScore = application.mcScore;
    let mcCorrect = application.mcCorrect;
    if (typeof mcScore !== 'number' || !mcCorrect) {
        const mcFieldMap = { arguingStaff: 'q11_arguing_staff', escalation: 'q12_escalation', fairDiscipline: 'q13_fair_discipline', security: 'q14_security' };
        mcCorrect = {};
        mcScore = 0;
        Object.entries(mcFieldMap).forEach(([appField, keyField]) => {
            const isCorrect = String(application[appField] || '').trim() === String(coOwnerAnswerKey[keyField] || '').trim();
            mcCorrect[keyField] = isCorrect;
            if (isCorrect) mcScore += 1;
        });
    }
    const marks = application.marks || {};
    const manualTotal = Object.values(marks).reduce((sum, v) => sum + v, 0);
    return { mcScore, mcMax: application.mcMax || 4, mcCorrect, marks, manualTotal, totalScore: mcScore + manualTotal };
}

async function sendDiscordWebhook({ title, message, color = 0x5865F2 }) {
    const webhookUrl = (db.settings?.discordWebhook || db.settings?.slackWebhook || '').trim();
    if (!webhookUrl) {
        console.error("❌ Discord webhook skipped: no webhook URL is configured.");
        return false;
    }

    let parsedWebhookUrl;
    try {
        parsedWebhookUrl = new URL(webhookUrl);
    } catch {
        console.error("❌ Discord webhook skipped: the configured URL is invalid.");
        return false;
    }

    const isDiscordWebhook =
        parsedWebhookUrl.protocol === 'https:' &&
        ['discord.com', 'discordapp.com', 'canary.discord.com', 'ptb.discord.com'].includes(parsedWebhookUrl.hostname) &&
        /^\/api\/webhooks\/\d+\/[^/]+\/?$/.test(parsedWebhookUrl.pathname);

    if (!isDiscordWebhook) {
        console.error("❌ Discord webhook skipped: the configured URL is not a Discord webhook URL.");
        return false;
    }

    try {
        await axios.post(webhookUrl, {
            content: message,
            username: "OsQarek Universe",
            embeds: [{
                title,
                description: message,
                color,
                timestamp: new Date().toISOString(),
                footer: { text: "OsQarek Universe Dashboard" }
            }]
        });
        console.log("✅ Discord webhook sent.");
        return true;
    } catch (err) {
        console.error("❌ Discord webhook failed:", err.response?.data?.message || err.message);
        return false;
    }
}

// --- DEBOUNCED SAVE ---
// Coalesces rapid-fire db.save() calls into a single write a few seconds later.
// Use for non-critical updates (stats, message logs etc). Use safeSave() directly
// when the user needs an immediate guarantee the data was persisted (e.g. before redirects).
let _saveTimeout = null;
function queueSave(delayMs = 5000) {
    if (_saveTimeout) return;
    _saveTimeout = setTimeout(async () => {
        _saveTimeout = null;
    
    }, delayMs);
}

// guild.members.fetch() sends a gateway request every time and is rate limited
// (opcode 8) — it fails outright while the startup sync is fetching members.
// Use the cache when it's essentially complete, and fall back to it if a fetch fails.
async function getGuildMembersSafe(guild) {
    const cache = guild.members.cache;
    if (guild.memberCount && cache.size >= guild.memberCount * 0.95) return cache;
    try {
        return await guild.members.fetch();
    } catch (err) {
        console.warn(`⚠️ members.fetch() failed (${err.message}); using cached members.`);
        return cache;
    }
}

// --- MEMBER CACHE ---
// guild.members.fetch() hits the Discord API and can pull thousands of records.
// Cache the result briefly so repeated calls (e.g. every dashboard page load)
// don't re-fetch every time.
const _memberCache = new Map(); // guildId -> { data, ts }
async function getCachedMembers(guild, { ttl = 60000, force = false } = {}) {
    const cached = _memberCache.get(guild.id);
    if (!force && cached && Date.now() - cached.ts < ttl) return cached.data;
    const fetched = await guild.members.fetch().catch(() => guild.members.cache);
    _memberCache.set(guild.id, { data: fetched, ts: Date.now() });
    return fetched;
}

// --- CENTRAL EMBED FACTORY ---
// Wraps EmbedBuilder with the bot's brand defaults (Neon Purple, timestamp,
// standard footer) so every embed looks consistent without repeating setup.
// Pass `client` for the default author icon, or set author: false to omit it.
const BRAND_COLOR = '#5500FF'; // Neon Blue/Purple
function createEmbed({
    title,
    description,
    color = BRAND_COLOR,
    footer,
    author,       // string -> shown as author name with bot avatar; omit for no author block
    client,       // needed to pull the bot's avatar for the author icon
    timestamp = true,
    fields,
    thumbnail,
    image,
} = {}) {
    const embed = new EmbedBuilder().setColor(color);

    if (title) embed.setTitle(title);
    if (description) embed.setDescription(description);
    if (fields) embed.addFields(fields);
    if (thumbnail) embed.setThumbnail(thumbnail);
    if (image) embed.setImage(image);
    if (timestamp) embed.setTimestamp();

    if (author) {
        embed.setAuthor({
            name: author,
            iconURL: client?.user?.displayAvatarURL?.(),
        });
    }

    if (footer) {
        embed.setFooter(typeof footer === 'string' ? { text: footer } : footer);
    }

    return embed;
}

// --- EXPRESS MIDDLEWARE ---
app.use(session({
    secret: process.env.SESSION_SECRET || 'fallback-secret',
    resave: false,
    saveUninitialized: false,
    cookie: { maxAge: 60000 * 60 * 24, httpOnly: true, sameSite: 'lax' }
}));
app.use(express.urlencoded({ extended: true }));
app.use(express.json());

// --- CSRF PROTECTION ---
// One random token per session. It is exposed to every view as `csrfToken`
// (forms embed it as a hidden `_csrf` field, fetch() calls send it in the
// `X-CSRF-Token` header) and verified on every state-changing request.
const CSRF_SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
function csrfTokensMatch(expected, provided) {
    if (typeof expected !== 'string' || typeof provided !== 'string') return false;
    const a = Buffer.from(expected);
    const b = Buffer.from(provided);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}
app.use((req, res, next) => {
    if (!req.session) return next(new Error('Session middleware missing — CSRF protection cannot run.'));
    if (!req.session.csrfToken) req.session.csrfToken = crypto.randomBytes(32).toString('hex');
    res.locals.csrfToken = req.session.csrfToken;

    if (CSRF_SAFE_METHODS.has(req.method)) return next();

    const provided = (req.body && req.body._csrf) || req.get('x-csrf-token') || req.get('csrf-token');
    if (csrfTokensMatch(req.session.csrfToken, provided)) return next();

    console.error(`🛡️ [csrf] Blocked ${req.method} ${req.path} (missing or invalid token)`);
    const wantsJson = req.is('application/json') || (req.get('accept') || '').includes('application/json');
    if (wantsJson) return res.status(403).json({ error: 'Invalid or missing CSRF token. Reload the page and try again.' });
    return res.status(403).send('Invalid or missing CSRF token. Go back, reload the page, and try again.');
});
// A revoked staff login must stop working at once, not when its session cookie expires: any session that
// came from a local staff login is checked against db.adminUsers on every request.
app.use((req, res, next) => {
    const sess = req.session;
    if (sess?.user?.id === 'admin' && sess.isHeadAdmin) {
        const account = getAdminUsers().find(u => sess.staffId ? u.id === sess.staffId : u.username === sess.user.username);
        if (!account) return sess.destroy(() => res.redirect('/login?msg=Your+access+has+been+revoked'));
        // Someone else changed this login's password: end the old session.
        if (sess.staffEpoch !== undefined && (account.sessionEpoch || 0) !== sess.staffEpoch) {
            return sess.destroy(() => res.redirect('/login?msg=Your+login+was+changed.+Please+sign+in+again'));
        }
        // Keep the session in step with the account (username edits, rank).
        sess.staffId = account.id;
        if (sess.staffEpoch === undefined) sess.staffEpoch = account.sessionEpoch || 0;
        sess.user.username = account.username;
        sess.user.rank = account.rank;
    }
    next();
});
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// --- LEGAL LINKS FOOTER (every rendered page) ---
// Wraps res.render so every full HTML page gets a small fixed "Terms · Privacy" bar just before
// </body>. It is position:fixed so it works on the centred login/maintenance cards and the
// dashboard layouts alike. The Terms/Privacy pages already have their own footer, so they're skipped.
const LEGAL_TERMS_URL = 'https://osqarek-universe-ivym.onrender.com/terms';
const LEGAL_PRIVACY_URL = 'https://osqarek-universe-ivym.onrender.com/privacy';
const LEGAL_SUPPORT_URL = 'https://osqarek-universe-ivym.onrender.com/support';
const LEGAL_FOOTER_HTML =
    '<div id="legal-footer" style="position:fixed;left:50%;bottom:0;transform:translateX(-50%);z-index:50;' +
    'padding:5px 16px;font:12px/1.4 \'Segoe UI\',system-ui,sans-serif;color:#9aa0ac;background:rgba(14,15,19,0.92);' +
    'border:1px solid #262a35;border-bottom:0;border-radius:8px 8px 0 0;white-space:nowrap;">' +
    '<a href="' + LEGAL_SUPPORT_URL + '" style="color:#9aa0ac;text-decoration:none;">Support</a>' +
    ' &middot; ' +
    '<a href="' + LEGAL_TERMS_URL + '" style="color:#9aa0ac;text-decoration:none;">Terms of Service</a>' +
    ' &middot; ' +
    '<a href="' + LEGAL_PRIVACY_URL + '" style="color:#9aa0ac;text-decoration:none;">Privacy Policy</a></div>';
const LEGAL_PAGES = new Set(['terms', 'privacy', 'support', 'support-request', 'support-my-requests', 'support-thread']);
app.use((req, res, next) => {
    const originalRender = res.render.bind(res);
    res.render = (view, options, callback) => {
        if (typeof options === 'function') { callback = options; options = undefined; }
        if (LEGAL_PAGES.has(view)) return originalRender(view, options, callback);
        return originalRender(view, options, (err, html) => {
            if (err) return callback ? callback(err) : next(err);
            const at = html.toLowerCase().lastIndexOf('</body>');
            const out = at === -1 ? html + LEGAL_FOOTER_HTML : html.slice(0, at) + LEGAL_FOOTER_HTML + html.slice(at);
            return callback ? callback(null, out) : res.send(out);
        });
    };
    next();
});
app.use((req, res, next) => {
    const maintenanceWhitelist = [
        '/login',
        '/auth/discord',
        '/auth/callback',
        '/auth/admin',
        '/auth/verify-admin',
        '/auth/unlock',
        '/auth/unlock/request',
        '/auth/unlock/verify',
        '/auth/change-password',
        '/logout',
        '/terms',
        '/privacy',
        '/support',
        '/support/request',
        '/support/login',
        '/support/callback',
        '/support/logout',
        '/support/my-requests',
        '/verify',
        '/verify/login',
        '/verify/callback',
        '/verify/submit',
    ];

    // Dynamically whitelist `/settings` for admin-rank users only.
    if (isAdminRank(req.session?.user)) {
        maintenanceWhitelist.push('/settings');
        maintenanceWhitelist.push('/settings/bot-presence');
        maintenanceWhitelist.push('/settings/bot-presence/reset');
        maintenanceWhitelist.push('/settings/toggle-maintenance');
        maintenanceWhitelist.push('/settings/maintenance-config');
        maintenanceWhitelist.push('/settings/rate-limit');
        maintenanceWhitelist.push('/settings/toggle-https');
        maintenanceWhitelist.push('/settings/toggle-bots');
        maintenanceWhitelist.push('/settings/ip-allowlist');
        maintenanceWhitelist.push('/settings/cache-strategy');
        maintenanceWhitelist.push('/settings/toggle-image-opt');
        maintenanceWhitelist.push('/settings/purge-cache');
        maintenanceWhitelist.push('/settings/toggle-downtime-alerts');
        maintenanceWhitelist.push('/settings/discord-webhook');
        maintenanceWhitelist.push('/settings/flush-sessions');
        maintenanceWhitelist.push('/settings/reset');
        maintenanceWhitelist.push('/settings/staff/add');
        maintenanceWhitelist.push('/settings/staff/revoke');
        maintenanceWhitelist.push('/settings/staff/edit');
        maintenanceWhitelist.push('/settings/access');
        maintenanceWhitelist.push('/settings/access/set');
        maintenanceWhitelist.push('/settings/access/remove');
    }
    const isMailPath = isAdminRank(req.session?.user) && (req.path === '/settings/mail' || req.path.startsWith('/settings/mail/'));
    // Locked-account and staff-support pages (/support/security, /support/staff) stay reachable in maintenance mode (security.js, staffsupport.js).
    const isSecurityPath = req.path === '/support/security' || req.path.startsWith('/support/security/') || req.path === '/support/staff' || req.path.startsWith('/support/staff/') || (isAdminRank(req.session?.user) && (req.path === '/settings/security' || req.path.startsWith('/settings/security/')));

    if (
        db.settings?.maintenanceMode &&
        !isMailPath &&
        !isSecurityPath &&
        !req.path.startsWith('/support/requests/') &&
        !maintenanceWhitelist.includes(req.path)
    ) {
        return res.render('maintenance', { 
            stats: { botName: client?.user?.username || "OsQarek's Universe" }
        });
    }
    next();
});

// Forces any locally-logged-in admin/mod account that hasn't set its own
// password yet to do so before touching anything else on the dashboard.
app.use((req, res, next) => {
    const whitelist = ['/auth/change-password', '/logout', '/login', '/auth/admin', '/auth/verify-admin'];
    if (req.session?.user?.id === 'admin' && req.session?.mustChangePassword && !whitelist.includes(req.path)) {
        return res.redirect('/auth/change-password');
    }
    next();
});

// Logging Helpers
const originalLog = console.log;
const originalError = console.error;
console.log = (...args) => { global.botLogs.push({ time: new Date().toLocaleTimeString('en-GB'), text: args.join(' ') }); if (global.botLogs.length > 100) global.botLogs.shift(); originalLog(...args); };
console.error = (...args) => { global.botErrors.push({ time: new Date().toLocaleTimeString('en-GB'), text: args.join(' ') }); if (global.botErrors.length > 50) global.botErrors.shift(); originalError(...args); };

// --- RETURN TO WHERE YOU WERE GOING AFTER LOGIN ---
// Pages that need a login remember the page in the session (req.session.returnTo); every login path
// (Discord, staff username/password, forced first-login password change) then sends the person back there
// instead of always landing on /config or /settings. Only plain local paths are ever accepted.
function cleanReturnPath(raw) {
    const t = String(raw || '').split('?')[0].split('#')[0];
    if (!/^\/[A-Za-z0-9\-_\/]*$/.test(t) || t.startsWith('//') || t.length > 120) return null;
    if (t === '/login' || t === '/logout' || t === '/auth' || t.startsWith('/auth/')) return null;
    return t;
}
function rememberReturn(req, raw) {
    const t = cleanReturnPath(raw);
    if (t && req.session) req.session.returnTo = t;
    return t;
}
// Where to send the person now that they are logged in. Consumes the remembered page, but only uses it
// if this login is actually allowed there (/train is for staff username logins only, /settings for admin ranks).
function afterLoginPath(req) {
    const t = cleanReturnPath(req.session?.returnTo);
    if (req.session) delete req.session.returnTo;
    const fallback = isAdminRank(req.session?.user) ? '/settings' : '/config';
    if (!t) return fallback;
    if ((t === '/train' || t.startsWith('/train/')) && !req.session?.staffId) {
        const uid = req.session?.user?.id; // a Discord sign-in linked to a staff login can take the training too
        const linked = uid && uid !== 'admin' && getAdminUsers().some(a => a.discordId && String(a.discordId) === String(uid));
        if (!linked) return fallback;
    }
    if ((t === '/settings' || t.startsWith('/settings/')) && !isAdminRank(req.session?.user)) return fallback;
    return t;
}

function checkAuth(req, res, next) {
    if (req.session?.user && req.session.isHeadAdmin) return next();
    if (req.method === 'GET') rememberReturn(req, req.path);
    res.redirect('/login');
}

// --- PUBLIC LEGAL PAGES (Terms of Service, Privacy Policy, Support) ---
// No login required. Optional env vars: SUPPORT_INVITE_URL (Discord invite) and
// LEGAL_CONTACT_EMAIL. Bump LEGAL_LAST_UPDATED whenever the wording in
// views/terms.ejs or views/privacy.ejs changes.
const LEGAL_LAST_UPDATED = 'November 30, 2026';
const legalLocals = () => ({
    botName: client?.user?.username || "OsQarek’s Universe",
    updated: LEGAL_LAST_UPDATED,
    supportUrl: (process.env.SUPPORT_INVITE_URL || '').trim() || null,
    contactEmail: (process.env.LEGAL_CONTACT_EMAIL || '').trim() || null
});
app.get('/terms', (req, res) => res.render('terms', legalLocals()));
app.get('/privacy', (req, res) => res.render('privacy', legalLocals()));
app.get('/support', (req, res) => res.render('support', { ...legalLocals(), member: req.session.supportMember || null, error: String(req.query.error || '').slice(0, 200) || null, articles: helpCenter.articlesForSite(db) })); // popular articles are edited in Dashboard → Help Center

// --- SUPPORT REQUESTS (public "Submit a request" form) ---
const SUPPORT_TYPES = ['Verification problem', 'Moderation appeal', 'Bot or command issue', 'Staff application', 'Data request (see / correct / delete)', 'Bug or suggestion', 'Something else'];
const _supportHits = new Map(); // ip -> [timestamps]; 3 requests / hour / IP
const supportClean = (v, max) => String(v || '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, max);
const supportNoPing = (v) => String(v).replace(/@/g, '@\u200b'); // never let user text ping anyone via the webhook
const supportPage = (req, res, extra = {}) => res.render('support-request', {
    ...legalLocals(), member: req.session.supportMember || null, types: SUPPORT_TYPES, sent: null, emailedTo: null, error: null,
    form: { type: '', discord: '', email: '', subject: '', message: '' }, ...extra
});
// Logging in with Discord is required to submit a request (so it is tied to a real account).
const supportLoginRedirect = (res) => res.redirect('/support/login?next=/support/request');
app.get('/support/request', (req, res) => {
    if (!req.session.supportMember) return supportLoginRedirect(res);
    supportPage(req, res);
});
app.post('/support/request', async (req, res) => {
    const member = req.session.supportMember || null; // logged-in members can't spoof who the request is from
    if (!member) return supportLoginRedirect(res);
    const form = {
        type: SUPPORT_TYPES.includes(req.body.type) ? req.body.type : SUPPORT_TYPES[SUPPORT_TYPES.length - 1],
        discord: member ? member.username : supportClean(req.body.discord, 64), email: supportClean(req.body.email, 254),
        subject: supportClean(req.body.subject, 120), message: supportClean(req.body.message, 3000)
    };
    if (req.body.website) return supportPage(req, res, { sent: 'OK-0000' }); // honeypot: pretend success
    const fail = (error) => supportPage(req, res, { form, error });
    if (!form.discord) return fail('Enter your Discord username so staff can reach you.');
    if (form.email && !/^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/.test(form.email)) return fail('That email address does not look valid.');
    if (!form.subject) return fail('Add a subject.');
    if (form.message.length < 10) return fail('Please describe the problem in a bit more detail.');

    const ip = req.ip || 'unknown', now = Date.now();
    const hits = (_supportHits.get(ip) || []).filter((t) => now - t < 3600000);
    if (hits.length >= 3) return fail('You have sent several requests recently. Please wait a while before sending another.');
    hits.push(now); _supportHits.set(ip, hits);

    if (!Array.isArray(db.supportRequests)) db.supportRequests = [];
    const id = 'SR-' + crypto.randomBytes(3).toString('hex').toUpperCase();
    db.supportRequests.push({
        id, ...form, discordId: member ? member.id : null, avatar: member ? member.avatar : null,
        status: 'open', createdAt: now, updatedAt: now,
        messages: [{ id: 'm0', from: 'member', name: form.discord, body: form.message, at: now }]
    });
    if (db.supportRequests.length > 500) db.supportRequests = db.supportRequests.slice(-500);
    await safeSave();

    mailbox.sendSupportRequestEmail({ id, ...form }).catch(() => {}); // lands in Settings → Mailbox
    const threadUrl = member ? `${PUBLIC_BASE_URL}/support/requests/${id}` : null; // only logged-in members can open the thread
    const receiptSent = form.email ? await mailbox.sendRequesterConfirmation({ id, ...form, threadUrl }).catch(() => false) : false;
    sendDiscordWebhook({
        title: `📩 New support request ${id}`,
        message: supportNoPing(`**Type:** ${form.type}\n**Discord:** ${form.discord}\n**Email:** ${form.email || 'not given'}\n**Subject:** ${form.subject}\n\n${form.message.slice(0, 1500)}`),
        color: 0x5865F2
    }).catch(() => {});
    supportPage(req, res, { sent: id, emailedTo: receiptSent ? form.email : null });
});

// --- SUPPORT MEMBER LOGIN (Discord OAuth, "identify" only) ---
// Separate from the staff dashboard login: this only sets req.session.supportMember and grants
// access to that person's own help requests. Add SUPPORT_CALLBACK_URL (default below) to the
// Redirects list in the Discord Developer Portal.
const SUPPORT_CALLBACK_URL = process.env.SUPPORT_CALLBACK_URL || `${PUBLIC_BASE_URL}/support/callback`;
const SUPPORT_RETURN_PATHS = new Set(['/support', '/support/my-requests', '/support/request']);
app.get('/support/login', (req, res) => {
    const state = crypto.randomBytes(16).toString('hex');
    req.session.supportOAuthState = state;
    req.session.supportReturn = SUPPORT_RETURN_PATHS.has(req.query.next) ? req.query.next : '/support/my-requests';
    const params = new URLSearchParams({
        client_id: process.env.CLIENT_ID,
        redirect_uri: SUPPORT_CALLBACK_URL,
        response_type: 'code',
        scope: 'identify',
        state
    });
    res.redirect(`https://discord.com/api/oauth2/authorize?${params.toString()}`);
});
app.get('/support/callback', async (req, res) => {
    const expected = req.session.supportOAuthState, back = req.session.supportReturn || '/support/my-requests';
    delete req.session.supportOAuthState; delete req.session.supportReturn;
    const bail = (m) => res.redirect('/support?error=' + encodeURIComponent(m));
    if (!req.query.code) return bail('Discord login was cancelled or failed.');
    if (!csrfTokensMatch(expected, String(req.query.state || ''))) return bail('Your login session expired. Please try logging in again.');
    try {
        const tokenResponse = await postWithRateLimitRetry(
            'https://discord.com/api/oauth2/token',
            new URLSearchParams({
                client_id: process.env.CLIENT_ID, client_secret: process.env.DISCORD_CLIENT_SECRET,
                grant_type: 'authorization_code', code: req.query.code, redirect_uri: SUPPORT_CALLBACK_URL
            }),
            { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
        );
        const u = (await axios.get('https://discord.com/api/users/@me', {
            headers: { Authorization: `Bearer ${tokenResponse.data.access_token}` }
        })).data;
        req.session.supportMember = { id: u.id, username: u.username, avatar: u.avatar || null };
        res.redirect(back);
    } catch (err) {
        console.error('❌ [support oauth] Discord auth failed:', err.response?.data || err.message);
        bail(err.response?.status === 429 ? 'Discord is rate-limiting this server right now. Please wait a bit and try again.' : 'Discord login failed. Please try again.');
    }
});
app.post('/support/logout', (req, res) => { delete req.session.supportMember; res.redirect('/support'); });
app.get('/support/my-requests', (req, res) => {
    const member = req.session.supportMember;
    if (!member) return res.redirect('/support/login?next=/support/my-requests');
    const requests = (db.supportRequests || [])
        .filter((r) => r.discordId && r.discordId === member.id)
        .map(supportThreads.normalize)
        .sort((a, b) => b.updatedAt - a.updatedAt); // most recent activity first
    res.render('support-my-requests', { ...legalLocals(), member, requests, STATUS: supportThreads.STATUS, ago: supportThreads.ago, full: supportThreads.full });
});

// --- ROUTES ---
app.get('/login', (req, res) => {
    if (req.query.next) rememberReturn(req, req.query.next);
    if (req.session?.user && req.session.isHeadAdmin) return res.redirect(afterLoginPath(req));
    res.render('login', { error: req.query.error || null, stats: { botName: client?.user?.username || "OsQarek’s Universe" } });
});

app.get('/admin/user/:userId', checkAuth, (req, res) => {
    const userId = req.params.userId;

    const history = (db.cases || []).filter(c => c.userId === userId);

    res.render('user-history', {
        userId,
        history,
        user: req.session.user,
        stats: { botName: client?.user?.username || "OsQarek’s Universe" }
    });
});


app.post('/logout', (req, res) => {
    req.session.destroy((err) => {
        if (err) {
            console.error("Session destruction error:", err);
            return res.status(500).send("Logout failed");
        }
        res.redirect('/login');
    });
});

app.get('/auth/discord', (req, res) => {
    if (req.query.next) rememberReturn(req, req.query.next);
    req.session.oauthState = crypto.randomBytes(16).toString('hex');
    const params = new URLSearchParams({ client_id: process.env.CLIENT_ID, redirect_uri: process.env.DASHBOARD_CALLBACK_URL, response_type: 'code', scope: 'identify guilds.members.read', state: req.session.oauthState });
    res.redirect(`https://discord.com/api/oauth2/authorize?${params.toString()}`);
});

app.get('/auth/callback', async (req, res) => {
    const { code, state } = req.query;
    const expectedState = req.session.oauthState;
    delete req.session.oauthState;
    if (!csrfTokensMatch(expectedState, state)) return res.redirect('/login?error=' + encodeURIComponent('Login session expired or invalid. Please try again.'));
    try {
        const tokenResponse = await postWithRateLimitRetry('https://discord.com/api/oauth2/token', new URLSearchParams({ client_id: process.env.CLIENT_ID, client_secret: process.env.DISCORD_CLIENT_SECRET, grant_type: 'authorization_code', code, redirect_uri: process.env.DASHBOARD_CALLBACK_URL }), { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
        const user = (await axios.get('https://discord.com/api/users/@me', { headers: { Authorization: `Bearer ${tokenResponse.data.access_token}` } })).data;
        const member = (await axios.get(`https://discord.com/api/users/@me/guilds/${GUILD_ID}/member`, { headers: { Authorization: `Bearer ${tokenResponse.data.access_token}` } })).data;
        if (!member.roles.some(r => ALLOWED_ROLES.includes(r))) return res.redirect('/login?error=Unauthorized');
        req.session.user = user;
        req.session.isHeadAdmin = true;
        res.redirect(afterLoginPath(req));
    } catch (err) {
        const status = err.response?.status;
        console.error('❌ [oauth callback] Discord auth failed:', err.response?.data || err.message);
        if (status === 429) {
            return res.redirect('/login?error=' + encodeURIComponent("Discord is rate-limiting this server right now. Please wait a bit and try logging in again."));
        }
        res.redirect('/login?error=AuthFailed');
    }
});

app.get('/auth/admin', (req, res) => {
    if (req.query.next) rememberReturn(req, req.query.next);
    res.render('admin', { error: req.query.error || null, msg: req.query.msg || null });
});

// --- PUBLIC CO-OWNER APPLICATION ---
// Simple public form where members can apply to be the server's next
// co-owner. Discord username is pulled automatically from a Discord OAuth
// login (same pattern as /verify) rather than typed in by hand, so it can't
// be spoofed. Kept on its own session key (req.session.applyUser) rather
// than req.session.user / req.session.isHeadAdmin, which are what checkAuth()
// checks for admin dashboard access.
// Submissions are stored in db.coOwnerApplications and, if a Discord webhook
// is configured (see /settings/discord-webhook), a summary is posted so the
// owner team gets notified immediately.
const APPLY_CALLBACK_URL = process.env.APPLY_CALLBACK_URL; // e.g. https://yourdomain.com/apply-co-owner/callback

app.get('/apply-co-owner', (req, res) => {
    res.render('apply-co-owner', {
        discordUser: req.session.applyUser || null,
        error: req.query.error || null,
        success: req.query.success || null,
        statusUrl: req.query.statusUrl || null,
        stats: { botName: client?.user?.username || "OsQarek's Universe" }
    });
});

app.get('/apply-co-owner/login', (req, res) => {
    if (!APPLY_CALLBACK_URL) return res.redirect('/apply-co-owner?error=' + encodeURIComponent('Application login is not configured yet — missing APPLY_CALLBACK_URL.'));
    const params = new URLSearchParams({
        client_id: process.env.CLIENT_ID,
        redirect_uri: APPLY_CALLBACK_URL,
        response_type: 'code',
        scope: 'identify'
    });
    res.redirect(`https://discord.com/api/oauth2/authorize?${params.toString()}`);
});

app.get('/apply-co-owner/callback', async (req, res) => {
    const { code } = req.query;
    if (!code) return res.redirect('/apply-co-owner?error=' + encodeURIComponent('Discord login was cancelled or failed.'));
    try {
        const tokenResponse = await postWithRateLimitRetry(
            'https://discord.com/api/oauth2/token',
            new URLSearchParams({
                client_id: process.env.CLIENT_ID,
                client_secret: process.env.DISCORD_CLIENT_SECRET,
                grant_type: 'authorization_code',
                code,
                redirect_uri: APPLY_CALLBACK_URL
            }),
            { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
        );
        const discordUser = (await axios.get('https://discord.com/api/users/@me', {
            headers: { Authorization: `Bearer ${tokenResponse.data.access_token}` }
        })).data;

        req.session.applyUser = { id: discordUser.id, username: discordUser.username, avatar: discordUser.avatar };
        res.redirect('/apply-co-owner');
    } catch (err) {
        const status = err.response?.status;
        console.error('❌ [apply-co-owner oauth] Discord auth failed:', err.response?.data || err.message);
        if (status === 429) {
            return res.redirect('/apply-co-owner?error=' + encodeURIComponent('Discord is rate-limiting this server right now. Please wait a bit and try again.'));
        }
        res.redirect('/apply-co-owner?error=' + encodeURIComponent('Discord login failed. Please try again.'));
    }
});

app.post('/apply-co-owner', async (req, res) => {
    const discordUser = req.session.applyUser;
    if (!discordUser) {
        return res.redirect('/apply-co-owner?error=' + encodeURIComponent('Please log in with Discord before submitting.'));
    }

    const b = req.body || {};
    const required = [
        'q2_timezone', 'q3_age', 'q4_motivation', 'q5_vision',
        'q6_stress', 'q7_experience', 'q8_unpopular_decisions', 'q9_feedback',
        'q10_authority_balance', 'q11_arguing_staff', 'q12_escalation',
        'q13_fair_discipline', 'q14_security'
    ];
    const missing = required.some((field) => !String(b[field] || '').trim());
    if (missing) {
        return res.redirect('/apply-co-owner?error=' + encodeURIComponent('Please fill out every question before submitting.'));
    }

    const age = parseInt(b.q3_age, 10);
    if (!Number.isFinite(age) || age <= 0 || age > 120) {
        return res.redirect('/apply-co-owner?error=' + encodeURIComponent('Please enter a valid age.'));
    }

    // Auto-grade the multiple-choice section against the answer key. Each
    // correct answer is worth 1 point; the per-question breakdown is stored
    // too so the dashboard can show which ones were right/wrong.
    const mcFields = ['q11_arguing_staff', 'q12_escalation', 'q13_fair_discipline', 'q14_security'];
    const mcCorrect = {};
    let mcScore = 0;
    mcFields.forEach((field) => {
        const isCorrect = String(b[field]).trim() === String(coOwnerAnswerKey[field] || '').trim();
        mcCorrect[field] = isCorrect;
        if (isCorrect) mcScore += 1;
    });

    const application = {
        id: crypto.randomUUID(),
        status: 'pending',
        submittedAt: new Date().toISOString(),
        discordId: discordUser.id,
        username: String(discordUser.username).trim().slice(0, 100),
        timezone: String(b.q2_timezone).trim().slice(0, 100),
        age,
        motivation: String(b.q4_motivation).trim(),
        vision: String(b.q5_vision).trim(),
        stress: String(b.q6_stress).trim(),
        experience: String(b.q7_experience).trim(),
        unpopularDecisions: String(b.q8_unpopular_decisions).trim(),
        feedback: String(b.q9_feedback).trim(),
        authorityBalance: String(b.q10_authority_balance).trim(),
        arguingStaff: String(b.q11_arguing_staff).trim(),
        escalation: String(b.q12_escalation).trim(),
        fairDiscipline: String(b.q13_fair_discipline).trim(),
        security: String(b.q14_security).trim(),
        // Auto-graded multiple-choice results (out of mcFields.length).
        mcScore,
        mcMax: mcFields.length,
        mcCorrect,
        // Staff-assigned marks for the free-response questions. Each key maps
        // to +1 (good answer), -1 (bad answer), or is absent (unmarked).
        // Populated/updated live from the application detail page.
        marks: {}
    };

    try {
        if (!db.coOwnerApplications) db.coOwnerApplications = [];
        db.coOwnerApplications.push(application);
        await safeSave();

        const statusUrl = `${PUBLIC_BASE_URL}/co-owner-application-status/${application.discordId}`;

        await sendDiscordWebhook({
            title: '👑 New Co-Owner Application',
            message: `**Discord Username:** ${application.username}\n**Time-zone:** ${application.timezone}\n**Age:** ${application.age}\n**Quiz answers:** Q11: ${application.arguingStaff} • Q12: ${application.escalation} • Q13: ${application.fairDiscipline} • Q14: ${application.security}\n\nFull answers saved on the dashboard.`,
            color: 0xFFD700
        });

        // Best-effort DM with the applicant's status-check link, in case they
        // close the tab before reading the on-page confirmation below.
        try {
            const applicantUser = await client?.users?.fetch(application.discordId);
            if (applicantUser) {
                const linkEmbed = new EmbedBuilder()
                    .setTitle('👑 Co-Owner Application Received')
                    .setDescription(`Thanks for applying! You can check your application status any time here:\n${statusUrl}`)
                    .setColor(0xFFD700)
                    .setTimestamp();
                await applicantUser.send({ embeds: [linkEmbed] }).catch(() => console.log('Applicant DMs closed — status link only shown on-page.'));
            }
        } catch (dmErr) {
            console.error('⚠️ [apply-co-owner] Could not DM status link:', dmErr.message);
        }

        delete req.session.applyUser;
        return res.redirect('/apply-co-owner?success=1&statusUrl=' + encodeURIComponent(statusUrl));
    } catch (err) {
        console.error('❌ [apply-co-owner] Failed to save application:', err.message);
        return res.redirect('/apply-co-owner?error=' + encodeURIComponent('Something went wrong submitting your application. Please try again.'));
    }
});

// --- PUBLIC MODERATOR APPLICATION (/mod-apps/apply) ---
// Same pattern as the co-owner application above: Discord OAuth fills in the
// username (so it can't be spoofed), kept on its own session key
// (req.session.modApplyUser) so it never grants dashboard access.
// Callback defaults to PUBLIC_BASE_URL + /mod-apps/callback; override with
// MOD_APPLY_CALLBACK_URL. Whichever is used MUST be added under
// OAuth2 -> Redirects in the Discord developer portal.
const MOD_APPLY_CALLBACK_URL = process.env.MOD_APPLY_CALLBACK_URL || `${PUBLIC_BASE_URL}/mod-apps/callback`;
const MOD_AGE_OPTIONS = ['Under 13', '13-15', '16-17', '18+'];
const MOD_CHECKBOX_QUESTIONS = {
    q9_rule_abuse: ['Warn', 'Kick', 'Ban'],
    q10_porn_dms: ['Nothing', 'Warn', 'Block', 'Kick', 'Ban'],
    q11_disability_bullying: ['Warn', 'Ban', 'Kick', 'Mute']
};

app.get('/mod-apps/apply', (req, res) => {
    res.render('apply-mod', {
        discordUser: req.session.modApplyUser || null,
        error: req.query.error || null,
        success: req.query.success || null,
        statusUrl: req.query.statusUrl || null,
        stats: { botName: client?.user?.username || "OsQarek's Universe" }
    });
});

app.get('/mod-apps/login', (req, res) => {
    const params = new URLSearchParams({
        client_id: process.env.CLIENT_ID,
        redirect_uri: MOD_APPLY_CALLBACK_URL,
        response_type: 'code',
        scope: 'identify'
    });
    res.redirect(`https://discord.com/api/oauth2/authorize?${params.toString()}`);
});

app.get('/mod-apps/callback', async (req, res) => {
    const { code } = req.query;
    if (!code) return res.redirect('/mod-apps/apply?error=' + encodeURIComponent('Discord login was cancelled or failed.'));
    try {
        const tokenResponse = await postWithRateLimitRetry(
            'https://discord.com/api/oauth2/token',
            new URLSearchParams({
                client_id: process.env.CLIENT_ID,
                client_secret: process.env.DISCORD_CLIENT_SECRET,
                grant_type: 'authorization_code',
                code,
                redirect_uri: MOD_APPLY_CALLBACK_URL
            }),
            { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
        );
        const discordUser = (await axios.get('https://discord.com/api/users/@me', {
            headers: { Authorization: `Bearer ${tokenResponse.data.access_token}` }
        })).data;

        req.session.modApplyUser = { id: discordUser.id, username: discordUser.username, avatar: discordUser.avatar };
        res.redirect('/mod-apps/apply');
    } catch (err) {
        console.error('❌ [mod-apps oauth] Discord auth failed:', err.response?.data || err.message);
        if (err.response?.status === 429) {
            return res.redirect('/mod-apps/apply?error=' + encodeURIComponent('Discord is rate-limiting this server right now. Please wait a bit and try again.'));
        }
        res.redirect('/mod-apps/apply?error=' + encodeURIComponent('Discord login failed. Please try again.'));
    }
});

app.post('/mod-apps/apply', async (req, res) => {
    const discordUser = req.session.modApplyUser;
    if (!discordUser) {
        return res.redirect('/mod-apps/apply?error=' + encodeURIComponent('Please log in with Discord before submitting.'));
    }

    const b = req.body || {};
    const text = (v) => String(v || '').trim();
    const fail = (msg) => res.redirect('/mod-apps/apply?error=' + encodeURIComponent(msg));

    const requiredText = ['q2_joined', 'q3_country_timezone', 'q5_why', 'q6_experience', 'q7_mod_abuse', 'q8_trolling', 'q12_other'];
    if (requiredText.some((f) => !text(b[f]))) return fail('Please fill out every question before submitting.');

    if (!MOD_AGE_OPTIONS.includes(text(b.q4_age))) return fail('Please select your age range.');

    // Checkbox questions arrive as a string (one box) or an array (several).
    // Only accept values that are real options, and require at least one.
    const checks = {};
    for (const [field, options] of Object.entries(MOD_CHECKBOX_QUESTIONS)) {
        const raw = Array.isArray(b[field]) ? b[field] : (b[field] ? [b[field]] : []);
        checks[field] = options.filter((o) => raw.includes(o));
        if (checks[field].length === 0) return fail('Please select at least one option for every multiple-choice question.');
    }

    const application = {
        id: crypto.randomUUID(),
        status: 'pending',
        submittedAt: new Date().toISOString(),
        discordId: discordUser.id,
        username: String(discordUser.username).trim().slice(0, 100),
        joined: text(b.q2_joined).slice(0, 100),
        countryTimezone: text(b.q3_country_timezone).slice(0, 150),
        age: text(b.q4_age),
        why: text(b.q5_why),
        experience: text(b.q6_experience),
        modAbuse: text(b.q7_mod_abuse),
        trolling: text(b.q8_trolling),
        ruleAbuse: checks.q9_rule_abuse,
        pornDms: checks.q10_porn_dms,
        disabilityBullying: checks.q11_disability_bullying,
        other: text(b.q12_other)
    };

    try {
        if (!db.modApplications) db.modApplications = [];
        db.modApplications.push(application);
        await safeSave();

        const statusUrl = `${PUBLIC_BASE_URL}/mod-apps/status/${application.discordId}`;

        await sendDiscordWebhook({
            title: '🛡️ New Moderator Application',
            message: `**Discord Username:** ${application.username}\n**Age:** ${application.age}\n**Country / Time-zone:** ${application.countryTimezone}\n**Joined:** ${application.joined}\n\nFull answers saved on the dashboard.`,
            color: 0x5865F2
        });

        // Best-effort DM with the status link, in case they close the tab.
        try {
            const applicantUser = await client?.users?.fetch(application.discordId);
            if (applicantUser) {
                const linkEmbed = new EmbedBuilder()
                    .setTitle('🛡️ Moderator Application Received')
                    .setDescription(`Thanks for applying! You can check your application status any time here:\n${statusUrl}`)
                    .setColor(0x5865F2)
                    .setTimestamp();
                await applicantUser.send({ embeds: [linkEmbed] }).catch(() => console.log('Applicant DMs closed — status link only shown on-page.'));
            }
        } catch (dmErr) {
            console.error('⚠️ [mod-apps] Could not DM status link:', dmErr.message);
        }

        delete req.session.modApplyUser;
        return res.redirect('/mod-apps/apply?success=1&statusUrl=' + encodeURIComponent(statusUrl));
    } catch (err) {
        console.error('❌ [mod-apps] Failed to save application:', err.message);
        return fail('Something went wrong submitting your application. Please try again.');
    }
});

// Public status check — only needs the applicant's own Discord user ID.
app.get('/mod-apps/status/:userId', (req, res) => {
    const matches = (db.modApplications || []).filter(a => a.discordId === req.params.userId);
    const application = matches.length ? matches[matches.length - 1] : null;
    res.render('mod-application-status', {
        application,
        stats: { botName: client?.user?.username || "OsQarek's Universe" }
    });
});

// --- PUBLIC VERIFICATION GATE ---
// Lets ordinary members verify via Discord OAuth + CAPTCHA + a rules-agreement
// checkbox, then the bot adds the configured "verified" role. This is
// deliberately kept on its own session key (req.session.verifyUser) rather than
// req.session.user / req.session.isHeadAdmin — those two are what checkAuth()
// checks to grant admin dashboard access, so a member completing verification
// must never be able to touch them.
const VERIFY_CALLBACK_URL = process.env.VERIFY_CALLBACK_URL; // e.g. https://yourdomain.com/verify/callback
const VERIFIED_ROLE_ID = process.env.VERIFIED_ROLE_ID;
const HCAPTCHA_SITE_KEY = process.env.HCAPTCHA_SITE_KEY;
const HCAPTCHA_SECRET_KEY = process.env.HCAPTCHA_SECRET_KEY;

app.get('/verify', (req, res) => {
    res.render('verify', {
        discordUser: req.session.verifyUser || null,
        hcaptchaSiteKey: HCAPTCHA_SITE_KEY,
        error: req.query.error || null,
        success: req.query.success || null,
        stats: { botName: client?.user?.username || "OsQarek's Universe" }
    });
});

app.get('/verify/login', (req, res) => {
    if (!VERIFY_CALLBACK_URL) return res.redirect('/verify?error=' + encodeURIComponent('Verification is not configured yet — missing VERIFY_CALLBACK_URL.'));
    req.session.verifyOauthState = crypto.randomBytes(16).toString('hex');
    const params = new URLSearchParams({
        client_id: process.env.CLIENT_ID,
        redirect_uri: VERIFY_CALLBACK_URL,
        response_type: 'code',
        scope: 'identify',
        state: req.session.verifyOauthState
    });
    res.redirect(`https://discord.com/api/oauth2/authorize?${params.toString()}`);
});

app.get('/verify/callback', async (req, res) => {
    const { code, state } = req.query;
    const expectedVerifyState = req.session.verifyOauthState;
    delete req.session.verifyOauthState;
    if (code && !csrfTokensMatch(expectedVerifyState, state)) return res.redirect('/verify?error=' + encodeURIComponent('Verification session expired or invalid. Please try again.'));
    if (!code) return res.redirect('/verify?error=' + encodeURIComponent('Discord login was cancelled or failed.'));
    try {
        const tokenResponse = await postWithRateLimitRetry(
            'https://discord.com/api/oauth2/token',
            new URLSearchParams({
                client_id: process.env.CLIENT_ID,
                client_secret: process.env.DISCORD_CLIENT_SECRET,
                grant_type: 'authorization_code',
                code,
                redirect_uri: VERIFY_CALLBACK_URL
            }),
            { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
        );
        const discordUser = (await axios.get('https://discord.com/api/users/@me', {
            headers: { Authorization: `Bearer ${tokenResponse.data.access_token}` }
        })).data;

        req.session.verifyUser = { id: discordUser.id, username: discordUser.username, avatar: discordUser.avatar };
        res.redirect('/verify');
    } catch (err) {
        const status = err.response?.status;
        console.error('❌ [verify oauth] Discord auth failed:', err.response?.data || err.message);
        if (status === 429) {
            return res.redirect('/verify?error=' + encodeURIComponent('Discord is rate-limiting this server right now. Please wait a bit and try again.'));
        }
        res.redirect('/verify?error=' + encodeURIComponent('Discord login failed. Please try again.'));
    }
});

app.post('/verify/submit', async (req, res) => {
    const discordUser = req.session.verifyUser;
    const captchaToken = req.body['h-captcha-response'];
    const agreedToRules = req.body.agree === 'on';

    if (!discordUser) return res.redirect('/verify?error=' + encodeURIComponent('Please log in with Discord first.'));
    if (!agreedToRules) return res.redirect('/verify?error=' + encodeURIComponent('You must agree to the rules to continue.'));
    if (!captchaToken) return res.redirect('/verify?error=' + encodeURIComponent('Please complete the CAPTCHA.'));
    if (!VERIFIED_ROLE_ID || !HCAPTCHA_SECRET_KEY) {
        console.error('❌ [verify submit] Missing VERIFIED_ROLE_ID or HCAPTCHA_SECRET_KEY env var.');
        return res.redirect('/verify?error=' + encodeURIComponent('Verification is not fully configured. Contact staff.'));
    }

    try {
        const captchaCheck = await axios.post(
            'https://hcaptcha.com/siteverify',
            new URLSearchParams({ secret: HCAPTCHA_SECRET_KEY, response: captchaToken }),
            { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
        );
        if (!captchaCheck.data.success) {
            return res.redirect('/verify?error=' + encodeURIComponent('CAPTCHA verification failed. Please try again.'));
        }

        const guild = client?.guilds?.cache.get(GUILD_ID);
        if (!guild) return res.redirect('/verify?error=' + encodeURIComponent('Server is temporarily unavailable. Try again shortly.'));

        const member = await guild.members.fetch(discordUser.id).catch(() => null);
        if (!member) {
            return res.redirect('/verify?error=' + encodeURIComponent('You need to join the Discord server before verifying.'));
        }

        if (!member.roles.cache.has(VERIFIED_ROLE_ID)) {
            await member.roles.add(VERIFIED_ROLE_ID, 'Completed website verification (CAPTCHA + rules agreement)');
        }

        logAction(guild, '✅ Member Verified', `<@${discordUser.id}> (\`${discordUser.id}\`) completed website verification.`, 0x00FF00);

        delete req.session.verifyUser;
        res.redirect('/verify?success=1');
    } catch (err) {
        console.error('❌ [verify submit] Verification failed:', err.response?.data || err.message);
        res.redirect('/verify?error=' + encodeURIComponent('Something went wrong. Please try again.'));
    }
});

app.post('/auth/verify-admin', async (req, res) => {
    const adminUsers = getAdminUsers();

    const submittedUsername = String(req.body.username || '').trim();
    const submittedPassword = String(req.body.password || '');

    const account = adminUsers.find(u => u.username === submittedUsername);

    // Security: a locked account can't log in (even with the right password) until support or the
    // owner's Discord OTP unlocks it. See features/security.js.
    const lockedMessage = security.preLogin(req, account);
    if (lockedMessage) return res.redirect('/auth/admin?error=' + encodeURIComponent(lockedMessage));

    // Always runs one scrypt comparison (against a dummy hash when the username is unknown) so a bad
    // username doesn't answer noticeably faster than a bad password.
    let valid = false;
    try { valid = await verifyPassword(submittedPassword, account ? account.password : DUMMY_PASSWORD_HASH) && !!account; }
    catch (err) { console.error('❌ [verify-admin] Password check failed:', err.message); }

    if (valid) {
        security.onLoginSuccess(req, account);
        const rank = normalizeRank(account.rank);
        req.session.user = { id: 'admin', username: account.username, rank, avatar: null };
        req.session.isHeadAdmin = true;
        req.session.staffId = account.id;
        req.session.staffEpoch = account.sessionEpoch || 0;
        req.session.mustChangePassword = account.passwordChanged !== true;

        if (req.session.mustChangePassword) {
            return res.redirect('/auth/change-password');
        }
        res.redirect(afterLoginPath(req));
    } else {
        // Counts the failure; the 3rd one locks the account and DMs its owner.
        const failMessage = await security.onLoginFailure(req, submittedUsername, account);
        res.redirect('/auth/admin?error=' + encodeURIComponent(failMessage));
    }
});

// --- FORCED PASSWORD CHANGE (first login) ---
// Any local db.adminUsers account with passwordChanged !== true is routed
// here (see the global middleware above) before it can touch anything else.
app.get('/auth/change-password', (req, res) => {
    if (req.session?.user?.id !== 'admin') return res.redirect('/login');
    res.render('change-password', { error: req.query.error || null, username: req.session.user.username });
});

app.post('/auth/change-password', async (req, res) => {
    if (req.session?.user?.id !== 'admin') return res.redirect('/login');

    const newPassword = String(req.body.newPassword || '');
    const confirmPassword = String(req.body.confirmPassword || '');

    if (!/^\d{6}$/.test(newPassword)) {
        return res.redirect('/auth/change-password?error=' + encodeURIComponent('Password must be exactly 6 numbers.'));
    }
    if (newPassword !== confirmPassword) {
        return res.redirect('/auth/change-password?error=' + encodeURIComponent('Passwords do not match.'));
    }

    const adminUsers = getAdminUsers();
    const account = adminUsers.find(u => req.session.staffId ? u.id === req.session.staffId : u.username === req.session.user.username);
    if (!account) {
        return res.redirect('/auth/change-password?error=' + encodeURIComponent('Account not found. Please log in again.'));
    }
    if (await verifyPassword(newPassword, account.password)) {
        return res.redirect('/auth/change-password?error=' + encodeURIComponent('New password cannot be the same as your current password.'));
    }

    account.password = await hashPassword(newPassword);
    account.passwordChanged = true;
    try {
        await safeSave();
    } catch (err) {
        console.error('❌ [change-password] Failed to save admin users to the database:', err.message);
        return res.redirect('/auth/change-password?error=' + encodeURIComponent('Could not save your new password. Please try again.'));
    }

    req.session.mustChangePassword = false;
    res.redirect(afterLoginPath(req) + '?msg=Password+updated');
});

app.get('/settings', (req, res) => {
    if (isAdminRank(req.session.user)) {
        const staffFlash = req.session.staffFlash || null; // shown once, then cleared
        delete req.session.staffFlash;
        const accounts = getAdminUsers();
        const actor = accounts.find(u => u.id === req.session.staffId) || { id: null, rank: req.session.user.rank };
        const staffAccounts = accounts.map(u => ({
            id: u.id, username: u.username, rank: u.rank, discordId: u.discordId || null, discordTag: u.discordTag || null,
            // The full Staff ID is never put in this page: owners press "Reveal" (POST, logged). The list only
            // carries the masked form + rotation metadata (version / created / last rotated by).
            staffIdMasked: actor.rank === 'owner' ? staffIdTools.mask(u) : null,
            staffIdMeta: actor.rank === 'owner' ? staffIdTools.meta(u) : null,
            pending: u.passwordChanged !== true, isSelf: u.id === actor.id,
            canEdit: canEditStaff(actor, u), canRevoke: canRevokeStaff(actor, u)
        }));
        const staffAssignable = assignableRanks(actor.rank, isBotOwnerAccount(actor));
        res.render('settings', { staffAccounts, staffAssignable, botOwnerLogin: isBotOwnerLogin(req), rankLabel: RANK_LABEL, staffFlash, staffError: String(req.query.staffErr || '').slice(0, 200) || null, user: req.session.user, settings: db.settings || {}, bannedWords: db.bannedWords || [], msg: req.query.msg || null, coOwnerApplicationCount: (db.coOwnerApplications || []).length, modApplicationCount: (db.modApplications || []).length, mailConfigured: mailbox.isConfigured(), mailUser: (process.env.MAIL_USER || '').trim(), supportOpenCount: supportThreads.countOpen(db.supportRequests), supportTotalCount: (db.supportRequests || []).length });
    } else res.status(403).send("<h1>403 Forbidden</h1><p>Access denied.</p>");
});

// Mailbox: /settings/mail (inbox), /settings/mail/:uid (read + reply), /settings/mail/compose
mailbox.registerRoutes(app, { isAdminRank, getRequests: () => db.supportRequests, save: () => safeSave() });

// Support threads: /support/requests/:id (member) and /settings/support[/:id] (staff)
supportThreads.registerRoutes(app, {
    getDb: () => db,              // db is reassigned on reload, so always read it lazily
    getClient: () => client,
    isAdminRank, safeSave, sendDiscordWebhook, legalLocals,
    baseUrl: PUBLIC_BASE_URL
});

// Access control: /settings/access (turn the bot or Modmail off for specific Discord user IDs, staff included)
access.registerRoutes(app, {
    getDb: () => db,
    getClient: () => client,
    isAdminRank, getAdminUsers, safeSave,
    // currentStaff / isBotOwnerLogin are consts declared further down this file, so wrap them (calling them here directly hits the temporal dead zone)
    currentStaff: (req) => currentStaff(req),
    isBotOwnerLogin: (req) => isBotOwnerLogin(req)
});

// Staff training: /train (any staff login takes their assigned quiz) and /settings/training (owners assign + view results)
training.registerRoutes(app, {
    getDb: () => db,
    getAdminUsers, isOwnerRank, safeSave,
    currentStaff: (req) => currentStaff(req), // const declared further down this file, so wrap it
    notifyStaff: (target, quizKey) => dmStaffMember(target.discordId, {
        content: `🎓 You have been assigned **Staff Training Quiz ${quizKey}**. Log in to the dashboard and open ${PUBLIC_BASE_URL}/train to take it. It is graded automatically.`
    })
});

app.get("/admin/filter/:type", checkAuth, async (req, res) => {
    const type = req.params.type.toUpperCase();

    const filtered = (db.cases || []).filter(c => c.type === type);

    res.render("index", {
        stats: {
            botName: client?.user?.username || "Dashboard",
            botStatus: client?.readyAt ? "ONLINE" : "OFFLINE",
            guildsCount: client?.guilds?.cache.size || 0,
            totalUsers: client?.users?.cache.size || 0,
            ping: `${Math.round(client?.ws?.ping || 0)}ms`,
            uptime: "N/A"
        },
        members: [],
        emojis: [],
        cases: filtered,
        settings: db.settings || {},
        reactionRoles: db.reactionRoles || [],
        bannedWords: db.bannedWords || [],
        user: req.session.user,
        logs: global.botLogs,
        errors: global.botErrors,
        db,
        activeTab: "infractions",  // ⭐ tells index.ejs which tab to open
        activePage: "infractions"
    });
});
app.get("/admin/search", checkAuth, async (req, res) => {
    const q = (req.query.q || "").toLowerCase();

    const results = (db.cases || []).filter(c =>
        c.user?.toLowerCase().includes(q) ||
        c.userId?.toLowerCase().includes(q) ||
        c.type?.toLowerCase().includes(q) ||
        c.reason?.toLowerCase().includes(q)
    );

    res.render("index", {
        stats: {
            botName: client?.user?.username || "Dashboard",
            botStatus: client?.readyAt ? "ONLINE" : "OFFLINE",
            guildsCount: client?.guilds?.cache.size || 0,
            totalUsers: client?.users?.cache.size || 0,
            ping: `${Math.round(client?.ws?.ping || 0)}ms`,
            uptime: "N/A"
        },
        members: [],
        emojis: [],
        cases: results,
        settings: db.settings || {},
        reactionRoles: db.reactionRoles || [],
        bannedWords: db.bannedWords || [],
        user: req.session.user,
        logs: global.botLogs,
        errors: global.botErrors,
        db,
        activeTab: "infractions",  // ⭐ auto-open the correct tab
        activePage: "infractions"
    });
});

// --- DASHBOARD PAGES ---
// The dashboard used to be a single page ('/') with client-side JS tabs.
// It's now a set of real, bookmarkable/shareable routes that each render
// the same view with a different tab pre-opened server-side. Every route
// below shares this one render helper so the guild/member/stat fetching
// only lives in one place.
const DASHBOARD_TABS = {
    config: 'dashboard',
    modules: 'modules',
    infractions: 'infractions',
    'risk-manager': 'risk-manager',
    'banned-words': 'banned-words',
    'nickname-guard': 'nickname-guard',
    'system-logs': 'terminal',
    confessions: 'confessions',
};

async function renderDashboard(req, res, activeTab, overrides = {}) {
    const guild = client?.guilds?.cache.get(GUILD_ID);
    let members = [], emojis = [], risk = null;
    if (guild) {
        const fetched = await getCachedMembers(guild); // cached ~60s, avoids re-fetching full member list on every page load
        members = Array.from(fetched.values()).filter(m => !(db.reviewedUsers || []).includes(m.id));
        emojis = guild.emojis.cache.map(e => ({ id: e.id, name: e.name, toString: e.toString() }));
        if (activeTab === 'risk-manager') { // scoring every member is only worth doing when that tab is open
            risk = {
                ...riskManager.assessMembers(fetched.values(), {
                    cases: db.cases, reviewed: db.reviewedUsers, isStaff: (m) => isStaffMember(m, guild)
                }),
                reviewed: riskManager.reviewedList(db.reviewedUsers, db.riskReviews, (id) => fetched.get(id)),
            };
        }
    }
    const uptimeSec = Math.floor(process.uptime());
    const hh = Math.floor(uptimeSec / 3600);
    const mm = Math.floor((uptimeSec % 3600) / 60);
    const ss = uptimeSec % 60;
    const uptimeStr = hh > 0 ? `${hh}h ${mm}m` : mm > 0 ? `${mm}m ${ss}s` : `${ss}s`;
    res.render('index', {
        stats: {
            botName: client?.user?.username || "Dashboard",
            botStatus: client?.readyAt ? "ONLINE" : "OFFLINE",
            guildsCount: client?.guilds?.cache.size || 0,
            totalUsers: client?.users?.cache.size || 0,
            ping: `${Math.round(client?.ws?.ping || 0)}ms`,
            uptime: uptimeStr,
        },
        members, emojis, risk,
        cases: db.cases || [],
        settings: db.settings || {},
        reactionRoles: db.reactionRoles || [],
        bannedWords: db.bannedWords || [],
        user: req.session.user,
        logs: global.botLogs,
        errors: global.botErrors,
        db,
        confessionBans: db.confessionBans || [],
        recentConfessions: (db.confessions || []).slice(-50).reverse(),
        confessionTotal: db.confessionCount || 0,
        confessionConfig: (() => {
            const name = (id) => id ? (guild?.channels?.cache.get(id)?.name ? '#' + guild.channels.cache.get(id).name : id) : null;
            return { channel: name((process.env.CONFESSION_CHANNEL || '').trim()), logs: name((process.env.CONFESSION_LOGS || '').trim()) };
        })(),
        activeTab,
        activePage: overrides.activePage || null,
        ...overrides.render,
    });
}

// Legacy root — sends anyone hitting '/' to the new Configuration page.
app.get('/', checkAuth, (req, res) => res.redirect('/config'));

app.get('/config', checkAuth, async (req, res) => {
    await renderDashboard(req, res, DASHBOARD_TABS.config, { activePage: 'config' });
});

app.get('/modules', checkAuth, async (req, res) => {
    await renderDashboard(req, res, DASHBOARD_TABS.modules, { activePage: 'modules' });
});

app.get('/infractions', checkAuth, async (req, res) => {
    await renderDashboard(req, res, DASHBOARD_TABS.infractions, { activePage: 'infractions' });
});

app.get('/risk-manager', checkAuth, async (req, res) => {
    await renderDashboard(req, res, DASHBOARD_TABS['risk-manager'], { activePage: 'risk-manager' });
});

app.get('/banned-words', checkAuth, async (req, res) => {
    await renderDashboard(req, res, DASHBOARD_TABS['banned-words'], { activePage: 'banned-words' });
});

// --- NICKNAME GUARD (dashboard) ---
app.get('/nickname-guard', checkAuth, async (req, res) => {
    await renderDashboard(req, res, DASHBOARD_TABS['nickname-guard'], {
        activePage: 'nickname-guard',
        render: {
            nickGuard: {
                config: getNickGuardConfig(),
                log: db.nicknameGuardLog || [],
                lastScan: global.nickGuardLastScan || null,
                running: _nickSweepRunning,
            },
        },
    });
});

app.post('/nickname-guard/settings', checkAuth, async (req, res) => {
    const b = req.body || {};
    const min = Math.min(20, Math.max(1, parseInt(b.minTypeableChars, 10) || NICK_GUARD_DEFAULTS.minTypeableChars));
    db.nicknameGuard = {
        enabled: b.enabled === 'on',
        minTypeableChars: min,
        allowNonLatin: b.allowNonLatin === 'on',
        checkBannedWords: b.checkBannedWords === 'on',
        dmUser: b.dmUser === 'on',
    };
    await safeSave();
    res.redirect('/nickname-guard');
});

// Runs in the background; the page auto-refreshes until it finishes.
app.post('/nickname-guard/scan', checkAuth, async (req, res) => {
    const guild = client?.guilds?.cache.get(GUILD_ID);
    if (guild && !_nickSweepRunning) {
        runNicknameSweep(guild, { apply: req.body?.apply === '1', source: 'manual' })
            .catch((err) => console.error('❌ Nickname Guard manual sweep crashed:', err.message));
    }
    res.redirect('/nickname-guard');
});

app.get('/confessions', checkAuth, async (req, res) => {
    await renderDashboard(req, res, DASHBOARD_TABS.confessions, { activePage: 'confessions' });
});

// Disallow / allow a user from /confess, straight from the dashboard.
app.post('/confessions/disallow', checkAuth, async (req, res) => {
    const userId = String(req.body.userId || '').trim();
    if (!/^\d{15,25}$/.test(userId)) return res.redirect('/confessions');
    if (!Array.isArray(db.confessionBans)) db.confessionBans = [];
    if (!db.confessionBans.some(b => b.userId === userId)) {
        const known = (db.confessions || []).slice().reverse().find(c => c.userId === userId);
        const cached = client?.users?.cache.get(userId);
        db.confessionBans.push({
            userId,
            username: cached?.tag || cached?.username || known?.username || userId,
            reason: String(req.body.reason || '').trim().slice(0, 300) || 'No reason given',
            by: (req.session.user?.username || req.session.user?.id || 'dashboard') + ' (dashboard)',
            at: new Date().toISOString()
        });
        await safeSave();
    }
    res.redirect('/confessions');
});

app.post('/confessions/allow', checkAuth, async (req, res) => {
    const userId = String(req.body.userId || '').trim();
    if (Array.isArray(db.confessionBans)) {
        db.confessionBans = db.confessionBans.filter(b => b.userId !== userId);
        await safeSave();
    }
    res.redirect('/confessions');
});

app.get('/system-logs', checkAuth, async (req, res) => {
    await renderDashboard(req, res, DASHBOARD_TABS['system-logs'], { activePage: 'system-logs' });
});

// --- CO-OWNER APPLICATIONS (SETTINGS-GATED STAFF VIEW) ---
// Lives under the same master-admin password gate as /settings (see
// /auth/admin + POST /auth/verify-admin) rather than the Discord OAuth
// checkAuth() used elsewhere, since this list is linked from the Settings
// page and should require the same password to view.
function checkSettingsAuth(req, res, next) {
    if (isAdminRank(req.session.user)) return next();
    res.status(403).send("<h1>403 Forbidden</h1><p>Access denied.</p>");
}

app.get('/co-owner-applications', checkSettingsAuth, async (req, res) => {
    const applications = db.coOwnerApplications || [];
    const scores = {};
    applications.forEach((app) => { scores[app.id] = computeCoOwnerScore(app); });
    res.render('co-owner-applications', {
        applications,
        scores,
        user: req.session.user
    });
});

app.get('/co-owner-applications/:id', checkSettingsAuth, async (req, res) => {
    const application = (db.coOwnerApplications || []).find(a => a.id === req.params.id);
    if (!application) return res.redirect('/co-owner-applications');
    res.render('co-owner-application-detail', {
        application,
        score: computeCoOwnerScore(application),
        user: req.session.user
    });
});

app.post('/co-owner-applications/:id/delete', checkSettingsAuth, async (req, res) => {
    if (db.coOwnerApplications) {
        db.coOwnerApplications = db.coOwnerApplications.filter(a => a.id !== req.params.id);
        await safeSave();
    }
    res.redirect('/co-owner-applications');
});

// Fields a staff member is allowed to hand-grade (the free-response
// questions — the multiple-choice ones in mcFields are auto-graded above).
const CO_OWNER_MARKABLE_FIELDS = [
    'motivation', 'vision', 'stress', 'experience',
    'unpopularDecisions', 'feedback', 'authorityBalance'
];

// Staff clicks +1 / -1 / ✕ next to a free-response answer; this saves
// immediately (no separate "save" step/page reload) and returns the running
// total so the dashboard can update in place.
app.post('/co-owner-applications/:id/mark', checkSettingsAuth, async (req, res) => {
    const application = (db.coOwnerApplications || []).find(a => a.id === req.params.id);
    if (!application) return res.status(404).json({ error: 'Application not found.' });

    const { field, action } = req.body || {};
    if (!CO_OWNER_MARKABLE_FIELDS.includes(field)) {
        return res.status(400).json({ error: 'Unknown or non-markable field.' });
    }
    if (!['plus', 'minus', 'clear'].includes(action)) {
        return res.status(400).json({ error: 'Invalid action.' });
    }

    if (!application.marks) application.marks = {};
    if (action === 'plus') application.marks[field] = 1;
    else if (action === 'minus') application.marks[field] = -1;
    else delete application.marks[field];

    try {
        await safeSave();
    } catch (err) {
        return res.status(500).json({ error: 'Failed to save mark.' });
    }

    const manualTotal = Object.values(application.marks).reduce((sum, v) => sum + v, 0);
    const totalScore = (application.mcScore || 0) + manualTotal;
    res.json({ success: true, marks: application.marks, totalScore });
});

// Staff marks an application Pass/Fail; DMs the applicant an embed with the result.
app.post('/co-owner-applications/:id/status', checkSettingsAuth, async (req, res) => {
    const newStatus = req.body.status === 'passed' ? 'passed' : req.body.status === 'failed' ? 'failed' : null;
    if (!newStatus) return res.redirect('/co-owner-applications/' + req.params.id);

    const application = (db.coOwnerApplications || []).find(a => a.id === req.params.id);
    if (!application) return res.redirect('/co-owner-applications');

    // A reason is required so decisions can be explained later (shown on the print view; staff-only).
    const reason = String(req.body.reason || '').trim().slice(0, 500);
    if (!reason) return res.redirect('/co-owner-applications/' + req.params.id);

    application.status = newStatus;
    application.statusReason = reason;
    application.decidedBy = req.session.user?.username || req.session.user?.id || 'dashboard';
    application.decidedAt = new Date().toISOString();
    await safeSave();

    try {
        const applicantUser = await client?.users?.fetch(application.discordId);
        if (applicantUser) {
            const description = newStatus === 'passed'
                ? 'Your application has been reviewed by our ownership team. You have passed.'
                : 'Your application has been reviewed by our ownership team. You have failed. We are sorry that you have failed.';
            const statusEmbed = new EmbedBuilder()
                .setTitle('CO-OWNER APPLICATION STATUS')
                .setDescription(description)
                .setColor(newStatus === 'passed' ? 0x9ece6a : 0xf7768e)
                .setTimestamp();
            await applicantUser.send({ embeds: [statusEmbed] }).catch(() => console.log('Applicant DMs closed — could not send status embed.'));
        }
    } catch (err) {
        console.error('⚠️ [co-owner-applications] Could not DM status update:', err.message);
    }

    res.redirect('/co-owner-applications/' + req.params.id);
});

// --- MODERATOR APPLICATIONS (SETTINGS-GATED STAFF VIEW) ---
app.get('/mod-applications', checkSettingsAuth, async (req, res) => {
    res.render('mod-applications', { applications: db.modApplications || [], user: req.session.user });
});

app.get('/mod-applications/:id', checkSettingsAuth, async (req, res) => {
    const application = (db.modApplications || []).find(a => a.id === req.params.id);
    if (!application) return res.redirect('/mod-applications');
    res.render('mod-application-detail', { application, user: req.session.user });
});

app.post('/mod-applications/:id/delete', checkSettingsAuth, async (req, res) => {
    if (db.modApplications) {
        db.modApplications = db.modApplications.filter(a => a.id !== req.params.id);
        await safeSave();
    }
    res.redirect('/mod-applications');
});

app.post('/mod-applications/:id/status', checkSettingsAuth, async (req, res) => {
    const newStatus = req.body.status === 'passed' ? 'passed' : req.body.status === 'failed' ? 'failed' : null;
    if (!newStatus) return res.redirect('/mod-applications/' + req.params.id);

    const application = (db.modApplications || []).find(a => a.id === req.params.id);
    if (!application) return res.redirect('/mod-applications');

    // A reason is required so decisions can be explained later (shown on the print view; staff-only).
    const reason = String(req.body.reason || '').trim().slice(0, 500);
    if (!reason) return res.redirect('/mod-applications/' + req.params.id);

    application.status = newStatus;
    application.statusReason = reason;
    application.decidedBy = req.session.user?.username || req.session.user?.id || 'dashboard';
    application.decidedAt = new Date().toISOString();
    await safeSave();

    try {
        const applicantUser = await client?.users?.fetch(application.discordId);
        if (applicantUser) {
            const description = newStatus === 'passed'
                ? 'Your moderator application has been reviewed by our staff team. You have passed.'
                : 'Your moderator application has been reviewed by our staff team. You have failed. We are sorry that you have failed.';
            const statusEmbed = new EmbedBuilder()
                .setTitle('MODERATOR APPLICATION STATUS')
                .setDescription(description)
                .setColor(newStatus === 'passed' ? 0x9ece6a : 0xf7768e)
                .setTimestamp();
            await applicantUser.send({ embeds: [statusEmbed] }).catch(() => console.log('Applicant DMs closed — could not send status embed.'));
        }
    } catch (err) {
        console.error('⚠️ [mod-applications] Could not DM status update:', err.message);
    }

    res.redirect('/mod-applications/' + req.params.id);
});

// --- PUBLIC APPLICATION STATUS CHECK ---
// No auth required — an applicant only needs their own Discord user ID
// (which they already know) to check where their application stands.
app.get('/co-owner-application-status/:userId', (req, res) => {
    const matches = (db.coOwnerApplications || []).filter(a => a.discordId === req.params.userId);
    const application = matches.length ? matches[matches.length - 1] : null;
    res.render('co-owner-application-status', {
        application,
        stats: { botName: client?.user?.username || "OsQarek's Universe" }
    });
});

app.post('/update-settings', checkAuth, async (req, res) => { db.settings = { prefix: req.body.prefix, welcomeChannel: req.body.welcomeChannel, goodbyeChannel: req.body.goodbyeChannel }; await safeSave(); res.redirect('/config'); });
// Risk manager: dismiss ("mark reviewed") a member so they drop off the list, with an optional note, and restore them later.
// Who dismissed them and when is kept in db.riskReviews; the id list db.reviewedUsers is what the scorer filters on.
const RISK_ID_RE = /^\d{17,20}$/;
app.post('/review-risk/:userId', checkAuth, async (req, res) => {
    const userId = String(req.params.userId || '');
    if (!RISK_ID_RE.test(userId)) return res.redirect('/risk-manager');
    if (!Array.isArray(db.reviewedUsers)) db.reviewedUsers = [];
    if (!db.riskReviews || typeof db.riskReviews !== 'object') db.riskReviews = {};
    if (!db.reviewedUsers.includes(userId)) db.reviewedUsers.push(userId);
    db.riskReviews[userId] = {
        at: Date.now(),
        by: String(req.session.user?.username || req.session.user?.tag || 'staff').slice(0, 40),
        note: String(req.body?.note || '').trim().slice(0, 200)
    };
    await safeSave();
    res.redirect('/risk-manager');
});
app.post('/review-risk/:userId/restore', checkAuth, async (req, res) => {
    const userId = String(req.params.userId || '');
    db.reviewedUsers = (db.reviewedUsers || []).filter(id => id !== userId);
    if (db.riskReviews) delete db.riskReviews[userId];
    await safeSave();
    res.redirect('/risk-manager');
});
app.post('/banned-words/add', checkAuth, async (req, res) => { if (!db.bannedWords) db.bannedWords = []; if (!db.bannedWords.includes(req.body.word)) { db.bannedWords.push(req.body.word); await safeSave(); } res.redirect('/banned-words'); });
app.post('/banned-words/remove', checkAuth, async (req, res) => { if (!db.bannedWords) db.bannedWords = []; db.bannedWords = db.bannedWords.filter(w => w !== req.body.word); await safeSave(); res.redirect('/banned-words'); });
app.post("/create-case", checkAuth, async (req, res) => {
    const { user, userId, type, reason } = req.body;

    if (!db.cases) db.cases = [];

    const nextId = db.cases.length > 0
        ? Math.max(...db.cases.map(c => c.id)) + 1
        : 1;

    db.cases.push({
        id: nextId,
        user,
        userId,
        type: type.toUpperCase(),
        reason: reason || "No reason given",
        timestamp: new Date().toLocaleString("en-GB", { timeZone: "Europe/London" })
    });

    await safeSave();
    res.redirect("/infractions");
});

app.post('/edit-case/:index', checkAuth, async (req, res) => {
    const i = parseInt(req.params.index, 10);
    if (!isNaN(i) && db.cases && db.cases[i]) {
        db.cases[i].reason = req.body.reason || db.cases[i].reason;
    
    }
    res.redirect('/infractions');
});

// --- MODULE TOGGLES ---
const TOGGLEABLE_MODULES = ['aiEnabled', 'musicEnabled', 'modmailEnabled', 'automodEnabled', 'welcomeEnabled', 'remindersEnabled', 'moderationEnabled', 'utilitiesEnabled', 'funEnabled', 'quizEnabled', 'staffToolsEnabled', 'tempChannelsEnabled'];
const MODULE_COMMANDS = {
    aiEnabled: ['summarize', 'ask-rules'],
    musicEnabled: ['music'],
    modmailEnabled: [],
    remindersEnabled: ['reminder'],
    moderationEnabled: ['mod', 'warn', 'mute', 'unmute', 'slowmode', 'case', 'reason', 'reactionrole', 'role', 'clearall', 'announce', 'globalannounce', 'latest-action', 'userignore', 'nickname'],
    utilitiesEnabled: ['ping', 'serverinfo', 'userinfo', 'pfp', 'poll', 'random', 'afk', 'osqareksocials', 'emoji-names', 'latest-update'],
    funEnabled: ['fun', 'ship', 'ban-prank', 'keyboard-fix', 'nuke-server', 'reset-levels', 'nerd-mode'],
    quizEnabled: ['quiz', 'stateleaderboard'],
    staffToolsEnabled: ['staffstats', 'syncstats', 'messagereset', 'staffdm', 'ping-all-staff', 'loa', 'strike', 'strikes', 'notes'],
    tempChannelsEnabled: ['channel'],
};
const MODULE_LABELS = {
    aiEnabled: 'AI',
    musicEnabled: 'Music',
    modmailEnabled: 'Modmail',
    remindersEnabled: 'Reminders',
    moderationEnabled: 'Moderation',
    utilitiesEnabled: 'Utilities',
    funEnabled: 'Fun',
    quizEnabled: 'Quiz',
    staffToolsEnabled: 'Staff Tools',
    tempChannelsEnabled: 'Temp Channels',
};

// Every command name this handler actually has an `if (commandName === '...')`
// case for. Used by the post-handler safety net below to detect a registered
// slash command whose name doesn't match anything here (the #1 cause of a
// command deferring successfully — showing "is thinking..." — and then never
// getting a reply).
const KNOWN_COMMAND_NAMES = new Set([
    ...DEPLOYED_COMMAND_NAMES,
    'addmod', 'afk', 'aitoggle', 'announce', 'apply', 'ask-rules', 'ban-prank',
    'case', 'clearall', 'deletemod', 'emoji-names', 'fun', 'globalannounce',
    'help', 'ignorechannel', 'keyboard-fix', 'latest-action', 'latest-update',
    'loa', 'messagereset', 'mod', 'modlog', 'music', 'mute', 'nerd-mode',
    'nickname', 'notes', 'nuke-server', 'osqareksocials', 'pfp', 'ping',
    'ping-all-staff', 'poll', 'quiz', 'random', 'reactionrole', 'reason',
    'reminder', 'reset-levels', 'restart', 'role', 'serverinfo', 'setchatlog',
    'setloachannel', 'ship', 'slowmode', 'staff-leaderboard', 'staffdm',
    'staffstats', 'stateleaderboard', 'status', 'strike', 'strikes',
    'summarize', 'syncstats', 'togglecommand', 'unmute', 'userignore', 'userinfo',
    'warn'
]);

function getDisabledModuleForCommand(commandName) {
    const normalized = commandName.toLowerCase();
    return Object.entries(MODULE_COMMANDS).find(([moduleKey, commands]) =>
        db[moduleKey] === false && commands.includes(normalized)
    );
}

app.post('/modules/toggle', checkAuth, async (req, res) => {
    const mod = req.body.module;
    if (!TOGGLEABLE_MODULES.includes(mod)) return res.status(400).send('Unknown module');
    if (db[mod] === undefined) db[mod] = true;
    db[mod] = !db[mod];

    res.redirect('/modules');
});
app.post('/settings/toggle-maintenance', async (req, res) => {
    if (!isAdminRank(req.session.user)) return res.status(403).send("Forbidden");
    if (!db.settings) db.settings = { maintenanceMode: false };
    db.settings.maintenanceMode = !db.settings.maintenanceMode;
    await db.save();
    const title = db.settings.maintenanceMode ? "Maintenance Mode Enabled" : "Maintenance Mode Disabled";
    const message = db.settings.maintenanceMode
        ? "The site has been switched into maintenance mode. Visitors will see the maintenance page."
        : "The site has been switched back to live mode. Visitors can access it again.";

    await sendStatusChangeEmail({
        subject: db.settings.maintenanceMode ? "Maintenance mode enabled" : "Site is live again",
        title,
        message
    });
    await sendDiscordWebhook({
        title,
        message,
        color: db.settings.maintenanceMode ? 0xE0AF68 : 0x9ECE6A
    });
    res.redirect('/settings?msg=' + (db.settings.maintenanceMode ? 'Maintenance+ON' : 'Maintenance+OFF'));
});

app.post('/settings/maintenance-config', async (req, res) => {
    if (!isAdminRank(req.session.user)) return res.status(403).send("Forbidden");
    if (!db.settings) db.settings = {};
    db.settings.maintenanceETA     = req.body.eta              || '';
    db.settings.maintenanceMessage = req.body.maintenanceMessage || '';
    db.settings.bypassIPs          = req.body.bypassIPs         || '';
    await db.save();
    res.redirect('/settings?msg=Maintenance+config+saved');
});

app.post('/settings/rate-limit', async (req, res) => {
    if (!isAdminRank(req.session.user)) return res.status(403).send("Forbidden");
    if (!db.settings) db.settings = {};
    db.settings.rateLimit = parseInt(req.body.rateLimit, 10) || 100;
    await db.save();
    res.redirect('/settings?msg=Rate+limit+updated');
});

app.post('/settings/toggle-https', async (req, res) => {
    if (!isAdminRank(req.session.user)) return res.status(403).send("Forbidden");
    if (!db.settings) db.settings = {};
    db.settings.forceHttps = !db.settings.forceHttps;
    await db.save();
    res.redirect('/settings?msg=HTTPS+setting+updated');
});

app.post('/settings/toggle-bots', async (req, res) => {
    if (!isAdminRank(req.session.user)) return res.status(403).send("Forbidden");
    if (!db.settings) db.settings = {};
    db.settings.blockBots = !db.settings.blockBots;
    await db.save();
    res.redirect('/settings?msg=Bot+blocking+updated');
});

app.post('/settings/ip-allowlist', async (req, res) => {
    if (!isAdminRank(req.session.user)) return res.status(403).send("Forbidden");
    if (!db.settings) db.settings = {};
    db.settings.ipAllowlist = req.body.ipAllowlist || '';
    await db.save();
    res.redirect('/settings?msg=IP+allowlist+saved');
});

app.post('/settings/cache-strategy', async (req, res) => {
    if (!isAdminRank(req.session.user)) return res.status(403).send("Forbidden");
    if (!db.settings) db.settings = {};
    db.settings.cacheStrategy = req.body.cacheStrategy || 'balanced';
    await db.save();
    res.redirect('/settings?msg=Cache+strategy+updated');
});

app.post('/settings/toggle-image-opt', async (req, res) => {
    if (!isAdminRank(req.session.user)) return res.status(403).send("Forbidden");
    if (!db.settings) db.settings = {};
    db.settings.imageOptimisation = !db.settings.imageOptimisation;
    await db.save();
    res.redirect('/settings?msg=Image+optimisation+updated');
});

app.post('/settings/purge-cache', async (req, res) => {
    if (!isAdminRank(req.session.user)) return res.status(403).send("Forbidden");
    if (!db.settings) db.settings = {};
    db.settings.lastCachePurge = Date.now();
    await db.save();
    res.redirect('/settings?msg=Cache+purged');
});

app.post('/settings/toggle-downtime-alerts', async (req, res) => {
    if (!isAdminRank(req.session.user)) return res.status(403).send("Forbidden");
    if (!db.settings) db.settings = {};
    db.settings.downtimeAlerts = !db.settings.downtimeAlerts;
    await db.save();
    let msg = db.settings.downtimeAlerts ? 'Downtime+alerts+enabled' : 'Downtime+alerts+disabled';
    if (db.settings.downtimeAlerts) {
        const sent = await sendStatusChangeEmail({
            subject: "Status email alerts enabled",
            title: "Status Email Alerts Enabled",
            message: "Email alerts are now enabled. You will be emailed when maintenance mode is turned on or off."
        });
        msg = sent ? 'Downtime+alerts+enabled+and+test+email+sent' : 'Downtime+alerts+enabled+but+email+failed';
    }
    await sendDiscordWebhook({
        title: db.settings.downtimeAlerts ? "Status Alerts Enabled" : "Status Alerts Disabled",
        message: db.settings.downtimeAlerts
            ? "Dashboard status alerts have been enabled."
            : "Dashboard status alerts have been disabled.",
        color: db.settings.downtimeAlerts ? 0x9ECE6A : 0xF7768E
    });
    res.redirect('/settings?msg=' + msg);
});

app.post('/settings/discord-webhook', async (req, res) => {
    if (!isAdminRank(req.session.user)) return res.status(403).send("Forbidden");
    if (!db.settings) db.settings = {};
    db.settings.discordWebhook = (req.body.discordWebhook || req.body.slackWebhook || '').trim();
    delete db.settings.slackWebhook;
    await db.save();
    const sent = await sendDiscordWebhook({
        title: "Discord Webhook Connected",
        message: "This channel will now receive dashboard status notifications.",
        color: 0x5865F2
    });
    res.redirect('/settings?msg=' + (sent ? 'Discord+webhook+saved+and+test+sent' : 'Discord+webhook+saved+but+test+failed'));
});

app.post('/settings/bot-presence', async (req, res) => {
    if (!isAdminRank(req.session.user)) return res.status(403).send("Forbidden");
    if (!db.settings) db.settings = {};

    const allowedStatuses = ['online', 'idle', 'dnd', 'invisible'];
    const allowedActivityTypes = ['Playing', 'Watching', 'Listening', 'Competing'];

    const status = allowedStatuses.includes(req.body.botPresenceStatus) ? req.body.botPresenceStatus : 'online';
    const activityTypeName = allowedActivityTypes.includes(req.body.botPresenceActivityType) ? req.body.botPresenceActivityType : 'Playing';
    const text = (req.body.botPresenceText || '').trim().slice(0, 128);

    if (!text) {
        return res.redirect('/settings?msg=Activity+text+is+required');
    }

    db.settings.botPresenceEnabled = true;
    db.settings.botPresenceStatus = status;
    db.settings.botPresenceActivityType = activityTypeName;
    db.settings.botPresenceText = text;
    await db.save();

    if (client?.user) {
        client.user.setPresence({
            activities: [{ name: text, type: ActivityType[activityTypeName] }],
            status
        });
    }

    const guild = client?.guilds?.cache.first();
    if (guild && db.modLogChannel) {
        logAction(guild, '🔄 Bot Presence Updated', `**Admin:** ${req.session.user?.username}\n**Activity:** ${activityTypeName} ${text}\n**Status:** ${status}`, 0x3498DB);
    }

    res.redirect('/settings?msg=Bot+presence+updated');
});

app.post('/settings/bot-presence/reset', async (req, res) => {
    if (!isAdminRank(req.session.user)) return res.status(403).send("Forbidden");
    if (!db.settings) db.settings = {};

    db.settings.botPresenceEnabled = false;
    delete db.settings.botPresenceStatus;
    delete db.settings.botPresenceActivityType;
    delete db.settings.botPresenceText;
    await db.save();

    res.redirect('/settings?msg=Reverted+to+rotating+status');
});

app.post('/delete-case/:id', checkAuth, async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!isNaN(id) && db.cases) {
        const before = db.cases.length;
        db.cases = db.cases.filter(c => c.id !== id);
        if (db.cases.length !== before) {
            await safeSave();
        }
    }
    res.redirect('/infractions');
});

app.post('/settings/flush-sessions', async (req, res) => {
    if (!isAdminRank(req.session.user)) return res.status(403).send("Forbidden");
    // Destroy the current session last so the admin gets redirected cleanly
    req.session.destroy(() => {});
    res.redirect('/login?msg=All+sessions+flushed');
});

app.post('/settings/reset', async (req, res) => {
    if (!isAdminRank(req.session.user)) return res.status(403).send("Forbidden");
    db.settings = {};
    await db.save();
    res.redirect('/settings?msg=Settings+reset+to+defaults');
});

// --- STAFF CREDENTIALS (Settings → Staff Access) ---
// Who can do what (see canEditStaff / canRevokeStaff / assignableRanks near the top of this file):
//   Owner: add admins/mods, edit admins/mods (and themselves), revoke admins/mods (anyone ranked below them).
//   Bot Owner's login: everything an owner can do, plus add and revoke owners (never its own login).
//   Admin: add mods, edit mods (and themselves). Can't remove anyone.
//   Mod:   no access to this page.
// Add: creates a login of the chosen rank tied to a Discord user ID with a random 6-digit temporary password
// (they must change it on first login) and DMs them. Edit: username, Discord ID, password, "require reset on
// next login". Revoke: deletes the login, ends its live sessions (see the session check middleware) and DMs them.
const staffBack = (res, { err = null, msg = null } = {}) =>
    res.redirect('/settings?' + (err ? 'staffErr=' + encodeURIComponent(err) : 'msg=' + encodeURIComponent(msg || 'Done')) + '#staff');
const currentStaff = (req) => getAdminUsers().find(u => u.id === req.session?.staffId) || null;
// The dashboard login whose linked Discord ID is the Bot Owner (botowner.js). Only this login may reissue ALL Staff IDs
// or edit a Staff ID's version.
const isBotOwnerLogin = (req) => {
    const a = currentStaff(req);
    return !!(a && a.rank === 'owner' && isOwnerRank(req.session.user) && require('./botowner').isBotOwner(a.discordId));
};

app.post('/settings/staff/add', async (req, res) => {
    const actor = currentStaff(req);
    const allowedRanks = isAdminRank(req.session.user) && actor ? assignableRanks(actor.rank, isBotOwnerAccount(actor)) : [];
    if (allowedRanks.length === 0) return res.status(403).send("Forbidden");
    const username = String(req.body.username || '').trim();
    const discordId = String(req.body.discordId || '').trim();
    const rank = String(req.body.rank || 'mod').trim();

    if (!allowedRanks.includes(rank)) return staffBack(res, { err: "You don't have permission to create that rank." });
    if (!STAFF_USERNAME_RE.test(username)) return staffBack(res, { err: 'Username must be 3-24 characters: letters, numbers, dot, dash or underscore.' });
    if (!DISCORD_ID_RE.test(discordId)) return staffBack(res, { err: 'Enter a valid Discord user ID (17-20 digits).' });

    const accounts = getAdminUsers();
    if (accounts.some(u => u.username.toLowerCase() === username.toLowerCase())) return staffBack(res, { err: 'That username is already taken.' });
    if (accounts.some(u => u.discordId === discordId)) return staffBack(res, { err: 'That Discord user already has a login.' });

    let discordUser;
    try { discordUser = await client.users.fetch(discordId); }
    catch { return staffBack(res, { err: "Couldn't find a Discord user with that ID." }); }
    if (discordUser.bot) return staffBack(res, { err: 'Bots can\'t be given a staff login.' });

    const tempPassword = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    const account = {
        id: crypto.randomBytes(8).toString('hex'),
        username, password: await hashPassword(tempPassword), rank, passwordChanged: false,
        discordId, discordTag: discordUser.tag || discordUser.username,
        createdBy: req.session.user.username, createdAt: Date.now()
    };
    const newStaffId = staffIdTools.issue(account, accounts, `${req.session.user.username} (account created)`); // assigned automatically when they are ranked; saved encrypted + hashed
    accounts.push(account);
    try { await db.save(); }
    catch (err) {
        accounts.splice(accounts.indexOf(account), 1);
        console.error('❌ [staff add] Failed to save:', err.message);
        return staffBack(res, { err: 'Could not save the new login. Please try again.' });
    }

    const dmOk = await dmStaffMember(discordId, {
        embeds: [new EmbedBuilder()
            .setColor(0x5865F2)
            .setTitle(`🛡️ You've been added as ${RANK_LABEL[rank]}`)
            .setDescription(`You now have a **${RANK_LABEL[rank]}** login for the **${client?.user?.username || 'bot'}** dashboard.`)
            .addFields(
                { name: 'Login page', value: `${PUBLIC_BASE_URL}/auth/admin` },
                { name: 'Username', value: `\`${username}\``, inline: true },
                { name: 'Temporary password', value: `||${tempPassword}||`, inline: true },
                { name: 'Staff ID (private)', value: `||\`${newStaffId}\`||`, inline: true },
                { name: 'First login', value: 'You\'ll be asked to choose your own 6-digit password. Don\'t share these details.' }
            )
            .setFooter({ text: `Added by ${req.session.user.username}` })
            .setTimestamp()],
        allowedMentions: { parse: [] }
    });
    if (dmOk) { account.staffIdDmAt = Date.now(); await safeSave(); } // the welcome DM already carried the Staff ID
    // The temp password is shown to the admin ONCE (kept out of the URL) in case the DM couldn't be delivered.
    req.session.staffFlash = { title: `New ${RANK_LABEL[rank]} login for ${account.discordTag}`, username, password: tempPassword, dmOk, staffId: newStaffId };
    console.log(`🛡️ [staff] ${req.session.user.username} added ${rank} login "${username}" (${discordId}); DM ${dmOk ? 'sent' : 'FAILED'}.`);
    return staffBack(res, { msg: `${RANK_LABEL[rank]} login "${username}" created${dmOk ? ' and DM sent' : ' (could not DM them - share the details below)'}` });
});

app.post('/settings/staff/edit', async (req, res) => {
    const actor = currentStaff(req);
    if (!actor || !isAdminRank(req.session.user)) return res.status(403).send("Forbidden");
    const accounts = getAdminUsers();
    const target = accounts.find(u => u.id === String(req.body.id || ''));
    if (!target) return staffBack(res, { err: 'That login no longer exists.' });
    if (!canEditStaff(actor, target)) return staffBack(res, { err: "You don't have permission to edit that login." });

    const username = String(req.body.username ?? '').trim();
    const discordId = String(req.body.discordId ?? '').trim();
    const newPassword = String(req.body.newPassword ?? '');
    const requireReset = req.body.requireReset === 'on';

    const usernameChanged = username !== target.username;
    const discordChanged = discordId !== (target.discordId || '');
    const passwordChanged = newPassword !== '';
    const resetChanged = requireReset && target.passwordChanged === true;

    // Usernames are only validated when they change (older logins such as "me" predate the pattern).
    if (usernameChanged) {
        if (!STAFF_USERNAME_RE.test(username)) return staffBack(res, { err: 'Username must be 3-24 characters: letters, numbers, dot, dash or underscore.' });
        if (accounts.some(u => u.id !== target.id && u.username.toLowerCase() === username.toLowerCase())) return staffBack(res, { err: 'That username is already taken.' });
    }
    let discordTag = target.discordTag || null;
    if (discordChanged) {
        if (discordId === '') {
            discordTag = null; // blank removes the link
        } else {
            if (!DISCORD_ID_RE.test(discordId)) return staffBack(res, { err: 'Enter a valid Discord user ID (17-20 digits), or leave it blank to unlink.' });
            if (accounts.some(u => u.id !== target.id && u.discordId === discordId)) return staffBack(res, { err: 'That Discord user already has a login.' });
            let discordUser;
            try { discordUser = await client.users.fetch(discordId); }
            catch { return staffBack(res, { err: "Couldn't find a Discord user with that ID." }); }
            if (discordUser.bot) return staffBack(res, { err: 'Bots can\'t be given a staff login.' });
            discordTag = discordUser.tag || discordUser.username;
        }
    }
    if (passwordChanged && !/^\d{6}$/.test(newPassword)) return staffBack(res, { err: 'Password must be exactly 6 numbers.' });

    if (!usernameChanged && !discordChanged && !passwordChanged && !resetChanged) {
        return staffBack(res, { msg: `No changes made to "${target.username}"` });
    }

    const KEYS = ['username', 'password', 'passwordChanged', 'discordId', 'discordTag', 'sessionEpoch'];
    const before = Object.fromEntries(KEYS.map(k => [k, target[k]]));
    const oldUsername = target.username;
    if (usernameChanged) target.username = username;
    if (discordChanged) { target.discordId = discordId || undefined; target.discordTag = discordTag || undefined; }
    if (passwordChanged) {
        target.password = await hashPassword(newPassword);
        target.sessionEpoch = (target.sessionEpoch || 0) + 1; // signs out the old sessions of that login
    }
    if (requireReset) target.passwordChanged = false; // they must pick their own password at next login
    try { await db.save(); }
    catch (err) {
        KEYS.forEach(k => { target[k] = before[k]; });
        console.error('❌ [staff edit] Failed to save:', err.message);
        return staffBack(res, { err: 'Could not save the changes. Please try again.' });
    }
    // Editing your own login must not sign you out.
    if (target.id === actor.id && passwordChanged) req.session.staffEpoch = target.sessionEpoch;

    const changes = [];
    if (usernameChanged) changes.push(`username → ${username}`);
    if (discordChanged) changes.push(discordId ? 'Discord ID updated' : 'Discord ID unlinked');
    if (passwordChanged) changes.push('password changed');
    if (requireReset) changes.push('must reset password at next login');

    // DM the login's owner (not when someone edits their own login).
    let dmOk = null;
    if (target.id !== actor.id && target.discordId) {
        const fields = [];
        if (usernameChanged) fields.push({ name: 'New username', value: `\`${username}\``, inline: true });
        if (passwordChanged) fields.push({ name: 'New password', value: `||${newPassword}||`, inline: true });
        if (requireReset) fields.push({ name: 'Next login', value: 'You\'ll be asked to choose your own 6-digit password.' });
        if (discordChanged) fields.push({ name: 'Discord link', value: 'This staff login is now linked to your Discord account.' });
        dmOk = await dmStaffMember(target.discordId, {
            embeds: [new EmbedBuilder()
                .setColor(0xFEE75C)
                .setTitle('🛡️ Your staff login was updated')
                .setDescription(`Your **${RANK_LABEL[target.rank]}** login for the **${client?.user?.username || 'bot'}** dashboard was changed.`)
                .addFields(fields.length ? fields : [{ name: 'Changes', value: changes.join('\n') }])
                .addFields({ name: 'Login page', value: `${PUBLIC_BASE_URL}/auth/admin` })
                .setFooter({ text: `Updated by ${req.session.user.username}` })
                .setTimestamp()],
            allowedMentions: { parse: [] }
        });
    }
    if (discordChanged && discordId) { target.staffIdDmAt = null; dmPendingStaffIds().catch(() => {}); } // newly linked: send the Staff ID
    if (passwordChanged && target.id !== actor.id) {
        // Shown once, kept out of the URL, in case the DM couldn't be delivered.
        req.session.staffFlash = { title: `Password changed for ${target.discordTag || target.username}`, username: target.username, password: newPassword, dmOk: dmOk === true, noDm: dmOk === null };
    }
    console.log(`🛡️ [staff] ${req.session.user.username} edited login "${oldUsername}" (${changes.join(', ')}); DM ${dmOk === null ? 'n/a' : dmOk ? 'sent' : 'FAILED'}.`);
    return staffBack(res, { msg: `Updated "${target.username}": ${changes.join(', ')}${dmOk === true ? ' · DM sent' : dmOk === false ? ' · could not DM them' : ''}` });
});

// Reveal (owners only): shows one full Staff ID once (flash), and logs who looked. Staff ID is part of the recovery chain.
app.post('/settings/staff/reveal-id', async (req, res) => {
    const actor = currentStaff(req);
    if (!actor || actor.rank !== 'owner' || !isOwnerRank(req.session.user)) return res.status(403).send("Forbidden");
    const target = getAdminUsers().find(u => u.id === String(req.body.id || ''));
    if (!target) return staffBack(res, { err: 'That login no longer exists.' });
    const plain = staffIdTools.reveal(target);
    const who = req.session.user.username;
    require('./features/util').recordEvent(db, 'security', `${who} revealed Staff ID for ${target.username}`);
    console.log(`🪪 [staff] ${who} revealed the Staff ID of "${target.username}".`);
    await safeSave();
    if (!plain) return staffBack(res, { err: `Staff ID for "${target.username}" can't be decrypted. Press New Staff ID.` });
    req.session.staffFlash = { title: `Staff ID for ${target.discordTag || target.username} (reveal logged)`, username: target.username, staffId: plain, dmOk: true, revealOnly: true };
    return staffBack(res, { msg: `Staff ID revealed for "${target.username}"` });
});

// Regenerate password (Bot Owner's login only): sets a new random 6-digit password on ANY login, including other
// owners, forces a reset at next login, and DMs the user their username + new password. Nobody sees it on screen.
app.post('/settings/staff/regenerate-password', async (req, res) => {
    if (!isBotOwnerLogin(req)) return res.status(403).send("Forbidden");
    const target = getAdminUsers().find(u => u.id === String(req.body.id || ''));
    if (!target) return staffBack(res, { err: 'That login no longer exists.' });
    const who = req.session.user.username;
    const tempPassword = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    target.password = await hashPassword(tempPassword);
    target.passwordChanged = false;
    target.sessionEpoch = (target.sessionEpoch || 0) + 1; // end any session already open on this login
    require('./features/util').recordEvent(db, 'security', `${who} regenerated the password for ${target.username}`);
    try { await db.save(); }
    catch (err) { console.error('❌ [staff password regen] Failed to save:', err.message); return staffBack(res, { err: 'Could not save the new password. Please try again.' }); }

    let dmOk = false;
    if (target.discordId) {
        dmOk = await dmStaffMember(target.discordId, {
            embeds: [new EmbedBuilder()
                .setColor(0xFEE75C)
                .setTitle('🔑 Your dashboard password was reset')
                .setDescription(`An owner (**${who}**) regenerated the password for your **${RANK_LABEL[target.rank] || target.rank}** login. Your old password no longer works.`)
                .addFields(
                    { name: 'Login page', value: `${PUBLIC_BASE_URL}/auth/admin` },
                    { name: 'Username', value: `\`${target.username}\``, inline: true },
                    { name: 'Temporary password', value: `||${tempPassword}||`, inline: true },
                    { name: 'Next login', value: 'You\'ll be asked to choose your own new password.' }
                )
                .setFooter({ text: `Regenerated by ${who}` })
                .setTimestamp()],
            allowedMentions: { parse: [] }
        }).catch(() => false);
    }
    console.log(`🔑 [staff] ${who} regenerated the password for "${target.username}"; DM ${dmOk ? 'sent' : 'FAILED'}.`);
    return staffBack(res, { msg: `Password regenerated for "${target.username}"${dmOk ? ' and DM sent' : target.discordId ? ' (DM failed - no Discord ID to retry, tell them directly)' : ' (no Discord ID saved - tell them directly)'}.` });
});

// Reissue ALL (Bot Owner's login only): wipes every login's Staff ID (old ones stop working at once), issues new ones and DMs each
// person their own. Nothing is shown on screen, so the acting owner never sees anyone else's new ID.
let _reissueAllRunning = false;
app.post('/settings/staff/reissue-all-ids', async (req, res) => {
    if (!isBotOwnerLogin(req)) return res.status(403).send("Forbidden"); // Bot Owner's login only
    if (_reissueAllRunning) return staffBack(res, { err: 'A bulk Staff ID reissue is already running.' });
    _reissueAllRunning = true;
    try {
        const accounts = getAdminUsers();
        const who = req.session.user.username;
        const fresh = accounts.map(u => ({ u, plain: staffIdTools.issue(u, accounts, `${who} (bulk reissue)`) }));
        try { await db.save(); }
        catch (err) { console.error('❌ [staff id bulk reissue] Failed to save:', err.message); return staffBack(res, { err: 'Could not save the new Staff IDs. Please try again.' }); }
        require('./features/util').recordEvent(db, 'security', `${who} reissued ALL Staff IDs (${fresh.length} logins)`);
        let sent = 0, noDm = 0, failed = 0;
        for (const { u, plain } of fresh) {
            if (!u.discordId) { noDm++; continue; }
            const ok = await sendStaffIdDm(u, plain, true, `An owner (${who}) reissued every Staff ID. Your old one no longer works.`).catch(() => false);
            if (ok) { u.staffIdDmAt = Date.now(); sent++; } else failed++;
            await new Promise(r => setTimeout(r, 400));
        }
        await safeSave();
        console.log(`🪪 [staff] ${who} reissued ALL Staff IDs: ${sent} DMed, ${failed} DM failed (retried automatically), ${noDm} without Discord.`);
        if (failed) dmPendingStaffIds().catch(() => {});
        return staffBack(res, { msg: `Reissued ${fresh.length} Staff IDs. DMed ${sent}${failed ? `, ${failed} DM(s) failed (retrying automatically)` : ''}${noDm ? `, ${noDm} have no Discord linked` : ''}.` });
    } finally { _reissueAllRunning = false; }
});

// Edit the version number of one login's Staff ID (Bot Owner's login only). Logged; the ID itself is untouched.
app.post('/settings/staff/set-id-version', async (req, res) => {
    if (!isBotOwnerLogin(req)) return res.status(403).send("Forbidden");
    const target = getAdminUsers().find(u => u.id === String(req.body.id || ''));
    if (!target || !target.staffIdHash) return staffBack(res, { err: 'That login has no Staff ID.' });
    const v = Number(req.body.version);
    if (!Number.isInteger(v) || v < 1 || v > 9999) return staffBack(res, { err: 'Version must be a whole number from 1 to 9999.' });
    const old = Number(target.staffIdVersion) || 1;
    target.staffIdVersion = v;
    const who = req.session.user.username;
    require('./features/util').recordEvent(db, 'security', `${who} changed Staff ID version for ${target.username}: ${old} -> ${v}`);
    console.log(`🪪 [staff] ${who} set the Staff ID version of "${target.username}" ${old} -> ${v}.`);
    try { await db.save(); } catch (err) { return staffBack(res, { err: 'Could not save. Please try again.' }); }
    return staffBack(res, { msg: `Staff ID version for "${target.username}" is now ${v}.` });
});

// Reissue (owners only): replaces a Staff ID with a new one (use it when an ID leaked, or when an old hash-only ID can't be read).
// The old ID stops working immediately. It is DM'd to the login's Discord account and shown once to the owner.
app.post('/settings/staff/reissue-id', async (req, res) => {
    const actor = currentStaff(req);
    if (!actor || actor.rank !== 'owner' || !isOwnerRank(req.session.user)) return res.status(403).send("Forbidden");
    const accounts = getAdminUsers();
    const target = accounts.find(u => u.id === String(req.body.id || ''));
    if (!target) return staffBack(res, { err: 'That login no longer exists.' });
    if (!canEditStaff(actor, target)) return staffBack(res, { err: "You don't have permission to reissue that login's Staff ID." });
    const plain = staffIdTools.issue(target, accounts, `${req.session.user.username} (owner)`);
    try { await db.save(); }
    catch (err) { console.error('❌ [staff id reissue] Failed to save:', err.message); return staffBack(res, { err: 'Could not save the new Staff ID. Please try again.' }); }
    let dmOk = null;
    if (target.discordId) {
        dmOk = await sendStaffIdDm(target, plain, true);
        if (dmOk) { target.staffIdDmAt = Date.now(); await safeSave(); }
    }
    req.session.staffFlash = { title: `New Staff ID for ${target.discordTag || target.username}`, username: target.username, staffId: plain, dmOk: dmOk === true, noDm: dmOk === null };
    console.log(`🪪 [staff] ${req.session.user.username} reissued the Staff ID of \"${target.username}\"; DM ${dmOk === null ? 'n/a' : dmOk ? 'sent' : 'FAILED'}.`);
    return staffBack(res, { msg: `New Staff ID issued for "${target.username}"${dmOk === true ? ' and DM sent' : ''}` });
});

app.post('/settings/staff/revoke', async (req, res) => {
    const actor = currentStaff(req);
    if (!actor || !isAdminRank(req.session.user)) return res.status(403).send("Forbidden");
    const accounts = getAdminUsers();
    const index = accounts.findIndex(u => u.id === String(req.body.id || ''));
    if (index === -1) return staffBack(res, { err: 'That login no longer exists.' });
    const account = accounts[index];
    if (account.id === actor.id) return staffBack(res, { err: "You can't revoke your own login." });
    if (isBotOwnerAccount(account)) return staffBack(res, { err: "The Bot Owner's login can't be revoked." });
    if (!canRevokeStaff(actor, account)) return staffBack(res, { err: account.rank === 'owner' ? 'Only the Bot Owner can revoke an owner login.' : 'You can only revoke logins ranked below yours (owners only).' });

    accounts.splice(index, 1);
    try { await db.save(); }
    catch (err) {
        accounts.splice(index, 0, account);
        console.error('❌ [staff revoke] Failed to save:', err.message);
        return staffBack(res, { err: 'Could not save the change. Please try again.' });
    }

    const username = account.username;
    let dmOk = null;
    if (account.discordId) {
        dmOk = await dmStaffMember(account.discordId, {
            embeds: [new EmbedBuilder()
                .setColor(0xED4245)
                .setTitle('🛡️ Your staff access was revoked')
                .setDescription(`Your staff login for the **${client?.user?.username || 'bot'}** dashboard has been removed. You can no longer sign in with it.`)
                .setFooter({ text: `Revoked by ${req.session.user.username}` })
                .setTimestamp()],
            allowedMentions: { parse: [] }
        });
    }
    console.log(`🛡️ [staff] ${req.session.user.username} revoked ${account.rank} login "${username}"; DM ${dmOk === null ? 'n/a (no Discord ID)' : dmOk ? 'sent' : 'FAILED'}.`);
    return staffBack(res, { msg: `Revoked "${username}"${dmOk === true ? ' and DM sent' : dmOk === false ? ' (could not DM them)' : ''}` });
});


// --- BOT STARTUP ---
// This section will be registered after the Discord client is initialized.

// Bind the web dashboard, but never let a port-binding failure take the
// whole process down. If listen() fails, we log it and keep going — the
// Discord bot startup below is fully independent of this succeeding.
const server = app.listen(PORT, '0.0.0.0', () => console.log(`🌐 Engine Online on Port ${PORT}`));
server.on('error', (err) => {
    console.error(`❌ Web dashboard failed to bind port ${PORT}: ${err.message}. Continuing with bot-only mode.`);
});

// Slash-command registration happens here, in the background, right away.
// It no longer needs to run (and potentially hang) as a separate blocking
// step before this file even starts — see deployCommandsSafe() above.
deployCommandsSafe();

// --- DISCORD IMPORTS ---
// Voice playback itself (@discordjs/voice, opusscript, libsodium-wrappers) is
// no longer a dependency of this process — audio now runs through Lavalink,
// which streams directly to Discord's voice servers. See commands/music/.
const {
    Client,
    GatewayIntentBits,
    PermissionFlagsBits,
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    Partials,
    ActivityType,
    MessageFlags,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    ChannelType,
    Options
} = require('discord.js');

dayjs.extend(relativeTime);

function formatDuration(sec) {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m}:${s.toString().padStart(2, "0")}`;
}


client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildMembers,
        GatewayIntentBits.GuildInvites,
        GatewayIntentBits.GuildVoiceStates,
        GatewayIntentBits.DirectMessages,
        GatewayIntentBits.GuildMessageReactions,
        GatewayIntentBits.GuildModeration // needed for guildBanAdd/guildBanRemove (ban-evasion tracking, analytics)
    ],
    // discord.js only keeps the newest 200 messages per channel by default and silently evicts the rest,
    // so the startup sync's "cache every fetched message" never actually held on to the history.
    // Default here is unlimited. Set MESSAGE_CACHE_LIMIT (per channel) to cap it if memory gets tight.
    makeCache: Options.cacheWithLimits({
        ...Options.DefaultMakeCacheSettings,
        MessageManager: Number.isFinite(Number(process.env.MESSAGE_CACHE_LIMIT)) && Number(process.env.MESSAGE_CACHE_LIMIT) > 0
            ? Number(process.env.MESSAGE_CACHE_LIMIT)
            : 200 // was Infinity: unbounded caching OOM-crashed the 512MB Render free tier
    }),
    // User/GuildMember partials matter for messageReactionRemove: Discord doesn't send the member
    // with it, so without these the event is silently dropped when the reactor isn't cached
    // (e.g. after a bot restart) and a mod un-reacting ⚠️ would never remove the warn.
    partials: [Partials.Message, Partials.Channel, Partials.Reaction, Partials.User, Partials.GuildMember]
});

// --- LAVALINK (music audio backend) ---
// Voice-state/voice-server updates from Discord have to reach the Lavalink
// client so it can complete the voice handshake; lavalink-client does this by
// reading them straight off the raw gateway stream.
client.lavalink = getLavalink(client);
client.on('raw', (d) => client.lavalink.sendRawData(d));

// --- GATEWAY DIAGNOSTICS ---
// Temporary verbose logging to trace exactly where login() is stalling.
// Safe to remove/comment out once the hang is diagnosed.
client.on('debug', (info) => {
    const t = String(info);
    if (t.includes('Provided token') || t.includes('Heartbeat acknowledged')) return; // token prefix + noise
    console.log('🔧 [gateway debug]', t);
});
client.on('warn', (info) => console.warn('⚠️ [gateway warn]', info));
client.on('error', (err) => console.error('❌ [client error]', err));
client.on('shardError', (err, shardId) => console.error(`❌ [shard ${shardId} error]`, err));
client.on('shardDisconnect', (event, shardId) => console.log(`🔌 [shard ${shardId} disconnected]`, event?.code, event?.reason));
client.on('shardReconnecting', (shardId) => console.log(`🔄 [shard ${shardId} reconnecting]`));
client.on('shardResume', (shardId, replayed) => console.log(`▶️ [shard ${shardId} resumed]`, replayed));
client.on('invalidated', () => console.error('❌ [session invalidated] Discord invalidated this session — token or intents likely rejected.'));

client.once('clientReady', async () => {
    console.log(`✅ Logged in as ${client.user.tag}`);
    // Give every existing staff login its Staff ID by DM (waits for the saved database to finish loading first).
    setTimeout(() => dmPendingStaffIds().catch(() => {}), 30000);

    try {
        await client.lavalink.init({ id: client.user.id, username: client.user.username });
        console.log("🎧 Lavalink manager initialized.");
    } catch (err) {
        console.error("❌ Lavalink init failed:", err.message);
    }

    // Fallback only: the initial load IIFE further down already pulls bot_db from Redis. Re-reading it
    // here when that already succeeded overwrote db.stats with the stale copy from Redis moments after
    // the startup stats sync zeroed it, so the zeros never stuck. Only run it if the first load failed.
    if (redis && !dbInitialLoadDone) {
        try {
            const remoteData = await redis.get('bot_db');
            if (remoteData) {
                Object.assign(db, remoteData);
                if (!db.bannedWords) db.bannedWords = [];
                if (!db.spamOffences) db.spamOffences = {};
            }
        } catch (err) { console.error("❌ Redis sync failed:", err.message); }
    }
});

let startupSyncRunning = false; // true while the startup stats scan is in flight (see SIGTERM handler)
let dbInitialLoadDone = false; // set once the initial Redis load (below) has succeeded
const spamTracker = new Map(); // userId -> array of recent message timestamps (ms), in-memory only
let unsavedMessages = 0;
let isTrial = false;

// --- DATABASE STARTS BELOW ---
let db = {
    offences: {},
    staffStrikes: {},
    notes: {},
    ignoredChannels: [],
    cases: [],
    modLogChannel: null,
    chatLogChannel: null,
    loaChannel: null,
    disabledCommands: [],
    afk: {},
    loa: {},
    suggestions: {},
    modRoles: [],
    reminders: [],
    stats: {},
    aiEnabled: true,
    musicEnabled: true,
    modmailEnabled: true,
    automodEnabled: true,
    welcomeEnabled: true,
    remindersEnabled: true,
    moderationEnabled: true,
    utilitiesEnabled: true,
    funEnabled: true,
    quizEnabled: true,
    staffToolsEnabled: true,
    tempChannelsEnabled: true,
    customQuizzes: {},
    dmThreads: {},
    bannedWords: [],
    spamOffences: {}, // userId -> { count, lastOffenseAt } for repeat-offender escalation; resets after 30 days of no spam mutes
    tempChannels: {}, // channelId -> { ownerId, guildId, type, pairId, allowed, createdAt }
    tempChannelBlocked: [], // userIds blocked from creating/joining temp channels
    trainingQuiz: { assignments: {}, results: [] }, // staff quizzes: who is assigned what + graded results (features/training.js)
    accessBlocks: {}, // userId -> { bot, modmail, reason, by, at }; managed in Settings -> Access control (features/access.js)
    tempChannelMessageId: null, // message ID of the standing "Create Temp Channel" embed

    // The save function is now a method INSIDE the db object
    async save() {
        try {
            // Check if redis is defined in the global scope
            if (typeof redis !== 'undefined') {
                // Destructure 'save' to prevent trying to save the function itself to Redis
                const { save, ...dataToSave } = this;
                await redis.set('bot_db', dataToSave);
                console.log("💾 Database synced to Upstash.");
            } else {
                // Fallback to local file if Redis isn't connected
                fs.writeFileSync('./database.json', JSON.stringify(this, null, 4));
                console.log("💾 Database synced to local file.");
            }
        } catch (err) {
            console.error("❌ Failed to save database:", err.message);
        }
    }
};

// Pristine copy of the defaults above (JSON-safe, so the save() method is dropped).
// reloadDatabase() uses it so keys missing from the loaded data fall back to defaults.
const DB_DEFAULTS = JSON.parse(JSON.stringify(db));

// --- INITIAL LOAD FROM REDIS ---
(async () => {
    try {
        if (redis) {
            console.log("⏳ Loading database from Upstash...");
            const remoteData = await redis.get('bot_db');
            dbInitialLoadDone = true;

            if (remoteData) {
                // Merge Redis data into the real db object (defaults act as fallback for new keys)
                // Object.assign only overwrites keys present in remoteData, so new fields
                // added to the db defaults above are preserved when not yet in Redis.
                Object.assign(db, remoteData);
                if (!db.dmThreads) db.dmThreads = {};
                if (!db.bannedWords) db.bannedWords = [];
                if (!db.spamOffences) db.spamOffences = {};
                if (db.bannedWords.length === 0) {
                    db.bannedWords = [...defaultBannedWords];
                    console.log(`🌱 Seeded ${defaultBannedWords.length} default banned words (list was empty).`);
                    await db.save();
                }
                console.log("✅ Database successfully loaded from Upstash.");
            } else {
                db.bannedWords = [...defaultBannedWords];
                console.log(`ℹ️ No existing database found in Redis; starting with defaults (seeded ${defaultBannedWords.length} banned words).`);
            }
        } else {
            console.warn("⚠️ Redis not configured! Running with memory-only storage.");
        }
    } catch (e) {
        console.error("❌ Redis Load Error:", e.message);
    }
    // Always point global.db at the live db object so all mutations are shared
    global.db = db;
})();

// --- LIVE DATABASE RELOAD ---
// Re-reads the database from Redis or ./database.json and swaps it into the
// EXISTING `db` object in place. Everything that captured a reference to db
// (features.init, command handlers, the dashboard) keeps working because the
// object itself is never replaced. Reads and validates first, so a bad source
// leaves the running db untouched.
// source: 'auto' (Redis if configured, else the local file) | 'redis' | 'file'
// uploaded: optional already-parsed object (e.g. from an uploaded .txt/.json file);
// when given it is used instead of any source and is saved to the persistent store.
let dbReloading = false;
async function reloadDatabase(source = 'auto', uploaded = null) {
    if (dbReloading) throw new Error('A reload is already in progress.');
    dbReloading = true;
    try {
        const useRedis = !uploaded && (source === 'redis' || (source === 'auto' && !!redis));
        if (useRedis && !redis) throw new Error('Redis is not configured (UPSTASH_REDIS_REST_URL / TOKEN missing).');

        // 1. Read the source.
        let loaded;
        if (uploaded) {
            loaded = uploaded;
        } else if (useRedis) {
            loaded = await redis.get('bot_db');
            if (typeof loaded === 'string') loaded = JSON.parse(loaded);
        } else {
            if (!fs.existsSync('./database.json')) throw new Error('database.json does not exist.');
            loaded = JSON.parse(fs.readFileSync('./database.json', 'utf8'));
        }
        const label = uploaded ? 'uploaded file' : (useRedis ? 'Redis' : 'database.json');

        // 2. Validate before touching anything live.
        if (!loaded || typeof loaded !== 'object' || Array.isArray(loaded)) {
            throw new Error(`${label} did not contain a valid database object.`);
        }
        if (Object.keys(loaded).length === 0) {
            throw new Error(`${label} is empty; refusing to replace the live database with nothing.`);
        }

        // 3. Best-effort backup of what is currently in memory.
        let backupFile = null;
        try {
            backupFile = `./database.pre-reload-${Date.now()}.json`;
            fs.writeFileSync(backupFile, JSON.stringify(db, null, 4));
        } catch (err) {
            console.warn(`⚠️ Could not write pre-reload backup: ${err.message}`);
            backupFile = null;
        }

        // 4. Drop any queued save so stale data can't be written over the reload.
        if (_saveTimeout) { clearTimeout(_saveTimeout); _saveTimeout = null; }

        // 5. Swap in place (synchronous, so nothing can interleave). Keep save().
        const fresh = { ...JSON.parse(JSON.stringify(DB_DEFAULTS)), ...loaded };
        for (const key of Object.keys(db)) { if (key !== 'save') delete db[key]; }
        Object.assign(db, fresh);
        if (!db.dmThreads) db.dmThreads = {};
        if (!db.spamOffences) db.spamOffences = {};
        if (!Array.isArray(db.bannedWords) || db.bannedWords.length === 0) db.bannedWords = [...defaultBannedWords];
        global.db = db;

        // An uploaded file only exists in memory until saved, so persist it now
        // (otherwise a restart would silently revert to the old Redis/file copy).
        let saved = null;
        if (uploaded) {
            try { await db.save(); saved = true; } catch (err) { console.error('❌ Save after upload failed:', err.message); saved = false; }
        }

        console.log(`🔄 Database reloaded from ${label} (${Object.keys(loaded).length} top-level keys).`);
        return { source: label, keys: Object.keys(loaded).length, cases: Array.isArray(db.cases) ? db.cases.length : 0, backupFile, saved };
    } finally {
        dbReloading = false;
    }
}

// --- MOD ACTION HISTORY (feeds /latest-action) ---
// Every logAction() call that names a moderator is also stored in db.modLogs (newest last, capped), because
// /latest-action reads from there. Bot/system messages with no moderator (startup, stats sync...) are skipped.
const MOD_LOG_LIMIT = 200;
function recordModLog(title, description) {
    try {
        const text = String(description || '');
        const grab = (...labels) => {
            for (const label of labels) {
                const m = text.match(new RegExp('(?:\\*\\*)?' + label + ':(?:\\*\\*)?\\s*([^\\n]+)', 'i'));
                if (m) return m[1].trim();
            }
            return null;
        };
        const moderator = grab('Moderator', 'Mod', 'Admin', 'Ended By', 'By');
        if (!moderator) return;
        const target = grab('User', 'Target', 'Recipient', 'Staff', 'ID', 'Channel') || 'N/A';
        const reason = grab('Reason', 'Message');
        if (!Array.isArray(db.modLogs)) db.modLogs = [];
        db.modLogs.push({
            action: String(title || 'Action').replace(/\s+/g, ' ').trim(),
            target,
            moderator,
            reason: reason || null,
            timestamp: Date.now()
        });
        if (db.modLogs.length > MOD_LOG_LIMIT) db.modLogs = db.modLogs.slice(-MOD_LOG_LIMIT);
        if (typeof safeSave === 'function') Promise.resolve(safeSave()).catch(() => {});
    } catch (err) {
        console.error('❌ Failed to record mod log:', err.message);
    }
}

// --- LOGGING SYSTEM ---
// Sends a DM to the affected member and posts to the mod log channel alongside the standard
// logAction embed. `evidence` is an optional attachment and is no longer used by /mod kick or /mod mute.
async function logActionWithEvidence(guild, targetUser, title, description, color, dmTitle, dmDescription, evidence) {
    recordModLog(title, description);
    // 1. DM the member with the reason and evidence
    try {
        const dmEmbed = new EmbedBuilder()
            .setTitle(dmTitle)
            .setDescription(dmDescription)
            .setColor(color)
            .setTimestamp();

        const dmPayload = { embeds: [dmEmbed] };
        if (evidence) dmPayload.files = [evidence.url];

        await targetUser.send(dmPayload);
    } catch (err) {
        console.error(`❌ Failed to DM ${targetUser.tag} for ${title}:`, err.message);
    }

    // 2. Post to the mod log channel, including the evidence attachment
    try {
        if (!db.modLogChannel) return;
        const logChannel = guild.channels.cache.get(db.modLogChannel);
        if (!logChannel) return;

        const logEmbed = new EmbedBuilder()
            .setTitle(title)
            .setDescription(description)
            .setColor(color)
            .setTimestamp();

        const logPayload = { embeds: [logEmbed] };
        if (evidence) logPayload.files = [evidence.url];

        await logChannel.send(logPayload);
    } catch (err) {
        console.error(`❌ Failed to send mod log for ${title}:`, err.message);
    }
}

function logAction(guild, title, description, color = 0x00FF00) {
    recordModLog(title, description);
    try {
        if (!db.modLogChannel) return;

        const logChannel = guild.channels.cache.get(db.modLogChannel);
        if (!logChannel) return;

        const logEmbed = new EmbedBuilder()
            .setTitle(title)
            .setDescription(description)
            .setColor(color)
            .setTimestamp();

        logChannel.send({ embeds: [logEmbed] });
    } catch (err) {
        console.error("❌ Failed to send logAction:", err.message);
    }
}

function formatMsDuration(ms) {
    const totalSeconds = Math.max(0, Math.floor(ms / 1000));
    const minutes = Math.floor(totalSeconds / 60);
    const remSeconds = totalSeconds % 60;
    const tenths = Math.floor((ms % 1000) / 100);
    return minutes > 0 ? `${minutes}m ${remSeconds}s` : `${remSeconds}.${tenths}s`;
}

// --- NICKNAME GUARD ---
// Finds nicknames that members can't realistically be @-pinged by (fancy
// unicode fonts, symbol-only names, etc.) and swaps them for a pingable
// "ModeratedNickname#1234" (same format the /nickname command already uses).
//   • Existing members: swept on every startup (see clientReady) and on demand
//     from the dashboard (/nickname-guard).
//   • New members: checked in the guildMemberAdd handler.
// Everything is off until "Enabled" is ticked on the dashboard page.
const NICK_GUARD_DEFAULTS = {
    enabled: false,
    minTypeableChars: 3,    // minimum characters that can be typed to ping them
    allowNonLatin: false,   // true = Cyrillic/CJK/Arabic/etc. letters count as typeable
    checkBannedWords: false, // also flag nicknames containing a banned word
    dmUser: true,           // DM the member when they're renamed
};
const NICK_GUARD_LOG_LIMIT = 50;
let _nickSweepRunning = false;

function getNickGuardConfig() {
    return { ...NICK_GUARD_DEFAULTS, ...(db.nicknameGuard || {}) };
}

function isTypeableChar(ch, allowNonLatin) {
    if (/[A-Za-z0-9]/.test(ch)) return true;
    if (!allowNonLatin) return false;
    // Letters/numbers from other scripts count, but "fancy font" lookalikes
    // (math alphanumerics, fullwidth forms, letterlike symbols) never do.
    const cp = ch.codePointAt(0);
    const fancy = (cp >= 0x1D400 && cp <= 0x1D7FF) || (cp >= 0xFF00 && cp <= 0xFFEF) || (cp >= 0x2100 && cp <= 0x214F);
    return !fancy && /[\p{L}\p{N}]/u.test(ch);
}

// Returns a human-readable violation reason, or null if the name is fine.
function evaluateNickname(name, cfg = getNickGuardConfig()) {
    // NFD + strip combining marks so "José" counts as 4 typeable chars while
    // zalgo / stacked accents don't inflate the count.
    const stripped = String(name || '').normalize('NFD').replace(/\p{M}/gu, '');
    let typeable = 0;
    for (const ch of stripped) if (isTypeableChar(ch, cfg.allowNonLatin)) typeable++;

    if (typeable < cfg.minTypeableChars) {
        return `Unpingable (${typeable} typeable character${typeable === 1 ? '' : 's'}, needs ${cfg.minTypeableChars}+)`;
    }
    if (cfg.checkBannedWords && db.bannedWords?.length) {
        const hit = db.bannedWords.find((w) =>
            new RegExp(`\\b${String(w).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(stripped)
        );
        if (hit) return `Contains banned word (${hit})`;
    }
    return null;
}

function moderatedNickname(member) {
    return `ModeratedNickname#${member.id.slice(-4)}`;
}

function recordNickGuardLog(entry) {
    if (!Array.isArray(db.nicknameGuardLog)) db.nicknameGuardLog = [];
    db.nicknameGuardLog.unshift(entry);
    if (db.nicknameGuardLog.length > NICK_GUARD_LOG_LIMIT) db.nicknameGuardLog.length = NICK_GUARD_LOG_LIMIT;
}

// Renames one member. Throws if Discord rejects the change.
async function applyNicknameFix(member, reason, cfg, source) {
    const before = member.displayName;
    const after = moderatedNickname(member);
    await member.setNickname(after, `Nickname Guard: ${reason}`.slice(0, 512));

    recordNickGuardLog({ ts: Date.now(), userId: member.id, tag: member.user.tag, before, after, reason, source });

    if (cfg.dmUser) {
        const dm = new EmbedBuilder()
            .setTitle('🛡️ Nickname Moderated')
            .setDescription(`Your nickname in **${member.guild.name}** was changed because it can't be pinged. You're welcome to set a new one that people can type out.`)
            .addFields(
                { name: 'New Nickname', value: `\`${after}\``, inline: true },
                { name: 'Reason', value: reason, inline: true }
            )
            .setColor(0xFF0000)
            .setTimestamp();
        await member.send({ embeds: [dm] }).catch(() => { /* DMs closed */ });
    }
    return { before, after };
}

// Scans every member. apply=false is a read-only preview.
async function runNicknameSweep(guild, { apply = true, source = 'startup' } = {}) {
    if (!guild || _nickSweepRunning) return null;
    _nickSweepRunning = true;

    const cfg = getNickGuardConfig();
    const result = {
        source, apply, status: 'running', startedAt: Date.now(), finishedAt: null,
        scanned: 0, flagged: [], renamed: 0, unmanageable: 0, failed: 0, error: null,
    };
    global.nickGuardLastScan = result;

    try {
        const members = await getCachedMembers(guild, { force: true });

        for (const member of members.values()) {
            if (member.user.bot) continue;
            result.scanned++;
            const reason = evaluateNickname(member.displayName, cfg);
            if (!reason) continue;
            result.flagged.push({
                id: member.id, tag: member.user.tag, name: member.displayName, reason,
                outcome: apply ? 'pending' : 'would rename',
            });
        }

        if (apply) {
            for (const entry of result.flagged) {
                const member = members.get(entry.id);
                if (!member || !member.manageable) {
                    entry.outcome = "skipped (can't manage)";
                    result.unmanageable++;
                    continue;
                }
                try {
                    await applyNicknameFix(member, entry.reason, cfg, source);
                    entry.outcome = 'renamed';
                    result.renamed++;
                } catch (err) {
                    entry.outcome = `failed: ${err.message}`;
                    result.failed++;
                }
                await new Promise((r) => setTimeout(r, 750)); // stay well under the nickname rate limit
            }
            if (result.flagged.length) {
                logAction(
                    guild,
                    `🛡️ Nickname Guard | ${source === 'startup' ? 'Startup' : 'Manual'} Sweep`,
                    `Scanned **${result.scanned}** members.\nRenamed: **${result.renamed}**\nCouldn't manage: **${result.unmanageable}**\nFailed: **${result.failed}**`,
                    0xFF9900
                );
            }
            await safeSave();
        }
        result.status = 'done';
        console.log(`🏷️ Nickname Guard (${source}${apply ? '' : ', preview'}): scanned ${result.scanned}, flagged ${result.flagged.length}, renamed ${result.renamed}.`);
    } catch (err) {
        result.status = 'error';
        result.error = err.message;
        console.error('❌ Nickname Guard sweep failed:', err.message);
    } finally {
        result.finishedAt = Date.now();
        _nickSweepRunning = false;
    }
    return result;
}

// --- VERIFY CHANNEL EMBED ---
// Posts (or refreshes) a standing embed + Link button in VERIFY_CHANNEL that
// points members at the /verify website page. A Link-style button just opens
// the URL directly — no interaction/customId handling needed on the bot's side.
// The message ID is cached in db.verifyMessageId so restarts edit the existing
// message in place instead of spamming a new one into the channel every time.
async function ensureVerifyEmbed(guild) {
    const channelId = process.env.VERIFY_CHANNEL;
    if (!channelId) return; // Not configured — nothing to do.

    const channel = guild.channels.cache.get(channelId);
    if (!channel || !channel.isTextBased()) {
        console.error(`❌ VERIFY_CHANNEL (${channelId}) not found in this guild or isn't a text channel.`);
        return;
    }

    const verifyUrl = process.env.VERIFY_URL;
    if (!verifyUrl) {
        console.error('❌ VERIFY_URL is not set — cannot build the verify button link. Set it to e.g. https://yourdomain.com/verify');
        return;
    }

    const embed = new EmbedBuilder()
        .setTitle('✅ Verify to Unlock the Server')
        .setDescription(
            `Welcome to **${guild.name}**!\n\n` +
            `To gain access to the rest of the server, click the button below, log in with Discord, ` +
            `complete the CAPTCHA, and agree to the rules. You'll be verified in seconds.`
        )
        .setColor(0x5865F2)
        .setFooter({ text: 'This only takes a few seconds.' });

    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setLabel('✅ Verify Now')
            .setStyle(ButtonStyle.Link)
            .setURL(verifyUrl)
    );

    if (db.verifyMessageId) {
        const existing = await channel.messages.fetch(db.verifyMessageId).catch(() => null);
        if (existing) {
            await existing.edit({ embeds: [embed], components: [row] }).catch((err) => {
                console.error(`❌ Failed to refresh existing verify embed: ${err.message}`);
            });
            return;
        }
        // Message we were tracking is gone (deleted, channel purged, etc.) — fall through and repost.
    }

    const sent = await channel.send({ embeds: [embed], components: [row] }).catch((err) => {
        console.error(`❌ Failed to post verify embed: ${err.message}`);
        return null;
    });
    if (sent) {
        db.verifyMessageId = sent.id;
        await db.save().catch((err) => console.error('❌ Failed to save verifyMessageId:', err.message));
    }
}

// --- TEMP CHANNEL EMBED ---
// Posts (or refreshes) a standing embed + button in TEMP_CHANNEL_MESSAGE that
// lets members spin up their own temporary voice/text channel under
// TEMP_CHANNEL_CAT. Clicking the button opens a modal (Voice/Text + who's
// allowed) handled further down in interactionCreate. Mirrors
// ensureVerifyEmbed's "cache the message ID, edit in place" pattern so
// restarts don't repost the embed every time.
async function ensureTempChannelEmbed(guild) {
    const channelId = process.env.TEMP_CHANNEL_MESSAGE;
    if (!channelId) return; // Not configured — nothing to do.
    if (db.tempChannelsEnabled === false) return; // Module disabled from the dashboard.

    const channel = guild.channels.cache.get(channelId);
    if (!channel || !channel.isTextBased()) {
        console.error(`❌ TEMP_CHANNEL_MESSAGE (${channelId}) not found in this guild or isn't a text channel.`);
        return;
    }

    if (!process.env.TEMP_CHANNEL_CAT) {
        console.error('❌ TEMP_CHANNEL_CAT is not set — temp channels have nowhere to be created. Set it to a category ID.');
    }

    const embed = new EmbedBuilder()
        .setTitle('🎛️ Create a Temporary Channel')
        .setDescription(
            `Click the button below to spin up your own temporary voice or text channel.\n\n` +
            `You'll pick the type and who's allowed in, and it'll be created right away. ` +
            `Manage it anytime with \`/channel\`.`
        )
        .setColor(0x5865F2)
        .setFooter({ text: 'Channels are created under the temp channel category.' });

    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId('tempchannel_open_modal')
            .setLabel('➕ Create Temp Channel')
            .setStyle(ButtonStyle.Primary)
    );

    if (db.tempChannelMessageId) {
        const existing = await channel.messages.fetch(db.tempChannelMessageId).catch(() => null);
        if (existing) {
            await existing.edit({ embeds: [embed], components: [row] }).catch((err) => {
                console.error(`❌ Failed to refresh existing temp channel embed: ${err.message}`);
            });
            return;
        }
        // Message we were tracking is gone — fall through and repost.
    }

    const sent = await channel.send({ embeds: [embed], components: [row] }).catch((err) => {
        console.error(`❌ Failed to post temp channel embed: ${err.message}`);
        return null;
    });
    if (sent) {
        db.tempChannelMessageId = sent.id;
        await db.save().catch((err) => console.error('❌ Failed to save tempChannelMessageId:', err.message));
    }
}

// --- STARTUP STATS SYNC ---
// A standalone, non-interactive counterpart to /syncstats that runs automatically
// once on boot. Deliberately does NOT run the security audit/kick logic from the
// slash command (that should always be an explicit admin action, never automatic),
// and doesn't use the button-based checkpoint pause from /syncstats (there's no
// user to click it on startup) — it just runs straight through and posts progress
// to the mod log every PROGRESS_PERCENT_STEP% instead.
const MIN_RESYNC_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000; // 1 week — the automatic sync only runs
// if the last one finished at least this long ago (so restarts/crash-loops don't trigger rescans).
// Adjust or remove this guard (and the db.lastStatsSyncAt check below) to change that behavior.
const formatLongDuration = (ms) => {
    const totalMin = Math.max(0, Math.ceil(ms / 60000));
    const d = Math.floor(totalMin / 1440), h = Math.floor((totalMin % 1440) / 60), m = totalMin % 60;
    return [d && `${d}d`, h && `${h}h`, (m || (!d && !h)) && `${m}m`].filter(Boolean).join(' ');
};

async function runStartupStatsSync(guild) {
    if (!guild) return;

    if (db.lastStatsSyncAt && (Date.now() - db.lastStatsSyncAt) < MIN_RESYNC_INTERVAL_MS) {
        const waitLeft = formatLongDuration(MIN_RESYNC_INTERVAL_MS - (Date.now() - db.lastStatsSyncAt));
        console.log(`📊 Startup sync: skipped — last full sync was under ${formatLongDuration(MIN_RESYNC_INTERVAL_MS)} ago (next eligible in ~${waitLeft}).`);
        logAction(
            guild,
            '📊 Startup Stats Sync Skipped',
            `The last full sync finished less than ${formatLongDuration(MIN_RESYNC_INTERVAL_MS)} ago, so stats were **not** reset or rescanned this boot. Next automatic sync is eligible in ~${waitLeft}. Run \`/syncstats\` to force one.`,
            0xE0AF68
        );
        return;
    }

    // Same timeout-race guard used in /syncstats — protects against any single
    // Discord/DB call hanging forever instead of erroring.
    const withTimeout = (promise, ms, label) => {
        promise.catch(() => { });
        let timer;
        const timeoutPromise = new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
        });
        return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
    };

    const startedAt = Date.now();
    console.log(`📊 Startup sync: beginning full-history stats rebuild for ${guild.name}...`);

    const excludedLogChannelIds = new Set([db.modLogChannel, db.chatLogChannel].filter(Boolean));
    const channelsToScan = guild.channels.cache.filter(c =>
        c.isTextBased() &&
        c.permissionsFor(guild.members.me).has(['ViewChannel', 'ReadMessageHistory']) &&
        !excludedLogChannelIds.has(c.id)
    );
    const totalChannelsToScan = channelsToScan.size;
    if (totalChannelsToScan === 0) {
        console.log("📊 Startup sync: no scannable channels found, skipping.");
        return;
    }

    const allMembers = await withTimeout(guild.members.fetch(), 30000, 'guild.members.fetch()').catch((err) => {
        console.error(`❌ Startup sync: couldn't fetch guild members, aborting: ${err.message}`);
        logAction(guild, '❌ Startup Stats Sync Aborted', `Couldn't fetch the guild member list (${err.message}), so stats were **not** reset or rescanned this boot.`, 0xFF0000);
        return null;
    });
    if (!allMembers) return;

    const staffIds = allMembers.filter(m =>
        m.roles.cache.has('826829037136510986') ||
        m.roles.cache.has('801828933800296478') || // Head Moderator
        m.roles.cache.has('850513944329191445') || // Head Administrator
        m.roles.cache.has('772558550555295794') ||
        m.roles.cache.has('850513087399329823') ||
        m.roles.cache.has('1511810524818440243') ||
        m.roles.cache.has('771423764511981599')
    ).map(m => m.id);

    if (!db.stats) db.stats = {};
    staffIds.forEach(id => {
        if (!db.stats[id]) db.stats[id] = { count: 0, allTime: 0 };
        db.stats[id].count = 0;
        db.stats[id].allTime = 0;
    });
    console.log(`📊 Startup sync: zeroed staff stats for ${staffIds.length} staff members (pid ${process.pid}).`);
    // Staff counts stay at 0 in db.stats for the whole scan. The scan tallies into
    // scanTotals instead, and the real values are written to db.stats once at the end.
    const scanTotals = {};
    staffIds.forEach(id => { scanTotals[id] = { count: 0, allTime: 0 }; });
    // Start of the sync: reset the analytics message counts (bot + human, human only) along with the staff stats.
    try { require('./features').modules.analytics.resetMessageCounts(); }
    catch (err) { console.error(`⚠️ Startup sync: analytics reset failed: ${err.message}`); }

    const lastMonday = new Date();
    lastMonday.setHours(0, 0, 0, 0);
    const day = lastMonday.getDay();
    const diff = (day === 0 ? 6 : day - 1);
    lastMonday.setDate(lastMonday.getDate() - diff);
    const startTimestamp = lastMonday.getTime();

    const FETCH_TIMEOUT_MS = 20000;
    const MAX_RETRIES_PER_PAGE = 3;
    const CLUSTER_SIZE = 5;
    const DB_SAVE_TIMEOUT_MS = 15000;
    const PROGRESS_PERCENT_STEP = 10;
    // Every fetched message is kept in Discord.js's message cache (no cache:false,
    // no pruning) so that edits to old messages after a restart can always resolve
    // against a cached original instead of falling back to "not in cache". The client's
    // makeCache (see the Client options) lifts discord.js's default 200-per-channel cap
    // for this to actually hold. On a server with a very large full message history
    // this can use a lot of memory — see MESSAGE_CACHE_LIMIT and the failsafe below.
    //
    // --- FAILSAFE ---
    // If a run doesn't finish cleanly two times in a row (including a hard crash
    // like an OOM, which nothing inside this function can catch), the next run
    // falls back to the original, memory-safe method: cache:false on every fetch
    // and a full channel.messages.cache.clear() after each channel. That reintroduces
    // the "message not in cache" edit-log gap this caching change was meant to
    // close, but it keeps the bot from crash-looping. db.startupSyncConsecutiveFailures
    // is incremented *before* the scan starts (so a crash mid-scan still counts)
    // and reset to 0 only once a run completes successfully below.
    const FAILSAFE_THRESHOLD = 2;
    const priorFailures = db.startupSyncConsecutiveFailures || 0;
    const useOriginalMethod = true; // ALWAYS memory-safe (cache:false + clear per channel). Caching the full history OOM-crashes small hosts.
    db.startupSyncConsecutiveFailures = priorFailures + 1;
    await withTimeout(db.save(), DB_SAVE_TIMEOUT_MS, 'db.save() startup sync failsafe marker').catch((err) => {
        console.error(`❌ Startup sync: couldn't persist failsafe marker before starting: ${err.message}`);
    });
    if (priorFailures >= FAILSAFE_THRESHOLD) {
        console.log(`⚠️ Startup sync: ${priorFailures} previous incomplete runs recorded (counter reset when this run finishes).`);
    }

    startupSyncRunning = true;
    let scannedCount = 0;
    let allTimeScannedCount = 0;
    let channelsDone = 0;
    let pagesFetchedInChannel = 0;
    let skippedChannels = [];
    // Analytics rides along on this scan (no extra API calls): every message is tallied per day / hour /
    // channel and merged into the analytics store once the sync finishes. Never allowed to break the sync.
    let analyticsHistory = null;
    try { analyticsHistory = require('./features').modules.analytics.createHistoryCollector(); }
    catch (err) { console.error(`⚠️ Startup sync: analytics collector unavailable: ${err.message}`); }
    let lastReportedPercent = 0;
    let lastHeartbeatAt = Date.now();
    const HEARTBEAT_INTERVAL_MS = 2 * 60 * 1000; // console every 5min — cheap, no Discord API cost

    // --- Time estimate ---
    // Discord can't tell us how many messages a server has without reading them, so the estimate leans on the
    // previous completed sync (its duration and message total), saved at the end of every run. Once the scan is
    // running, the time left is worked out from the live speed; on a first run (nothing saved) it falls back to
    // a rougher estimate from channels finished so far.
    const prevMessages = Number(db.lastStatsSyncMessages) || 0;
    const prevDurationMs = Number(db.lastStatsSyncDurationMs) || 0;
    let messagesScanned = 0;
    const estimateRemainingMs = () => {
        const elapsed = Date.now() - startedAt;
        if (elapsed < 20000 || messagesScanned === 0) return null; // too early to be meaningful
        if (prevMessages > 0) {
            const left = prevMessages - messagesScanned;
            if (left <= 0) return 0; // the server grew since the last sync; the end is close but unknown
            return left / (messagesScanned / elapsed);
        }
        if (channelsDone === 0) return null;
        const frac = channelsDone / totalChannelsToScan;
        return elapsed * (1 - frac) / frac;
    };
    const etaText = () => {
        const rem = estimateRemainingMs();
        if (rem === null) return null;
        if (rem === 0) return 'almost done (the server has grown since the last sync)';
        return `~${formatLongDuration(rem)} left (done around <t:${Math.floor((Date.now() + rem) / 1000)}:t>)${prevMessages > 0 ? '' : ', rough guess'}`;
    };
    const startEstimate = prevDurationMs > 0
        ? `~${formatLongDuration(prevDurationMs)} (based on the last sync, ${prevMessages.toLocaleString()} messages)`
        : 'not known yet on a first run, it will show up in the progress updates';
    console.log(`📊 Startup sync: estimated time ${startEstimate.replace(/<[^>]+>/g, '')}.`);

    logAction(
        guild,
        '📊 Startup Stats Sync Starting',
        `Rebuilding staff stats from full channel history across **${totalChannelsToScan}** channels. This can take a while on large servers — progress every ${PROGRESS_PERCENT_STEP}%, with a console heartbeat every 5 minutes so a big channel doesn't look like a hang.\n⏱️ Estimated time: ${startEstimate}.` +
        '',
        0x5865F2
    );

    for (const [id, channel] of channelsToScan) {
        let lastId = null;
        let fetching = true;
        let retriesLeft = MAX_RETRIES_PER_PAGE;
        pagesFetchedInChannel = 0;

        while (fetching) {
            try {
                const messages = await withTimeout(
                    channel.messages.fetch(useOriginalMethod
                        ? { limit: 100, before: lastId, cache: false }
                        : { limit: 100, before: lastId }),
                    FETCH_TIMEOUT_MS,
                    `Fetch in #${channel.name}`
                );
                retriesLeft = MAX_RETRIES_PER_PAGE;
                pagesFetchedInChannel++;
                if (messages.size === 0) break;
                messagesScanned += messages.size;
                for (const msg of messages.values()) {
                    analyticsHistory?.add(msg);
                    if (staffIds.includes(msg.author.id)) {
                        scanTotals[msg.author.id].allTime++;
                        allTimeScannedCount++;
                        if (msg.createdTimestamp >= startTimestamp) {
                            scanTotals[msg.author.id].count++;
                            scannedCount++;
                        }
                    }
                }
                lastId = messages.last()?.id;
                if (pagesFetchedInChannel % 20 === 0) channel.messages.cache.clear();
                if (messages.size < 100) fetching = false;
            } catch (err) {
                if (retriesLeft > 0) {
                    retriesLeft--;
                    console.error(`⚠️ Startup sync: fetch failed in #${channel.name} (${retriesLeft} retries left): ${err.message}`);
                    continue;
                }
                console.error(`❌ Startup sync: giving up on #${channel.name} after repeated failures/timeouts: ${err.message}`);
                skippedChannels.push(channel.name);
                fetching = false;
            }

            // Heartbeat: a single huge channel (very plausible on a server active since
            // 2021) can take a long time to page through before channelsDone ever
            // increments, which is the only thing driving the % progress below. Without
            // this, that looks indistinguishable from a hang. Console-only (cheap) —
            // doesn't touch the Discord API or spam the mod log.
            if (fetching && Date.now() - lastHeartbeatAt >= HEARTBEAT_INTERVAL_MS) {
                lastHeartbeatAt = Date.now();
                console.log(`💓 Startup sync heartbeat: still on #${channel.name} (channel ${channelsDone + 1}/${totalChannelsToScan}, ${pagesFetchedInChannel} pages / ~${pagesFetchedInChannel * 100} messages fetched in this channel so far). ${allTimeScannedCount} staff messages found total. 🧠 heap ${Math.round(process.memoryUsage().heapUsed/1048576)}MB / rss ${Math.round(process.memoryUsage().rss/1048576)}MB.${etaText() ? ` ETA: ${etaText().replace(/<[^>]+>/g, '').replace(/\s*\(done around \)/, '')}` : ''}`);
            }
        }

        // Only clear the cache in fallback mode (see FAILSAFE note above) — the
        // normal path keeps everything cached for the life of the process.
        if (useOriginalMethod) {
            channel.messages.cache.clear();
        }
        channelsDone++;

        if (channelsDone % CLUSTER_SIZE === 0 || channelsDone === totalChannelsToScan) {
            try {
                await withTimeout(db.save(), DB_SAVE_TIMEOUT_MS, 'db.save() startup sync cluster');
            } catch (saveErr) {
                console.error(`❌ Startup sync: cluster save failed/stalled at ${channelsDone}/${totalChannelsToScan}: ${saveErr.message}`);
            }
        }

        const percent = Math.floor((channelsDone / totalChannelsToScan) * 100);
        const currentStep = Math.floor(percent / PROGRESS_PERCENT_STEP);
        if (currentStep > lastReportedPercent || channelsDone === totalChannelsToScan) {
            lastReportedPercent = currentStep;
            logAction(
                guild,
                '📊 Startup Stats Sync Progress',
                `**${percent}%** (${channelsDone}/${totalChannelsToScan} channels) — ` +
                `**${allTimeScannedCount}** staff messages all-time / **${scannedCount}** this week so far.\n` +
                `Elapsed: ${formatMsDuration(Date.now() - startedAt)}` + (channelsDone < totalChannelsToScan && etaText() ? `\n⏱️ Estimated: ${etaText()}` : ''),
                0x5865F2
            );
        }
    }

    // Scan finished: swap the zeros for the real values. Anything a staff member sent
    // live while the scan was running is already sitting in db.stats, so it is added on top.
    staffIds.forEach(id => {
        if (!db.stats[id]) db.stats[id] = { count: 0, allTime: 0 };
        db.stats[id].count = (db.stats[id].count || 0) + scanTotals[id].count;
        db.stats[id].allTime = (db.stats[id].allTime || 0) + scanTotals[id].allTime;
    });

    db.lastStatsSyncAt = Date.now();
    db.lastStatsSyncDurationMs = Date.now() - startedAt; // baseline for the next run's time estimate
    db.lastStatsSyncMessages = messagesScanned;
    db.startupSyncConsecutiveFailures = 0; // this run completed cleanly — clear the failsafe marker
    startupSyncRunning = false;
    try {
        await withTimeout(db.save(), DB_SAVE_TIMEOUT_MS, 'db.save() startup sync final');
    } catch (saveErr) {
        console.error(`❌ Startup sync: final save failed/stalled: ${saveErr.message}`);
    }

    // Sync finished: update analytics from the history we just scanned.
    let analyticsLine = '';
    if (analyticsHistory) {
        try {
            const a = await analyticsHistory.apply(guild);
            analyticsLine = a.enabled
                ? `\n📈 Analytics updated: **${a.messages.toLocaleString()}** messages across **${a.days}** days merged into the dashboard stats.`
                : '\n📈 Analytics not updated (the Analytics feature is disabled).';
            console.log(`📈 Startup sync: analytics ${a.enabled ? `updated (${a.messages} messages / ${a.days} days)` : 'skipped (disabled)'}.`);
        } catch (err) {
            analyticsLine = '\n⚠️ Analytics update failed (see console).';
            console.error(`❌ Startup sync: analytics update failed: ${err.message}`);
        }
    }

    let summary = `✅ Done in **${formatMsDuration(Date.now() - startedAt)}**.\n` +
        `Scanned **${messagesScanned.toLocaleString()}** messages. Found **${allTimeScannedCount}** staff messages all-time, **${scannedCount}** this week.` + analyticsLine;
    if (skippedChannels.length > 0) {
        summary += `\n⚠️ Skipped ${skippedChannels.length} channel(s) after repeated failures: \`${skippedChannels.join(', ')}\``;
    }
    logAction(guild, '✅ Startup Stats Sync Complete', summary, 0x00FF00);
    console.log(`✅ Startup sync complete for ${guild.name}: ${allTimeScannedCount} all-time staff messages (took ${formatMsDuration(Date.now() - startedAt)}).`);
}

// --- DATABASE SAVING SYSTEM ---
function saveDB() {
    try {
        fs.writeFileSync('./database.json', JSON.stringify(db, null, 4));
        console.log("💾 Database successfully synced to disk.");
    } catch (err) {
        console.error("❌ CRITICAL: Failed to save database.json:", err.message);
    }
}


// --- PUNISHMENT LADDER ---
// Same role hierarchy used by the slash-command permission checks. Kept as a
// standalone constant so non-interaction listeners (like the suggestion
// channel's reaction handler) can check staff status too.
const STAFF_ROLE_IDS = {
    trial: '826829037136510986',
    mod: '772558550555295794',
    headMod: '801828933800296478',
    admin: '850513087399329823',
    headAdmin: '850513944329191445',
    coOwner: '1511810524818440243',
    owner: '771423764511981599'
};

function isStaffMember(member, guild) {
    if (!member) return false;
    const roles = member.roles.cache;
    return (
        roles.has(STAFF_ROLE_IDS.trial) ||
        roles.has(STAFF_ROLE_IDS.mod) ||
        roles.has(STAFF_ROLE_IDS.headMod) ||
        roles.has(STAFF_ROLE_IDS.admin) ||
        roles.has(STAFF_ROLE_IDS.headAdmin) ||
        roles.has(STAFF_ROLE_IDS.coOwner) ||
        roles.has(STAFF_ROLE_IDS.owner) ||
        member.permissions.has(PermissionFlagsBits.Administrator) ||
        (guild && guild.ownerId === member.id)
    );
}

const applyEscalation = async (guild, targetUser, targetMember, reason, moderatorName) => {
    db.offences[targetUser.id] = (db.offences[targetUser.id] || 0) + 1;
    const count = db.offences[targetUser.id];
    let actionTaken = "WARN";

    try {
        if (count === 2) { actionTaken = "🔇 10M MUTE"; if (targetMember) await targetMember.timeout(10 * 60000, reason); }
        else if (count === 3) { actionTaken = "🔇 30M MUTE"; if (targetMember) await targetMember.timeout(30 * 60000, reason); }
        else if (count === 4 || count === 5) { actionTaken = "👢 KICK"; if (targetMember?.kickable) await targetMember.kick(reason); }
        else if (count === 6) { actionTaken = "⏰ 1D BAN"; await guild.members.ban(targetUser.id, { reason, deleteMessageSeconds: 86400 }); }
        else if (count >= 7) { actionTaken = "🔨 PERM BAN"; await guild.members.ban(targetUser.id, { reason }); }
    } catch (e) { console.error("Ladder Action Failed:", e.message); }

    const newCaseId = db.cases.length > 0 ? Math.max(...db.cases.map(c => c.id)) + 1 : 1;

    db.cases.push({
        id: newCaseId,
        type: actionTaken, user: targetUser.tag, userId: targetUser.id,
        reason: reason, moderator: moderatorName, timestamp: new Date()
    });

    await db.save();
    //-- Return both so the log can use them
    return { action: actionTaken, caseId: newCaseId };
};

client.once('clientReady', async () => {
    console.log(`🛡️ Online: ${client.user.tag}`);

    // 1. Define your rotating statuses
    const statusMessages = [
        { text: "OsQarek's Universe", type: 'Watching', activity: ActivityType.Watching, presence: 'idle' },
        { text: "OsQarek's Universe Game on ROBLOX", type: 'Playing', activity: ActivityType.Playing, presence: 'dnd' },
        { text: "for /help", type: 'Listening', activity: ActivityType.Listening, presence: 'online' },
        { text: "the Universe expand", type: 'Watching', activity: ActivityType.Watching, presence: 'idle' }
    ];

    let currentIndex = 0;

    // 2. The Rotation Function (Updates status AND logs it)
    const rotateStatus = async () => {
        // Skip rotation if an admin has set a custom status/activity from the dashboard
        if (db.settings?.botPresenceEnabled) return;

        const status = statusMessages[currentIndex];

        try {
            // Update the Bot's Presence
            client.user.setPresence({
                activities: [{ name: status.text, type: status.activity }],
                status: status.presence,
            });
        } catch (err) {
            console.error("Failed to update or log status rotation:", err);
        }

        // Increment for the next run
        currentIndex = (currentIndex + 1) % statusMessages.length;
    };

    // If a custom presence was saved before restart, re-apply it immediately
    if (db.settings?.botPresenceEnabled && db.settings?.botPresenceText) {
        try {
            client.user.setPresence({
                activities: [{ name: db.settings.botPresenceText, type: ActivityType[db.settings.botPresenceActivityType] ?? ActivityType.Playing }],
                status: db.settings.botPresenceStatus || 'online'
            });
        } catch (err) {
            console.error("Failed to restore custom bot presence:", err);
        }
    }

    // 3. Start the cycle immediately on startup
    rotateStatus();

    // 4. Set the interval (1800000ms = 30 minutes)
    setInterval(rotateStatus, 1800000);

    // 5. Initial Startup Alert
    if (db.modLogChannel) {
        const guild = client.guilds.cache.first();
        if (guild) {
            logAction(guild, '🚀 System Online', 'All modules active. Status cycler & logging started.', 0x00FF00);
        }
    }

    // 6. Verify Channel Embed — post/refresh the standing verify button.
    const verifyEmbedGuild = client.guilds.cache.first();
    if (verifyEmbedGuild) {
        ensureVerifyEmbed(verifyEmbedGuild).catch((err) => {
            console.error("❌ ensureVerifyEmbed crashed:", err.message);
        });
    }

    // 6b. Temp Channel Embed — post/refresh the standing "create channel" button.
    const tempChannelEmbedGuild = client.guilds.cache.first();
    if (tempChannelEmbedGuild) {
        ensureTempChannelEmbed(tempChannelEmbedGuild).catch((err) => {
            console.error("❌ ensureTempChannelEmbed crashed:", err.message);
        });
    }

    // 7. Startup Stats Sync — fire-and-forget so it doesn't block the rest of
    // startup or command handling. It reports its own progress via logAction,
    // so nothing here needs to await or watch it.
    const syncGuild = client.guilds.cache.first();
    if (syncGuild) {
        runStartupStatsSync(syncGuild).catch((err) => {
            console.error("❌ Startup sync crashed:", err.message);
        });
    }

    // 7b. Nickname Guard sweep — runs on every startup (independent of the
    // stats-sync's 6h cooldown) and does nothing unless it's enabled on the
    // dashboard. Fire-and-forget; it logs its own summary to the mod log.
    const nickGuardGuild = client.guilds.cache.get(GUILD_ID) || client.guilds.cache.first();
    if (nickGuardGuild && getNickGuardConfig().enabled) {
        runNicknameSweep(nickGuardGuild, { apply: true, source: 'startup' }).catch((err) => {
            console.error("❌ Nickname Guard startup sweep crashed:", err.message);
        });
    }
});

// --- AUTOMATIC ACCOUNT AGE GUARD ---
client.on('guildMemberAdd', async (member) => {
    try {
        const ONE_WEEK_MS = 7 * 24 * 60 * 60 * 1000;
        const accountAge = Date.now() - member.user.createdTimestamp;

        // If account is less than 7 days old
        if (accountAge < ONE_WEEK_MS) {
            const ageInDays = Math.floor(accountAge / (1000 * 60 * 60 * 24));

            console.log(`🛡️ Guard: Kicking ${member.user.tag} (Account age: ${ageInDays} days)`);

            // 1. Try to DM the user before kicking
            try {
                await member.send(`🛡️ **OsQarek's Universe: Security Guard**\nYour account is only **${ageInDays}** days old. We require accounts to be at least 7 days old to join. Please try again once your account is older!`);
            } catch (dmErr) {
                console.log(`Could not DM ${member.user.tag} (DMs closed).`);
            }

            // 2. Kick the member
            await member.kick(`Auto-Guard: Account age (${ageInDays}d) is under 7 day requirement.`);

            // 3. Log to ModLog (Optional - uses your existing db.modLogChannel)
            if (db.modLogChannel) {
                const guild = member.guild;
                const logChannel = guild.channels.cache.get(db.modLogChannel);
                if (logChannel) {
                    const guardEmbed = new EmbedBuilder()
                        .setTitle('🛡️ Auto-Guard: Member Kicked')
                        .setDescription(`**User:** ${member.user.tag}\n**ID:** ${member.id}\n**Account Age:** ${ageInDays} days`)
                        .setColor(0xFF0055)
                        .setTimestamp();
                    logChannel.send({ embeds: [guardEmbed] });
                }
            }
        }
    } catch (err) {
        console.error("❌ Auto-Guard Error:", err.message);
    }
});

// --- NICKNAME GUARD: NEW MEMBERS ---
client.on('guildMemberAdd', async (member) => {
    try {
        const cfg = getNickGuardConfig();
        if (!cfg.enabled || member.user.bot || member.guild.id !== GUILD_ID) return;

        const reason = evaluateNickname(member.displayName, cfg);
        if (!reason || !member.manageable) return;

        const { before, after } = await applyNicknameFix(member, reason, cfg, 'join');
        logAction(
            member.guild,
            '🛡️ Nickname Guard | New Member',
            `**User:** ${member.user.tag} (${member.id})\n**Was:** \`${before}\`\n**Now:** \`${after}\`\n**Reason:** ${reason}`,
            0xFF9900
        );
        await safeSave();
    } catch (err) {
        // Member may already have been kicked by the account-age guard, etc.
        console.error('❌ Nickname Guard (join) error:', err.message);
    }
});

// Staff-only feature commands reply privately (their output includes user/mod data).
const FEATURE_EPHEMERAL_COMMANDS = new Set(['raid', 'evasion', 'impersonation', 'timed', 'case-search', 'audit', 'analytics', 'feature', 'giveaway', 'serverstats', 'ticket', 'security']);
const features = require('./features');

// --- COMMAND HANDLER ---
client.on('interactionCreate', async (interaction) => {
    // 1. FIREWALL: people switched off in Settings -> Access control (staff included) or banned with /userignore
    if (access.isBlocked(db, interaction.user.id, 'bot')) {
        if (interaction.isAutocomplete?.()) return interaction.respond([]).catch(() => { });
        return interaction.reply({
            content: "🚫 Your access to the Universe Bot has been restricted.",
            flags: MessageFlags.Ephemeral
        }).catch(() => { });
    }

    // 1b. ANTI-ABUSE: slash-command spam gets an escalating cooldown (features/security.js)
    if (security.checkInteraction(interaction)) return;

    // Line 425: Master Deferral Logic
    if (interaction.isChatInputCommand()) {
        const { commandName } = interaction;

        // 1. Silent check: If already deferred/replied by a ghost line, stop here.
        if (interaction.deferred || interaction.replied) return;

        try {
            // 2. Use flags: [64] is the modern way to do ephemeral (private) replies.
            await interaction.deferReply({
                // 'confess' MUST be ephemeral or Discord shows "<user> used /confess" publicly.
                flags: (commandName === 'loa' || commandName === 'help' || commandName === 'confess' || commandName === 'confession' || FEATURE_EPHEMERAL_COMMANDS.has(commandName)) ? [64] : []
            });
        } catch (err) {
            // 3. The "Nuclear" fix: If it's already deferred, just ignore the error and move on.
            if (err.code === 40060 || err.message.includes('already been sent')) {
                return;
            }
            // Any other failure (e.g. 10062 Unknown interaction — the interaction expired,
            // often from a deploy/restart racing the 3s ack window) means this interaction
            // can never be replied to. Stop here instead of falling through into command
            // logic that will try to editReply() an interaction that was never acknowledged.
            console.error("Critical Defer Error:", err);
            return;
        }
    }

    // Buttons should NOT be deferred globally.
    // Each button handler will reply/update itself.


    // CONFESSIONS: anonymous "Reply" button + its modal
    try {
        if (await confessionChannel.handleReplyButton(interaction)) return;
        if (await confessionChannel.handleReplyModal(interaction, { client, db, safeSave })) return;
    } catch (err) {
        console.error('❌ [confess] reply interaction failed:', err.message);
        if (!interaction.replied && !interaction.deferred) {
            interaction.reply({ content: '❌ Something went wrong.', flags: MessageFlags.Ephemeral }).catch(() => { });
        }
        return;
    }

    // /help category menu
    if (interaction.isStringSelectMenu() && interaction.customId === 'help:menu') {
        await commandHandlers.help.handleMenu(interaction).catch((err) => console.error('❌ [help] menu failed:', err.message));
        return;
    }

    // FEATURES: giveaway entry, poll votes, ban-evasion review buttons, eco drop claims
    if (await features.handleInteraction(interaction)) return;

    // 3. BUTTON LOGIC
    if (interaction.isButton()) {
        const staffRoles = ['850513087399329823', '850513944329191445', '771423764511981599', '1511810524818440243'];
        const isAdmin = interaction.member.permissions.has(PermissionFlagsBits.Administrator) ||
            interaction.member.roles.cache.some(r => staffRoles.includes(r.id));

        // Reaction Roles Patch
        if (interaction.customId.startsWith('rr_')) {
            const roleId = interaction.customId.replace('rr_', '');
            const role = interaction.guild.roles.cache.get(roleId);

            if (!role) {
                return interaction.editReply({ content: "❌ That role no longer exists." });
            }

            try {
                if (interaction.member.roles.cache.has(roleId)) {
                    await interaction.member.roles.remove(role);
                    // Use .reply instead of .followUp
                    return interaction.reply({ content: `💫 Removed **${role.name}**.`, ephemeral: true });
                } else {
                    await interaction.member.roles.add(role);
                    // Use .reply instead of .followUp
                    return interaction.reply({ content: `✨ Granted **${role.name}**!`, ephemeral: true });
                }
            } catch (err) {
                console.error("❌ Role Permission Error:", err);
                // This usually happens if the bot's role is lower than the role it's giving
                return interaction.reply({
                    content: "❌ I can't manage that role. Please check my role position in Server Settings!",
                    ephemeral: true
                });
            }
        }

        // LOA MANAGEMENT
        if (interaction.customId.startsWith('loa_')) {
            if (!isAdmin) return interaction.reply({ content: "❌ Permission Denied.", ephemeral: true });

            const [, action, targetId] = interaction.customId.split('_');
            const originalEmbed = interaction.message.embeds[0];

            if (action === 'approve') {
                // 🛠️ FUZZY SCRAPER: Looks for "End" or "Reason" regardless of emojis or case
                const dateField = originalEmbed.fields.find(f => f.name.toLowerCase().includes('end'));
                const startField = originalEmbed.fields.find(f => f.name.toLowerCase().includes('start'));
                const reasonField = originalEmbed.fields.find(f => f.name.toLowerCase().includes('reason'));

                // 🧼 DATA CLEANER: Strips emojis so the Auto-Expiry checker only gets numbers/dashes
                const rawDuration = dateField ? dateField.value : "";
                const duration = rawDuration.replace(/[^\d\- :]/g, '').trim();
                const reason = reasonField ? reasonField.value : "No reason provided";

                // 🛡️ SAFETY GATE: If duration is missing, we stop the crash BEFORE it hits the DB
                if (!duration || duration.length < 5) {
                    return interaction.reply({
                        content: "⚠️ **Error:** I couldn't find a valid date in that embed. Please deny this and ask them to resubmit with the correct format.",
                        ephemeral: true
                    });
                }

                let startDateObj = new Date(); // default: starts now, same as before
                if (startField) {
                    const rawStart = startField.value.replace(/[^\d\- :]/g, '').trim();
                    const startParts = rawStart.split(/[- :]/);
                    if (startParts.length >= 5) {
                        const parsedStart = new Date(startParts[0], startParts[1] - 1, startParts[2], startParts[3], startParts[4]);
                        if (!isNaN(parsedStart.getTime())) startDateObj = parsedStart;
                    }
                }

                const isScheduled = startDateObj > new Date();

                db.loa[targetId] = {
                    status: isScheduled ? 'Scheduled' : 'Approved',
                    timestamp: Math.floor(Date.now() / 1000),
                    startDate: Math.floor(startDateObj.getTime() / 1000),
                    duration: duration,
                    reason: reason
                };
            } else {
                delete db.loa[targetId];
            }

            await db.save();

            const updatedEmbed = EmbedBuilder.from(originalEmbed)
                .setTitle(action === 'approve' ? (db.loa[targetId]?.status === 'Scheduled' ? '🕓 LOA APPROVED (Scheduled)' : '✅ LOA APPROVED') : '❌ LOA DENIED')
                .setColor(action === 'approve' ? 0x00FF00 : 0xFF0000)
                .addFields({ name: 'Decision By', value: `${interaction.user.tag}`, inline: false });

            return interaction.update({ embeds: [updatedEmbed], components: [] });
        }

        // DM MODMAIL REPLY
        if (interaction.customId.startsWith('dmreply_')) {
            const targetId = interaction.customId.replace('dmreply_', '');

            const modal = new ModalBuilder()
                .setCustomId(`dmreplymodal_${targetId}`)
                .setTitle('Reply to DM');

            const input = new TextInputBuilder()
                .setCustomId('dmreply_content')
                .setLabel('Your reply')
                .setStyle(TextInputStyle.Paragraph)
                .setRequired(true)
                .setMaxLength(2000);

            modal.addComponents(new ActionRowBuilder().addComponents(input));

            return interaction.showModal(modal);
        }

        // TEMP CHANNEL: open the create-channel modal
        if (interaction.customId === 'tempchannel_open_modal') {
            if (db.tempChannelsEnabled === false) {
                return interaction.reply({ content: '🚫 The Temp Channels module is currently disabled.', ephemeral: true });
            }
            if (isTempChannelBlocked(db, interaction.user.id)) {
                return interaction.reply({ content: '🚫 You have been blocked from using temporary channels.', ephemeral: true });
            }

            const modal = new ModalBuilder()
                .setCustomId('tempchannel_create_modal')
                .setTitle('Create a Temp Channel');

            const typeInput = new TextInputBuilder()
                .setCustomId('tempchannel_type')
                .setLabel('Voice or Text channel?')
                .setStyle(TextInputStyle.Short)
                .setPlaceholder('voice / text')
                .setMaxLength(10)
                .setRequired(true);

            const allowedInput = new TextInputBuilder()
                .setCustomId('tempchannel_allowed')
                .setLabel("Who's allowed in?")
                .setStyle(TextInputStyle.Paragraph)
                .setPlaceholder('@mention or IDs, space separated — leave blank for just you')
                .setMaxLength(500)
                .setRequired(false);

            modal.addComponents(
                new ActionRowBuilder().addComponents(typeInput),
                new ActionRowBuilder().addComponents(allowedInput)
            );

            return interaction.showModal(modal);
        }
    } // End of Button Logic

    // MODAL SUBMIT: DM MODMAIL REPLY
    if (interaction.isModalSubmit() && interaction.customId.startsWith('dmreplymodal_')) {
        const targetId = interaction.customId.replace('dmreplymodal_', '');
        const replyContent = interaction.fields.getTextInputValue('dmreply_content');

        try {
            const targetUser = await client.users.fetch(targetId);

            const replyEmbed = new EmbedBuilder()
                .setTitle('📬 Staff Reply')
                .setDescription(replyContent)
                .setColor(0x2ECC71)
                .setTimestamp();

            await targetUser.send({ embeds: [replyEmbed] });

            // Confirm in the relay channel and re-attach a Reply button so the
            // conversation can continue back and forth.
            const confirmEmbed = new EmbedBuilder()
                .setTitle('✅ Reply Sent')
                .setDescription(replyContent)
                .addFields({ name: 'To', value: `${targetUser.tag} (${targetUser.id})`, inline: false })
                .setColor(0x2ECC71)
                .setFooter({ text: `Sent by ${interaction.user.tag}` })
                .setTimestamp();

            const row = new ActionRowBuilder().addComponents(
                new ButtonBuilder()
                    .setCustomId(`dmreply_${targetId}`)
                    .setLabel('Reply')
                    .setStyle(ButtonStyle.Primary)
            );

            await interaction.reply({ embeds: [confirmEmbed], components: [row] });
        } catch (err) {
            console.error('❌ Failed to send DM reply:', err.message);
            await interaction.reply({ content: `❌ Could not DM that user (DMs closed or blocked).`, ephemeral: true });
        }
        return;
    }

    // MODAL SUBMIT: TEMP CHANNEL CREATION
    if (interaction.isModalSubmit() && interaction.customId === 'tempchannel_create_modal') {
        await interaction.deferReply({ ephemeral: true });

        if (db.tempChannelsEnabled === false) {
            return interaction.editReply('🚫 The Temp Channels module is currently disabled.');
        }
        if (isTempChannelBlocked(db, interaction.user.id)) {
            return interaction.editReply('🚫 You have been blocked from using temporary channels.');
        }

        const categoryId = process.env.TEMP_CHANNEL_CAT;
        const category = categoryId ? interaction.guild.channels.cache.get(categoryId) : null;
        if (!category || category.type !== ChannelType.GuildCategory) {
            return interaction.editReply('❌ Temp channels aren\'t configured correctly — ask an admin to check `TEMP_CHANNEL_CAT`.');
        }

        const rawType = interaction.fields.getTextInputValue('tempchannel_type').trim().toLowerCase();
        const isVoice = rawType.startsWith('v');
        const isText = rawType.startsWith('t');
        if (!isVoice && !isText) {
            return interaction.editReply('❌ Please type either `voice` or `text` for the channel type.');
        }

        const allowedText = interaction.fields.getTextInputValue('tempchannel_allowed');
        const requestedIds = extractUserIds(allowedText);
        const allowedIds = [];
        const skippedIds = [];
        for (const id of requestedIds) {
            if (id === interaction.user.id) continue;
            if (isTempChannelBlocked(db, id)) {
                skippedIds.push(id);
                continue;
            }
            const member = await interaction.guild.members.fetch(id).catch(() => null);
            if (member) allowedIds.push(id);
        }

        let newChannel;
        try {
            newChannel = await interaction.guild.channels.create({
                name: isVoice ? `🔊 ${interaction.user.username}` : `text-${interaction.user.username}`.toLowerCase(),
                type: isVoice ? ChannelType.GuildVoice : ChannelType.GuildText,
                parent: category.id,
                permissionOverwrites: buildTempChannelOverwrites({
                    guild: interaction.guild,
                    PermissionFlagsBits,
                    ownerId: interaction.user.id,
                    allowedIds,
                    isVoice,
                }),
            });
        } catch (err) {
            console.error('❌ Failed to create temp channel from modal:', err.message);
            return interaction.editReply('❌ Failed to create the channel. Check my permissions and the category setup.');
        }

        if (!db.tempChannels) db.tempChannels = {};
        db.tempChannels[newChannel.id] = {
            ownerId: interaction.user.id,
            guildId: interaction.guild.id,
            type: isVoice ? 'voice' : 'text',
            pairId: null,
            allowed: allowedIds,
            createdAt: Date.now(),
        };
        await db.save().catch((err) => console.error('❌ Failed to save new temp channel:', err.message));

        const resultEmbed = new EmbedBuilder()
            .setTitle('✅ Temp Channel Created')
            .setDescription(
                `**Channel:** <#${newChannel.id}>\n` +
                `**Allowed:** ${allowedIds.length ? allowedIds.map((id) => `<@${id}>`).join(', ') : 'Just you'}` +
                (skippedIds.length ? `\n\n⚠️ Skipped (blocked from temp channels): ${skippedIds.map((id) => `<@${id}>`).join(', ')}` : '')
            )
            .setColor(0x2ECC71)
            .setFooter({ text: 'Manage it anytime with /channel' })
            .setTimestamp();

        return interaction.editReply({ embeds: [resultEmbed] });
    }


    // 4. SLASH COMMAND HANDLER (Merged into main event)
    if (interaction.isChatInputCommand()) {
        try {
            const { commandName, options, guild, member, user, channel } = interaction;

            console.log(`DEBUG: Deferred command /${interaction.commandName}`);

            const staffRolesIds = {
                trial: '826829037136510986',
                mod: '772558550555295794',
                headMod: '801828933800296478',
                admin: '850513087399329823',
                headAdmin: '850513944329191445',
                coOwner: '1511810524818440243',
                owner: '771423764511981599'
            };

            // Hierarchy Check
            const isOwner = member.roles.cache.has(staffRolesIds.owner) || member.roles.cache.has(staffRolesIds.coOwner) || guild.ownerId === user.id;
            const isHeadAdmin = member.roles.cache.has(staffRolesIds.headAdmin) || user.id === '778819029041152010' || isOwner;
            const isAtLeastAdmin = member.roles.cache.has(staffRolesIds.admin) || isHeadAdmin || member.permissions.has(PermissionFlagsBits.Administrator);
            const isMod = member.roles.cache.has(staffRolesIds.mod) || member.roles.cache.has(staffRolesIds.headMod) || isAtLeastAdmin;

            // Added definition for entry-level staff commands like /warnings
            const isTrial = member.roles.cache.has(staffRolesIds.trial) || isMod;

            console.log(`DEBUG: Reached Staff Role check for /${interaction.commandName}`);

            // Check disabled commands
            if (!Array.isArray(db.disabledCommands)) db.disabledCommands = [];
            if (db.disabledCommands.includes(commandName.toLowerCase()) && !isHeadAdmin) {
                return interaction.editReply({ content: `❌ \`/${commandName}\` is disabled.` });
            }

            const disabledModule = getDisabledModuleForCommand(commandName);
            if (disabledModule) {
                const [moduleKey] = disabledModule;
                return interaction.editReply({
                    content: `🚫 The ${MODULE_LABELS[moduleKey] || 'requested'} module is currently disabled.`
                });
            }

            // --- STAFF PROTECTION ---
            // Staff can never be warned, muted, kicked, banned or softbanned by a
            // command. (Staff discipline goes through /strike instead.)
            {
                const guardSub = options.getSubcommand(false);
                const isPunitiveCommand =
                    (commandName === 'mod' && ['kick', 'ban', 'softban', 'mute', 'channel-block'].includes(guardSub)) ||
                    (commandName === 'warn' && guardSub === 'add') ||
                    commandName === 'mute';
                if (isPunitiveCommand) {
                    const guardTarget = options.getUser('target');
                    if (guardTarget) {
                        const guardMember = guild.members.cache.get(guardTarget.id) || await guild.members.fetch(guardTarget.id).catch(() => null);
                        if (guardMember && isStaffMember(guardMember, guild)) {
                            return interaction.editReply("❌ You can't take moderator actions against a staff member. Use `/strike` for staff discipline.");
                        }
                    }
                }
            }

            const modularHandler = commandHandlers[commandName];
            if (modularHandler) {
                return modularHandler({
                    interaction,
                    options,
                    guild,
                    member,
                    user,
                    channel,
                    client,
                    db,
                    isOwner,
                    isHeadAdmin,
                    isAtLeastAdmin,
                    isMod,
                    isTrial,
                    createEmbed,
                    logAction,
                    safeSave,
                    queueSave,
                    reloadDatabase,
                    getCachedMembers,
                });
            }

            // --- 3. SYSTEM & ADMIN COMMANDS ---
            if (commandName === 'ping-all-staff') {
                const reason = interaction.options.getString('reason');
                const staffRoleId = '1266661585380708473';

                if (interaction.isChatInputCommand()) {
                    // Only defer if we haven't replied or deferred yet
                    if (!interaction.deferred && !interaction.replied) {
                        try {
                            await interaction.deferReply({
                                ephemeral: (commandName === 'loa' || commandName === 'help')
                            });
                        } catch (err) {
                            console.error("Failed to defer interaction:", err);
                        }
                    }
                }

                const members = await getCachedMembers(interaction.guild, { ttl: 300000 });
                const staffMembers = members.filter(m => m.roles.cache.has(staffRoleId) && !m.user.bot);

                if (staffMembers.size === 0) {
                    return interaction.editReply("No staff members found with that role.");
                }

                let dmCount = 0;

                const dmPromises = staffMembers.map(async (member) => {
                    try {
                        const embed = new EmbedBuilder()
                            .setTitle('🚨 **URGENT STAFF ALERT:**')
                            .setDescription(`You have been pinged by **${interaction.user.tag}** in **${interaction.guild.name}**.`)
                            // FIX 2: Wrap fields in an array [ ] to fix the Sapphire/Shapeshift validator error
                            .addFields([
                                { name: 'Reason', value: reason }
                            ])
                            .setColor(0xFF0000)
                            .setTimestamp();

                        await member.send({ embeds: [embed] });
                        dmCount++;
                    } catch (err) {
                        console.log(`Could not DM ${member.user.tag}.`);
                    }
                });

                await Promise.all(dmPromises);

                const pingList = staffMembers.map(m => `<@${m.id}>`).join(' ');

                const publicEmbed = new EmbedBuilder()
                    .setTitle('Staff Notified')
                    .setDescription(`**Reason:** ${reason}\n\n**Notified:** ${dmCount} staff members via DM.`)
                    .setColor(0x5865F2)
                    .setFooter({ text: `Requested by ${interaction.user.username}` });

                await interaction.editReply({
                    content: `⚠️ **Attention Staff:** ${pingList}`,
                    embeds: [publicEmbed]
                });
            }
            if (commandName === 'userinfo') {
                const target = interaction.options.getMember('target') || interaction.member;

                const embed = new EmbedBuilder()
                    .setTitle(`👤 User Info: ${target.user.tag}`)
                    .setThumbnail(target.user.displayAvatarURL({ dynamic: true }))
                    .setColor(0x00FFFF)
                    .addFields(
                        { name: '🆔 User ID', value: `\`${target.id}\``, inline: true },
                        { name: '📅 Joined Server', value: `<t:${Math.floor(target.joinedTimestamp / 1000)}:R>`, inline: true },
                        { name: '🚀 Created Account', value: `<t:${Math.floor(target.user.createdTimestamp / 1000)}:R>`, inline: true },
                        { name: '🎭 Top Role', value: `${target.roles.highest}`, inline: true }
                    );

                // FIXED: Changed .reply to .editReply
                return await interaction.editReply({ embeds: [embed] });
            }

            if (commandName === 'serverinfo') {
                const { guild } = interaction;

                const embed = new EmbedBuilder()
                    .setTitle(`🏰 ${guild.name} | Universe Specs`)
                    .setThumbnail(guild.iconURL({ dynamic: true }))
                    .setColor(0xFF00FF)
                    .addFields(
                        { name: '👑 Owner', value: `<@${guild.ownerId}>`, inline: true },
                        { name: '👥 Members', value: `\`${guild.memberCount}\``, inline: true },
                        { name: '✨ Boosts', value: `Level ${guild.premiumTier}`, inline: true },
                        { name: '📅 Created', value: `<t:${Math.floor(guild.createdTimestamp / 1000)}:D>`, inline: true }
                    );

                // FIXED: Changed .reply to .editReply
                return await interaction.editReply({ embeds: [embed] });
            }
            if (commandName === 'ping') return interaction.editReply(`🏓 Latency: **${client.ws.ping}ms**`);
            if (commandName === 'serverinfo') return interaction.editReply(`🏰 **${guild.name}** | Members: ${guild.memberCount} | Owner: <@${guild.ownerId}>`);
            if (commandName === 'restart' && isHeadAdmin) {
                logAction(guild, '🚀 Restart', `By: ${user.tag}`, 0xFF0000);
                await interaction.editReply("🚀 Restarting..."); process.exit(0);
            }
            if (commandName === 'togglecommand' && !isAtLeastAdmin) {
                console.log(`DEBUG: Role check failed for /${commandName}`);
            }
            if (commandName === 'togglecommand' && isAtLeastAdmin) {
                console.log(`DEBUG: Role check passed for /${commandName}`);
                const cmd = options.getString('command').toLowerCase();
                if (db.disabledCommands.includes(cmd)) db.disabledCommands = db.disabledCommands.filter(c => c !== cmd);
                else db.disabledCommands.push(cmd);
                await db.save();
                logAction(guild, '⚙️ Toggle', `Command /${cmd} toggled by ${user.tag}`);
                return interaction.editReply(`✅ Toggled \`/${cmd}\`.`);
            }

            // --- 2. CONFIGURATION ---
            if (commandName === 'modlog' && isAtLeastAdmin) {
                db.modLogChannel = options.getChannel('channel').id; await db.save();
                return interaction.editReply("✅ Mod Log set.");
            }
            if (commandName === 'setchatlog' && isAtLeastAdmin) {
                db.chatLogChannel = options.getChannel('channel').id; await db.save();
                return interaction.editReply("✅ Chat Log set.");
            }
            if (commandName === 'setloachannel' && isAtLeastAdmin) {
                db.loaChannel = options.getChannel('channel').id;
                await db.save();
                return interaction.editReply(`✅ LOA Request channel set to <#${db.loaChannel}>`);
            }
            if (commandName === 'aitoggle') {
                const status = interaction.options.getBoolean('status');
                const moderator = interaction.member;

                const OWNER_ROLE_ID = '771423764511981599';
                const CO_OWNER_ROLE_ID = '1511810524818440243';

                if (!moderator.roles.cache.has(OWNER_ROLE_ID) && !moderator.roles.cache.has(CO_OWNER_ROLE_ID)) {
                    return interaction.editReply("❌ Only Owner/Co-Owner can toggle the AI.");
                }

                db.aiEnabled = status;
                await db.save();

                const embed = new EmbedBuilder()
                    .setTitle('🌌 AI System Update')
                    .setDescription(`The Universe AI has been set to: **${status ? 'ENABLED' : 'DISABLED'}**`)
                    .setColor(status ? '#00FF99' : '#FF0055') // Neon Green for ON, Neon Pink for OFF
                    .setTimestamp();

                await interaction.editReply({ embeds: [embed] });
            }
            if (commandName === 'addmod' && isAtLeastAdmin) {
                const r = options.getRole('role'); if (!db.modRoles.includes(r.id)) db.modRoles.push(r.id);
                await db.save(); return interaction.editReply(`✅ Mod role ${r.name} added.`);
            }
            if (commandName === 'deletemod' && isAtLeastAdmin) {
                db.modRoles = db.modRoles.filter(id => id !== options.getRole('role').id);
                await db.save(); return interaction.editReply("✅ Mod role removed.");
            }
            if (commandName === 'ignorechannel' && isAtLeastAdmin) {
                // -- 1. Get the channel ID and ensure it is a String
                const cid = String((options.getChannel('channel') || channel).id);

                // -- 2. Check if it's already in the list
                const index = db.ignoredChannels.indexOf(cid);
                let status = "";

                if (index > -1) {
                    //-- It's already there, so remove it
                    db.ignoredChannels.splice(index, 1);
                    status = "is no longer ignored";
                } else {
                    //-- It's not there, so add it
                    db.ignoredChannels.push(cid);
                    status = "is now being ignored";
                }

                //-- 3. Save and Respond
                await db.save();
                return interaction.editReply(`✅ <#${cid}> ${status}.`);
            }
            if (commandName === 'staffdm') {
                const staffRoles = [
                    '826829037136510986', // Trial Mod
                    '772558550555295794', // Mod
                    '801828933800296478', // Head Mod
                    '850513087399329823', // Admin
                    '850513944329191445', // Head Admin
                    '771423764511981599', // Owner
                    '1511810524818440243'  // Co-Owner
                ];

                // Permission check: Admin+ only
                if (
                    !member.roles.cache.some(r => staffRoles.includes(r.id)) &&
                    !member.permissions.has(PermissionFlagsBits.Administrator)
                ) {
                    return interaction.editReply("❌ You do not have permission to use this command.");
                }

                const msg = options.getString('message');
                const guildMembers = await getCachedMembers(guild, { ttl: 300000 });

                // Filter all members with ANY staff role
                const staffMembers = guildMembers.filter(m =>
                    m.roles.cache.some(r => staffRoles.includes(r.id))
                );

                let sent = 0;
                let failed = 0;

                // Build the embed once (reused for all DMs)
                const embed = createEmbed({
                    title: "📢 Staff Announcement",
                    description: msg,
                    footer: `Sent by ${interaction.user.tag}`,
                });

                for (const [, staff] of staffMembers) {
                    try {
                        await staff.send({ embeds: [embed] });
                        sent++;
                    } catch {
                        failed++;
                    }
                }

                return interaction.editReply(
                    `📨 Staff DM sent.\n\n` +
                    `👥 Total staff: **${staffMembers.size}**\n` +
                    `✅ Delivered: **${sent}**\n` +
                    `⚠️ Failed (DMs closed): **${failed}**`
                );
            }

            if (false && commandName === 'staff-leaderboard') {
                // 1. Ensure the stats object exists
                const stats = db.staffStats || {};
                const entries = Object.entries(stats);

                if (entries.length === 0) {
                    return interaction.editReply({ content: "📊 No staff activity recorded yet." });
                }

                // 2. Sort staff by total activity (sum of all actions)
                const sortedStaff = entries.sort(([, a], [, b]) => {
                    const totalA = (a.messages || 0) + (a.warns || 0) + (a.kicks || 0) + (a.bans || 0);
                    const totalB = (b.messages || 0) + (b.warns || 0) + (b.kicks || 0) + (b.bans || 0);
                    return totalB - totalA;
                }).slice(0, 10); // Top 10

                // 3. Build the leaderboard string
                const leaderboard = sortedStaff.map(([id, data], index) => {
                    const medal = index === 0 ? '🥇' : index === 1 ? '🥈' : index === 2 ? '🥉' : '👤';
                    return `${medal} <@${id}>\n` +
                        `💬 **Msgs:** \`${data.messages || 0}\` | ⚖️ **Warns:** \`${data.warns || 0}\`\n` +
                        `👢 **Kicks:** \`${data.kicks || 0}\` | 🔨 **Bans:** \`${data.bans || 0}\` | ⚡ **Strikes:** \`${data.strikes || 0}\`\n` +
                        `──────────────`;
                }).join('\n');

                const embed = new EmbedBuilder()
                    .setTitle('🏆 OsQarek’s Universe | Staff Leaderboard')
                    .setDescription(leaderboard)
                    .setColor(0xFFA500) // Orange/Gold
                    .setThumbnail(interaction.guild.iconURL({ dynamic: true }))
                    .setTimestamp()
                    .setFooter({ text: 'Weekly Activity reset on Mondays' });

                return await interaction.editReply({ embeds: [embed] });
            } if (false && commandName === 'staff-leaderboard') {
                const stats = db.staffStats || {};
                const entries = Object.entries(stats);

                if (entries.length === 0) {
                    return interaction.editReply({ content: "📊 No staff activity recorded yet." });
                }

                // 2. Sort staff by total activity (sum of all actions)
                const sortedStaff = entries.sort(([, a], [, b]) => {
                    const totalA = (a.messages || 0) + (a.warns || 0) + (a.kicks || 0) + (a.bans || 0);
                    const totalB = (b.messages || 0) + (b.warns || 0) + (b.kicks || 0) + (b.bans || 0);
                    return totalB - totalA;
                }).slice(0, 10); // Top 10

                // 3. Build the leaderboard string
                const leaderboard = sortedStaff.map(([id, data], index) => {
                    const medal = index === 0 ? '🥇' : index === 1 ? '🥈' : index === 2 ? '🥉' : '👤';
                    return `${medal} <@${id}>\n` +
                        `💬 **Msgs:** \`${data.messages || 0}\` | ⚖️ **Warns:** \`${data.warns || 0}\`\n` +
                        `👢 **Kicks:** \`${data.kicks || 0}\` | 🔨 **Bans:** \`${data.bans || 0}\` | ⚡ **Strikes:** \`${data.strikes || 0}\`\n` +
                        `──────────────`;
                }).join('\n');

                const embed = new EmbedBuilder()
                    .setTitle('🏆 OsQarek’s Universe | Staff Leaderboard')
                    .setDescription(leaderboard)
                    .setColor(0xFFA500) // Orange/Gold
                    .setThumbnail(interaction.guild.iconURL({ dynamic: true }))
                    .setTimestamp()
                    .setFooter({ text: 'Weekly Activity reset on Mondays' });

                return await interaction.editReply({ embeds: [embed] });
            }
            if (commandName === 'latest-update') {
                const { EmbedBuilder } = require('discord.js');

                const updateEmbed = new EmbedBuilder()
                    .setTitle('🚀 OsQarek’s Universe | Bot Update v1.4.2')
                    .setDescription('**Latest stability patches and feature additions.**')
                    .setColor(0x00FF00) // Vibrant Green
                    .setThumbnail(interaction.guild.iconURL({ dynamic: true }))
                    .addFields(
                        {
                            name: '🛡️ Stability Fixes',
                            value: '• Resolved intermittent crashes during high load.\n• Optimized database queries for faster response times.'
                        }
                    )
                    .setFooter({ text: 'Universe Utilities', iconURL: interaction.user.displayAvatarURL() })
                    .setTimestamp();

                // Since you have a global defer, use editReply
                return await interaction.editReply({ embeds: [updateEmbed] });
            }
            if (commandName === 'latest-action') {
                const modLogs = db.modLogs || [];

                if (modLogs.length === 0) {
                    return interaction.editReply({ content: "📂 No moderation actions recorded yet." });
                }

                // 🕒 Get the last 5 actions and reverse them so the newest is at the top
                const recentActions = modLogs.slice(-5).reverse();

                const embed = new EmbedBuilder()
                    .setTitle('🛰️ OsQarek’s Universe | Recent Activity')
                    .setColor(0x00FFFF)
                    .setThumbnail(interaction.guild.iconURL({ dynamic: true }))
                    .setTimestamp();

                const logList = recentActions.map((log, index) => {
                    const time = `<t:${Math.floor(log.timestamp / 1000)}:R>`;
                    const actionEmoji = log.action.includes('Ban') ? '🔨' : log.action.includes('LOA') ? '📂' : '📝';

                    return `**${index + 1}. ${actionEmoji} ${log.action}**\n` +
                        `👤 **Target:** ${log.target}\n` +
                        `🛡️ **Moderator:** ${log.moderator} | ${time}\n` +
                        `📄 **Reason:** \`${log.reason || 'None'}\`\n` +
                        `──────────────`;
                }).join('\n');

                embed.setDescription(logList);

                return await interaction.editReply({ embeds: [embed] });
            }
            if (commandName === 'summarize') {
                const messages = await interaction.channel.messages.fetch({ limit: 50 });
                const textContent = messages.map(m => `${m.author.username}: ${m.content}`).join('\n');

                const response = await hf.chatCompletion({
                    model: "Qwen/Qwen3.8-27B",
                    provider: "featherless-ai",
                    messages: [
                        { role: "system", content: "Summarize the following chat conversation in 3 bullet points." },
                        { role: "user", content: textContent }
                    ]
                });

                const summaryEmbed = createEmbed({
                    title: '🛰️ Channel Summary (Last 50 Msgs)',
                    description: response.choices[0].message.content,
                    timestamp: false,
                });

                await interaction.editReply({ embeds: [summaryEmbed] });
            }
            if (commandName === 'strike') {
                const sub = interaction.options.getSubcommand();
                const target = interaction.options.getMember('target');
                const reason = interaction.options.getString('reason');
                const moderator = interaction.member;

                // IDs
                const OWNER_ROLE_ID = '771423764511981599';
                const CO_OWNER_ROLE_ID = '1511810524818440243';
                const STAFF_ONLY_LOG = '1478171273422045277';

                if (!moderator.roles.cache.has(OWNER_ROLE_ID) && !moderator.roles.cache.has(CO_OWNER_ROLE_ID)) {
                    return interaction.editReply("❌ Only Owner/Co-Owner can manage strikes.");
                }

                // Switched from db.offences to db.staffStrikes
                if (!db.staffStrikes[target.id]) db.staffStrikes[target.id] = 0;

                let embed = createEmbed();

                if (sub === 'add') {
                    db.staffStrikes[target.id] += 1;
                    const count = db.staffStrikes[target.id];

                    embed.setTitle('⚠️ Staff Strike Added')
                        .setColor(count >= 3 ? '#FF0055' : BRAND_COLOR)
                        .setDescription(`**${target.user.tag}** now has **${count}/3** strikes.\n**Reason:** ${reason}`);

                    db.cases.push({ id: db.cases.length + 1, user: target.id, type: 'Staff Strike', reason, moderator: moderator.user.tag });
                } else {
                    if (db.staffStrikes[target.id] <= 0) return interaction.editReply("Target has no strikes.");

                    db.staffStrikes[target.id] -= 1;
                    const count = db.staffStrikes[target.id];

                    embed.setTitle('✅ Staff Strike Removed')
                        .setColor('#00FF99')
                        .setDescription(`Removed 1 strike from **${target.user.tag}**.\n**Remaining:** ${count}\n**Reason:** ${reason}`);

                    db.cases.push({ id: db.cases.length + 1, user: target.id, type: 'Strike Removal', reason, moderator: moderator.user.tag });
                }

                await db.save();

                // 1. DM the Staff Member
                try { await target.send({ embeds: [embed] }); } catch (e) { }

                // 2. Private Staff Log
                const staffLog = interaction.guild.channels.cache.get(STAFF_ONLY_LOG);
                if (staffLog) {
                    await staffLog.send({ embeds: [embed] });
                }

                // 3. Interaction Reply
                await interaction.editReply({ embeds: [embed] });
            }

            if (commandName === 'strikes') {
                const target = interaction.options.getUser('target');
                const strikeCount = db.staffStrikes[target.id] || 0;

                const embed = createEmbed({
                    title: '📋 Staff Strike Record',
                    description: `**${target.tag}** currently has **${strikeCount}** strike(s).`,
                    color: strikeCount >= 3 ? '#FF0055' : BRAND_COLOR,
                });

                return interaction.editReply({ embeds: [embed] });
            }

            if (commandName === 'mute' && !isTrial) {
                console.log(`DEBUG: Role check failed for /${commandName}`);
            }
            if (commandName === 'mute' && isTrial) {
                console.log(`DEBUG: Role check passed for /${commandName}`);
                const target = options.getUser('target');
                const m = options.getInteger('minutes') || 10;
                const reason = options.getString('reason') || 'No reason provided';

                await guild.members.cache.get(target.id).timeout(m * 60000, reason);

                logAction(guild, '🔇 Mute', `**User:** ${target.tag}\n**Duration:** ${m}m\n**Reason:** ${reason}\n**Moderator:** ${user.tag}`, 0xFFA500);
                return interaction.editReply(`🔇 Muted ${target.tag} for ${m} minutes.`);
            }

            if (commandName === 'unmute' && !isTrial) {
                console.log(`DEBUG: Role check failed for /${commandName}`);
            }
            if (commandName === 'unmute' && isTrial) {
                console.log(`DEBUG: Role check passed for /${commandName}`);
                const target = options.getMember('target');
                if (!target.communicationDisabledUntil) return interaction.editReply("❌ User is not muted.");

                await target.timeout(null);

                logAction(guild, '🔊 Unmute', `**User:** ${target.user.tag}\n**Moderator:** ${user.tag}`, 0x00FF00);
                return interaction.editReply(`🔊 Unmuted **${target.user.tag}**.`);
            }
            if (commandName === 'pfp') {
                if (db.utilitiesEnabled === false) return interaction.editReply('🚫 The Utilities module is currently disabled.');
                const user = interaction.options.getUser('target') || interaction.user;
                const pfpEmbed = createEmbed({
                    title: `${user.username}'s Profile Picture`,
                    image: user.displayAvatarURL({ size: 1024, dynamic: true }),
                    timestamp: false,
                });
                await interaction.editReply({ embeds: [pfpEmbed] });
            }
            if (commandName === 'userignore') {
                const target = interaction.options.getUser('target');

                // Check for Admin permissions (matching your Help category)
                if (!interaction.member.permissions.has(PermissionFlagsBits.Administrator)) {
                    console.log(`DEBUG: Role check failed for /${commandName}`);
                    return interaction.editReply("❌ You need **Administrator** permissions to banish users from the Universe.");
                }
                console.log(`DEBUG: Role check passed for /${commandName}`);

                if (!db.ignoredUsers) db.ignoredUsers = [];

                const isIgnored = db.ignoredUsers.includes(target.id);

                if (isIgnored) {
                    db.ignoredUsers = db.ignoredUsers.filter(id => id !== target.id);
                    await interaction.editReply(`✨ **${target.username}** has been unbanned from using the bot.`);
                } else {
                    db.ignoredUsers.push(target.id);
                    await interaction.editReply(`🌌 **${target.username}** is now banned from using all bot features.`);
                }

                await db.save(); // Ensure this persists on your Mac mini
            }
            if (commandName === 'banlist') {
                if (!isMod) return interaction.editReply("❌ You do not have permission to view the ban list.");

                const bans = await guild.bans.fetch().catch((err) => {
                    console.error("❌ Failed to fetch ban list:", err.message);
                    return null;
                });

                if (!bans) return interaction.editReply("❌ I couldn't fetch the ban list. Check my permissions.");
                if (!bans.size) return interaction.editReply("✅ There are no banned users.");

                const lines = bans
                    .map((ban) => `**${ban.user.tag}** (\`${ban.user.id}\`)${ban.reason ? ` - ${ban.reason}` : ''}`)
                    .slice(0, 20);

                const embed = createEmbed({
                    title: `🔨 Ban List (${bans.size})`,
                    description: lines.join('\n'),
                    footer: bans.size > 20 ? 'Showing the first 20 bans' : 'OsQarek\'s Universe',
                    timestamp: false,
                });

                return interaction.editReply({ embeds: [embed] });
            }
            if (commandName === 'diceroll') {
                const roll = Math.floor(Math.random() * 6) + 1;
                return interaction.editReply(`🎲 The universe rolled a **${roll}**!`);
            }
            if (commandName === 'randomletter') {
                const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
                let result = "";
                for (let i = 0; i < 3; i++) {
                    result += letters[Math.floor(Math.random() * letters.length)];
                }

                const signalEmbed = createEmbed({
                    title: '🛰️ Incoming Transmission',
                    description: `The universe sent a 3-letter signal: **${result}**`,
                    footer: "OsQarek's Universe • Signal Received",
                    timestamp: false,
                });

                return interaction.editReply({ embeds: [signalEmbed] });
            }
            if (commandName === 'fun') {
                if (db.funEnabled === false) return interaction.editReply('🚫 The Fun module is currently disabled.');
                const subcommand = interaction.options.getSubcommand();

                switch (subcommand) {
                    case 'joke':
                    case 'dadjoke': {
                        const response = await fetch('https://icanhazdadjoke.com/', {
                            headers: { 'Accept': 'application/json' }
                        });
                        const data = await response.json();
                        return interaction.editReply(data.joke);
                    }

                    case 'fact': {
                        const response = await fetch('https://uselessfacts.jsph.pl/random.json?language=en');
                        const data = await response.json();
                        return interaction.editReply(data.text);
                    }

                    case 'cat': {
                        const response = await fetch('https://api.thecatapi.com/v1/images/search');
                        const data = await response.json();
                        return interaction.editReply(data[0].url);
                    }

                    case 'dog': {
                        const response = await fetch('https://dog.ceo/api/breeds/image/random');
                        const data = await response.json();
                        return interaction.editReply(data.message);
                    }

                    case 'coinflip': {
                        const result = Math.random() < 0.5 ? 'Heads' : 'Tails';
                        return interaction.editReply(`🪙 The coin landed on: **${result}**!`);
                    }

                    case 'diceroll': {
                        const roll = Math.floor(Math.random() * 6) + 1;
                        return interaction.editReply(`🎲 The universe rolled a **${roll}**!`);
                    }

                    case 'randomletter': {
                        const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
                        let result = "";
                        for (let i = 0; i < 3; i++) {
                            result += letters[Math.floor(Math.random() * letters.length)];
                        }

                        const signalEmbed = createEmbed({
                            title: '🛰️ Incoming Transmission',
                            description: `The universe sent a 3-letter signal: **${result}**`,
                            footer: "OsQarek's Universe • Signal Received",
                            timestamp: false,
                        });

                        return interaction.editReply({ embeds: [signalEmbed] });
                    }
                }
            }
            if (commandName === 'osqareksocials') {
                const socialEmbed = createEmbed({
                    title: '🔗 Official OsQarek Links',
                    description: 'Stay connected with the OsQarek across all platforms!',
                    thumbnail: client.user.displayAvatarURL(),
                    footer: 'OsQarek\'s Universe • Official Socials',
                    timestamp: false,
                    fields: [
                        { name: '🎮 Roblox', value: '[Follow OsQarek on Roblox!](https://www.roblox.com/users/3232149484/profile?friendshipSourceType=PlayerSearch)', inline: true },
                        { name: '🏰 OsQarek\'s Universe', value: '[Play the Game](https://www.roblox.com/games/122256355143828/OsQareks-Universe)', inline: true },
                        { name: '📺 YouTube', value: '[Subscribe](https://www.youtube.com/channel/UCzbWsgIRlrg1yTzD1SwsBAw)', inline: true },
                        { name: '🐦 Twitter', value: '[Follow](https://x.com/OQarek)', inline: true },
                        { name: '📸 Instagram', value: '[Follow](https://www.instagram.com/oscarek2304/)', inline: true },
                        { name: '🎵 Spotify', value: '[Listen](https://open.spotify.com/artist/1pJNyBvcufHketSgMj3upF?si=2c403446d85648cc)', inline: true },
                    ],
                });

                await interaction.editReply({ embeds: [socialEmbed] });
            }

            if (commandName === 'slowmode' && isMod) {
                const seconds = options.getInteger('seconds');
                await channel.setRateLimitPerUser(seconds);

                logAction(guild, '⏳ Slowmode', `**Channel:** ${channel}\n**Set to:** ${seconds}s\n**Moderator:** ${user.tag}`, 0x3498DB);
                return interaction.editReply(`✅ Slowmode set to **${seconds}s**.`);
            }

            // --- POLLS ---
            if (commandName === 'poll') {
                if (db.utilitiesEnabled === false) return interaction.editReply('🚫 The Utilities module is currently disabled.');
                const question = interaction.options.getString('question');
                const pollEmbed = new EmbedBuilder()
                    .setTitle('📊 New Poll')
                    .setDescription(question)
                    .setColor(0x9B59B6)
                    .setFooter({ text: `Asked by ${interaction.user.username}` });

                const message = await interaction.editReply({ embeds: [pollEmbed], fetchReply: true });
                await message.react('👍');
                await message.react('👎');
            }

            if (commandName === 'quiz' && options.getSubcommand() === 'create') {
                if (db.quizEnabled === false) return interaction.editReply('🚫 The Quiz module is currently disabled.');
                // 1. Check if user is banned from quizzes
                if (db.quizBanned && db.quizBanned.includes(user.id)) {
                    return interaction.editReply("❌ You are banned from creating quizzes.");
                }

                const name = options.getString('name').toLowerCase();
                const question = options.getString('question');
                const answer = options.getString('answer');

                // 2. Ensure the quiz database object exists
                if (!db.customQuizzes) db.customQuizzes = {};
                if (!db.customQuizzes[name]) db.customQuizzes[name] = [];

                // 3. Add to DB as unapproved (approved: false)
                db.customQuizzes[name].push({
                    question,
                    answer,
                    creator: user.id,
                    approved: false
                });
                await db.save();

                // 4. Build the Review Embed for Staff
                const reviewEmbed = new EmbedBuilder()
                    .setTitle("📝 New Quiz Submission")
                    .setColor(0xF1C40F)
                    .addFields(
                        { name: "Quiz Name", value: name, inline: true },
                        { name: "Creator", value: `<@${user.id}>`, inline: true },
                        { name: "Question", value: question },
                        { name: "Answer", value: `||${answer}||` }
                    )
                    .setFooter({ text: "Use buttons below to moderate this question." })
                    .setTimestamp();

                const buttons = new ActionRowBuilder().addComponents(
                    new ButtonBuilder().setCustomId(`qapp_approve_${name}_${user.id}`).setLabel('Approve').setStyle(ButtonStyle.Success),
                    new ButtonBuilder().setCustomId(`qapp_deny_${name}_${user.id}`).setLabel('Deny').setStyle(ButtonStyle.Danger),
                    new ButtonBuilder().setCustomId(`qapp_ban_${name}_${user.id}`).setLabel('Ban Creator').setStyle(ButtonStyle.Secondary)
                );

                // 5. Send to Mod Log and Check for Channel
                const logChanId = db.loaChannel;
                const logChan = logChanId ? guild.channels.cache.get(logChanId) : null;

                if (logChan) {
                    await logChan.send({ embeds: [reviewEmbed], components: [buttons] }).catch(err => {
                        console.error("Failed to send to Mod Log:", err);
                    });
                    return interaction.editReply("✅ Question submitted! Staff will review it in the Mod Log.");
                } else {
                    // Fallback: If Mod Log isn't set, we notify the user but still save it
                    return interaction.editReply("⚠️ Question saved, but the Mod Log channel is not set! Staff cannot approve this yet.");
                }
            }

            if (commandName === 'quiz' && options.getSubcommand() === 'start') {
                const name = options.getString('name').toLowerCase();
                const shuffle = options.getBoolean('shuffle');

                // 1. Check if the quiz exists at all
                if (!db.customQuizzes || !db.customQuizzes[name]) {
                    return interaction.editReply("❌ That quiz doesn't exist.");
                }

                // 2. Filter for ONLY approved questions
                let quizData = db.customQuizzes[name].filter(q => q.approved === true);

                // 3. Check if there are any approved questions to play
                if (quizData.length === 0) {
                    return interaction.editReply("❌ This quiz has no approved questions yet. Please wait for staff to review them!");
                }

                // 4. Shuffle if requested
                if (shuffle) quizData = quizData.sort(() => Math.random() - 0.5);

                await interaction.editReply(`🎯 Starting quiz: **${name}**! Check the channel below.`);

                let score = 0;
                const filter = m => m.author.id === user.id;

                // Game Loop
                for (const [index, q] of quizData.entries()) {
                    const embed = new EmbedBuilder()
                        .setTitle(`Quiz: ${name}`)
                        .setDescription(`**Question ${index + 1}:**\n${q.question}`)
                        .setFooter({ text: `Score: ${score} | Type your answer in the chat!` })
                        .setColor(0x3498DB);

                    await interaction.channel.send({ content: `<@${user.id}>`, embeds: [embed] });

                    try {
                        // Wait 15 seconds for an answer
                        const collected = await interaction.channel.awaitMessages({
                            filter,
                            max: 1,
                            time: 15000,
                            errors: ['time']
                        });

                        const userAns = collected.first().content.toLowerCase().trim();
                        if (userAns === q.answer.toLowerCase().trim()) {
                            score++;
                            await interaction.channel.send("✅ **Correct!**");
                        } else {
                            await interaction.channel.send(`❌ **Wrong!** The correct answer was: \`${q.answer}\``);
                        }
                    } catch (e) {
                        await interaction.channel.send(`⏰ **Time's up!** The answer was: \`${q.answer}\``);
                    }
                }

                const finalEmbed = new EmbedBuilder()
                    .setTitle("🏁 Quiz Complete!")
                    .setDescription(`${user.username}, you finished **${name}** with a score of **${score}/${quizData.length}**!`)
                    .setColor(0x2ECC71);

                return interaction.channel.send({ embeds: [finalEmbed] });
            }

            if (commandName === 'quiz' && options.getSubcommand() === 'list') {
                const quizzes = Object.keys(db.customQuizzes || {});
                if (quizzes.length === 0) return interaction.editReply("📚 No custom quizzes found.");

                const list = quizzes.map(q => `• **${q}** (${db.customQuizzes[q].length} questions)`).join('\n');
                const embed = new EmbedBuilder()
                    .setTitle("📚 Available Quizzes")
                    .setDescription(list)
                    .setColor(0x3498DB);

                return interaction.editReply({ embeds: [embed] });
            }
            // --- DELETE ENTIRE QUIZ ---
            if (commandName === 'quiz' && options.getSubcommand() === 'delete') {
                const name = interaction.options.getString('name').toLowerCase();
                if (!db.customQuizzes?.[name]) return interaction.editReply("❌ Quiz not found.");

                delete db.customQuizzes[name];
                await db.save();
                await interaction.editReply(`🗑️ Entire quiz **${name}** and all its questions have been deleted.`);
            }
            // --- 4. RECORDS & NOTES ---
if (commandName === 'warn' && options.getSubcommand() === 'delete') {
    if (!isMod) return interaction.editReply("❌ You need **Moderator+** to use this.");
    const target = options.getUser('target');

    const userCases = db.cases.filter(c => c.userId === target.id);
    if (userCases.length === 0) {
        return interaction.editReply("❌ That user has no cases to remove.");
    }

    const lastCaseIndex = db.cases.map(c => c.userId).lastIndexOf(target.id);
    db.cases.splice(lastCaseIndex, 1);

    db.offences[target.id] = db.cases.filter(c => c.userId === target.id).length;

    await db.save();
    logAction(guild, '➖ Warn Removed', `User: ${target.tag}\nMod: ${user.tag}`);
    return interaction.editReply("✅ Removed 1 offence and deleted the most recent case.");
}
if (commandName === 'warn' && options.getSubcommand() === 'clear') {
                if (!isAtLeastAdmin) return interaction.editReply("❌ You need **Administrator+** to use this.");
                const target = options.getUser('target'); db.offences[target.id] = 0; await db.save();
                logAction(guild, '♻️ Warns Cleared', `User: ${target.tag}\nMod: ${user.tag}`);
                return interaction.editReply("✅ Cleared all offences.");
            }
            if (commandName === 'warn' && options.getSubcommandGroup(false) === 'offense' && options.getSubcommand() === 'clear') {
                if (!isAtLeastAdmin) return interaction.editReply("❌ You need **Administrator+** to use this.");
                const target = options.getUser('target');
                db.offences[target.id] = 0;
                await db.save();
                logAction(guild, '♻️ Offence Count Cleared', `User: ${target.tag}\nMod: ${user.tag}`);
                return interaction.editReply(`✅ Cleared **${target.tag}**'s offence count. Their case history has been kept.`);
            }
            if (commandName === 'notes' && options.getSubcommand() === 'add' && isTrial) {
                const target = options.getUser('target'); if (!db.notes[target.id]) db.notes[target.id] = [];
                db.notes[target.id].push({ text: options.getString('note'), mod: user.tag });
                await db.save(); return interaction.editReply("✅ Note added.");
            }
            if (commandName === 'notes' && options.getSubcommand() === 'view' && isTrial) {
                const target = options.getUser('target');
                const list = (db.notes[target.id] || []).map((n, i) => `**#${i + 1}** ${n.text} (${n.mod})`).join('\n') || "None";
                return interaction.editReply({ embeds: [new EmbedBuilder().setTitle(`Notes: ${target.tag}`).setDescription(list)] });
            }
            if (commandName === 'quiz' && options.getSubcommand() === 'ban') {
                // Check for Admin permissions (or use your existing mod check logic)
                if (!interaction.member.permissions.has(PermissionFlagsBits.Administrator)) {
                    return interaction.editReply("❌ You don't have permission to use this command.");
                }

                const target = interaction.options.getUser('target');
                const status = interaction.options.getBoolean('status');

                if (!db.quizBanned) db.quizBanned = [];

                if (status) {
                    if (!db.quizBanned.includes(target.id)) {
                        db.quizBanned.push(target.id);
                        await db.save();
                    }
                    await interaction.editReply(`🚫 **${target.username}** has been banned from creating quizzes.`);
                } else {
                    db.quizBanned = db.quizBanned.filter(id => id !== target.id);
                    await db.save();
                    await interaction.editReply(`✅ **${target.username}** is no longer banned from creating quizzes.`);
                }
            }
            if (commandName === 'notes' && options.getSubcommand() === 'delete' && isTrial) {
                const target = options.getUser('target'); const idx = options.getInteger('index') - 1;
                if (db.notes[target.id]?.[idx]) { db.notes[target.id].splice(idx, 1); await db.save(); return interaction.editReply("✅ Deleted."); }
                return interaction.editReply("❌ Not found.");
            }
            if (commandName === 'warn' && options.getSubcommand() === 'offences') {
                const target = options.getUser('target') || user;
                return interaction.editReply(`📊 ${target.tag} has **${db.offences[target.id] || 0}** offences.`);
            }
            if (commandName === 'quiz' && options.getSubcommand() === 'trivia' && options.getString('type') === 'states') {
                let statePool = [
                    { name: 'Alabama', code: 'al', flag: 'https://flagcdn.com/w320/us-al.png' },
                    { name: 'Alaska', code: 'ak', flag: 'https://flagcdn.com/w320/us-ak.png' },
                    { name: 'Arizona', code: 'az', flag: 'https://flagcdn.com/w320/us-az.png' },
                    { name: 'Arkansas', code: 'ar', flag: 'https://flagcdn.com/w320/us-ar.png' },
                    { name: 'California', code: 'ca', flag: 'https://flagcdn.com/w320/us-ca.png' },
                    { name: 'Colorado', code: 'co', flag: 'https://flagcdn.com/w320/us-co.png' },
                    { name: 'Connecticut', code: 'ct', flag: 'https://flagcdn.com/w320/us-ct.png' },
                    { name: 'Delaware', code: 'de', flag: 'https://flagcdn.com/w320/us-de.png' },
                    { name: 'Florida', code: 'fl', flag: 'https://flagcdn.com/w320/us-fl.png' },
                    { name: 'Georgia', code: 'ga', flag: 'https://flagcdn.com/w320/us-ga.png' },
                    { name: 'Hawaii', code: 'hi', flag: 'https://flagcdn.com/w320/us-hi.png' },
                    { name: 'Idaho', code: 'id', flag: 'https://flagcdn.com/w320/us-id.png' },
                    { name: 'Illinois', code: 'il', flag: 'https://flagcdn.com/w320/us-il.png' },
                    { name: 'Indiana', code: 'in', flag: 'https://flagcdn.com/w320/us-in.png' },
                    { name: 'Iowa', code: 'ia', flag: 'https://flagcdn.com/w320/us-ia.png' },
                    { name: 'Kansas', code: 'ks', flag: 'https://flagcdn.com/w320/us-ks.png' },
                    { name: 'Kentucky', code: 'ky', flag: 'https://flagcdn.com/w320/us-ky.png' },
                    { name: 'Louisiana', code: 'la', flag: 'https://flagcdn.com/w320/us-la.png' },
                    { name: 'Maine', code: 'me', flag: 'https://flagcdn.com/w320/us-me.png' },
                    { name: 'Maryland', code: 'md', flag: 'https://flagcdn.com/w320/us-md.png' },
                    { name: 'Massachusetts', code: 'ma', flag: 'https://flagcdn.com/w320/us-ma.png' },
                    { name: 'Michigan', code: 'mi', flag: 'https://flagcdn.com/w320/us-mi.png' },
                    { name: 'Minnesota', code: 'mn', flag: 'https://flagcdn.com/w320/us-mn.png' },
                    { name: 'Mississippi', code: 'ms', flag: 'https://flagcdn.com/w320/us-ms.png' },
                    { name: 'Missouri', code: 'mo', flag: 'https://flagcdn.com/w320/us-mo.png' },
                    { name: 'Montana', code: 'mt', flag: 'https://flagcdn.com/w320/us-mt.png' },
                    { name: 'Nebraska', code: 'ne', flag: 'https://flagcdn.com/w320/us-ne.png' },
                    { name: 'Nevada', code: 'nv', flag: 'https://flagcdn.com/w320/us-nv.png' },
                    { name: 'New Hampshire', code: 'nh', flag: 'https://flagcdn.com/w320/us-nh.png' },
                    { name: 'New Jersey', code: 'nj', flag: 'https://flagcdn.com/w320/us-nj.png' },
                    { name: 'New Mexico', code: 'nm', flag: 'https://flagcdn.com/w320/us-nm.png' },
                    { name: 'New York', code: 'ny', flag: 'https://flagcdn.com/w320/us-ny.png' },
                    { name: 'North Carolina', code: 'nc', flag: 'https://flagcdn.com/w320/us-nc.png' },
                    { name: 'North Dakota', code: 'nd', flag: 'https://flagcdn.com/w320/us-nd.png' },
                    { name: 'Ohio', code: 'oh', flag: 'https://flagcdn.com/w320/us-oh.png' },
                    { name: 'Oklahoma', code: 'ok', flag: 'https://flagcdn.com/w320/us-ok.png' },
                    { name: 'Oregon', code: 'or', flag: 'https://flagcdn.com/w320/us-or.png' },
                    { name: 'Pennsylvania', code: 'pa', flag: 'https://flagcdn.com/w320/us-pa.png' },
                    { name: 'Rhode Island', code: 'ri', flag: 'https://flagcdn.com/w320/us-ri.png' },
                    { name: 'South Carolina', code: 'sc', flag: 'https://flagcdn.com/w320/us-sc.png' },
                    { name: 'South Dakota', code: 'sd', flag: 'https://flagcdn.com/w320/us-sd.png' },
                    { name: 'Tennessee', code: 'tn', flag: 'https://flagcdn.com/w320/us-tn.png' },
                    { name: 'Texas', code: 'tx', flag: 'https://flagcdn.com/w320/us-tx.png' },
                    { name: 'Utah', code: 'ut', flag: 'https://flagcdn.com/w320/us-ut.png' },
                    { name: 'Vermont', code: 'vt', flag: 'https://flagcdn.com/w320/us-vt.png' },
                    { name: 'Virginia', code: 'va', flag: 'https://flagcdn.com/w320/us-va.png' },
                    { name: 'Washington', code: 'wa', flag: 'https://flagcdn.com/w320/us-wa.png' },
                    { name: 'West Virginia', code: 'wv', flag: 'https://flagcdn.com/w320/us-wv.png' },
                    { name: 'Wisconsin', code: 'wi', flag: 'https://flagcdn.com/w320/us-wi.png' },
                    { name: 'Wyoming', code: 'wy', flag: 'https://flagcdn.com/w320/us-wy.png' }
                ];

                let statesFinished = 0;
                let isGameActive = true;
                let sessionScores = {}; // Local score tracking

                await interaction.editReply({ content: "🏁 **The 50 State Marathon is starting!** Get ready..." });

                const showFinalResults = async () => {
                    const sorted = Object.entries(sessionScores)
                        .sort(([, a], [, b]) => b - a)
                        .slice(0, 5); // Get top 5

                    let scoreboard = sorted.length > 0
                        ? sorted.map(([id, score], index) => `**${index + 1}.** <@${id}> — ${score} points`).join('\n')
                        : "No one scored this time!";

                    const resultsEmbed = new EmbedBuilder()
                        .setTitle("🏆 Quiz Results")
                        .setDescription(`**Game Over!** Here is how you did:\n\n${scoreboard}`)
                        .setColor(0xF1C40F)
                        .setFooter({ text: `Total States Covered: ${statesFinished}/50` });

                    await interaction.channel.send({ embeds: [resultsEmbed] });
                };

                const startNewRound = async () => {
                    if (!isGameActive) return await showFinalResults();

                    if (statePool.length === 0) {
                        isGameActive = false;
                        await interaction.channel.send("🏆 **The Marathon is complete!** All 50 states found.");
                        return await showFinalResults();
                    }

                    const randomIndex = Math.floor(Math.random() * statePool.length);
                    const state = statePool[randomIndex];
                    statePool.splice(randomIndex, 1);

                    statesFinished++;

                    const quizEmbed = new EmbedBuilder()
                        .setTitle(`🏁 State Quiz (${statesFinished}/50)`)
                        .setDescription('**Which state does this flag belong to?**\nYou have 60 seconds!')
                        .setImage(state.flag)
                        .setColor(0x3498DB);

                    await interaction.channel.send({ embeds: [quizEmbed] });

                    const filter = m => {
                        const guess = m.content.toLowerCase();
                        if (guess === 'stop quiz') return true;
                        return guess === state.name.toLowerCase() || guess === state.code.toLowerCase();
                    };

                    const collector = interaction.channel.createMessageCollector({ filter, time: 60000 });
                    let answered = false;

                    collector.on('collect', async m => {
                        if (m.content.toLowerCase() === 'stop quiz') {
                            isGameActive = false;
                            await m.reply("🛑 **Quiz stopped.** Calculating final scores...");
                            collector.stop();
                            return;
                        }

                        answered = true;

                        // Session tracking
                        sessionScores[m.author.id] = (sessionScores[m.author.id] || 0) + 1;

                        // Database tracking
                        if (!db.stats[m.author.id]) db.stats[m.author.id] = { count: 0, triviaPoints: 0 };
                        db.stats[m.author.id].triviaPoints = (db.stats[m.author.id].triviaPoints || 0) + 1;
                        await db.save();

                        await m.reply(`🌟 **Correct!** It was **${state.name}**. Next round starting...`);
                        collector.stop();
                    });

                    collector.on('end', async () => {
                        if (!isGameActive) return;

                        if (!answered) {
                            await interaction.channel.send(`⏰ **Time's up!** The answer was **${state.name}**. Moving on...`);
                        }
                        setTimeout(startNewRound, 2000);
                    });
                };

                startNewRound();
            }
            if (commandName === 'quiz' && options.getSubcommand() === 'trivia' && options.getString('type') === 'countries') {
                let countryPool = [
                    // --- EASY / WELL KNOWN ---
                    { name: 'United States', code: 'us', flag: 'https://flagcdn.com/w320/us.png' },
                    { name: 'United Kingdom', code: 'gb', flag: 'https://flagcdn.com/w320/gb.png' },
                    { name: 'Canada', code: 'ca', flag: 'https://flagcdn.com/w320/ca.png' },
                    { name: 'France', code: 'fr', flag: 'https://flagcdn.com/w320/fr.png' },
                    { name: 'Germany', code: 'de', flag: 'https://flagcdn.com/w320/de.png' },
                    { name: 'Japan', code: 'jp', flag: 'https://flagcdn.com/w320/jp.png' },
                    { name: 'Brazil', code: 'br', flag: 'https://flagcdn.com/w320/br.png' },
                    { name: 'Australia', code: 'au', flag: 'https://flagcdn.com/w320/au.png' },
                    { name: 'Italy', code: 'it', flag: 'https://flagcdn.com/w320/it.png' },
                    { name: 'Mexico', code: 'mx', flag: 'https://flagcdn.com/w320/mx.png' },
                    { name: 'South Korea', code: 'kr', flag: 'https://flagcdn.com/w320/kr.png' },
                    { name: 'China', code: 'cn', flag: 'https://flagcdn.com/w320/cn.png' },
                    { name: 'India', code: 'in', flag: 'https://flagcdn.com/w320/in.png' },
                    { name: 'Spain', code: 'es', flag: 'https://flagcdn.com/w320/es.png' },
                    { name: 'Argentina', code: 'ar', flag: 'https://flagcdn.com/w320/ar.png' },
                    { name: 'Greece', code: 'gr', flag: 'https://flagcdn.com/w320/gr.png' },
                    { name: 'Turkey', code: 'tr', flag: 'https://flagcdn.com/w320/tr.png' },
                    { name: 'Switzerland', code: 'ch', flag: 'https://flagcdn.com/w320/ch.png' },
                    { name: 'Sweden', code: 'se', flag: 'https://flagcdn.com/w320/se.png' },
                    { name: 'Egypt', code: 'eg', flag: 'https://flagcdn.com/w320/eg.png' },

                    // --- MEDIUM ---
                    { name: 'Vietnam', code: 'vn', flag: 'https://flagcdn.com/w320/vn.png' },
                    { name: 'Norway', code: 'no', flag: 'https://flagcdn.com/w320/no.png' },
                    { name: 'Poland', code: 'pl', flag: 'https://flagcdn.com/w320/pl.png' },
                    { name: 'Ukraine', code: 'ua', flag: 'https://flagcdn.com/w320/ua.png' },
                    { name: 'Iceland', code: 'is', flag: 'https://flagcdn.com/w320/is.png' },
                    { name: 'New Zealand', code: 'nz', flag: 'https://flagcdn.com/w320/nz.png' },
                    { name: 'Portugal', code: 'pt', flag: 'https://flagcdn.com/w320/pt.png' },
                    { name: 'Thailand', code: 'th', flag: 'https://flagcdn.com/w320/th.png' },
                    { name: 'South Africa', code: 'za', flag: 'https://flagcdn.com/w320/za.png' },
                    { name: 'Ireland', code: 'ie', flag: 'https://flagcdn.com/w320/ie.png' },
                    { name: 'Jamaica', code: 'jm', flag: 'https://flagcdn.com/w320/jm.png' },
                    { name: 'Finland', code: 'fi', flag: 'https://flagcdn.com/w320/fi.png' },
                    { name: 'Morocco', code: 'ma', flag: 'https://flagcdn.com/w320/ma.png' },
                    { name: 'Israel', code: 'il', flag: 'https://flagcdn.com/w320/il.png' },

                    // --- DIFFICULT / TERRITORIES ---
                    { name: 'Bhutan', code: 'bt', flag: 'https://flagcdn.com/w320/bt.png' },
                    { name: 'Kazakhstan', code: 'kz', flag: 'https://flagcdn.com/w320/kz.png' },
                    { name: 'Eswatini', code: 'sz', flag: 'https://flagcdn.com/w320/sz.png' },
                    { name: 'Kiribati', code: 'ki', flag: 'https://flagcdn.com/w320/ki.png' },
                    { name: 'Seychelles', code: 'sc', flag: 'https://flagcdn.com/w320/sc.png' },
                    { name: 'Saint Lucia', code: 'lc', flag: 'https://flagcdn.com/w320/lc.png' },
                    { name: 'Grenada', code: 'gd', flag: 'https://flagcdn.com/w320/gd.png' },
                    { name: 'Greenland', code: 'gl', flag: 'https://flagcdn.com/w320/gl.png' },
                    { name: 'Faroe Islands', code: 'fo', flag: 'https://flagcdn.com/w320/fo.png' },
                    { name: 'Guam', code: 'gu', flag: 'https://flagcdn.com/w320/gu.png' },
                    { name: 'French Polynesia', code: 'pf', flag: 'https://flagcdn.com/w320/pf.png' },
                    { name: 'Gibraltar', code: 'gi', flag: 'https://flagcdn.com/w320/gi.png' },
                    { name: 'American Samoa', code: 'as', flag: 'https://flagcdn.com/w320/as.png' },
                    { name: 'Isle of Man', code: 'im', flag: 'https://flagcdn.com/w320/im.png' },
                    { name: 'Curacao', code: 'cw', flag: 'https://flagcdn.com/w320/cw.png' },
                    { name: 'Aruba', code: 'aw', flag: 'https://flagcdn.com/w320/aw.png' }
                ];

                let roundsFinished = 0;
                let isGameActive = true;
                let sessionScores = {};

                await interaction.editReply({ content: "🌍 **The Global Flag Marathon is starting!** Get ready..." });

                const startNewRound = async () => {
                    if (!isGameActive) return;

                    if (countryPool.length === 0) {
                        await interaction.channel.send("🏆 **The World Tour is over!** You finished all 50 locations.");
                        return showFinalResults();
                    }

                    const randomIndex = Math.floor(Math.random() * countryPool.length);
                    const country = countryPool[randomIndex];
                    countryPool.splice(randomIndex, 1);
                    roundsFinished++;

                    const quizEmbed = new EmbedBuilder()
                        .setTitle(`🌍 Country/Territory Quiz (${roundsFinished}/50)`)
                        .setDescription('**Which country or territory does this flag belong to?**\nYou have 60 seconds!')
                        .setImage(country.flag)
                        .setColor(0x2ECC71);

                    await interaction.channel.send({ embeds: [quizEmbed] });

                    const filter = m => {
                        const guess = m.content.toLowerCase();
                        return guess === 'stop quiz' || guess === country.name.toLowerCase() || guess === country.code.toLowerCase();
                    };

                    const collector = interaction.channel.createMessageCollector({ filter, time: 60000 });
                    let answered = false;

                    collector.on('collect', async m => {
                        if (m.content.toLowerCase() === 'stop quiz') {
                            isGameActive = false;
                            await m.reply("🛑 **Quiz stopped.** Showing final scores...");
                            collector.stop();
                            return;
                        }

                        answered = true;
                        sessionScores[m.author.id] = (sessionScores[m.author.id] || 0) + 1;

                        // Database tracking
                        if (!db.stats[m.author.id]) db.stats[m.author.id] = { count: 0, triviaPoints: 0 };
                        db.stats[m.author.id].triviaPoints++;
                        await db.save();

                        await m.reply(`🌟 **Correct!** It was **${country.name}** (${country.code.toUpperCase()}). Next round starting...`);
                        collector.stop();
                    });

                    collector.on('end', async () => {
                        if (!isGameActive) return showFinalResults();

                        if (!answered) {
                            await interaction.channel.send(`⏰ **Time's up!** The answer was **${country.name}**. Moving on...`);
                        }
                        setTimeout(startNewRound, 2000);
                    });
                };

                const showFinalResults = async () => {
                    const sorted = Object.entries(sessionScores)
                        .sort(([, a], [, b]) => b - a)
                        .slice(0, 5);

                    let scoreboard = sorted.length > 0
                        ? sorted.map(([id, score], index) => `**${index + 1}.** <@${id}> — ${score} points`).join('\n')
                        : "No one scored this time!";

                    const resultsEmbed = new EmbedBuilder()
                        .setTitle("🏆 Final Leaderboard")
                        .setDescription(scoreboard)
                        .setColor(0xF1C40F)
                        .setFooter({ text: `Total Locations: ${roundsFinished}/50` });

                    await interaction.channel.send({ embeds: [resultsEmbed] });
                };

                startNewRound();
            }
            if (commandName === 'quiz' && options.getSubcommand() === 'trivia' && options.getString('type') === 'canada') {
                let canadaPool = [
                    { name: 'Ontario', code: 'on', flag: 'https://upload.wikimedia.org/wikipedia/commons/thumb/8/88/Flag_of_Ontario.svg/320px-Flag_of_Ontario.svg.png' },
                    { name: 'Quebec', code: 'qc', flag: 'https://upload.wikimedia.org/wikipedia/commons/thumb/5/5f/Flag_of_Quebec.svg/320px-Flag_of_Quebec.svg.png' },
                    { name: 'Nova Scotia', code: 'ns', flag: 'https://upload.wikimedia.org/wikipedia/commons/thumb/c/c0/Flag_of_Nova_Scotia.svg/320px-Flag_of_Nova_Scotia.svg.png' },
                    { name: 'New Brunswick', code: 'nb', flag: 'https://upload.wikimedia.org/wikipedia/commons/thumb/f/fb/Flag_of_New_Brunswick.svg/320px-Flag_of_New_Brunswick.svg.png' },
                    { name: 'Manitoba', code: 'mb', flag: 'https://upload.wikimedia.org/wikipedia/commons/thumb/c/c4/Flag_of_Manitoba.svg/320px-Flag_of_Manitoba.svg.png' },
                    { name: 'British Columbia', code: 'bc', flag: 'https://upload.wikimedia.org/wikipedia/commons/thumb/b/b8/Flag_of_British_Columbia.svg/320px-Flag_of_British_Columbia.svg.png' },
                    { name: 'Prince Edward Island', code: 'pe', flag: 'https://upload.wikimedia.org/wikipedia/commons/thumb/d/d7/Flag_of_Prince_Edward_Island.svg/320px-Flag_of_Prince_Edward_Island.svg.png' },
                    { name: 'Saskatchewan', code: 'sk', flag: 'https://upload.wikimedia.org/wikipedia/commons/thumb/b/bb/Flag_of_Saskatchewan.svg/320px-Flag_of_Saskatchewan.svg.png' },
                    { name: 'Alberta', code: 'ab', flag: 'https://upload.wikimedia.org/wikipedia/commons/thumb/f/f5/Flag_of_Alberta.svg/320px-Flag_of_Alberta.svg.png' },
                    { name: 'Newfoundland and Labrador', code: 'nl', flag: 'https://upload.wikimedia.org/wikipedia/commons/thumb/d/dd/Flag_of_Newfoundland_and_Labrador.svg/320px-Flag_of_Newfoundland_and_Labrador.svg.png' },
                    { name: 'Northwest Territories', code: 'nt', flag: 'https://upload.wikimedia.org/wikipedia/commons/thumb/c/c1/Flag_of_the_Northwest_Territories.svg/320px-Flag_of_the_Northwest_Territories.svg.png' },
                    { name: 'Yukon', code: 'yt', flag: 'https://upload.wikimedia.org/wikipedia/commons/thumb/6/69/Flag_of_Yukon.svg/320px-Flag_of_Yukon.svg.png' },
                    { name: 'Nunavut', code: 'nu', flag: 'https://upload.wikimedia.org/wikipedia/commons/thumb/9/90/Flag_of_Nunavut.svg/320px-Flag_of_Nunavut.svg.png' }
                ].sort(() => Math.random() - 0.5);

                let roundsFinished = 0;
                let isGameActive = true;
                let sessionScores = {};

                await interaction.editReply({ content: "🇨🇦 **The Canadian Sprint is starting!** (13 Rounds)" });

                const startNewRound = async () => {
                    if (!isGameActive) return;

                    if (canadaPool.length === 0) {
                        await interaction.channel.send("🏆 **Sprint complete!**");
                        return showFinalResults();
                    }

                    const current = canadaPool.shift();
                    roundsFinished++;

                    const quizEmbed = new EmbedBuilder()
                        .setTitle(`🇨🇦 Canada Quiz (${roundsFinished}/13)`)
                        .setDescription('**Identify this Province or Territory!**')
                        .setImage(current.flag)
                        .setColor(0xFF0000);

                    await interaction.channel.send({ embeds: [quizEmbed] });

                    const filter = m => {
                        const guess = m.content.toLowerCase();
                        return guess === 'stop quiz' || guess === current.name.toLowerCase() || guess === current.code.toLowerCase();
                    };

                    const collector = interaction.channel.createMessageCollector({ filter, time: 60000 });
                    let answered = false;

                    collector.on('collect', async m => {
                        if (m.content.toLowerCase() === 'stop quiz') {
                            isGameActive = false;
                            await m.reply("🛑 **Quiz stopped.**");
                            collector.stop();
                            return;
                        }

                        answered = true;
                        sessionScores[m.author.id] = (sessionScores[m.author.id] || 0) + 1;

                        if (!db.stats[m.author.id]) db.stats[m.author.id] = { count: 0, triviaPoints: 0 };
                        db.stats[m.author.id].triviaPoints++;
                        await db.save();

                        await m.reply(`🌟 **Correct!** That was **${current.name}**. Next one...`);
                        collector.stop();
                    });

                    collector.on('end', async () => {
                        if (!isGameActive) return showFinalResults();
                        if (!answered) {
                            await interaction.channel.send(`⏰ **Time's up!** The answer was **${current.name}**.`);
                        }
                        setTimeout(startNewRound, 2000);
                    });
                };

                const showFinalResults = async () => {
                    const sorted = Object.entries(sessionScores)
                        .sort(([, a], [, b]) => b - a)
                        .slice(0, 5);

                    let scoreboard = sorted.length > 0
                        ? sorted.map(([id, score], index) => `**${index + 1}.** <@${id}> — ${score} points`).join('\n')
                        : "No points this round!";

                    const resultsEmbed = new EmbedBuilder()
                        .setTitle("🏆 Final Canadian Standings")
                        .setDescription(scoreboard)
                        .setColor(0xF1C40F);

                    await interaction.channel.send({ embeds: [resultsEmbed] });
                };

                startNewRound();
            }
            if (commandName === 'stateleaderboard') {
                // Sort all users by their triviaPoints
                const sorted = Object.entries(db.stats)
                    .filter(([id, stats]) => stats.triviaPoints > 0)
                    .sort(([, a], [, b]) => b.triviaPoints - a.triviaPoints)
                    .slice(0, 10); // Top 10

                const lbEmbed = new EmbedBuilder()
                    .setTitle('🏆 State Quiz Leaderboard')
                    .setColor(0xF1C40F);

                let list = sorted.map(([id, stats], index) => {
                    return `**#${index + 1}** <@${id}> — \`${stats.triviaPoints}\` Points`;
                }).join('\n');

                lbEmbed.setDescription(list || "No points awarded yet. Start a quiz with `/statequiz`!");
                return interaction.editReply({ embeds: [lbEmbed] });
            }
            if (commandName === 'ship') {
                let u1 = interaction.options.getUser('user1');
                let u2 = interaction.options.getUser('user2');

                if (!u1 || !u2) {
                    const members = await interaction.channel.members.filter(m => !m.user.bot);
                    const randoms = members.random(2);
                    u1 = u1 || randoms[0].user;
                    u2 = u2 || randoms[1].user;
                }

                const lovePercent = Math.floor(Math.random() * 101);
                const shipEmbed = createEmbed({
                    title: '💖 Universe Matchmaker',
                    description: `**${u1.username}** & **${u2.username}**\n\n**Match:** ${lovePercent}%`,
                    color: lovePercent > 50 ? '#FF00FF' : BRAND_COLOR,
                });

                await interaction.editReply({ embeds: [shipEmbed] });
            }
            if (commandName === 'ask-rules') {
                const question = interaction.options.getString('question');

                // Updated Rules & Warning System Context for the AI
                const rulesText = `
            OsQarek’s Universe Rules:
            1. Respectful communication, no bullying.
            2. No spam (except in #spam).
            3. Respect privacy.
            4. No self-promotion (except in #self-promo).
            5. Follow Discord ToS.
            6. No NSFW.
            
            Warning System (Escalation Ladder):
            - 1st offence: Official Warn
            - 2nd offence: 10m mute
            - 3rd offence: 30m mute
            - 4th offence: Kick
            - 5th offence: Kick
            - 6th offence: 1d ban
            - 7th offence: Permanent ban
            `;

                const response = await hf.chatCompletion({
                    model: "Qwen/Qwen3.8-27B",
                    provider: "featherless-ai",
                    messages: [
                        {
                            role: "system",
                            content: `You are the Rules Assistant for OsQarek's Universe. Be helpful but firm. Use these rules and the specific warning ladder to answer: ${rulesText}`
                        },
                        { role: "user", content: question }
                    ]
                });

                // Added a small "Dark Neon" purple dot to identify AI responses
                await interaction.editReply(`🔮 **Universe AI:** ${response.choices[0].message.content}`);
            }
            if (commandName === 'reactionrole') {
                const text = interaction.options.getString('text');
                const role = interaction.options.getRole('role');
                const targetChannel = interaction.options.getChannel('channel');
                const time = interaction.options.getInteger('time');

                // Permissions Check
                if (!interaction.member.permissions.has(PermissionFlagsBits.ManageRoles)) {
                    console.log(`DEBUG: Role check failed for /${commandName}`);
                    return interaction.editReply("❌ Only higher-ups can distribute cosmic roles.");
                }
                console.log(`DEBUG: Role check passed for /${commandName}`);

                const roleEmbed = createEmbed({
                    title: '🌌 Universe Role Assignment',
                    description: text,
                    fields: [{ name: 'Role', value: `${role}`, inline: true }],
                });

                const row = new ActionRowBuilder().addComponents(
                    new ButtonBuilder()
                        .setCustomId(`rr_${role.id}`)
                        .setLabel(`Get ${role.name}`)
                        .setStyle(ButtonStyle.Primary)
                );

                const sentMessage = await targetChannel.send({ embeds: [roleEmbed], components: [row] });
                await interaction.editReply(`✅ Reaction role sent to ${targetChannel}!`);

                // Handle optional expiration timer
                if (time) {
                    setTimeout(async () => {
                        const disabledRow = new ActionRowBuilder().addComponents(
                            new ButtonBuilder()
                                .setCustomId(`expired_${role.id}`)
                                .setLabel('Expired')
                                .setStyle(ButtonStyle.Secondary)
                                .setDisabled(true)
                        );
                        await sentMessage.edit({ components: [disabledRow] }).catch(() => { });
                    }, time * 1000);
                }
            }

            if (commandName === 'warn' && options.getSubcommand() === 'view' && isTrial) {
                const target = options.getUser('target');

                const userCases = (db.cases || []).filter(c => c.userId === target.id);

                const history = userCases.map(c => {
                    let caseTime = null;

                    const possibleFields = [c.timestamp, c.createdAt, c.date, c.time, c.issuedAt];
                    for (const field of possibleFields) {
                        if (field && !isNaN(new Date(field).getTime())) {
                            caseTime = new Date(field).getTime();
                            break;
                        }
                    }

                    if (!caseTime) {
                        const timeKey = Object.keys(c).find(k => k.toLowerCase().includes('time') || k.toLowerCase().includes('date'));
                        if (timeKey && !isNaN(new Date(c[timeKey]).getTime())) {
                            caseTime = new Date(c[timeKey]).getTime();
                        }
                    }

                    if (caseTime) {
                        const unixSeconds = Math.floor(caseTime / 1000);
                        // Changed from :R to :f for the exact date and time
                        return `#${c.id} [${c.type.toUpperCase()}] ${c.reason} — <t:${unixSeconds}:f>`;
                    } else {
                        return `#${c.id} [${c.type.toUpperCase()}] ${c.reason} — *(No date logged)*`;
                    }
                }).join('\n') || "No history found for this user.";

                const embed = new EmbedBuilder()
                    .setTitle(`📜 Infraction History: ${target.username}`)
                    .setDescription(history)
                    .setColor(userCases.length > 0 ? 0xE74C3C : 0x2ECC71)
                    .setTimestamp();

                return interaction.editReply({ embeds: [embed] });
            }

            if (commandName === 'apply') {
                // --- TOGGLE CHECK ---
                if (db.disabledCommands && db.disabledCommands.includes('apply')) {
                    return interaction.editReply("❌ **Applications are currently closed.** Please check back later!");
                }

                const applyEmbed = new EmbedBuilder()
                    .setTitle('📝 Staff Application')
                    .setDescription(
                        "We are always looking for dedicated members to join the **OsQarek's Universe** team!\n\n" +
                        "**Requirements:**\n" +
                        "• Must be 13+ years old.\n" +
                        "• Must be active in the community.\n" +
                        "• Must have a positive attitude and willingness to help others.\n" +
                        "• Must be at least level 10\n" +
                        "• Must have at least 1000 messages (do *g.m* to check).\n" +
                        "• Must be in the server for at least 2 weeks.\n" +
                        "• Must have under 3 warnings (Ping <@933260214097035276> or <@778819029041152010> to check.)\n"
                    )
                    .addFields({
                        name: '🔗 How to Apply',
                        value: '[Click here to open the Google Form](https://forms.gle/9M2CBRCdCsJZ6ytV8)'
                    })
                    .setColor(0x3498DB)
                    .setFooter({ text: 'Good luck with your application!' })
                    .setTimestamp();

                const row = new ActionRowBuilder().addComponents(
                    new ButtonBuilder()
                        .setLabel('Open Application')
                        .setURL('https://forms.gle/9M2CBRCdCsJZ6ytV8')
                        .setStyle(ButtonStyle.Link)
                );

                return interaction.editReply({ embeds: [applyEmbed], components: [row] });

            }
            if (commandName === 'case') {
                if (!isTrial) return interaction.editReply("❌ You need **Trial Moderator+** to use this.");
                const c = db.cases.find(x => x.id === options.getInteger('id'));
                if (!c) return interaction.editReply("❌ Case not found.");
                return interaction.editReply({ embeds: [new EmbedBuilder().setTitle(`Case #${c.id}`).addFields({ name: 'User', value: c.user }, { name: 'Reason', value: c.reason })] });
            }
            if (commandName === 'slowmode' && isMod) {
                const seconds = options.getInteger('seconds');
                await channel.setRateLimitPerUser(seconds);
                return interaction.editReply(`✅ Slowmode set to **${seconds}s**.`);
            }

            if (commandName === 'unmute' && isTrial) {
                const target = options.getMember('target');
                if (!target.communicationDisabledUntil) return interaction.editReply("❌ User is not muted.");
                await target.timeout(null);
                logAction(guild, '🔊 Unmute', `User: ${target.user.tag}\nMod: ${user.tag}`, 0x00FF00);
                return interaction.editReply(`🔊 Unmuted **${target.user.tag}**.`);
            }
            if (commandName === 'syncstats' && isAtLeastAdmin) {
                if (!interaction.deferred && !interaction.replied) {
                    await interaction.deferReply();
                }

                try {
                    const syncStartedAt = Date.now();
                    const runAudit = interaction.options.getBoolean('audit') || false;
                    const isDryRun = interaction.options.getBoolean('dryrun') || false;
                    const isDebug = interaction.options.getBoolean('debug') || false;

                    // 1. Calculate Start Timestamp (Last Monday)
                    const lastMonday = new Date();
                    lastMonday.setHours(0, 0, 0, 0);
                    const day = lastMonday.getDay();
                    const diff = (day === 0 ? 6 : day - 1);
                    lastMonday.setDate(lastMonday.getDate() - diff);
                    const startTimestamp = lastMonday.getTime();

                    const guild = interaction.guild;
                    const allMembers = await guild.members.fetch();
                    const ONE_WEEK_MS = 7 * 24 * 60 * 60 * 1000;

                    let auditLog = { kicked: 0, flagged: [], failed: 0, debugAges: [] };
                    let modeText = isDryRun ? '🧪 (Mode: Dry Run)' : (runAudit ? '🛡️ (Mode: Active Audit)' : '📊 (Mode: Stats Only)');

                    // Exclude the bot's own automated log channels from the scan — they're filled
                    // with bot-generated action-log embeds (not staff conversation), and on servers
                    // that have been running a while they can balloon into hundreds of thousands of
                    // messages, dwarfing every real channel and wrecking the ETA/scan time for zero
                    // useful signal (log entries are authored by the bot, not by staff members).
                    const excludedLogChannelIds = new Set([db.modLogChannel, db.chatLogChannel].filter(Boolean));

                    const channelsToScan = guild.channels.cache.filter(c =>
                        c.isTextBased() &&
                        c.permissionsFor(guild.members.me).has(['ViewChannel', 'ReadMessageHistory']) &&
                        !excludedLogChannelIds.has(c.id)
                    );
                    const totalChannelsToScan = channelsToScan.size;

                    // Small helper to render a millisecond duration as "Xm Ys" or "X.Ys"
                    const formatDuration = (ms) => {
                        const totalSeconds = Math.max(0, Math.floor(ms / 1000));
                        const minutes = Math.floor(totalSeconds / 60);
                        const remSeconds = totalSeconds % 60;
                        const tenths = Math.floor((ms % 1000) / 100);
                        return minutes > 0 ? `${minutes}m ${remSeconds}s` : `${remSeconds}.${tenths}s`;
                    };

                    // This now walks each channel's FULL history (to rebuild all-time stats), which
                    // takes much longer than a single Monday-to-now pass, so the old per-channel
                    // estimate is no longer accurate — this is a rough floor, not a real ETA. It gets
                    // replaced with a live, measured ETA once scanning actually starts (see below).
                    const estSeconds = Math.ceil(channelsToScan.size * 1.5);
                    const timeString = estSeconds < 60 ? `${estSeconds}s` : `${Math.floor(estSeconds / 60)}m ${estSeconds % 60}s`;

                    const skippedLogNote = excludedLogChannelIds.size > 0
                        ? ` (skipping ${excludedLogChannelIds.size} bot log channel${excludedLogChannelIds.size > 1 ? 's' : ''})`
                        : '';
                    await interaction.editReply(`🔍 **Syncing Universe System...** ${modeText}\nScanning **${channelsToScan.size}** channels${skippedLogNote} (full history). **ETA: at least ~${timeString}, likely longer.**`);

                    // 2. Security Audit Logic
                    for (const [id, member] of allMembers) {
                        if (member.user.bot || member.id === guild.ownerId) continue;
                        const accountAge = Date.now() - member.user.createdTimestamp;
                        const ageInDays = Math.floor(accountAge / (1000 * 60 * 60 * 24));

                        if (isDebug && auditLog.debugAges.length < 10) {
                            auditLog.debugAges.push(`${member.user.username}: ${ageInDays}d`);
                        }

                        if (accountAge < ONE_WEEK_MS) {
                            if (isDryRun) {
                                auditLog.flagged.push(`${member.user.tag} (${ageInDays}d)`);
                            } else if (runAudit) {
                                try {
                                    await member.send(`🛡️ **OsQarek's Universe: Security Audit**\nYour account is only ${ageInDays} days old. We require 7 days.`).catch(() => { });
                                    await member.kick(`Retroactive Audit: Account age (${ageInDays}d) < 7d`);
                                    auditLog.kicked++;
                                } catch (err) {
                                    auditLog.failed++;
                                }
                            }
                        }
                    }

                    // 3. Staff Message Sync (Updated to use lastMonday)
                    const staffIds = allMembers.filter(m =>
                        m.roles.cache.has('826829037136510986') ||
                        m.roles.cache.has('801828933800296478') || // Head Moderator
                        m.roles.cache.has('850513944329191445') || // Head Administrator
                        m.roles.cache.has('772558550555295794') ||
                        m.roles.cache.has('850513087399329823') ||
                        m.roles.cache.has('1511810524818440243') ||
                        m.roles.cache.has('771423764511981599')
                    ).map(m => m.id);

                    if (!db.stats) db.stats = {};
                    staffIds.forEach(id => {
                        if (!db.stats[id]) db.stats[id] = { count: 0, allTime: 0 };
                        db.stats[id].count = 0;
                        db.stats[id].allTime = 0;
                    });

                    // Scan the FULL history of every channel (not just back to last Monday)
                    // so we can rebuild both the weekly count and a true all-time count in one pass.
                    let scannedCount = 0;
                    let allTimeScannedCount = 0;
                    let channelsDone = 0;
                    let pagesFetched = 0; // one "page" = one 100-message fetch call, our real progress unit
                    let lastProgressEditAt = Date.now();
                    let skippedChannels = [];

                    // Discord.js has no built-in timeout on message fetches. On hosts with flaky
                    // egress to Discord, a single fetch can stall forever with no error and no
                    // resolution — the await just hangs, which freezes the whole sync (this is
                    // exactly what "stuck at page X for 30 minutes with no movement" looks like).
                    // Race every fetch against a hard timeout so a stalled request can't block us.
                    const FETCH_TIMEOUT_MS = 20000;
                    const MAX_RETRIES_PER_PAGE = 3;

                    // Persist progress every CLUSTER_SIZE channels instead of a single db.save()
                    // at the very end. A full-history scan over many channels can run for minutes;
                    // saving only once at the end means a crash/restart mid-scan (host flakiness,
                    // Discord API hiccups, etc.) loses everything accumulated so far. Saving in
                    // clusters bounds how much work can be lost to at most one cluster's worth.
                    const CLUSTER_SIZE = 5;
                    let lastSaveError = null;
                    // Generic guard against calls that neither resolve nor reject — just hang.
                    // .catch() alone does NOT protect against this (it only handles rejections),
                    // which is exactly how this command has kept freezing partway through: any
                    // Discord/DB call that stalls silently blocks the `await` forever with no
                    // error to catch. Race everything network-facing against a hard timeout.
                    const withTimeout = (promise, ms, label) => {
                        // Swallow a late rejection from the real call after we've already timed
                        // out and moved on, so it doesn't surface as an unhandled rejection later.
                        promise.catch(() => { });
                        let timer;
                        const timeoutPromise = new Promise((_, reject) => {
                            timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
                        });
                        return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
                    };
                    const DB_SAVE_TIMEOUT_MS = 15000;
                    const EDIT_TIMEOUT_MS = 10000;

                    // cache: false is critical for large scans. Discord.js caches every fetched
                    // message in channel.messages.cache by default and never evicts it during
                    // this loop. Across ~900K messages that cache grows unbounded until GC
                    // thrashes (looks exactly like a freeze) or the process OOMs outright — we
                    // only need each page's data long enough to tally it, not to keep it around.
                    const fetchPageWithTimeout = (channel, before) =>
                        withTimeout(channel.messages.fetch({ limit: 100, before, cache: false }), FETCH_TIMEOUT_MS, `Fetch in #${channel.name}`);

                    // Posts a throttled progress + ETA update. Uses pagesFetched (not just completed
                    // channels) as the unit of progress, so a single channel with a huge history still
                    // produces visible movement instead of the message sitting still until it's done.
                    const postProgress = async ({ currentChannelName, force = false } = {}) => {
                        const now = Date.now();
                        if (!force && now - lastProgressEditAt < 5000) return;
                        lastProgressEditAt = now;

                        const elapsedSoFar = now - syncStartedAt;
                        const avgPerChannel = channelsDone > 0 ? elapsedSoFar / channelsDone : null;
                        const channelsRemaining = totalChannelsToScan - channelsDone;
                        const percent = Math.floor((channelsDone / totalChannelsToScan) * 100);

                        // Until we've finished at least one full channel we don't have a reliable
                        // per-channel average yet, so show "Calculating..." instead of a guess.
                        const etaLine = avgPerChannel === null
                            ? `**ETA remaining: Calculating...**`
                            : `**ETA remaining: ~${formatDuration(avgPerChannel * channelsRemaining)}**`;

                        const scanningLine = currentChannelName
                            ? `Currently scanning: **#${currentChannelName}** (page ${pagesFetched})\n`
                            : '';

                        try {
                            await withTimeout(
                                interaction.editReply(
                                    `🔍 **Syncing Universe System...** ${modeText}\n` +
                                    `Scanned **${channelsDone}/${totalChannelsToScan}** channels (${percent}%) — full history.\n` +
                                    scanningLine +
                                    `${etaLine}\n` +
                                    `💬 Staff messages found so far: **${allTimeScannedCount}** all-time / **${scannedCount}** this week.`
                                ),
                                EDIT_TIMEOUT_MS,
                                'Progress editReply'
                            );
                        } catch (editErr) {
                            // A stalled/failed progress update should never block the scan itself —
                            // log it and keep going; the next tick will just catch us up.
                            console.error(`⚠️ syncstats: progress editReply failed/stalled: ${editErr.message}`);
                        }
                    };

                    // --- CHECKPOINT / RESUME ---
                    // Every MESSAGE_CHECKPOINT messages scanned (across the whole sync, all
                    // authors — not just staff hits), pause and post a "Continue" button rather
                    // than blasting through a potentially huge full-history scan in one go. This
                    // gives staff a natural point to bail out or step away without losing work,
                    // and keeps a single sync from monopolizing the interaction/rate limits for
                    // an unbounded stretch. Progress is saved to the DB before pausing.
                    const MESSAGE_CHECKPOINT = 10000;
                    let totalMessagesProcessed = 0;
                    let nextCheckpoint = MESSAGE_CHECKPOINT;

                    const pauseForContinue = async () => {
                        try {
                            await withTimeout(db.save(), DB_SAVE_TIMEOUT_MS, 'db.save() at checkpoint');
                        } catch (saveErr) {
                            console.error("❌ syncstats: checkpoint save failed/stalled:", saveErr.message);
                        }

                        const continueId = `syncstats_continue_${interaction.id}_${nextCheckpoint}`;
                        const continueRow = new ActionRowBuilder().addComponents(
                            new ButtonBuilder()
                                .setCustomId(continueId)
                                .setLabel('▶️ Continue Scan')
                                .setStyle(ButtonStyle.Primary)
                        );

                        let checkpointMsg;
                        try {
                            checkpointMsg = await withTimeout(
                                interaction.followUp({
                                    content:
                                        `⏸️ **Checkpoint reached — ${totalMessagesProcessed.toLocaleString()} messages scanned so far.**\n` +
                                        `Progress has been saved (**${allTimeScannedCount}** staff messages all-time / **${scannedCount}** this week found so far).\n` +
                                        `Click below to continue scanning.`,
                                    components: [continueRow]
                                }),
                                EDIT_TIMEOUT_MS,
                                'Checkpoint followUp'
                            );
                        } catch (followUpErr) {
                            // Couldn't post the checkpoint message at all — don't hang the whole
                            // scan waiting on a button nobody can see. Log it and keep scanning;
                            // progress up to this point is already saved above.
                            console.error(`⚠️ syncstats: checkpoint followUp failed/stalled, skipping this pause: ${followUpErr.message}`);
                            return;
                        }

                        try {
                            const clickInteraction = await checkpointMsg.awaitMessageComponent({
                                filter: (btn) => btn.user.id === interaction.user.id && btn.customId === continueId,
                                time: 24 * 60 * 60 * 1000 // 24h — give staff plenty of time to come back and click
                            });
                            await clickInteraction.update({
                                content: `▶️ **Resuming scan...** (${totalMessagesProcessed.toLocaleString()} messages scanned so far)`,
                                components: []
                            });
                        } catch (err) {
                            // No click received in time — stop the scan cleanly instead of hanging forever.
                            await checkpointMsg.edit({
                                content:
                                    `⏹️ **Scan paused and abandoned** — no continue click received in time.\n` +
                                    `Progress up to **${totalMessagesProcessed.toLocaleString()}** messages was saved; re-run \`/syncstats\` to continue rebuilding stats.`,
                                components: []
                            }).catch(() => { });
                            const abandonError = new Error('Sync paused and abandoned (no continue click received).');
                            abandonError.syncPausedAbandoned = true;
                            throw abandonError;
                        }
                    };

                    for (const [id, channel] of channelsToScan) {
                        let lastId = null;
                        let fetching = true;
                        let retriesLeft = MAX_RETRIES_PER_PAGE;
                        while (fetching) {
                            try {
                                const messages = await fetchPageWithTimeout(channel, lastId);
                                retriesLeft = MAX_RETRIES_PER_PAGE; // reset once a page actually succeeds
                                pagesFetched++;
                                if (messages.size === 0) break;
                                for (const msg of messages.values()) {
                                    totalMessagesProcessed++;
                                    if (staffIds.includes(msg.author.id)) {
                                        db.stats[msg.author.id].allTime++;
                                        allTimeScannedCount++;
                                        if (msg.createdTimestamp >= startTimestamp) {
                                            db.stats[msg.author.id].count++;
                                            scannedCount++;
                                        }
                                    }
                                }
                                lastId = messages.last()?.id;
                                if (messages.size < 100) fetching = false;
                            } catch (err) {
                                if (retriesLeft > 0) {
                                    retriesLeft--;
                                    console.error(`⚠️ syncstats: fetch failed in #${channel.name} (${retriesLeft} retries left): ${err.message}`);
                                    continue; // retry the same page
                                }
                                console.error(`❌ syncstats: giving up on #${channel.name} after repeated failures/timeouts: ${err.message}`);
                                skippedChannels.push(channel.name);
                                fetching = false;
                            }

                            // Progress ticks here too (throttled inside postProgress), so a single
                            // channel with thousands of pages still visibly updates while it works.
                            await postProgress({ currentChannelName: channel.name });

                            // Checkpoint: pause every MESSAGE_CHECKPOINT messages and wait for a
                            // continue click. A single page (100 messages) can never cross more
                            // than one checkpoint boundary, but loop just in case a checkpoint
                            // straddles a retry/skip.
                            while (totalMessagesProcessed >= nextCheckpoint) {
                                await pauseForContinue();
                                nextCheckpoint += MESSAGE_CHECKPOINT;
                            }
                        }

                        channelsDone++;

                        // Belt-and-suspenders: even with cache:false on the fetch itself, messages
                        // can still land in the cache via live gateway events firing in this
                        // channel while we're scanning it. Clear it once we're done with the
                        // channel so nothing lingers for the rest of the (possibly hours-long) scan.
                        channel.messages.cache.clear();

                        // Cluster save: persist whatever we've accumulated so far every
                        // CLUSTER_SIZE channels, rather than waiting for the entire scan to
                        // finish. Failures here are logged but don't abort the scan — we'll
                        // just retry on the next cluster boundary (or the final save below).
                        if (channelsDone % CLUSTER_SIZE === 0 || channelsDone === totalChannelsToScan) {
                            try {
                                await withTimeout(db.save(), DB_SAVE_TIMEOUT_MS, 'db.save() cluster save');
                                lastSaveError = null;
                                console.log(`💾 syncstats: persisted progress after ${channelsDone}/${totalChannelsToScan} channels (${allTimeScannedCount} all-time messages so far).`);
                            } catch (saveErr) {
                                lastSaveError = saveErr;
                                console.error(`❌ syncstats: cluster save failed/stalled at ${channelsDone}/${totalChannelsToScan} channels:`, saveErr.message);
                            }
                        }
                    }

                    await postProgress({ force: true });

                    // Final safety-net save in case the last cluster boundary didn't line up
                    // exactly with totalChannelsToScan, or the last cluster save failed.
                    try {
                        await withTimeout(db.save(), DB_SAVE_TIMEOUT_MS, 'db.save() final save');
                        lastSaveError = null;
                    } catch (saveErr) {
                        lastSaveError = saveErr;
                        console.error("❌ syncstats: final save failed/stalled:", saveErr.message);
                    }

                    // 4. Final Output Construction
                    // Updated text to reflect Monday
                    const elapsedMs = Date.now() - syncStartedAt;
                    const elapsedString = formatDuration(elapsedMs);

                    let finalReport = `✅ **Sync Complete!** (took **${elapsedString}**)\nFound **${scannedCount}** staff messages since **Monday, ${lastMonday.toDateString()}**.\n📚 Found **${allTimeScannedCount}** staff messages **all-time** (full channel history).\n🔎 Scanned **${totalMessagesProcessed.toLocaleString()}** messages total (all authors).\n👑 **Current Owner ID:** \`${guild.ownerId}\``;

                    if (skippedChannels.length > 0) {
                        finalReport += `\n⚠️ **Skipped ${skippedChannels.length} channel(s)** after repeated fetch timeouts (their all-time counts may be incomplete): \`${skippedChannels.join(', ')}\``;
                    }

                    if (lastSaveError) {
                        finalReport += `\n⚠️ **Warning:** the final database save failed (\`${lastSaveError.message}\`). Stats were persisted through the last successful cluster save, but the very latest counts may not be saved — consider re-running.`;
                    }

                    if (isDebug) {
                        finalReport += `\n⚙️ **Debug (Sample Ages):** \`${auditLog.debugAges.join(', ')}\``;
                    }

                    if (isDryRun) {
                        const list = auditLog.flagged.length > 0 ?
                            `\n🧪 **Dry Run:** Found **${auditLog.flagged.length}** accounts under 7 days: \`${auditLog.flagged.slice(0, 10).join(', ')}\`` :
                            "\n🧪 **Dry Run:** No underage accounts found.";
                        finalReport += list;
                    } else if (runAudit) {
                        finalReport += `\n🛡️ **Audit:** Kicked **${auditLog.kicked}** accounts. (Failed: ${auditLog.failed})`;
                    }

                    return await interaction.editReply(finalReport);

                } catch (error) {
                    if (error.syncPausedAbandoned) {
                        // Already reported to the user via the checkpoint message edit — no need
                        // to also overwrite the deferred reply with a scary "Sync Failed" message.
                        return;
                    }
                    console.error("SyncStats Error:", error);
                    return await interaction.editReply(`❌ **Sync Failed:** ${error.message}`);
                }
            }

            if (commandName === 'warn' && options.getSubcommand() === 'add') {
                if (!isTrial) return interaction.editReply("❌ You need **Trial Moderator+** to use this.");
                const target = options.getUser('target');
                const reason = options.getString('reason') || 'No reason provided.';
                const targetMember = target ? guild.members.cache.get(target.id) : null;

                if (target.id === user.id) return interaction.editReply("❌ You cannot warn yourself.");
                if (targetMember && targetMember.roles.cache.has('772558550555295794')) {
                    return interaction.editReply("❌ You cannot warn another staff member. Use `/strike` instead.");
                }

                const { action, caseId } = await applyEscalation(guild, target, targetMember, reason, user.tag);
                logAction(guild, `🛡️ Case #${caseId} | ${action}`, `**Target:** ${target.tag}\n**Moderator:** ${user.tag}\n**Reason:** ${reason}`, 0xFFCC00);
                return interaction.editReply(`✅ **${target.tag}** warned. Result: **${action}** (Case #${caseId})`);
            }

            if (commandName === 'mod') {
                if (db.moderationEnabled === false) return interaction.editReply('🚫 The Moderation module is currently disabled.');
                const subcommand = interaction.options.getSubcommand();
                const target = options.getUser('target');
                const reason = options.getString('reason') || 'No reason provided.';
                const targetMember = target ? guild.members.cache.get(target.id) : null;

                switch (subcommand) {
                    case 'kick':
                        if (!isMod) return interaction.editReply("❌ You need **Moderator+** to use this.");
                        await logActionWithEvidence(
                            guild,
                            target,
                            '👢 Kick',
                            `**User:** ${target.tag}\n**Reason:** ${reason}\n**Moderator:** ${user.tag}`,
                            0xFF4500,
                            '👢 You have been kicked',
                            `**Server:** ${guild.name}\n**Reason:** ${reason}\n**Moderator:** ${user.tag}`,
                            null
                        );

                        await targetMember.kick(reason);
                        return interaction.editReply(`👢 Kicked ${target.tag}.`);

                    case 'ban':
                        if (!isAtLeastAdmin) return interaction.editReply("❌ You need **Admin+** to use this.");
                        await guild.members.ban(target, { reason: reason });
                        logAction(guild, '🔨 Ban', `**User:** ${target.tag}\n**Reason:** ${reason}\n**Moderator:** ${user.tag}`, 0xFF0000);
                        return interaction.editReply(`🔨 Banned ${target.tag}.`);

                    case 'unban':
                        if (!isAtLeastAdmin) return interaction.editReply("❌ You need **Admin+** to use this.");
                        const unbanId = options.getString('id');
                        await guild.members.unban(unbanId);
                        logAction(guild, '🔓 Unban', `**ID:** ${unbanId}\n**Moderator:** ${user.tag}`, 0x00FF00);
                        return interaction.editReply(`🔓 Unbanned ID: ${unbanId}.`);

                    case 'mute':
                        if (!isTrial) return interaction.editReply("❌ You need **Trial Moderator+** to use this.");
                        const minutes = options.getInteger('minutes');
                        await targetMember.timeout(minutes * 60 * 1000, reason);

                        await logActionWithEvidence(
                            guild,
                            target,
                            '🔇 Mute',
                            `**User:** ${target.tag}\n**Duration:** ${minutes}m\n**Moderator:** ${user.tag}\n**Reason:** ${reason}`,
                            0x808080,
                            '🔇 You have been muted',
                            `**Server:** ${guild.name}\n**Duration:** ${minutes} minutes\n**Reason:** ${reason}\n**Moderator:** ${user.tag}`,
                            null
                        );

                        return interaction.editReply(`🔇 Muted ${target.tag} for ${minutes} minutes.`);

                    case 'unmute':
                        if (!isTrial) return interaction.editReply("❌ You need **Trial Moderator+** to use this.");
                        await targetMember.timeout(null);
                        logAction(guild, '🔊 Unmute', `**User:** ${target.tag}\n**Moderator:** ${user.tag}`, 0x00FF00);
                        return interaction.editReply(`🔊 Removed timeout for ${target.tag}.`);

                    case 'softban':
                        if (!isAtLeastAdmin) return interaction.editReply("❌ You need **Admin+** to use this.");
                        await guild.members.ban(target, { deleteMessageSeconds: 604800, reason: `Softban: ${reason}` });
                        await guild.members.unban(target);
                        logAction(guild, '☁️ Softban', `**User:** ${target.tag}\n**Reason:** ${reason}\n**Moderator:** ${user.tag}`, 0xFFFF00);
                        return interaction.editReply(`☁️ Softbanned ${target.tag} (Messages cleared).`);

                    case 'purge':
                        if (!isMod) return interaction.editReply("❌ You need **Moderator+** to use this.");
                        const amount = options.getInteger('amount');

                        // Perform the deletion first
                        const deleted = await interaction.channel.bulkDelete(amount, true).catch(() => null);

                        // Instead of editReply, send a new message and auto-delete it
                        if (deleted) {
                            await interaction.channel.send(`🧹 Purged **${deleted.size}** messages.`).then(msg => {
                                setTimeout(() => msg.delete().catch(() => { }), 5000);
                            });
                        }

                        logAction(guild, '🧹 Purge', `**Amount:** ${amount}\n**Channel:** ${interaction.channel.name}\n**Moderator:** ${user.tag}`, 0x3498DB);
                        break;

                    case 'lockdown': {
                        if (!isAtLeastAdmin) return interaction.editReply("❌ You need **Admin+** to use this.");
                        const L = features.modules.lockdown;
                        const scope = options.getString('scope');
                        const lock = options.getBoolean('status');
                        const lockReason = options.getString('reason');
                        const pickedChannel = options.getChannel('channel');
                        let lockResult;
                        if (scope === 'server') {
                            if (pickedChannel) return interaction.editReply('❌ A **Server** lockdown affects every text channel — choose scope **Channel** to lock one specific channel.');
                            await interaction.editReply(lock ? '🔒 Locking the server…' : '🔓 Unlocking the server…');
                            lockResult = lock
                                ? await L.lockServer({ guild, actor: user.tag, reason: lockReason })
                                : await L.unlockServer({ guild, actor: user.tag });
                        } else {
                            const target = pickedChannel || interaction.channel;
                            lockResult = lock
                                ? await L.lockChannel({ guild, channel: target, actor: user.tag, reason: lockReason })
                                : await L.unlockChannel({ guild, channel: target, actor: user.tag });
                        }
                        return interaction.editReply(lockResult.msg);
                    }

                    case 'dm':
                        if (!isMod) return interaction.editReply("❌ You need **Moderator+** to use this.");
                        const messageContent = options.getString('message');

                        // Create the Neon DM Embed
                        const dmEmbed = {
                            color: 0x2ECC71, // Neon Green matching your image
                            description: `### Message from OsQarek's Universe Staff Team\n\n${messageContent}` //
                        };

                        try {
                            await target.send({ embeds: [dmEmbed] });
                            // Log the DM action
                            logAction(guild, '📬 Staff DM Sent', `**Recipient:** ${target.tag}\n**Moderator:** ${user.tag}\n**Message:** ${messageContent}`, 0x2ECC71);
                            return interaction.editReply(`✅ DM successfully sent to **${target.tag}**.`);
                        } catch (e) {
                            return interaction.editReply(`❌ Could not DM **${target.tag}** (DMs closed or blocked).`);
                        }

                    case 'train':
                        return require('./commands/moderation/train').handleTrain({ interaction, options, guild, user, isOwner, createEmbed, logAction });

                    case 'channel-block':
                        if (!isMod) return interaction.editReply("❌ You need **Moderator+** to use this.");
                        if (!Array.isArray(db.tempChannelBlocked)) db.tempChannelBlocked = [];

                        const alreadyBlocked = db.tempChannelBlocked.includes(target.id);
                        if (alreadyBlocked) {
                            db.tempChannelBlocked = db.tempChannelBlocked.filter((id) => id !== target.id);
                        } else {
                            db.tempChannelBlocked.push(target.id);
                        }
                        await safeSave();

                        logAction(
                            guild,
                            alreadyBlocked ? '🔓 Temp Channel Unblock' : '🚫 Temp Channel Block',
                            `**User:** ${target.tag}\n**Moderator:** ${user.tag}`,
                            alreadyBlocked ? 0x00FF00 : 0xFF0000
                        );

                        return interaction.editReply(
                            alreadyBlocked
                                ? `🔓 **${target.tag}** can use temp channels again.`
                                : `🚫 **${target.tag}** has been blocked from creating/joining temp channels.`
                        );
                }
            }


            if (commandName === 'staffstats' && options.getSubcommand() === 'all') {
                if (db.staffToolsEnabled === false) return interaction.editReply('🚫 The Staff Tools module is currently disabled.');
                // 1. Permission Check
                const adminRoles = ['850513087399329823', '771423764511981599', '1511810524818440243'];
                // Use interaction.member to ensure it's defined
                const hasPerms = interaction.member.roles.cache.some(r => adminRoles.includes(r.id)) ||
                    interaction.member.permissions.has(PermissionFlagsBits.Administrator);

                if (!hasPerms) {
                    return interaction.editReply("❌ You do not have permission to view global staff stats.");
                }

                const requirements = [
                    { roleId: '771423764511981599', name: 'Owner', min: 0, promo: 100 },
                    { roleId: '1511810524818440243', name: 'Co-Owner', min: 0, promo: 100 },
                    { roleId: '850513944329191445', name: 'Head Administrator', min: 375, promo: 99999 },
                    { roleId: '850513087399329823', name: 'Administrator', min: 250, promo: 625 },
                    { roleId: '801828933800296478', name: 'Head Moderator', min: 150, promo: 375 },
                    { roleId: '772558550555295794', name: 'Moderator', min: 100, promo: 250 },
                    { roleId: '826829037136510986', name: 'Trial Moderator', min: 50, promo: 200 }
                ];

                const statsEmbed = new EmbedBuilder()
                    .setTitle('📊 Global Staff Performance')
                    .setDescription('Loading stats...') // Placeholder for empty results
                    .setFooter({ text: 'Stats synced weekly starting every Monday' }) // Clarify the start day
                    .setColor(0x3498DB)
                    .setTimestamp();

                let description = "";
                const allMembers = await getGuildMembersSafe(interaction.guild);

                // Loop through database stats
                for (const [userId, stats] of Object.entries(db.stats || {})) {
                    const staffMember = allMembers.get(userId);
                    if (!staffMember) continue;

                    // Find highest matching role
                    const req = requirements.find(r => staffMember.roles.cache.has(r.roleId));
                    if (!req) continue;

                    const msgCount = stats.count || 0;
                    const allTimeCount = stats.allTime || 0;

                    // Progress Calculations
                    const minPercent = req.min === 0 ? 100 : Math.min(Math.round((msgCount / req.min) * 100), 100);
                    const promoPercent = Math.min(Math.round((msgCount / req.promo) * 100), 100);

                    // Visual progress indicator (Optional but looks great)
                    const progressEmoji = minPercent >= 100 ? '✅' : '⚠️';

                    description += `${progressEmoji} **${staffMember.user.username}** (${req.name})\n`;
                    description += `💬 \`${msgCount}\` | 📚 All-Time: \`${allTimeCount}\` | 📉 Min: \`${minPercent}%\` | 🚀 Promo: \`${promoPercent}%\` \n\n`;
                }

                statsEmbed.setDescription(description || "No staff activity recorded since last Monday.");

                return interaction.editReply({ embeds: [statsEmbed] });
            }

            if (commandName === 'staffstats' && options.getSubcommand() === 'view') {
                const staffRoles = [
                    '826829037136510986', // Trial
                    '772558550555295794', // Mod
                    '801828933800296478', // Head Mod
                    '850513087399329823', // Admin
                    '850513944329191445', // Head Admin
                    '1511810524818440243', // Co-Owner
                    '771423764511981599'  // Owner
                ];

                const isStaff = interaction.member.roles.cache.some(r => staffRoles.includes(r.id));
                if (!isStaff) return interaction.editReply("❌ This command is for OsQarek's Universe Staff only.");

                try {
                    const targetMember = interaction.options.getMember('staff') || interaction.member;

                    if (!db.stats) db.stats = {};
                    const msgCount = db.stats[targetMember.id]?.count || 0;
                    const allTimeCount = db.stats[targetMember.id]?.allTime || 0;

                    const requirements = [
                        { roleId: '771423764511981599', name: 'Owner', min: 0, promo: 100 },
                        { roleId: '1511810524818440243', name: 'Co-Owner', min: 0, promo: 100 },
                        { roleId: '850513944329191445', name: 'Head Administrator', min: 375, promo: 99999 },
                        { roleId: '850513087399329823', name: 'Administrator', min: 250, promo: 625 },
                        { roleId: '801828933800296478', name: 'Head Moderator', min: 150, promo: 375 },
                        { roleId: '772558550555295794', name: 'Moderator', min: 100, promo: 250 },
                        { roleId: '826829037136510986', name: 'Trial Moderator', min: 50, promo: 200 }
                    ];

                    const currentReq = requirements.find(r => targetMember.roles.cache.has(r.roleId)) || { name: 'Staff', min: 1, promo: 1 };

                    // Calculation logic
                    const minGoal = currentReq.min || 1;
                    const promoGoal = currentReq.promo || 1;
                    const minProgress = Math.min(((msgCount / minGoal) * 100), 100).toFixed(1);
                    const promoProgress = Math.min(((msgCount / promoGoal) * 100), 100).toFixed(1);

                    const embed = {
                        title: `📊 Weekly Stats: ${targetMember.user.username}`, // Using username for modern Discord compatibility
                        description: `Tracking activity for the current cycle.`,
                        color: msgCount >= currentReq.min ? 0x2ECC71 : 0xE74C3C,
                        fields: [
                            { name: '💬 Messages Sent (This Cycle)', value: `**${msgCount}**`, inline: true },
                            { name: '📚 All-Time Messages', value: `**${allTimeCount}**`, inline: true },
                            {
                                name: '📉 Weekly Minimum',
                                value: `${msgCount >= currentReq.min ? '✅' : '❌'} (${msgCount}/${minGoal}) — **${minProgress}%**`,
                                inline: true
                            },
                            {
                                name: '📈 Promotion Goal',
                                value: `${msgCount >= currentReq.promo ? '✅' : '❌'} (${msgCount}/${promoGoal}) — **${promoProgress}%**`,
                                inline: true
                            }
                        ],
                        footer: { text: `Rank: ${currentReq.name} | Cycle starts every Monday` },
                        timestamp: new Date()
                    };

                    return interaction.editReply({ embeds: [embed] });

                } catch (err) {
                    console.error("❌ StaffStats Error:", err);
                    return interaction.editReply(`❌ **Error:** Could not retrieve stats.`);
                }
            }
            if (commandName === 'messagereset' && isAtLeastAdmin) {
                // 1. Reset only the WEEKLY counts; all-time totals are preserved.
                if (!db.stats) db.stats = {};
                for (const id of Object.keys(db.stats)) {
                    db.stats[id].count = 0;
                }
                await db.save();

                // 2. Log the action with a timestamp for the audit trail
                // Using user.username for modern Discord compatibility
                logAction(guild, '♻️ Stats Reset', `All weekly message counts have been reset by ${interaction.user.username} (all-time totals untouched)`, 0xFF0000);

                // 3. Inform the admin with a clear confirmation message
                return interaction.editReply("✅ **Weekly message counts have been reset to 0 for all staff.**\n📅 The new tracking cycle has officially started.\n📚 All-time totals were not affected.");
            }
            if (commandName === 'staffstats' && options.getSubcommand() === 'leaderboard') {
                await interaction.deferReply();

                // 1. Aggregate Staff Actions (Matching your "type" and "moderator" fields)
                const staffActions = {};

                db.cases.forEach(c => {
                    const mod = c.moderator; // Your JSON uses "moderator" (name) not "moderatorId"
                    if (!mod || mod === "System") return;

                    if (!staffActions[mod]) {
                        staffActions[mod] = { warns: 0, kicks: 0, bans: 0, total: 0 };
                    }

                    // Matching your type format: "👢 KICK", "⚠️ WARN", etc.
                    const type = c.type.toUpperCase();
                    if (type.includes('WARN')) staffActions[mod].warns++;
                    if (type.includes('KICK')) staffActions[mod].kicks++;
                    if (type.includes('BAN')) staffActions[mod].bans++;

                    staffActions[mod].total++;
                });

                // 2. Sort Weekly Messages (Top 5)
                // Note: Since db.stats might use User IDs, keep the <@ID> format
                const topWeekly = Object.entries(db.stats || {})
                    .sort(([, a], [, b]) => (b.count || 0) - (a.count || 0))
                    .slice(0, 5)
                    .map(([id, stats], i) => `**${i + 1}.** <@${id}>: \`${stats.count || 0}\``)
                    .join('\n') || '*No message data recorded*';

                // 2b. Sort All-Time Messages (Top 5)
                const topAllTime = Object.entries(db.stats || {})
                    .sort(([, a], [, b]) => (b.allTime || 0) - (a.allTime || 0))
                    .slice(0, 5)
                    .map(([id, stats], i) => `**${i + 1}.** <@${id}>: \`${stats.allTime || 0}\``)
                    .join('\n') || '*No message data recorded*';

                // 3. Sort All-Time Actions
                const topMods = Object.entries(staffActions)
                    .sort(([, a], [, b]) => b.total - a.total)
                    .slice(0, 5)
                    .map(([name, stats], i) => {
                        // Since "name" is a string like "cydo_15", we display it directly
                        return `**${i + 1}.** **${name}**: \`${stats.total}\` (W: ${stats.warns} | K: ${stats.kicks} | B: ${stats.bans})`;
                    })
                    .join('\n') || '*No moderation cases found*';

                // 4. Warnings (Most "offensive" users)
                const topWarns = Object.entries(db.notes || {})
                    .sort(([, a], [, b]) => b - a)
                    .slice(0, 5)
                    .map(([id, count], i) => `**${i + 1}.** <@${id}>: \`${count}\` warnings`)
                    .join('\n') || '*Clear record across the board*';

                const embed = new EmbedBuilder()
                    .setTitle('📊 OsQarek’s Universe - Staff Leaderboard')
                    .setColor(0x2b2d31) // Modern Discord dark theme color
                    .addFields(
                        { name: '✉️ Top Weekly Activity', value: topWeekly, inline: false },
                        { name: '📚 Top All-Time Activity', value: topAllTime, inline: false },
                        { name: '🛡️ Top Moderators (Total Actions)', value: topMods, inline: false },
                        { name: '⚠️ User Watchlist (Most Warnings)', value: topWarns, inline: false }
                    )
                    .setTimestamp()
                    .setFooter({ text: `OsQarek's Universe • ${db.cases.length} Total Cases` });

                await interaction.editReply({ embeds: [embed] });
            }
            if (commandName === 'role' && isAtLeastAdmin) {
                const action = options.getString('action');
                const target = options.getMember('target');
                const role = options.getRole('role');

                if (role.position >= member.roles.highest.position) return interaction.editReply("❌ You cannot manage a role higher than yours.");

                if (action === 'add') {
                    await target.roles.add(role);
                    return interaction.editReply(`✅ Added **${role.name}** to ${target.user.tag}.`);
                } else {
                    await target.roles.remove(role);
                    return interaction.editReply(`✅ Removed **${role.name}** from ${target.user.tag}.`);
                }
            }
            if (commandName === 'clearall' && isAtLeastAdmin) {
                const position = channel.position;
                const newChannel = await channel.clone();
                await channel.delete();
                await newChannel.setPosition(position);
                await newChannel.send("☢️ **Channel Nuked.**");
                // No need to editReply because the old channel is gone!
            }
            if (commandName === 'reason' && isMod) {
                const c = db.cases.find(x => x.id === options.getInteger('id'));
                if (c) { c.reason = options.getString('new_reason'); await db.save(); return interaction.editReply("✅ Case updated."); }
            }

            // --- 5. MISC & UTILITY ---
            if (commandName === 'announce') {
                if (!isMod) return interaction.editReply("❌ You need **Moderator+** to use this.");
                const chan = options.getChannel('channel') || channel;
                chan.send({ embeds: [new EmbedBuilder().setDescription(options.getString('message')).setColor(0x3498DB)] });
                return interaction.editReply("✅ Announcement sent.");
            }
            if (commandName === 'globalannounce' && isAtLeastAdmin) {
                const announcement = options.getString('message');
                let successCount = 0;

                const announceEmbed = new EmbedBuilder()
                    .setTitle('📢 Server-Wide Announcement')
                    .setDescription(announcement)
                    .setColor(0xFF4500) //-- Bold orange
                    .setTimestamp();

                // -- 1. Get all text channels in THIS server
                const channels = guild.channels.cache.filter(c =>
                    c.isTextBased() &&
                    c.permissionsFor(client.user).has(PermissionFlagsBits.SendMessages)
                );

                await interaction.editReply(`📡 Attempting to send to ${channels.size} channels...`);

                // -- 2. Loop through and send
                for (const [id, chan] of channels) {
                    try {
                        await chan.send({ embeds: [announceEmbed] });
                        successCount++;
                        //-- Small delay to prevent hitting Discord's rate limits
                        await new Promise(res => setTimeout(res, 500));
                    } catch (e) {
                        console.error(`Could not send to ${chan.name}`);
                    }
                }

                return interaction.editReply(`✅ Finished! Sent to **${successCount}** channels.`);
            }
            // --- OWNER-ONLY STATUS COMMAND ---
            if (commandName === 'status') {
                // 1. Permission Check
                const adminRoles = ['850513087399329823', '771423764511981599', '1511810524818440243'];
                const hasPerms = member.roles.cache.some(r => adminRoles.includes(r.id)) || member.permissions.has(PermissionFlagsBits.Administrator);

                if (!hasPerms) {
                    return interaction.editReply("❌ You do not have permission to change the bot's status.");
                }

                const choice = options.getString('preset');

                // 2. Map the choice to the preset data
                const presets = {
                    'universe': { text: "OsQarek's Universe", type: ActivityType.Watching, presence: 'idle' },
                    'game': { text: "OsQarek's Universe Game on ROBLOX", type: ActivityType.Playing, presence: 'dnd' },
                    'help': { text: "for /help", type: ActivityType.Listening, presence: 'online' },
                    'expand': { text: "the Universe expand", type: ActivityType.Watching, presence: 'idle' }
                };

                const status = presets[choice];

                // 3. Apply the Status
                client.user.setPresence({
                    activities: [{ name: status.text, type: status.type }],
                    status: status.presence
                });

                // 4. Log the change
                if (db.modLogChannel) {
                    logAction(guild, '🔄 Status Updated', `**Admin:** ${user.tag}\n**New Status:** ${status.text}\n**Presence:** ${status.presence}`, 0x3498DB);
                }

                return interaction.editReply(`✅ Status manually set to: **${status.text}**`);
            }
            if (commandName === 'random') {
                const members = await guild.members.fetch();
                const rand = members.random();
                return interaction.editReply(`🎲 Random pick: ${rand}`);
            }

            if (commandName === 'afk') {
                const reason = options.getString('reason') || 'AFK';
                db.afk[user.id] = { reason: reason, timestamp: Date.now() };
                await db.save();

                if (member.manageable && !member.displayName.startsWith('[AFK] ')) {
                    member.setNickname(`[AFK] ${member.displayName}`).catch(() => { });
                }
                return interaction.editReply(`💤 I've set your AFK: **${reason}**`);
            }

            if (commandName === 'reminder') {
                const timeInput = options.getString('time');
                const task = options.getString('task');
                const date = dayjs(timeInput);

                if (!date.isValid() || date.isBefore(dayjs())) {
                    return interaction.editReply({
                        content: "❌ Invalid date/time. Please use `YYYY-MM-DD HH:mm`."
                    });
                }

                const endTimestamp = date.valueOf();
                db.reminders.push({
                    userId: user.id,
                    channelId: interaction.channelId,
                    task: task,
                    expiresAt: endTimestamp
                });
                await db.save();

                const embed = new EmbedBuilder()
                    .setTitle('⏰ Reminder Set')
                    .setDescription(`**Task:** ${task}`)
                    .addFields(
                        { name: 'Scheduled For', value: `<t:${Math.floor(endTimestamp / 1000)}:F>`, inline: false }
                    )
                    .setColor(0x00FF00);

                return interaction.editReply({ embeds: [embed] });
            }

            if (commandName === 'loa' && options.getSubcommand() === 'request') {
            const durationInput = options.getString('duration');
            const reason = options.getString('reason') || 'No reason provided';
            const dateRegex = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;

                if (!dateRegex.test(durationInput)) {
                    return interaction.editReply({ content: "❌ **Invalid Format!** Use: `YYYY-MM-DD HH:mm`", flags: MessageFlags.Ephemeral });
                }

                const parts = durationInput.split(/[- :]/);
                const dateObj = new Date(parts[0], parts[1] - 1, parts[2], parts[3], parts[4]);

                if (isNaN(dateObj.getTime()) || dateObj < new Date()) {
                    return interaction.editReply({ content: "❌ **Invalid Date!** Must be in the future.", flags: MessageFlags.Ephemeral });
                }

                const startInput = options.getString('start'); // optional — preset a future start
                if (startInput) {
                    if (!dateRegex.test(startInput)) {
                        return interaction.editReply({ content: "❌ **Invalid Start Format!** Use: `YYYY-MM-DD HH:mm`", flags: MessageFlags.Ephemeral });
                    }
                    const startParts = startInput.split(/[- :]/);
                    const startDateObj = new Date(startParts[0], startParts[1] - 1, startParts[2], startParts[3], startParts[4]);
                    if (isNaN(startDateObj.getTime())) {
                        return interaction.editReply({ content: "❌ **Invalid Start Date!**", flags: MessageFlags.Ephemeral });
                    }
                    if (startDateObj >= dateObj) {
                        return interaction.editReply({ content: "❌ **Start date must be before the end date.**", flags: MessageFlags.Ephemeral });
                    }
                }

                if (!db.loaChannel) return interaction.editReply("❌ LOA channel is not set up.");
                const loaChan = guild.channels.cache.get(db.loaChannel);

                const loaEmbed = new EmbedBuilder()
                    .setTitle('📂 New LOA Request')
                    .setColor(0xFFA500)
                    .addFields(
                        { name: 'Staff Member', value: `<@${user.id}>`, inline: true },
                        ...(startInput ? [{ name: 'Start Date/Time', value: `🕓 ${startInput}`, inline: true }] : []),
                        { name: 'End Date/Time', value: `📅 ${durationInput}`, inline: true },
                        { name: 'Reason', value: reason }
                    );

                const buttons = new ActionRowBuilder().addComponents(
                    new ButtonBuilder().setCustomId(`loa_approve_${user.id}`).setLabel('Approve').setStyle(ButtonStyle.Success),
                    new ButtonBuilder().setCustomId(`loa_deny_${user.id}`).setLabel('Deny').setStyle(ButtonStyle.Danger)
                );

                await loaChan.send({ embeds: [loaEmbed], components: [buttons] });
                return interaction.editReply(
                    startInput
                        ? `✅ Your LOA request has been submitted, preset to start \`${startInput}\`.`
                        : `✅ Your LOA request has been submitted.`
                );
            }

            if (commandName === 'loa' && options.getSubcommand() === 'list') {
                const entries = Object.entries(db.loa || {});
                if (entries.length === 0) return interaction.editReply({ content: "📋 No active staff LOAs." });

                const list = entries.map(([id, data]) => {
                    // 🛡️ FALLBACK: If duration or reason is missing, show a clean message
                    const duration = data.duration || "Not Recorded";
                    const reason = data.reason || "No reason provided";
                    const statusLine = data.status === 'Scheduled'
                        ? `🕓 **Scheduled** — starts <t:${data.startDate}:f>`
                        : `✅ **Active**`;

                    return `👤 <@${id}>\n${statusLine}\n⏳ **Ends:** ${duration}\n📄 **Reason:** ${reason}\n──────────────`;
                }).join('\n');

                const embed = new EmbedBuilder()
                    .setTitle('📋 Current Staff LOAs')
                    .setDescription(list)
                    .setColor(0x3498DB);

                return interaction.editReply({ embeds: [embed] });
            }

            if (commandName === 'loa' && options.getSubcommand() === 'end') {
                const targetUser = options.getMember('staff') || member;
                const isSelf = targetUser.id === user.id;
                const roles = { admin: '850513087399329823', owner: '771423764511981599', coOwner: '1511810524818440243' };
                const hasManagementPerms = member.roles.cache.has(roles.admin) || member.roles.cache.has(roles.owner) || member.roles.cache.has(roles.coOwner) || member.permissions.has(PermissionFlagsBits.Administrator);

                if (!isSelf && !hasManagementPerms) return interaction.editReply("❌ Permission denied.");
                if (!db.loa[targetUser.id]) return interaction.editReply("❌ No active LOA found.");

                delete db.loa[targetUser.id];
                await db.save();
                if (typeof logAction === 'function') {
                    logAction(guild, '📂 LOA Ended', `**Staff:** ${targetUser.user.tag}\n**Ended By:** ${user.tag}`, 0x00FF00);
                }
                return interaction.editReply(`✅ Successfully ended the LOA for **${targetUser.user.tag}**.`);
            }

            if (commandName === 'loa' && options.getSubcommand() === 'adminset') {
    const hasManagementPerms = member.roles.cache.has('850513087399329823') || 
                               member.roles.cache.has('771423764511981599') || 
                               member.roles.cache.has('1511810524818440243') || 
                               member.permissions.has(PermissionFlagsBits.Administrator);

    if (!hasManagementPerms) return interaction.editReply({ content: "❌ Permission denied.", flags: MessageFlags.Ephemeral });

    const targetMember = options.getMember('user');
    if (!targetMember) return interaction.editReply({ content: "❌ Could not find that user.", flags: MessageFlags.Ephemeral });

    const durationInput = options.getString('duration');
    const startInput = options.getString('start'); // optional — YYYY-MM-DD HH:mm, preset a future LOA
    const reason = options.getString('reason') || 'No reason provided';
    const dateRegex = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;

    if (!dateRegex.test(durationInput)) {
        return interaction.editReply({ content: "❌ **Invalid Format!** Use: `YYYY-MM-DD HH:mm`", flags: MessageFlags.Ephemeral });
    }

    const parts = durationInput.split(/[- :]/);
    const dateObj = new Date(parts[0], parts[1] - 1, parts[2], parts[3], parts[4]);

    if (isNaN(dateObj.getTime()) || dateObj < new Date()) {
        return interaction.editReply({ content: "❌ **Invalid Date!** Must be in the future.", flags: MessageFlags.Ephemeral });
    }

    let startDateObj = new Date(); // defaults to "now" if no start given, same as old behavior
    if (startInput) {
        if (!dateRegex.test(startInput)) {
            return interaction.editReply({ content: "❌ **Invalid Start Format!** Use: `YYYY-MM-DD HH:mm`", flags: MessageFlags.Ephemeral });
        }
        const startParts = startInput.split(/[- :]/);
        startDateObj = new Date(startParts[0], startParts[1] - 1, startParts[2], startParts[3], startParts[4]);

        if (isNaN(startDateObj.getTime())) {
            return interaction.editReply({ content: "❌ **Invalid Start Date!**", flags: MessageFlags.Ephemeral });
        }
        if (startDateObj >= dateObj) {
            return interaction.editReply({ content: "❌ **Start date must be before the end date.**", flags: MessageFlags.Ephemeral });
        }
    }

    const isScheduled = startDateObj > new Date();

    db.loa[targetMember.id] = {
        status: isScheduled ? 'Scheduled' : 'Approved',
        timestamp: Math.floor(Date.now() / 1000),
        startDate: Math.floor(startDateObj.getTime() / 1000),
        duration: durationInput,
        reason: reason
    };
    await db.save();

    if (typeof logAction === 'function') {
        logAction(
            guild,
            isScheduled ? '📂 LOA Pre-Scheduled' : '📂 LOA Admin Set',
            `**Staff:** ${targetMember.user.tag}\n${isScheduled ? `**Starts:** ${startInput}\n` : ''}**End Date:** ${durationInput}\n**Reason:** ${reason}\n**Set By:** ${user.tag}`,
            0xFFA500
        );
    }

    // Let the staff member know their LOA was set on their behalf, rather than them finding out cold
    try {
        const dmMessage = isScheduled
            ? `📂 **LOA Scheduled:** An admin has pre-scheduled a Leave of Absence for you in **${guild.name}**.\n**Starts:** ${startInput}\n**Ends:** ${durationInput}\n**Reason:** ${reason}\n**Set By:** ${user.tag}`
            : `📂 **LOA Set:** An admin has placed you on Leave of Absence in **${guild.name}**, effective immediately.\n**Ends:** ${durationInput}\n**Reason:** ${reason}\n**Set By:** ${user.tag}`;

        await targetMember.send(dmMessage);
    } catch (err) {
        console.log(`Could not DM ${targetMember.user.tag} about their admin-set LOA (DMs likely closed).`);
    }

    return interaction.editReply(
        isScheduled
            ? `✅ LOA has been **pre-scheduled** for **${targetMember.user.tag}**, starting \`${startInput}\` until \`${durationInput}\`.`
            : `✅ LOA has been set for **${targetMember.user.tag}** until \`${durationInput}\`.`
    );
}
            if (commandName === 'emoji-names') {
                const prefix = interaction.options.getString('prefix');
                const suffix = interaction.options.getString('suffix');
                const isRestoring = !prefix && !suffix;

                const members = await interaction.guild.members.fetch();
                const manageableMembers = members.filter(m => !m.user.bot && m.manageable);

                await interaction.editReply(`✨ *Emoji Name Started...** [Targeting ${manageableMembers.size} users]`);

                let count = 0;
                for (const member of manageableMembers.values()) {
                    try {
                        if (isRestoring) {
                            if (member.nickname) { await member.setNickname(null); count++; }
                        } else {
                            const newNick = `${prefix || ''} ${member.displayName} ${suffix || ''}`.trim();
                            if (newNick !== member.displayName && newNick.length <= 32) {
                                await member.setNickname(newNick);
                                count++;
                            }
                        }
                        await new Promise(r => setTimeout(r, 1500));
                    } catch (err) {
                        console.error(`Error: ${err.message}`);
                    }
                }
                await interaction.followUp(`✅ **Emoji Name Complete:** ${count} usernames updated.`);
            }
            if (commandName === 'nickname') {
                const target = interaction.options.getMember('target');
                const newName = interaction.options.getString('name');
                const shouldModerate = interaction.options.getBoolean('moderate') || false;
                const reason = interaction.options.getString('reason') || 'No reason provided';

                if (!target.manageable) return await interaction.editReply("❌ I don't have permission to modify that user.");

                let finalName = newName;
                const modTag = `ModeratedNickname#${target.id.slice(-4)}`;
                if (shouldModerate) finalName = modTag;

                try {
                    // 1. Send DM to the User (if moderated)
                    if (shouldModerate) {
                        const userEmbed = new EmbedBuilder()
                            .setTitle('🛡️ Nickname Moderated')
                            .setDescription(`Your nickname in **${interaction.guild.name}** was updated to meet server standards.`)
                            .addFields(
                                { name: 'New Nickname', value: `\`${modTag}\``, inline: true },
                                { name: 'Reason', value: reason, inline: true }
                            )
                            .setColor(0xFF0000)
                            .setTimestamp();

                        await target.send({ embeds: [userEmbed] }).catch(() => console.log("User DMs closed."));
                    }

                    // 2. Apply the Nickname Change
                    await target.setNickname(finalName);

                    // 3. Log to Mod-Logs
                    const logChannel = interaction.guild.channels.cache.get(db.modLogChannel);
                    if (logChannel) {
                        const logEmbed = new EmbedBuilder()
                            .setTitle('📝 Nickname Action')
                            .setColor(shouldModerate ? 0xFF0000 : 0x00FF00)
                            .addFields(
                                { name: 'Target', value: `${target.user.tag} (${target.id})`, inline: false },
                                { name: 'Moderator', value: `${interaction.user.tag}`, inline: false },
                                { name: 'Action', value: shouldModerate ? 'Manual Moderation' : 'Manual Rename', inline: true },
                                { name: 'New Name', value: `\`${finalName || 'Reset to Default'}\``, inline: true },
                                { name: 'Reason', value: reason, inline: false }
                            )
                            .setTimestamp();

                        await logChannel.send({ embeds: [logEmbed] });
                    }

                    await interaction.editReply(`✅ **${target.user.tag}** has been updated.`);

                } catch (err) {
                    await interaction.editReply(`❌ Error: ${err.message}`);
                }
            }
            if (commandName === 'ban-prank') {
                // 1. Get the target from options
                const target = interaction.options.getMember('target');
                if (!target) return interaction.editReply("❌ User not found in the Universe.");

                // 2. Create the scary "Ban" Embed
                const fakeBanEmbed = new EmbedBuilder()
                    .setTitle('🔨 User Permanently Banned')
                    .setDescription(`User **${target.user.tag}** (ID: ${target.id}) has been removed from OsQarek’s Universe.`)
                    .addFields(
                        { name: 'Reason', value: '`Breaking Rule #1: Excessive awesomeness.`' },
                        { name: 'Moderator', value: `${interaction.user.tag}` }
                    )
                    .setColor(0xFF0000) // Scary Red
                    .setThumbnail(target.user.displayAvatarURL())
                    .setTimestamp();

                // 3. USE editReply (because it's already deferred)
                await interaction.editReply({ embeds: [fakeBanEmbed] });

                // 4. Wait 5 seconds for the panic to set in, then follow up
                setTimeout(async () => {
                    try {
                        await interaction.followUp({
                            content: `🤡 **APRIL FOOLS!** Gotcha, ${target}! You aren't actually banned.`,
                            ephemeral: false
                        });
                    } catch (err) {
                        console.error("Failed to send prank reveal:", err);
                    }
                }, 5000);
            }
            if (commandName === 'keyboard-fix') {
                // 1. Start the "Fix" process
                await interaction.editReply("🛠️ **Scanning keyboard drivers...** `[24%]`");

                // 2. Wait 2 seconds for a "Realistic" feel
                setTimeout(async () => {
                    try {
                        // 3. The Prank Reveal
                        await interaction.editReply({
                            content: "⚠️ **CRITICAL ERROR:** Your device has detected a keyboard malfunction. PLeasE rEStArt yOUr sYStEm tO FIx tHE tYpInG iSSuE. 🤡 **APRIL FOOLS!** Your keyboard is fine.",
                            ephemeral: true
                        });
                    } catch (err) {
                        console.error("Keyboard fix prank failed:", err);
                    }
                }, 2500);
            }
            if (commandName === 'nuke-server') {
                // 🛡️ Define permissions inside the block
                const isAdmin = interaction.member.permissions.has(PermissionFlagsBits.Administrator);

                if (!isAdmin) return interaction.editReply({ content: "❌ Permission Denied. Only the Chairman can initiate a wipe.", ephemeral: true });

                // 🧨 Use editReply because the interaction is already deferred!
                await interaction.editReply("🧨 **Initializing Server Wipe...** `[0%]`");

                const steps = [18, 42, 71, 89, 99];

                for (const percent of steps) {
                    await new Promise(r => setTimeout(r, 1200));
                    await interaction.editReply(`🧨 **Deleting Channels... [${percent}%]**\n\`Current Target: #${interaction.channel.name}\``);
                }

                await new Promise(r => setTimeout(r, 2000));
                return interaction.editReply("🤡 **APRIL FOOLS!** No channels were harmed. Your server is safe...for now..");
            }
            if (commandName === 'reset-levels') {
                const target = interaction.options.getMember('target') || interaction.member;

                await interaction.editReply(`🗄️ **Database Syncing...** \`Connecting to <@437808476106784770>\OsQarek's Universe...\``);

                await new Promise(r => setTimeout(r, 2000));

                const errorEmbed = new EmbedBuilder()
                    .setTitle('⚠️ Critical Database Error')
                    .setDescription(`Data corruption detected for user **${target.user.tag}**.`)
                    .addFields({ name: 'Action', value: '`Resetting XP and Level to 0...`' })
                    .setColor(0xFF0000)
                    .setFooter({ text: 'Error Code: 0x5950X_FOOL' });

                await interaction.editReply({ embeds: [errorEmbed] });

                setTimeout(() => {
                    interaction.followUp({ content: `🤡 **APRIL FOOLS!** Your levels are safe, ${target}. I wouldn't touch your XP!`, ephemeral: false });
                }, 6000);
            }
            if (commandName === 'nerd-mode') {
                const target = interaction.options.getMember('target');

                // 🛡️ Safety Check: Ensure the target actually exists
                if (!target) return interaction.editReply({ content: "❌ Target user not found in the Universe.", ephemeral: true });

                if (!db.nerds) db.nerds = [];

                // Toggle the Nerd status
                if (db.nerds.includes(target.id)) {
                    db.nerds = db.nerds.filter(id => id !== target.id);

                    // Hide the confirmation so the victim doesn't see you turned it off
                    await interaction.editReply({ content: `✅ **Actually...** Nerd Mode is now DISABLED for ${target.user.tag}.`, ephemeral: true });
                } else {
                    db.nerds.push(target.id);

                    // Hide the confirmation so the victim doesn't know who "Nerded" them
                    await interaction.editReply({ content: `🤓 **Actually...** Nerd Mode is now ENABLED for ${target.user.tag}.`, ephemeral: true });
                }

                // Save to your Mac Mini's DB
                await db.save();
            }
        } catch (err) {
            console.error(`❌ Command Error on /${interaction.commandName}:`, err);

            // If we already told Discord to wait (deferred) or already replied, we MUST use editReply
            if (interaction.deferred || interaction.replied) {
                await interaction.editReply({
                    content: `❌ **Error:** ${err.message}`,
                    components: []
                }).catch((editErr) => {
                    // Previously this failure was swallowed silently, which is exactly
                    // what makes a broken command look like it's stuck on "thinking..."
                    // forever with zero clue why. Always log it now.
                    console.error(`❌ Also failed to deliver the error message for /${interaction.commandName}:`, editErr);
                });
            } else {
                // If the command crashed instantly before deferring
                await interaction.reply({
                    content: `❌ **Error:** ${err.message}`,
                    ephemeral: true
                }).catch((replyErr) => {
                    console.error(`❌ Also failed to send the fallback reply for /${interaction.commandName}:`, replyErr);
                });
            }
        }

        // SAFETY NET: if commandName didn't match any `if` block below — typically because
        // the command name registered with Discord doesn't match what this handler checks
        // for — nothing above ever calls editReply/followUp. Since the interaction was
        // already deferred earlier, that leaves it stuck on "is thinking..." until Discord's
        // 15-minute interaction token expires. Close that gap.
        // (interaction.replied is NOT used here — editReply() on a deferred reply never
        // sets it true, so checking it would fire a bogus warning after every normal command.)
        if (!KNOWN_COMMAND_NAMES.has(interaction.commandName)) {
            await interaction.editReply({
                content: `⚠️ \`/${interaction.commandName}\` was acknowledged but has no matching handler. This usually means the command name registered with Discord doesn't match any case checked here — check for a naming mismatch.`
            }).catch(() => { });
        }
    }
});


// --- CHAT LOGGING ---
client.on('messageDelete', async (msg) => {
    // ... (Your messageDelete logic)
    if (msg.partial) {
        try { await msg.fetch(); }
        catch (e) { return; }
    }
    if (!msg.guild || !db.chatLogChannel || msg.author?.bot) return;

    // Confession-channel messages are deleted on purpose; the author is only logged in CONFESSION_LOGS.
    if (process.env.CONFESSION_CHANNEL && msg.channel.id === process.env.CONFESSION_CHANNEL.trim()) return;

    const isIgnored = db.ignoredChannels.some(id => String(id) === String(msg.channel.id));
    if (isIgnored) return;

    const logChan = msg.guild.channels.cache.get(db.chatLogChannel);
    if (!logChan) return;

    const embed = new EmbedBuilder()
        .setAuthor({ name: msg.author.tag, iconURL: msg.author.displayAvatarURL() })
        .setTitle('🗑️ Message Deleted')
        .setDescription(msg.content || "*No text content (likely an image)*")
        .addFields(
            { name: 'Channel', value: `<#${msg.channel.id}>`, inline: true },
            { name: 'User ID', value: `\`${msg.author.id}\``, inline: true }
        )
        .setColor(0xFF0000)
        .setTimestamp();

    logChan.send({ embeds: [embed] }).catch(() => { });
});

client.on('messageUpdate', async (oldMsg, newMsg) => {
    // 1. Handle Partials
    if (oldMsg.partial) {
        try { await oldMsg.fetch(); }
        catch (e) { return; } // If we can't fetch it, we can't log it safely
    }

    // 2. Ignore: Bots, Missing DB, and Link Unfurls (The "3 times" fix)
    if (!newMsg.guild || !db.chatLogChannel || newMsg.author?.bot || oldMsg.content === newMsg.content) return;

    const isIgnored = db.ignoredChannels.some(id => String(id) === String(newMsg.channel.id));
    if (isIgnored) return;

    const logChan = newMsg.guild.channels.cache.get(db.chatLogChannel);
    if (!logChan) return;

    // 3. The "None" Fix: Provide a descriptive string if the cache is empty
    const oldContent = oldMsg.content || "*Original message not in cache (sent before bot restart)*";
    const newContent = newMsg.content || "*No content*";

    const embed = new EmbedBuilder()
        .setAuthor({ name: newMsg.author.tag, iconURL: newMsg.author.displayAvatarURL() })
        .setTitle('✏️ Message Edited')
        .addFields([ // Wrapped in [ ] to fix the Validator crash
            { name: 'Old', value: oldContent.slice(0, 1024) },
            { name: 'New', value: newContent.slice(0, 1024) },
            { name: 'Channel', value: `<#${newMsg.channel.id}>`, inline: true },
            { name: 'User ID', value: `\`${newMsg.author.id}\``, inline: true }
        ])
        .setColor(0xFFA500)
        .setTimestamp();

    // 4. The Jump Button
    const row = new ActionRowBuilder()
        .addComponents(
            new ButtonBuilder()
                .setLabel('Jump to Message')
                .setStyle(ButtonStyle.Link)
                .setURL(newMsg.url)
        );

    logChan.send({ embeds: [embed], components: [row] }).catch(() => { });
});

// --- MESSAGE TRACKING & AUTO-MOD ---
client.on('messageCreate', async (message) => {
    if (message.author.bot || !message.guild) return;

    // --- SUGGESTION CHANNEL ---
    // Anything typed in this channel gets deleted and reposted as a suggestion
    // embed with vote/deny/staff-warn reactions, instead of using /suggest.
    if (process.env.SUGGEST_CHANNEL && message.channel.id === process.env.SUGGEST_CHANNEL && !access.isBlocked(db, message.author.id, 'bot')) {
        if (!message.content?.trim() && message.attachments.size === 0) return;

        const suggestEmbed = createEmbed({
            description: message.content ? `**Suggestion:**\n${message.content}` : '**Suggestion:**',
            footer: 'Staff and members can vote below!',
            image: message.attachments.first()?.url,
        }).setAuthor({ name: `Suggestion from ${message.author.tag}`, iconURL: message.author.displayAvatarURL() });

        try {
            await message.delete();
        } catch (err) {
            console.error('❌ Failed to delete suggestion message:', err.message);
        }

        try {
            const msg = await message.channel.send({ embeds: [suggestEmbed] });
            await msg.react('✅');
            await msg.react('❌');
            await msg.react('⚠️');

            if (!db.suggestions) db.suggestions = {};
            db.suggestions[msg.id] = { authorId: message.author.id, authorTag: message.author.tag };
            await db.save();
        } catch (err) {
            console.error('❌ Failed to post suggestion embed:', err.message);
        }

        return;
    }

    // --- CONFESSIONS CHANNEL ---
    // Anything typed here is deleted and reposted as an anonymous confession.
    try {
        if (!access.isBlocked(db, message.author.id, 'bot') && await confessionChannel.handleConfessionChannelMessage(message, { client, db, safeSave })) return;
    } catch (err) {
        console.error('❌ [confess] channel message handler failed:', err.message);
        return;
    }

    // 🤓 APRIL FOOLS: AI NERD MODE RESPONSE
    if (db.nerds?.includes(message.author.id)) {
        // 30% chance to trigger so it feels more "random" and less like a broken bot
        if (Math.random() < 0.3) {
            try {
                // PATCH: Passing "nerd" to trigger the pedantic persona in your Unified AI function
                const correction = await askAI(message.content, "nerd");

                message.reply(correction)
                    .then(msg => {
                        // Delete the evidence after 60 seconds
                        setTimeout(() => msg.delete().catch(() => { }), 60000);
                    })
                    .catch(err => console.error("Nerd Mode Reply Error:", err));
            } catch (error) {
                console.error("Nerd Mode AI Error:", error);
            }
        }
    }
    // END APRIL FOOLS

    // 1. Message Tracking
    if (!db.stats) db.stats = {};
    if (!db.stats[message.author.id]) db.stats[message.author.id] = { count: 0, allTime: 0 };
    db.stats[message.author.id].count++;
    db.stats[message.author.id].allTime = (db.stats[message.author.id].allTime || 0) + 1;
    if (db.stats[message.author.id].count % 10 === 0) queueSave();


    // 2. AFK System
    if (!db.afk) db.afk = {}; // PATCH: Safety initialization to prevent crash on fresh db

    // --- Part A: Returning from AFK ---
    if (db.afk[message.author.id]) {
        delete db.afk[message.author.id];
        await db.save();

        // Robust Nickname Restore
        if (message.member.manageable && message.member.displayName.startsWith('[AFK]')) {
            const newNick = message.member.displayName.replace(/^\[AFK\]\s*/i, '');
            message.member.setNickname(newNick === message.author.username ? null : newNick).catch(() => { });
        }

        message.channel.send(`👋 Welcome back ${message.author}! Your AFK has been removed.`)
            .then(m => setTimeout(() => m.delete().catch(() => { }), 5000));
    }

    // --- Part B: Mentioning an AFK User ---
    if (message.mentions.users.size > 0) {
        message.mentions.users.forEach(u => {
            const afkData = db.afk[u.id];
            if (afkData) {
                const timeAgo = (typeof dayjs !== 'undefined') ? dayjs(afkData.timestamp).fromNow() : "recently";
                message.reply(`💤 **${u.tag}** is currently AFK: ${afkData.reason} (${timeAgo})`)
                    .then(m => setTimeout(() => m.delete().catch(() => { }), 7000));
            }
        });
    }

    //// 3. Auto-Mod (plain-text pattern + banned-word matching + spam rate limiting — no AI)
    if (db.automodEnabled !== false) {
        const isIgnored = db.ignoredChannels?.some(id => String(id) === String(message.channel.id)) || false;
        const isAdmin = isStaffMember(message.member, message.guild); // all staff are exempt from auto-mod

        if (!isIgnored && !isAdmin) {
            // --- 3a. Spam rate limiting ---
            // Two independent rate windows per user, tracked in memory only
            // (no need to persist exact timestamps to Upstash):
            //   - 50+ messages in 10s  -> 7 minute mute  ("burst")
            //   - 100+ messages in 60s -> 10 minute mute ("sustained")
            // Repeat offenders (anyone who has already triggered either tier
            // before, within the last 30 days) get a flat 20 minute mute
            // instead, regardless of which tier they tripped this time.
            //
            // SPAM_CHANNEL (.env) is exempt from spam rate limiting only —
            // messages posted there aren't tracked or counted at all, but
            // banned-word/scam-link checks below still apply there normally.
            const isSpamChannel = process.env.SPAM_CHANNEL && String(message.channel.id) === String(process.env.SPAM_CHANNEL);

            if (!isSpamChannel) {
                const now = Date.now();
                const userId = message.author.id;
                const timestamps = (spamTracker.get(userId) || []).filter(t => now - t <= 60_000);
                timestamps.push(now);
                spamTracker.set(userId, timestamps);

                const count10s = timestamps.filter(t => now - t <= 10_000).length;
                const count60s = timestamps.length;

                let spamTier = null;
                if (count10s >= 50) spamTier = 'burst';
                else if (count60s >= 100) spamTier = 'sustained';

                if (spamTier) {
                    if (!db.spamOffences) db.spamOffences = {};
                    // Backward/format-safe: earlier version stored a plain number.
                    // Normalize to { count, lastOffenseAt } either way.
                    const existing = db.spamOffences[userId];
                    const prevRecord = typeof existing === 'number'
                        ? { count: existing, lastOffenseAt: now }
                        : (existing || { count: 0, lastOffenseAt: 0 });

                    const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
                    const isStale = (now - prevRecord.lastOffenseAt) > THIRTY_DAYS_MS;
                    const priorSpamOffences = isStale ? 0 : prevRecord.count;

                    db.spamOffences[userId] = { count: priorSpamOffences + 1, lastOffenseAt: now };
                    spamTracker.delete(userId); // reset burst tracking now that we've acted on it

                    const isRepeat = priorSpamOffences >= 1;
                    const muteMinutes = isRepeat ? 20 : (spamTier === 'burst' ? 7 : 10);
                    const reason = isRepeat
                        ? 'Auto-Mod (spam, repeat offender)'
                        : spamTier === 'burst'
                            ? 'Auto-Mod (spam: 50+ messages in 10s)'
                            : 'Auto-Mod (spam: 100+ messages in 60s)';

                    try {
                        if (message.member.moderatable) {
                            await message.member.timeout(muteMinutes * 60 * 1000, reason);
                        }
                    } catch (e) { console.error('Spam mute failed:', e.message); }

                    const newCaseId = db.cases.length > 0 ? Math.max(...db.cases.map(c => c.id)) + 1 : 1;
                    db.cases.push({
                        id: newCaseId,
                        type: `🔇 ${muteMinutes}M MUTE`,
                        user: message.author.tag, userId: message.author.id,
                        reason, moderator: 'SYSTEM', timestamp: new Date()
                    });
                    await db.save();

                    logAction(
                        message.guild,
                        `🚨 Auto-Mod | Case #${newCaseId}`,
                        `User: ${message.author.tag}\nReason: ${reason}\nAction: 🔇 ${muteMinutes}M MUTE`,
                        0xFF0000
                    );

                    return; // spam already handled for this message; skip the checks below
                }
            } // end !isSpamChannel

            // --- 3b. Deterministic scam/phishing patterns + banned words ---
            const content = message.content;
            let result = { flagged: false, reason: null };

            // Deterministic scam/phishing link patterns — always-on, no
            // context needed (a fake nitro gift link is always a fake
            // nitro gift link).
            const SCAM_PATTERNS = [
                /discord\.gift\/\w+/i,
                /free\s*nitro.{0,15}(click|claim|link|http)/i,
                /steam-?gift.{0,15}(claim|http)/i,
            ];
            if (SCAM_PATTERNS.some((re) => re.test(content))) {
                result = { flagged: true, reason: 'scam_link' };
            } else if (db.bannedWords?.length) {
                const matchedWord = db.bannedWords.find((w) =>
                    new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(content)
                );
                if (matchedWord) {
                    result = { flagged: true, reason: 'wordlist', matchedWord };
                }
            }

            if (result.flagged) {
                await message.delete().catch(() => {});
                const { action, caseId } = await applyEscalation(
                    message.guild,
                    message.author,
                    message.member,
                    `Auto-Mod (${result.reason}${result.matchedWord ? `: ${result.matchedWord}` : ''})`,
                    'SYSTEM'
                );
                logAction(
                    message.guild,
                    `🚨 Auto-Mod | Case #${caseId}`,
                    `User: ${message.author.tag}\nReason: ${result.reason}\nAction: ${action}`,
                    0xFF0000
                );
            }
        }
    } // end automodEnabled check
});

// --- SUGGESTION CHANNEL REACTIONS ---
// ⚠️ is staff-only: anyone else's ⚠️ reaction gets stripped immediately.
// When staff use it, it issues a real warning (via the same escalation ladder
// as /strike and auto-mod) against whoever posted the suggestion.
//
//  - Only ONE warning is ever issued per suggestion, no matter how many staff
//    add ⚠️. Every staff reactor is tracked in db.suggestions[id].warnReactors.
//  - The warning is automatically removed as soon as ANY staff member takes
//    their ⚠️ off (or the ⚠️ reactions are cleared by a mod). Any ⚠️ left by
//    other staff is cleared too so the message matches the warn state.
//  - Staff members' suggestions can never be warned.
//  - If the same suggestion is flagged again later, a fresh warning is issued.

// Serialises ⚠️ add/remove handling per suggestion message so two staff
// reacting at the same moment can't both slip past the "already warned" check.
const suggestionWarnQueues = new Map();
const runSuggestionWarnTask = (messageId, task) => {
    const prev = suggestionWarnQueues.get(messageId) || Promise.resolve();
    const next = prev.catch(() => {}).then(task);
    suggestionWarnQueues.set(messageId, next);
    next.finally(() => {
        if (suggestionWarnQueues.get(messageId) === next) suggestionWarnQueues.delete(messageId);
    }).catch(() => {});
    return next;
};

// Reverses the warning that was issued for a suggestion: deletes the case,
// takes one offence off the author's count, and lifts any mute/ban that the
// escalation ladder applied for it (kicks can't be undone).
const undoSuggestionWarn = async (guild, messageUrl, suggestion, removedBy) => {
    const caseId = suggestion.warnCaseId;
    const action = suggestion.warnAction || 'WARN';
    const authorId = suggestion.authorId;
    const reason = 'Suggestion warning removed (staff un-reacted ⚠️)';
    const notes = [];

    const caseIndex = db.cases.findIndex(c => c.id === caseId);
    if (caseIndex !== -1) {
        db.cases.splice(caseIndex, 1);
        db.offences[authorId] = Math.max(0, (db.offences[authorId] || 0) - 1);

        try {
            if (action.includes('MUTE')) {
                const member = await guild.members.fetch(authorId).catch(() => null);
                if (member) {
                    await member.timeout(null, reason);
                    notes.push('mute lifted');
                }
            } else if (action.includes('BAN')) {
                await guild.members.unban(authorId, reason);
                notes.push('ban lifted');
            } else if (action.includes('KICK')) {
                notes.push('kick could not be undone');
            }
        } catch (e) {
            console.error('Suggestion warn undo action failed:', e.message);
            notes.push(`could not reverse ${action}`);
        }
    } else {
        notes.push('case was already deleted');
    }

    delete suggestion.warnCaseId;
    delete suggestion.warnAction;
    suggestion.warnReactors = [];
    await db.save();

    const authorTag = suggestion.authorTag || authorId;
    logAction(
        guild,
        `➖ Suggestion Warn Removed | Case #${caseId}`,
        `User: ${authorTag}\nRemoved by: ${removedBy}\nOriginal action: ${action}${notes.length ? `\nNotes: ${notes.join(', ')}` : ''}\nSuggestion: ${messageUrl}`,
        0x9ECE6A
    );
};

client.on('messageReactionAdd', async (reaction, user) => {
    try {
        if (user.bot) return;
        if (!process.env.SUGGEST_CHANNEL) return;
        if (reaction.partial) reaction = await reaction.fetch().catch(() => null);
        if (!reaction || reaction.message.channel.id !== process.env.SUGGEST_CHANNEL) return;
        if (reaction.emoji.name !== '⚠️') return;

        const guild = reaction.message.guild;
        if (!guild) return;

        const member = await guild.members.fetch(user.id).catch(() => null);

        if (!isStaffMember(member, guild)) {
            await reaction.users.remove(user.id).catch(() => {});
            return;
        }

        const messageId = reaction.message.id;
        const messageUrl = reaction.message.url;

        await runSuggestionWarnTask(messageId, async () => {
            const suggestion = db.suggestions?.[messageId];
            if (!suggestion) {
                // No record of who posted this one (e.g. reacted on an old/legacy
                // suggestion) — leave the reaction as a manual flag only.
                return;
            }

            const targetMember = await guild.members.fetch(suggestion.authorId).catch(() => null);

            // Staff can't have moderator actions taken against them.
            if (targetMember && isStaffMember(targetMember, guild)) return;

            if (!Array.isArray(suggestion.warnReactors)) suggestion.warnReactors = [];
            if (!suggestion.warnReactors.includes(user.id)) suggestion.warnReactors.push(user.id);

            // Someone already triggered the warning for this suggestion — just
            // record this staff member as another reactor, no second warning.
            if (suggestion.warnCaseId) {
                await db.save();
                return;
            }

            const targetUser = targetMember?.user || await client.users.fetch(suggestion.authorId).catch(() => null);
            if (!targetUser) {
                suggestion.warnReactors = suggestion.warnReactors.filter(id => id !== user.id);
                await db.save();
                return;
            }

            const { action, caseId } = await applyEscalation(
                guild,
                targetUser,
                targetMember,
                'Suggestion flagged by staff (⚠️ reaction)',
                user.tag
            );

            suggestion.warnCaseId = caseId;
            suggestion.warnAction = action;
            await db.save();

            logAction(
                guild,
                `⚠️ Suggestion Warned | Case #${caseId}`,
                `User: ${targetUser.tag}\nStaff: ${user.tag}\nAction: ${action}\nSuggestion: ${messageUrl}`,
                0xE0AF68
            );
        });
    } catch (err) {
        console.error('❌ Suggestion reaction handler error:', err.message);
    }
});

// A staff member took their ⚠️ off. That removes the warning, no matter who
// else is still reacting.
client.on('messageReactionRemove', async (reaction, user) => {
    try {
        if (user.partial) user = await user.fetch().catch(() => user);
        if (user.bot) return;
        if (!process.env.SUGGEST_CHANNEL) return;
        if (reaction.partial) await reaction.fetch().catch(() => {});
        if (reaction.message.channelId !== process.env.SUGGEST_CHANNEL) return;
        if (reaction.emoji.name !== '⚠️') return;

        const guild = reaction.message.guild || client.guilds.cache.get(reaction.message.guildId);
        if (!guild) return;

        const messageId = reaction.message.id;
        const messageUrl = `https://discord.com/channels/${guild.id}/${reaction.message.channelId}/${messageId}`;

        await runSuggestionWarnTask(messageId, async () => {
            const suggestion = db.suggestions?.[messageId];
            // Ignore anyone who never counted as a staff reactor (e.g. a
            // non-staff ⚠️ that the bot stripped straight away).
            if (!suggestion?.warnReactors?.includes(user.id)) return;

            suggestion.warnReactors = suggestion.warnReactors.filter(id => id !== user.id);

            if (!suggestion.warnCaseId) {
                await db.save();
                return;
            }

            await undoSuggestionWarn(guild, messageUrl, suggestion, user.tag || user.id);

            // The warn is gone, so clear any ⚠️ other staff left on it too.
            // (Fires messageReactionRemoveEmoji, which is a no-op now that the
            // warn is already undone.)
            await reaction.remove().catch(() => {});
            // Put the bot's own ⚠️ back so staff can flag it again later.
            await reaction.message.react('⚠️').catch(() => {});
        });
    } catch (err) {
        console.error('❌ Suggestion reaction remove handler error:', err.message);
    }
});

// A mod cleared every reaction (or just the ⚠️ ones) off a suggestion — treat
// that as every staff reactor withdrawing, so the warning is removed too.
const clearSuggestionWarnReactors = async (message, removedBy) => {
    if (!process.env.SUGGEST_CHANNEL) return;
    if (message.channelId !== process.env.SUGGEST_CHANNEL) return;

    const guild = message.guild || client.guilds.cache.get(message.guildId);
    if (!guild) return;

    const messageId = message.id;
    const messageUrl = `https://discord.com/channels/${guild.id}/${message.channelId}/${messageId}`;

    await runSuggestionWarnTask(messageId, async () => {
        const suggestion = db.suggestions?.[messageId];
        if (!suggestion) return;
        if (!suggestion.warnCaseId) {
            suggestion.warnReactors = [];
            await db.save();
            return;
        }
        await undoSuggestionWarn(guild, messageUrl, suggestion, removedBy);
    });
};

client.on('messageReactionRemoveEmoji', async (reaction) => {
    try {
        if (reaction.emoji.name !== '⚠️') return;
        await clearSuggestionWarnReactors(reaction.message, 'Reactions cleared');
    } catch (err) {
        console.error('❌ Suggestion reaction clear handler error:', err.message);
    }
});

client.on('messageReactionRemoveAll', async (message) => {
    try {
        await clearSuggestionWarnReactors(message, 'Reactions cleared');
    } catch (err) {
        console.error('❌ Suggestion reaction clear-all handler error:', err.message);
    }
});

// --- LOA AUTO-EXPIRY CHECKER ---
setInterval(async () => {
    const now = new Date();
    let changed = false;

    for (const userId in db.loa) {
        const loaData = db.loa[userId];

        // 🛡️ GUARD: Skip if the data is missing, not approved, or has no duration string
        if (!loaData || loaData.status !== 'Approved' || !loaData.duration) {
            continue;
        }

        try {
            const parts = loaData.duration.split(/[- :]/);

            // Ensure we actually have all date parts (Year, Month, Day, Hour, Minute)
            if (parts.length < 5) {
                console.log(`⚠️ Skipping malformed LOA duration for ${userId}: ${loaData.duration}`);
                continue;
            }

            const expiryDate = new Date(parts[0], parts[1] - 1, parts[2], parts[3], parts[4]);

            // Check if the date is actually valid before comparing
            if (isNaN(expiryDate.getTime())) continue;

            if (now >= expiryDate) {
                console.log(`⏰ LOA Expired for: ${userId}`);

                delete db.loa[userId];
                changed = true;

                const guild = client.guilds.cache.first();

                // 2. Send DM to the staff member
                try {
                    const targetUser = await client.users.fetch(userId).catch(() => null);
                    if (targetUser && guild) {
                        await targetUser.send(`📅 **LOA Ended:** Your Leave of Absence in **${guild.name}** has reached its end date. Welcome back!`).catch(() => { });
                    }
                } catch (err) {
                    console.log(`Could not DM user ${userId}.`);
                }

                // 3. Log to Mod Logs
                if (guild && db.modLogChannel && typeof logAction === 'function') {
                    logAction(guild, '📂 LOA Auto-Expired', `<@${userId}>'s Leave of Absence has reached its end date and was automatically removed.`, 0x00FF00);
                }
            }
        } catch (err) {
            console.error(`❌ Error processing LOA expiry for ${userId}:`, err);
        }
    }

    if (changed) await db.save();
}, 5000);

// --- LOA AUTO-ACTIVATION CHECKER (pre-scheduled LOAs) ---
setInterval(async () => {
    const now = new Date();
    let changed = false;

    for (const userId in db.loa) {
        const loaData = db.loa[userId];

        // Only care about entries waiting to start
        if (!loaData || loaData.status !== 'Scheduled' || !loaData.startDate) {
            continue;
        }

        try {
            const startDate = new Date(loaData.startDate * 1000);
            if (isNaN(startDate.getTime())) continue;

            if (now >= startDate) {
                console.log(`▶️ LOA activated (start date reached) for: ${userId}`);

                db.loa[userId].status = 'Approved';
                changed = true;

                const guild = client.guilds.cache.first();

                try {
                    const targetUser = await client.users.fetch(userId).catch(() => null);
                    if (targetUser && guild) {
                        await targetUser.send(`📅 **LOA Started:** Your pre-scheduled Leave of Absence in **${guild.name}** has now begun, until \`${loaData.duration}\`.`).catch(() => { });
                    }
                } catch (err) {
                    console.log(`Could not DM user ${userId} about LOA activation.`);
                }

                if (guild && db.modLogChannel && typeof logAction === 'function') {
                    logAction(guild, '📂 LOA Started', `<@${userId}>'s pre-scheduled Leave of Absence has begun (until \`${loaData.duration}\`).`, 0x3498DB);
                }
            }
        } catch (err) {
            console.error(`❌ Error processing LOA activation for ${userId}:`, err);
        }
    }

    if (changed) await db.save();
}, 5000);


// --- HUGGING FACE AI INTEGRATION ---
// NOTE: HF retired api-inference.huggingface.co in favor of
// router.huggingface.co ("Inference Providers"). The old HfInference
// class (v2.x) built URLs against the retired host, which is why you'd
// see ENOTFOUND for api-inference.huggingface.co in the logs. InferenceClient
// (v3+) targets the new router automatically.
const { InferenceClient } = require("@huggingface/inference");
const hf = process.env.HF_TOKEN ? new InferenceClient(process.env.HF_TOKEN) : null;

// --- UNIFIED AI FUNCTION ---
async function askAI(prompt, type = "default") {
    if (!hf) {
        return "❌ AI is not configured. Add HF_TOKEN to .env to enable AI responses.";
    }

    const systemPrompt = type === "nerd"
        ? "You are a pedantic, 'Well, actually' nerd. Briefly correct the user's message in a condescending but funny way. Start with '🤓 Actually...' and stay under 50 words."
        : "You are the official AI assistant for OsQarek's Universe. Be helpful, slightly mysterious, and use a dark neon aesthetic in your tone. Keep responses concise.";

    try {
        const response = await hf.chatCompletion({
            model: "Qwen/Qwen3.8-27B",
            provider: "featherless-ai",
            messages: [
                { role: "system", content: systemPrompt },
                { role: "user", content: prompt }
            ],
            max_tokens: type === "nerd" ? 100 : 500,
            temperature: 0.7
        });

        return response.choices[0].message.content;
    } catch (error) {
        console.error("HF AI Function Error:", error);
        if (error?.httpResponse?.body) {
            console.error("HF AI Function Error body:", JSON.stringify(error.httpResponse.body, null, 2));
        }
        return type === "nerd"
            ? "🤓 Actually, my connection to the Hugging Face API is currently recalibrating."
            : "❌ The connection to the stars was lost.";
    }
}

// --- DM MODMAIL RELAY ---
// If a user DMs the bot, forward the message to the mod log channel with a
// "Reply" button. Staff click Reply, type a response in the modal, and it
// gets sent back to the user's DMs. This repeats indefinitely in both directions.
client.on('messageCreate', async (message) => {
    if (message.author.bot) return;
    if (db.modmailEnabled === false) return;
    if (message.guild) return; // Only handle DMs here
    if (access.isBlocked(db, message.author.id, 'modmail')) return; // switched off in Settings -> Access control: ignore silently

    if (!db.modLogChannel) {
        return message.reply("⚠️ Sorry, this server hasn't set up a relay channel yet. Staff won't see your message.").catch(() => {});
    }

    const relayChannel = client.channels.cache.get(db.modLogChannel) || await client.channels.fetch(db.modLogChannel).catch(() => null);
    if (!relayChannel) return;

    const dmEmbed = new EmbedBuilder()
        .setTitle('📨 New DM Received')
        .setDescription(message.content || '*[No text content]*')
        .addFields(
            { name: 'From', value: `${message.author.tag} (${message.author.id})`, inline: false }
        )
        .setColor(0x5865F2)
        .setThumbnail(message.author.displayAvatarURL())
        .setTimestamp();

    const files = message.attachments.size > 0
        ? [...message.attachments.values()].map(a => a.url)
        : [];

    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`dmreply_${message.author.id}`)
            .setLabel('Reply')
            .setStyle(ButtonStyle.Primary)
    );

    try {
        await relayChannel.send({ embeds: [dmEmbed], files, components: [row] });
        await message.react('✅').catch(() => {});
    } catch (err) {
        console.error('❌ Failed to relay DM to staff:', err.message);
    }
});



client.on('messageCreate', async (message) => {
    if (message.author.bot) return;
    if (!message.guild) return; // DMs are handled by the modmail relay above

    // 1. GLOBAL TOGGLE CHECK
    if (db.aiEnabled === false) return;
    if (access.isBlocked(db, message.author.id, 'bot')) return; // switched off in Settings -> Access control

    // 2. CONTEXT CHECK (Mention only, since DMs are excluded above)
    const isMentioned = message.mentions.has(client.user);
    if (!isMentioned) return;

    const prompt = message.content.replace(`<@${client.user.id}>`, '').trim();
    if (!prompt) return message.reply("🌌 I'm listening. What's on your mind?");

    try {
        await message.channel.sendTyping();

        const response = await hf.chatCompletion({
            model: "Qwen/Qwen3.8-27B",
            provider: "featherless-ai",
            messages: [
                {
                    role: "system",
                    content: "You are the official AI assistant for OsQarek's Universe. Be helpful, slightly mysterious, and use a dark neon aesthetic in your tone. Keep responses concise."
                },
                {
                    role: "user",
                    content: prompt
                }
            ],
            max_tokens: 500,
            temperature: 0.7
        });

        const aiText = response.choices[0].message.content;

        const aiEmbed = createEmbed({
            client,
            author: 'Universe AI',
            description: aiText.substring(0, 4096),
            footer: `OsQarek's Universe • Requested by ${message.author.tag}`,
        });

        await message.reply({ embeds: [aiEmbed] });

    } catch (error) {
        // Silently fail for 429 (quota) or 503 (loading) to keep logs clean
        if (error.message.includes('503')) {
            return message.reply("⏳ The cosmic engines are warming up. Try again in a few seconds!");
        }
        if (error.message.includes('429')) {
            return message.reply("⏳ The AI is currently at its limit. Please try again in a minute.");
        }

        console.error("HF AI Error:", error);
        await message.reply("❌ The connection to the stars was lost. Try again later.");
    }
});


// --- REMINDER CHECKER ---
setInterval(async () => {
    const now = Date.now();
    if (db.remindersEnabled === false) return;
    const dueReminders = db.reminders.filter(r => r.expiresAt <= now);

    if (dueReminders.length > 0) {
        // 1. Remove them from DB IMMEDIATELY to prevent double-reminding on lag
        db.reminders = db.reminders.filter(r => r.expiresAt > now);
        await db.save();

        for (const reminder of dueReminders) {
            try {
                const user = await client.users.fetch(reminder.userId).catch(() => null);
                if (user) {
                    const dmEmbed = new EmbedBuilder()
                        .setTitle('⏰ Reminder!')
                        .setDescription(`You asked me to remind you:\n> **${reminder.task}**`)
                        .setColor(0x00FF00)
                        .setTimestamp();

                    await user.send({ embeds: [dmEmbed] }).catch(async () => {
                        const channel = await client.channels.fetch(reminder.channelId).catch(() => null);
                        if (channel) {
                            await channel.send(`⏰ <@${reminder.userId}>, your reminder: **${reminder.task}** (DMs closed)`).catch(() => { });
                        }
                    });
                }
            } catch (err) { console.error("❌ Reminder loop error:", err); }
        }
    }
}, 10000);

// Render sends SIGTERM on every redeploy/restart. A deploy that interrupts the startup scan is not a crash,
// so don't let it count toward the failsafe (which switches the sync to cache:false after 2 incomplete runs).
// A real OOM kill is SIGKILL, never reaches this handler, and still counts.
let sigtermHandled = false;
process.on('SIGTERM', async () => {
    if (sigtermHandled) return;
    sigtermHandled = true;
    console.log("💾 SIGTERM received (deploy/restart). Syncing database...");
    try {
        if (startupSyncRunning) {
            db.startupSyncConsecutiveFailures = Math.max(0, (db.startupSyncConsecutiveFailures || 0) - 1);
            console.log("📊 Startup sync interrupted by a clean shutdown — not counting it toward the failsafe.");
        }
        await Promise.race([db.save(), new Promise(resolve => setTimeout(resolve, 10000))]);
    } catch (err) {
        console.error("❌ SIGTERM save failed:", err.message);
    }
    process.exit(0);
});

process.on('SIGINT', async () => {
    console.log("💾 SIGINT received. Syncing database...");
    
    // We call the async save and wait for it
    await db.save();
    
    console.log("💾 Database synced. Shutting down.");
    process.exit(0);
});

// -- WELCOME & GOODBYE MODULE ---
const sharp = require('sharp');
const Discord = require('discord.js'); // -- Dynamically ensures AttachmentBuilder is available safely

// 1. WELCOME FEATURE
client.on('guildMemberAdd', async (member) => {
    if (db.welcomeEnabled === false) return;
    const welcomeChannel = member.guild.channels.cache.get('771479661573832744');
    if (!welcomeChannel) return console.log("⚠️ Welcome channel not found.");

    try {
        const avatarUrl = member.user.displayAvatarURL({ extension: 'png', size: 256 });

        const response = await axios.get(avatarUrl, { responseType: 'arraybuffer' });
        const avatarBuffer = Buffer.from(response.data);

        const invertedBuffer = await sharp(avatarBuffer)
            .negate({ alpha: false })
            .png()
            .toBuffer();

        // Safe reference through the local Discord instance
        const attachment = new Discord.AttachmentBuilder(invertedBuffer, { name: 'inverted-avatar.png' });

        await welcomeChannel.send({
            content: `👋 <@${member.id}> has joined.`,
            files: [attachment]
        });

    } catch (error) {
        console.error(`❌ Welcome Feature Error: ${error.message}`);
        welcomeChannel.send({ content: `👋 <@${member.id}> has joined.` }).catch(() => {});
    }
});

// 2. GOODBYE FEATURE (API Fallback Engine)
client.on('guildMemberRemove', async (member) => {
    if (db.welcomeEnabled === false) return;
   // -- This log is placed at the absolute entry point to ensure visibility in your terminal
    console.log(`⚠️ DISPATCH: A leave packet was received for ID: ${member.id}`);
    
    const goodbyeChannel = member.guild.channels.cache.get('831254170900103248');
    if (!goodbyeChannel) {
        return console.log("❌ CRITICAL: Goodbye channel 831254170900103248 could not be resolved from cache.");
    }

    try {
     //   -- Force fetch the complete User structural profile from the Discord API 
      //  -- This guarantees we have the avatar even if the member was completely uncached
        const targetUser = await client.users.fetch(member.id, { force: true });
        console.log(`⚙️ API Fetch Success: Processing black & white avatar for ${targetUser.username}`);

        const avatarUrl = targetUser.displayAvatarURL({ extension: 'png', size: 256 });
        
        const response = await axios.get(avatarUrl, { responseType: 'arraybuffer' });
        const avatarBuffer = Buffer.from(response.data);

        const bwBuffer = await sharp(avatarBuffer)
            .grayscale() 
            .png()
            .toBuffer();

        const attachment = new Discord.AttachmentBuilder(bwBuffer, { name: 'goodbye-avatar.png' });

        await goodbyeChannel.send({
            content: `👋 <@${targetUser.id}> has left.`,
            files: [attachment]
        });
        console.log(`✅ SUCCESS: Goodbye message sent for ${targetUser.username}`);

    } catch (error) {
        console.error(`❌ Goodbye Processing Error: ${error.message}`);
        
       // -- Rock-solid text-only fallback string
        goodbyeChannel.send({ content: `👋 <@${member.id}> has left.` }).catch((err) => {
            console.error("❌ Fatal network drop; fallback failed:", err.message);
        });
    }
});


// --- FEATURE BUNDLE (raid protection, ban-evasion flags, impersonation guard,
// timed actions, giveaways, polls, case search, audit viewer, analytics, per-feature settings) ---
features.init({
    client, db, app, GUILD_ID,
    safeSave, logAction, createEmbed,
    STAFF_ROLE_IDS, isStaffMember, getCachedMembers,
    checkAuth, renderDashboard, isAdminRank, baseUrl: PUBLIC_BASE_URL,
    sendStaffIdDm, // used by features/security.js (DMs the new Staff ID after a recovery unlock)
    getAdminUsers, // used by features/security.js (staff login lockout + OTP unlock)
    staffIdTools,  // encrypted/hashed Staff ID checks for features/security.js
});

// --- BOT STARTUP ---
(async () => {
    try {
        if (!process.env.TOKEN) {
            console.error("❌ Startup aborted: process.env.TOKEN is missing/empty. Check Render's Environment tab.");
            return;
        }
        console.log(`🔑 Attempting Discord login... (token length: ${process.env.TOKEN.length})`);

        await client.login(process.env.TOKEN);
        console.log("🔑 client.login() resolved successfully.");
    } catch (err) {
        const msg = (err && err.message) ? err.message : String(err);
        if (msg.includes('503') || msg.includes('Service Unavailable')) {
            console.error("⚠️ Discord API is down (503). Retrying is blocked by the outage.");
        } else {
            console.error("❌ Startup failed:", err);
        }
        // Optional: process.exit(1) if you want it to stop, 
        // or a setTimeout to retry once the API is back.
    }
})();
