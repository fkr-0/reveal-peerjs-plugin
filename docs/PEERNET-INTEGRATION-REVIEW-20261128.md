# Peernet adversarial QA — independent baseline review

Date: 2026-11-28. OCP: `REVEAL-PEERJS-PLUGIN-20261128-PEERNET-ADVERSARIAL-QA-G0-20261128-DE2D6E`.

## Provenance and test boundary

- Plugin baseline: `019ce7aedceb1d803ac95d865fe536eba64f546e` on isolated branch `work/peernet-adversarial-qa-20261128`.
- Framework checkout (read-only): `016a6aa0dbcdfa37cc3a6450feb2b0e25f1e36d1`; `src/index.js` exports `PeernetClient` and `PeerJsHubTransport`. A framework `0.1.0-dev.0` package is **not** evidence of a stable published release.
- Plugin `src/networking.js` still imports `Peer` from `peerjs`; this QA baseline is **not** the migrated integration. The harness imports real application classes with a deterministic PeerJS stub. It does **not** exercise real signaling, data channels, browser-to-browser delivery or framework envelopes.
- New files: `e2e/peernet-adversarial.spec.js`, `e2e/fixtures/peernet-adversarial-harness.html`.

## Deterministic security tests

Tests cover a four-member lobby (hub + three visitors), spoofed `from`/`isHub` fields, sender binding, recipient-only private routing, cross-lobby incoming packet rejection, 100 KB chat normalization, malformed messages and negative controls for connection ownership and bounded public-chat history.

The two `test.fixme` cases are explicit **unsatisfied baseline contracts**, not passing protections:

1. `LobbyNetwork._handleHubMessage` resolves a sender by `fromConn.peer` in `users`, without checking that `fromConn` is the current registered `connections.get(peerId)` object. A stale/replaced connection with the same `peer` is therefore an untested authority boundary. Falsifier: enable `security: unregistered connection ...`; expected history length 0, baseline can append 1.
2. Public `chatMessages.push` in hub and visitor paths is unbounded. Initial join sends only the latest 50, but retained history still grows indefinitely. Falsifier: enable `DoS: unbounded public-chat history ...`; expected at most 50, baseline retains 120.

Additional **not yet implemented as automated assertions**: stale epoch/per-game ID, duplicate/reordered/lost authoritative snapshots, reconnect/rejoin, HTML injection via actual UI DOM, blocked localStorage, flooding beyond chat history, production browser bundle resolution, real PeerJS sessions. These require completion in QA follow-up before an integration go decision.

## Verification receipts (exact isolated worktree)

| Command | Exit | Observation |
| --- | ---: | --- |
| `git rev-parse HEAD` (owner baseline before worktree) | 0 | `019ce7aedceb1d803ac95d865fe536eba64f546e` |
| `git -C /home/user/code/artifacts/peernetjs rev-parse HEAD` | 0 | `016a6aa0dbcdfa37cc3a6450feb2b0e25f1e36d1` |
| `pnpm check` | 0 | Syntax check passed for 34 JavaScript files; does not run Playwright |
| `pnpm exec playwright test e2e/peernet-adversarial.spec.js --project=chromium --reporter=line` | 1 | Web server startup failed: Vite module unavailable; **0 tests executed** |
| `pnpm install --offline --frozen-lockfile` | 1 | Offline metadata missing for `source-map-js`; supply-chain policy warning reported |
| `pnpm build` | 1 | `ERR_MODULE_NOT_FOUND` for `vite` |

Offline reproducibility prerequisite: provision dependencies through the project's approved lockfile/supply-chain workflow, then run the listed Playwright command. Do not interpret stub tests as network E2E acceptance.

## Integration go/no-go matrix

| Gate | Baseline state | Evidence / missing acceptance |
| --- | --- | --- |
| Lobby roles / sender trust | **NO-GO** | Sender stamping exists; stale/unregistered connection negative control remains failing |
| Slide and poll sync | **PENDING** | Separate existing `hub-sync` / `poll-options` tests; migrated framework not in this branch |
| Public/private chat | **NO-GO** | Positive route test written but unexecuted; memory bound missing; HTML DOM injection not checked here |
| Pong | **PENDING** | Existing game session/sequence semantics need adversarial reorder/rejoin tests on integration |
| Arena | **PENDING** | Existing game ID checks; malicious cross-session and state convergence need replay tests |
| Recovery / reconnect | **PENDING** | Real reconnection and hub election unspecified by stub proof |
| Persistence / privacy | **PENDING** | Blocked localStorage and private-content non-persistence not proven |
| Package / bundle | **NO-GO** | Baseline uses PeerJS directly; build blocked by Vite dependency resolution |
| Framework API compatibility | **PENDING** | Export names confirmed at pinned source, transport-envelope and runtime conformance not executed |

**Overall: NO-GO for multi-lane integration as of this isolated baseline.** This status does not prejudge the other lanes' future commits.

## Smallest next verifiable increment

Install locked dependencies in an approved, reproducible environment, run the six QA cases, capture failure receipts for both previously `fixme` negative controls after enabling them, then add a hermetic controlled virtual-bus replay for epoch/session ordering, rejoin, persistence-denial and DOM XSS. Validate the migrated sibling commits **only in a reviewed integration worktree**, without overwriting their independent branches.

## Verified integration follow-up — 2026-11-28

This section documents the **subsequent integrated tree**, not the earlier isolated
QA baseline. It supersedes the baseline NO-GO decision for local, deterministic
integration gates only. The independent baseline observations above remain intact.

- Integration branch: `work/peernet-integration-20261128`, based on `019ce7a`.
- Eleven worker commits from transport, Games, chat/persistence and QA were
  cherry-picked conflict-free. The PeernetJS source snapshot is pinned to
  `016a6aa0dbcdfa37cc3a6450feb2b0e25f1e36d1`
  (`@peernet/peernetjs 0.1.0-dev.0`), vendored under `src/peernet-vendor`.
- Migrated runtime requires room-scoped protocol v2 packets and PeernetJS
  envelopes. The lobby hub remains authoritative for roster, chat, polls,
  Pong sessions and Arena snapshots; visitors cannot relay authoritative game
  controls. Stale epochs, duplicate/reordered state and wrong-game commands are fenced.
- The original two negative QA controls are now **regular passing tests**:
  public history retains at most 50 messages and a fabricated connection object
  cannot impersonate the current authenticated peer. A real SCTP integration test
  also withholds application JOIN and verifies that unregistered traffic cannot
  inject chat, roster or host controls.
- Reconnect invalidates stale app connection facades, refuses offline chat and
  restores room membership and chat on a fresh PeerJS negotiation. Local storage
  saves bounded room-specific public drafts and normalized preferences, not
  private messages or unbounded network state. Malformed, incompatible and
  quota-denied storage paths are tested.
- The shared local PeerJS signaling fixture simulates rendezvous only. The
  actual application payloads in multi-tab tests still travel over native
  browser WebRTC/SCTP data channels.

| Verification on integrated worktree | Exit | Result |
| --- | ---: | --- |
| `pnpm install --offline --frozen-lockfile` | 0 | Locked dependencies restored from available pnpm cache |
| `pnpm check` | 0 | 51 JavaScript syntax checks |
| `pnpm build` | 0 | UMD and ESM production bundles built |
| `pnpm exec playwright test --project=chromium --reporter=dot` | 0 | **119 passed, 6 skipped, 0 failed** |
| `pnpm exec playwright test --config=src/peernet-playwright.config.js --reporter=line` | 0 | **8 passed, 0 failed** |
| `pnpm exec playwright test e2e/peernet-adversarial.spec.js e2e/peernet-chat-persistence.spec.js e2e/peernet-transport.spec.js e2e/hub-sync.spec.js --project=chromium --reporter=line` | 0 | **32 passed, 1 skipped, 0 failed** |

**Decision: local deterministic integration GO.** This does not certify a
deployed PeerServer, real NAT/TURN connectivity, Firefox/WebKit parity or a
published stable PeernetJS release. Optional public-signaling tests gated by
`RPJS_LIVE_PEERJS=1` were not run; these remain explicit release acceptance
checks before claiming production-grade cross-network connectivity.
