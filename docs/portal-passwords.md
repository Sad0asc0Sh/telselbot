# Short customer portal and password recovery

1. Take an encrypted backup. Apply D1 migration `0004_portal_access.sql` before deploying this revision. Keep the existing Worker encryption key, webhook, and `PUBLIC_URL`.
2. On the **Iran HTTPS virtual host on 2096**, extend the existing POST-only proxy location for `/s/<token>/dns-ip` to match both endpoints, e.g. `^/s/[A-Za-z0-9_-]+/(dns-ip|access)$`. Keep the same upstream TLS verification, edge IP/secret headers, no access logging, and method restrictions. Do not change listeners on 80/443 or enable caching. Leave Cookie, Set-Cookie, and Origin intact. The portal hostname must not be shared with another web application. Validate with `nginx -t` before reload.
3. Deploy with `PORTAL_PASSWORDS` unset first. Once the route and migration are ready, set the Worker text variable `PORTAL_PASSWORDS=1`, keeping `PORTAL_EDGE_ORIGIN` set to the exact public HTTPS origin (include `:2096`). Existing subscribers receive a short URL the next time they open their service in Telegram; VPN import URLs are unchanged.
4. Test with one pilot account: the bot sends a private, 15-minute, single-use setup/recovery link on demand; the normal short page requires a password; the old browser URL redirects once the short URL is issued; the import URL still opens in the VPN app; DNS registration uses the client IP; a second account cannot generate a link for the first; recovery invalidates the old password and session. One browser session per subscription is active at a time, for at most 12 hours.
5. Disabling the flag pauses new enrollments; do not roll back to code that serves the old browser page to a VPN import credential after activation. Application backups preserve aliases and password verifiers, not login sessions or reset grants. To preserve portal accounts when moving servers, take a fresh backup and retain the same encryption key; a backup predating the feature has no portal accounts.

## Password-free sign-in with Telegram approval

Deploy migration `0005_portal_pairings.sql` before deploying the Worker that includes this feature. The existing `PORTAL_PASSWORDS=1` and Nginx `/s/<alias>/access` POST rule already enable the route; no new server port, bot webhook, or DNS change is needed.

On Windows, open the short portal address and click **ورود با تأیید تلگرام**. Scan the QR on the phone and compare the four digits before approving in the bot. The digits are only a visual check, never a credential. Only the owner can approve. The initiating browser alone can redeem the five-minute request, once. Login stays active for the existing twelve-hour session. The old password and reset modes are still available. Pending approvals are not included in backup snapshots.

## Current: Telegram approval only

The previous password setup and recovery forms and handlers are retired. To sign in, click **ورود با تأیید تلگرام**. The bot privately sends the owner the exact number shown in the browser and two buttons, approve or decline. Compare the digits before approval. QR is a fallback and resolves to the *same* pending request. Only one live request is allowed per subscription, so refreshing cannot create a second notification with different digits. If needed, decline the old request on the phone to start again.

Once approved, that device stays signed in without re-verification until the subscription ends (including across Smart DNS first-IP activation, start-on-first-use activation, and renewals; browser cookies use `SameSite=Lax` and refresh up to the remaining subscription duration or the 400-day browser cap). Only one device is authorized per subscription at a time: approving a new sign-in request from another device immediately revokes the previous device's session, while unapproved or declined requests leave the active device untouched. Existing VPN URLs are unchanged. The Worker build applies migration `0006_portal_pairing_subscription_index.sql` before deployment.

## Plans with a positive user limit

Migration `0009_user_limits.sql` enables per-subscription limits. The single-session replacement behavior above still applies to zero-limit plans. Limited plans require Telegram approval even when `PORTAL_PASSWORDS` is unset. Forward `X-HWID`, `X-Device-OS`, `X-Ver-OS` and `X-Device-Model` unchanged. The trusted ingress must overwrite client-supplied edge headers and provide the actual client IP. Disable caching on both subscription routes.

Portal sessions and approved VPN HWIDs have separate counts because a browser cannot attest the VPN app's HWID. Session cookies and HWIDs each have a 90-second network lease. A lease covers HTTP requests only. The store uses subscription-scoped HMACs for device and network identifiers. Backups preserve approved device records and exclude pending challenges and browser sessions. Rotating VPN credentials clears both sets.

For rollout, test a two-user subscription on three phones. Confirm that only the owner can approve each request, both approved phones can refresh, the third is refused, and a client missing HWID receives no credentials. Check real tunnel enforcement on the VPN server separately. The Fail2ban capability response alone does not demonstrate that a jail sees real client addresses or blocks extra connections.

## Static portal assets on the Iran reverse proxy

The portal page embeds the default Clidns logo, brand mark/favicon, and subscription QR code inline so they still render if the Iran proxy only forwards `/s/*`. To keep direct asset URLs and individual config QR codes working as well, ensure the Iran HTTPS virtual host on 2096 proxies these static GET paths to the Worker (note that `/clivpn-logo.jpg` was renamed to `/clidns-logo.jpg`):

- `/portal.css`, `/portal.js`, `/bg-grid.js`, `/qr.js`
- `/fa.woff2`, `/latin.woff2`
- `/clivpn-mark.svg`, `/clidns-logo.jpg`

