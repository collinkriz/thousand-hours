# Thousand Hours

A tracker for spending 1,000 hours outside in 2027. One page (`public/index.html`), one Netlify function
(`netlify/functions/hours.mts`), data in Netlify Blobs (store `thousand-hours`).

- **Accounts:** a name and a PIN. The PIN is stored hashed, and eight wrong tries locks sign-in for 10 minutes.
  There's no email reset; anyone still signed in can change their PIN under Settings.
- **Private by default:** the server only sends you your own hours. Friends (both people have to agree) see at most
  "outside right now", "got outside today", which days they got out this week, and a tree picture, each with its own switch, all on to start. See `friendCard()`.
- **Trees:** one ring per week, colored by season. A friend's tree is sized by the calendar, not by hours, so it gives nothing away.
- **Family frame:** `/api/frame` gives the wall dashboard (repo `family-dashboard`) each person's minutes and goal for today and the month.
  Only `collin` and `emily`, each with a switch in Settings (`share.ring`; Emily's starts off). It needs no sign-in, so it never returns entries or notes.
- **Finding friends:** the Friends page lists everyone with an account, names only. A request does nothing until the other person accepts.
- **Outside together:** tagging a friend sends them a note; nothing is added to their time unless they accept it.
- **Timer:** the home circle starts, pauses and resumes. "Save and log activity" opens the save screen. Paused time isn't counted,
  and friends don't see "outside right now" during a pause.
- **Message board:** on the Friends page. Everyone with an account can read and post; you can delete your own, and Collin can delete any.
- **Feedback:** the home page button stores requests and bug reports. Everyone with an account can read the list in the same popup. Each is a thread between the sender and the `OWNER` account (`collin`); nobody else can reply. A new reply shows on the other person's home page until they open the list.
  Only `OWNER` can mark one done, reopen it or delete it. Done ones stay on the list, and a reply from the sender reopens one.
- **Latest updates:** the home page button shows the `UPDATES` list in `index.html`. Add to it with each release.
- **Goals** default to the monthly plan (1 to 5 hours a day, 1,007 hours total) and can be changed per account.
- **Steps (optional):** web apps can't read Apple Health, so an iPhone Shortcut posts the day's total to
  `/api/steps/<id>.<key>` as `{"steps": 8432}`. The key can only add steps. Steps are private and never affect goals.
- **Look:** five palettes, each dark or light, saved to the account. Colors live in `PALETTES`; the CSS only uses roles.
- **Offline:** changes are queued on the phone, per account, and sent when there's signal.
- The footer's "Last updated" time is stamped by the build command in `netlify.toml`.

Font: National Park (SIL Open Font License, see `public/fonts/LICENSE.txt`).
