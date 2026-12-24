# Altar Telemetry: field app

A phone web app for the Altar suspension logger: plug the logger into the phone with a USB-C cable, pull a run, look at the traces. It is built to install from a link and work with no signal.

## Status (Wed 23 Dec 2026)

| Step | What | State |
|---|---|---|
| 1 | Link test: can a phone browser talk to the logger over USB? | Works. Proven on an Android 10 phone, Chrome 159, over WebUSB (23 Dec 2026) |
| 2 | Download a run over the cable and decode it on the phone | Works on the phone (build 3, 23 Dec 2026) |
| 4 | Install to the home screen, works offline, keeps runs on the phone | Built (build 4). Passes the page test, including no signal and a build update; not yet confirmed on the phone |
| 3 | Traces with zoom, travel and speed histograms, GPS track | Built (build 5). Maths checked against known signals; the views have only seen a bench recording, never a real ride |
| 5 | Calibrate the pots from the phone; lend that calibration to older runs | Works on the logger (build 6, 23 Dec 2026): fork calibrated and saved from the phone |
| 6 | Stop losing console output on the phone (build 7) | Built. The phone's log of 23 Dec showed status and the calibration listing cut short after connect; not yet re-tried on the phone |
| - | Bike profile, compare two runs, bottom-out and balance counts, brake pressure scaling | Not started |

## Layout

- `docs/` is the site. Host this folder as the web root (GitHub Pages: branch `main`, folder `/docs`). No build step, nothing loaded from another site.
  - `index.html`: the page, the USB link (Web Serial and WebUSB) and the screen logic.
  - `atl.js`: the `.ATL` log decoder. A line-for-line port of the firmware repo's `tools/atl_decode.py`.
  - `getrun.js`: the run list and the download over the logger's console.
  - `analysis.js`: shaft speed, histograms, percentiles, distance, track. The same maths as the PC analysis workspace.
  - `cal.js`: calibration over the logger's `cal` command.
  - `store.js`: runs kept on the phone (IndexedDB), keyed by name, size and CRC-32 of the file.
  - `sw.js`, `manifest.webmanifest`, `icon-*.png`: the offline copy and the home-screen install.
- `tests/`: plain Node tests, no dependencies. Run all three before every push:
  `node tests/link.test.mjs && node tests/atl.test.mjs && node tests/getrun.test.mjs && node tests/analysis.test.mjs && node tests/cal.test.mjs`
  - `atl.test.mjs` compares the decoder's CSV with the Python decoder's for the same file (every 50th row in full, the whole file by SHA-256).
  - `getrun.test.mjs` downloads through `fake-logger.mjs`, a stand-in for the logger's console that drops and cuts lines.
  - `page.e2e.mjs` (needs Playwright and Chrome) drives the real page at phone size against a made-up USB device.
  - `analysis.test.mjs` checks the maths on signals with known answers (a line, a parabola, sines), then on the fixture.
  - `fixtures/RUN0002-bench.ATL` is a 20 s bench recording from the prototype with its GPS position and speed replaced by a made-up loop around 35.0, -82.0. Never commit a real run: it carries where it was recorded.

## How the link works

The logger (SparkFun Thing Plus RP2350, firmware 0.3.1 or newer) shows up as a USB serial device, vendor ID `2E8A`.
On a computer the page uses Web Serial (Chrome, Edge). On Android it uses WebUSB and drives the CDC-ACM interface by hand,
because Chrome's Web Serial on Android only lists Bluetooth ports. It must be served over https. iPhone browsers have neither API.

Reading without losing output (build 7). The logger throws console output away when the host has not read for 5 ms, and it sends each
printed line as its own short USB transfer. A page that asks for one transfer at a time therefore has to get back to the browser between
every two lines, and a busy moment loses lines: on the phone, the first `status` and `cal show` after connecting arrived cut short. So:
- On WebUSB the page keeps 16 reads waiting in the browser (`USB_READS`), takes results in the order asked, and queues the next read
  before doing anything with the one that arrived. The raw log is drawn once per frame, not once per line.
- Nothing long is believed unless it is whole: `status` is asked again (up to 3 times) until its `run` line has arrived; `cal show` must
  contain every setting and its closing note or it is asked again (up to 4 times); `ls`, which has no end marker, is asked until two
  listings in a row agree.
- Before any command goes out, a line the logger never finished is pushed through as it is, so it cannot glue onto the next answer.
- `tests/page.e2e.mjs` models this: its made-up USB device needs a waiting read per line, buffers 256 bytes, and drops after 5 ms on its
  own clock; one test makes the page's script take 12 ms over every piece of text.

Console rules the page depends on:
- Commands end with a carriage return only. A line feed after it counts as a second key press and stops `live`.
- Every command is sent with a carriage return in front: it stops `live` if that is printing, and does nothing otherwise.
- The logger prints only while DTR is set.
- `live <n>` prints a block twice a second; any key stops it.
- `ls` lists the card with no end marker: the page reads until the console goes quiet.
- `get <run> [offset] [count]` sends a file as text: `ATLGET name size first end`, then one `D offset length crc16 base64` line per
  1,536 bytes, then `ATLEND offset`. The logger drops console output when the host stops reading for 5 ms, so lines can go missing.
  `getrun.js` accepts only the next expected byte range with a good CRC-16, asks again from the last good byte for anything else,
  and asks for smaller pieces when lines keep going missing (32 chunks, then 8, 2, 1 per request).
  To stop a download it sends `x` then delete: the `x` stops a running download, and if none is running the delete takes it back out
  of the logger's line buffer.
- The logger refuses `get` while recording, and refuses `start` during a download.

## What the app shows

Uncalibrated logs (the logger's default) read 0 to 100: the percentage of each pot's electrical range, not millimetres.
Calibrate on the logger (`cal capture fork zero|full`, `cal set fork_stroke_mm N`, `cal save`) to get millimetres in later runs.
Save CSV writes the six columns the analysis workspace imports (`time_s,fork_mm,shock_mm,speed_mph,lat,lon`); Save .ATL keeps the whole recording.
Every run downloaded or opened is kept on the phone and listed under "On this phone" until deleted there. A run already on the phone
is recognised from its first 1,536 bytes when you tap Get, and is not fetched again.

## The views

A run opens on **Traces** (fork and shock against time). One finger reads values; two fingers, or the buttons, zoom and slide. The section on
screen is the selection: **Travel** (share of time in each 5 % of travel), **Speed** (share of time at each shaft speed, with fast and peak
compression and rebound) and **Track** (GPS path, north up, no map tiles) all describe that section. Speed is a Savitzky-Golay derivative over
0.051 s; "fast" is the 95th percentile. Without a calibration, positions are percent of pot range and speeds percent per second, binned to
+/-1000 in steps of 100 instead of +/-2000 mm/s in steps of 200. Shock numbers are shaft travel, not wheel travel: the app has no bike
profile and so no leverage ratio. The workspace's draft tuning rules (Suggestions) are not in this app.

## Calibration

The Calibrate card drives the logger's own `cal` command: `cal capture fork|shock zero|full` reads the pot (an average of 100 readings),
`cal set fork_stroke_mm N` sets the distance, `cal save` writes `ATL.CFG` on the card. Position is linear between the two captured codes,
so any two positions work when the distance between them is known; a pot that reads lower when compressed is fine. The app refuses to save
when the two codes are under 1,000 apart (about 1.5 % of the pot's range) or the distance is missing, and it sends nothing for an end left
untouched. A capture changes the logger's working copy at once; only Save keeps it through a power-off. The logger writes its calibration
into each run's header when the run starts, so earlier runs stay as recorded.

One end can be calibrated without the other. Then that end is in mm and the other stays in percent of pot range: Traces draws both as a
percentage of their own full range, the Speed chart (one mm/s axis) leaves the uncalibrated end off, and the tables give each end its own unit.

The app remembers the logger's calibration (browser storage) each time it reads it. A saved run with an uncalibrated end can borrow it
("Apply the current calibration"): the file is decoded again with those values for that end only, and Save CSV writes what is on screen.
That is only right if the pot has not been moved or refitted since the run. The stored file itself is never changed.

Wheel circumference and pulses per turn are on the same card. Brake pressure has no scaling yet: the log holds it as a fraction of the
sensor's supply, and psi needs the sensor's rated range.

## Releasing a build

1. Raise the build number in three places to the same value: `const BUILD` in `docs/sw.js`, `const BUILD` in `docs/index.html`, and the
   `buildNo` span in the page header. `tests/link.test.mjs` fails if they differ, or if a file the page loads is missing from `FILES` in `sw.js`.
2. Run the tests, push to `main`. GitHub Pages rebuilds in about a minute.
3. Phones pick it up on their next visit with signal: the browser re-reads `sw.js`, stores the whole new build, and the page reloads into it
   by itself (after the logger is disconnected, never during a session). The App card has a "Check for a newer build" button.

A phone that never gets signal keeps running the build it has. Stored runs are not touched by an update.

## Rules for this repo

- No secrets, keys or customer data, ever. A real run file is customer data (GPS position).
- If the repo is public, keep the draft tuning rules (the workspace's Suggestions tab) out until they are signed off.
- The firmware, PCB and case sources live elsewhere (the Nov 17 2026 package and the Claude Project "Altar Suspension Service").
