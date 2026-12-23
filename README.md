# Altar Telemetry: field app

A phone web app for the Altar suspension logger: plug the logger into the phone with a USB-C cable, pull a run, look at the traces. It is built to install from a link and work with no signal.

## Status (Wed 23 Dec 2026)

| Step | What | State |
|---|---|---|
| 1 | Link test: can a phone browser talk to the logger over USB? | Built, not yet tried on a phone |
| 2 | Download a run over the cable and decode it on the phone | Not started |
| 3 | Traces, histograms and GPS track, laid out for a phone | Not started |
| 4 | Install to the home screen, works offline | Not started |

Step 1 decides whether the rest is worth building, so it comes first.

## Layout

- `docs/` is the site. Host this folder as the web root (GitHub Pages: branch `main`, folder `/docs`).
- `docs/index.html` is the step 1 link test. One file, no network requests, no build step.
- `tests/` are plain Node tests: `node tests/link.test.mjs`.

## How the link works

The logger (SparkFun Thing Plus RP2350, firmware 0.3.1 or newer) shows up as a USB serial device, vendor ID `2E8A`.
The page uses Web Serial where the browser has it (Chrome and Edge on a computer) and falls back to WebUSB, driving the
CDC-ACM interface by hand (Chrome on Android). It must be served over https. iPhone browsers have neither API.

Console rules the page depends on:
- Commands end with a carriage return only. A line feed after it stops `live`.
- The logger prints only while DTR is set.
- `live <n>` prints a block twice a second; any key stops it.

## Rules for this repo

- No secrets, keys or customer data, ever.
- If the repo is public, keep the draft tuning rules (the workspace's Suggestions tab) out until they are signed off.
- The firmware, PCB and case sources live elsewhere (the Nov 17 2026 package and the Claude Project "Altar Suspension Service").
