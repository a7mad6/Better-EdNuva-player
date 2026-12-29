# Better EdNuva Player
<img width="1600" height="1163" alt="Screenshot 2026-12-04 065132" src="https://github.com/user-attachments/assets/2a917c74-80d4-4f11-8cfd-4755c53d6861" />


A userscript that makes the bluish non-DRM (until now) video player on [ednuva.com](https://ednuva.com) usable from the keyboard and adds clean, YouTube-style controls.

It is made with AI, I didn't review the whole code but it has been made over a lot of days of problem solving and testing. I highly recommend you read this
and maybe even the whole script to understand what you are running and how to use it (and know the easter egg). I told the AI to make comments to the code and it explains
what everything does so you can read it

---

## Table of contents

- [What is this?](#what-is-this)
- [The problem](#the-problem)
- [Features](#features)
- [Installation](#installation)
- [Usage](#usage)
- [Easter egg](#easter-egg)
- [Troubleshooting](#troubleshooting)
- [Uninstalling](#uninstalling)
- [Limitations](#limitations)
- [License](#license)
- [Contact](#contact)

---

## What is this?

**Better EdNuva Player** is a browser **userscript**. A userscript is a small piece of JavaScript that runs on one specific website (in this case, `ednuva.com`) and changes how that site behaves — without the site's own developers having to be involved.

This one fixes and enhances the bluish non-DRM (until now) video player that ednuva uses for lectures and homework videos.

---

## The problem

The video player on ednuva is a YouTube embed. The site configures it like this:

- `controls=0` — no YouTube controls are shown
- `disablekb=1` — YouTube's built-in keyboard shortcuts are turned off
- `fs=0` — the player's own fullscreen button is hidden
- the timeline and mouse are always showing

The result is a player where:

- **Space and the arrow keys do nothing** (actually worse — the site has its own broken arrow handler that skips 1 second per press)
- **Clicking the video steals keyboard focus**, so any shortcuts you write yourself stop working the first time you click
- **Timeline and cursor are always showing**, which is distracting and depressing for long lectures 🥀 

---

## Features
<img width="1600" height="42" alt="Screenshot 2026-12-04 234752" src="https://github.com/user-attachments/assets/0b03a27d-39f3-431e-abc4-1df4f82cdaf5" />


### Keyboard shortcuts

| Key | Action |
|---|---|
| `Space` / `K` | Play / pause |
| `←` / `→` | Skip −5 s / +5 s |
| `Shift` + `←` / `→` | Skip −30 s / +30 s |
| `J` / `L` | Skip −10 s / +10 s |
| `↑` / `↓` | Volume up / down (5% steps per press, repeats while held) |
| `[` / `]` | Playback speed down / up |
| `\` | Reset playback speed to 1× |
| `M` | Mute / unmute |
| `F` | Fullscreen the player |

**Hold any skip key to accumulate.** Hold `→` for 3 seconds, release, and the video jumps forward by about 2 minutes. A centered counter always shows exactly how much will be skipped if you let go *right now*.
<img width="1600" height="1060" alt="image" src="https://github.com/user-attachments/assets/23e6edb1-fd41-431c-a3ff-bb49e1f079e2" />

### On-screen controls

A semi-transparent control bar that fades in when you move the mouse over the video and disappears 2 seconds after you stop moving. It includes:

- ▶ / ⏸ play-pause button
- « 30s · « 10s · 10s » · 30s » skip buttons
- A red progress bar you can click to jump to any point
- A live time display (`12:34 / 4:12:00`)
- A playback-speed button (click = faster, right-click = slower)
- A volume overlay that appears at the top of the video when you change the volume

### Click-to-pause

Click anywhere on the video to play or pause it. The site's default player has no click handler at all because `controls=0` hides everything.

### Auto-hiding cursor

When the controls hide, the mouse cursor hides with them — same as YouTube. Move the mouse again to bring both back.

### Nothing leaves your browser

The script makes **no network requests**. It talks to the YouTube embed using the same `postMessage` protocol the site itself already uses. There is no analytics, no tracking, no external server.

---

## Installation

You need **two things**: a userscript manager (a browser extension), and then the script itself.

### Step 1 — Install a userscript manager

Pick one (all are free):

| Browser | Recommended manager |
|---|---|
| Chrome / Edge / Brave / Opera | [Violentmonkey](https://chromewebstore.google.com/detail/violentmonkey/jinjaccalgkegednnccohejagnlnfdag) |
| Firefox | [Violentmonkey](https://addons.mozilla.org/en-US/firefox/addon/violentmonkey/) |

Install the extension the same way you install any other browser extension.

### Step 2 — Install this script

**Option A — one click**

1. Open the [raw script file](https://raw.githubusercontent.com/a7mad6/Better-EdNuva-player/main/better-ednuva-player.user.js) in a new tab.
2. Your userscript manager should detect it and pop up an **Install** dialog.
3. Click **Install**.

**Option B — manual**

1. Open your userscript manager's dashboard (e.g. click the Violentmonkey icon → **Dashboard**).
2. Click the **+** tab (or **Utilities → Install from URL**).
3. Paste this URL: https://raw.githubusercontent.com/a7mad6/Better-EdNuva-player/main/better-ednuva-player.user.js
4. Click **Install**.

### Step 3 — Verify

1. Open ednuva.com and go to any lecture page with that player.
2. Press F to fullscreen and see what the extension does
3. Test the buttons "space" to play/pause "left and right arrows" to skip

If that works, you're done.

---

## Usage

### Keyboard

| Key | Action |
|---|---|
| `Space` / `K` | Play / pause |
| `←` / `→` | Skip −5 s / +5 s |
| `Shift` + `←` / `→` | Skip −30 s / +30 s |
| `J` / `L` | Skip −10 s / +10 s |
| `↑` / `↓` | Volume up / down (5% steps per press, repeats while held) |
| `[` / `]` | Playback speed down / up |
| `\` | Reset playback speed to 1× |
| `M` | Mute / unmute |
| `F` | Fullscreen the player |

**Hold any skip key** to accumulate. A centered counter shows the current total. Release to apply the full amount in one jump.
**Holding `↑` or `↓`** repeats the volume step every 100 ms until you release. Unlike the skip keys, nothing is accumulated — each tick applies immediately, so the volume changes as you hold.

### Mouse

- **Move the mouse over the video** → controls appear
- **Click the video** → play / pause
- **Click the red progress bar** → jump to that point
- **Click « 30s / « 10s / 10s » / 30s »** → skip by that amount
- **Stop moving the mouse for 2 seconds** → controls and cursor hide
- **Click the speed button (e.g., 1×)** → left-click to speed up, right-click to slow down

### Hold-to-accumulate

1. Press and hold `→` (or any skip key).
2. A centered counter appears: `+0:05`.
3. After 350 ms it starts growing: `+0:10`, `+0:20`, `+0:35`… and the growth accelerates.
4. **Release** — the video jumps by exactly the amount shown.

This makes it practical to skip 10 or 15 minutes at a time in a long lecture without hammering the key.

---

## Easter egg

There's a hidden word you can type while watching a video. If you know YouTube's classic easter egg, you'll guess it.
If not, you can find the trigger word in the script

---

## Troubleshooting

### The control bar doesn't appear

- Make sure the userscript manager is enabled and the script shows as "ON" in its dashboard.
- Open DevTools (`F12`) → **Console** tab, reload the page, and look for errors.
- Confirm you're on the `ednuva.com` domain (the script only matches `https://ednuva.com/*`).

### Keyboard shortcuts don't work

- Click on the page background first (not on the video, not in a text field). The script ignores keypresses when a text input has focus.
- Make sure the video has been started at least once — some browsers block programmatic `play()` before user interaction.
- If the site's own arrow handler is still winning (seeking ±1s instead of ±5s), open the Console and check for errors from the script.

### The controls appear but don't respond

- The site may have changed its YouTube embed configuration. Open an [issue](https://github.com/a7mad6/Better-EdNuva-player/issues) and include the new iframe `src` (right-click the video → Inspect → look at the `<iframe>` element).

### The script doesn't update after a new version is pushed

- Violentmonkey checks for updates roughly once a day. To check manually: Dashboard → click the script → **Check for updates** (bottom right).
- If the raw URL has changed (e.g. the repo was renamed), reinstall from the current [raw URL](https://raw.githubusercontent.com/a7mad6/Better-EdNuva-player/main/Better-EdNuva-player.user.js).

---

## Uninstalling

### Remove the script only

1. Open your userscript manager's dashboard.
2. Find "Better EdNuva player" in the list.
3. Click **Delete** (trash icon) or **Remove**.

### Remove the userscript manager entirely

Uninstall the extension the same way you uninstall any browser extension.

---

## Limitations

- **YouTube embeds only.** This doesn't work on the main red DRM player.vdocipher and it doesn't need to as it already has keyboard controls
- **No mobile support.** Userscript managers exist on mobile browsers, but this script is only tested on desktop.
- **Some browsers block programmatic play before user interaction.** If pressing `Space` doesn't start a fresh video, click it once with the mouse first.

---

## License

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE)

---

## Contact

- **Discord** ahmaster1 
- **Bug reports / feature requests:** [open an issue](https://github.com/a7mad6/Better-EdNuva-player/issues)
- **General discussion:** [Discussions](https://github.com/a7mad6/Better-EdNuva-player/discussions)
