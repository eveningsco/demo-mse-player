/**
 * LowLatencyMp3Player
 * ===================
 * Plays an Evenings live MP3 stream with an *app-controlled* buffer instead of
 * the browser's, cutting several seconds of listener latency.
 *
 * How a normal player works
 * -------------------------
 * `<audio src="…/s/:channel">` hands buffering to the browser. Browsers keep a
 * conservative 1–3 s cushion, chosen by them and opaque to you, so listeners
 * always sit well behind the live edge.
 *
 * What this does instead
 * ----------------------
 * It `fetch()`-streams the exact same endpoint and appends the bytes into a
 * MediaSource `SourceBuffer`, so the *application* owns the cushion:
 *
 *   - starts playback at `(live edge − targetLatency)`, skipping the server's
 *     joiner burst instead of queueing behind it
 *   - learns the smallest cushion the connection can sustain: it measures the
 *     delivery cadence before playback starts and grows the target if playback
 *     ever starves, so it sits as close to live as the network allows without
 *     stuttering (capped at `maxLatency`)
 *   - nudges `playbackRate` to 1.05 (inaudible) to reel in drift toward target
 *   - hard-reseeks after a big gap (tab sleep, long stall)
 *   - trims played audio so memory stays flat on long listens
 *   - reconnects with backoff if the stream drops
 *   - falls back to a plain `<audio src>` where MSE / MP3-in-MSE is unavailable
 *     (older iOS Safari). iOS 17.1+ works via ManagedMediaSource.
 *
 * No server changes are required — it consumes the public `/s/:channel` MP3
 * endpoint as-is. This is the same core logic proven in a 26-hour soak
 * (1.9 GB streamed, flat memory, auto-reconnected and kept playing).
 *
 * @example
 *   const player = new LowLatencyMp3Player(audioEl, streamUrl, {
 *     targetLatency: 0.5,
 *     onStats: (s) => console.log(s.depth, s.state),
 *   });
 *   await player.start();
 */
export class LowLatencyMp3Player {
  /**
   * @param {HTMLAudioElement} audioEl - the <audio> element to drive
   * @param {string} url - the stream URL, e.g. https://media.evenings.co/s/<channel>
   * @param {object} [options]
   * @param {number} [options.targetLatency=0.5] - starting cushion, in seconds;
   *   grows automatically if the connection can't sustain it
   * @param {number} [options.maxLatency=2] - ceiling for the adaptive cushion
   * @param {(stats: object) => void} [options.onStats] - called ~4x/sec with live stats
   * @param {(state: string) => void} [options.onStateChange] - called on state transitions
   */
  constructor(audioEl, url, options = {}) {
    this.audio = audioEl;
    this.url = url;
    this.targetLatency = options.targetLatency ?? 0.5;
    this.maxLatency = options.maxLatency ?? 2;
    this.onStats = options.onStats ?? (() => {});
    this.onStateChange = options.onStateChange ?? (() => {});

    // idle → connecting → playing → reconnecting → stopped | fallback | error
    this.state = "idle";
    this.mode = "mse"; // "mse" | "native"
    this.abort = null;
    this.mediaSource = null;
    this.sourceBuffer = null;
    this.appendChain = Promise.resolve();
    this.statsTimer = null;
    this.reconnects = 0;
    this.bytesReceived = 0;
    this.playbackStarted = false;
  }

  /** True when this browser can play MP3 through MediaSource Extensions. */
  static mseSupported() {
    const MS = self.ManagedMediaSource || self.MediaSource;
    return Boolean(MS && MS.isTypeSupported && MS.isTypeSupported("audio/mpeg"));
  }

  /** Begin streaming and playing. Resolves once setup is done (not on stop). */
  async start() {
    if (!LowLatencyMp3Player.mseSupported()) {
      // Graceful degradation: behaves exactly like a normal <audio> player.
      this.#setState("fallback");
      this.mode = "native";
      this.audio.src = this.url;
      await this.audio.play().catch(() => {});
      this.#startStatsLoop();
      return;
    }

    this.#setState("connecting");
    const MS = self.ManagedMediaSource || self.MediaSource;
    this.mediaSource = new MS();
    // ManagedMediaSource (iOS 17.1+) requires disabling remote playback.
    this.audio.disableRemotePlayback = true;
    this.audio.src = URL.createObjectURL(this.mediaSource);

    await new Promise((resolve) => {
      this.mediaSource.addEventListener("sourceopen", resolve, { once: true });
    });
    this.sourceBuffer = this.mediaSource.addSourceBuffer("audio/mpeg");
    // Raw MP3 has no container timestamps worth trusting across reconnects;
    // "sequence" mode appends chunks back-to-back on the media timeline.
    this.sourceBuffer.mode = "sequence";

    // Starving mid-play means the cushion was too small for this connection.
    this.audio.addEventListener("waiting", this.#onWaiting);

    this.#startStatsLoop();
    this.#pump();
  }

  /** Stop playback, cancel the network request, and release the element. */
  stop() {
    this.#setState("stopped");
    this.audio.removeEventListener("waiting", this.#onWaiting);
    this.abort?.abort();
    clearInterval(this.statsTimer);
    this.audio.pause();
    this.audio.removeAttribute("src");
    this.audio.load();
  }

  /** Change the target cushion at runtime (seconds). */
  setTargetLatency(seconds) {
    this.targetLatency = Math.max(0.1, Number(seconds) || 0.5);
  }

  // --- internals -----------------------------------------------------------

  #lastBump = 0;

  // Playback caught up to the buffered edge and stalled: grow the cushion.
  // Debounced so one rough patch doesn't ratchet the target to the ceiling.
  #onWaiting = () => {
    if (!this.playbackStarted || this.state !== "playing") return;
    const now = performance.now();
    if (now - this.#lastBump < 3000) return;
    this.#lastBump = now;
    this.targetLatency = Math.min(this.maxLatency, this.targetLatency + 0.3);
  };

  // Read the stream forever, reconnecting with backoff on any failure/EOF.
  async #pump() {
    const backoff = [500, 1000, 2000, 5000];
    for (;;) {
      if (this.state === "stopped") return;
      try {
        this.abort = new AbortController();
        const res = await fetch(this.url, { signal: this.abort.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        this.#setState(this.playbackStarted ? "playing" : "connecting");

        const reader = res.body.getReader();
        let lastChunkAt = 0;
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          // Learn the delivery cadence before playback starts: some paths
          // flush audio in clumps (e.g. once a second), and the cushion must
          // outlast the largest gap or playback will stutter.
          const now = performance.now();
          if (!this.playbackStarted && lastChunkAt) {
            const need = (now - lastChunkAt) / 1000 + 0.3;
            if (need > this.targetLatency) {
              this.targetLatency = Math.min(this.maxLatency, need);
            }
          }
          lastChunkAt = now;
          this.bytesReceived += value.length;
          this.#append(value);
          this.#control();
        }
        throw new Error("stream ended");
      } catch {
        if (this.state === "stopped") return;
        this.#setState("reconnecting");
        const wait = backoff[Math.min(this.reconnects, backoff.length - 1)];
        this.reconnects += 1;
        await new Promise((resolve) => { setTimeout(resolve, wait); });
      }
    }
  }

  // A SourceBuffer accepts one append at a time; chain them and swallow
  // QuotaExceeded (the control loop trims ranges to keep memory bounded).
  #append(chunk) {
    this.appendChain = this.appendChain.then(() => new Promise((resolve) => {
      if (this.state === "stopped" || this.mediaSource.readyState !== "open") { resolve(); return; }
      const sb = this.sourceBuffer;
      const doAppend = () => {
        try {
          sb.appendBuffer(chunk);
        } catch {
          resolve();
          return;
        }
        sb.addEventListener("updateend", resolve, { once: true });
      };
      if (sb.updating) sb.addEventListener("updateend", doAppend, { once: true });
      else doAppend();
    }));
  }

  #bufferedEnd() {
    const b = this.audio.buffered;
    return b.length ? b.end(b.length - 1) : 0;
  }

  // The latency control loop: start at the live edge, then hold the cushion.
  #control() {
    const end = this.#bufferedEnd();

    // Start at the live edge minus the chosen cushion. This is the moment that
    // deletes the browser's multi-second startup hoard. play() may be rejected
    // by autoplay policy; retry each tick and re-seek to the edge on success so
    // a late grant doesn't start seconds behind.
    if (!this.playbackStarted && end >= this.targetLatency + 0.1) {
      this.audio.currentTime = Math.max(0, end - this.targetLatency);
      this.audio.play().then(() => {
        this.playbackStarted = true;
        this.#setState("playing");
      }).catch(() => {});
      return;
    }
    if (!this.playbackStarted) return;

    const depth = end - this.audio.currentTime;

    // Way behind (tab slept, long stall): jump instead of crawling back.
    if (depth > this.targetLatency + 3) {
      this.audio.currentTime = end - this.targetLatency;
      this.audio.playbackRate = 1.0;
      return;
    }
    // Mild drift: 5% fast is inaudible and reels in ~50 ms/second.
    this.audio.playbackRate = depth > this.targetLatency + 0.35 ? 1.05 : 1.0;

    // Keep memory flat: drop audio older than ~10 s behind the playhead.
    const sb = this.sourceBuffer;
    if (sb && !sb.updating && this.audio.currentTime > 20) {
      const start = this.audio.buffered.length ? this.audio.buffered.start(0) : 0;
      if (start < this.audio.currentTime - 15) {
        try { sb.remove(start, this.audio.currentTime - 10); } catch { /* mid-append; next tick */ }
      }
    }
  }

  #startStatsLoop() {
    this.statsTimer = setInterval(() => {
      if (this.mode === "mse") this.#control();
      const end = this.#bufferedEnd();
      this.onStats({
        state: this.state,
        mode: this.mode,
        bufferedEnd: end,
        currentTime: this.audio.currentTime,
        depth: Math.max(0, end - this.audio.currentTime),
        playbackRate: this.audio.playbackRate,
        bytesReceived: this.bytesReceived,
        reconnects: this.reconnects,
      });
    }, 250);
  }

  #setState(state) {
    if (this.state === "stopped" && state !== "stopped") return;
    this.state = state;
    this.onStateChange(state);
  }
}
