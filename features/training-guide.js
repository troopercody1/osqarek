// One study guide for BOTH staff quizzes (Quiz A and Quiz B), shown at /train/study.
// Each item lists the question ids it prepares staff for (`covers`, ids from training-quizzes.js). That is for the
// maintainers only: the page deliberately does NOT show it, so staff can't tell which fact belongs to which question.
// Every question should be covered by at least one item: if you add a question to training-quizzes.js, add (or extend)
// a guide item for it here. Facts mirror commands/moderation/train.js (the /mod train course); keep them in step with it.

const SECTIONS = [
    {
        key: 'public',
        title: 'Public commands',
        intro: 'Anyone in the server can use these. Quiz B starts here, so make sure you know what each one does.',
        items: [
            { cmd: '/ping', what: 'Checks the bot\'s latency (how fast it responds).', remember: 'Not the same as /ping-all-staff, which is the staff emergency command.', covers: ['b1'] },
            { cmd: '/help', what: 'Browse every command, or get details on one command.', remember: 'If a member is lost, /help is the answer.', covers: ['b2'] },
            { cmd: '/pfp and /userinfo', what: '/pfp shows someone\'s profile picture. /userinfo shows their user details.', remember: 'pfp = picture, userinfo = info.', covers: ['b3'] },
            { cmd: '/afk', what: 'Sets you as away from keyboard.', remember: 'It sets your own AFK status.', covers: ['b4'] },
            { cmd: '/confess', what: 'Posts an anonymous confession to the confessions channel.', remember: 'Anonymous post = /confess. Staff manage who may use it with /confession (see "Public or staff?").', covers: ['b5'] },
            { cmd: '/ask-rules', what: 'Asks the AI about the server rules.', remember: 'Rules question = /ask-rules.', covers: ['b6'] },
            { cmd: '/summarize', what: 'The AI summarizes the last 50 messages in the channel.', remember: 'The number to remember is 50.', covers: ['b7'] },
            { cmd: '/music', what: 'The music suite. Subcommands include play, skip, queue, pause, resume, leave, join, volume, autoplay, 247, clear and nowplaying. nowplaying shows the current track, queue shows what is coming up.', remember: 'Now playing = nowplaying. Up next = queue.', covers: ['b8'] },
            { cmd: '/stateleaderboard', what: 'Shows the State/Country trivia leaderboard. Any member can use it.', remember: 'Public. The staff tool next to it is /quiz ban, which needs the Administrator permission.', covers: ['b10'] }
        ]
    },
    {
        key: 'staffpublic',
        title: 'Public or staff? How to tell',
        intro: 'Some questions ask you to spot the staff-only command. These are the ones to know.',
        items: [
            { cmd: '/banlist', what: 'Shows the current bans (first 20). It is a Moderator command, so it is staff only.', remember: 'Anything that deals with bans is staff. /pfp, /diceroll and /reminder are public.', covers: ['b9', 'a13'] },
            { cmd: '/confession (allow, disallow, list)', what: 'Staff command that controls who is allowed to use /confess. Subcommands are allow, disallow and list.', remember: '/confess = members post. /confession = staff manage who can.', covers: ['b11'] },
            { cmd: '/userignore', what: 'Needs the Administrator permission. (/reactionrole needs Manage Roles instead.)', remember: 'userignore = Administrator. reactionrole = Manage Roles.', covers: ['b20'] },
            { cmd: '/quiz ban', what: 'Stops someone from creating quizzes. Needs the Administrator permission.', remember: 'The public quiz commands are fine for everyone. Banning creators is Administrator.', covers: ['b10'] }
        ]
    },
    {
        key: 'trial',
        title: 'Trial Moderator commands',
        intro: 'The first line of staff: warnings, mutes and notes. Everyone above you keeps these commands too.',
        items: [
            { cmd: '/warn view and /warn offences', what: '/warn view target shows the user\'s FULL case history. /warn offences is only a quick offence count.', remember: 'Full history = view. Quick count = offences.', covers: ['a1'] },
            { cmd: 'Warning auto-escalation', what: 'Warnings escalate on their own: 1st = warn, 2nd = 10 minute mute, 3rd = 30 minute mute, 4th to 5th = kick, 6th = 1 day ban, 7th and up = permanent ban. See the table at the bottom.', remember: '2nd = 10m, 3rd = 30m, 4th = first kick.', covers: ['a3', 'b12'] },
            { cmd: '/mod mute', what: '/mod mute target minutes evidence times someone out. Evidence (a screenshot or attachment) is REQUIRED. /mod unmute removes it.', remember: 'No evidence, no mute.', covers: ['a2', 'b13'] },
            { cmd: '/case and /latest-action', what: '/case id looks up one case. /latest-action shows the last 5 moderation actions.', remember: 'The number for latest-action is 5.', covers: ['a4'] },
            { cmd: '/notes (view, add, delete)', what: 'Private staff notes about a user. Check /notes view (and /warn view) before you act on someone so decisions stay consistent.', remember: 'Look before you act.', covers: ['a5'] },
            { cmd: '/loa request', what: '/loa request reason duration [start] asks for leave. Dates use the format YYYY-MM-DD HH:mm. /loa list shows who is away and /loa end ends your own LOA.', remember: 'Year first: YYYY-MM-DD HH:mm.', covers: ['a6'] },
            { cmd: 'Warning other staff', what: 'You cannot /warn another staff member. Staff discipline goes through Owner/Co-Owner strikes.', remember: 'Staff problems go up to Owner/Co-Owner.', covers: ['a7'] },
            { cmd: '/staffstats view and /strikes', what: '/staffstats view shows your weekly message progress. /strikes target shows a staff member\'s strike count.', remember: 'Weekly minimum for a Trial Moderator is 50 messages.', covers: ['a14'] }
        ]
    },
    {
        key: 'mod',
        title: 'Moderator commands',
        intro: 'You enforce the rules day to day. You keep every Trial Moderator command and gain these.',
        items: [
            { cmd: '/mod purge', what: '/mod purge amount bulk deletes 1 to 100 recent messages. Discord skips messages older than 14 days.', remember: 'The range is 1 to 100. Purge is hard to undo, so check the channel first.', covers: ['a8', 'b14'] },
            { cmd: '/slowmode', what: '/slowmode seconds sets slowmode in the current channel. 0 turns it off.', remember: '0 = off.', covers: ['a9'] },
            { cmd: '/reason', what: '/reason id new_reason fixes the reason written on a case.', remember: 'Wrong reason on a case = /reason.', covers: ['a10'] },
            { cmd: '/warn delete', what: 'Removes the user\'s MOST RECENT case or warning. Use it for mistakes.', remember: 'Delete = just the latest one. (/warn clear is the "all offences" version.)', covers: ['a11'] },
            { cmd: '/mod channel-block', what: 'Toggles a member\'s access to temp channels. Run it again on the same person to unblock them.', remember: 'It is a toggle, so the second use unblocks.', covers: ['a12'] },
            { cmd: '/banlist', what: 'Shows the current bans, first 20.', remember: '20 bans.', covers: ['a13'] },
            { cmd: 'Weekly message minimums', what: 'Trial Moderator 50, Moderator 100, Head Moderator 150, Administrator 250, Head Administrator 375. See the table at the bottom.', remember: 'Moderator = 100.', covers: ['a14'] }
        ]
    },
    {
        key: 'admin',
        title: 'Administrator commands',
        intro: 'The heavy actions and staff admin. You keep every Moderator command and gain these.',
        items: [
            { cmd: '/mod softban', what: 'Bans and instantly unbans, which wipes the user\'s last 7 days of messages. The user is not left banned.', remember: 'Soft = ban + instant unban + 7 days of messages gone.', covers: ['a15', 'b16'] },
            { cmd: '/warn clear vs /warn offense clear', what: '/warn clear clears ALL of a user\'s offences. /warn offense clear resets the offence count to 0 but KEEPS the case history.', remember: 'Want a paper trail? Use /warn offense clear.', covers: ['a16', 'b15'] },
            { cmd: '/role', what: '/role action target role adds or removes a role, but only roles BELOW your own highest role.', remember: 'You can\'t hand out roles at or above your own.', covers: ['a17'] },
            { cmd: '/syncstats', what: 'Rebuilds the weekly message stats. Run it with dryrun set to True first to preview what it will change, then run it for real.', remember: 'Dry run first, always.', covers: ['a18', 'b17'] },
            { cmd: '/messagereset', what: 'Resets the weekly message counts. All-time totals are kept.', remember: 'Weekly resets, all-time stays.', covers: ['a19'] },
            { cmd: '/ping-all-staff', what: '/ping-all-staff reason DMs and pings every staff member. Emergencies only.', remember: 'If it is not an emergency, don\'t use it.', covers: ['a20', 'b18'] },
            { cmd: 'Permission-based commands', what: '/reactionrole needs Manage Roles. /userignore needs Administrator.', remember: 'Role panels = Manage Roles. Ignoring a user = Administrator.', covers: ['b20'] }
        ]
    },
    {
        key: 'top',
        title: 'Head Admin and Co-Owner commands',
        intro: 'Bot control and staff discipline.',
        items: [
            { cmd: '/restart', what: 'Refreshes the bot session. It briefly interrupts the bot, so only restart when you need to.', remember: 'Refresh the session, small interruption.', covers: ['a21'] },
            { cmd: '/strike add and /strike remove', what: 'Give or remove a staff strike. 3 strikes is the serious threshold. Only Owner and Co-Owner can give strikes, and the staff member is DMed the reason, so always give a clear one.', remember: 'Serious = 3. Only Owner/Co-Owner give strikes.', covers: ['a22', 'a23', 'b19'] },
            { cmd: '/mod train', what: '/mod train rank user DMs a rank training course to someone. Owner and Co-Owner only.', remember: 'Training DMs are Owner/Co-Owner only.', covers: ['a24'] }
        ]
    }
];

const ESCALATION = [
    ['1st warning', 'Warning'],
    ['2nd warning', '10 minute mute'],
    ['3rd warning', '30 minute mute'],
    ['4th to 5th warning', 'Kick'],
    ['6th warning', '1 day ban'],
    ['7th warning and up', 'Permanent ban']
];

const WEEKLY = [
    ['Trial Moderator', '50'],
    ['Moderator', '100'],
    ['Head Moderator', '150'],
    ['Administrator', '250'],
    ['Head Administrator', '375']
];

module.exports = { SECTIONS, ESCALATION, WEEKLY };
