# Approval UI and browser evidence

The settings UI follows the host locale with German and English text. The
governance panel remounts on company/connection change and discards stale action
responses. Every operation response is checked against company, connection and
operation identity before rendering. Authorization errors clear previously
displayed policy, requests and sensitive previews.

Preview canonicalization independently recomputes the server snapshot SHA-256
before display or approval. The browser implementation is cross-checked against
the server canonicalizer in tests, with the same size/depth/node bounds. Full
message text and all To/Cc/Bcc recipients are rendered as escaped React text.
File bytes are decoded and represented by verified byte count and SHA-256 rather
than a multi-megabyte Base64 dump. Technical metadata remains available in native
expandable details; it is not silently omitted. Truncated or unknown operation
previews cannot be approved.

Approval and execution are separate actions. Only unexpired approved operations
offer execution; synchronous UI exclusion and the server reservation CAS guard
double activation. Unknown, failed and completed operations have no retry button.
The success text distinguishes service acceptance from confirmed mail delivery.

## Action controls and browser checks

Use the shared `Button` in both plugin UI slots. `npm test` rejects plain
action buttons in UI components. `npm run test:ui` opens the real components
with the host-style button reset in Chromium at 390 px and 1280 px in both
color schemes. It checks size, visible boundaries, primary fill, disabled
states, keyboard focus, and the send button's position while the mail scrolls.
It also recreates the missing button styling and expects the check to fail.
The package workflow requires the browser check before producing the accepted
release artifact. Install its browser locally with
`npm exec -- playwright-core install --only-shell chromium`.

## Browser check performed 19 November 2026

`node scripts/preview-ui.mjs` serves the real panel and preview components
on loopback port 3199 with an explicitly labelled synthetic SDK action
adapter. No Microsoft or Paperclip requests are made.

Observed using the integrated browser:

- A pending synthetic mail request renders complete subject/text/To/Bcc and a
  verified three-byte attachment hash. Embedded script markup stays visible text.
- Enter activates approval without executing. A separate Enter activation
  executes once, displays `succeeded` plus the acceptance-versus-delivery wording,
  and removes the execution control.
- Unknown output displays a warning and no execution/retry control.
- An authorization error clears the prior operation/preview; company switch
  remounts to an empty initial state without retaining the previous company data.
- At a 390-pixel viewport, document scroll width was 390 pixels. Controls remain
  available in the narrow layout. The viewport override was reset afterwards.
- After adding full snapshot-hash verification and locale-specific labels, the
  page was rebuilt/reloaded and the correctly hashed fixture again produced an
  approvable, fully rendered preview.

This checks the actual React components with simulated actions, not the host's
embedded SDK UI transport or a production installation. Unit tests additionally
cover stale epochs, expiry, mismatched hashes/identities and binary limits. It is
not a complete screen-reader or accessibility conformance audit.

## Persisted app setup

The settings page loads and saves company-scoped configuration through the
host's existing authenticated `GET/POST /api/plugins/srahmel.m365/config`
contract. Saving requires host instance-administrator authorization. Tenant and
client IDs can be saved without a cache key. The optional read-only pilot
selection explicitly replaces scopes with `User.Read`, `Mail.Read`,
`Calendars.Read`, and `Files.Read`; otherwise existing scopes are preserved.
The cache field is a searchable picker over the company's Paperclip secrets
(`GET /api/companies/:companyId/secrets`, metadata only). Users search by name,
key, description or ID; only the selected secret's UUID is stored, never a key
value. A secret key or name typed instead of a UUID is rejected before saving. If
the list cannot load, a secret UUID can still be entered directly.
Saving does not start Microsoft sign-in or grant consent.

Before saving, the UI reads the latest configuration and merges edited settings,
preserving unknown fields and unedited secret references. The host endpoint has
no compare-and-swap contract, so simultaneous administrator writes between that
read and save cannot be made atomic by this UI. Avoid concurrent configuration
editing. Successful responses must confirm the saved configuration; HTTP errors,
malformed payloads, and cross-company responses are rejected.

Automated coverage verifies preservation, prerequisite gating, explicit pilot
selection, failed saves, and successful JSONB responses that reorder nested
object keys. Confirmation compares JSON values structurally, preserving array
order. Error messages classify known host errors without displaying arbitrary
server text, submitted values, or secrets.

The coordinating task reported live authenticated acceptance of tenant/client
IDs and pilot scopes, including persistence after reload. It also confirmed
that the cache reference persisted despite a false failure message caused by
the former order-sensitive comparison. Browser acceptance of the comparison
fix remains pending; no Microsoft sign-in or consent is part of these checks.

## Asynchronous sign-in recovery

The default start/reactivation path resolves company configuration and its
cache-key reference while the human action still has an active host invocation.
Only that authentication operation retains the resolved dependencies while
waiting for Microsoft; later operations resolve their own current dependencies.
Status and disconnect remain database-only when authentication configuration is
broken. An unavailable key fails before creating another pending connection or
contacting Microsoft.

Terminal authentication now loads and displays the connection result, including
localized allowlisted error explanations. The one-time Microsoft challenge is
retained across subsequent pending polls and cleared when the attempt ends or
is replaced. Stale terminal status responses are rejected by the action epoch.

Regression coverage models an asynchronous host RPC whose authorization expires
when the start action returns, then completes both new sign-in and reactivation.
It verifies encrypted persistence without a late configuration/secret RPC and
failure before mutation when the key is unavailable. The full local verification
passed 513 Vitest and 12 Node tests, typecheck, policy, build and package checks.
Real Microsoft authentication and mailbox access remain separate live evidence.
