// Passkey (WebAuthn) sign-in for STAFF logins (the username/password dashboard accounts in db.adminUsers).
//   - Staff add passkeys from /account/passkeys while signed in (username + password), then can use
//     "Sign in with a passkey" on the staff login page instead of typing a username and password.
//   - Passkeys are discoverable (usernameless) and always require user verification (fingerprint / face / device PIN),
//     so a passkey login is "something you have + something you are/know".
//   - No external library: registration (attestation "none") and sign-in (assertion) are verified here with node:crypto.
//     Supported algorithms: ES256 (-7), RS256 (-257), EdDSA (-8) - which covers every mainstream passkey provider.
// Stored on the account: account.passkeys = [{ id, jwk, alg, counter, name, createdAt, lastUsedAt, transports }]
// Config (optional env): PASSKEY_ORIGIN (e.g. https://example.com) and PASSKEY_RP_ID (e.g. example.com).
// Without them the origin is taken from DASHBOARD_CALLBACK_URL, then from the request itself.
const crypto = require('crypto');

const MAX_PASSKEYS = 10;
const CHALLENGE_TTL = 5 * 60 * 1000;
const b64u = (buf) => Buffer.from(buf).toString('base64url');
const fromB64u = (s) => Buffer.from(String(s || ''), 'base64url');
const sha256 = (data) => crypto.createHash('sha256').update(data).digest();
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

// ---------- minimal CBOR decoder (enough for attestation objects and COSE keys) ----------
function cborDecode(buf, offset = 0) {
    let pos = offset;
    function read() {
        if (pos >= buf.length) throw new Error('CBOR: unexpected end');
        const ib = buf[pos++];
        const major = ib >> 5;
        const info = ib & 0x1f;
        let n;
        if (info < 24) n = info;
        else if (info === 24) { n = buf[pos]; pos += 1; }
        else if (info === 25) { n = buf.readUInt16BE(pos); pos += 2; }
        else if (info === 26) { n = buf.readUInt32BE(pos); pos += 4; }
        else if (info === 27) { n = Number(buf.readBigUInt64BE(pos)); pos += 8; }
        else if (major === 7 && info === 31) throw new Error('CBOR: indefinite length not supported');
        else throw new Error('CBOR: unsupported additional info');
        switch (major) {
            case 0: return n;
            case 1: return -1 - n;
            case 2: { const v = buf.subarray(pos, pos + n); if (v.length !== n) throw new Error('CBOR: truncated'); pos += n; return Buffer.from(v); }
            case 3: { const v = buf.subarray(pos, pos + n); if (v.length !== n) throw new Error('CBOR: truncated'); pos += n; return v.toString('utf8'); }
            case 4: { if (n > 1024) throw new Error('CBOR: array too large'); const a = []; for (let i = 0; i < n; i++) a.push(read()); return a; }
            case 5: { if (n > 1024) throw new Error('CBOR: map too large'); const m = new Map(); for (let i = 0; i < n; i++) { const k = read(); m.set(k, read()); } return m; }
            case 6: return read(); // tag: ignore the tag, keep the value
            case 7: if (info === 20) return false; if (info === 21) return true; if (info === 22 || info === 23) return null; throw new Error('CBOR: unsupported simple value');
        }
        throw new Error('CBOR: bad type');
    }
    const value = read();
    return { value, offset: pos };
}

// ---------- WebAuthn parsing / verification ----------
function parseAuthData(authData) {
    if (authData.length < 37) throw new Error('Authenticator data is too short.');
    const out = {
        rpIdHash: authData.subarray(0, 32),
        flags: authData[32],
        counter: authData.readUInt32BE(33),
    };
    out.up = !!(out.flags & 0x01);
    out.uv = !!(out.flags & 0x04);
    out.hasCredential = !!(out.flags & 0x40);
    if (out.hasCredential) {
        if (authData.length < 55) throw new Error('Attested credential data is too short.');
        const idLen = authData.readUInt16BE(53);
        if (idLen < 1 || idLen > 1023 || authData.length < 55 + idLen) throw new Error('Credential ID has an invalid length.');
        out.credentialId = Buffer.from(authData.subarray(55, 55 + idLen));
        const { value } = cborDecode(authData, 55 + idLen);
        out.coseKey = value;
    }
    return out;
}

// COSE key (Map) -> { jwk, alg }
function coseToJwk(cose) {
    if (!(cose instanceof Map)) throw new Error('Public key is not a COSE key.');
    const kty = cose.get(1), alg = cose.get(3);
    if (kty === 2 && (alg === -7 || alg === undefined) && cose.get(-1) === 1) {
        const x = cose.get(-2), y = cose.get(-3);
        if (!Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) throw new Error('Bad EC public key.');
        return { alg: -7, jwk: { kty: 'EC', crv: 'P-256', x: b64u(x), y: b64u(y) } };
    }
    if (kty === 3 && (alg === -257 || alg === undefined)) {
        const n = cose.get(-1), e = cose.get(-2);
        if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e) || n.length < 128) throw new Error('Bad RSA public key.');
        return { alg: -257, jwk: { kty: 'RSA', n: b64u(n), e: b64u(e) } };
    }
    if (kty === 1 && (alg === -8 || alg === undefined) && cose.get(-1) === 6) {
        const x = cose.get(-2);
        if (!Buffer.isBuffer(x) || x.length !== 32) throw new Error('Bad Ed25519 public key.');
        return { alg: -8, jwk: { kty: 'OKP', crv: 'Ed25519', x: b64u(x) } };
    }
    throw new Error('This passkey uses an unsupported algorithm.');
}

function parseClientData(clientDataJSON, { type, challenge, origin }) {
    let cd;
    try { cd = JSON.parse(Buffer.from(clientDataJSON).toString('utf8')); } catch { throw new Error('Bad client data.'); }
    if (cd.type !== type) throw new Error('Wrong ceremony type.');
    if (!safeEq(cd.challenge || '', challenge)) throw new Error('The challenge did not match. Please try again.');
    if (cd.origin !== origin) throw new Error('The request came from an unexpected origin.');
    if (cd.crossOrigin === true) throw new Error('Cross-origin requests are not allowed.');
    return cd;
}

// Registration ("attestation: none"): returns the data to store.
function verifyRegistration({ clientDataJSON, attestationObject }, { challenge, origin, rpId }) {
    parseClientData(clientDataJSON, { type: 'webauthn.create', challenge, origin });
    const att = cborDecode(attestationObject).value;
    if (!(att instanceof Map) || !Buffer.isBuffer(att.get('authData'))) throw new Error('Bad attestation object.');
    const ad = parseAuthData(att.get('authData'));
    if (!safeEq(ad.rpIdHash.toString('hex'), sha256(rpId).toString('hex'))) throw new Error('This passkey was made for a different site.');
    if (!ad.up) throw new Error('User presence was not confirmed.');
    if (!ad.uv) throw new Error('This passkey did not verify you (fingerprint, face or PIN). Set up a screen lock or PIN and try again.');
    if (!ad.hasCredential) throw new Error('No credential was returned.');
    const { jwk, alg } = coseToJwk(ad.coseKey);
    return { id: b64u(ad.credentialId), jwk, alg, counter: ad.counter };
}

// Sign-in: verifies the assertion against a stored passkey. Returns the new counter.
function verifyAssertion({ clientDataJSON, authenticatorData, signature }, passkey, { challenge, origin, rpId }) {
    parseClientData(clientDataJSON, { type: 'webauthn.get', challenge, origin });
    const ad = parseAuthData(authenticatorData);
    if (!safeEq(ad.rpIdHash.toString('hex'), sha256(rpId).toString('hex'))) throw new Error('This passkey was made for a different site.');
    if (!ad.up) throw new Error('User presence was not confirmed.');
    if (!ad.uv) throw new Error('Your passkey did not verify you (fingerprint, face or PIN).');
    const key = crypto.createPublicKey({ key: passkey.jwk, format: 'jwk' });
    const signed = Buffer.concat([authenticatorData, sha256(clientDataJSON)]);
    let ok = false;
    try { ok = passkey.alg === -8 ? crypto.verify(null, signed, key, signature) : crypto.verify('sha256', signed, key, signature); } catch { ok = false; }
    if (!ok) throw new Error('The passkey signature was not valid.');
    // Counter: synced passkeys always report 0. Otherwise it must go up, or the credential may have been cloned.
    if ((passkey.counter > 0 || ad.counter > 0) && ad.counter <= passkey.counter) throw new Error('This passkey looks like a copy (its counter went backwards), so it was refused.');
    return { counter: ad.counter };
}

// ---------- routes ----------
function registerRoutes(app, { getAdminUsers, safeSave, startStaffSession, afterLoginPath, security, checkAuth, render }) {
    const rateHits = new Map();
    const limited = (req) => {
        const now = Date.now(), key = req.ip || 'x';
        const hits = (rateHits.get(key) || []).filter(t => now - t < 10 * 60 * 1000);
        hits.push(now);
        rateHits.set(key, hits);
        if (rateHits.size > 5000) for (const [k, v] of rateHits) if (!v.some(t => now - t < 10 * 60 * 1000)) rateHits.delete(k);
        return hits.length > 25;
    };

    function origin(req) {
        const env = process.env.PASSKEY_ORIGIN || (() => { try { return new URL(process.env.DASHBOARD_CALLBACK_URL).origin; } catch { return null; } })();
        return env || `${req.protocol}://${req.get('host')}`;
    }
    function rpId(req) {
        return process.env.PASSKEY_RP_ID || new URL(origin(req)).hostname;
    }
    const staffAccount = (req) => {
        if (!(req.session?.user?.id === 'admin' && req.session.isHeadAdmin && req.session.staffId)) return null;
        return getAdminUsers().find(u => u.id === req.session.staffId) || null;
    };
    const takeChallenge = (req, key) => {
        const c = req.session?.[key];
        delete req.session[key];
        return c && c.exp > Date.now() ? c : null;
    };

    // ----- manage passkeys (signed in with username + password) -----
    app.get('/account/passkeys', checkAuth, (req, res) => {
        const account = staffAccount(req);
        if (!account) return res.redirect('/login');
        res.render('passkeys', {
            username: account.username,
            passkeys: (account.passkeys || []).map(p => ({ id: p.id, name: p.name, createdAt: p.createdAt, lastUsedAt: p.lastUsedAt || null, alg: p.alg })),
            max: MAX_PASSKEYS,
            msg: req.query.msg || null,
            error: req.query.error || null,
        });
    });

    app.post('/account/passkeys/register/options', checkAuth, (req, res) => {
        const account = staffAccount(req);
        if (!account) return res.status(401).json({ error: 'Please sign in with your username and password first.' });
        if ((account.passkeys || []).length >= MAX_PASSKEYS) return res.status(400).json({ error: `You can have at most ${MAX_PASSKEYS} passkeys. Remove one first.` });
        const challenge = b64u(crypto.randomBytes(32));
        const name = String(req.body?.name || '').trim().slice(0, 40) || 'My passkey';
        req.session.passkeyReg = { challenge, name, exp: Date.now() + CHALLENGE_TTL };
        res.json({
            challenge,
            rp: { id: rpId(req), name: 'OsQarek Staff Dashboard' },
            user: { id: b64u(Buffer.from(account.id)), name: account.username, displayName: account.username },
            pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }, { type: 'public-key', alg: -8 }],
            timeout: 60000,
            attestation: 'none',
            authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
            excludeCredentials: (account.passkeys || []).map(p => ({ type: 'public-key', id: p.id })),
        });
    });

    app.post('/account/passkeys/register/verify', checkAuth, async (req, res) => {
        const account = staffAccount(req);
        if (!account) return res.status(401).json({ error: 'Please sign in with your username and password first.' });
        const pending = takeChallenge(req, 'passkeyReg');
        if (!pending) return res.status(400).json({ error: 'That request expired. Please try again.' });
        try {
            const r = req.body?.response || {};
            const out = verifyRegistration(
                { clientDataJSON: fromB64u(r.clientDataJSON), attestationObject: fromB64u(r.attestationObject) },
                { challenge: pending.challenge, origin: origin(req), rpId: rpId(req) });
            if (getAdminUsers().some(u => (u.passkeys || []).some(p => p.id === out.id))) return res.status(400).json({ error: 'That passkey is already registered.' });
            account.passkeys = account.passkeys || [];
            if (account.passkeys.length >= MAX_PASSKEYS) return res.status(400).json({ error: `You can have at most ${MAX_PASSKEYS} passkeys.` });
            account.passkeys.push({
                id: out.id, jwk: out.jwk, alg: out.alg, counter: out.counter, name: pending.name,
                transports: Array.isArray(req.body?.transports) ? req.body.transports.filter(t => typeof t === 'string').slice(0, 6) : [],
                createdAt: Date.now(), lastUsedAt: null,
            });
            await safeSave();
            console.log(`🔑 [passkeys] ${account.username} added a passkey "${pending.name}".`);
            res.json({ ok: true });
        } catch (err) {
            console.error('❌ [passkeys] Registration failed:', err.message);
            res.status(400).json({ error: err.message });
        }
    });

    app.post('/account/passkeys/delete', checkAuth, async (req, res) => {
        const account = staffAccount(req);
        if (!account) return res.redirect('/login');
        const id = String(req.body?.id || '');
        const before = (account.passkeys || []).length;
        account.passkeys = (account.passkeys || []).filter(p => p.id !== id);
        if (account.passkeys.length === before) return res.redirect('/account/passkeys?error=' + encodeURIComponent('That passkey no longer exists.'));
        await safeSave();
        console.log(`🔑 [passkeys] ${account.username} removed a passkey.`);
        res.redirect('/account/passkeys?msg=' + encodeURIComponent('Passkey removed.'));
    });

    // ----- sign in with a passkey (public) -----
    app.post('/auth/passkey/login/options', (req, res) => {
        if (limited(req)) return res.status(429).json({ error: 'Too many attempts. Please wait a few minutes.' });
        const challenge = b64u(crypto.randomBytes(32));
        req.session.passkeyAuth = { challenge, exp: Date.now() + CHALLENGE_TTL };
        res.json({ challenge, rpId: rpId(req), timeout: 60000, userVerification: 'required', allowCredentials: [] });
    });

    app.post('/auth/passkey/login/verify', async (req, res) => {
        if (limited(req)) return res.status(429).json({ error: 'Too many attempts. Please wait a few minutes.' });
        const pending = takeChallenge(req, 'passkeyAuth');
        if (!pending) return res.status(400).json({ error: 'That sign-in expired. Please try again.' });
        const fail = (msg) => res.status(400).json({ error: msg });
        try {
            const credId = String(req.body?.id || '');
            const r = req.body?.response || {};
            let account = null, passkey = null;
            for (const u of getAdminUsers()) {
                const p = (u.passkeys || []).find(k => safeEq(k.id, credId));
                if (p) { account = u; passkey = p; break; }
            }
            if (!account) return fail('That passkey is not registered for any staff login.');
            const locked = security.preLogin(req, account);
            if (locked) return fail(locked);
            const result = verifyAssertion(
                { clientDataJSON: fromB64u(r.clientDataJSON), authenticatorData: fromB64u(r.authenticatorData), signature: fromB64u(r.signature) },
                passkey, { challenge: pending.challenge, origin: origin(req), rpId: rpId(req) });
            if (account.passwordChanged !== true) return fail('Sign in with your username and password first and choose your own password. Then you can use your passkey.');
            passkey.counter = result.counter;
            passkey.lastUsedAt = Date.now();
            await safeSave();
            startStaffSession(req, account);
            console.log(`🔑 [passkeys] ${account.username} signed in with passkey "${passkey.name}".`);
            res.json({ ok: true, redirect: afterLoginPath(req) });
        } catch (err) {
            console.error('❌ [passkeys] Sign-in failed:', err.message);
            fail(err.message);
        }
    });
}

module.exports = { registerRoutes, cborDecode, parseAuthData, coseToJwk, verifyRegistration, verifyAssertion, MAX_PASSKEYS };
