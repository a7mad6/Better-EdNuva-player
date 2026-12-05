// ==UserScript==
// @name         Better EdNuva player
// @namespace    local
// @version      3.2.11
// @description  Keyboard and on-screen controls for the embedded YouTube player on ednuva.com
// @author       a7mad6
// @license      MIT
// @match        https://ednuva.com/*
// @run-at       document-start
// @grant        none
// @icon         https://raw.githubusercontent.com/a7mad6/Better-EdNuva-player/main/Black%20Keycap%20with%20Red%20Right%20Arrowicon.png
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

  // ---- Volume indicator ----
  let vVol = null;         // the volume overlay element
  let vVolTimer = null;    // timer to fade it out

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

  // ---- Volume hold state ----
  let volKey = null, volDir = 0, volTimer = null, volRepeat = null;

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
   * Format a rate for display: 1 → "1×", 1.5 → "1.5×", 0.75 → "0.75×".
   */
  const fmtRate = (r) => (Number.isInteger(r) ? `${r}×` : `${r}×`);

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
    } catch (e) {}
  }

  /**
   * Ask the iframe to start sending infoDelivery packets.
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
   */

  /** Apply a rate to the player and update local state + storage. */
  function setRate(rate) {
    if (!PLAYBACK_RATES.includes(rate)) rate = 1;
    playbackRate = rate;
    try { localStorage.setItem(RATE_STORAGE_KEY, String(rate)); } catch {}

    if (ytPlayer && ytPlayer.setPlaybackRate) {
      ytPlayer.setPlaybackRate(rate);
    } else {
      cmd('setPlaybackRate', [rate]);
    }

    if (vRate) vRate.textContent = fmtRate(rate);
    if (vRate) {
      vRate.style.color = '#7ddeff';
      setTimeout(() => { if (vRate) vRate.style.color = ''; }, 400);
    }
  }

  /**
   * Step to the next (dir=+1) or previous (dir=-1) rate in the list.
   */
  function cycleRate(dir) {
    let idx = PLAYBACK_RATES.indexOf(playbackRate);
    if (idx === -1) idx = PLAYBACK_RATES.indexOf(1);
    idx = Math.max(0, Math.min(PLAYBACK_RATES.length - 1, idx + dir));
    setRate(PLAYBACK_RATES[idx]);
  }

  /*
   * ==========================================================================
   * SPEED MENU
   * ==========================================================================
   */

  function closeRateMenu() {
    if (!vRateMenu) return;
    vRateMenu.remove();
    vRateMenu = null;
  }

  function openRateMenu() {
    closeRateMenu();
    if (!vRate || !vBar) return;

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

    document.body.appendChild(menu);
    const btnRect = vRate.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const gap = 6;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    
    let top, left;

    // If the button is in the bottom 25% of the screen, pop the menu up
    // in the middle-right of the screen to avoid OS taskbar clipping.
    if (btnRect.top > vh * 0.75) {
      top = vh / 2 - menuRect.height / 2;
      left = vw - menuRect.width - 20;
    } else {
      const spaceAbove = btnRect.top;
      const spaceBelow = vh - btnRect.bottom;
      
      if (spaceAbove >= menuRect.height + gap) {
        top = btnRect.top - menuRect.height - gap;
      } else if (spaceBelow >= menuRect.height + gap) {
        top = btnRect.bottom + gap;
      } else {
        top = spaceAbove > spaceBelow
          ? btnRect.top - menuRect.height - gap
          : btnRect.bottom + gap;
      }
      left = btnRect.right - menuRect.width;
    }

    top  = Math.max(10, Math.min(top,  vh - menuRect.height - 10));
    left = Math.max(10, Math.min(left, vw - menuRect.width  - 10));

    menu.style.top  = top  + 'px';
    menu.style.left = left + 'px';

    vRateMenu = menu;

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

  /*
   * ==========================================================================
   * MESSAGE LISTENER (iframe → parent)
   * ==========================================================================
   */
  window.addEventListener('message', (e) => {
    if (!iframe || e.source !== iframe.contentWindow) return;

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
    } catch (e) {}
  }, 250);

  /*
   * ==========================================================================
   * PROGRESS RENDERING
   * ==========================================================================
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
   */
  function ensureSkip() {
    if (vSkip || !currentParent) return;
    vSkip = document.createElement('div');
    vSkip.style.cssText = `
      position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);
      z-index:3;pointer-events:none;
      color:#fff;
      font-weight: 700;
      font-family: system-ui, sans-serif;
      font-variant-numeric:tabular-nums;
      text-shadow:0 2px 12px rgba(0,0,0,0.9);
      background:rgba(0,0,0,0.6);border-radius:14px;
      opacity:0;transition:opacity 0.18s ease;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 12px 24px;
      white-space: nowrap; /* Prevents text from wrapping */
    `;
    currentParent.appendChild(vSkip);
  }

  function showSkip(seconds, dir, customText) {
    ensureSkip();
    if (!vSkip) return;
    vSkip.textContent = customText || fmtSkip(seconds, dir);
    vSkip.style.opacity = '1';
    
    if (customText) {
      // Volume: 10% smaller than the skip font
      vSkip.style.fontSize = 'clamp(18px, 3vw, 32px)';
    } else {
      // Skip: 15% smaller than the original 48px max size
      vSkip.style.fontSize = 'clamp(24px, 4.25vw, 41px)';
    }
    
    clearTimeout(vSkipTimer);
  }
  
  function hideSkipSoon() {
    clearTimeout(vSkipTimer);
    vSkipTimer = setTimeout(() => {
      if (vSkip) vSkip.style.opacity = '0';
    }, SKIP_FADE_MS);
  }

  /*
   * ==========================================================================
   * VOLUME INDICATOR
   * ==========================================================================
   */
  function ensureVol() {
    if (vVol || !currentParent) return;
    vVol = document.createElement('div');
    vVol.style.cssText = `
      position:absolute;top:15%;left:50%;transform:translate(-50%,0);
      z-index:3;pointer-events:none;
      color:#fff;font:700 clamp(24px,4vw,36px)/1 system-ui,sans-serif;
      font-variant-numeric:tabular-nums;
      text-shadow:0 2px 12px rgba(0,0,0,0.9);
      padding:12px 24px;background:rgba(0,0,0,0.6);border-radius:12px;
      opacity:0;transition:opacity 0.18s ease;
      display:flex;align-items:center;gap:10px;
    `;
    currentParent.appendChild(vVol);
  }

  function showVolume(val) {
    ensureVol();
    if (!vVol) return;
    vVol.textContent = `${val === 0 ? '🔇' : '🔊'} ${val}%`;
    vVol.style.opacity = '1';
    clearTimeout(vVolTimer);
  }

  function hideVolumeSoon() {
    clearTimeout(vVolTimer);
    vVolTimer = setTimeout(() => {
      if (vVol) vVol.style.opacity = '0';
    }, 1000);
  }

  /*
   * ==========================================================================
   * CONTROL BAR VISIBILITY
   * ==========================================================================
   */
  function setCursorHidden(hidden) {
    if (!currentParent) return;
    currentParent.style.cursor = hidden ? 'none' : '';
    if (vOv) vOv.style.cursor = hidden ? 'none' : 'default';
    if (vBar) vBar.style.cursor = hidden ? 'none' : 'default';
  }

  function showControls() {
    setCursorHidden(false);
    if (!vBar) return;
    if (vOv) { vOv.style.display = 'block'; vOv.style.cursor = 'default'; }
    vBar.style.display = 'flex';
    vBar.style.opacity = '1';
    clearTimeout(hideTimer);
    if (!barHovered) hideTimer = setTimeout(hideControls, HIDE_DELAY);
  }

  function hideControls() {
    if (!vBar) return;
    if (barHovered) { hideTimer = setTimeout(hideControls, HIDE_DELAY); return; }
    if (vOv) { vOv.style.display = 'none'; vOv.style.cursor = 'default'; }
    vBar.style.opacity = '0';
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
   */
  function startHold(key, dir, baseStep) {
    stopHold(false);
    holdKey = key;
    holdDir = dir;
    holdBaseStep = baseStep;
    holdAccumulated = baseStep;
    holdStart = Date.now();
    showSkip(holdAccumulated, dir);
    showControls();

    holdTimer = setTimeout(() => {
      holdRepeat = setInterval(() => {
        const heldFor = (Date.now() - holdStart) / 1000;
        const mult = 1 + Math.floor(heldFor * ACCEL_PER_SEC);
        holdAccumulated += holdBaseStep * mult;
        showSkip(holdAccumulated, dir);
      }, REPEAT_INTERVAL);
    }, REPEAT_DELAY);
  }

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
   * VOLUME HOLD
   * ==========================================================================
   */
  function applyVolumeStep(dir) {
    const target = Math.max(0, Math.min(100, volume + dir * VOLUME_STEP));
    
    showVolume(target);

    if (target === volume) return;
    if (ytPlayer && ytPlayer.setVolume) ytPlayer.setVolume(target);
    else cmd('setVolume', [target]);
    volume = target;
  }
  function applyVolumeStep(dir) {
    const target = Math.max(0, Math.min(100, volume + dir * VOLUME_STEP));
    
    // Reuse the skip pill to show the volume
    showSkip(target, 0, `${target === 0 ? '🔇' : '🔊'} ${target}%`);

    if (target === volume) return;
    if (ytPlayer && ytPlayer.setVolume) ytPlayer.setVolume(target);
    else cmd('setVolume', [target]);
    volume = target;
  }

  function startVolumeHold(key, dir) {
    stopVolumeHold();
    clearTimeout(vSkipTimer); // Stop the pill from fading out while holding
    
    volKey = key;
    volDir = dir;
    applyVolumeStep(dir);
    showControls();
    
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
    hideSkipSoon(); // Fade the pill out when volume key is released
  }

  /*
   * ==========================================================================
   * RAINBOW EASTER EGG
   * ==========================================================================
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

  function startRb() {
    ensureRbStyle();
    if (!vFill) return;
    vFill.classList.add('v-active');
    clearTimeout(rbTimeout);
    rbTimeout = setTimeout(() => {
      if (vFill) vFill.classList.remove('v-active');
    }, RAINBOW_DURATION);
  }

  function stopRb() {
    clearTimeout(rbTimeout);
    rbTimeout = null;
    if (vFill) vFill.classList.remove('v-active');
  }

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

    typedBuffer = (lower === EASTER_WORD[0]) ? lower : '';
    return typedBuffer !== '';
  }

  /*
   * ==========================================================================
   * KEYBOARD HANDLING
   * ==========================================================================
   */
  function isTypingTarget(el) {
    if (!el) return false;
    const t = el.tagName;
    return t === 'INPUT' || t === 'TEXTAREA' || t === 'SELECT' || el.isContentEditable;
  }

  function onKeyDown(e) {
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    if (isTypingTarget(e.target) || isTypingTarget(document.activeElement)) return;
    if (!iframe) return;

    const k = e.key;
      const swallow = () => { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation(); };

    // If the user presses Escape, forcefully cancel any ongoing holds.
    // This fixes the bug where the browser swallows the keyup event when 
    // minimizing or exiting fullscreen.
    if (k === 'Escape') {
      stopHold(false);      // Cancel skip without applying it
      stopVolumeHold();     // Cancel volume hold
      return;
    }

    if (!e.repeat && k.length === 1 && /[a-z]/i.test(k)) {
      if (handleEgg(k)) { swallow(); return; }
    } else if (!e.repeat && k.length === 1) {
      handleEgg(k); 
    }

    if (k === ' ' || k === 'Spacebar' || k === 'k' || k === 'K') {
      swallow();
      if (!e.repeat) { togglePlay(); showControls(); }
      return;
    }

    if (k === 'ArrowLeft' || k === 'ArrowRight' || k === 'j' || k === 'J' || k === 'l' || k === 'L') {
      swallow();
      if (e.repeat) return;
      const dir = (k === 'ArrowLeft' || k === 'j' || k === 'J') ? -1 : 1;
      let step = SEEK_SMALL;
      if (k === 'j' || k === 'J' || k === 'l' || k === 'L') step = SEEK_LARGE;
      else if (e.shiftKey) step = SEEK_HUGE;
      startHold(k, dir, step);
      return;
    }

    if (k === 'ArrowUp' || k === 'ArrowDown') {
      swallow();
      if (e.repeat) return;
      const dir = k === 'ArrowUp' ? 1 : -1;
      startVolumeHold(k, dir);
      return;
    }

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
      
      // Show the muted state using the skip overlay
      showSkip(0, 0, muted ? '🔇 0%' : `🔊 ${volume}%`);
      hideSkipSoon();
      
      showControls();
      return;
    }

    if (k === 'f' || k === 'F') {
      swallow();
      if (e.repeat) return;
      const container = iframe.parentElement || iframe;
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      else container.requestFullscreen().catch(() => {});
      return;
    }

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

  function onKeyUp(e) {
    if (holdKey && e.key === holdKey) stopHold(true);
    if (volKey && e.key === volKey) stopVolumeHold();
  }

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
   */
  function createUI() {
    const parent = iframe.parentElement;
    if (!parent) return;

    if (vOv && vOv.parentElement === parent && vBar?.parentElement === parent) {
      if (getComputedStyle(parent).position === 'static') parent.style.position = 'relative';
      return;
    }

    vOv?.remove(); vOv = null;
    vBar?.remove(); vBar = null;
    vSkip?.remove(); vSkip = null;
    vVol?.remove(); vVol = null;
    closeRateMenu();
    currentParent = null;
    barHovered = false;

    if (getComputedStyle(parent).position === 'static') parent.style.position = 'relative';
    currentParent = parent;

    vOv = document.createElement('div');
    vOv.style.cssText = 'position:absolute;inset:0;z-index:1;cursor:default;background:transparent;display:none;';
    vOv.addEventListener('mousedown', (e) => e.preventDefault());
    vOv.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      togglePlay(); showControls();
    });
    parent.appendChild(vOv);

    vBar = document.createElement('div');
    vBar.style.cssText = `
      position:absolute;left:0;right:0;bottom:0;z-index:2;
      display:none;align-items:center;gap:8px;
      padding:6px 10px;
      background:linear-gradient(transparent, rgba(0,0,0,0.75));
      color:#fff;font:12px/1 system-ui,sans-serif;user-select:none;
      opacity:0;transition:opacity 0.2s ease;cursor:default;
    `;

    vPlay = document.createElement('button');
    vPlay.textContent = '▶';
    vPlay.style.cssText = 'all:unset;cursor:pointer;padding:4px 6px;font-size:14px;line-height:1;';
    vPlay.addEventListener('click', (e) => { e.preventDefault(); togglePlay(); showControls(); });
    vBar.appendChild(vPlay);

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

    vWrap = document.createElement('div');
    vWrap.style.cssText = 'flex:1;height:6px;background:rgba(255,255,255,0.25);border-radius:3px;cursor:pointer;position:relative;overflow:hidden;';
    vFill = document.createElement('div');
    vFill.style.cssText = 'position:absolute;left:0;top:0;bottom:0;width:0%;background:#ff3333;';
    vWrap.appendChild(vFill);
    vWrap.addEventListener('click', (e) => {
      if (!duration) return;
      const r = vWrap.getBoundingClientRect();
      const pct = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
      seekTo(pct * duration);
      showControls();
    });
    vBar.appendChild(vWrap);

    vTime = document.createElement('span');
    vTime.style.cssText = 'font:11px ui-monospace,monospace;opacity:0.95;min-width:100px;text-align:right;';
    vTime.textContent = '0:00 / 0:00';
    vBar.appendChild(vTime);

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

    parent.addEventListener('mousemove', showControls);
    parent.addEventListener('mouseenter', showControls);
    parent.addEventListener('mouseleave', () => {
      barHovered = false;
      hideTimer = setTimeout(hideControls, HIDE_DELAY);
    });

    vBar.addEventListener('mouseenter', () => { barHovered = true; clearTimeout(hideTimer); });
    vBar.addEventListener('mouseleave', () => {
      barHovered = false;
      hideTimer = setTimeout(hideControls, HIDE_DELAY);
    });

    setCursorHidden(true);
    requestAnimationFrame(tickProgress);
  }

  /*
   * ==========================================================================
   * ATTACH / RE-ATTACH
   * ==========================================================================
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

  function findIframe() {
    return document.querySelector(
      'iframe[src*="youtube.com/embed"], iframe[src*="youtube-nocookie.com/embed"]'
    );
  }

  function attach() {
    const f = findIframe();
    if (!f) return;
    if (f === iframe && f.src === lastIframeSrc) return;

    iframe = f;
    lastIframeSrc = f.src;

    try { iframeOrigin = new URL(f.src).origin; } catch { iframeOrigin = '*'; }

    ytPlayer = null;
    baseTime = 0; baseTimestamp = 0; playing = false; duration = 0;

    iframe.setAttribute('tabindex', '-1');
    iframe.addEventListener('focus', () => iframe.blur());

    listen();
    setTimeout(listen, 500);
    setTimeout(listen, 1500);

    tryYt();
    setTimeout(tryYt, 1000);
    setTimeout(tryYt, 2500);
    
    setTimeout(() => setRate(playbackRate), 800);

    createUI();
  }

  function tick() {
    if (!document.body) return;
    attach();
  }

  /*
   * ==========================================================================
   * BOOTSTRAP
   * ==========================================================================
   */
  setInterval(tick, 1000);
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', tick, { once: true });
  } else {
    tick();
  }
  window.addEventListener('load', () => setTimeout(tick, 500));
})();
