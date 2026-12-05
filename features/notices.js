// Customisable text for the REAL lockdown and raid messages (the drill notices are handled in lockdown.js).
//   lockdown   – public notice posted in every channel when the server is really locked (/mod lockdown scope:Server or
//                the dashboard). Deleted again on unlock. Leave title AND message blank = no public notice (the old behaviour).
//   raidStart  – the staff alert posted when raid mode turns on. Blank fields use the built-in text.
//   raidEnd    – the staff alert posted when raid mode ends. Blank fields use the built-in text.
// Stored in db.features.notices[key] = { title, message, footer }. Blank / missing fields fall back to the default.
// Text can contain placeholders such as {moderator}; they are replaced when the message is sent.
const context = require('./context');
const { store } = require('./util');

const NOTICES = {
    lockdown: {
        label: 'Server lockdown notice (posted in every channel)',
        fields: { title: 200, message: 1500, footer: 150 },
        placeholders: ['{moderator}', '{reason}'],
        blankMeans: 'No public notice is posted (only the log message), exactly like before.',
    },
    raidStart: {
        label: 'Raid mode alert (staff alert channel)',
        fields: { title: 200, message: 1500 },
        placeholders: ['{joins}', '{seconds}', '{threshold}', '{ends}', '{moderator}'],
        blankMeans: 'The built-in alert text is used.',
    },
    raidEnd: {
        label: 'Raid mode ended (staff alert channel)',
        fields: { title: 200, message: 1500 },
        placeholders: ['{duration}', '{by}'],
        blankMeans: 'The built-in text is used.',
    },
};

function all() {
    const { db } = context.get();
    return store(db, 'notices', {});
}

function get(key) {
    const c = all()[key];
    return c && typeof c === 'object' ? c : {};
}

// Returns the custom value for a field, or `fallback` when it is blank / not set.
function pick(key, field, fallback = null) {
    const v = get(key)[field];
    return typeof v === 'string' && v.trim() ? v.trim() : fallback;
}

// Replaces {placeholders}; unknown ones are left as typed.
function fill(text, vars = {}) {
    return String(text).replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : m));
}

function set(key, input) {
    const def = NOTICES[key];
    if (!def) return { ok: false, error: 'Unknown message.' };
    const clean = {};
    for (const [field, max] of Object.entries(def.fields)) {
        const v = String(input?.[field] ?? '').replace(/\r\n/g, '\n').trim();
        if (!v) continue;
        if (v.length > max) return { ok: false, error: `${field[0].toUpperCase() + field.slice(1)} is too long (max ${max} characters).` };
        clean[field] = v;
    }
    const a = all();
    if (Object.keys(clean).length) a[key] = clean; else delete a[key];
    return { ok: true, custom: Object.keys(clean) };
}

function reset(key) {
    if (!NOTICES[key]) return { ok: false, error: 'Unknown message.' };
    delete all()[key];
    return { ok: true };
}

module.exports = { NOTICES, get, pick, fill, set, reset };
