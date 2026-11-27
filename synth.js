'use strict';

/* =====================================================================
   DSP ENGINE — runs inside an AudioWorklet.
   This function is stringified into a Blob so the page works from file://.
   Architecture: 8 voices, each with
     VCO-2 (master) -> cross-mod / sync -> VCO-1 (slave)
     mixer -> 1-pole HPF -> 24 dB ladder or 12 dB state-variable LPF -> VCA
   ENV-1 (filter / pitch / PWM), ENV-2 (amp), one global LFO with delay,
   poly / unison / solo assign, portamento, arpeggiator.
   ===================================================================== */
function workletMain() {
  const TAU = Math.PI * 2;
  const NV = 8;
  const RANGE = [-12, 0, 12, 24]; // 16' 8' 4' 2'
  const envTime = v => 0.001 * Math.pow(10000, v); // 1 ms .. 10 s

  function blep(t, dt) {
    if (t < dt) { t /= dt; return t + t - t * t - 1; }
    if (t > 1 - dt) { t = (t - 1) / dt; return t * t + t + t + 1; }
    return 0;
  }
  function pulse(p, dt, pw) {
    let v = p < pw ? 1 : -1;
    v += blep(p, dt);
    let q = p - pw; if (q < 0) q += 1;
    v -= blep(q, dt);
    return v;
  }

  class Env {
    constructor() { this.stage = 0; this.v = 0; this.ac = 1; this.dc = 1; this.rc = 1; this.s = 0; }
    set(a, d, s, r, sr, scale) {
      this.ac = 1 - Math.exp(-1.47 / (envTime(a) * scale * sr));
      this.dc = 1 - Math.exp(-3 / (envTime(d) * scale * sr));
      this.rc = 1 - Math.exp(-3 / (envTime(r) * scale * sr));
      this.s = s;
    }
    on() { this.stage = 1; }
    off() { if (this.stage) this.stage = 4; }
    kill() { this.stage = 0; this.v = 0; }
    tick() {
      switch (this.stage) {
        case 1: this.v += (1.3 - this.v) * this.ac; if (this.v >= 1) { this.v = 1; this.stage = 2; } break;
        case 2: this.v += (this.s - this.v) * this.dc; if (Math.abs(this.v - this.s) < 1e-4) this.stage = 3; break;
        case 3: this.v += (this.s - this.v) * 0.0005; break;
        case 4: this.v -= this.v * this.rc; if (this.v < 1e-5) { this.v = 0; this.stage = 0; } break;
      }
      return this.v;
    }
  }

  class Voice {
    constructor(i) {
      this.i = i;
      this.note = 60; this.pitch = 60; this.target = 60;
      this.gate = false; this.vel = 1; this.age = 0; this.fresh = true;
      this.p1 = Math.random(); this.p2 = Math.random();
      this.e1 = new Env(); this.e2 = new Env();
      this.drift = (Math.random() * 2 - 1) * 0.04; // a few cents of analog-style tuning spread
      this.spread = (i / (NV - 1)) * 2 - 1;
      this.clearFilter();
    }
    clearFilter() { this.s1 = this.s2 = this.s3 = this.s4 = 0; this.ic1 = this.ic2 = 0; this.hx = this.hy = 0; }
    get active() { return this.gate || this.e2.stage !== 0; }
  }

  class Jove8 extends AudioWorkletProcessor {
    constructor() {
      super();
      this.voices = [];
      for (let i = 0; i < NV; i++) this.voices.push(new Voice(i));
      this.p = null;
      this.keys = [];   // physical keys held, in press order
      this.stack = [];  // note stack for unison / solo
      this.arp = { notes: [], idx: -1, timer: 0, cur: null, gateT: 0, vel: 0.8 };
      this.clock = 0; this.bend = 0; this.mod = 0;
      this.lfoPh = 0; this.lfoSH = 0; this.lfoT = 0; this.wasGated = false;
      this.lfoBuf = new Float32Array(128);
      this.port.onmessage = e => this.msg(e.data);
    }

    msg(m) {
      switch (m.type) {
        case 'params': {
          const old = this.p;
          this.p = m.p;
          if (old && (old.assign !== m.p.assign || old.arpOn !== m.p.arpOn)) this.modeChange();
          else if (old && old.arpOn && old.arpHold && !m.p.arpHold) {
            this.arp.notes = this.keys.slice().sort((a, b) => a - b);
            if (!this.arp.notes.length) this.arpStop();
          }
          break;
        }
        case 'on': this.keyDown(m.note, m.vel); break;
        case 'off': this.keyUp(m.note); break;
        case 'bend': this.bend = m.v; break;
        case 'mod': this.mod = m.v; break;
        case 'panic': this.panic(); break;
      }
    }

    /* ---------- note handling ---------- */
    keyDown(note, vel) {
      const wasEmpty = this.keys.length === 0;
      this.keys = this.keys.filter(k => k !== note);
      this.keys.push(note);
      if (this.p && this.p.arpOn) {
        const a = this.arp;
        if (this.p.arpHold && wasEmpty) a.notes = [];
        if (!a.notes.includes(note)) { a.notes.push(note); a.notes.sort((x, y) => x - y); }
        if (a.notes.length === 1) { a.timer = 0; a.idx = -1; }
        a.vel = vel;
        return;
      }
      this.play(note, vel);
    }

    keyUp(note) {
      this.keys = this.keys.filter(k => k !== note);
      if (this.p && this.p.arpOn) {
        if (!this.p.arpHold) {
          this.arp.notes = this.arp.notes.filter(n => n !== note);
          if (!this.arp.notes.length) this.arpStop();
        }
        return;
      }
      this.release(note);
    }

    glideOn() { return this.p.portaOn && this.p.porta > 0; }

    startVoice(v, note, vel, retrig) {
      if (!this.voices.some(x => x.gate)) this.lfoT = 0; // LFO delay restarts on a fresh phrase
      v.note = note; v.target = note;
      if (!this.glideOn() || v.fresh) v.pitch = note;
      v.fresh = false;
      if (!v.e2.stage) v.clearFilter();
      if (retrig || !v.gate) { v.e1.on(); v.e2.on(); v.vel = vel; }
      v.gate = true;
      v.age = ++this.clock;
    }

    play(note, vel) {
      const mode = this.p.assign;
      if (mode === 0) {
        let v = this.voices.find(x => x.gate && x.note === note);
        if (!v) {
          let best = null;
          for (const c of this.voices) if (!c.gate && !c.e2.stage && (!best || c.age < best.age)) best = c;
          if (!best) for (const c of this.voices) if (!c.gate && (!best || c.age < best.age)) best = c;
          if (!best) for (const c of this.voices) if (!best || c.age < best.age) best = c;
          v = best;
        }
        this.startVoice(v, note, vel, true);
      } else {
        const legato = this.stack.length > 0;
        this.stack = this.stack.filter(n => n !== note);
        this.stack.push(note);
        const vs = mode === 1 ? this.voices : [this.voices[0]];
        for (const v of vs) this.startVoice(v, note, vel, !legato);
      }
    }

    release(note) {
      if (this.p.assign === 0) {
        for (const v of this.voices) if (v.gate && v.note === note) { v.gate = false; v.e1.off(); v.e2.off(); }
        return;
      }
      this.stack = this.stack.filter(n => n !== note);
      const vs = this.p.assign === 1 ? this.voices : [this.voices[0]];
      if (this.stack.length) {
        const nn = this.stack[this.stack.length - 1];
        for (const v of vs) { v.note = nn; v.target = nn; if (!this.glideOn()) v.pitch = nn; }
      } else {
        for (const v of vs) { v.gate = false; v.e1.off(); v.e2.off(); }
      }
    }

    releaseAll() {
      this.stack = [];
      for (const v of this.voices) { v.gate = false; v.e1.off(); v.e2.off(); }
    }

    modeChange() {
      this.releaseAll();
      const a = this.arp;
      a.cur = null; a.idx = -1; a.timer = 0;
      if (this.p.arpOn) a.notes = this.keys.slice().sort((x, y) => x - y);
      else { a.notes = []; for (const k of this.keys) this.play(k, 0.8); }
    }

    panic() {
      this.keys = []; this.stack = [];
      this.arp.notes = []; this.arp.cur = null;
      for (const v of this.voices) { v.gate = false; v.e1.kill(); v.e2.kill(); v.clearFilter(); }
    }

    /* ---------- arpeggiator ---------- */
    arpStop() {
      if (this.arp.cur !== null) { this.release(this.arp.cur); this.arp.cur = null; }
    }
    arpSeq() {
      const up = [];
      const oct = this.p.arpRange + 1;
      for (let o = 0; o < oct; o++) for (const n of this.arp.notes) up.push(n + 12 * o);
      switch (this.p.arpMode) {
        case 1: return up.slice().reverse();
        case 2: return up.length > 2 ? up.concat(up.slice(1, -1).reverse()) : up;
        default: return up;
      }
    }
    arpTick(n, sr) {
      const a = this.arp;
      if (!a.notes.length) return;
      if (a.cur !== null) {
        a.gateT -= n;
        if (a.gateT <= 0) { this.release(a.cur); a.cur = null; }
      }
      a.timer -= n;
      if (a.timer <= 0) {
        const step = sr * 15 / this.p.arpTempo; // sixteenth notes
        a.timer += step;
        if (a.timer <= 0) a.timer = step;
        if (a.cur !== null) { this.release(a.cur); a.cur = null; }
        const seq = this.arpSeq();
        a.idx = this.p.arpMode === 3 ? Math.floor(Math.random() * seq.length) : (a.idx + 1) % seq.length;
        const nt = seq[a.idx];
        if (nt <= 127) { this.play(nt, a.vel); a.cur = nt; a.gateT = step * 0.55; }
      }
    }

    /* ---------- audio ---------- */
    process(inputs, outputs) {
      const out = outputs[0];
      const L = out[0];
      const R = out[1] || out[0];
      const P = this.p;
      if (!P || !L) return true;
      const n = L.length;
      const sr = sampleRate;

      if (P.arpOn) this.arpTick(n, sr);

      // global LFO
      const anyGate = this.voices.some(v => v.gate);
      if (anyGate && !this.wasGated) this.lfoT = 0;
      this.wasGated = anyGate;
      if (this.lfoBuf.length < n) this.lfoBuf = new Float32Array(n);
      const lb = this.lfoBuf;
      const dly = P.lfoDelay * P.lfoDelay * 5;
      const lfoInc = 0.05 * Math.pow(600, P.lfoRate) / sr;
      for (let j = 0; j < n; j++) {
        this.lfoPh += lfoInc;
        if (this.lfoPh >= 1) { this.lfoPh -= 1; this.lfoSH = Math.random() * 2 - 1; }
        const ph = this.lfoPh;
        let s;
        switch (P.lfoWave) {
          case 0: s = Math.sin(TAU * ph); break;
          case 1: s = 1 - 2 * ph; break;
          case 2: s = ph < 0.5 ? 1 : -1; break;
          default: s = this.lfoSH;
        }
        lb[j] = dly > 0 ? s * Math.min(1, this.lfoT / dly) : s;
        this.lfoT += 1 / sr;
      }

      for (const v of this.voices) if (v.active) this.renderVoice(v, L, R, n, sr);

      for (let j = 0; j < n; j++) { L[j] = Math.tanh(L[j]); R[j] = Math.tanh(R[j]); }
      return true;
    }

    renderVoice(v, L, R, n, sr) {
      const P = this.p, lb = this.lfoBuf;

      const kfs1 = P.kf1 ? Math.pow(2, -(v.note - 60) / 36) : 1;
      const kfs2 = P.kf2 ? Math.pow(2, -(v.note - 60) / 36) : 1;
      v.e1.set(P.a1, P.d1, P.s1, P.r1, sr, kfs1);
      v.e2.set(P.a2, P.d2, P.s2, P.r2, sr, kfs2);

      const glide = this.glideOn() ? 1 - Math.exp(-1 / (0.003 * Math.pow(500, P.porta) * sr)) : 1;
      const modLfoS = P.modLfo * P.modLfo * 12;
      const modEnvS = P.modEnv * P.modEnv * 48;
      const vib = this.mod * 0.6;
      const m1 = P.modDest !== 1, m2 = P.modDest !== 0;
      const R1 = Math.pow(2, RANGE[P.range1] / 12);
      const R2 = Math.pow(2, (RANGE[P.range2] + P.semi2 + P.fine2) / 12);
      const xm = P.xmod * P.xmod * 3;
      const sync = !!P.sync;
      const w1 = P.wave1, w2 = P.wave2;
      const pwAmt = P.pw * 0.45, pwSrc = P.pwmSrc;
      const g1 = Math.min(1, 2 * (1 - P.mix)), g2 = Math.min(1, 2 * P.mix);
      const ha = Math.exp(-TAU * (10 * Math.pow(300, P.hpf)) / sr);
      const cutBase = P.cutoff * 9.9658 + P.vcfKey * (v.note - 60) / 12;
      const envOct = P.vcfEnv * 9;
      const useE2 = P.vcfEnvSel === 1;
      const lfoOct = P.vcfLfo * P.vcfLfo * 4;
      const fcMax = sr * 0.45;
      const ladder = P.slope === 1;
      const k4 = P.res * 4.1;
      const ksvf = 2 - 1.9 * P.res;
      const resComp = ladder ? 1 + P.res : 1;
      const trem = P.vcaLfo;
      const velG = 1 - P.vel * (1 - v.vel);
      const outG = P.level * 0.3 * [1, 0.6, 2.5][P.assign] * velG;
      const det = v.drift + (P.assign === 1 ? v.spread * P.detune * 0.4 : 0);
      const pan = P.assign === 2 ? 0 : v.spread * (P.assign === 1 ? 0.8 : 0.35);
      const pl = Math.cos((pan + 1) * Math.PI / 4), pr = Math.sin((pan + 1) * Math.PI / 4);
      const bendS = this.bend * 2;

      for (let j = 0; j < n; j++) {
        const lf = lb[j];
        v.pitch += (v.target - v.pitch) * glide;
        const e1 = v.e1.tick();
        const e2 = v.e2.tick();

        const fb = 440 * Math.pow(2, (v.pitch + bendS + det - 69) / 12);
        const fm = Math.pow(2, (lf * modLfoS + e1 * modEnvS + lf * vib) / 12);
        const f1 = fb * R1 * (m1 ? fm : 1);
        const f2 = fb * R2 * (m2 ? fm : 1);

        let pwv;
        if (pwSrc === 0) pwv = 0.5 - pwAmt * (0.5 + 0.5 * lf);
        else if (pwSrc === 1) pwv = 0.5 - pwAmt * e1;
        else pwv = 0.5 - pwAmt;

        // VCO-2 (master)
        let dt2 = f2 / sr; if (dt2 > 0.45) dt2 = 0.45;
        v.p2 += dt2;
        let wrapped = false;
        if (v.p2 >= 1) { v.p2 -= 1; wrapped = true; }
        let o2;
        switch (w2) {
          case 0: o2 = Math.sin(TAU * v.p2); break;
          case 1: o2 = 2 * v.p2 - 1 - blep(v.p2, dt2); break;
          case 2: o2 = pulse(v.p2, dt2, pwv); break;
          default: o2 = Math.random() * 2 - 1;
        }

        // VCO-1 (slave): linear cross-mod from VCO-2, hard sync to VCO-2
        let dt1 = f1 / sr * (1 + xm * o2);
        if (dt1 > 0.45) dt1 = 0.45; else if (dt1 < -0.45) dt1 = -0.45;
        v.p1 += dt1;
        if (v.p1 >= 1) v.p1 -= 1; else if (v.p1 < 0) v.p1 += 1;
        if (sync && wrapped) v.p1 = Math.min(0.999, Math.abs((v.p2 / dt2) * dt1));
        const adt = Math.max(1e-5, Math.abs(dt1));
        let o1;
        switch (w1) {
          case 0: o1 = 1 - 4 * Math.abs(v.p1 - 0.5); break;
          case 1: o1 = 2 * v.p1 - 1 - blep(v.p1, adt); break;
          case 2: o1 = pulse(v.p1, adt, pwv); break;
          default: o1 = pulse(v.p1, adt, 0.5);
        }

        // mixer + HPF
        let x = o1 * g1 + o2 * g2;
        const hy = ha * (v.hy + x - v.hx);
        v.hx = x; v.hy = hy; x = hy * 0.7;

        // VCF
        let fc = 20 * Math.pow(2, cutBase + envOct * (useE2 ? e2 : e1) + lfoOct * lf);
        if (fc > fcMax) fc = fcMax;
        const g = Math.tan(Math.PI * fc / sr);
        let y;
        if (ladder) {
          const G = g / (1 + g), b = 1 / (1 + g);
          const G2 = G * G, G3 = G2 * G, G4 = G3 * G;
          const S = b * (G3 * v.s1 + G2 * v.s2 + G * v.s3 + v.s4);
          const y4 = (G4 * x + S) / (1 + k4 * G4);
          const u = Math.tanh(x - k4 * y4);
          let t = (u - v.s1) * G; const a1 = t + v.s1; v.s1 = a1 + t;
          t = (a1 - v.s2) * G; const a2 = t + v.s2; v.s2 = a2 + t;
          t = (a2 - v.s3) * G; const a3 = t + v.s3; v.s3 = a3 + t;
          t = (a3 - v.s4) * G; y = t + v.s4; v.s4 = y + t;
          y *= resComp;
        } else {
          const c1 = 1 / (1 + g * (g + ksvf)), c2 = g * c1, c3 = g * c2;
          const v3 = Math.tanh(x) - v.ic2;
          const v1 = c1 * v.ic1 + c2 * v3;
          const v2 = v.ic2 + c2 * v.ic1 + c3 * v3;
          v.ic1 = 2 * v1 - v.ic1; v.ic2 = 2 * v2 - v.ic2;
          y = v2;
        }

        // VCA
        const amp = e2 * (1 - trem * (0.5 - 0.5 * lf)) * outG;
        const s = y * amp;
        L[j] += s * pl;
        R[j] += s * pr;
      }

      if (!Number.isFinite(v.s4) || !Number.isFinite(v.ic2)) v.clearFilter();
    }
  }

  registerProcessor('jove8', Jove8);
}

/* =====================================================================
   PANEL DEFINITION
   ===================================================================== */
const envT = v => 0.001 * Math.pow(10000, v);
const fmtTime = t => t < 1 ? `${Math.round(t * 1000)} ms` : `${t.toFixed(2)} s`;
const fmtHz = f => f >= 1000 ? `${(f / 1000).toFixed(2)} kHz` : f >= 100 ? `${Math.round(f)} Hz` : f >= 10 ? `${f.toFixed(1)} Hz` : `${f.toFixed(2)} Hz`;
const fmtSigned = v => (v > 0 ? '+' : '') + (v * 10).toFixed(1);

const F = (id, label, o = {}) => ({ kind: 'fader', id, label, min: 0, max: 1, def: 0, step: 0, ...o });
const C = (id, label, opts, def = 0) => ({ kind: 'choice', id, label, opts, def });
const T = (id, label, def = 0) => ({ kind: 'toggle', id, label, def });

const SECTIONS = [
  { title: 'LFO', color: 'red', controls: [
    F('lfoRate', 'Rate', { def: 0.45, fmt: v => fmtHz(0.05 * Math.pow(600, v)) }),
    F('lfoDelay', 'Delay', { fmt: v => fmtTime(v * v * 5) }),
    C('lfoWave', 'Wave', ['SINE', 'SAW', 'SQR', 'RAND']),
  ] },
  { title: 'VCO Modulator', color: 'red', controls: [
    F('modLfo', 'LFO', { fmt: v => `${(v * v * 12).toFixed(1)} st` }),
    F('modEnv', 'ENV-1', { fmt: v => `${(v * v * 48).toFixed(1)} st` }),
    C('modDest', 'To', ['VCO-1', 'VCO-2', 'BOTH'], 2),
  ] },
  { title: 'VCO-1', color: 'orange', controls: [
    F('xmod', 'Cross Mod'),
    C('range1', 'Range', ["16'", "8'", "4'", "2'"], 1),
    C('wave1', 'Wave', ['TRI', 'SAW', 'PULSE', 'SQR'], 1),
  ] },
  { title: 'VCO-2', color: 'orange', controls: [
    T('sync', 'Sync'),
    C('range2', 'Range', ["16'", "8'", "4'", "2'"], 1),
    F('semi2', 'Semi', { min: -12, max: 12, step: 1, fmt: v => `${v > 0 ? '+' : ''}${v} st`, center: true }),
    F('fine2', 'Fine', { min: -0.5, max: 0.5, fmt: v => `${v > 0 ? '+' : ''}${Math.round(v * 100)} ct`, center: true }),
    C('wave2', 'Wave', ['SINE', 'SAW', 'PULSE', 'NOISE'], 1),
  ] },
  { title: 'Pulse Width', color: 'orange', controls: [
    F('pw', 'Width', { fmt: v => `${Math.round((0.5 - v * 0.45) * 100)}%` }),
    C('pwmSrc', 'Mod', ['LFO', 'ENV-1', 'MAN'], 2),
  ] },
  { title: 'Mixer / HPF', color: 'yellow', controls: [
    F('mix', 'VCO 1 · 2', { def: 0.5, center: true }),
    F('hpf', 'HPF', { fmt: v => fmtHz(10 * Math.pow(300, v)) }),
  ] },
  { title: 'VCF', color: 'yellow', controls: [
    F('cutoff', 'Freq', { def: 0.6, fmt: v => fmtHz(20 * Math.pow(1000, v)) }),
    F('res', 'Res'),
    F('vcfEnv', 'Env', { min: -1, max: 1, def: 0.3, fmt: fmtSigned, center: true }),
    C('vcfEnvSel', 'Env Src', ['ENV-1', 'ENV-2']),
    F('vcfLfo', 'LFO'),
    F('vcfKey', 'Key', { def: 0.5 }),
    C('slope', 'Slope', ['12 dB', '24 dB'], 1),
  ] },
  { title: 'VCA', color: 'yellow', controls: [
    F('vcaLfo', 'LFO'),
    F('vel', 'Velocity', { def: 0.3 }),
    F('level', 'Level', { def: 0.8 }),
  ] },
  { title: 'ENV-1', color: 'cream', controls: [
    F('a1', 'A', { def: 0.1, fmt: v => fmtTime(envT(v)) }),
    F('d1', 'D', { def: 0.5, fmt: v => fmtTime(envT(v)) }),
    F('s1', 'S', { def: 0.3 }),
    F('r1', 'R', { def: 0.45, fmt: v => fmtTime(envT(v)) }),
    T('kf1', 'Key'),
  ] },
  { title: 'ENV-2', color: 'cream', controls: [
    F('a2', 'A', { def: 0.05, fmt: v => fmtTime(envT(v)) }),
    F('d2', 'D', { def: 0.5, fmt: v => fmtTime(envT(v)) }),
    F('s2', 'S', { def: 0.8 }),
    F('r2', 'R', { def: 0.4, fmt: v => fmtTime(envT(v)) }),
    T('kf2', 'Key'),
  ] },
  { title: 'Assign', color: 'red', controls: [
    C('assign', 'Mode', ['POLY', 'UNISON', 'SOLO']),
    F('detune', 'Detune', { def: 0.3 }),
    F('porta', 'Glide', { def: 0.3, fmt: v => fmtTime(0.003 * Math.pow(500, v)) }),
    T('portaOn', 'Glide'),
  ] },
  { title: 'Arpeggio', color: 'orange', controls: [
    T('arpOn', 'On'),
    C('arpMode', 'Mode', ['UP', 'DOWN', 'UP/DN', 'RAND']),
    C('arpRange', 'Octaves', ['1', '2', '3', '4']),
    F('arpTempo', 'Tempo', { min: 40, max: 240, step: 1, def: 120, fmt: v => `${v} bpm` }),
    T('arpHold', 'Hold'),
  ] },
  { title: 'Effects', color: 'cream', controls: [
    C('chorus', 'Chorus', ['OFF', 'I', 'II'], 1),
    F('delayMix', 'Delay', { def: 0.15 }),
    F('delayTime', 'Time', { def: 0.35, fmt: v => fmtTime(0.05 + v * 0.95) }),
    F('delayFb', 'Repeat', { def: 0.35 }),
    F('volume', 'Volume', { def: 0.75 }),
  ] },
];

const DEFS = {};
for (const s of SECTIONS) for (const c of s.controls) DEFS[c.id] = c;
const DEFAULTS = Object.fromEntries(Object.values(DEFS).map(d => [d.id, d.def]));

const FACTORY = [
  { name: 'Brass', wave1: 1, wave2: 1, fine2: 0.07, cutoff: 0.38, res: 0.12, vcfEnv: 0.45, vcfKey: 0.6,
    a1: 0.48, d1: 0.62, s1: 0.4, r1: 0.5, a2: 0.3, d2: 0.5, s2: 0.9, r2: 0.48,
    modLfo: 0.12, lfoRate: 0.5, lfoDelay: 0.55, chorus: 1, delayMix: 0.12 },
  { name: 'Strings', fine2: 0.11, hpf: 0.35, cutoff: 0.58, res: 0.05, vcfEnv: 0.08,
    a1: 0.6, s1: 0.6, a2: 0.7, d2: 0.6, s2: 0.9, r2: 0.74,
    modLfo: 0.1, lfoRate: 0.52, lfoDelay: 0.6, chorus: 2, delayMix: 0.18 },
  { name: 'Sync Lead', assign: 2, sync: 1, range1: 2, mix: 0.15, modEnv: 0.55, modDest: 0,
    a1: 0, d1: 0.62, s1: 0.25, r1: 0.5, cutoff: 0.72, res: 0.15, vcfEnv: 0.15,
    a2: 0, d2: 0.5, s2: 0.85, r2: 0.4, portaOn: 1, porta: 0.32,
    chorus: 0, delayMix: 0.28, delayTime: 0.4, delayFb: 0.35 },
  { name: 'Bass', assign: 2, range1: 0, range2: 0, wave2: 2, pw: 0.3, fine2: 0.05, mix: 0.45,
    cutoff: 0.22, res: 0.38, vcfEnv: 0.48, vcfKey: 0.7, a1: 0, d1: 0.48, s1: 0.05, r1: 0.3,
    a2: 0, d2: 0.55, s2: 0.75, r2: 0.22, chorus: 0, delayMix: 0, portaOn: 1, porta: 0.15 },
  { name: 'Unison Saw', assign: 1, detune: 0.45, range2: 0, cutoff: 0.42, res: 0.25, vcfEnv: 0.38,
    a1: 0, d1: 0.58, s1: 0.3, a2: 0, d2: 0.5, s2: 0.85, r2: 0.38, portaOn: 1, porta: 0.25,
    chorus: 0, delayMix: 0.2 },
  { name: 'PWM Pad', wave1: 2, wave2: 2, pw: 0.75, pwmSrc: 0, lfoRate: 0.38, fine2: 0.06,
    hpf: 0.15, cutoff: 0.5, res: 0.15, vcfEnv: 0.12, vcfLfo: 0.15,
    a1: 0.65, d1: 0.7, s1: 0.5, a2: 0.62, d2: 0.6, s2: 0.85, r2: 0.76, chorus: 2, delayMix: 0.2 },
  { name: 'Arp Pluck', arpOn: 1, arpMode: 2, arpRange: 1, arpTempo: 118, wave2: 2, pw: 0.2, range2: 2,
    mix: 0.35, cutoff: 0.28, res: 0.45, vcfEnv: 0.55, a1: 0, d1: 0.47, s1: 0, r1: 0.4,
    a2: 0, d2: 0.52, s2: 0, r2: 0.42, chorus: 1, delayMix: 0.3, delayTime: 0.38, delayFb: 0.42 },
  { name: 'X-Mod Bell', xmod: 0.42, wave1: 0, wave2: 0, range2: 2, semi2: 5, fine2: 0.27, mix: 0.12,
    cutoff: 0.72, res: 0.05, vcfEnv: 0.2, a1: 0, d1: 0.7, s1: 0, a2: 0, d2: 0.78, s2: 0, r2: 0.72,
    kf2: 1, chorus: 1, delayMix: 0.3, delayTime: 0.45, delayFb: 0.4 },
];

/* =====================================================================
   STATE
   ===================================================================== */
const STORE_KEY = 'jove8.patches.v1';
let patches = loadPatches();
let current = 0;
let params = { ...DEFAULTS };
let dirty = false;

function loadPatches() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr) && arr.length === 8) return arr;
    }
  } catch (e) { /* storage unavailable */ }
  return FACTORY.map(p => ({ ...p }));
}
function savePatches() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(patches)); } catch (e) { /* ignore */ }
}

/* =====================================================================
   AUDIO GRAPH
   ===================================================================== */
let ctx = null, node = null, analyser = null, fx = null, audioP = null;
const pending = [];

async function initAudio() {
  ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
  if (!ctx.audioWorklet) throw new Error('This browser has no AudioWorklet support');
  const code = `(${workletMain.toString()})()`;
  // Blob URLs work over http(s). Chrome refuses them for pages opened from file://,
  // so fall back to a data: URL, then report the real cause.
  const sources = [
    URL.createObjectURL(new Blob([code], { type: 'application/javascript' })),
    'data:application/javascript;base64,' + btoa(unescape(encodeURIComponent(code))),
  ];
  let loaded = false, lastErr = null;
  for (const src of sources) {
    try { await ctx.audioWorklet.addModule(src); loaded = true; break; } catch (e) { lastErr = e; }
  }
  if (!loaded) {
    const err = new Error(location.protocol === 'file:'
      ? 'OPEN WITH START.CMD (BROWSER BLOCKS FILE://)'
      : `ENGINE LOAD FAILED: ${lastErr && lastErr.message}`);
    err.cause = lastErr;
    throw err;
  }
  node = new AudioWorkletNode(ctx, 'jove8', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });

  const bus = ctx.createGain();
  const dry = ctx.createGain();
  node.connect(dry).connect(bus);

  // stereo chorus: L and R each through a modulated delay, LFO in anti-phase
  const split = ctx.createChannelSplitter(2);
  const merge = ctx.createChannelMerger(2);
  const dL = ctx.createDelay(0.05), dR = ctx.createDelay(0.05);
  dL.delayTime.value = 0.0072; dR.delayTime.value = 0.0091;
  const chLfo = ctx.createOscillator(); chLfo.type = 'triangle';
  const chDepthL = ctx.createGain(), chDepthR = ctx.createGain();
  chLfo.connect(chDepthL).connect(dL.delayTime);
  chLfo.connect(chDepthR).connect(dR.delayTime);
  chLfo.start();
  const chWet = ctx.createGain();
  node.connect(split);
  split.connect(dL, 0); split.connect(dR, 1);
  dL.connect(merge, 0, 0); dR.connect(merge, 0, 1);
  merge.connect(chWet).connect(bus);

  // delay with darkened repeats
  const dly = ctx.createDelay(2);
  const fb = ctx.createGain();
  const damp = ctx.createBiquadFilter(); damp.type = 'lowpass'; damp.frequency.value = 3200;
  const dWet = ctx.createGain();
  bus.connect(dly);
  dly.connect(damp).connect(fb).connect(dly);
  dly.connect(dWet);

  const master = ctx.createGain();
  bus.connect(master);
  dWet.connect(master);
  analyser = ctx.createAnalyser();
  analyser.fftSize = 2048;
  master.connect(analyser);
  analyser.connect(ctx.destination);

  fx = { dry, chWet, chLfo, chDepthL, chDepthR, dly, fb, dWet, master };
  applyFx(true);
  node.port.postMessage({ type: 'params', p: { ...params } });
  while (pending.length) node.port.postMessage(pending.shift());
  // Don't await: without a user gesture resume() stays pending until the next click.
  if (ctx.state === 'suspended') ctx.resume();
  setStatus();
}

function ensureAudio() {
  if (!audioP) {
    audioP = initAudio().catch(err => {
      console.error(err, err.cause);
      setMsg(err.message.toUpperCase(), true);
      audioP = null; ctx = null; node = null;
    });
  } else if (ctx && ctx.state === 'suspended') {
    ctx.resume();
  }
  return audioP;
}

function send(msg) {
  if (node) node.port.postMessage(msg);
  else { if (msg.type !== 'params') pending.push(msg); ensureAudio(); }
}

function applyFx(instant) {
  if (!fx) return;
  const t = ctx.currentTime, tc = instant ? 0.001 : 0.03;
  const P = params;
  const ch = [
    { wet: 0, rate: 0.5, depth: 0 },
    { wet: 0.6, rate: 0.55, depth: 0.0017 },
    { wet: 0.75, rate: 0.95, depth: 0.0032 },
  ][P.chorus];
  fx.chWet.gain.setTargetAtTime(ch.wet, t, tc);
  fx.dry.gain.setTargetAtTime(1 - ch.wet * 0.3, t, tc);
  fx.chLfo.frequency.setTargetAtTime(ch.rate, t, tc);
  fx.chDepthL.gain.setTargetAtTime(ch.depth, t, tc);
  fx.chDepthR.gain.setTargetAtTime(-ch.depth, t, tc);
  fx.dly.delayTime.setTargetAtTime(0.05 + P.delayTime * 0.95, t, instant ? 0.001 : 0.08);
  fx.fb.gain.setTargetAtTime(P.delayFb * 0.85, t, tc);
  fx.dWet.gain.setTargetAtTime(P.delayMix * 0.9, t, tc);
  fx.master.gain.setTargetAtTime(P.volume * P.volume, t, tc);
}

const FX_IDS = new Set(['chorus', 'delayMix', 'delayTime', 'delayFb', 'volume']);
let paramPost = 0;
function pushParams() {
  if (!node || paramPost) return;
  paramPost = requestAnimationFrame(() => {
    paramPost = 0;
    node.port.postMessage({ type: 'params', p: { ...params } });
  });
}

/* =====================================================================
   UI HELPERS
   ===================================================================== */
const $ = id => document.getElementById(id);
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
function fmtVal(def, v) {
  if (def.fmt) return def.fmt(v);
  return ((v - def.min) / (def.max - def.min) * 10).toFixed(1);
}

let msgTimer = 0;
function setMsg(text, hold) {
  $('lcdMsg').textContent = text;
  clearTimeout(msgTimer);
  if (!hold) msgTimer = setTimeout(setStatus, 1800);
}
function setStatus() {
  clearTimeout(msgTimer);
  if (!node) { $('lcdMsg').textContent = 'CLICK OR PRESS A KEY TO START'; return; }
  const mode = ['POLY', 'UNISON', 'SOLO'][params.assign];
  const arp = params.arpOn ? ' · ARP' : '';
  $('lcdMsg').textContent = `${mode}${arp} · KEYS C${octave - 1} · MIDI ${midiCount}`;
}
function showPatch() {
  $('lcdPatch').textContent = `${current + 1}  ${patches[current].name || 'Patch'}${dirty ? ' *' : ''}`;
  document.querySelectorAll('.pbtn').forEach((b, i) => b.classList.toggle('on', i === current));
}

/* ---------- fader ---------- */
function makeFader(def, onChange, opts = {}) {
  const wrap = el('div', 'ctl');
  const ro = el('div', 'readout');
  const f = el('div', 'fader' + (def.center ? ' center' : ''));
  f.tabIndex = 0;
  f.setAttribute('role', 'slider');
  f.setAttribute('aria-label', def.label);
  f.setAttribute('aria-valuemin', def.min);
  f.setAttribute('aria-valuemax', def.max);
  f.append(el('div', 'slot'), el('div', 'cap'));
  wrap.append(ro, f, el('div', 'lab', def.label));

  const range = def.max - def.min;
  let val = def.def;
  function show() {
    f.style.setProperty('--p', (val - def.min) / range);
    ro.textContent = fmtVal(def, val);
    f.setAttribute('aria-valuenow', val);
    f.setAttribute('aria-valuetext', ro.textContent);
  }
  function set(v, user) {
    v = Math.min(def.max, Math.max(def.min, v));
    if (def.step) v = Math.round(v / def.step) * def.step;
    if (user && v === val) return;
    val = v;
    show();
    if (user) onChange(v);
  }
  let drag = null;
  f.addEventListener('pointerdown', e => {
    e.preventDefault();
    f.focus();
    f.setPointerCapture(e.pointerId);
    drag = { y: e.clientY, v: val };
  });
  f.addEventListener('pointermove', e => {
    if (!drag) return;
    const h = Math.max(20, f.clientHeight - 14);
    set(drag.v + (drag.y - e.clientY) / h * range * (e.shiftKey ? 0.2 : 1), true);
  });
  const end = () => { if (drag) { drag = null; if (opts.onRelease) opts.onRelease(); } };
  f.addEventListener('pointerup', end);
  f.addEventListener('pointercancel', end);
  f.addEventListener('dblclick', () => set(def.def, true));
  f.addEventListener('wheel', e => {
    e.preventDefault();
    const s = def.step || range / (e.shiftKey ? 400 : 100);
    set(val - Math.sign(e.deltaY) * s, true);
  }, { passive: false });
  f.addEventListener('keydown', e => {
    const s = def.step || range / (e.shiftKey ? 400 : 100);
    let d = 0;
    if (e.key === 'ArrowUp' || e.key === 'ArrowRight') d = s;
    else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') d = -s;
    else if (e.key === 'PageUp') d = s * 10;
    else if (e.key === 'PageDown') d = -s * 10;
    else return;
    e.preventDefault();
    e.stopPropagation();
    set(val + d, true);
  });
  show();
  return { el: wrap, set: v => set(v, false), get: () => val };
}

/* ---------- selector buttons ---------- */
function makeChoice(def, color, onChange) {
  const wrap = el('div', 'ctl choice');
  const grp = el('div', 'btns');
  const btns = def.opts.map((o, i) => {
    const b = el('button', 'btn');
    b.type = 'button';
    b.dataset.color = color;
    b.append(el('span', 'led'), el('span', 'txt', o));
    b.addEventListener('click', () => { set(i); onChange(i); });
    grp.append(b);
    return b;
  });
  wrap.append(grp, el('div', 'lab', def.label));
  function set(i) {
    btns.forEach((b, j) => { b.classList.toggle('on', j === i); b.setAttribute('aria-pressed', String(j === i)); });
  }
  return { el: wrap, set };
}

function makeToggle(def, color, onChange) {
  const wrap = el('div', 'ctl toggle');
  const b = el('button', 'btn');
  b.type = 'button';
  b.dataset.color = color;
  b.setAttribute('aria-label', def.label);
  b.append(el('span', 'led'));
  let val = def.def;
  b.addEventListener('click', () => { set(val ? 0 : 1); onChange(val); });
  wrap.append(el('div', 'readout'), b, el('div', 'lab', def.label));
  function set(v) { val = v ? 1 : 0; b.classList.toggle('on', !!val); b.setAttribute('aria-pressed', String(!!val)); }
  return { el: wrap, set };
}

/* =====================================================================
   BUILD PANEL
   ===================================================================== */
const ui = {};

function onParam(id, v) {
  params[id] = v;
  if (!dirty) { dirty = true; showPatch(); }
  const def = DEFS[id];
  if (def.kind === 'fader') setMsg(`${def.label} ${fmtVal(def, v)}`);
  else if (def.kind === 'choice') setMsg(`${def.label} ${def.opts[v]}`);
  else setMsg(`${def.label} ${v ? 'ON' : 'OFF'}`);
  if (FX_IDS.has(id)) applyFx(false);
  else pushParams();
  if (id === 'assign' || id === 'arpOn') setTimeout(setStatus, 1800);
}

function buildPanel() {
  const panel = $('panel');
  for (const s of SECTIONS) {
    const sec = el('section', 'sec');
    sec.dataset.color = s.color;
    sec.append(el('h2', null, s.title));
    const row = el('div', 'ctls');
    for (const c of s.controls) {
      const cb = v => onParam(c.id, v);
      const ctl = c.kind === 'fader' ? makeFader(c, cb)
        : c.kind === 'choice' ? makeChoice(c, s.color, cb)
        : makeToggle(c, s.color, cb);
      ui[c.id] = ctl;
      row.append(ctl.el);
    }
    sec.append(row);
    panel.append(sec);
  }
}

function loadParams(p) {
  params = { ...DEFAULTS };
  for (const k of Object.keys(DEFAULTS)) if (p[k] !== undefined) params[k] = p[k];
  for (const [id, ctl] of Object.entries(ui)) ctl.set(params[id]);
  applyFx(false);
  if (node) node.port.postMessage({ type: 'params', p: { ...params } });
}

function selectPatch(i) {
  current = i;
  dirty = false;
  loadParams(patches[i]);
  showPatch();
  setStatus();
}

function buildPatchBank() {
  const box = $('patchBtns');
  for (let i = 0; i < 8; i++) {
    const b = el('button', 'pbtn');
    b.type = 'button';
    b.title = `Patch ${i + 1}`;
    b.append(el('span', null, String(i + 1)));
    b.addEventListener('click', () => selectPatch(i));
    box.append(b);
  }
  const flash = btn => { btn.classList.add('flash'); setTimeout(() => btn.classList.remove('flash'), 300); };
  $('writeBtn').addEventListener('click', e => {
    patches[current] = { name: patches[current].name, ...params };
    savePatches();
    dirty = false;
    showPatch();
    setMsg(`WRITTEN TO PATCH ${current + 1}`);
    flash(e.currentTarget);
  });
  $('factoryBtn').addEventListener('click', e => {
    loadParams(FACTORY[current]);
    patches[current] = { ...patches[current], name: FACTORY[current].name };
    dirty = true;
    showPatch();
    setMsg('FACTORY SOUND LOADED · WRITE TO KEEP');
    flash(e.currentTarget);
  });
  $('panicBtn').addEventListener('click', e => {
    send({ type: 'panic' });
    held.clear(); sustained.clear(); refreshKeys();
    setMsg('ALL NOTES OFF');
    flash(e.currentTarget);
  });
}

/* =====================================================================
   NOTES: on-screen keys, computer keys, MIDI
   ===================================================================== */
const LOW = 36, HIGH = 84; // C2 .. C6
const held = new Set();
const sustained = new Set();
let sustainOn = false;
let octave = 4; // computer keys start at C3 (MIDI 48)
const keyEls = new Map();

function noteOn(n, vel = 0.8) {
  if (n < 0 || n > 127) return;
  held.add(n);
  sustained.delete(n);
  send({ type: 'on', note: n, vel });
  refreshKey(n);
}
function noteOff(n) {
  if (!held.has(n)) return;
  held.delete(n);
  if (sustainOn) sustained.add(n);
  else send({ type: 'off', note: n });
  refreshKey(n);
}
function setSustain(on) {
  sustainOn = on;
  if (!on) {
    for (const n of sustained) if (!held.has(n)) send({ type: 'off', note: n });
    sustained.clear();
    refreshKeys();
  }
}
function refreshKey(n) {
  const k = keyEls.get(n);
  if (k) k.classList.toggle('on', held.has(n) || sustained.has(n));
}
function refreshKeys() { for (const n of keyEls.keys()) refreshKey(n); }

const KEYMAP = { a: 0, w: 1, s: 2, e: 3, d: 4, f: 5, t: 6, g: 7, y: 8, h: 9, u: 10, j: 11, k: 12, o: 13, l: 14, p: 15, ';': 16, "'": 17 };
const KEYCHARS = Object.fromEntries(Object.entries(KEYMAP).map(([k, v]) => [v, k.toUpperCase()]));
const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

function buildKeyboard() {
  const kbd = $('kbd');
  const isBlack = n => [1, 3, 6, 8, 10].includes(n % 12);
  const whites = [];
  for (let n = LOW; n <= HIGH; n++) if (!isBlack(n)) whites.push(n);
  const W = 100 / whites.length;
  let wi = 0;
  for (let n = LOW; n <= HIGH; n++) {
    const k = el('div', 'key ' + (isBlack(n) ? 'black' : 'white'));
    k.dataset.note = n;
    if (isBlack(n)) {
      k.style.left = `${wi * W}%`;
      k.style.width = `${W * 0.6}%`;
    } else wi++;
    k.append(el('span', 'klab'));
    kbd.append(k);
    keyEls.set(n, k);
  }
  labelKeys();

  const ptr = new Map();
  const noteAt = (x, y) => {
    const t = document.elementFromPoint(x, y);
    const k = t && t.closest && t.closest('.key');
    return k ? +k.dataset.note : null;
  };
  const velAt = (e, n) => {
    const r = keyEls.get(n).getBoundingClientRect();
    return Math.min(1, Math.max(0.3, 0.35 + 0.65 * (e.clientY - r.top) / r.height));
  };
  kbd.addEventListener('pointerdown', e => {
    const n = noteAt(e.clientX, e.clientY);
    if (n == null) return;
    e.preventDefault();
    kbd.setPointerCapture(e.pointerId);
    ptr.set(e.pointerId, n);
    noteOn(n, velAt(e, n));
  });
  kbd.addEventListener('pointermove', e => {
    if (!ptr.has(e.pointerId)) return;
    const n = noteAt(e.clientX, e.clientY);
    const old = ptr.get(e.pointerId);
    if (n === old) return;
    if (old != null) noteOff(old);
    ptr.set(e.pointerId, n);
    if (n != null) noteOn(n, velAt(e, n));
  });
  const up = e => {
    if (!ptr.has(e.pointerId)) return;
    const n = ptr.get(e.pointerId);
    ptr.delete(e.pointerId);
    if (n != null) noteOff(n);
  };
  kbd.addEventListener('pointerup', up);
  kbd.addEventListener('pointercancel', up);
}

function labelKeys() {
  const base = octave * 12;
  for (const [n, k] of keyEls) {
    const lab = k.querySelector('.klab');
    const off = n - base;
    const ch = KEYCHARS[off];
    if (ch) { lab.textContent = ch; lab.className = 'klab'; }
    else if (n % 12 === 0) { lab.textContent = `C${n / 12 - 1}`; lab.className = 'klab c'; }
    else lab.textContent = '';
  }
}

const downKeys = new Map();
function bindComputerKeys() {
  window.addEventListener('keydown', e => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.target.closest && e.target.closest('input, textarea')) return;
    const key = e.key.toLowerCase();
    ensureAudio();
    if (key === 'z' || key === 'x') {
      if (e.repeat) return;
      octave = Math.max(2, Math.min(7, octave + (key === 'z' ? -1 : 1)));
      labelKeys();
      setStatus();
      return;
    }
    if (!(key in KEYMAP)) return;
    e.preventDefault();
    if (e.repeat || downKeys.has(key)) return;
    const n = octave * 12 + KEYMAP[key];
    downKeys.set(key, n);
    noteOn(n, 0.8);
  });
  window.addEventListener('keyup', e => {
    const key = e.key.toLowerCase();
    if (!downKeys.has(key)) return;
    noteOff(downKeys.get(key));
    downKeys.delete(key);
  });
  window.addEventListener('blur', () => {
    for (const n of downKeys.values()) noteOff(n);
    downKeys.clear();
  });
}

let midiCount = 0;
function bindMidi() {
  if (!navigator.requestMIDIAccess) return;
  navigator.requestMIDIAccess().then(acc => {
    const hook = () => {
      midiCount = 0;
      for (const inp of acc.inputs.values()) { inp.onmidimessage = onMidi; midiCount++; }
      setStatus();
    };
    hook();
    acc.onstatechange = hook;
  }).catch(() => { /* MIDI not allowed */ });
}
function onMidi(e) {
  const [s, d1 = 0, d2 = 0] = e.data;
  const cmd = s & 0xf0;
  if (cmd === 0x90 && d2 > 0) { ensureAudio(); noteOn(d1, d2 / 127); }
  else if (cmd === 0x80 || cmd === 0x90) noteOff(d1);
  else if (cmd === 0xb0) {
    if (d1 === 1) { wheelUi.mod.set(d2 / 127); send({ type: 'mod', v: d2 / 127 }); }
    else if (d1 === 64) setSustain(d2 >= 64);
    else if (d1 === 123 || d1 === 120) send({ type: 'panic' });
  } else if (cmd === 0xe0) {
    const v = (((d2 << 7) | d1) - 8192) / 8192;
    wheelUi.bend.set(v);
    send({ type: 'bend', v });
  }
}

/* ---------- bender + mod ---------- */
const wheelUi = {};
function buildWheels() {
  const box = $('wheels');
  const bendDef = { id: 'bend', label: 'Bend', min: -1, max: 1, def: 0, step: 0, center: true, fmt: v => `${v > 0 ? '+' : ''}${(v * 2).toFixed(1)} st` };
  const modDef = { id: 'modw', label: 'Mod', min: 0, max: 1, def: 0, step: 0, fmt: v => (v * 10).toFixed(1) };
  wheelUi.bend = makeFader(bendDef, v => send({ type: 'bend', v }), {
    onRelease: () => { wheelUi.bend.set(0); send({ type: 'bend', v: 0 }); },
  });
  wheelUi.mod = makeFader(modDef, v => send({ type: 'mod', v }));
  box.append(wheelUi.bend.el, wheelUi.mod.el);
}

/* =====================================================================
   SCOPE
   ===================================================================== */
function startScope() {
  const c = $('scope');
  const g = c.getContext('2d');
  let buf = null;
  const fit = () => {
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.max(1, Math.round(c.clientWidth * dpr));
    c.height = Math.max(1, Math.round(c.clientHeight * dpr));
  };
  fit();
  window.addEventListener('resize', fit);
  const draw = () => {
    requestAnimationFrame(draw);
    const w = c.width, h = c.height;
    g.clearRect(0, 0, w, h);
    g.strokeStyle = 'rgba(255,59,43,.12)';
    g.lineWidth = 1;
    g.beginPath();
    for (let i = 1; i < 8; i++) { const x = Math.round(i * w / 8) + 0.5; g.moveTo(x, 0); g.lineTo(x, h); }
    for (let i = 1; i < 4; i++) { const y = Math.round(i * h / 4) + 0.5; g.moveTo(0, y); g.lineTo(w, y); }
    g.stroke();
    if (!analyser) return;
    if (!buf) buf = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(buf);
    const N = buf.length >> 1;
    let start = 0;
    for (let i = 1; i < N; i++) if (buf[i - 1] < 0 && buf[i] >= 0) { start = i; break; }
    g.strokeStyle = '#ff3b2b';
    g.lineWidth = Math.max(1.5, (window.devicePixelRatio || 1) * 1.4);
    g.shadowColor = 'rgba(255,59,43,.8)';
    g.shadowBlur = 6;
    g.beginPath();
    for (let i = 0; i < N; i++) {
      const x = i / (N - 1) * w;
      const y = h / 2 - buf[start + i] * h * 0.45;
      if (i) g.lineTo(x, y); else g.moveTo(x, y);
    }
    g.stroke();
    g.shadowBlur = 0;
  };
  draw();
}

/* =====================================================================
   BOOT
   ===================================================================== */
buildPanel();
buildPatchBank();
buildWheels();
buildKeyboard();
bindComputerKeys();
bindMidi();
selectPatch(0);
startScope();
document.addEventListener('pointerdown', ensureAudio);
