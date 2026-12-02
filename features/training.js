// Staff training quizzes (autograded).
//
// Staff (any dashboard login):  GET /train                 take the quiz the ownership team assigned to you (or see your result)
//                               GET /train/study           the study guide shared by both quizzes
//                               POST /train/submit         submit answers, graded instantly on the server
// Ownership team (owner rank):  GET /settings/training     assign Quiz A / Quiz B to a staff login, see everyone's results
//                               POST /settings/training/assign   {staffId, quiz: A | B | none}
//                               GET /settings/training/result/:id   per-question breakdown of one attempt
//
// Storage (db.trainingQuiz):
//   assignments: { [staffLoginId]: { quiz, assignedBy, assignedAt, completedAt, resultId } }
//   results:     [ { id, staffId, username, rank, quiz, score, total, percent, passed, answers: {qid: optionIndex}, submittedAt, attempt } ]
// One attempt per assignment: after submitting, the assignment is marked completed. The ownership team assigns the quiz
// again (the same one or the other) to allow another attempt. Correct answers never leave the server before submission.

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

// Grades `answers` ({ questionId: optionIndex }) against quiz `key`. Returns null if any question is unanswered or invalid.
function grade(key, answers) {
    const quiz = QUIZZES[key];
    if (!quiz) return null;
    let score = 0;
    const saved = {};
    for (const q of quiz.questions) {
        const raw = answers ? answers[q.id] : undefined;
        const n = Number(raw);
        if (raw === undefined || raw === '' || !Number.isInteger(n) || n < 0 || n >= q.options.length) return null;
        saved[q.id] = n;
        if (n === q.answer) score++;
    }
    const total = quiz.questions.length;
    const percent = Math.round((score / total) * 100);
    return { score, total, percent, passed: percent >= PASS_PERCENT, answers: saved };
}

// The question list for a result, with what was chosen and what was right (shown after submitting, and to the ownership team).
function review(result) {
    const quiz = QUIZZES[result.quiz];
    if (!quiz) return [];
    return quiz.questions.map((q, i) => {
        const chosen = result.answers ? result.answers[q.id] : undefined;
        return {
            n: i + 1, level: quiz.levels[q.level] || '', q: q.q,
            chosenText: Number.isInteger(chosen) ? q.options[chosen] : '(no answer)',
            correctText: q.options[q.answer],
            right: chosen === q.answer, why: q.why
        };
    });
}

// Questions as the browser may see them: no answers, options shuffled (each option keeps its original index as its value).
function publicQuestions(quiz) {
    return quiz.questions.map((q, i) => {
        const opts = q.options.map((text, idx) => ({ idx, text }));
        for (let k = opts.length - 1; k > 0; k--) { const j = crypto.randomInt(k + 1); [opts[k], opts[j]] = [opts[j], opts[k]]; }
        return { id: q.id, n: i + 1, level: quiz.levels[q.level] || '', q: q.q, options: opts };
    });
}

function registerRoutes(app, { getDb, getAdminUsers, currentStaff, isOwnerRank, safeSave, notifyStaff }) {
    const trainBack = (res, { err = null, msg = null } = {}) =>
        res.redirect('/train' + (err ? '?err=' + encodeURIComponent(err) : msg ? '?msg=' + encodeURIComponent(msg) : ''));
    const setBack = (res, { err = null, msg = null } = {}) =>
        res.redirect('/settings/training?' + (err ? 'err=' + encodeURIComponent(err) : 'msg=' + encodeURIComponent(msg || 'Done')));

    // ---------- staff: take the quiz ----------
    app.get('/train', (req, res) => {
        const staff = currentStaff(req);
        if (!staff) return res.redirect('/login');
        const t = store(getDb());
        const assignment = t.assignments[staff.id] || null;
        const mine = t.results.filter(r => r.staffId === staff.id).sort((a, b) => b.submittedAt - a.submittedAt);
        const base = { staff, msg: String(req.query.msg || '').slice(0, 200) || null, err: String(req.query.err || '').slice(0, 300) || null, passPercent: PASS_PERCENT, fmt };

        if (!assignment || !QUIZZES[assignment.quiz]) {
            return res.render('train', { ...base, state: 'none', quiz: null, questions: [], result: null, reviewRows: [], history: mine });
        }
        const quiz = QUIZZES[assignment.quiz];
        if (assignment.completedAt) {
            const result = t.results.find(r => r.id === assignment.resultId) || mine[0] || null;
            return res.render('train', { ...base, state: 'done', quiz, questions: [], result, reviewRows: result ? review(result) : [], history: mine });
        }
        res.render('train', { ...base, state: 'open', quiz, questions: publicQuestions(quiz), result: null, reviewRows: [], history: mine });
    });

    app.post('/train/submit', async (req, res) => {
        const staff = currentStaff(req);
        if (!staff) return res.redirect('/login');
        const db = getDb();
        const t = store(db);
        const assignment = t.assignments[staff.id];
        if (!assignment || assignment.completedAt || !QUIZZES[assignment.quiz]) return trainBack(res, { err: 'There is no open quiz for you to submit.' });

        const answers = {};
        for (const q of QUIZZES[assignment.quiz].questions) answers[q.id] = req.body['q_' + q.id];
        const g = grade(assignment.quiz, answers);
        if (!g) return trainBack(res, { err: 'Please answer every question before submitting.' });

        const attempt = t.results.filter(r => r.staffId === staff.id && r.quiz === assignment.quiz).length + 1;
        const result = {
            id: crypto.randomBytes(8).toString('hex'), staffId: staff.id, username: staff.username, rank: staff.rank,
            quiz: assignment.quiz, score: g.score, total: g.total, percent: g.percent, passed: g.passed,
            answers: g.answers, submittedAt: Date.now(), attempt
        };
        t.results.push(result);
        if (t.results.length > MAX_RESULTS) t.results = t.results.slice(-MAX_RESULTS);
        assignment.completedAt = result.submittedAt;
        assignment.resultId = result.id;
        await safeSave();
        console.log(`🎓 [training] ${staff.username} (${staff.rank}) finished Quiz ${assignment.quiz}: ${g.score}/${g.total} (${g.percent}%) ${g.passed ? 'PASS' : 'FAIL'}`);
        return trainBack(res, { msg: `Submitted! You scored ${g.score}/${g.total} (${g.percent}%).` });
    });

    // ---------- staff: study guide (one guide for both quizzes) ----------
    // chips[questionId] = 'Quiz A Q3', so each guide item shows which questions it prepares you for.
    const chips = {};
    for (const quiz of Object.values(QUIZZES)) quiz.questions.forEach((q, i) => { chips[q.id] = { label: `Quiz ${quiz.key} Q${i + 1}`, quiz: quiz.key }; });

    app.get('/train/study', (req, res) => {
        const staff = currentStaff(req);
        if (!staff) return res.redirect('/login');
        const assignment = store(getDb()).assignments[staff.id] || null;
        res.render('train-study', {
            staff, sections: SECTIONS, escalation: ESCALATION, weekly: WEEKLY, chips, passPercent: PASS_PERCENT,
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
                assigned: a && QUIZZES[a.quiz] ? { quiz: a.quiz, done: !!a.completedAt, by: a.assignedBy, at: a.assignedAt } : null,
                last: last ? { quiz: last.quiz, score: last.score, total: last.total, percent: last.percent, passed: last.passed, at: last.submittedAt } : null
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

        t.assignments[staffId] = { quiz: quizKey, assignedBy: req.session.user.username || 'owner', assignedAt: Date.now(), completedAt: null, resultId: null };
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
