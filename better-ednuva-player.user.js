// ==UserScript==
// @name         Better EdNuva player
// @namespace    local
// @version      3.2.3
// @description  Keyboard and on-screen controls for the embedded YouTube player on ednuva.com
// @author       a7mad6
// @license      MIT
// @match        https://ednuva.com/*
// @run-at       document-start
// @grant        none
// @homepageURL  https://github.com/a7mad6/Better-EdNuva-player
// @supportURL   https://github.com/a7mad6/Better-EdNuva-player/issues
// @downloadURL  https://raw.githubusercontent.com/a7mad6/Better-EdNuva-player/main/better-ednuva-player.user.js
// @updateURL    https://raw.githubusercontent.com/a7mad6/Better-EdNuva-player/main/better-ednuva-player.user.js
// ==/UserScript==

/*
 * ============================================================================
 * WHAT THIS SCRIPT DOES
 * ============================================================================
 *
 * ednuva.com embeds lectures as a YouTube iframe configured like this:
 *
 *   https://www.youtube-nocookie.com/embed/<VIDEO_ID>?autoplay=0&controls=0
 *       &disablekb=1&enablejsapi=1&fs=0&...
 *
 * The important flags for us are:
 *
 *   controls=0     → the player draws no controls at all
 *   disablekb=1    → YouTube's own keyboard shortcuts are turned off
 *   fs=0           → the player's own fullscreen button is hidden
 *   enablejsapi=1  → the iframe ACCEPTS programmatic commands
 *
 * That last flag is the one that makes this script possible. It tells the
 * YouTube player to listen for JSON `postMessage` commands from the parent
 * page — exactly the same protocol the site's own www-widgetapi.js uses.
 * We speak that protocol directly to add keyboard control and a custom
 * control bar, WITHOUT touching the iframe's DOM (which we can't, because
 * it's cross-origin).
 *
 * The second problem the script solves is the "focus trap". When you click
 * a cross-origin iframe, the browser gives it keyboard focus, and after that
 * your keydown events go INTO the iframe and never reach the parent page.
 * We fix that by (a) laying a transparent <div> over the iframe so clicks
 * never hit the iframe in the first place, and (b) calling iframe.blur()
 * defensively if it ever does get focus.
 *
 * The script is entirely self-contained:
 *   - No network requests.
 *   - No third-party libraries.
 *   - No GM_* privileged APIs (hence "@grant none").
 *   - It only talks to the iframe using the protocol the site already uses.
 * ============================================================================
 */

(function () {
  'use strict';

  /*
   * ==========================================================================
   * CONFIGURATION
   * ==========================================================================
   * All the "magic numbers" are here so they can be tweaked without digging
   * through the rest of the code.
   */

  // How many seconds a single tap of a skip key jumps.
  const SEEK_SMALL = 5;        // tap ← / →
  const SEEK_LARGE = 10;       // tap J / L
  const SEEK_HUGE  = 30;       // tap Shift + ← / →

  // Volume step per ↑ / ↓ press, in percent (YouTube's volume is 0–100).
  const VOLUME_STEP = 5;

  // Hold-to-accumulate timing. When a seek key is held:
  //   - we wait REPEAT_DELAY ms before starting to accumulate further
  //   - then every REPEAT_INTERVAL ms we add the base step × a multiplier
  //   - the multiplier grows by ACCEL_PER_SEC each second the key is held
  // This makes short taps precise and long holds fast, without the user
  // having to hammer the key.
  const REPEAT_DELAY = 350;
  const REPEAT_INTERVAL = 100;
  const ACCEL_PER_SEC = 1;

  // How long the control bar stays visible after the mouse stops moving.
  const HIDE_DELAY = 2000;

  // How long the centered skip indicator remains visible after a seek key
  // is released, before it fades out.
  const SKIP_FADE_MS = 400;

    // Playback speed control. The button and [ / ] keys cycle through these.
  // Order matters — [ steps towards the start of the list, ] towards the end.
  // 1 is included explicitly so "reset" always has a target.
  const PLAYBACK_RATES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];

  // Where to persist the chosen rate. Using a single key means the rate
  // survives navigation between lectures and page reloads, but is not
  // synced anywhere else.
  const RATE_STORAGE_KEY = 'better-ednuva-rate';

  // Easter egg trigger word and how long the rainbow effect lasts.
  const EASTER_WORD = 'awesome';
  const RAINBOW_DURATION = 6000;

  /*
   * ==========================================================================
   * STATE
   * ==========================================================================
   * Everything the script needs to remember between events. Grouped by area.
   */

  // ---- iframe / player references ----

  // The <iframe> element hosting the YouTube player. Discovered by `attach()`.
  let iframe = null;

  // The origin of the iframe's src, e.g. "https://www.youtube-nocookie.com".
  // Required by postMessage (the target must be a specific origin or "*").
  // Using the specific origin is safer than "*" — it means if the iframe's
  // content window were ever navigated elsewhere, our messages wouldn't
  // leak to that other page.
  let iframeOrigin = '*';

  // The iframe's `src` at the time we last attached. Used to detect when
  // the page swaps the video (SPA navigation, next lecture, etc.) so we
  // can re-run the attach logic.
  let lastIframeSrc = '';

  // The YT.Player object, if we can get hold of it. The site creates one
  // internally; `window.YT.get(<iframe-id>)` returns it. When available,
  // it's a more reliable source of currentTime / duration / state than
  // parsing postMessage packets, so we prefer it. It may be null early on.
  let ytPlayer = null;

  // The element that immediately wraps the iframe. We inject our UI
  // (control bar, skip indicator) inside this element so they position
  // relative to the player. Set in createUI().
  let currentParent = null;

  // ---- DOM references for our own UI ----
  // Short names because these show up in stack traces if anything ever
  // throws — short names keep any leaked trace unremarkable.
  let vOv = null;      // transparent click-capture overlay over the iframe
  let vBar = null;     // bottom control bar
  let vFill = null;    // red fill inside the progress bar
  let vWrap = null;    // progress bar background (click target)
  let vTime = null;    // "12:34 / 4:12:00" time label
  let vPlay = null;    // play/pause button
  let vRate = null;    // playback speed button
  let vRateMenu = null;   // the open speed menu, or null

  // ---- Playback truth ----
  // The player reports its state periodically; between reports we
  // extrapolate forward using wall-clock time so the progress bar moves
  // smoothly (instead of jumping every 250 ms).
  let baseTime = 0;        // last known currentTime, in seconds
  let baseTimestamp = 0;   // Date.now() at the moment that time was recorded
  let playing = false;     // true when the video is actively advancing
  let playerState = -1;    // raw YT state: -1 unstarted, 0 ended, 1 playing,
                           // 2 paused, 3 buffering, 5 queued
  let duration = 0;        // total video length in seconds (0 until known)
  let volume = 100;        // current volume 0–100
  let muted = false;       // mute flag
    // Playback rate (1 = normal). Read from localStorage at startup in case
  // the user set it on a previous visit; applied to the player whenever
  // an iframe is attached.
  let playbackRate = (() => {
    const stored = parseFloat(localStorage.getItem(RATE_STORAGE_KEY));
    return isFinite(stored) && stored > 0 ? stored : 1;
  })();

  // ---- Skip indicator ----
  // The large centered pill that shows how much a held key will skip.
  let vSkip = null;
  let vSkipTimer = null;   // timer that fades the pill after release

  // ---- Hold-to-accumulate state ----
  // While a seek key is held, we track:
  //   holdKey          which physical key is down
  //   holdDir          -1 for backwards, +1 for forwards
  //   holdBaseStep     the per-tap step (SEEK_SMALL/LARGE/HUGE)
  //   holdAccumulated  how much will be applied when the key is released
  //   holdStart        Date.now() at press, used to compute acceleration
  //   holdTimer        setTimeout id for the acceleration-start delay
  //   holdRepeat       setInterval id for the per-tick accumulation
  let holdKey = null, holdDir = 0, holdBaseStep = 0, holdAccumulated = 0;
  let holdTimer = null, holdRepeat = null, holdStart = 0;

  // ---- Bar auto-hide ----
  let hideTimer = null;    // setTimeout id for the hide-after-idle timer
  let barHovered = false;  // true while the mouse is over the bar itself

  // ---- Easter egg ----
  let typedBuffer = '';    // letters typed so far, matched against EASTER_WORD
  let rbTimeout = null;    // timer that removes the rainbow class
  let rbStyle = null;      // the injected <style> element (created lazily)

  /*
   * ==========================================================================
   * SMALL HELPERS
   * ==========================================================================
   */

  /**
   * Format a number of seconds as a clock string.
   *   83    → "1:23"
   *   3723  → "1:02:03"
   * Negative input is treated as its absolute value (the caller adds the
   * sign) — this keeps the formatter usable for both the time display and
   * the skip indicator.
   */
  const fmtClock = (s) => {
    s = Math.floor(Math.abs(s || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    return h > 0
      ? `${h}:${String(m).padStart(2,'0')}:${String(sec).padStart(2,'0')}`
      : `${m}:${String(sec).padStart(2,'0')}`;
  };

  /**
   * Format a skip amount with a leading + or −. Used by the center pill.
   *   (83,  -1) → "−1:23"
   *   (3723, +1) → "+1:02:03"
   */
  const fmtSkip = (s, dir) => (dir < 0 ? '−' : '+') + fmtClock(s);

  /**
   * Is the video actively advancing right now?
   * State 1 = playing, state 3 = buffering. Both count as "playing" for
   * our purposes — during buffering the player is not paused, and the
   * progress bar should keep advancing (or at least not snap backwards).
   */
  const isPlaying = () => playerState === 1 || playerState === 3;

  /**
   * What time is the video at "right now"?
   * If paused, just return the last known time.
   * If playing, return last-known time + elapsed wall-clock since we
   * recorded it. The player updates us roughly every 250 ms, so this
   * extrapolation is at most 250 ms behind reality — smooth enough for
   * a 6-pixel progress bar.
   */
  const estimatedTime = () => {
    if (!playing) return baseTime;
    return baseTime + (Date.now() - baseTimestamp) / 1000;
  };

  /**
   * Record a fresh reading of the player's state. Called from two places:
   * the postMessage listener and the YT.get() poller. This is the single
   * function that updates baseTime/baseTimestamp/playerState, so we only
   * have to get the synchronization right in one place.
   */
  function updateTruth(t, state) {
    if (typeof t === 'number' && isFinite(t) && t >= 0) {
      baseTime = t;
      baseTimestamp = Date.now();
    }
    if (typeof state === 'number') {
      playerState = state;
      playing = (state === 1);
    }
  }

  /*
   * ==========================================================================
   * PLAYER COMMANDS
   * ==========================================================================
   * These functions send commands TO the YouTube iframe. They use the same
   * JSON-over-postMessage protocol that the site's own www-widgetapi.js
   * uses. From the iframe's point of view, our messages are indistinguishable
   * from the site's own messages — same shape, same channel.
   *
   * The protocol:
   *   Parent → iframe: { event: "command", func: "<name>", args: [...],
   *                      channel: "widget" }
   *   Parent → iframe: { event: "listening", id: <n>, channel: "widget" }
   *     (asks the iframe to start sending periodic infoDelivery packets)
   *
   * The iframe → parent direction sends `infoDelivery` packets with the
   * player state, which we handle in the message listener further down.
   */

  /**
   * Send a command to the YouTube iframe.
   * `func` is a YouTube IFrame API method name (playVideo, pauseVideo,
   * seekTo, mute, unMute, setVolume, ...). `args` is the argument array
   * for that method.
   */
  function cmd(func, args = []) {
    if (!iframe?.contentWindow) return;
    try {
      iframe.contentWindow.postMessage(
        JSON.stringify({ event: 'command', func, args, channel: 'widget' }),
        iframeOrigin
      );
    } catch (e) {
      // postMessage throws if the origin is malformed; swallow and move on.
    }
  }

  /**
   * Ask the iframe to start sending infoDelivery packets. Without this,
   * the iframe never reports its current time to us, and the progress
   * bar would have nothing to draw. Sent multiple times during attach
   * because the player may not be ready to receive it on the first try.
   */
  function listen() {
    if (!iframe?.contentWindow) return;
    try {
      iframe.contentWindow.postMessage(
        JSON.stringify({ event: 'listening', id: 1, channel: 'widget' }),
        iframeOrigin
      );
    } catch (e) {}
  }

  /**
   * Play / pause wrappers.
   * We prefer the YT.Player object (if we have it) over raw postMessage
   * because YT.Player internally queues commands until the player is ready,
   * whereas a raw postMessage sent too early is silently dropped. When
   * ytPlayer is null (early in the page life, or if YT.get() failed) we fall
   * back to postMessage — in practice this only matters for the very first
   * press after page load.
   */
  function play() {
    if (ytPlayer && ytPlayer.playVideo) ytPlayer.playVideo(); else cmd('playVideo');
  }
  function pause() {
    if (ytPlayer && ytPlayer.pauseVideo) ytPlayer.pauseVideo(); else cmd('pauseVideo');
  }
  function togglePlay() { isPlaying() ? pause() : play(); }

  /**
   * Seek to an absolute time, clamped to [0, duration].
   *
   * We clamp manually because YouTube's seekTo with out-of-range values
   * behaves inconsistently across versions (sometimes clamps, sometimes
   * does nothing). Clamping here gives predictable behavior.
   *
   * We also update baseTime/baseTimestamp immediately rather than waiting
   * for the next infoDelivery packet — otherwise the progress bar would
   * snap back to the old position for ~250 ms after a seek, which looks
   * broken.
   */
  function seekTo(t) {
    const max = duration > 0 ? duration : 1e9;
    t = Math.max(0, Math.min(max, t));
    if (ytPlayer && ytPlayer.seekTo) ytPlayer.seekTo(t, true); else cmd('seekTo', [t, true]);
    baseTime = t;
    baseTimestamp = Date.now();
  }

  /** Seek by a relative amount from wherever the video is estimated to be. */
  function seekBy(delta) { seekTo(estimatedTime() + delta); }
    /*
   * ==========================================================================
   * PLAYBACK SPEED
   * ==========================================================================
   * The YouTube player exposes setPlaybackRate() via the IFrame API. We call
   * it through YT.Player when available (queues until ready) and fall back
   * to the postMessage command otherwise.
   *
   * The chosen rate is stored in localStorage so it survives navigation
   * between lectures on the same site. It is NOT synced across devices or
   * to any server — it lives only in this browser.
   */

  /** Format a rate for display: 1 → "1×", 1.5 → "1.5×", 0.75 → "0.75×". */
  const fmtRate = (r) => (Number.isInteger(r) ? `${r}×` : `${r}×`);

  /** Apply a rate to the player and update local state + storage. */
  function setRate(rate) {
    // Clamp to the known list so a corrupted storage value can't set
    // something absurd like 100× (the player would reject it anyway,
    // but we don't want the label to lie).
    if (!PLAYBACK_RATES.includes(rate)) rate = 1;
    playbackRate = rate;
    try { localStorage.setItem(RATE_STORAGE_KEY, String(rate)); } catch {}

    if (ytPlayer && ytPlayer.setPlaybackRate) {
      ytPlayer.setPlaybackRate(rate);
    } else {
      cmd('setPlaybackRate', [rate]);
    }

    if (vRate) vRate.textContent = fmtRate(rate);
    // A quick visual pulse so the user gets feedback even when the button
    // is already at the target rate.
    if (vRate) {
      vRate.style.color = '#7ddeff';
      setTimeout(() => { if (vRate) vRate.style.color = ''; }, 400);
    }
  }

  /**
   * Step to the next (dir=+1) or previous (dir=-1) rate in the list.
   * If the current rate isn't in the list (shouldn't happen, but be safe),
   * snap to 1× first.
   */
  function cycleRate(dir) {
    let idx = PLAYBACK_RATES.indexOf(playbackRate);
    if (idx === -1) idx = PLAYBACK_RATES.indexOf(1);
    idx = Math.max(0, Math.min(PLAYBACK_RATES.length - 1, idx + dir));
    setRate(PLAYBACK_RATES[idx]);
  }

  /*
   * ==========================================================================
   * MESSAGE LISTENER (iframe → parent)
   * ==========================================================================
   * The YouTube iframe emits `infoDelivery` packets with the current player
   * state. We use these to keep our local copy of currentTime/duration/etc.
   * in sync.
   *
   * The first thing we check is `e.source === iframe.contentWindow` — this
   * makes sure we only trust messages from OUR iframe, not from any other
   * window on the page (e.g. an ad, a third-party widget). Without this
   * check, any script on the page could send us fake state.
   */
  window.addEventListener('message', (e) => {
    if (!iframe || e.source !== iframe.contentWindow) return;

    // The payload is normally a JSON string, but be tolerant of already-
    // parsed objects in case a future player version changes that.
    let d;
    try { d = typeof e.data === 'string' ? JSON.parse(e.data) : e.data; } catch { return; }
    if (!d) return;

    if (d.event === 'infoDelivery' || d.event === 'initialDelivery') {
      const i = d.info || {};
      if (typeof i.duration === 'number' && i.duration > 0) duration = i.duration;
      if (typeof i.volume === 'number') volume = i.volume;
      if (typeof i.muted === 'boolean') muted = i.muted;
      updateTruth(i.currentTime, i.playerState);
    }
  });

  /*
   * ==========================================================================
   * YT.PLAYER POLLING
   * ==========================================================================
   * If we managed to grab the site's own YT.Player object (see tryYt()),
   * polling its getters every 250 ms is more reliable than parsing
   * infoDelivery packets, which are not guaranteed to arrive at a fixed
   * rate (and stop entirely if the player is idle).
   *
   * Polling is cheap — four getter calls on a JS object — and it means the
   * progress bar keeps ticking even if the infoDelivery stream stalls.
   */
  setInterval(() => {
    if (!ytPlayer) return;
    try {
      const t = ytPlayer.getCurrentTime ? ytPlayer.getCurrentTime() : undefined;
      const s = ytPlayer.getPlayerState ? ytPlayer.getPlayerState() : undefined;
      updateTruth(t, s);
      const d = ytPlayer.getDuration ? ytPlayer.getDuration() : undefined;
      if (typeof d === 'number' && d > 0) duration = d;
      const v = ytPlayer.getVolume ? ytPlayer.getVolume() : undefined;
      if (typeof v === 'number') volume = v;
      if (ytPlayer.isMuted) muted = !!ytPlayer.isMuted();
      const r = ytPlayer.getPlaybackRate ? ytPlayer.getPlaybackRate() : undefined;
      if (typeof r === 'number' && r > 0 && r !== playbackRate) {
        playbackRate = r;
        if (vRate) vRate.textContent = fmtRate(r);
      }
    } catch (e) {
      // getters can throw if the player is being torn down (navigation)
    }
  }, 250);

  /*
   * ==========================================================================
   * PROGRESS RENDERING
   * ==========================================================================
   * Runs on every animation frame (~60 fps). Updates:
   *   - the red fill width, based on estimatedTime()/duration
   *   - the time label text
   *   - the play/pause button glyph
   *
   * Using requestAnimationFrame instead of setInterval means the bar
   * moves in sync with the browser's paint cycle, which looks smoother
   * than an interval-based update and pauses automatically when the tab
   * is in the background (no wasted CPU).
   */
  function tickProgress() {
    if (vFill && duration > 0) {
      const t = estimatedTime();
      vFill.style.width = Math.max(0, Math.min(100, (t / duration) * 100)) + '%';
    }
    if (vTime) vTime.textContent = `${fmtClock(estimatedTime())} / ${fmtClock(duration)}`;
    if (vPlay) vPlay.textContent = isPlaying() ? '⏸' : '▶';
    requestAnimationFrame(tickProgress);
  }

  /*
   * ==========================================================================
   * SKIP INDICATOR
   * ==========================================================================
   * The large centered pill that appears while a seek key is held, showing
   * the accumulated amount that will be applied on release.
   *
   * It's created lazily (only the first time a seek key is pressed) so that
   * pages with no video interaction never pay for the element.
   */

  function ensureSkip() {
    if (vSkip || !currentParent) return;
    vSkip = document.createElement('div');
    // Absolute positioning inside the player's parent, dead-center.
    // clamp() scales the font with the viewport so it's readable on
    // both small and large players.
    vSkip.style.cssText = `
      position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);
      z-index:3;pointer-events:none;
      color:#fff;font:700 clamp(28px,5vw,48px)/1 system-ui,sans-serif;
      font-variant-numeric:tabular-nums;
      text-shadow:0 2px 12px rgba(0,0,0,0.9);
      padding:14px 24px;background:rgba(0,0,0,0.6);border-radius:14px;
      opacity:0;transition:opacity 0.18s ease;
    `;
    currentParent.appendChild(vSkip);
  }

  /** Show the pill with the current accumulated value. */
  function showSkip(seconds, dir) {
    ensureSkip();
    if (!vSkip) return;
    vSkip.textContent = fmtSkip(seconds, dir);
    vSkip.style.opacity = '1';
    clearTimeout(vSkipTimer);
  }

  /** Fade the pill out after a short delay (called on key release). */
  function hideSkipSoon() {
    clearTimeout(vSkipTimer);
    vSkipTimer = setTimeout(() => {
      if (vSkip) vSkip.style.opacity = '0';
    }, SKIP_FADE_MS);
  }

  /*
   * ==========================================================================
   * CONTROL BAR VISIBILITY
   * ==========================================================================
   * The bar (and the mouse cursor) hide after HIDE_DELAY ms of no movement,
   * and reappear on any mouse movement over the player.
   *
   * The "hovered" state matters: if the mouse is sitting over the bar
   * itself, we do NOT want to hide it (the user is probably about to
   * click a button). So hideControls() re-schedules itself instead of
   * hiding when barHovered is true.
   */

  /**
   * Hide or restore the mouse cursor. We hide the cursor via CSS rather
   * than via a browser API because there isn't a portable way to do it.
   * The parent element gets `cursor: none`, which inherits down to the
   * overlay and bar (unless they override it — which we make sure they do).
   */
  function setCursorHidden(hidden) {
    if (!currentParent) return;
    currentParent.style.cursor = hidden ? 'none' : '';
    if (vOv) vOv.style.cursor = hidden ? 'none' : 'default';
    if (vBar) vBar.style.cursor = hidden ? 'none' : 'default';
  }

  /** Show the bar, restore the cursor, reset the hide timer. */
  function showControls() {
    setCursorHidden(false);
    if (!vBar) return;
    if (vOv) { vOv.style.display = 'block'; vOv.style.cursor = 'default'; }
    vBar.style.display = 'flex';
    vBar.style.opacity = '1';
    clearTimeout(hideTimer);
    if (!barHovered) hideTimer = setTimeout(hideControls, HIDE_DELAY);
  }

  /** Hide the bar (and cursor), unless the mouse is currently over the bar. */
  function hideControls() {
    if (!vBar) return;
    if (barHovered) { hideTimer = setTimeout(hideControls, HIDE_DELAY); return; }
    if (vOv) { vOv.style.display = 'none'; vOv.style.cursor = 'default'; }
    vBar.style.opacity = '0';
    // Wait for the opacity transition (200 ms) before display:none-ing it,
    // otherwise the fade-out would be invisible.
    setTimeout(() => {
      if (vBar && !barHovered && vBar.style.opacity === '0') {
        vBar.style.display = 'none';
        setCursorHidden(true);
      }
    }, 250);
  }

  /*
   * ==========================================================================
   * HOLD-TO-ACCUMULATE
   * ==========================================================================
   * The core interaction. Instead of applying each tap as it happens (which
   * makes the video lurch and makes it hard to predict the final position),
   * we accumulate while the key is held and apply the total on release.
   *
   *   Press   → immediately show a pill with the base step (e.g. "+0:05")
   *   350 ms  → start ticking: every 100 ms, add baseStep × multiplier
   *   Release → seek once by the accumulated total
   *
   * The multiplier grows by 1 each second held, so:
   *   0–1 s held → ~1× speed
   *   1–2 s held → ~2× speed
   *   2–3 s held → ~3× speed, etc.
   *
   * This is why holding → for 5 seconds on SEEK_SMALL (5 s) adds up to
   * ~12 minutes — it is not linear.
   */

  function startHold(key, dir, baseStep) {
    stopHold(false);  // clear any existing hold without applying it
    holdKey = key;
    holdDir = dir;
    holdBaseStep = baseStep;
    holdAccumulated = baseStep;
    holdStart = Date.now();
    showSkip(holdAccumulated, dir);
    showControls();

    // Wait a moment before starting to accumulate, so a quick tap is
    // interpreted as a single-step skip, not as "start accumulating".
    holdTimer = setTimeout(() => {
      holdRepeat = setInterval(() => {
        const heldFor = (Date.now() - holdStart) / 1000;
        const mult = 1 + Math.floor(heldFor * ACCEL_PER_SEC);
        holdAccumulated += holdBaseStep * mult;
        showSkip(holdAccumulated, dir);
      }, REPEAT_INTERVAL);
    }, REPEAT_DELAY);
  }

  /**
   * End a hold. If `apply` is true and something has accumulated, seek by
   * the accumulated amount. Either way, clear all hold state and fade the
   * pill out.
   *
   * `apply=false` is used at the start of a new hold (to cancel a previous
   * one without seeking) and on window blur (in case keyup is lost while
   * the window is unfocused).
   */
  function stopHold(apply) {
    if (holdKey && apply && holdAccumulated > 0) {
      seekBy(holdDir * holdAccumulated);
      showControls();
    }
    holdKey = null; holdDir = 0; holdBaseStep = 0; holdAccumulated = 0;
    clearTimeout(holdTimer); clearInterval(holdRepeat);
    holdTimer = holdRepeat = null;
    hideSkipSoon();
  }
    /*
   * ==========================================================================
   * VOLUME HOLD (repeat, no accumulation)
   * ==========================================================================
   * Holding ↑ or ↓ nudges the volume by VOLUME_STEP repeatedly until release.
   * Unlike the seek keys, nothing is accumulated and nothing is deferred —
   * each tick applies one step immediately, so the player's own volume
   * slider (if visible) moves in real time and the user hears the change as
   * they hold. This matches how the OS key-repeat behaves, just at a
   * predictable rate.
   *
   * We use our own timer rather than relying on the browser's key repeat
   * because key repeat rates vary per OS and users can disable it.
   */

  let volKey = null, volDir = 0, volTimer = null, volRepeat = null;

  function applyVolumeStep(dir) {
    const target = Math.max(0, Math.min(100, volume + dir * VOLUME_STEP));
    if (target === volume) return;  // already at limit, don't spam commands
    if (ytPlayer && ytPlayer.setVolume) ytPlayer.setVolume(target);
    else cmd('setVolume', [target]);
    volume = target;
  }

  function startVolumeHold(key, dir) {
    stopVolumeHold();
    volKey = key;
    volDir = dir;
    applyVolumeStep(dir);          // apply one step immediately on press
    showControls();
    // Wait a moment before repeating, so a quick tap is a single step.
    volTimer = setTimeout(() => {
      volRepeat = setInterval(() => applyVolumeStep(dir), REPEAT_INTERVAL);
    }, REPEAT_DELAY);
  }

  function stopVolumeHold() {
    volKey = null;
    volDir = 0;
    clearTimeout(volTimer);
    clearInterval(volRepeat);
    volTimer = volRepeat = null;
  }

  /*
   * ==========================================================================
   * RAINBOW EASTER EGG
   * ==========================================================================
   * Type "awesome" anywhere on the page (not in a text field) to turn the
   * progress bar into an animated rainbow for RAINBOW_DURATION ms. Type it
   * again while it's active to turn it off immediately.
   *
   * The style is injected lazily so it costs nothing until the easter egg
   * is first triggered. Class and keyframe names are deliberately short
   * and generic so they don't stand out in DevTools.
   */

  function ensureRbStyle() {
    if (rbStyle) return;
    rbStyle = document.createElement('style');
    rbStyle.textContent = `
      @keyframes vh {
        0%   { filter: hue-rotate(0deg)   saturate(1.6) brightness(1.15); }
        100% { filter: hue-rotate(360deg) saturate(1.6) brightness(1.15); }
      }
      @keyframes vs {
        0%   { background-position: 0% 50%; }
        100% { background-position: 200% 50%; }
      }
      .v-active {
        background: linear-gradient(90deg,
          #ff0000, #ff8800, #ffff00, #00ff00, #00ffff, #0088ff, #8800ff, #ff00ff, #ff0000) !important;
        background-size: 200% 100% !important;
        animation: vh 2s linear infinite, vs 3s linear infinite !important;
      }
    `;
    document.head.appendChild(rbStyle);
  }

  /** Turn the rainbow on (or reset its timer if already on). */
  function startRb() {
    ensureRbStyle();
    if (!vFill) return;
    vFill.classList.add('v-active');
    clearTimeout(rbTimeout);
    rbTimeout = setTimeout(() => {
      if (vFill) vFill.classList.remove('v-active');
    }, RAINBOW_DURATION);
  }

  /** Turn the rainbow off immediately. */
  function stopRb() {
    clearTimeout(rbTimeout);
    rbTimeout = null;
    if (vFill) vFill.classList.remove('v-active');
  }

  /**
   * Feed a keystroke into the easter-egg buffer.
   *
   * Returns true if the key was consumed (i.e. it was part of a valid
   * prefix of EASTER_WORD), so the caller can skip normal hotkey handling
   * for that keystroke. This is what prevents "m" (the 3rd letter of
   * "awesome") from also triggering the mute hotkey.
   *
   * Lone "m" is NOT a prefix of "awesome", so pressing "m" on its own
   * still mutes — only "m" as the 4th letter of "awesom" is swallowed.
   */
  function handleEgg(key) {
    if (key.length !== 1 || !/[a-z]/i.test(key)) { typedBuffer = ''; return false; }
    const lower = key.toLowerCase();
    const candidate = typedBuffer + lower;

    if (EASTER_WORD.startsWith(candidate)) {
      typedBuffer = candidate;
      if (typedBuffer === EASTER_WORD) {
        typedBuffer = '';
        if (vFill && vFill.classList.contains('v-active')) stopRb();
        else startRb();
      }
      return true;
    }

    // Not a prefix — restart the buffer if this key could start the word.
    typedBuffer = (lower === EASTER_WORD[0]) ? lower : '';
    return typedBuffer !== '';
  }

  /*
   * ==========================================================================
   * KEYBOARD HANDLING
   * ==========================================================================
   */

  /**
   * Should we ignore keyboard input because the user is typing somewhere?
   * This prevents the script from hijacking Space/arrows while the user
   * is typing in ednuva's chat, a search box, or any text input.
   */
  function isTypingTarget(el) {
    if (!el) return false;
    const t = el.tagName;
    return t === 'INPUT' || t === 'TEXTAREA' || t === 'SELECT' || el.isContentEditable;
  }

   /**
   * Main keydown handler. Registered in the CAPTURE phase on window, which
   * means it runs before any listener the site itself may have added in the
   * bubble phase. That's how we win the race against ednuva's own arrow-key
   * handler (which, left alone, would seek ±1 s).
   */
  function onKeyDown(e) {
    // Modifier combos are almost certainly browser/OS shortcuts — ignore.
    if (e.ctrlKey || e.altKey || e.metaKey) return;

    // Don't fight with text inputs.
    if (isTypingTarget(e.target) || isTypingTarget(document.activeElement)) return;

    // No iframe = nothing to control.
    if (!iframe) return;

    const k = e.key;

    // We use this for any key we handle, to stop both the browser default
    // (e.g. Space scrolling the page) and any site listener (e.g. the site's
    // own ±1s arrow handler). stopImmediatePropagation() prevents other
    // listeners on the SAME element from running too.
    const swallow = () => { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation(); };

    // Easter egg gets first claim on letter keystrokes.
    if (!e.repeat && k.length === 1 && /[a-z]/i.test(k)) {
      if (handleEgg(k)) { swallow(); return; }
    } else if (!e.repeat && k.length === 1) {
      handleEgg(k);  // non-letter just clears the buffer
    }

    // ---- Play / pause ----
    // Space is what everyone expects. K matches YouTube's own shortcut.
    if (k === ' ' || k === 'Spacebar' || k === 'k' || k === 'K') {
      swallow();
      if (!e.repeat) { togglePlay(); showControls(); }
      return;
    }

    // ---- Skip with hold-to-accumulate ----
    if (k === 'ArrowLeft' || k === 'ArrowRight' || k === 'j' || k === 'J' || k === 'l' || k === 'L') {
      swallow();
      if (e.repeat) return;  // we manage repeats ourselves, so ignore the OS's
      const dir = (k === 'ArrowLeft' || k === 'j' || k === 'J') ? -1 : 1;
      let step = SEEK_SMALL;
      if (k === 'j' || k === 'J' || k === 'l' || k === 'L') step = SEEK_LARGE;
      else if (e.shiftKey) step = SEEK_HUGE;
      startHold(k, dir, step);
      return;
    }

    // ---- Volume (hold to repeat, no accumulation) ----
    if (k === 'ArrowUp' || k === 'ArrowDown') {
      swallow();
      if (e.repeat) return;  // we manage repeats ourselves
      const dir = k === 'ArrowUp' ? 1 : -1;
      startVolumeHold(k, dir);
      return;
    }

    // ---- Mute ----
    if (k === 'm' || k === 'M') {
      swallow();
      if (e.repeat) return;
      if (muted) {
        if (ytPlayer && ytPlayer.unMute) ytPlayer.unMute(); else cmd('unMute');
        muted = false;
      } else {
        if (ytPlayer && ytPlayer.mute) ytPlayer.mute(); else cmd('mute');
        muted = true;
      }
      showControls();
      return;
    }

    // ---- Fullscreen ----
    // The embed has fs=0, so we can't use the player's own fullscreen. We
    // fullscreen the wrapper element (the iframe's parent) instead, which
    // contains both the video and our control bar.
    if (k === 'f' || k === 'F') {
      swallow();
      if (e.repeat) return;
      const container = iframe.parentElement || iframe;
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      else container.requestFullscreen().catch(() => {});
      return;
    }

    // ---- Playback speed ----
    // [ slows down, ] speeds up, \ resets to 1×.
    if (k === '[' || k === ']') {
      swallow();
      if (e.repeat) return;
      cycleRate(k === ']' ? +1 : -1);
      showControls();
      return;
    }

    if (k === '\\') {
      swallow();
      if (e.repeat) return;
      setRate(1);
      showControls();
      return;
    }
  }

  function closeRateMenu() {
    if (!vRateMenu) return;
    vRateMenu.remove();
    vRateMenu = null;
  }

  function openRateMenu() {
    closeRateMenu();  // in case it was already open
    if (!vRate || !vBar) return;

    // Build the menu.
    const menu = document.createElement('div');
    menu.style.cssText = `
      position:fixed;
      z-index:10;
      display:flex;flex-direction:column;gap:1px;
      padding:4px;
      background:rgba(20,20,20,0.98);
      border:1px solid rgba(255,255,255,0.12);
      border-radius:6px;
      box-shadow:0 6px 20px rgba(0,0,0,0.6);
      font:11px/1 system-ui,sans-serif;
      color:#fff;
      min-width:64px;
      user-select:none;
    `;

    // One row per rate. The current rate is highlighted.
    PLAYBACK_RATES.forEach((rate) => {
      const row = document.createElement('button');
      row.type = 'button';
      row.textContent = fmtRate(rate);
      const active = rate === playbackRate;
      row.style.cssText = `
        all:unset;
        cursor:pointer;
        padding:5px 10px;
        border-radius:4px;
        text-align:right;
        font-family:ui-monospace,monospace;
        ${active ? 'background:rgba(125,222,255,0.18);color:#7ddeff;font-weight:700;' : ''}
      `;
      row.addEventListener('mouseenter', () => {
        if (!active) row.style.background = 'rgba(255,255,255,0.08)';
      });
      row.addEventListener('mouseleave', () => {
        if (!active) row.style.background = '';
      });
      row.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        setRate(rate);
        closeRateMenu();
        showControls();
      });
      menu.appendChild(row);
    });

       // Position the menu relative to the speed button.
    //   1. Prefer above the button (there's usually room above a control
    //      bar that sits at the bottom of the player).
    //   2. Flip below only if there isn't enough room above.
    //   3. Regardless of which side was chosen, clamp the final position
    //      so the whole menu is inside the viewport. This is what prevents
    //      the "half the menu is off-screen" bug when the button is near
    //      the top or bottom edge.
    document.body.appendChild(menu);
    const btnRect = vRate.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const gap = 6;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    // Decide the vertical side.
    const spaceAbove = btnRect.top;
    const spaceBelow = vh - btnRect.bottom;
    let top;
    if (spaceAbove >= menuRect.height + gap) {
      // Enough room above — place above.
      top = btnRect.top - menuRect.height - gap;
    } else if (spaceBelow >= menuRect.height + gap) {
      // Not enough above, but enough below — place below.
      top = btnRect.bottom + gap;
    } else {
      // Neither side fits; pin to whichever side has more space and let
      // the clamp below keep it inside the viewport.
      top = spaceAbove > spaceBelow
        ? btnRect.top - menuRect.height - gap
        : btnRect.bottom + gap;
    }

    // Right-align with the button, then clamp horizontally.
    let left = btnRect.right - menuRect.width;

    // Final clamp — the menu must be fully inside the viewport.
    // 4 px margin so it doesn't touch the very edge.
    top  = Math.max(4, Math.min(top,  vh - menuRect.height - 4));
    left = Math.max(4, Math.min(left, vw - menuRect.width  - 4));

    menu.style.top  = top  + 'px';
    menu.style.left = left + 'px';

    vRateMenu = menu;

    // Dismissal listeners. `setTimeout(..., 0)` so the click that opened
    // the menu doesn't immediately trigger the outside-click handler.
    setTimeout(() => {
      const onDocClick = (e) => {
        if (!vRateMenu) return;
        if (vRateMenu.contains(e.target) || vRate.contains(e.target)) return;
        closeRateMenu();
        document.removeEventListener('mousedown', onDocClick, true);
        document.removeEventListener('keydown', onKeyDownForMenu, true);
      };
      const onKeyDownForMenu = (e) => {
        if (e.key === 'Escape') {
          closeRateMenu();
          document.removeEventListener('mousedown', onDocClick, true);
          document.removeEventListener('keydown', onKeyDownForMenu, true);
        }
      };
          document.addEventListener('mousedown', onDocClick, true);
      document.addEventListener('keydown', onKeyDownForMenu, true);
    }, 0);
  }

  /**
   * Keyup handler — when the seek key that started a hold is released,

  /**
   * Keyup handler — when the seek key that started a hold is released,
   * apply the accumulated skip.
   */
  function onKeyUp(e) {
    if (holdKey && e.key === holdKey) stopHold(true);
    if (volKey && e.key === volKey) stopVolumeHold();
  }

  // Capture-phase registration. The `true` as the third argument is what
  // makes these listeners run before the site's own listeners.
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('keyup', onKeyUp, true);
  window.addEventListener('blur', () => {
  stopHold(false);
  stopVolumeHold();
  });

  /*
   * ==========================================================================
   * UI CONSTRUCTION
   * ==========================================================================
   * Builds the transparent click-capture overlay and the bottom control bar
   * inside the iframe's parent element. Idempotent: calling it again when
   * the UI is already attached to the same parent is a no-op (just ensures
   * the parent is positioned relative).
   */
  function createUI() {
    const parent = iframe.parentElement;
    if (!parent) return;

    // Already attached to this parent? Just make sure it's positioned, done.
    if (vOv && vOv.parentElement === parent && vBar?.parentElement === parent) {
      if (getComputedStyle(parent).position === 'static') parent.style.position = 'relative';
      return;
    }

    // Otherwise tear down any previous UI and rebuild.
    vOv?.remove(); vOv = null;
    vBar?.remove(); vBar = null;
    vSkip?.remove(); vSkip = null;
    closeRateMenu();
    currentParent = null;
    barHovered = false;

    // Our UI is absolutely positioned inside the parent, so the parent
    // must not be `position: static` (the default). Promote it if needed.
    if (getComputedStyle(parent).position === 'static') parent.style.position = 'relative';
    currentParent = parent;

    // ---- Transparent overlay ----
    // Two jobs:
    //   1. Clicks never reach the iframe, so it never steals keyboard focus
    //      (this is the focus-trap fix).
    //   2. Clicks that DO reach us toggle play/pause (a nice side effect).
    // `display: none` initially — it's only made visible when the bar
    // is visible, so an idle player has zero intercepting surface.
    vOv = document.createElement('div');
    vOv.style.cssText = 'position:absolute;inset:0;z-index:1;cursor:default;background:transparent;display:none;';
    vOv.addEventListener('mousedown', (e) => e.preventDefault());
    vOv.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      togglePlay(); showControls();
    });
    parent.appendChild(vOv);

    // ---- Bottom control bar ----
    vBar = document.createElement('div');
    vBar.style.cssText = `
      position:absolute;left:0;right:0;bottom:0;z-index:2;
      display:none;align-items:center;gap:8px;
      padding:6px 10px;
      background:linear-gradient(transparent, rgba(0,0,0,0.75));
      color:#fff;font:12px/1 system-ui,sans-serif;user-select:none;
      opacity:0;transition:opacity 0.2s ease;cursor:default;
    `;

    // Play/pause button.
    vPlay = document.createElement('button');
    vPlay.textContent = '▶';
    vPlay.style.cssText = 'all:unset;cursor:pointer;padding:4px 6px;font-size:14px;line-height:1;';
    vPlay.addEventListener('click', (e) => { e.preventDefault(); togglePlay(); showControls(); });
    vBar.appendChild(vPlay);

    // Helper to create the four skip buttons with identical styling.
    const mk = (label, delta) => {
      const b = document.createElement('button');
      b.textContent = label;
      b.style.cssText = 'all:unset;cursor:pointer;padding:4px 6px;font-size:11px;';
      b.addEventListener('click', (e) => { e.preventDefault(); seekBy(delta); showControls(); });
      return b;
    };
    vBar.appendChild(mk('«30s', -30));
    vBar.appendChild(mk('«10s', -SEEK_LARGE));
    vBar.appendChild(mk('10s»', SEEK_LARGE));
    vBar.appendChild(mk('30s»', 30));

    // Progress bar. The wrapper is the click target; the fill is the
    // red indicator that grows from left to right.
    vWrap = document.createElement('div');
    vWrap.style.cssText = 'flex:1;height:6px;background:rgba(255,255,255,0.25);border-radius:3px;cursor:pointer;position:relative;overflow:hidden;';
    vFill = document.createElement('div');
    vFill.style.cssText = 'position:absolute;left:0;top:0;bottom:0;width:0%;background:#ff3333;';
    vWrap.appendChild(vFill);
    vWrap.addEventListener('click', (e) => {
      if (!duration) return;  // can't seek anywhere until we know the length
      const r = vWrap.getBoundingClientRect();
      const pct = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
      seekTo(pct * duration);
      showControls();
    });
    vBar.appendChild(vWrap);

    // Time label ("12:34 / 4:12:00").
    vTime = document.createElement('span');
    vTime.style.cssText = 'font:11px ui-monospace,monospace;opacity:0.95;min-width:100px;text-align:right;';
    vTime.textContent = '0:00 / 0:00';
    vBar.appendChild(vTime);
    // Playback-speed button. Click to open the rate menu.
    vRate = document.createElement('button');
    vRate.textContent = fmtRate(playbackRate);
    vRate.title = 'Playback speed';
    vRate.style.cssText = 'all:unset;cursor:pointer;padding:4px 6px;font-size:11px;min-width:34px;text-align:center;font-family:ui-monospace,monospace;';
    vRate.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (vRateMenu) closeRateMenu();
      else openRateMenu();
      showControls();
    });
    vBar.appendChild(vRate);

    parent.appendChild(vBar);

    // Mouse-movement tracking. Any movement over the player shows the bar;
    // the timer hides it again after HIDE_DELAY ms of stillness.
    parent.addEventListener('mousemove', showControls);
    parent.addEventListener('mouseenter', showControls);
    parent.addEventListener('mouseleave', () => {
      barHovered = false;
      hideTimer = setTimeout(hideControls, HIDE_DELAY);
    });

    // While the mouse is over the bar itself, cancel the hide timer so it
    // doesn't vanish out from under the user's finger.
    vBar.addEventListener('mouseenter', () => { barHovered = true; clearTimeout(hideTimer); });
    vBar.addEventListener('mouseleave', () => {
      barHovered = false;
      hideTimer = setTimeout(hideControls, HIDE_DELAY);
    });

    // Start in the hidden state (clean player, no cursor).
    setCursorHidden(true);

    // Kick off the progress rendering loop.
    requestAnimationFrame(tickProgress);
  }

  /*
   * ==========================================================================
   * ATTACH / RE-ATTACH
   * ==========================================================================
   */

  /**
   * Grab the site's own YT.Player object, if it exists. The site creates
   * one internally to control the iframe; we can retrieve it with
   * window.YT.get(<id>). We try both the iframe's `id` attribute and the
   * iframe element itself, because some code paths use one and some the
   * other.
   *
   * If this succeeds, we prefer it over raw postMessage for reading state
   * (more reliable) and writing commands (queues until the player is ready).
   * If it fails, we fall back to postMessage and infoDelivery — commands
   * still work, just with slightly worse timing at page load.
   */
  function tryYt() {
    if (!iframe) return;
    if (!window.YT || typeof window.YT.get !== 'function') return;
    try {
      let p = null;
      try { p = window.YT.get(iframe.id); } catch {}
      if (!p) { try { p = window.YT.get(iframe); } catch {} }
      if (p && typeof p.getCurrentTime === 'function') ytPlayer = p;
    } catch (e) {}
  }

  /**
   * Find the YouTube iframe in the page. Matches both youtube.com and
   * youtube-nocookie.com embeds. ednuva uses the nocookie variant, but
   * some embeds on the site use the normal one, so we match both.
   */
  function findIframe() {
    return document.querySelector(
      'iframe[src*="youtube.com/embed"], iframe[src*="youtube-nocookie.com/embed"]'
    );
  }

  /**
   * Attach everything to the current iframe. Called once on load and then
   * re-run on an interval to catch:
   *   - the iframe being added late (SPAs often render it after page load)
   *   - the iframe's src changing (user navigated to the next lecture)
   *   - the iframe element being replaced entirely (some SPA routers do)
   *
   * The early-return at the top makes the periodic call cheap when
   * nothing has changed.
   */
  function attach() {
    const f = findIframe();
    if (!f) return;
    if (f === iframe && f.src === lastIframeSrc) return;  // nothing changed

    iframe = f;
    lastIframeSrc = f.src;

    // Cache the iframe's origin for postMessage. If the URL is somehow
    // unparseable, fall back to "*" (less safe but functional).
    try { iframeOrigin = new URL(f.src).origin; } catch { iframeOrigin = '*'; }

    // Reset all playback state for the new video.
    ytPlayer = null;
    baseTime = 0; baseTimestamp = 0; playing = false; duration = 0;

    // The focus-trap fix, part 2. Even though our overlay prevents most
    // clicks from reaching the iframe, there are still ways it could get
    // focus (keyboard Tab, some programmatic focus). Force-blur it.
    iframe.setAttribute('tabindex', '-1');
    iframe.addEventListener('focus', () => iframe.blur());

    // Tell the iframe to start sending state updates. Sent three times
    // because the player may not have finished initializing on the first
    // try — the messages aren't queued, they're just dropped if unready.
    listen();
    setTimeout(listen, 500);
    setTimeout(listen, 1500);

    // Try to grab the YT.Player object. Same reasoning: may not exist yet
    // on the first call, so retry a couple of times.
    tryYt();
    setTimeout(tryYt, 1000);
    setTimeout(tryYt, 2500);
        // Re-apply the remembered playback rate to the new player. This runs
    // after a short delay so the player is ready to accept the command;
    // applying it immediately would be silently dropped.
    setTimeout(() => setRate(playbackRate), 800);

    // Build (or rebuild) our UI inside the iframe's parent.
    createUI();
  }

  /**
   * Cheap wrapper used by the polling interval and the load event. Waiting
   * for document.body avoids running on pages that are still parsing their
   * <head> (where there's no iframe yet anyway).
   */
  function tick() {
    if (!document.body) return;
    attach();
  }

  /*
   * ==========================================================================
   * BOOTSTRAP
   * ==========================================================================
   * Three entry points, because we can't predict exactly when the DOM will
   * be ready:
   *   1. setInterval: catches late-added iframes and SPA navigations.
   *   2. DOMContentLoaded: runs once as soon as the DOM is parsed.
   *   3. window.load: runs once as soon as all resources (including the
   *      iframe) are loaded.
   * Any combination of these may fire; attach() is idempotent.
   */
  setInterval(tick, 1000);
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', tick, { once: true });
  } else {
    tick();
  }
  window.addEventListener('load', () => setTimeout(tick, 500));
})();
