# RevealPeerJS Docs

This page is the practical companion to the main README, focused on quick setup and demo access.

## Enhanced README

- Main README: [`README.md`](../README.md)

## Usage Instructions

### Download and use locally

Download the ESM bundle into `dist/` from the [project site](https://reveal-peerjs.fkr.dev/dist/reveal-peerjs.es.js) or use [version-specific CI artifacts](https://github.com/fkr-0/reveal-peerjs-plugin/actions/workflows/release-artifacts.yml).

```js
import Reveal from 'reveal.js';
import RevealPeerJS from './dist/reveal-peerjs.es.js';

Reveal.initialize({
  hash: true,
  plugins: [RevealPeerJS]
});
```

### Script include

```html
<script src="https://reveal-peerjs.fkr.dev/dist/reveal-peerjs.js"></script>
<script>
  Reveal.initialize({ plugins: [RevealPeerJS] });
</script>
```

## Example And Showcase

- Local example deck: [`example/index.html`](../example/index.html)
- Run locally:

```bash
pnpm install
pnpm dev-server
```

Then open `http://localhost:8080/example/` in two windows to see lobby, chat, hub controls, and games in action.

## UI and Accessibility 1.4

The 1.4 interface uses a shared design system with 44px primary targets, explicit focus-visible treatment, staged settings, readable identity markers, keyboard-complete menus and dialogs, and safe-area-aware mobile layouts. Reduced motion, forced colors, and enhanced contrast are supported, while `pnpm test:ui-audit` provides a standalone desktop/mobile quality check.

## Arena 1.2

Select one of five Arena characters in Settings, then launch a Hub-authoritative multiplayer round or solo zombie survival session. Arena 1.2 adds weighted healing, armor, weapon, HASTE, AMP, MAGNET, and REGEN pickups; dynamic character stats and collision sizes; effect indicators; and an in-game item legend.

## Arena 1.3

Arena rounds now expose synchronized kills, damage, pickups, and a live event feed. The Hub uses the round seed for all item, zombie, and reward randomness, while shared snapshot helpers keep character statistics and effects consistent across peers. Zombie bites also use the same armor-aware damage pipeline as projectiles.
