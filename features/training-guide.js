// One study guide for BOTH staff quizzes (and any quiz the owners create), shown at /train/study.
// It documents EVERY slash command the bot has, grouped by who can use it, not just the ones the quizzes ask about.
// Each item lists the question ids it prepares staff for (`covers`, ids from training-quizzes.js). That is for the
// maintainers only: the page deliberately does NOT show it, so staff can't tell which fact belongs to which question.
// Every built-in question should be covered by at least one item: if you add a question to training-quizzes.js, add (or extend)
// a guide item for it here. If you add a slash command, add it here too (commands/<group>/definition.js is the source of truth).
// Facts mirror commands/moderation/train.js (the /mod train course) and the permission checks in index.js and the handlers.
//
// Item: { cmd: 'what to type', rank: 'who can use it', what: 'what it does', remember: 'the tip', covers: [question ids] }

const i = (cmd, rank, what, remember, covers = []) => ({ cmd, rank, what, remember, covers });

const SECTIONS = [
    {
        key: 'everyday',
        title: 'Everyday commands (everyone)',
        intro: 'Anyone in the server can use these. Members will ask you about them, so know what each one does.',
        items: [
            i('/help [command]', 'Everyone', "Browse every command by category, or get every subcommand and option of one command (for example /help command:giveaway). It also shows the rank each command needs.", 'If a member is lost, /help is the answer.', ['b2']),
            i('/ping', 'Everyone', "Checks the bot's latency (how fast it responds).", 'Not the same as /ping-all-staff, which is the staff emergency command.', ['b1']),
            i('/latest-update', 'Everyone', 'Shows the latest patch notes.', 'Update news = /latest-update.'),
            i('/pfp [target]', 'Everyone', "Shows someone's profile picture. Leave target blank for your own.", 'pfp = picture, userinfo = info.', ['b3', 'b21']),
            i('/userinfo [target]', 'Everyone', "Shows someone's user details. Leave target blank for your own.", 'pfp = picture, userinfo = info.', ['b3', 'b21']),
            i('/serverinfo', 'Everyone', 'Shows details about the server.', 'About the server = /serverinfo.'),
            i('/osqareksocials', 'Everyone', "Shows the official links.", 'Official links = /osqareksocials.'),
            i('/afk [reason]', 'Everyone', 'Sets you as away from keyboard, with an optional reason.', 'It sets your own AFK status.', ['b4']),
            i('/reminder time task', 'Everyone', "Sets a reminder. Both options are required: WHEN (for example 30m) and WHAT.", 'Two things: time and task.', ['b22']),
            i('/random', 'Everyone', 'Picks a random server member.', 'Random member = /random (also /fun random-user, which pings them).'),
            i('/apply', 'Everyone', 'Gives the link to apply for staff.', 'Want to join staff? /apply.')
        ]
    },
    {
        key: 'fun',
        title: 'Fun commands (everyone)',
        intro: 'Games and silly commands for the community.',
        items: [
            i('/fun (joke, dadjoke, coinflip, cat, dog, fact, random-user, randomletter)', 'Everyone', 'One command with eight subcommands: a random joke, dad joke, coin flip (Heads or Tails), cat picture, dog picture, interesting fact, a random person pinged in the server, or 3 random letters.', 'They all live under /fun, so /fun cat, not /cat.', ['b23']),
            i('/ship [user1] [user2]', 'Everyone', 'Matchmakes two users for fun.', 'Ship is just for fun. Actually marrying is /marry.', ['b24']),
            i('/diceroll', 'Everyone', 'Rolls a die.', 'No options.'),
            i('/randomletter', 'Everyone', 'Gives you a random letter. (/fun randomletter gives 3.)', 'One letter here, three in /fun.')
        ]
    },
    {
        key: 'ai',
        title: 'AI and confessions (everyone)',
        intro: 'Ask the AI things, or post anonymously.',
        items: [
            i('/ask-rules question', 'Everyone', 'Asks the AI about the server rules.', 'Rules question = /ask-rules.', ['b6']),
            i('/summarize', 'Everyone', 'The AI summarizes the last 50 messages in the channel.', 'The number to remember is 50.', ['b7']),
            i('/confess message', 'Everyone', "Posts a confession publicly without your name (up to 1800 characters). It is NOT anonymous to staff, who can see the author so abuse can be handled.", 'Anonymous post = /confess. Staff manage who may use it with /confession.', ['b5'])
        ]
    },
    {
        key: 'music',
        title: 'Music (everyone)',
        intro: 'All music is one command, /music, with subcommands. Join a voice channel first.',
        items: [
            i('/music play query', 'Everyone', 'Plays music from YouTube. The query is a song name, a YouTube video URL or a YouTube playlist URL.', 'play = start a song. join only joins the channel.', ['b25']),
            i('/music queue and /music nowplaying', 'Everyone', 'queue shows what is coming up. nowplaying shows the current track.', 'Now playing = nowplaying. Up next = queue.', ['b8']),
            i('/music skip, pause, resume, clear', 'Everyone', 'skip jumps to the next song. pause and resume do what they say. clear empties the queue.', 'clear empties the QUEUE, it does not stop the current song.'),
            i('/music join and /music leave', 'Everyone', 'join makes the bot join your voice channel. leave stops the music and leaves.', 'leave = stop and disconnect.'),
            i('/music volume level', 'Everyone', 'Sets the volume, from 0 to 100.', 'Range 0 to 100.', ['b26']),
            i('/music autoplay and /music 247', 'Everyone', 'autoplay toggles queuing more songs by itself. 247 toggles 24/7 mode, which keeps the bot in the voice channel.', '247 = stay in VC. Both are toggles: run again to switch off.', ['b27'])
        ]
    },
    {
        key: 'games',
        title: 'Quizzes and trivia (everyone)',
        intro: 'Built-in trivia and custom quizzes that members make themselves. (Not the same as the staff training quizzes.)',
        items: [
            i('/quiz trivia type', 'Everyone', 'Starts a built-in trivia round. Types: States, Countries or Canada.', 'trivia = built-in. start = a custom quiz.', ['b30']),
            i('/quiz create name question answer', 'Everyone (unless banned from quizzes)', 'Adds a custom quiz question. Use the same name again to add more questions to that quiz.', 'Three required options: name, question, answer.', ['b31']),
            i('/quiz list, /quiz start name [shuffle], /quiz delete name', 'Everyone', 'list shows all custom quizzes. start runs one (shuffle mixes the questions). delete removes the whole quiz and all its questions.', 'delete removes the ENTIRE quiz, not one question.'),
            i('/stateleaderboard', 'Everyone', 'Shows the State/Country trivia leaderboard.', 'Public. The staff tool next to it is /quiz ban.', ['b10'])
        ]
    },
    {
        key: 'channels',
        title: 'Temporary channels (everyone)',
        intro: 'Members can make their own temporary voice and text channels.',
        items: [
            i('/channel add-voice name [members]', 'Everyone (unless channel-blocked)', 'Creates a temp voice channel and a matching text channel. members takes @mentions or IDs separated by spaces.', 'One command makes the voice AND text channel.', ['b28']),
            i('/channel member-add target [channel] and /channel member-delete target [channel]', 'Channel owner (Moderator+ can manage any)', 'Adds or removes a member from your temp channel. Channel defaults to the one you are in.', 'add = let them in, delete = remove them.', ['b29']),
            i('/channel delete [channel]', 'Channel owner (Moderator+ can manage any)', 'Deletes a temp channel you own, plus its paired channel.', 'Only temp channels, and only yours.')
        ]
    },
    {
        key: 'community',
        title: 'Community features (voice stats, tickets, family)',
        intro: 'Most of these are for everyone. The staff-only parts are marked.',
        items: [
            i('/vc now, /vc top [days], /vc stats [user]', 'Everyone (stats on someone else needs Moderator+)', 'now shows who is in voice right now. top is the voice time leaderboard. stats shows your voice time, or another member\'s if you are a Moderator+.', 'Right now = /vc now.', ['b36']),
            i('/vc server [days]', 'Moderator+', 'A server-wide voice summary.', 'The server-wide one is Moderator+.'),
            i('/ticket close [reason]', 'Ticket owner or staff', 'Closes the ticket you are in.', 'Run it inside the ticket.'),
            i('/ticket claim, /ticket add user, /ticket remove user', 'Staff', 'claim takes ownership of the ticket. add and remove change who can see it.', 'claim = it is mine.', ['b35']),
            i('/marry user, /divorce, /adopt user', 'Everyone', 'Propose to someone, end your marriage, or ask someone to become your child (married people can be adopted too). The other person gets to answer.', 'The other person must say yes.'),
            i('/family tree [user], /family disown user, /family leave', 'Everyone', 'tree shows a family tree. disown removes one of YOUR children. leave removes YOU from your parents\' family.', 'disown = my child goes. leave = I go.', ['b33']),
            i('/force marry user1 user2 and /force adopt parent child', 'Administrator+', 'Marries two members, or makes someone a member\'s child, WITHOUT asking them.', 'Force skips the other person\'s answer.', ['b34'])
        ]
    },
    {
        key: 'staffpublic',
        title: 'Public or staff? How to tell',
        intro: 'Some questions ask you to spot the staff-only command. These are the ones to know.',
        items: [
            i('/banlist', 'Moderator+', 'Shows the current bans (first 20). It deals with bans, so it is staff only.', 'Anything that deals with bans is staff. /pfp, /diceroll and /reminder are public.', ['b9', 'a13']),
            i('/confession allow user, disallow user [reason], list', 'Moderator+', 'Controls who is allowed to use /confess. disallow can take a reason that only staff see.', '/confess = members post. /confession = staff manage who can.', ['b11']),
            i('/userignore target', 'Administrator permission', 'Makes the AI ignore a user. Needs the Administrator PERMISSION, not just a staff role. (/reactionrole needs Manage Roles instead.)', 'userignore = Administrator. reactionrole = Manage Roles.', ['b20']),
            i('/quiz ban target status', 'Administrator permission', 'Bans (status True) or unbans (status False) a user from creating quizzes.', 'The public quiz commands are fine for everyone. Banning creators is Administrator.', ['b10'])
        ]
    },
    {
        key: 'trial',
        title: 'Trial Moderator commands',
        intro: 'The first line of staff: warnings, mutes and notes. Everyone above you keeps these commands too.',
        items: [
            i('/warn add target [reason]', 'Trial Moderator+', 'Issues a formal warning. Warnings escalate on their own: 1st = warn, 2nd = 10 minute mute, 3rd = 30 minute mute, 4th to 5th = kick, 6th = 1 day ban, 7th and up = permanent ban. See the table at the bottom.', '2nd = 10m, 3rd = 30m, 4th = first kick.', ['a3', 'a25', 'b12']),
            i('/warn view target and /warn offences [target]', 'Trial Moderator+', '/warn view shows the user\'s FULL case history. /warn offences is only a quick offence count.', 'Full history = view. Quick count = offences.', ['a1']),
            i('/mod mute target minutes evidence', 'Trial Moderator+', 'Times someone out for a number of MINUTES. The evidence (a screenshot or attachment) is REQUIRED.', 'No evidence, no mute. All three options are required.', ['a2', 'a26', 'b13']),
            i('/mod unmute target', 'Trial Moderator+', 'Removes a timeout.', 'unmute = undo a mute.', ['a27']),
            i('/case id', 'Trial Moderator+', 'Looks up one case by its number.', 'One case = /case. Many = /case-search.'),
            i('/case-search [user] [type] [moderator] [keyword] [days] [page]', 'Trial Moderator+', 'Searches moderation cases. Every option is optional, so combine them to narrow the search.', 'Filters = /case-search.', ['a32']),
            i('/latest-action', 'Trial Moderator+', 'Shows the last 5 moderation actions.', 'The number for latest-action is 5.', ['a4']),
            i('/notes view target, /notes add target note, /notes delete target index', 'Trial Moderator+', 'Private staff notes about a user. delete uses the number shown by view. Check /notes view (and /warn view) before you act on someone so decisions stay consistent.', 'Look before you act.', ['a5', 'a28']),
            i('/loa request reason duration [start]', 'Trial Moderator+', 'Asks for leave. Dates use the format YYYY-MM-DD HH:mm. Leave start blank to begin now.', 'Year first: YYYY-MM-DD HH:mm.', ['a6', 'a29']),
            i('/loa list and /loa end [staff]', 'Trial Moderator+', '/loa list shows who is away. /loa end ends your own LOA.', 'list = who is away. end = I am back.', ['a36']),
            i('Warning other staff', 'Rule', 'You cannot warn, mute, kick or ban another staff member. Staff discipline goes through Owner/Co-Owner strikes.', 'Staff problems go up to Owner/Co-Owner.', ['a7']),
            i('/staffstats view [staff]', 'Trial Moderator+', 'Shows weekly message progress (yours if you leave staff blank).', 'Weekly minimum for a Trial Moderator is 50 messages.', ['a14', 'a30']),
            i('/staffstats leaderboard', 'Staff', 'Shows the weekly and all-time leadership stats.', 'Leaderboard = who is on top.'),
            i('/strikes target', 'Trial Moderator+', 'Shows a staff member\'s strike count. (It only LOOKS. Adding strikes is Owner/Co-Owner.)', 'strikes = look. strike = change.', ['a31'])
        ]
    },
    {
        key: 'mod',
        title: 'Moderator commands',
        intro: 'You enforce the rules day to day. You keep every Trial Moderator command and gain these.',
        items: [
            i('/mod kick target evidence [reason]', 'Moderator+', 'Removes a member (they can rejoin). Evidence is REQUIRED, just like a mute.', 'Kick needs evidence. Ban is Administrator.', ['a33']),
            i('/mod purge amount', 'Moderator+', 'Bulk deletes 1 to 100 recent messages in the current channel. Discord skips messages older than 14 days.', 'The range is 1 to 100. Purge is hard to undo, so check the channel first.', ['a8', 'b14']),
            i('/slowmode seconds', 'Moderator+', 'Sets slowmode in the current channel. 0 turns it off.', '0 = off.', ['a9']),
            i('/mod dm target message', 'Moderator+', 'Sends one member an official staff DM.', 'dm = one member. staffdm = the staff team.', ['a34']),
            i('/announce message [channel]', 'Moderator+', 'Posts an announcement embed. Channel defaults to the one you are in.', 'Announce posts in a channel, dm goes to a person.', ['a35']),
            i('/reason id new_reason', 'Moderator+', 'Fixes the reason written on a case.', 'Wrong reason on a case = /reason.', ['a10']),
            i('/warn delete target', 'Moderator+', 'Removes the user\'s MOST RECENT case or warning. Use it for mistakes.', 'Delete = just the latest one. (/warn clear is the "all offences" version.)', ['a11']),
            i('/mod channel-block target', 'Moderator+', 'Toggles a member\'s access to temp channels. Run it again on the same person to unblock them.', 'It is a toggle, so the second use unblocks.', ['a12']),
            i('/banlist', 'Moderator+', 'Shows the current bans, first 20.', '20 bans.', ['a13']),
            i('/nickname target [name] [moderate] [reason]', 'Staff (see /help for your rank)', 'Changes a nickname. Leave name blank to reset it. moderate:True flags an unpingable name (ModeratedNickname#XXXX) and DMs the member.', 'Can\'t be pinged? moderate:True.', ['a37']),
            i('/timed role user role duration [mode], /timed list [type], /timed cancel id', 'Moderator+', 'role gives (grant) or takes away (revoke) a role for a while. list shows scheduled actions. cancel stops one (only your own unless you are Admin+).', 'Timed = it undoes itself later.', ['a38']),
            i('/raid status', 'Moderator+', 'Shows raid protection status and recent incidents.', 'Looking is Moderator. Starting and ending raid mode is Admin.', ['b39']),
            i('/evasion check user, /evasion flags [status], /evasion dismiss id', 'Moderator+', 'Ban-evasion tools. check compares a user against everyone we banned. flags lists flags (open, dismissed, actioned, all). dismiss closes a flag.', 'Evasion = banned people coming back.'),
            i('/impersonation list and /impersonation check name', 'Moderator+', 'list shows the protected names and settings. check tests whether a name would be flagged as a look-alike.', 'Check a name before you decide.'),
            i('/giveaway start prize duration [winners] [required_role] [channel] [level_roles] [messages_today] [messages_week] [messages_month]', 'Moderator+', 'Starts a giveaway. The extra options set requirements such as a role or messages sent.', 'Only prize and duration are required.', ['b32']),
            i('/giveaway end id, reroll id [count], cancel id, list', 'Moderator+', 'end picks winners now. reroll picks new winners for an ended giveaway. cancel stops an active one (the host or Admin+). list shows active and recent ones.', 'The id comes from /giveaway list.', ['b32']),
            i('/poll create, quick, end, results, list', 'Moderator+', '/poll create question options [duration] [multi] [anonymous] makes a button-vote poll. /poll quick question is a simple yes/no poll with thumbs reactions. end, results and list work with a poll id.', 'create = many choices. quick = yes/no.', ['b37']),
            i('/analytics [days]', 'Moderator+', 'A server analytics summary.', 'Numbers about the server = /analytics.'),
            i('Weekly message minimums', 'Rule', 'Trial Moderator 50, Moderator 100, Head Moderator 150, Administrator 250, Head Administrator 375. See the table at the bottom.', 'Moderator = 100.', ['a14'])
        ]
    },
    {
        key: 'admin',
        title: 'Administrator commands',
        intro: 'The heavy actions, staff admin and bot setup. You keep every Moderator command and gain these.',
        items: [
            i('/mod ban target [reason]', 'Administrator+', 'Permanently bans a member.', 'Ban = Administrator. Kick = Moderator.', ['a39']),
            i('/mod unban id', 'Administrator+', 'Lifts a ban using the Discord USER ID (a banned person cannot be mentioned).', 'Unban uses an ID, not a mention.', ['a40']),
            i('/mod softban target [reason]', 'Administrator+', 'Bans and instantly unbans, which wipes the user\'s last 7 days of messages. The user is not left banned.', 'Soft = ban + instant unban + 7 days of messages gone.', ['a15', 'b16']),
            i('/mod lockdown scope status [channel] [reason]', 'Administrator+', 'Locks (status True) or unlocks (status False) the whole server or one channel. Pick scope Server or Channel. The channel option only works with scope Channel.', 'True = lock, False = unlock.', ['a41']),
            i('/warn clear vs /warn offense clear', 'Administrator+', '/warn clear clears ALL of a user\'s offences. /warn offense clear resets the offence count to 0 but KEEPS the case history.', 'Want a paper trail? Use /warn offense clear.', ['a16', 'b15']),
            i('/role action target role', 'Administrator+', 'Adds or removes a role (action = add or remove), but only roles BELOW your own highest role.', 'You can\'t hand out roles at or above your own.', ['a17']),
            i('/userignore target and /reactionrole text role channel [time]', 'Permission-based', '/userignore needs the Administrator permission. /reactionrole makes a role button and needs Manage Roles.', 'Role panels = Manage Roles. Ignoring a user = Administrator.', ['b20']),
            i('/syncstats [audit] [dryrun] [debug]', 'Administrator+', 'Rebuilds the weekly message stats. Run it with dryrun set to True first to preview what it will change, then run it for real.', 'Dry run first, always.', ['a18', 'b17']),
            i('/messagereset', 'Administrator+', 'Resets the weekly message counts. All-time totals are kept.', 'Weekly resets, all-time stays.', ['a19']),
            i('/staffstats all', 'Administrator+', 'Shows weekly progress for ALL staff.', 'all = everyone. view = one person.', ['a44']),
            i('/loa adminset user duration [start] [reason]', 'Administrator+', 'Forces a leave of absence on a staff member.', 'request = mine. adminset = someone else\'s.', ['a43']),
            i('/staffdm message', 'Administrator+', 'Sends a DM to all staff members.', 'A normal staff message. Emergencies use /ping-all-staff.'),
            i('/ping-all-staff reason', 'Administrator+', 'DMs and pings every staff member. Emergencies only.', 'If it is not an emergency, don\'t use it.', ['a20', 'b18']),
            i('/addmod role and /deletemod role', 'Administrator+', 'Adds a role to (or removes it from) the moderator list.', 'add/delete the ROLE, not a person.'),
            i('/modlog channel, /setchatlog channel, /setloachannel channel, /ignorechannel channel', 'Administrator+', 'Setup commands. modlog sets the moderation log channel, setchatlog the chat log channel, setloachannel the channel LOA requests go to. ignorechannel toggles ignoring a channel for logs.', 'Each one takes a channel.'),
            i('/status preset', 'Administrator+', 'Sets the bot\'s status line to Universe, Update, Help or Expand.', 'This is the status line, not AI on/off.'),
            i('/emoji-names [prefix] [suffix]', 'Administrator+', 'Glitches nicknames with emoji on the front and/or back, or restores them when left blank.', 'Blank = restore.'),
            i('/timed ban user duration [reason] [delete_days]', 'Administrator+', 'Bans now and unbans automatically later.', 'Timed ban lifts by itself.', ['a42']),
            i('/timed unban id in and /timed message channel in text', 'Administrator+', 'unban schedules an unban for a user ID. message posts a message in a channel later.', 'Both say WHEN with the "in" option.'),
            i('/raid start [minutes] and /raid end', 'Administrator+', 'Turns raid mode on manually (for a number of minutes) or off.', 'Starting and ending raid mode is Admin.', ['b39']),
            i('/drill raid [minutes], /drill lockdown [minutes], /drill end', 'Administrator+', 'A practice run. Posts a DRILL notice in every channel and temporarily locks the server, then restores it. end stops the drill now.', 'A drill is practice, not a real raid.'),
            i('/evasion sync', 'Administrator+', 'Re-reads the server ban list and invites.', 'sync = refresh the data.'),
            i('/impersonation add name, remove name, scan [rename]', 'Administrator+', 'add protects an extra name, remove stops protecting a custom name, scan checks every member for look-alikes (rename:True renames them).', 'add/remove edit the protected names.'),
            i('/audit [type] ...', 'Administrator+', 'Shows the server audit log. Pick a type such as ban, kick, role-update or message-delete to filter.', '/audit is the server log. /modlog only SETS the mod-log channel.', ['b38']),
            i('/serverstats setup, refresh, remove', 'Administrator+', 'Live stat channels. setup creates them, refresh updates them now, remove deletes them.', 'setup creates, remove deletes.'),
            i('/ticket panel [channel] [title] [description] [category]', 'Administrator+', 'Posts the ticket panel members click to open a ticket.', 'The panel is posted once.'),
            i('/feature (list, show, enable, disable, set, reset)', 'Administrator+', 'Turn features on and off and change their settings. list shows which are on. show name lists the settings and keys. enable and disable switch one. set name key value changes one setting. reset name puts it back to defaults.', 'show first to find the key, then set. disable keeps your settings, reset wipes them.', ['a45', 'b40'])
        ]
    },
    {
        key: 'top',
        title: 'Head Admin, Co-Owner and Owner commands',
        intro: 'Bot control, staff discipline and training.',
        items: [
            i('/restart', 'Head Administrator+', 'Refreshes the bot session. It briefly interrupts the bot, so only restart when you need to.', 'Refresh the session, small interruption.', ['a21']),
            i('/reloaddb [source] [file]', 'Head Administrator+', 'Reloads the database without restarting the bot. Source is Auto, Redis or the local file, or upload a .txt/.json database file to load instead.', 'Reload data without a restart.', ['a46']),
            i('/aitoggle status', 'Owner and Co-Owner', 'Turns the AI chat ON or OFF.', 'AI on/off is Owner/Co-Owner only.', ['a47']),
            i('/strike add target reason and /strike remove target reason', 'Owner and Co-Owner', 'Gives or removes a staff strike. 3 strikes is the serious threshold. Only Owner and Co-Owner can change strikes, and the staff member is DMed the reason, so always give a clear one.', 'Serious = 3. The reason is required for both.', ['a22', 'a23', 'a48', 'b19']),
            i('/mod train rank user', 'Owner and Co-Owner', 'DMs a rank training course to someone.', 'Training DMs are Owner/Co-Owner only.', ['a24']),
            i('/security (locked, status, unlock, lock, verify, verify-code, blocked, unblock)', 'Bot support team only', 'Handles locked staff dashboard accounts and blocked IPs. verify sends a one-time code to a staff member\'s DMs, and verify-code confirms what they read back.', 'This is for the bot support team, not general staff.')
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
