// Staff training quizzes (autograded).
//
// Staff (any dashboard login):  GET /train                 your assigned quiz: rules + Start button, or your result
//                               POST /train/start          starts the attempt (random question order, shown straight away)
//                               POST /train/submit         submit answers, graded instantly on the server
//                               POST /train/leave          sent by the page when you leave the tab/window: invalidates the attempt
//                               GET /train/study           the study guide shared by both quizzes
// Ownership team (owner rank):  GET /settings/training     assign Quiz A / Quiz B to a staff login, see everyone's results
//                               POST /settings/training/assign   {staffId, quiz: A | B | none}
//                               GET /settings/training/result/:id   per-question breakdown of one attempt
//
// Storage (db.trainingQuiz):
//   assignments: { [staffLoginId]: { quiz, assignedBy, assignedAt, completedAt, resultId, session } }
//                session = null until Start is pressed, then { token, startedAt, order: [questionIds in the random order shown] }
//   results:     [ { id, staffId, username, rank, quiz, score, total, percent, passed, answers: {qid: optionIndex}, order,
//                    invalidated, invalidReason, submittedAt, attempt } ]
// One attempt per assignment: after submitting (or being invalidated) the assignment is marked completed. The ownership
// team assigns the quiz again (the same one or the other) to allow another attempt. Correct answers never leave the server
// before submission.
//
// Leaving the quiz invalidates it. The page tells the server when the tab is hidden / the window loses focus / the page is
// closed (POST /train/leave). Because a browser can't be forced to send that, the server ALSO treats a started attempt that
// is loaded or started again (reload, closed tab, second tab) as left, so a started attempt can never be resumed. This is
// a deterrent, not proof: it can't see a second device or a second monitor.

const crypto = require('crypto');
const { QUIZZES, PASS_PERCENT } = require('./training-quizzes');
const { SECTIONS, ESCALATION, WEEKLY } = require('./training-guide');

const MAX_RESULTS = 500; // keep the newest this many attempts
const fmt = (ts) => ts ? new Date(ts).toLocaleString('en-GB', { timeZone: 'UTC' }) + ' UTC' : '';

function store(db) {
    if (!db.trainingQuiz || typeof db.trainingQuiz !== 'object') db.trainingQuiz = {};
    if (!db.trainingQuiz.assignments || typeof db.trainingQuiz.assignments !== 'object' || Array.isArray(db.trainingQuiz.assignments)) db.trainingQuiz.assignments = {};
    if (!Array.isArray(db.trainingQuiz.results)) db.trainingQuiz.results = [];
    return db.trainingQuiz;
}

// Grades `answers` ({ questionId: optionIndex }) against quiz `key`. A missing or invalid answer counts as wrong.
// Returns null only for an unknown quiz.
function grade(key, answers) {
    const quiz = QUIZZES[key];
    if (!quiz) return null;
    let score = 0;
    const saved = {};
    for (const q of quiz.questions) {
        const raw = answers ? answers[q.id] : undefined;
        const n = Number(raw);
        if (raw === undefined || raw === null || raw === '' || !Number.isInteger(n) || n < 0 || n >= q.options.length) continue;
        saved[q.id] = n;
        if (n === q.answer) score++;
    }
    const total = quiz.questions.length;
    const percent = Math.round((score / total) * 100);
    return { score, total, percent, passed: percent >= PASS_PERCENT, answers: saved };
}

// The question list for a result, in the order the person saw them, with what was chosen and what was right
// (shown to them after submitting, and to the ownership team). Empty for an invalidated attempt.
function review(result) {
    const quiz = QUIZZES[result.quiz];
    if (!quiz || result.invalidated) return [];
    const byId = new Map(quiz.questions.map(q => [q.id, q]));
    const order = Array.isArray(result.order) && result.order.length ? result.order.filter(id => byId.has(id)) : quiz.questions.map(q => q.id);
    return order.map((id, i) => {
        const q = byId.get(id);
        const chosen = result.answers ? result.answers[id] : undefined;
        return {
            n: i + 1, level: quiz.levels[q.level] || '', q: q.q,
            chosenText: Number.isInteger(chosen) ? q.options[chosen] : '(no answer)',
            correctText: q.options[q.answer],
            right: chosen === q.answer, why: q.why
        };
    });
}

function shuffled(arr) {
    const a = arr.slice();
    for (let k = a.length - 1; k > 0; k--) { const j = crypto.randomInt(k + 1); [a[k], a[j]] = [a[j], a[k]]; }
    return a;
}

// Questions as the browser may see them: in the random order saved for this attempt, numbered by position, with NO answers
// and NO difficulty labels. Options are shuffled too (each option keeps its original index as its value).
function publicQuestions(quiz, order) {
    const byId = new Map(quiz.questions.map(q => [q.id, q]));
    return order.map((id, i) => {
        const q = byId.get(id);
        return { id: q.id, n: i + 1, q: q.q, options: shuffled(q.options.map((text, idx) => ({ idx, text }))) };
    });
}

function registerRoutes(app, { getDb, getAdminUsers, currentStaff, isOwnerRank, safeSave, notifyStaff }) {
    const trainBack = (res, { err = null, msg = null } = {}) =>
        res.redirect('/train' + (err ? '?err=' + encodeURIComponent(err) : msg ? '?msg=' + encodeURIComponent(msg) : ''));
    const setBack = (res, { err = null, msg = null } = {}) =>
        res.redirect('/settings/training?' + (err ? 'err=' + encodeURIComponent(err) : 'msg=' + encodeURIComponent(msg || 'Done')));

    // The staff account behind this session: a staff username/password login, or a Discord sign-in whose Discord
    // user ID is the one linked to a staff account. Looked up fresh on every request, so a revoked login stops working at once.
    const staffOf = (req) => {
        const direct = currentStaff(req);
        if (direct) return direct;
        const u = req.session?.user;
        if (!req.session?.isHeadAdmin || !u || u.id === 'admin' || !u.id) return null;
        return getAdminUsers().find(a => a.discordId && String(a.discordId) === String(u.id)) || null;
    };

    // No staff login on this session. Remember where they were going so the login sends them back here, instead of
    // dropping them on /config. A Discord sign-in works too when that Discord account is linked to a staff login; if it
    // isn't, send it to the username/password form (not /login, which would bounce an already-signed-in session to /config).
    const deny = (req, res) => {
        const target = req.method === 'GET' ? req.path : '/train';
        if (req.session) req.session.returnTo = target;
        if (req.session?.isHeadAdmin) {
            return res.redirect('/auth/admin?error=' + encodeURIComponent('Your Discord account isn’t linked to a staff login, so sign in with your staff username and password to take the training.'));
        }
        res.redirect('/login');
    };

    // ---------- staff: take the quiz ----------
    const historyFor = (t, staffId) => t.results.filter(r => r.staffId === staffId).sort((a, b) => b.submittedAt - a.submittedAt);
    const baseFor = (req, staff, t) => ({
        staff, msg: String(req.query.msg || '').slice(0, 200) || null, err: String(req.query.err || '').slice(0, 300) || null,
        passPercent: PASS_PERCENT, fmt, history: historyFor(t, staff.id)
    });

    // Ends the open attempt with no score. Idempotent: does nothing if there is no started, unfinished attempt.
    async function invalidate(staff, assignment, reason) {
        const db = getDb();
        const t = store(db);
        if (!assignment || assignment.completedAt || !assignment.session || !QUIZZES[assignment.quiz]) return null;
        const quiz = QUIZZES[assignment.quiz];
        const result = {
            id: crypto.randomBytes(8).toString('hex'), staffId: staff.id, username: staff.username, rank: staff.rank,
            quiz: assignment.quiz, score: 0, total: quiz.questions.length, percent: 0, passed: false, answers: {},
            order: assignment.session.order, invalidated: true, invalidReason: String(reason || 'Left the quiz').slice(0, 200),
            submittedAt: Date.now(), attempt: t.results.filter(r => r.staffId === staff.id && r.quiz === assignment.quiz).length + 1
        };
        t.results.push(result);
        if (t.results.length > MAX_RESULTS) t.results = t.results.slice(-MAX_RESULTS);
        assignment.completedAt = result.submittedAt;
        assignment.resultId = result.id;
        assignment.session = null;
        await safeSave();
        console.log(`🚫 [training] ${staff.username} (${staff.rank}) Quiz ${assignment.quiz} INVALIDATED: ${result.invalidReason}`);
        return result;
    }

    app.get('/train', async (req, res) => {
        const staff = staffOf(req);
        if (!staff) return deny(req, res);
        const t = store(getDb());
        const assignment = t.assignments[staff.id] || null;
        const base = baseFor(req, staff, t);
        const empty = { quiz: null, questions: [], result: null, reviewRows: [], token: '' };

        if (!assignment || !QUIZZES[assignment.quiz]) return res.render('train', { ...base, ...empty, state: 'none' });
        const quiz = QUIZZES[assignment.quiz];

        // Started but never finished and now loaded again = the person reloaded, closed the tab or opened a second one: invalidated.
        if (assignment.session && !assignment.completedAt) await invalidate(staff, assignment, 'The quiz page was reloaded, closed or opened again after it was started');

        if (assignment.completedAt) {
            const result = t.results.find(r => r.id === assignment.resultId) || historyFor(t, staff.id)[0] || null;
            return res.render('train', { ...base, ...empty, quiz, state: 'done', result, reviewRows: result ? review(result) : [], history: historyFor(t, staff.id) });
        }
        res.render('train', { ...base, ...empty, quiz, state: 'ready' });
    });

    app.post('/train/start', async (req, res) => {
        const staff = staffOf(req);
        if (!staff) return deny(req, res);
        const t = store(getDb());
        const assignment = t.assignments[staff.id];
        if (!assignment || assignment.completedAt || !QUIZZES[assignment.quiz]) return trainBack(res, { err: 'There is no quiz waiting for you to start.' });
        if (assignment.session) { // already started once: a repeat (refresh, back button, second tab) counts as leaving
            await invalidate(staff, assignment, 'The quiz was started again after it was already open');
            return trainBack(res, {});
        }
        const quiz = QUIZZES[assignment.quiz];
        const order = shuffled(quiz.questions.map(q => q.id));
        assignment.session = { token: crypto.randomBytes(16).toString('hex'), startedAt: Date.now(), order };
        await safeSave(); // saved BEFORE the questions are shown, so closing the tab can never give a free second look
        res.render('train', {
            ...baseFor(req, staff, t), state: 'open', quiz, questions: publicQuestions(quiz, order), token: assignment.session.token,
            result: null, reviewRows: []
        });
    });

    // Sent by the page (fetch with keepalive) the moment the person leaves the tab / window / page.
    app.post('/train/leave', async (req, res) => {
        const staff = staffOf(req);
        if (!staff) return res.status(401).end();
        const t = store(getDb());
        const assignment = t.assignments[staff.id];
        if (assignment && assignment.session && !assignment.completedAt && String(req.body?.token || '') === assignment.session.token) {
            await invalidate(staff, assignment, req.body?.reason || 'Left the quiz tab or window');
        }
        res.status(204).end();
    });

    app.post('/train/submit', async (req, res) => {
        const staff = staffOf(req);
        if (!staff) return deny(req, res);
        const t = store(getDb());
        const assignment = t.assignments[staff.id];
        if (!assignment || assignment.completedAt || !assignment.session || !QUIZZES[assignment.quiz]) return trainBack(res, { err: 'There is no open quiz for you to submit.' });
        if (String(req.body.token || '') !== assignment.session.token) {
            await invalidate(staff, assignment, 'Submitted from a different quiz page');
            return trainBack(res, {});
        }

        const quiz = QUIZZES[assignment.quiz];
        const answers = {};
        for (const q of quiz.questions) answers[q.id] = req.body['q_' + q.id];
        const g = grade(assignment.quiz, answers);
        const attempt = t.results.filter(r => r.staffId === staff.id && r.quiz === assignment.quiz).length + 1;
        const result = {
            id: crypto.randomBytes(8).toString('hex'), staffId: staff.id, username: staff.username, rank: staff.rank,
            quiz: assignment.quiz, score: g.score, total: g.total, percent: g.percent, passed: g.passed,
            answers: g.answers, order: assignment.session.order, invalidated: false,
            submittedAt: Date.now(), attempt
        };
        t.results.push(result);
        if (t.results.length > MAX_RESULTS) t.results = t.results.slice(-MAX_RESULTS);
        assignment.completedAt = result.submittedAt;
        assignment.resultId = result.id;
        assignment.session = null;
        await safeSave();
        console.log(`🎓 [training] ${staff.username} (${staff.rank}) finished Quiz ${assignment.quiz}: ${g.score}/${g.total} (${g.percent}%) ${g.passed ? 'PASS' : 'FAIL'}`);
        return trainBack(res, { msg: `Submitted! You scored ${g.score}/${g.total} (${g.percent}%).` });
    });

    // ---------- staff: study guide (one guide for both quizzes) ----------
    // Deliberately does NOT say which quiz question a fact belongs to.
    app.get('/train/study', (req, res) => {
        const staff = staffOf(req);
        if (!staff) return deny(req, res);
        const assignment = store(getDb()).assignments[staff.id] || null;
        res.render('train-study', {
            staff, sections: SECTIONS, escalation: ESCALATION, weekly: WEEKLY, passPercent: PASS_PERCENT,
            quizzes: Object.values(QUIZZES).map(q => ({ key: q.key, title: q.title, count: q.questions.length, blurb: q.blurb })),
            assigned: assignment && !assignment.completedAt && QUIZZES[assignment.quiz] ? assignment.quiz : null
        });
    });

    // ---------- ownership team: assign + results ----------
    const ownerOnly = (req, res) => {
        if (isOwnerRank(req.session.user)) return true;
        res.status(403).send('<h1>403 Forbidden</h1><p>Only the ownership team can manage training.</p>');
        return false;
    };

    app.get('/settings/training', (req, res) => {
        if (!ownerOnly(req, res)) return;
        const t = store(getDb());
        const rows = getAdminUsers().map(u => {
            const a = t.assignments[u.id] || null;
            const last = t.results.filter(r => r.staffId === u.id).sort((x, y) => y.submittedAt - x.submittedAt)[0] || null;
            return {
                id: u.id, username: u.username, rank: u.rank, hasDiscord: !!u.discordId,
                assigned: a && QUIZZES[a.quiz] ? { quiz: a.quiz, done: !!a.completedAt, started: !!a.session, by: a.assignedBy, at: a.assignedAt } : null,
                last: last ? { quiz: last.quiz, score: last.score, total: last.total, percent: last.percent, passed: last.passed, invalidated: !!last.invalidated, at: last.submittedAt } : null
            };
        });
        const results = t.results.slice().sort((a, b) => b.submittedAt - a.submittedAt);
        res.render('settings-training', {
            rows, results, fmt, passPercent: PASS_PERCENT,
            quizzes: Object.values(QUIZZES).map(q => ({ key: q.key, title: q.title, count: q.questions.length })),
            msg: String(req.query.msg || '').slice(0, 200) || null,
            err: String(req.query.err || '').slice(0, 300) || null
        });
    });

    app.post('/settings/training/assign', async (req, res) => {
        if (!ownerOnly(req, res)) return;
        const db = getDb();
        const t = store(db);
        const staffId = String(req.body.staffId || '');
        const quizKey = String(req.body.quiz || '');
        const target = getAdminUsers().find(u => u.id === staffId);
        if (!target) return setBack(res, { err: 'That staff login was not found.' });

        if (quizKey === 'none') {
            if (!t.assignments[staffId]) return setBack(res, { err: `${target.username} has no quiz assigned.` });
            delete t.assignments[staffId];
            await safeSave();
            console.log(`🎓 [training] ${req.session.user.username} removed the quiz assignment from ${target.username}`);
            return setBack(res, { msg: `Removed the quiz from ${target.username}. Past results are kept.` });
        }
        if (!QUIZZES[quizKey]) return setBack(res, { err: 'Pick Quiz A or Quiz B.' });

        t.assignments[staffId] = { quiz: quizKey, assignedBy: req.session.user.username || 'owner', assignedAt: Date.now(), completedAt: null, resultId: null, session: null };
        await safeSave();
        console.log(`🎓 [training] ${req.session.user.username} assigned Quiz ${quizKey} to ${target.username}`);
        let note = '';
        if (typeof notifyStaff === 'function' && target.discordId) {
            const ok = await notifyStaff(target, quizKey).catch(() => false);
            note = ok ? ' They were sent a DM.' : ' (Could not DM them, so tell them yourself.)';
        } else if (!target.discordId) note = ' (They have no Discord ID on their login, so tell them yourself.)';
        return setBack(res, { msg: `${QUIZZES[quizKey].title} assigned to ${target.username}.${note}` });
    });

    app.get('/settings/training/result/:id', (req, res) => {
        if (!ownerOnly(req, res)) return;
        const result = store(getDb()).results.find(r => r.id === String(req.params.id));
        if (!result) return res.status(404).send('<h1>404</h1><p>Result not found.</p>');
        res.render('settings-training-result', { result, quiz: QUIZZES[result.quiz] || null, rows: review(result), fmt, passPercent: PASS_PERCENT });
    });
}

module.exports = { registerRoutes, grade, review, QUIZZES, PASS_PERCENT };
