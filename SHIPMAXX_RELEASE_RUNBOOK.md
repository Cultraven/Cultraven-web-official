# Release runbook: ShipMaxx checkout + website wording (one coordinated release)

**The problem this prevents:** the new code charges free delivery from **₹1,999** and allows COD up to **₹3,000**. The live CMS still says "free above ₹999", "COD up to ₹5,000", "flat ₹49 delivery", "COD fee ₹29" and "4 to 6 days". If the code goes live first, customers read ₹999 and are charged under ₹1,999.

## Order of work (do all of it in one sitting, about 15 minutes)
**Rule: wording first, code second.** For a few minutes the website then promises less than checkout gives (a cart of ₹1,200 would still ship free under the old code). That mismatch only favours the customer. The other order is the one that causes complaints.

### Before the release (can be done days earlier)
1. All tests of the Preview checklist passed (`docs/shipmaxx-test-checklist.md`): prepaid and COD, label, cancel. **Do not release before this.**
2. Production environment variables are set in Vercel (Production): the ShipMaxx variables, `CRON_SECRET`, SMTP (the COD code is sent by email: **if email does not work, customers cannot place COD orders**). Leave `SHIPMAXX_ORDER_SYNC` empty.
3. GitHub secrets `APP_URL=https://cultraven.com` and `CRON_SECRET` (same value as in Vercel) for the 30-minute tracking job.
4. A fresh backup of the database (Atlas -> Backup / Snapshot) exists.
5. Preview the wording change and read it: `pnpm --filter @shop/web db:release-copy` (changes nothing). Expected: 11 changes in 4 sections (announcement, trust badge, Shipping page, Terms). Anything an admin has edited by hand is shown as "LEFT ALONE".

### Release day
1. **Wording:** `pnpm --filter @shop/web db:release-copy -- --apply`. It saves `scripts/copy-backup-release-<time>.json` first. Open cultraven.com and check: announcement bar, trust badge, /pages/shipping, /pages/terms.
2. **Code:** merge the pull request for `review/shipmaxx-integration` into `main` (the owner does this). Vercel builds production. Wait until the deployment is **Ready**.
3. **Check on the live site straight away (3 minutes):**
   - cart with one ₹1,299 tee shows "Calculated at checkout", checkout shows the delivery fee, and two tees show FREE
   - COD above ₹3,000 is refused, COD below it asks for the emailed code
   - Admin -> Orders: open an order, the ShipMaxx card is there
   - Admin -> Shipping desk opens
4. Place one real small order yourself (prepaid or COD) and follow the checklist from "Send to ShipMaxx". **Approve and ship spends wallet money: owner approval each time.**

### If something is wrong
- **Code:** Vercel -> Deployments -> the previous deployment -> "Promote to Production" (instant).
- **Wording:** `pnpm --filter @shop/web db:release-copy -- --restore=scripts/copy-backup-release-<time>.json`
- Remember: after a code rollback the wording must be rolled back too, otherwise the mismatch from the top of this page returns.

## What else changes the moment the code goes live (not wording)
| Change | Effect on customers |
|---|---|
| Free delivery from ₹1,999 (was ₹999) | A ₹1,299 tee now pays delivery |
| COD only up to ₹3,000 and with an emailed 6-digit code | Orders ₹3,000-₹5,000 can no longer use COD |
| Max 5 pieces per line | Limited to 5 pieces per line (cart and server) |
| Delivery price from ShipMaxx (cheapest courier + 10%) | Price varies by pincode, shown at checkout. If ShipMaxx is not reachable the old fixed fees are used |
| Admin "Approve and ship" | Nothing ships by itself |
| Customer cancel after a shipping number exists | Becomes a request the admin must approve |

## Still not covered by the script (decide separately)
- Terms: "Returns, exchanges and refunds" still mentions size exchanges within 15 days (a legal text, needs your wording).
- Returns page is already updated (live since 2026-12-30).
- Product descriptions: none mention ₹999 or the delivery time (checked).
