# Evenings low-latency player

A tiny, client-only web page that plays an [Evenings](https://evenings.fm) live
radio stream **noticeably closer to live** than a normal browser audio player —
with **zero changes to the media server**.

It streams the public `/s/<channel>` MP3 endpoint into a MediaSource buffer that
the *app* controls, instead of letting the browser hold its usual 1–3 seconds.
The page shows one thing while playing: how many seconds behind live you are.

**▶︎ Live:** https://eveningsco.github.io/demo-mse-player/

> Defaults to the **bageled-nyc** station. Point it at any Evenings station with
> a URL parameter — see [Point it at your station](#point-it-at-your-station).

---

## Why this exists

When you play a live stream with a normal `<audio src="…">` element, the
**browser** decides how much to buffer. Browsers play it safe and hold a
1–3 second cushion that you can't see or control, so every listener sits that
far behind the live moment.

For talk radio, live shows, call-ins, and anything interactive, those seconds
matter. This page shows how to reclaim them **entirely on the client** — no new
infrastructure, no protocol change, no re-encoding.

| | Standard `<audio>` player | This player |
|---|---|---|
| Who controls the buffer | The browser | **Your app** |
| Typical distance from live | ~1–3 s, oscillating | **a few hundred ms, held steady** |
| Server changes required | — | **None** |
| Fallback | — | Reverts to standard `<audio>` automatically |

The player starts from a 0.3 s cushion and learns the smallest one the
connection can sustain — it measures how the stream actually arrives and grows
the buffer only as much as needed to avoid stuttering. Effectively: as live as
the network allows.

---

## Point it at your station

Pass a station slug and the page looks up everything else itself — no code
changes, nothing to hardcode:

```
https://eveningsco.github.io/demo-mse-player/?station=<slug>
```

| Parameter | What it does | Default |
|---|---|---|
| `station` | Station **slug** — the name in its `evenings.fm/<slug>` URL | `bageled-nyc` |
| `name` | Override the displayed name (normally taken from the API) | — |
| `api` | Evenings API base URL | `https://api.evenings.co` |

**Example** — the Garage Radio station:

```
https://eveningsco.github.io/demo-mse-player/?station=garage
```

### Where the station details come from

One public, unauthenticated, CORS-enabled endpoint supplies the name, the
channel's stream URL, and live status:

```
GET https://api.evenings.co/v1/streams/<slug>/public
```

```json
{
  "id": "Kwekx1JG0",
  "name": "Car radio w/ sneeks",
  "host": "Garage Radio",
  "streamUrl": "https://media.evenings.co/s/Kwekx1JG0",
  "online": false,
  "listeners": 0
}
```

The page shows `host` (the station) as the heading, falling back to `name` (the
current show) when a station has no host set, and streams whatever `streamUrl`
points at. It re-polls every 5 seconds to track on-air status and listeners.

> Note this endpoint is keyed by **slug**, not channel ID — passing a channel ID
> like `z62jW15qW` returns 404.

---

## How it works

The whole player is one dependency-free class in [`player.js`](./player.js).

1. **The app owns the buffer.** Instead of `<audio src=url>`, it `fetch()`-streams
   the MP3 and appends the bytes into a `MediaSource` `SourceBuffer`. Now *you*
   decide the cushion, not the browser.
2. **Start at the live edge.** Playback begins right behind the newest audio
   received, skipping the server's joiner burst rather than queueing behind it.
   This is the step that deletes the browser's multi-second startup hoard.
3. **Hold position.** If drift creeps up, the player nudges `playbackRate` to
   `1.05×` (inaudible) to gently catch up; after a big gap (tab sleep, long
   stall) it hard-reseeks to the edge.
4. **Adapt to the connection.** It measures the stream's delivery cadence
   before playback starts, and grows the cushion if playback ever starves —
   staying as close to live as the network allows without stuttering.
5. **Stay flat and resilient.** Played audio is trimmed so memory stays flat on
   long listens, and the network read reconnects with backoff if the stream
   drops.
6. **Degrade gracefully.** Where MediaSource (or MP3-in-MSE) isn't available, it
   falls back to a plain `<audio src>` — exactly today's behavior. iOS 17.1+ is
   supported via `ManagedMediaSource`.

This is the same core logic proven in a 26-hour soak test: ~1.9 GB streamed,
memory flat, auto-reconnected, and kept playing.

### Using the player in your own site

```js
import { LowLatencyMp3Player } from "./player.js";

const audio = document.querySelector("audio");
const player = new LowLatencyMp3Player(audio, "https://media.evenings.co/s/<channel>", {
  targetLatency: 0.3, // starting cushion; grows only if the connection needs it
  maxLatency: 2,      // ceiling for the adaptive cushion
  onStats: (s) => console.log(`${s.depth.toFixed(2)}s behind · ${s.mode}`),
});

await player.start(); // call from a user gesture so audio can play with sound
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
index.html   The page — shadcn/ui dark tokens in plain CSS, no build step
player.js    LowLatencyMp3Player — the reusable, dependency-free player class
.github/     GitHub Pages deploy workflow
```

---

## Notes

- **Demo, not a drop-in production player.** The page is intentionally minimal;
  the `player.js` class is the part meant to be ported directly into a real
  player, with the native path kept as fallback.
- **Latency vs. resilience is automatic.** The player starts at a 0.3 s cushion
  and only grows it if the connection actually needs more — so a smooth path
  plays near-instant while a rough one trades a little latency for zero stalls.
- **Autoplay.** Browsers require a user gesture to start audio with sound, which
  is why you press **Listen**. The on-air status works without one.
