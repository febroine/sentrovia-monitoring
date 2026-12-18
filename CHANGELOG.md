# Changelog

All notable changes to Sentrovia are documented here. Published release tags and artifacts are immutable.

## [Unreleased]

### Security

- Updated dependencies for published advisories; `npm audit` again reports no known vulnerabilities. Next.js 16.5.3 (GHSA-pc58-hwjq-p385 cross-client response injection in self-hosted apps, GHSA-f3mh-rxg3-f5g2 HttpOnly cookie exposure on Edge routes, GHSA-7qx7-33qx-rqx2 SVG bypass in image optimization, and four `use cache` leaks). sharp 0.35.6 (GHSA-wq5f-xc86-pv6w, CVE-2026-96889 in the bundled librsvg); the `overrides` pin had held sharp at 0.35.4, so Dependabot could not lift it. Development tools: vite 8.4.4 (GHSA-p4f5-76q4-ffq7, remote code execution on a network-exposed dev server), cross-spawn 7.1.2 (three Windows command-injection advisories), vitest 4.1.12, semver, and minimatch. Also nodemailer 10.6.7, React 19.2.9, Playwright 1.66, postcss 8.5.35, and other patch and minor updates.
- The Docker image and CI run on Node.js 24 LTS. Node.js 20 reached end of life on 30 April 2026 and no longer receives security fixes; the PostgreSQL 16 image digest is refreshed as well. Native Windows installations should move to Node.js 22 or 24.
- Updated Next.js to 16.3.8 (GHSA-vcvr-r3jv-pc5j, remote code execution in `next/og`; Sentrovia does not use `next/og`) and nodemailer to 10.0.13 (GHSA-6vj9-mwq6-2f5v, a process-wide DNS cache could reuse one SMTP server's TLS name for another workspace's server, plus several address-parser denial-of-service fixes). nodemailer 10 needs Node.js 20, which Sentrovia already requires. `npm audit` reports no known vulnerabilities.
- Clearing event logs is limited to admins (new `audit.manage` permission) and is recorded in the audit log. Before, managers could permanently delete the workspace's event history with the read permission alone. The Logs page shows *Clear logs* only to admins.
- A new SMTP server is checked against the network safety policy with the rights of the person saving it, so only users with private-target access (admins) can point mail delivery at an internal host. At send time the SMTP server is reached under the server's policy instead of the rights of the monitor's owner: an operator could otherwise have saved an internal address and had it reached through an admin-owned monitor's alert, and an admin's internal mail relay failed for alerts of operators' monitors.
- DNS monitors without a chosen DNS server use public resolvers (1.1.1.1, 8.8.8.8) for users without private-target access, so internal names that only the server's own DNS knows cannot be looked up and read back.
- Cloud metadata endpoints outside 169.254.0.0/16 are blocked even where private targets are allowed: AWS over IPv6 (`fd00:ec2::254`), Alibaba Cloud (`100.100.100.200`), the Azure platform address (`168.63.129.16`), and server-local addresses wrapped in NAT64 (`64:ff9b::/96`).
- Password changes, backup downloads and backup restores are recorded in the audit log.
- Workspace backups leave out the Discord webhook URL, like the other stored credentials; restoring a backup keeps the URL that is already configured.
- `npm run auth:recover-admin` now restores admin access: it promotes the account's workspace membership (which is what grants access) in each of its workspaces that has no admin. Before, it only changed a legacy user field, so the recovered account stayed without admin rights, and a leftover admin value on a removed member could stop recovery.
- Report analytics and its PDF download, which are read-only, are available to viewers again; the access check treated them as report changes because the filters are sent in a POST body.
- Body-less DELETE requests (monitor, company, status page, log preset) check the request origin like other changes; HTML escaping also covers single quotes; JSON path assertions only read the response's own keys (a path such as `constructor` no longer matches an inherited member); unexpected server errors are logged on the server while clients keep the generic message, and the live dashboard stream no longer passes raw internal error text to the browser.
- `.dockerignore` keeps every `.env.*` file (except `.env.example`) out of the Docker build context.

### Added

- Recovery confirmation: a monitor can require several consecutive successful checks (1–10, *Consecutive successes to recover*, default 1) before an outage is closed and the recovery alert is sent. Until then the monitor stays down, shows "Recovering · n/m successful checks", and is rechecked on the verification interval; a new failure resets the count. CSV import, configuration export and backups include the setting.
- **Settings → Monitoring** has a workspace default for *Consecutive successes to recover*. New monitors start with it, including monitors created through the API or imported from a file.
- Each HTTP, keyword and JSON check records how long DNS lookup, connecting, the TLS handshake and the first response byte took. For the slowest monitors, reports show the average and p95 of each step and which step took the most time.
- Monitors can be duplicated from the monitor list (copy icon) or from the edit dialog. The create form opens with every setting of the original and the name "<name> (copy)"; the target must be changed before saving, a heartbeat copy gets its own heartbeat URL, and a PostgreSQL copy asks for the database password again.
- The monitor timeline shows a 90-day calendar of daily availability: one cell per day in the workspace time zone, colored by how much downtime the day had, with the day's uptime, downtime, incidents and checks on hover, tap or arrow keys, and a table of the days with downtime. It uses the same outage-time uptime as reports and SLA figures; days without checks show as no data. A new index on `monitor_checks (monitor_id, created_at)` keeps the per-monitor query fast in large workspaces.
- Browser alerts: in **Profile → Alerts**, each browser can turn on desktop notifications, a short alert sound, and alerts for recoveries. While a console tab is open, a confirmed outage (not a failure still being verified) shows a notification and plays the sound; several monitors failing together share one notification, and clicking it opens the offline monitors. Only one open tab alerts, and another tab takes over when it is closed. The choice is saved in the browser; nothing changes for email and the other channels.
- DNS record monitors: look up an A, AAAA, CNAME, MX, TXT, or NS record for a domain name, with the system resolver or a chosen DNS server (an IP address), and check that the records exist, include every expected value, or are exactly the expected values. A missing domain (NXDOMAIN), missing records, a server that does not answer, and changed records are reported like any other outage, with the records that were found. MX values without a priority match at any priority, and a TXT value may be part of a longer record (such as an SPF policy). The network safety policy applies: a chosen DNS server must be public, and an A or AAAA answer with a non-public address fails unless private targets are allowed. CSV import, configuration export and backups include the new fields.
- The monitor list shows an HTTP status only for HTTP, keyword and JSON monitors; other monitor types show their response time alone instead of "HTTP --".
- Port, ping, DNS, PostgreSQL and heartbeat monitors are shown by their host, port, database or record (for example `db.example.com:5432/app` or `example.com MX`) instead of internal addresses such as `tcp://`, `dns://` or `heartbeat://` on the dashboard, the public status page, reports, company pages and confirmation dialogs. The dashboard's monitor focus only links web monitors, which have a page to open.
- On phones and tablets, the Companies and Members tables fit the screen with their edit and delete actions in view instead of hiding them past a horizontal scroll; secondary columns (status, created, username, department, joined) appear on wider screens. A company's name opens its monitors.
- Selection checkboxes in the monitor, company, member, log and delivery tables, and the member role filters, have larger touch targets.

### Fixed

- Keyword and JSON assertions read the response body up to the 100 KB limit, whatever *Response max length* says. Before, a keyword or JSON value past that length (1,024 bytes by default) was reported as missing and raised false outages. *Response max length* now only limits how much of the body is kept as failure evidence.
- Stopped sending a generated "unavailable" image when a monitored page cannot load.
- Attached the browser's real error page (connection refused or reset, DNS failure, certificate error) to outage alerts, instead of sending no screenshot, by capturing with full headless Chromium, which renders network error pages.
- Outage screenshots now wait for the page as long as the monitor timeout (up to 60 seconds) instead of 8 seconds, so slow sites no longer lose their screenshot. A page that is still loading is captured as-is: loading is stopped like pressing Esc, so the browser draws what the server actually sent (including a blank page when it sent nothing). No image is ever generated; when the browser cannot draw the page at all, the alert goes without a screenshot and the reason is logged.
- Added a banner to outage screenshots showing how long the page took to load (or that it did not load) and how long after the failed check it was taken, so a slow page that eventually rendered is not mistaken for a working site.
- Left the outage screenshot out when the browser finds the site responding normally (an expected status code within the monitor timeout) by the time the screenshot is taken, so a transient error such as a passing HTTP 500 is no longer shown next to a working site. The log records why. Keyword and JSON monitors, non-GET/HEAD monitors, and status-code-change alerts keep their screenshot, because a loaded page is their evidence.
- Added check delay monitoring: how long a monitor had been due before its check started. Worker Pulse shows the longest current wait and the average and maximum delay over 24 hours, and warns when a due monitor has waited two minutes (or a poll interval plus a minute, if longer) for a free slot; temporarily paused monitors never count as waiting, and a monitor edited during a pause counts as waiting only from the end of the pause; Prometheus exposes `sentrovia_monitors_oldest_due_seconds`, and the worker API returns the values per cycle and per range.
- Running checks renew their monitor lease every minute, so a check slower than its precomputed lease budget is never taken over and run twice.
- The worker checks monitors in independent slots instead of rounds. A round waited for its slowest monitor, so one site timing out or verifying held back every other monitor's next check (in a test, 10-second monitors waited up to 50 seconds), as well as delivery retries and scheduled reports. Now a freed slot is refilled right away, at most half of the slots run long verification probes, and pausing or stopping the worker lets running checks finish and release their leases. With that, verification probes again wait up to twice the monitor timeout for every monitor (the cap is 240 seconds instead of 120).
- Outage screenshots now reach the site over the monitor's IP family and with its cache-busting parameter, and the screenshot redirect probe and failure diagnostics send the same identity as the check, so none of them can see a different site than the check did. A redirect failure no longer leaves out the screenshot (also when custom expected status codes report it as an HTTP status failure), because the browser follows the redirect the monitor rejects.
- Showed the HTTP status the failed check received next to the status the browser received in the screenshot banner, so the two can be compared at a glance.
- HTTP checks and outage screenshots now identify as a desktop browser (with a "Sentrovia-Monitor" token), so firewalls and bot filters that stall or reject requests without a browser User-Agent no longer turn healthy sites into false outages, and both see the same page. Content-negotiation headers stay neutral (`Accept: */*`, no `Accept-Language`), so APIs and localised sites keep returning the same body to JSON and keyword monitors.
- Wrote the screenshot banner in the alert's notification language (the monitor's own language, or the workspace language when the monitor uses the default), matching the email and Telegram text.
- Replaced raw browser errors in "Failure screenshot skipped" log entries with a short readable reason, without terminal color codes or Playwright call logs.
- Kept outage screenshots from stalling until the capture deadline when a stylesheet that never loads blocks the first paint or page scripts keep the browser busy.
- A monitor whose database row another session keeps locked no longer stops the worker. Claims skip locked rows (`FOR UPDATE SKIP LOCKED`), so other monitors keep being checked (before, one locked row held back every monitor for as long as the lock lasted); worker database sessions give up a lock wait after one minute and a statement after five (retention cleanup is exempt for its bulk deletes); and a check that outlives its whole lease budget is abandoned, so its slot is freed and its lease expires instead of being renewed forever.
- The monitor history lock pool now has a connection for every worker slot (`WORKER_CONCURRENCY`, between 10 and 50) instead of a fixed 10, and closes idle connections after a minute, so with more than ten sites failing at once the rest no longer wait for a connection (15 simultaneous failures took 4.0 s instead of 2.1 s against PostgreSQL).
- When more sites fail at once than there are screenshot browsers, queued captures now wait for a free browser for up to one capture's budget instead of five seconds, so a shared outage no longer sends most alerts without a screenshot. The number of browsers is configurable with `SCREENSHOT_CONCURRENCY` (default 3, at most 10; each one is a Chromium process of roughly 150-300 MB).
- Alerts are sent from a notification queue (`notification_jobs`) instead of inside the check. The check only records the alert; a separate set of worker slots takes the screenshot and delivers it, so a slow capture or mail server no longer holds a check slot or keeps the monitor leased, and the monitor's next check is not delayed by its own alert. Alerts of one monitor always go out in the order they were raised (an outage alert before its recovery), an outage alert or reminder is queued only once while one is waiting, an alert that fails with an error is retried with backoff (up to five attempts), and a worker that stops mid-delivery does not send the same alert twice when another worker takes it over. Pausing, deleting or resetting the monitor drops its queued alerts, finished queue entries are removed after three days, and Worker Pulse and Prometheus (`sentrovia_notifications_queued`, `sentrovia_notifications_oldest_queued_seconds`) show how many alerts are waiting and for how long.
- Failed HTTP, keyword and JSON checks now record what they saw at the moment of failure: the server address and port they reached (also when the connection never succeeded), how long DNS, connecting, the TLS handshake and the first byte took, the step they stopped at, the redirect chain, a few response headers that tell who answered (`server`, `cf-ray`, `x-cache`, `via`, `retry-after`, …), the certificate (also one the check rejected), and the first 2,000 characters of the response body as readable text. Cookies, request headers and anything that looks like a credential are never recorded. The monitor's timeline shows it when a failed check is opened ("What the check saw"), and outage emails and Telegram messages carry a one-line summary (`Check details`, also available as the `{check_details}` template placeholder) without the body. The evidence is stored in `monitor_check_evidence` and removed together with its check; while a failure goes on unchanged it is kept once every 10 minutes (always for the check that starts a failure and whenever the failure changes).
- Every HTTP check now opens its own connection. Node keeps connections alive by default, so a check could reuse the previous check's connection: a site that had stopped accepting new connections, or had moved to a new address in DNS, could still be reported as up for as long as the old connection lived (up to the server's keep-alive time, 60-120 seconds on common servers and CDNs). Failure diagnostics and the screenshot redirect probe do the same. Response times now consistently include connecting and the TLS handshake.
- Company email addresses can now be limited to some of the company's monitors. In **Companies → Edit company**, each address is set to *All monitors* (the default, and how every existing company keeps working) or *Selected monitors*, with a searchable list of the company's monitors; the company's monitor list shows who receives each monitor's email alerts. The limits apply to alerts, test notifications and delivery retries alike. A monitor that leaves the company is removed from them, monitors assigned later reach only the addresses set to all monitors, and a monitor that no address covers falls back to its own recipients or the workspace address, so an alert is never dropped. Workspace backups keep the limits and map them to the restored monitors; an address whose monitors cannot all be matched again covers every monitor.
- Monitor and company forms now ask before discarding unsaved changes when they are closed with Escape, an outside click, the close button or Cancel; an unchanged form still closes at once.
- Limiting a company address to selected monitors is quicker: switching to *Selected monitors* starts with every monitor ticked (so the address does not go silent by accident), and the list shows "n of m selected", sorts by name, and offers Select all / Clear, search by name or URL, and *Show selected only*.
- Icon-only buttons show their name as a tooltip on hover.
- Fixed layouts that ran past the screen: dashboard cards on phones (the scrolling monitor focus strip widened every card), and on tablets and small laptops the dashboard activation strip, the companies header, the reports ranking section and the settings page, which now uses its section picker until the side navigation fits.
- System Health on the dashboard now covers only the signed-in workspace. It counted due and delayed monitors across every workspace and listed the names and targets of other workspaces' delayed monitors to any workspace administrator, so an empty workspace reported "1 active monitor is more than one interval behind schedule". Temporarily paused monitors no longer count as due.
- A monitor added in the console is scheduled for an immediate first check, like monitors added in bulk, instead of showing "Check schedule missing" until the worker reached it.
- The dashboard's offline alert links to the monitor list filtered to offline monitors (`/monitoring?status=down`).
- Number fields in the monitor form, text import and settings can be cleared and retyped: the value is kept as typed, marked invalid while out of range, and brought to the nearest limit when the field is left (before, clearing a field put back a default at once and an out-of-range value was only rejected on save). Timeouts and thresholds are entered in seconds everywhere, including Settings.
- When a monitor cannot be saved, the form switches to the tab with the problem, focuses the field and shows the reason inside the dialog ("Advanced › Port: Port must be between 1 and 65535") instead of a toast behind it. Member and company dialogs also show their errors inside the dialog, and a duplicate company name or status page address is reported as such.
- Bulk edit changes only the settings that were changed in the dialog; before, every other setting of the selected monitors (such as tags) was overwritten with the dialog's defaults. The dialog stays open if saving fails.
- Pages that fail to load (monitors, companies, deliveries, logs, settings) say so and offer *Try again* instead of showing an empty list, and the delivery setup guide no longer flashes before the history has loaded.
- The live dashboard shows *Offline* with a reload button when its update stream closes, and the offline-monitor banner comes back when more monitors go offline after it was dismissed. Background refreshes pause while the tab is hidden and run again when it is shown.
- Retrying a delivery reports whether the retry was delivered and keeps the history on its current page; backup restore errors name the item and field that is invalid; toasts are opaque and readable over any page.
- Signing in after an account was removed explains why on the login page, and a failed sign-in moves the cursor back to the password field.
- Settings tabs can be linked (`/settings#backup`, `#retention`, `#public-status` and so on) and the address follows the open tab. Shortening data retention asks for confirmation, since older history is deleted at the next cleanup.
- Status page addresses can be typed with hyphens (the address is tidied when the field is left), and changing an existing address warns that the old link will stop working.
- Editing a report schedule (*Edit*) saves changes to that schedule instead of creating a new one.
- Going back from the administrator step of workspace setup keeps the names and email that were typed.
- When a session ends while a page is open (it expired, the password was changed on another device, or the account was removed from the workspace), a banner says "Your session has ended" with *Sign in again*, which returns to the same page after signing in; it does not leave the page by itself, so unsaved text can be copied first. Before, every panel showed "Unauthorized" or "could not be loaded" with a *Try again* that could not work. API requests without a session now get a JSON 401 instead of a redirect to the sign-in page, which `fetch` received as an HTML page with status 200.

### Changed

- Removed the *Save error pages* and *Save success pages* monitor and workspace settings, which were stored but never used: failure evidence is always kept and successful responses never are. Migration 0102 drops their columns; older backups and CSV files that still contain them import as before, and the values are ignored.
- Updated `eslint-plugin-react-hooks` to 7.1.1 and fixed what it reported. Several screens now update related state while rendering or in the event that causes it, instead of in an effect: the monitor table, members, the monitor form, the command search, dashboard customization, the import dialog, and the logs page. The worker panel measures uptime and heartbeat age at each refresh.
- A monitor in verification is rechecked on its own interval, kept between 10 seconds and one minute, instead of a fixed minute, so confirming or clearing a failure on a frequent monitor takes less time.
- The worker no longer queries the monitor's lease and updates the worker state row after every check. The lease is reconfirmed at most once a second while results are written and always just before an alert is queued, and the checked-count is updated once per batch, which removes several database round trips per check.

## [0.1.7] - 2026-09-22

### Changed

- Kept monitor, company, member, and log table rows visible while refreshed data loads, with a clear updating state and disabled stale-row interactions.
- Added first-page and last-page navigation to the monitoring table and synchronized page controls with the server-confirmed page.
- Preserved direct monitoring search links when the URL query changes without a full page reload.

### Fixed

- Prevented monitoring pagination from briefly showing an empty table or stale page numbers during background requests.
- Aligned the monitoring column selector with adjacent table controls and made the page-jump field apply consistently on Enter or focus loss.
- Formatted log timestamps from ISO values in the browser so detail rows use the same local timezone as the rest of the log table.
- Preserved leading and trailing whitespace in database passwords during monitor creation and CSV import, and rejected invalid CSV boolean values instead of silently converting them to false.

### Validation

- Passed focused monitor, table-loading, log timestamp, and store tests; TypeScript checking; focused linting; a production Docker build; and browser verification of monitoring search and pagination behavior.

## [0.1.6] - 2026-09-22

### Changed

- Normalized historical author and committer metadata to the public maintainer identity while preserving commit dates and source trees.
- Consolidated the public release line on a new immutable tag after the history correction.

### Validation

- Confirmed that all 196 commits and the complete source tree are unchanged apart from identity metadata.

## 0.1.5 - 2026-09-22

### Fixed

- Kept the database-repair schema audit aligned with the monitor import history table so valid installations pass repair and release checks.

### Validation

- The focused database-repair suite passed all 6 tests after the correction.

## 0.1.4 - 2026-09-22

### Added

- Added permission-aware global search and quick actions for monitors, companies, members, logs, and reports.
- Added report KPI drilldowns so summary values can be inspected down to the contributing monitors.
- Added CSV import history with row-level correction, downloadable error files, and safe undo for the latest completed import.

### Changed

- Added URL-backed search state to monitoring, company, member, log, and report views so search results can open directly in the relevant context.
- Recorded monitor import runs and their created monitor IDs for auditable recovery, with cleanup during backup restoration.

### Fixed

- Allowed CSV rows with missing trailing cells to be corrected during import preview by padding them to the header width.

### Validation

- Completed targeted tests, type checking, focused linting, a production Docker build, and browser verification of the affected user flows.

## 0.1.3 - 2026-09-17

### Added

- Added monitor sorting by name, status, latency, last check, or creation date with stable pagination.
- Added export of all monitors matching the current search, company, status, and sort filters.
- Added bulk company assignment and public status visibility updates for selected monitors.
- Added CSV and text import previews with duplicate, quota, and network-policy checks.
- Added declarative monitor configuration import updates with redacted-secret preservation.
- Added retry for selected failed delivery records with partial-result reporting.

### Fixed

- Kept monitors without latency or check timestamps at the end of metric-based sort results.
- Rejected duplicate monitor IDs in bulk company operations.
- Prevented applying a monitor configuration preview while invalid records remain.
- Ensured monitor history reset removes all monitor-owned report and operational records, including legacy records with stale workspace scope.
- Refreshed open report analytics and previews after a monitor history reset and prevented stale concurrent responses from replacing newer results.
- Redirected authenticated users away from sign-in and completed onboarding pages without rendering stale authentication screens.
- Preserved protected-page query parameters through sign-in and redirected invalidated sessions instead of leaving protected pages blank.

### Validation

- Release checks completed tests, lint, type checking, and a production build.

### Security

- Enforced the `audit.read` permission for event-log reads and deletion so lower-privileged workspace roles cannot access restricted operational history.
- Revoked existing session tokens during sign-out by advancing the account session version while still clearing the local cookie on failures.

## 0.1.1 - 2026-09-13

### Fixed

- Kept database-repair schema auditing aligned with all current application tables so valid workspace, security, backup, and status-page tables are no longer reported as unexpected.

### Documentation

- Restructured the repository landing page and documentation for clearer installation, evaluation, and contribution paths.
- Added a prominent native Windows NSSM quick start, refreshed the repository social preview, and improved community issue templates.

## 0.1.0 - 2026-09-12

### Added

- HTTP/HTTPS, API/JSON, keyword, TCP, ICMP ping, PostgreSQL, and heartbeat monitoring.
- Failure verification with retry thresholds, monitoring-host connectivity checks, and a final confirmation probe.
- Screenshot evidence for supported confirmed failures, monitor timelines, public status pages, reliability reports, and auditable notification delivery.
- SMTP email, Telegram, Discord webhook, and generic webhook delivery with bounded retries and dead-letter visibility.
- Workspace roles, encrypted database backups, Prometheus metrics, Docker Compose deployment, and native Windows service deployment.

### Changed

- Reworked sign-in and onboarding around Sentrovia's digital-observatory identity and aligned the application interface on English product language.
- Added configurable notification branding, event-specific templates, dark-mode email rendering, direct site-check links, and English or Turkish notification content.
- Hardened monitor URL handling, onboarding rate limits, member removal, workspace notification routing, retention, scheduler batching, automatic backup behavior, and Docker runtime permissions.

### Fixed

- Fixed stale request races, rejected sign-out behavior, monitor timeline ordering, log preset failure handling, and bounded PostgreSQL backup/restore process execution.

### Upgrade notes

- Back up PostgreSQL before upgrading.
- The normal schema sync applies migrations 0086 through 0090. These add notification headline and TLS-expiry templates, monitor-level template overrides, remove embedded credentials from stored HTTP-style monitor URLs, and persist the workspace backup timezone.
- Existing monitoring history is preserved.

### Validation

- Release CI completed tests, lint, type checking, scale benchmark smoke testing, and a production build before publishing the source archive and Docker image.

[Unreleased]: https://github.com/febroine/sentrovia-monitoring/compare/v0.1.7...HEAD
[0.1.7]: https://github.com/febroine/sentrovia-monitoring/releases/tag/v0.1.7
[0.1.6]: https://github.com/febroine/sentrovia-monitoring/releases/tag/v0.1.6
