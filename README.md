# Evenings · Low-Latency Streaming Demo

A tiny, client-only web app that plays an [Evenings](https://evenings.fm) live
radio stream with **noticeably lower latency** than a normal browser audio
player — with **zero changes to the media server**.

It streams the public `/s/<channel>` MP3 endpoint into a MediaSource buffer that
the *app* controls, instead of letting the browser hold its usual 1–3 seconds.
Open it, press **Listen live**, and watch the "latency behind live" readout.

**▶︎ Live demo:** https://eveningsco.github.io/demo-mse-player/

> Defaults to **The Garage** station. Point it at any Evenings station with a URL
> parameter — see [Point it at your station](#point-it-at-your-station).

---

## Why this exists

When you play a live stream with a normal `<audio src="…">` element, the
**browser** decides how much to buffer. Browsers play it safe and hold a
1–3 second cushion that you can't see or control, so every listener sits that
far behind the live moment.

For talk radio, live shows, call-ins, and anything interactive, those seconds
matter. This demo shows how to reclaim them **entirely on the client** — no new
infrastructure, no protocol change, no re-encoding.

| | Standard `<audio>` player | This low-latency player |
|---|---|---|
| Who controls the buffer | The browser | **Your app** |
| Typical cushion | ~1–3 s, oscillating | **~0.5 s, held on target** |
| Server changes required | — | **None** |
| Fallback | — | Reverts to standard `<audio>` automatically |

Toggle **Compare against a standard player** in the demo to see both running on
the same stream, side by side, with live buffer-depth bars.

---

## Point it at your station

The app reads everything from URL parameters, so you can demo any station
without touching the code:

```
https://eveningsco.github.io/demo-mse-player/?station=<channelId>&name=<label>
```

| Parameter | What it does | Default |
|---|---|---|
| `station` | The channel ID to play (the value in `/s/<channelId>`) | `Kwekx1JG0` (The Garage) |
| `name` | Display name shown in the header | `The Garage` |
| `target` | Target client cushion, in seconds (0.2–2.0) | `0.5` |
| `host` | Media server base URL | `https://media.evenings.co` |
| `autostart` | Start playback on load (subject to browser autoplay rules) | off |

**Example** — a station called "Sunset FM" with an aggressive 0.4 s target:

```
https://eveningsco.github.io/demo-mse-player/?station=AbCdEf123&name=Sunset%20FM&target=0.4
```

> **Where do I find the channel ID?** It's the hashid at the end of a station's
> stream URL — the `<channelId>` in `https://media.evenings.co/s/<channelId>`.

---

## What the readouts mean

- **Latency behind live** — how far your playhead sits behind the newest audio
  received. This is the number the player actively holds near your target.
- **≈ total** — that cushion plus an estimate of the server's own latency
  (~0.27 s in production), i.e. roughly broadcaster → your ear.
- **Mode** — `MSE` (low-latency path) or `native` (automatic fallback).
- **Rate** — current playback rate. It briefly reads `1.05×` (inaudible) while
  the player reels in drift, then settles back to `1.00×`.
- **Received / Reconnects** — bytes pulled and how many times the stream
  auto-recovered.

---

## How it works

The whole player is one dependency-free class in [`player.js`](./player.js).

1. **The app owns the buffer.** Instead of `<audio src=url>`, it `fetch()`-streams
   the MP3 and appends the bytes into a `MediaSource` `SourceBuffer`. Now *you*
   decide the cushion, not the browser.
2. **Start at the live edge.** Playback begins at `bufferedEdge − target`,
   skipping the server's joiner burst rather than queueing behind it. This is the
   step that deletes the browser's multi-second startup hoard.
3. **Hold the target.** If drift creeps up, the player nudges `playbackRate` to
   `1.05×` (inaudible) to gently catch up; after a big gap (tab sleep, long
   stall) it hard-reseeks to the edge.
4. **Stay flat and resilient.** Played audio is trimmed so memory stays flat on
   long listens, and the network read reconnects with backoff if the stream
   drops.
5. **Degrade gracefully.** Where MediaSource (or MP3-in-MSE) isn't available, it
   falls back to a plain `<audio src>` — exactly today's behavior. iOS 17.1+ is
   supported via `ManagedMediaSource`.

This is the same core logic proven in a 26-hour soak test: ~1.9 GB streamed,
memory flat, auto-reconnected, and kept playing.

### Using the player in your own site

```js
import { LowLatencyMp3Player } from "./player.js";

const audio = document.querySelector("audio");
const player = new LowLatencyMp3Player(audio, "https://media.evenings.co/s/<channel>", {
  targetLatency: 0.5,
  onStats: (s) => console.log(`${s.depth.toFixed(2)}s behind · ${s.mode}`),
});

await player.start(); // call from a user gesture so audio can play with sound
// player.setTargetLatency(0.4);
// player.stop();
```

---

## What a station needs for this to work

Nothing to build — just confirm the stream endpoint meets these (Evenings
already does):

- **An MP3 stream** at `/s/<channelId>` (`Content-Type: audio/mpeg`). No
  demuxing or transcoding happens in the browser.
- **CORS enabled.** The page `fetch()`es the stream cross-origin, so the response
  must send `Access-Control-Allow-Origin` (Evenings sends `*`). Without it, the
  low-latency path can't read the bytes and the app falls back to the standard
  player.

---

## Browser support

| Browser | Low-latency (MSE) path |
|---|---|
| Chrome / Edge / Firefox (desktop & Android) | ✅ |
| Safari (macOS) | ✅ |
| iOS Safari 17.1+ | ✅ via `ManagedMediaSource` |
| Older iOS Safari | ↩︎ automatic fallback to standard `<audio>` |

---

## Run it locally

It's fully static — any static file server works. From the repo root:

```sh
# Python
python3 -m http.server 8080

# …or Node
npx serve .

# …or Bun
bunx serve .
```

Then open http://localhost:8080/. (Opening `index.html` directly via `file://`
won't work — ES module imports require it to be served over HTTP.)

---

## Deploying

This repo ships with a GitHub Pages workflow
([`.github/workflows/deploy.yml`](./.github/workflows/deploy.yml)) that publishes
the site on every push to `main`.

**One-time setup:** in the repo's **Settings → Pages**, set **Source** to
**GitHub Actions**. After that, every push to `main` deploys automatically to
`https://<owner>.github.io/demo-mse-player/`.

---

## Files

```
index.html   The demo UI (Tailwind via CDN, no build step)
player.js    LowLatencyMp3Player — the reusable, dependency-free player class
.github/     GitHub Pages deploy workflow
```

---

## Notes & caveats

- **Demo, not a drop-in production player.** Tailwind is loaded from a CDN for
  zero build tooling; a production build would bundle it. The `player.js` class,
  however, is production-shaped and meant to be ported directly.
- **Latency vs. resilience is a dial.** A smaller `target` gets closer to live
  but is more sensitive to network jitter. `0.4–0.6 s` is a good starting range.
- **Autoplay.** Browsers require a user gesture to start audio with sound, which
  is why you press **Listen live**. The live status indicator works without one.
