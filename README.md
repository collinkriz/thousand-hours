# Thousand Hours

Emily and Erin's 2027 challenge: 1,000 hours outside. One page (`public/index.html`), one Netlify function
(`netlify/functions/hours.mts`), data in Netlify Blobs (store `thousand-hours`, one document per person).

- **Goals** default to the monthly plan (1 to 5 hours a day, 1,007 hours total). Each person can change her own.
- **Offline:** changes are queued on the phone and sent when there's signal.
- **Passcode (optional):** set `HOURS_KEY` in Netlify environment variables, then redeploy.
- **Add a person:** add a line to `PEOPLE` in `index.html` and the id to `PEOPLE` in `hours.mts`.
- The footer's "Last updated" time is stamped by the build command in `netlify.toml`.

Font: National Park (SIL Open Font License, see `public/fonts/LICENSE.txt`).
