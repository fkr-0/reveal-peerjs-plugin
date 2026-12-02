# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Removed external registry publishing workflows and credentials; distribute directly through the project site and GitHub CI artifacts.
- Marked the package private to prevent accidental registry publication; use pnpm for local archive creation.

## [1.5.1] - 2026-12-02

### Changed

- Added a dedicated GitHub Actions OIDC publishing workflow with manual environment approval, separate build and publishing jobs, browser acceptance, and artifact checksum verification.
- Added canonical repository metadata.
- Disabled package lifecycle scripts in the privileged publishing step.
- No plugin runtime changes in this patch release.

## [1.5.0] - 2026-11-28

### Added

- Integrated the pinned PeernetJS framework transport, including typed message envelopes, peer identity metadata, connection health, and room-scoped protocol validation.
- Added bounded, expiry-aware local persistence for room-specific public chat drafts and UI preferences. Private messages are not written to local storage.
- Added real multi-tab WebRTC/SCTP chat and reconnect tests, PeernetJS transport conformance checks, Arena/Pong replay tests, and adversarial peer-identity tests.
- Introduced deterministic PeerJS signaling fixtures for the regular browser suite, keeping application messages on real WebRTC data channels while avoiding dependence on public signaling availability.
- Added a release artifact verifier and CI jobs to produce downloadable UMD/ESM bundles, a package tarball, checksums, and a machine-readable build manifest.

### Changed

- Replaced the direct PeerJS lobby adapter with PeernetJS client/transport integration. The lobby Hub remains the authority for user membership, polls, slide synchronization, and game-session routing.
- Arena and Pong reject old-game, duplicate, malformed, out-of-order, and non-authoritative state changes; Arena commands carry bounded sequence numbers.
- Public chat history now retains at most 50 messages. New visitors receive a bounded recent history rather than unbounded retained state.
- Reconnection removes stale connection views, rejects offline sends without clearing message drafts, and reconciles participants and messages on rejoin.
- CI uses the repository's pnpm lockfile with a frozen installation and a supported Node.js runtime for all build and test jobs.

### Fixed

- Prevented disconnected peers from remaining marked as online and their unsent chat input from being discarded.
- Prevented fabricated or unregistered transport connections from impersonating current members or injecting Hub controls.
- Fixed stale Arena/Pong snapshots and outdated test fixtures that bypassed the newer game/session protocol.
- Fixed CI test installation to use the authoritative pnpm lockfile.

### Compatibility and verification

- The release packages the PeernetJS source snapshot `016a6aa0` (`@peernet/peernetjs 0.1.0-dev.0`); this is a vendored development snapshot, **not** a claim of a stable upstream framework release.
- Legacy unversioned PeerJS packets are intentionally rejected by the versioned PeernetJS application protocol. All participants must use compatible plugin builds.
- The deterministic Chromium suite passed **119 tests** with **6 skips**; PeernetJS-specific conformance passed **8 tests**. External public PeerServer, NAT/TURN, and Firefox/WebKit acceptance remain separate checks.

## [1.4.0] - 2026-07-18

### Added

- A shared UI design system with explicit surface, text, border, focus, state, spacing, radius, and control-size tokens.
- Reusable modal behavior for focus trapping, Escape and backdrop dismissal, initial focus, and trigger-focus restoration.
- Visible connection status text, participant counts, empty chat guidance, setting descriptions, inline validation, and Hub-action descriptions.
- Keyboard-operable message-target and participant-action menus with arrow-key navigation, Escape handling, and visible action affordances.
- Reduced-motion, forced-colors, high-contrast, safe-area, and compact mobile layout support.
- A self-contained `pnpm test:ui-audit` command for desktop/mobile viewport, target-size, accessible-name, and containment checks.
- Ten dedicated UI-quality regression tests covering target sizes, modal conventions, staged settings, menu navigation, contrast, mobile bounds, and motion preferences.

### Changed

- Standardized primary controls around 44px minimum targets, strong focus-visible rings, consistent typography, and familiar primary/secondary button hierarchy.
- Settings now stage edits until **Save & Apply** instead of changing network, theme, or accessibility state immediately.
- User colors are retained as identity markers while usernames remain neutral, readable text rather than inheriting arbitrary low-contrast colors.
- Initial identity colors are collision-resistant: the Hub assigns the next available palette color when a joining participant requests a marker already in use.
- Chat submission now uses native form behavior, disables empty sends, and exposes messages through a polite live log.
- Poll creation disables publishing until a question and two answers exist, and voting timers expose progress semantics.
- Hub controls behave as a dismissible popover with explicit expanded state and predictable focus return.
- Split structural component CSS from the reusable visual/accessibility layer in `styles-system.js`.
- Replaced fixed-delay multiplayer tests with isolated rooms and condition-based connection waits.
- Separated public PeerJS signaling checks into `pnpm test:live-peerjs` so the default release matrix remains hermetic.

### Fixed

- Prevented delayed chat-input autofocus from stealing focus after keyboard users opened another control in Firefox.
- Prevented the Hub popover from immediately closing when reopened from its trigger.
- Prevented desktop drag coordinates from escaping mobile safe-area layout constraints.
- Prevented visual-preference changes from being blocked by an unrelated blank display-name field during slow profile initialization.
- Replaced an outdated opaque-button visual assertion with an actual icon-to-surface contrast check.
- Escaped participant identifiers and labels consistently in attribute contexts.
- Prevented default-profile participants from appearing with indistinguishable identity markers.

## [1.3.0] - 2026-07-18

### Added

- Hub-authoritative Arena statistics for kills, deaths, damage dealt, damage taken, and collected pickups.
- A synchronized Arena event feed for round starts, item pickups, eliminations, zombie defeats, wave milestones, and player departures.
- Seed-driven Arena randomness for item placement, zombie archetypes and statistics, spawn edges, reward drops, and entity identifiers.
- Final-round personal statistics on the Arena result screen.
- A dependency-free `pnpm check` command that syntax-checks source, scripts, and test files.
- Regression coverage for deterministic simulation, damage accounting, state snapshots, duplicate user collection, event-feed accessibility, listener cleanup, and safe Pong labels.

### Changed

- Extracted deterministic random generation and Arena state serialization/reconciliation into dedicated modules.
- Centralized player damage, armor absorption, elimination, death counting, and damage-taken accounting in one simulation primitive.
- Zombie bites now use the same armor-aware damage pipeline as player projectiles and publish immediate authoritative hit feedback.
- Arena scoreboards rank by kills, survival, and damage, and expose damage and pickup totals in row details.
- Arena HUD and scoreboard DOM updates now avoid rewriting unchanged content every animation frame.
- Arena startup now resets all transient round state and deduplicates the participant list before generating spawn points.
- The local example and Playwright suite now load Reveal.js from the pinned development dependency instead of an external CDN.
- Upgraded Vite to 8.1.5 and moved production minification to Vite's current default pipeline, removing the vulnerable legacy esbuild toolchain.
- Removed the redundant dependency lockfile; pnpm is now the sole authoritative dependency lock.
- Removed the redundant direct Playwright dependency; `@playwright/test` remains the single test-runner dependency.

### Fixed

- Removed the phantom extra spawn slot caused by counting the local user twice during map generation.
- Removed stale end-screen key listeners after a click closed the result screen, preventing interference with later rounds.
- Prevented duplicate Hub-local hit flashes when authoritative hit events were echoed locally.
- Prevented repeated zombie bites after the first bite had already ended a survival run.
- Rendered Pong usernames with DOM text nodes rather than HTML, closing the remaining username markup-injection path.
- Removed dead imports, an unused username generator, no-op event handling, and verbose production initialization logs.
- Removed intermittent toolbar-test failures caused by transient jsDelivr availability.

## [1.2.0] - 2026-07-18

### Added

- Five selectable Arena character archetypes: balanced Vanguard, rapid Scout, armored Guardian, precise Ranger, and item-specialist Engineer.
- Per-character starting loadouts, health and armor caps, body sizes, movement, damage, fire-rate, pickup-range, and item-duration traits.
- Six new Arena pickups: MED+, SHIELD, HASTE, AMP, MAGNET, and REGEN, alongside the existing healing, armor, and weapon drops.
- Weighted item spawning, larger concurrent item pools, class-aware pickup ranges, and expanded zombie-wave rewards.
- Distinct character silhouettes, class glyphs in the lobby and Arena, active-effect indicators, and an expandable in-game item legend.
- End-to-end tests for character normalization, class stat construction, timed effects, regeneration, item weighting, profile persistence, and Hub-side class validation.

### Changed

- Arena player construction is now driven by a centralized, extensible character configuration instead of fixed player constants.
- The Hub synchronizes complete character, loadout, health-cap, armor-cap, collision-radius, and timed-effect state to every visitor.
- Movement bounds, wall resolution, projectile origins, hit detection, zombie bites, health rings, and armor rings now respect each character's dimensions and caps.
- Arena HUD and scoreboard now expose character roles, weapons, and active timed effects.
- User profiles now include a persisted Arena character selection and propagate it through the Hub-owned user list.

### Fixed

- Escaped usernames consistently in lobby lists, message-target controls, chat history, and Arena scoreboards.
- Normalized locally stored usernames, colors, and Arena character values before they enter the PeerJS network path.
- Closed a prototype-property edge case in Arena character validation.
- Isolated Playwright from live watch rebuilds so long e2e runs always serve one immutable production bundle.
- Blocked static development-server paths that resolve outside the project root.

### Security

- Arena archetype identifiers are allow-listed by the Hub; unknown or forged class names fall back to Vanguard.
- Character-derived combat values remain Hub-owned and cannot be supplied through movement or shooting commands.

## [1.1.0] - 2026-07-18

### Added

- Versioned Hub-authority envelopes with a Hub ID, per-process epoch, and monotonic sequence number.
- Explicit session IDs and lifecycle validation for polls, Pong matches, and Arena rounds.
- Session-scoped Pong invite, accept, decline, state, movement, score, and terminal routing through the Hub.
- Arena leave and cancellation events so manual exits and disconnects cleanly update the authoritative simulation.
- End-to-end coverage for forged identities, direct-peer injection, stale and out-of-order messages, Hub epoch rollover, wrong-session commands, game termination, and local-state reconciliation.

### Changed

- Visitors now accept authoritative poll and game traffic only from the active Hub connection.
- The Hub derives peer identity from the PeerJS connection instead of trusting caller-supplied IDs, names, colors, or ownership fields.
- Arena visitors reconcile their own predicted position and the complete participant set from Hub snapshots.
- Arena movement and shooting commands are bounded and validated against Hub-owned player and weapon state.
- Pong followers consume ordered challenger snapshots instead of advancing an independent ball simulation.
- Poll aggregation validates allowed answers, removes duplicates, and enforces single-choice semantics.
- The production ES module artifact is now emitted as `dist/reveal-peerjs.es.js`, matching package metadata.

### Fixed

- Prevented non-Hub peers from injecting authoritative state directly into visitors.
- Prevented stale state from an earlier Hub process or game session from overwriting current state.
- Prevented Arena teleport commands, forged weapon statistics, shoot-rate bypasses, and duplicate Hub-local bullet bursts.
- Prevented high-speed Pong balls and Arena projectiles from tunnelling through paddles, players, or zombies.
- Removed departed Arena players and their bullets from the authoritative round state.
- Closed active Pong and Arena sessions when a player, Hub, page, or plugin instance exits.
- Removed the development-server startup race that could serve the example before the plugin bundle existed.
- Replaced deprecated URL parsing and unsafe shell-based child-process invocation in the development server.

### Security

- Bound chat, private-message, profile, poll, Pong, and Arena identities to the active PeerJS connection metadata instead of caller-supplied fields.
- Sanitized user names, colors, and chat payload lengths at the Hub trust boundary.

## [1.0.0] - 2026-06-17

### Added

- Initial Reveal.js collaboration plugin with PeerJS lobby discovery, public and private chat, Hub controls, polls, Pong, Arena, accessibility settings, and Playwright end-to-end tests.
