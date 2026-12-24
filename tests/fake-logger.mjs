// A stand-in for the logger's console (src/console.c in the firmware repo), for tests: the same byte handling as console_poll(),
// the commands the app uses, and a lossy output path that drops or cuts lines the way the real USB console does.
// Runs in Node and in a browser (the page test injects it behind a made-up USB device).
//   fakeLogger(files, opts)   files: { runNumber: Uint8Array }
//   opts.raw(text)            when given, output is the exact character stream (line endings, "> " prompts) instead of whole lines
export function fakeLogger(files, opts = {}) {
  let handler = null, line = '', live = 0, liveTimer = null, dl = null, seed = opts.seed || 1, emitted = 0, pendingCut = '';
  let recording = !!opts.recordingAtStart, runNo = Math.max(0, ...Object.keys(files).map(Number));
  const log = { requests: [], aborts: 0, commands: [], saves: 0 };
  // calibration: the working copy (what the next run uses) and the copy on the card; pot codes come from opts.pot = { fork, shock }
  const cal = { fork_zero_code: 0, fork_full_code: 65536, fork_stroke_mm: '100.000', shock_zero_code: 0, shock_full_code: 65536, shock_stroke_mm: '100.000',
    wheel_f_circ_mm: 2290, wheel_f_ppr: 1, wheel_r_circ_mm: 2290, wheel_r_ppr: 1, brake_xtalk_ppm: 0, brake_xtalk_enable: 0, gps_port: 'ddc' };
  let saved = Object.assign({}, cal);
  const pot = opts.pot || { fork: 1490, shock: 10798 };
  function calCmd(a) {
    if (a.length < 2 || a[1] === 'show') {
      for (const k of Object.keys(cal)) emit('  ' + k + '=' + cal[k]);
      emit("  (pot codes are raw ADC codes 0..65535 of the wiper; not saved until 'cal save')");
    } else if (a[1] === 'set' && a.length === 4) {
      const k = a[2], v = a[3];
      if (!(k in cal)) { emit('unknown key'); return; }
      if (/_stroke_mm$/.test(k)) { if (!/^\d+(\.\d+)?$/.test(v)) emit('bad number'); else if (!(+v > 0 && +v <= 1000)) emit('out of range'); else { cal[k] = (+v).toFixed(3); emit('ok'); } return; }
      if (!/^\d+$/.test(v)) { emit('bad number'); return; }
      const lim = /_circ_mm$/.test(k) ? [500, 4000] : /_ppr$/.test(k) ? [1, 64] : [0, 16 * 65536];
      if (+v < lim[0] || +v > lim[1]) emit('out of range'); else { cal[k] = +v; emit('ok'); }
    } else if (a[1] === 'capture' && a.length === 4) {
      if (!(a[2] === 'fork' || a[2] === 'shock') || !(a[3] === 'zero' || a[3] === 'full')) { emit('usage: cal capture fork|shock zero|full'); return; }
      if (opts.samplerOff) { emit('sampler not running'); return; }
      const q = pot[a[2]]; cal[a[2] + '_' + a[3] + '_code'] = q;
      emit(a[2] + ' ' + a[3] + ' = ' + q + " (average of 100 readings; 'cal save' to keep)");
    } else if (a[1] === 'save') {
      if (opts.noCard) emit('save failed (no card?)'); else { saved = Object.assign({}, cal); log.saves++; emit('saved ATL.CFG'); }
    } else if (a[1] === 'reset') { emit('defaults restored (not saved)'); }
    else emit('cal show | set <key> <value> | capture fork|shock zero|full | save | load | reset');
  }
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const crc16 = (u8) => { let c = 0xFFFF; for (const b of u8) { c ^= b << 8; for (let k = 0; k < 8; k++) c = (c & 0x8000) ? ((c << 1) ^ 0x1021) & 0xFFFF : (c << 1) & 0xFFFF; } return c; };
  const b64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]); return btoa(s); };
  const hex = (n, w) => n.toString(16).toUpperCase().padStart(w, '0');
  const runName = (n) => 'RUN' + String(n).padStart(4, '0') + '.ATL';
  const sink = (l) => { if (opts.raw) opts.raw(l + '\r\n'); else setTimeout(() => { if (handler) handler(l); }, 0); };
  const prompt = () => { if (opts.raw) opts.raw('> '); };
  // loss model: dropLine = whole line lost; cutLine = the tail of the line is lost and the next line is glued on
  function emit(l, lossy) {
    emitted++;
    if (pendingCut) { l = pendingCut + l; pendingCut = ''; }
    if (lossy && opts.dropLine && rnd() < opts.dropLine) return;
    if (lossy && opts.cutLine && rnd() < opts.cutLine) { pendingCut = l.slice(0, Math.floor(l.length * rnd())); return; }
    if (opts.dropNth && opts.dropNth.includes(emitted)) return;
    if (opts.dropIf && opts.dropIf(l, emitted)) return;
    sink(l);
  }
  function tick() {
    if (!dl) return;
    if (opts.recording) { dl = null; emit('ATLABORT busy'); prompt(); return; }
    if (dl.off >= dl.end) { const off = dl.off; dl = null; emit('ATLEND ' + off, true); prompt(); return; }
    const f = files[dl.run], n = Math.min(1536, dl.end - dl.off), raw = f.subarray(dl.off, dl.off + n);
    if (opts.readErrorAt !== undefined && dl.off === opts.readErrorAt && !opts._errDone) { opts._errDone = true; const off = dl.off; dl = null; emit('ATLERR 1 ' + off); prompt(); return; }
    emit('D ' + hex(dl.off, 8) + ' ' + hex(n, 4) + ' ' + hex(crc16(raw), 4) + ' ' + b64(raw), true);
    dl.off += n;
    setTimeout(tick, opts.chunkMs || 0);
  }
  function liveBlock() {
    const fork = opts.pot ? pot.fork : 1490 + Math.round(30000 * (0.5 + 0.5 * Math.sin(Date.now() / 700)));
    emit('codes CH0 fork ' + fork + ' CH1 shock ' + pot.shock + ' CH2 brF 266 CH3 brR 135 | CH4 11406 CH5 11377 CH6 11325 CH7 11345');
    emit('  pin mV: CH0 75 CH1 543 CH2 13 CH3 6 | CH4 574 CH5 572 CH6 570 CH7 571');
    emit('  fork 2.274 mm shock 16.477 mm | brake F 0.0039 R 0.0021');
    if (--live <= 0) { clearInterval(liveTimer); liveTimer = null; }
  }
  function execute(cmd) {
    const a = cmd.trim().split(/\s+/);
    if (!a[0]) return;
    log.commands.push(cmd);
    if (a[0] === 'get') {
      log.requests.push(cmd);
      if (opts.oldFirmware) { emit("unknown command 'get' (try help)"); return; }
      if (recording) { emit('stop the run first'); return; }
      const run = +a[1], f = files[run];
      if (!f) { emit('cannot open ' + runName(run) + ' (error 4)'); return; }
      let off = a[2] ? +a[2] : 0; if (off > f.length) off = f.length;
      const count = a[3] ? +a[3] : 0xFFFFFFFF;
      dl = { run, off, end: count > f.length - off ? f.length : off + count };
      emit('ATLGET ' + runName(run) + ' ' + f.length + ' ' + dl.off + ' ' + dl.end, true);
      setTimeout(tick, 0);
    } else if (a[0] === 'ls') {
      if (opts.noCard) { emit('no card'); return; }
      for (const k of Object.keys(files)) emit('  ' + runName(k).padEnd(14) + ' ' + String(files[k].length).padStart(10) + ' bytes');
      if (opts.extraFiles) emit('  ' + 'ATL.CFG'.padEnd(14) + ' ' + '212'.padStart(10) + ' bytes');
    } else if (a[0] === 'live') {
      live = Math.min(600, +(a[1] || 1)); emit('(' + live + ' line(s) at 2 Hz; press any key to stop)');
      liveBlock(); if (live > 0) liveTimer = setInterval(liveBlock, 500);
    } else if (a[0] === 'cal') { if (opts.noCal) emit("unknown command 'cal' (try help)"); else calCmd(a); }
    else if (a[0] === 'status') {          // the lines the prototype printed on 23 Dec 2026
      emit('ATL-1 firmware 0.3.1, log format v3, built Dec 20 2026 10:56:08');
      emit('board     : carrier_v2 (id 2), converter ADS8344 16-bit, reference ratiometric (3.3 V rail) 3300 mV');
      emit('state     : ' + (recording ? 'recording' : 'ready'));
      emit('uptime    : 289150 s');
      emit('run       : ' + (recording ? 'recording' : 'idle, last') + ' run ' + runNo);
      if (recording) emit('            fast samples 4012, lost 0, imu 0, marks 0, file 39424 bytes');
      emit('battery   : 4178 mV, 92 %, usb console open, charger state not readable on this board');
      emit('gps       : u-blox DDC on the Qwiic bus (I2C 0x42), cfg ok, fix yes, sats 16, pvt frames 2891479, bytes 289150850, checksum errors 0, clock set from GPS');
    } else if (a[0] === 'start') {
      if (recording) emit('refused: already recording');
      else if (opts.startRefusal) emit('refused: ' + opts.startRefusal);
      else { recording = true; runNo++; emit('recording run ' + runNo); }
    } else if (a[0] === 'stop') {
      if (!recording) emit('not recording');
      else { recording = false; files[runNo] = opts.newRunFile || new Uint8Array(0); emit('run ' + runNo + ' closed (console) in 7 ms'); }
    } else emit("unknown command '" + a[0] + "' (try help)");
  }
  return {
    log,
    setLineHandler(fn) { handler = fn; },
    async write(s) {
      for (const ch of s) {
        if (live > 0) { live = 0; clearInterval(liveTimer); liveTimer = null; emit('(live stopped)'); continue; }
        if (dl) { if (ch !== '\r' && ch !== '\n') { dl = null; log.aborts++; emit('ATLABORT key'); prompt(); } continue; }
        if (ch === '\r' || ch === '\n') { if (line) { const c = line; line = ''; execute(c); if (!dl) prompt(); } }
        else if (ch === '\x08' || ch === '\x7F') { line = line.slice(0, -1); }
        else if (line.length < 95 && ch >= ' ') line += ch;
      }
    },
    lineBuffer() { return line; },
    cal() { return { working: Object.assign({}, cal), saved: Object.assign({}, saved) }; },
    setPot(end, code) { pot[end] = code; },
    recording() { return recording; }
  };
}
