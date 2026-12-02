// Staff training quizzes. Answers live ONLY on the server (the /train page never receives `answer`), so grading can't be bypassed.
// Staff-command facts mirror commands/moderation/train.js (the /mod train course), which mirrors the permission checks in
// index.js and commands/staff/handler.js. If a command changes there, update the matching question here.
//
// Question shape: { id, level, q, options: [4 strings], answer: <index of the correct option>, why: <shown after submitting> }
// Questions are shown in the order listed: easiest first, hardest last. The order of the OPTIONS is shuffled per page load.
// Never reuse or renumber an id once staff have results: saved results refer to questions by id.

const PASS_PERCENT = 80;

const QUIZ_A = {
    key: 'A',
    title: 'Quiz A: Staff commands',
    blurb: 'Every question is about staff commands, from the Trial Moderator basics up to Head Admin and Co-Owner tools. The questions get harder as you go.',
    levels: { 1: 'Trial Moderator', 2: 'Moderator', 3: 'Administrator', 4: 'Head Admin / Co-Owner' },
    questions: [
        { id: 'a1', level: 1, q: 'Which command shows a user\'s full case history?', options: ['/warn offences', '/warn view', '/latest-action', '/staffstats view'], answer: 1, why: '`/warn view target` shows the full case history. `/warn offences` is only a quick offence count.' },
        { id: 'a2', level: 1, q: 'What is required when you use /mod mute on someone?', options: ['A second staff member\'s approval', 'A reason of at least 50 characters', 'Evidence (a screenshot or attachment)', 'Nothing, it is optional'], answer: 2, why: 'Mutes need evidence attached. Always include a screenshot or attachment.' },
        { id: 'a3', level: 1, q: 'What does the 2nd warning do automatically?', options: ['Nothing, it only logs a warning', 'A 10 minute mute', 'A kick', 'A 1 day ban'], answer: 1, why: 'Auto-escalation: 1st warn, 2nd a 10 minute mute, 3rd a 30 minute mute, 4th to 5th a kick, 6th a 1 day ban, 7th and up a permanent ban.' },
        { id: 'a4', level: 1, q: 'Which command lists the last 5 moderation actions?', options: ['/case', '/banlist', '/latest-action', '/notes view'], answer: 2, why: '`/latest-action` shows the last 5 moderation actions.' },
        { id: 'a5', level: 1, q: 'What should you do with private staff notes before you act on someone?', options: ['Delete them', 'Check them with /notes view', 'Post them in public chat', 'Ignore them'], answer: 1, why: 'Check `/notes view` (and `/warn view`) before acting so decisions stay consistent.' },
        { id: 'a6', level: 1, q: 'What format do the dates use in /loa request?', options: ['DD/MM/YYYY', 'MM-DD-YY', 'YYYY-MM-DD HH:mm', 'A Discord timestamp'], answer: 2, why: 'LOA dates use `YYYY-MM-DD HH:mm`.' },
        { id: 'a7', level: 1, q: 'Can you /warn another staff member?', options: ['Yes, any staff member can', 'Only on weekends', 'No, staff discipline goes through Owner/Co-Owner strikes', 'Yes, but only with evidence'], answer: 2, why: 'You can\'t warn other staff. Staff discipline is done by Owner or Co-Owner strikes.' },
        { id: 'a8', level: 2, q: 'How many messages can /mod purge delete at once?', options: ['1 to 10', '1 to 100', '1 to 500', 'Unlimited'], answer: 1, why: '`/mod purge amount` deletes 1 to 100 recent messages, and Discord skips messages older than 14 days.' },
        { id: 'a9', level: 2, q: 'What does /slowmode 0 do?', options: ['Locks the channel', 'Turns slowmode off in the current channel', 'Deletes the channel', 'Sets the longest slowmode'], answer: 1, why: '`/slowmode seconds` sets slowmode in the current channel, and `0` turns it off.' },
        { id: 'a10', level: 2, q: 'A case has the wrong reason written on it. Which command fixes it?', options: ['/reason id new_reason', '/warn delete', '/notes add', '/case id'], answer: 0, why: '`/reason id new_reason` corrects the reason on a case.' },
        { id: 'a11', level: 2, q: 'What does /warn delete remove?', options: ['All of a user\'s warnings', 'The user\'s most recent case or warning', 'The user\'s notes', 'The user\'s mute'], answer: 1, why: '`/warn delete target` removes the most recent case or warning. Use it for mistakes.' },
        { id: 'a12', level: 2, q: 'What happens if you run /mod channel-block on someone who is already blocked?', options: ['An error appears', 'They are banned', 'It unblocks them, because the command toggles', 'Nothing'], answer: 2, why: '`/mod channel-block` toggles temp-channel access. Run it again to unblock.' },
        { id: 'a13', level: 2, q: 'How many bans does /banlist show?', options: ['The first 20', 'The last 5', 'All of them', 'Only today\'s'], answer: 0, why: '`/banlist` shows the current bans, first 20.' },
        { id: 'a14', level: 2, q: 'What is the weekly message minimum for a Moderator?', options: ['50', '100', '150', '250'], answer: 1, why: 'Weekly minimums: Trial Moderator 50, Moderator 100, Head Moderator 150, Administrator 250, Head Administrator 375.' },
        { id: 'a15', level: 3, q: 'What does /mod softban do?', options: ['A permanent ban', 'Bans and instantly unbans to wipe 7 days of messages', 'Mutes for 7 days', 'Bans for 7 days'], answer: 1, why: '`/mod softban` bans and instantly unbans to wipe 7 days of the user\'s messages.' },
        { id: 'a16', level: 3, q: 'Which resets a user\'s offence count to 0 but KEEPS their case history?', options: ['/warn clear', '/warn delete', '/warn offense clear', '/reason'], answer: 2, why: '`/warn offense clear` keeps the paper trail. `/warn clear` clears all offences.' },
        { id: 'a17', level: 3, q: 'Which roles can you add or remove with /role?', options: ['Any role', 'Only roles below your own highest role', 'Only the Member role', 'Only staff roles'], answer: 1, why: 'You can only add or remove roles below your own highest role.' },
        { id: 'a18', level: 3, q: 'What should you do before running a real /syncstats?', options: ['Run /messagereset first', 'Restart the bot', 'Run it with dryrun set to True first', 'Nothing'], answer: 2, why: 'Run `/syncstats dryrun:True` first to preview what it will change.' },
        { id: 'a19', level: 3, q: 'What does /messagereset keep?', options: ['Nothing, it wipes everything', 'All-time totals (only the weekly counts reset)', 'Only the last 7 days', 'Only staff stats'], answer: 1, why: '`/messagereset` resets the weekly counts. All-time totals are kept.' },
        { id: 'a20', level: 3, q: 'When should /ping-all-staff be used?', options: ['Any time you need an answer', 'Daily announcements', 'Emergencies only', 'To remind staff about LOA'], answer: 2, why: '`/ping-all-staff reason` DMs and pings every staff member, so it is for emergencies only.' },
        { id: 'a21', level: 4, q: 'What does /restart do, and what is the effect?', options: ['Refreshes the bot session and briefly interrupts the bot', 'Restarts only the music player', 'Wipes the database', 'Reloads only the commands'], answer: 0, why: '`/restart` refreshes the bot session. Only use it when needed because it briefly interrupts the bot.' },
        { id: 'a22', level: 4, q: 'How many strikes is the serious threshold for a staff member?', options: ['1', '2', '3', '5'], answer: 2, why: 'Staff strikes: 3 strikes is the serious threshold.' },
        { id: 'a23', level: 4, q: 'Who can give a staff member a strike with /strike add?', options: ['Any moderator', 'Any administrator', 'Owner and Co-Owner only', 'The staff member themselves'], answer: 2, why: 'Staff strikes are Owner/Co-Owner only. Escalate staff issues to them.' },
        { id: 'a24', level: 4, q: 'Who can send a rank training course with /mod train?', options: ['Owner and Co-Owner only', 'Any Head Moderator', 'Anyone with Manage Roles', 'Any staff member'], answer: 0, why: '`/mod train rank user` is Owner/Co-Owner only.' }
    ]
};

const QUIZ_B = {
    key: 'B',
    title: 'Quiz B: Public and staff commands',
    blurb: 'A mix of commands everyone can use and staff commands. It starts with the easiest public commands and ends with the hardest staff ones.',
    levels: { 1: 'Public', 2: 'Public / staff', 3: 'Staff' },
    questions: [
        { id: 'b1', level: 1, q: 'What does /ping do?', options: ['Pings every staff member', 'Checks the bot\'s latency', 'Restarts the bot', 'Pings a random member'], answer: 1, why: '`/ping` checks the bot\'s latency. (`/ping-all-staff` is the staff emergency command.)' },
        { id: 'b2', level: 1, q: 'Which command lets a member browse every command or get details on one?', options: ['/help', '/latest-update', '/osqareksocials', '/serverinfo'], answer: 0, why: '`/help` browses every command or gives details on one.' },
        { id: 'b3', level: 1, q: 'Which command shows someone\'s profile picture?', options: ['/userinfo', '/pfp', '/afk', '/random'], answer: 1, why: '`/pfp` shows a profile picture. `/userinfo` shows user details.' },
        { id: 'b4', level: 1, q: 'What does /afk do?', options: ['Sets you as away from keyboard', 'Disconnects you from voice', 'Mutes the bot', 'Starts a poll'], answer: 0, why: '`/afk` sets your AFK status.' },
        { id: 'b5', level: 1, q: 'Which command posts an anonymous message to the confessions channel?', options: ['/announce', '/confess', '/summarize', '/ask-rules'], answer: 1, why: '`/confess` posts an anonymous confession to the confessions channel.' },
        { id: 'b6', level: 1, q: 'Which command asks the AI about the server rules?', options: ['/help', '/ask-rules', '/summarize', '/serverinfo'], answer: 1, why: '`/ask-rules` asks the AI about the rules.' },
        { id: 'b7', level: 1, q: 'What does /summarize do?', options: ['Has the AI summarize the last 50 messages', 'Summarizes the rules', 'Lists your warnings', 'Shows server stats'], answer: 0, why: '`/summarize` has the AI summarize the last 50 messages.' },
        { id: 'b8', level: 1, q: 'Which /music subcommand shows what is currently playing?', options: ['queue', 'skip', 'nowplaying', 'autoplay'], answer: 2, why: '`/music nowplaying` shows the current track. `/music queue` shows the upcoming queue.' },
        { id: 'b9', level: 2, q: 'Which of these is a STAFF-only command?', options: ['/pfp', '/banlist', '/diceroll', '/reminder'], answer: 1, why: '`/banlist` (view current bans) is a Moderator command. The others are public.' },
        { id: 'b10', level: 2, q: 'Which command can any member use to see the State/Country trivia leaderboard?', options: ['/quiz ban', '/stateleaderboard', '/modlog', '/staffstats all'], answer: 1, why: '`/stateleaderboard` is public. `/quiz ban` is a staff tool.' },
        { id: 'b11', level: 2, q: 'Which staff command controls who is allowed to use /confess?', options: ['/confession (allow, disallow, list)', '/userignore', '/mod channel-block', '/modlog'], answer: 0, why: '`/confession` has allow, disallow and list subcommands for managing who can use `/confess`.' },
        { id: 'b12', level: 2, q: 'A member asks what the 3rd warning does. What happens automatically?', options: ['A kick', 'A 1 day ban', 'A 30 minute mute', 'Nothing'], answer: 2, why: 'Auto-escalation: 1st warn, 2nd a 10 minute mute, 3rd a 30 minute mute, 4th to 5th a kick, 6th a 1 day ban, 7th and up a permanent ban.' },
        { id: 'b13', level: 3, q: 'What is required when you use /mod mute?', options: ['Evidence (a screenshot or attachment)', 'Admin approval', 'A reason over 100 characters', 'Nothing'], answer: 0, why: 'Mutes need evidence attached.' },
        { id: 'b14', level: 3, q: 'How many messages can /mod purge delete in one use?', options: ['1 to 10', '1 to 50', '1 to 100', '1 to 1000'], answer: 2, why: '`/mod purge amount` deletes 1 to 100 recent messages, and Discord skips messages older than 14 days.' },
        { id: 'b15', level: 3, q: 'Which resets a user\'s offence count to 0 but keeps their case history?', options: ['/warn clear', '/warn offense clear', '/warn delete', '/case'], answer: 1, why: '`/warn offense clear` keeps the paper trail. `/warn clear` clears all offences.' },
        { id: 'b16', level: 3, q: 'What does /mod softban do?', options: ['Mutes the user for a week', 'Permanently bans the user', 'Bans and instantly unbans to wipe 7 days of messages', 'Kicks the user'], answer: 2, why: '`/mod softban` bans and instantly unbans to wipe 7 days of the user\'s messages.' },
        { id: 'b17', level: 3, q: 'What should you do before running a real /syncstats?', options: ['Run it with dryrun set to True first', 'Run /restart', 'Run /messagereset', 'Nothing'], answer: 0, why: 'Run `/syncstats dryrun:True` first to preview the changes.' },
        { id: 'b18', level: 3, q: 'When should /ping-all-staff be used?', options: ['Whenever you need a quick answer', 'For daily reminders', 'Emergencies only', 'To announce giveaways'], answer: 2, why: '`/ping-all-staff reason` DMs and pings all staff. Emergencies only.' },
        { id: 'b19', level: 3, q: 'How many strikes is the serious threshold for a staff member?', options: ['1', '3', '5', '10'], answer: 1, why: 'Staff strikes: 3 strikes is the serious threshold, and only Owner/Co-Owner can give strikes.' },
        { id: 'b20', level: 3, q: 'Which permission does /userignore need?', options: ['Manage Roles', 'Administrator', 'Manage Messages', 'None, anyone can use it'], answer: 1, why: '`/userignore` needs the Administrator permission. (`/reactionrole` needs Manage Roles.)' }
    ]
};

const QUIZZES = { A: QUIZ_A, B: QUIZ_B };

module.exports = { QUIZZES, PASS_PERCENT };
