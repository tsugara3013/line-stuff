# MetaCargo film roll inventory

Set `ONEUSE_DATABASE` or `DATABASE_URL` to your existing PostgreSQL connection URL. The app reads `.env` and then `actual.env`, with host environment variables taking priority. Both URL names use the existing mainline database. If both are set, `ONEUSE_DATABASE` wins.

Run `npm ci` and `npm start` from this directory with Node.js 22 or newer. The server listens on `0.0.0.0` using the host's `PORT` or 3000.

The inventory reads `mainline`, `decodebrand`, and `decodefilmtype`. Search by any populated field or select a day. Width, thickness, and length come from the barcode. The grade letter is looked up in decodegrade. Inventory comes from mainline.inventory. Missing values are displayed as a dash. Day and the calendar filter use the validated barcode date, falling back to the stored `mainline.day` when present. The Roll ID falls back to `mainline.id` if `rollid` is empty.

The WebSocket endpoint `/ws/inventory` sends `{"type":"inventory.ready"}` on connection and uses ping/pong to detect disconnected clients. Enable WebSocket upgrades if your host uses a reverse proxy.

The login screen opens before the menu. Member sign-in uses the existing PostgreSQL users table and its userid and password columns. Usernames must be unique. Passwords are compared to the stored text. Guest access is available from the sign-in page and permits inventory browsing and the read-only inventory WebSocket. Sessions last eight hours and are kept in server memory, so restarting the service signs everyone out.

## Database setup

Apply `schema.sql` to the existing PostgreSQL database before deployment. It creates Cargo tables and applies the related Inventory, account, and customer directory changes in one transaction. It can be rerun on an existing installation.

For optional development data, run `cargo-samples.sql` after `schema.sql` on a test database. Sample deliveries use available test stock.

## Local testing

Run `npm run dev` and open http://127.0.0.1:3000/cargo to test as the local `admin` account without signing in. Nodemon restarts the loopback-only server when watched files change. The server refuses this mode when `NODE_ENV=production`.

Use `npm start` to test sign-in locally or to deploy. The normal startup requires sign-in and does not read a bypass setting from the environment.

## LINE sign-in

Set LINE_CHANNEL_ID, LINE_CHANNEL_SECRET, and LINE_CALLBACK_URL in the service environment. Register the exact public HTTPS callback URL ending in /register/line/callback in the LINE Login channel.

New users authorize LINE first, then choose a MetaCargo username and password or select Skip to sign in through LINE only. Skip generates an internal username and hashes a random password that is never shown. Pending registration expires after ten minutes, and the account is saved only after the form is submitted successfully. The server assigns level 3, stores a scrypt password hash, and saves the LINE user ID and display name in users.lineconnection and users.linename. Returning users may sign in with their MetaCargo password or through their linked LINE account. An unlinked LINE profile is sent to the registration form.

## Inventory refresh

Run `npx playwright install chromium` from newMetaCargo. Set `NUDSARA` and `NUDSARA_PASSWORD` in the service environment or `actual.env`. Set `ONEUSE_START_DATE` to the first Bangkok date the previous import may have missed, in `YYYY-MM-DD` format. Keep this setting enabled for the daily 11 p.m. Bangkok schedule. The existing PostgreSQL checkpoint takes precedence once it exists.

Member Update runs the same job and reloads the current inventory results. Guest Update reloads the results. Use `npm run stock:update` for a one-off run from the terminal.

Run `dedupeStockBarcodes.sql` once against the inventory database to archive duplicate rows and enforce unique barcodes. The script keeps the lowest-ID row per trimmed barcode and archives the full removed rows in `mainline_barcode_duplicate_archive`. Review the differing roll IDs before applying the cleanup if the surviving roll ID matters.

## One-way driver defaults

The Create form lists driver accounts by default. Level 0 and 1 users and the two original accounts can choose any account. In the One-way form, **From** comes from the selected account's `users.inventory` and **Vehicle type** comes from `users.vehicle`. Enter the vehicle type as plain text, such as `Pickup`. The form also accepts existing JSON with `vehicle` and optional `destination` keys. These values can be edited before saving.

Operational writes to Cargo and manual stock imports require account level 0, 1, or 2. Level 3 users can browse. Role editing and the finished-delivery export preview require level 0 or 1. Verified LINE registration can create a new level-3 account.

Database changes require one verification per sign-in. For LINE codes, set `LINE_ACCESS_TOKEN` to the Messaging API channel access token for an Official Account under the same provider as LINE Login. Users need to be able to receive messages from that account.
