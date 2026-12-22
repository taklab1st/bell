/*
 * 発表ベル — 学会発表のタイムキープ用ベル
 *
 * しくみの要点
 * - 自動のベルは、時刻が来てから鳴らすのではなく、スタート時に Web Audio の再生時刻として予約する。
 *   ブラウザが裏に回って JavaScript のタイマーが間引かれても、音は予約どおりに鳴る。
 * - 画面の時計は Date.now() から経過時間を計算する（タイマーの呼び出し回数には頼らない）。
 * - 音の時計と実時間がずれたとき（スマホで音が一時停止した等）は、まだ鳴っていないベルを予約し直す。
 */
(() => {
  'use strict';

  // ===== 定数 =====
  const STORE_SETTINGS = 'presentationBell.settings.v2';
  const STORE_SETTINGS_OLD = 'presentationBell.settings.v1';   // 前の版（音量などだけ引き継ぐ）
  const STORE_TIMER = 'presentationBell.timer.v1';
  const MAX_BELLS = 10;
  const MAX_SEC = 99 * 60 + 59;
  const LATE_TOLERANCE = 3;   // 秒。音が止まっていて遅れたベルは、この秒数以内の遅れなら遅れてでも鳴らす
  const DRIFT_LIMIT = 0.15;   // 秒。音の時計と実時間のずれがこれを超えたら予約し直す
  const PHASE_COLORS = ['#eef1f5', '#ffd166', '#ff8f3f', '#ff4d6d', '#c77dff', '#4cc9f0'];
  // プルダウンで選べる時間の設定（秒）。ここに足せば選択肢が増える
  const PRESETS = {
    sotsuken: { name: '卒研発表用設定', bells: [480, 600, 720] },
    shushi: { name: '修士研究発表用設定', bells: [600, 720, 900] },
  };
  const CUSTOM = 'custom';
  const DEFAULTS = Object.freeze({
    preset: 'sotsuken', customBells: [180, 300, 420], volume: 0.85, gap: 0.6, tone: 'desk', view: 'elapsed',
  });
  // 前の版のカスタムの初期値。保存されたカスタムがこれと同じなら、手で変えていないとみなして新しい初期値にする
  const OLD_DEFAULT_CUSTOM = [480, 600, 720];

  // 音色：基本周波数 f0 と、倍音 [周波数比, 大きさ, 減衰の時定数(秒)]
  const TONES = {
    desk: {
      label: '卓上ベル', f0: 2093, click: 0.22,
      partials: [[1, 1, 1.9], [1.0022, 0.55, 1.6], [2.756, 0.34, 0.75], [4.72, 0.14, 0.32], [6.95, 0.05, 0.14]],
    },
    bright: {
      label: '卓上ベル（高め）', f0: 2637, click: 0.26,
      partials: [[1, 1, 1.5], [1.0018, 0.5, 1.3], [2.42, 0.42, 0.6], [3.98, 0.2, 0.28], [5.3, 0.06, 0.12]],
    },
    soft: {
      label: 'ハンドベル', f0: 1318.5, click: 0.1,
      partials: [[1, 1, 2.1], [1.0028, 0.45, 1.9], [3.0, 0.3, 0.9], [2.0, 0.08, 0.5], [5.04, 0.1, 0.35]],
    },
  };

  // ===== 小道具 =====
  const $ = (id) => document.getElementById(id);
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const pad2 = (n) => String(n).padStart(2, '0');
  const fmt = (sec) => {
    const s = Math.max(0, Math.floor(sec + 1e-6));
    return pad2(Math.floor(s / 60)) + ':' + pad2(s % 60);
  };
  const phaseColor = (n) => PHASE_COLORS[Math.min(n, PHASE_COLORS.length - 1)];
  const toHalfWidth = (s) => s.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  const setText = (el, s) => { if (el.textContent !== s) el.textContent = s; };
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // iPhone のマナーモード（消音スイッチ）でも鳴らすための指定（対応ブラウザのみ）
  const hasAudioSession = 'audioSession' in navigator;
  if (hasAudioSession) {
    try { navigator.audioSession.type = 'playback'; } catch (_) { /* 対応していなければ何もしない */ }
  }

  // ===== 設定の読み書き =====
  const readJSON = (key) => {
    try { return JSON.parse(localStorage.getItem(key)); } catch (_) { return null; }
  };
  const cleanBells = (arr) => (Array.isArray(arr)
    ? arr.slice(0, MAX_BELLS).map(Number).filter(Number.isFinite).map((v) => clamp(Math.round(v), 0, MAX_SEC))
    : []);
  const presetBells = (key) => (key === CUSTOM ? settings.customBells : PRESETS[key].bells).slice();
  const defaultSettings = () => ({
    ...DEFAULTS, customBells: DEFAULTS.customBells.slice(), bells: PRESETS[DEFAULTS.preset].bells.slice(),
  });

  function loadSettings() {
    let s = readJSON(STORE_SETTINGS);
    if (!s) {
      // 前の版の保存内容からは、音量・間隔・音色・表示だけを引き継ぐ（ベルの時間は新しい初期設定にする）
      const old = readJSON(STORE_SETTINGS_OLD) || {};
      s = { volume: old.volume, gap: old.gap, tone: old.tone, view: old.view };
    }
    const out = defaultSettings();
    const cb = cleanBells(s.customBells);
    if (cb.length && cb.join() !== OLD_DEFAULT_CUSTOM.join()) out.customBells = cb;
    if (s.preset === CUSTOM || PRESETS[s.preset]) out.preset = s.preset;
    out.bells = (out.preset === CUSTOM ? out.customBells : PRESETS[out.preset].bells).slice();
    if (Number.isFinite(s.volume)) out.volume = clamp(s.volume, 0, 1);
    if (Number.isFinite(s.gap)) out.gap = clamp(s.gap, 0.3, 1.2);
    if (TONES[s.tone]) out.tone = s.tone;
    if (s.view === 'elapsed' || s.view === 'next') out.view = s.view;
    return out;
  }
  function saveSettings() {
    try { localStorage.setItem(STORE_SETTINGS, JSON.stringify(settings)); } catch (_) { /* 保存できなくても動作は続ける */ }
  }

  let settings = loadSettings();

  // ===== タイマーの状態 =====
  const timer = { running: false, startedAt: 0, pausedAt: 0 };
  const elapsed = () => (timer.running ? (Date.now() - timer.startedAt) / 1000 : timer.pausedAt);

  function loadTimer() {
    try {
      const t = JSON.parse(localStorage.getItem(STORE_TIMER));
      if (!t) return;
      if (t.running && Number.isFinite(t.startedAt)) {
        const e = (Date.now() - t.startedAt) / 1000;
        if (e >= 0 && e < 6 * 3600) { timer.running = true; timer.startedAt = t.startedAt; }
      } else if (Number.isFinite(t.pausedAt) && t.pausedAt > 0 && t.pausedAt < 6 * 3600) {
        timer.pausedAt = t.pausedAt;
      }
    } catch (_) { /* 読めなければ初期状態 */ }
  }
  function saveTimer() {
    try {
      localStorage.setItem(STORE_TIMER, JSON.stringify({
        running: timer.running, startedAt: timer.startedAt, pausedAt: timer.pausedAt,
      }));
    } catch (_) { /* 保存できなくても動作は続ける */ }
  }

  // fired: 画面上でそのベルの時刻を過ぎたか ／ played: 音を鳴らした（または見送った）か
  let fired = [];
  let played = [];
  const pending = new Map();   // ベル番号 → { start, end, strikes }（予約済みの音）
  let offset = 0;              // 音の時刻 = 経過時間 + offset
  let needsSchedule = false;
  const stats = { reschedules: 0, lastReason: '', lastDrift: 0 };   // 動作確認用

  // ===== 音 =====
  const volumeGain = (v) => 2 * v * v;

  function makeNoise(ctx) {
    const len = Math.max(1, Math.floor(ctx.sampleRate * 0.04));
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.exp(-i / (len * 0.12));
    return buf;
  }

  // ベルを 1 回打つ音を、時刻 t に予約する
  // 余韻の長さ：打ってから STRIKE_HOLD 秒は自然に減衰させながら鳴らし、そのあと時定数 STRIKE_RELEASE 秒で消す
  // （1 回あたり約 2 秒鳴って、そのあと無音になる）
  const STRIKE_HOLD = 1.3;
  const STRIKE_RELEASE = 0.15;
  const STRIKE_END = STRIKE_HOLD + STRIKE_RELEASE * 8;

  function buildStrike(ctx, dest, t, tone, noise) {
    const nodes = [];
    const sum = tone.partials.reduce((s, p) => s + p[1], 0);
    const scale = 0.6 / sum;
    const damp = ctx.createGain();
    damp.gain.setValueAtTime(1, t);
    damp.gain.setValueAtTime(1, t + STRIKE_HOLD);
    damp.gain.setTargetAtTime(0, t + STRIKE_HOLD, STRIKE_RELEASE);
    damp.connect(dest);
    nodes.push(damp);
    let last = null;
    let lastStop = -1;
    for (const [ratio, amp, decay] of tone.partials) {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = tone.f0 * ratio;
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(amp * scale, t + 0.003);
      g.gain.setTargetAtTime(0, t + 0.003, decay);
      osc.connect(g);
      g.connect(damp);
      osc.onended = () => { osc.disconnect(); g.disconnect(); };
      osc.start(t);
      const stopAt = t + Math.min(STRIKE_END, 0.003 + decay * 7);
      osc.stop(stopAt);
      nodes.push(osc, g);
      if (stopAt > lastStop) { lastStop = stopAt; last = osc; }
    }
    if (last) last.addEventListener('ended', () => damp.disconnect());
    if (noise && tone.click > 0) {   // 打った瞬間の「カッ」という音
      const src = ctx.createBufferSource();
      const bp = ctx.createBiquadFilter();
      const g = ctx.createGain();
      src.buffer = noise;
      bp.type = 'bandpass';
      bp.frequency.value = tone.f0 * 1.8;
      bp.Q.value = 0.8;
      g.gain.value = tone.click;
      src.connect(bp); bp.connect(g); g.connect(dest);
      src.onended = () => { src.disconnect(); bp.disconnect(); g.disconnect(); };
      src.start(t);
      nodes.push(src, bp, g);
    }
    return nodes;
  }

  function cancelStrike(strike) {
    for (const n of strike.nodes) {
      try { if (n.stop) n.stop(0); } catch (_) { /* 既に止まっている */ }
      try { n.disconnect(); } catch (_) { /* 既に外れている */ }
    }
  }

  let silentEl = null;
  function ensureSilentLoop() {
    // 古い iPhone 向け：無音の音声を流しておくと、マナーモードでも Web Audio が鳴る
    if (!silentEl) {
      const sr = 8000, n = 4000;
      const buf = new ArrayBuffer(44 + n);
      const v = new DataView(buf);
      const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
      w(0, 'RIFF'); v.setUint32(4, 36 + n, true); w(8, 'WAVE'); w(12, 'fmt ');
      v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
      v.setUint32(24, sr, true); v.setUint32(28, sr, true); v.setUint16(32, 1, true); v.setUint16(34, 8, true);
      w(36, 'data'); v.setUint32(40, n, true);
      for (let i = 0; i < n; i++) v.setUint8(44 + i, 128);
      silentEl = new Audio(URL.createObjectURL(new Blob([buf], { type: 'audio/wav' })));
      silentEl.loop = true;
      silentEl.setAttribute('playsinline', '');
    }
    if (silentEl.paused) {
      const p = silentEl.play();
      if (p && p.catch) p.catch(() => {});
    }
  }

  const audio = {
    ctx: null,
    bus: null,
    noise: null,
    ensure() {
      if (this.ctx) return this.ctx;
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      try { this.ctx = new AC({ latencyHint: 'interactive' }); } catch (_) { this.ctx = new AC(); }
      const ctx = this.ctx;
      const comp = ctx.createDynamicsCompressor();   // 重なっても割れず、遠くまで聞こえるように
      comp.threshold.value = -14;
      comp.knee.value = 8;
      comp.ratio.value = 5;
      comp.attack.value = 0.002;
      comp.release.value = 0.3;
      this.bus = ctx.createGain();
      this.bus.gain.value = volumeGain(settings.volume);
      this.bus.connect(comp);
      comp.connect(ctx.destination);
      this.noise = makeNoise(ctx);
      ctx.onstatechange = () => tick();
      return ctx;
    },
    running() { return !!this.ctx && this.ctx.state === 'running'; },
    // ユーザーの操作（クリック・タップ・キー）の中で呼ぶ。音を出せる状態にする
    unlock() {
      const ctx = this.ensure();
      if (!ctx) return;
      if (ctx.state !== 'running') {
        const p = ctx.resume();
        if (p && p.catch) p.catch(() => {});
        try {
          const src = ctx.createBufferSource();
          src.buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
          src.connect(ctx.destination);
          src.start(0);
        } catch (_) { /* 何もしない */ }
      }
      if (isIOS && !hasAudioSession) ensureSilentLoop();
    },
    setVolume(v) {
      if (this.ctx) this.bus.gain.setTargetAtTime(volumeGain(v), this.ctx.currentTime, 0.02);
    },
    // 時刻 start から count 回打つ
    ring(start, count) {
      const ctx = this.ensure();
      if (!ctx) return [];
      const tone = TONES[settings.tone] || TONES.desk;
      const strikes = [];
      for (let k = 0; k < count; k++) {
        const t = start + k * settings.gap;
        strikes.push({ t, nodes: buildStrike(ctx, this.bus, t, tone, this.noise) });
      }
      return strikes;
    },
    ringNow(count) {
      const ctx = this.ensure();
      if (!ctx) return;
      this.ring(ctx.currentTime + 0.01, count);
    },
  };

  // ===== ベルの予約 =====
  // inProgress=true なら鳴り始めたベルの残りの打音も取り消す（リセットや設定変更のとき）
  function cancelPending(inProgress) {
    const now = audio.ctx ? audio.ctx.currentTime : 0;
    for (const [i, p] of pending) {
      const started = p.start <= now + 0.05;
      if (!started) {
        p.strikes.forEach(cancelStrike);
        pending.delete(i);
      } else if (inProgress) {
        p.strikes.filter((s) => s.t > now + 0.03).forEach(cancelStrike);
        pending.delete(i);
      }
    }
  }

  function rescheduleAudio() {
    if (!audio.running()) { needsSchedule = true; return; }
    needsSchedule = false;
    cancelPending(false);
    if (!timer.running) return;
    const now = audio.ctx.currentTime;
    const e = elapsed();
    offset = now - e;
    settings.bells.forEach((t, i) => {
      if (played[i] || pending.has(i)) return;
      let start = t + offset;
      if (start < now + 0.03) {
        if (now - start > LATE_TOLERANCE) { played[i] = true; return; }   // 遅れすぎたものは鳴らさない
        start = now + 0.03;
      }
      const strikes = audio.ring(start, i + 1);
      pending.set(i, { start, end: start + i * settings.gap, strikes });
    });
  }

  // ===== 画面の要素 =====
  const rootStyle = document.documentElement.style;
  const el = {
    clockLabel: $('clockLabel'), clockTime: $('clockTime'), clockSub: $('clockSub'),
    fill: $('timelineFill'), markers: $('timelineMarkers'),
    startBtn: $('startBtn'), resetBtn: $('resetBtn'), bellBtn: $('bellBtn'), focusBtn: $('focusBtn'),
    bellList: $('bellList'), addBell: $('addBell'), orderWarn: $('orderWarn'),
    volume: $('volume'), volumeOut: $('volumeOut'), gap: $('gap'), gapOut: $('gapOut'),
    tone: $('tone'), toneTest: $('toneTest'), audioWarn: $('audioWarn'), wakeStatus: $('wakeStatus'),
    resetSettings: $('resetSettings'), flash: $('flash'), toast: $('toast'),
    preset: $('preset'), presetQuick: $('presetQuick'), settings: $('settings'),
    adjustBtn: $('adjustBtn'), adjust: $('adjustDialog'), adjustForm: $('adjustForm'),
    adjMm: $('adjMm'), adjSs: $('adjSs'), adjNow: $('adjNow'), adjApply: $('adjApply'), adjCancel: $('adjCancel'),
  };

  // ===== 操作 =====
  function start() {
    audio.unlock();
    wake.request();
    if (timer.running) return;
    timer.startedAt = Date.now() - timer.pausedAt * 1000;
    timer.running = true;
    saveTimer();
    needsSchedule = true;
    tick();
  }
  function pause() {
    if (!timer.running) return;
    timer.pausedAt = elapsed();
    timer.running = false;
    cancelPending(false);
    saveTimer();
    tick();
  }
  function reset() {
    timer.running = false;
    timer.pausedAt = 0;
    cancelPending(true);
    fired = settings.bells.map(() => false);
    played = settings.bells.map(() => false);
    saveTimer();
    tick();
  }
  function toggleStart() { if (timer.running) pause(); else start(); }

  // 経過時間を指定の秒数にする（スタートの押し忘れ・計測のずれを直す）。
  // その時間より前のベルは「済み」にして鳴らさない。計測中なら計測を続ける
  function setElapsed(sec) {
    sec = clamp(Math.round(sec), 0, MAX_SEC);
    cancelPending(true);
    if (timer.running) timer.startedAt = Date.now() - sec * 1000;
    else timer.pausedAt = sec;
    fired = settings.bells.map((t) => t < sec);
    played = fired.slice();
    needsSchedule = true;
    saveTimer();
    tick();
  }

  // ===== 時間合わせの画面 =====
  const adjValue = () => clamp((parseInt(el.adjMm.value || '0', 10) || 0) * 60 + (parseInt(el.adjSs.value || '0', 10) || 0), 0, MAX_SEC);
  function setAdjValue(sec) {
    sec = clamp(sec, 0, MAX_SEC);
    el.adjMm.value = String(Math.floor(sec / 60));
    el.adjSs.value = pad2(sec % 60);
  }
  function openAdjust() {
    if (el.adjust.open) return;
    setAdjValue(Math.floor(elapsed()));
    setText(el.adjApply, timer.running ? 'この時間に合わせる' : 'この時間からスタート');
    renderAdjustNow(elapsed());
    if (typeof el.adjust.showModal === 'function') el.adjust.showModal();
    else el.adjust.setAttribute('open', '');
    // PC では分の欄をすぐ入力できるようにする（スマホではキーボードが勝手に出ないようにする）
    if (window.matchMedia && window.matchMedia('(hover: hover) and (pointer: fine)').matches) {
      el.adjMm.focus();
      el.adjMm.select();
    }
  }
  function closeAdjust() {
    if (typeof el.adjust.close === 'function') el.adjust.close();
    else el.adjust.removeAttribute('open');
  }
  function renderAdjustNow(e) {
    setText(el.adjNow, `いまの経過時間：${fmt(e)}${timer.running ? '（計測中）' : '（止まっています）'}`);
  }
  el.adjustBtn.addEventListener('click', openAdjust);
  el.adjCancel.addEventListener('click', closeAdjust);
  // 画面の外側（暗い部分）を押したら閉じる。内側の余白を押しても閉じないよう、押した位置で判定する
  el.adjust.addEventListener('click', (ev) => {
    if (ev.target !== el.adjust || !ev.clientX && !ev.clientY) return;
    const r = el.adjust.getBoundingClientRect();
    if (ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom) closeAdjust();
  });
  for (const b of el.adjust.querySelectorAll('[data-step]')) {
    b.addEventListener('click', () => setAdjValue(adjValue() + Number(b.dataset.step)));
  }
  for (const inp of [el.adjMm, el.adjSs]) {
    inp.addEventListener('input', () => {
      const v = toHalfWidth(inp.value).replace(/\D/g, '').slice(0, 2);
      if (v !== inp.value) inp.value = v;
    });
    inp.addEventListener('focus', () => inp.select());
  }
  el.adjustForm.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const sec = adjValue();
    const wasRunning = timer.running;
    setElapsed(sec);
    if (!wasRunning) start();
    closeAdjust();
  });
  function requestReset() {
    if (timer.running && !window.confirm('計測中です。リセットしますか？')) return;
    reset();
  }

  let lastPointerRing = -1e9;
  function manualRing() {
    audio.unlock();
    wake.request();
    audio.ringNow(1);
    animateBell();
  }

  // ベルの時間を手で変えたとき（入力・追加・削除）：カスタムの設定として保存する
  function bellsEdited(structural) {
    settings.preset = CUSTOM;
    settings.customBells = settings.bells.slice();
    onBellsChanged(structural);
  }

  // プルダウンで設定を選んだとき
  function applyPreset(key) {
    if (key !== CUSTOM && !PRESETS[key]) return;
    settings.preset = key;
    settings.bells = presetBells(key);
    onBellsChanged(true);
  }

  // ベルの時間を変えたとき：今の経過時間より前のベルは「済み」、後のベルは予約し直す
  function onBellsChanged(structural) {
    cancelPending(true);
    const e = elapsed();
    fired = settings.bells.map((t) => t < e);
    played = fired.slice();
    needsSchedule = true;
    saveSettings();
    if (structural) renderBellList();
    renderMarkers();
    renderPresetSelects();
    renderOrderWarn();
    tick();
  }

  // ===== 自動ベルの合図（画面） =====
  let animTimer = 0;
  function animateBell() {
    const b = el.bellBtn;
    b.classList.remove('ring');
    void b.offsetWidth;   // アニメーションを最初からやり直す
    b.classList.add('ring');
    clearTimeout(animTimer);
    animTimer = setTimeout(() => b.classList.remove('ring'), 900);
  }

  let toastTimer = 0;
  function announceBell(i) {
    const n = i + 1;
    const color = phaseColor(n);
    for (let k = 0; k < n; k++) setTimeout(animateBell, k * settings.gap * 1000);
    if (!reduceMotion) {
      el.flash.style.setProperty('--flash', color);
      el.flash.classList.remove('go');
      void el.flash.offsetWidth;
      el.flash.classList.add('go');
    }
    el.toast.style.setProperty('--c', color);
    el.toast.innerHTML = `<span class="dots">${'<i></i>'.repeat(n)}</span>第${n}ベル`;
    el.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.toast.classList.remove('show'), 3500);
  }

  // ===== 毎フレームの処理 =====
  let audioDownSince = 0;
  function tick() {
    const e = elapsed();
    if (timer.running) {
      settings.bells.forEach((t, i) => {
        if (!fired[i] && e >= t) {
          fired[i] = true;
          if (e - t < 5) announceBell(i);
        }
      });
      if (audio.running()) {
        const now = audio.ctx.currentTime;
        for (const [i, p] of pending) {
          if (now >= p.start) played[i] = true;
          if (now > p.end + 0.5) pending.delete(i);
        }
        const drift = now - (e + offset);
        if (needsSchedule || Math.abs(drift) > DRIFT_LIMIT) {
          stats.reschedules++;
          stats.lastReason = needsSchedule ? 'request' : 'drift';
          stats.lastDrift = drift;
          rescheduleAudio();
        }
      } else {
        needsSchedule = true;
      }
    }
    render(e);
  }

  let lastColor = '';
  let lastTitle = '';
  function render(e) {
    const bells = settings.bells;
    const nFired = fired.reduce((a, f) => a + (f ? 1 : 0), 0);
    const color = phaseColor(nFired);
    if (color !== lastColor) {
      rootStyle.setProperty('--phase', color);
      rootStyle.setProperty('--tint', nFired ? '14%' : '0%');
      lastColor = color;
    }
    const state = timer.running ? 'running' : (e > 0 ? 'paused' : 'idle');
    if (document.body.dataset.state !== state) document.body.dataset.state = state;

    let next = -1;
    for (let i = 0; i < bells.length; i++) {
      if (!fired[i] && (next < 0 || bells[i] < bells[next])) next = i;
    }
    let last = 0;
    for (let i = 1; i < bells.length; i++) if (bells[i] >= bells[last]) last = i;

    let label, big, sub;
    if (settings.view === 'next') {
      label = next >= 0 ? `第${next + 1}ベルまで` : `第${last + 1}ベルからの超過`;
      big = next >= 0 ? fmt(Math.ceil(bells[next] - e - 1e-6)) : '+' + fmt(e - bells[last]);
      sub = `経過時間 ${fmt(e)}`;
    } else {
      label = '経過時間';
      big = fmt(e);
      sub = next >= 0
        ? `次：第${next + 1}ベル（${next + 1}回）まで ${fmt(Math.ceil(bells[next] - e - 1e-6))}`
        : `第${last + 1}ベルから +${fmt(e - bells[last])}`;
    }
    if (state === 'paused') label += '（一時停止中）';
    setText(el.clockLabel, label);
    setText(el.clockTime, big);
    setText(el.clockSub, sub);

    const title = state === 'idle' ? '発表ベル' : `${big} 発表ベル`;
    if (title !== lastTitle) { document.title = title; lastTitle = title; }

    const span = spanOf(bells);
    const w = (Math.min(e / span, 1) * 100).toFixed(2) + '%';
    if (el.fill.style.width !== w) el.fill.style.width = w;

    setText(el.startBtn, timer.running ? '一時停止' : (e > 0 ? '再開' : 'スタート'));
    el.startBtn.classList.toggle('is-running', timer.running);
    el.resetBtn.disabled = !timer.running && e === 0;
    if (el.adjust.open) renderAdjustNow(e);

    // 計測中なのに音が出せない状態が続いたら知らせる
    const down = timer.running && !audio.running();
    if (down && !audioDownSince) audioDownSince = Date.now();
    if (!down) audioDownSince = 0;
    el.audioWarn.hidden = !(down && Date.now() - audioDownSince > 1200);
  }

  const spanOf = (bells) => Math.max(...bells, 0) * 1.08 || 60;

  // ===== ベルの一覧 =====
  function renderBellList() {
    const list = el.bellList;
    list.textContent = '';
    const n = settings.bells.length;
    settings.bells.forEach((t, i) => {
      const k = i + 1;
      const li = document.createElement('li');
      li.className = 'bell-row';
      li.dataset.i = String(i);
      li.style.setProperty('--c', phaseColor(k));
      li.innerHTML = `
        <div class="bell-name">
          <strong>第${k}ベル</strong>
          <small>${k <= 5 ? `<span class="dots">${'<i></i>'.repeat(k)}</span>` : ''}${k}回</small>
        </div>
        <div class="time-field">
          <input class="mm" type="text" inputmode="numeric" enterkeyhint="done" autocomplete="off"
            maxlength="2" aria-label="第${k}ベルの分" value="${Math.floor(t / 60)}"><span>分</span>
          <input class="ss" type="text" inputmode="numeric" enterkeyhint="done" autocomplete="off"
            maxlength="2" aria-label="第${k}ベルの秒" value="${pad2(t % 60)}"><span>秒</span>
        </div>
        <button class="icon-btn test" type="button" title="試し鳴らし（${k}回）" aria-label="第${k}ベルを試し鳴らし">▶</button>
        <button class="icon-btn del" type="button" title="このベルを削除" aria-label="第${k}ベルを削除"${n <= 1 ? ' disabled' : ''}>✕</button>`;
      list.appendChild(li);
    });
    el.addBell.disabled = n >= MAX_BELLS;
  }

  // プルダウンの項目名：「卒研発表用設定（8・10・12分）」のように時間も添える
  function timesLabel(bells) {
    const shown = bells.slice(0, 5);
    const wholeMin = shown.every((t) => t % 60 === 0);
    const parts = shown.map((t) => (wholeMin ? String(t / 60) : `${Math.floor(t / 60)}:${pad2(t % 60)}`));
    return parts.join('・') + (wholeMin ? '分' : '') + (bells.length > 5 ? '…' : '');
  }
  function presetLabel(key) {
    return key === CUSTOM
      ? `カスタム（${timesLabel(settings.customBells)}）`
      : `${PRESETS[key].name}（${timesLabel(PRESETS[key].bells)}）`;
  }
  const presetKeys = () => [...Object.keys(PRESETS), CUSTOM];
  function buildPresetOptions() {
    for (const sel of [el.preset, el.presetQuick]) {
      sel.textContent = '';
      for (const key of presetKeys()) {
        const o = document.createElement('option');
        o.value = key;
        sel.appendChild(o);
      }
    }
  }
  function renderPresetSelects() {
    for (const sel of [el.preset, el.presetQuick]) {
      for (const o of sel.options) setText(o, presetLabel(o.value));
      if (sel.value !== settings.preset) sel.value = settings.preset;
    }
  }

  function renderMarkers() {
    const span = spanOf(settings.bells);
    el.markers.textContent = '';
    settings.bells.forEach((t, i) => {
      const m = document.createElement('div');
      m.className = 'marker';
      m.style.left = (t / span * 100).toFixed(2) + '%';
      m.style.setProperty('--c', phaseColor(i + 1));
      const s = document.createElement('span');
      s.textContent = String(i + 1);
      m.appendChild(s);
      el.markers.appendChild(m);
    });
  }

  function renderOrderWarn() {
    const b = settings.bells;
    const bad = [];
    for (let i = 1; i < b.length; i++) if (b[i] <= b[i - 1]) bad.push(i);
    el.orderWarn.hidden = bad.length === 0;
    if (bad.length) {
      el.orderWarn.textContent = bad.map((i) => `第${i + 1}ベルが第${i}ベルより前（または同じ時間）です。`).join(' ') +
        ' このままでも、それぞれ設定した時間に鳴ります。';
    }
  }

  function commitRow(li) {
    const i = Number(li.dataset.i);
    const mmEl = li.querySelector('.mm');
    const ssEl = li.querySelector('.ss');
    const mm = parseInt(mmEl.value || '0', 10) || 0;
    const ss = parseInt(ssEl.value || '0', 10) || 0;
    const total = clamp(mm * 60 + ss, 0, MAX_SEC);
    mmEl.value = String(Math.floor(total / 60));
    ssEl.value = pad2(total % 60);
    if (settings.bells[i] === total) return;
    settings.bells[i] = total;
    bellsEdited(false);
  }

  el.bellList.addEventListener('input', (ev) => {
    const t = ev.target;
    if (!t.matches('input')) return;
    const v = toHalfWidth(t.value).replace(/\D/g, '').slice(0, 2);
    if (v !== t.value) t.value = v;
  });
  el.bellList.addEventListener('change', (ev) => {
    if (ev.target.matches('input')) commitRow(ev.target.closest('li'));
  });
  el.bellList.addEventListener('focusin', (ev) => {
    if (ev.target.matches('input')) ev.target.select();
  });
  el.bellList.addEventListener('keydown', (ev) => {
    const t = ev.target;
    if (!t.matches('input')) return;
    if (ev.key === 'Enter') { t.blur(); return; }
    if (ev.key === 'ArrowUp' || ev.key === 'ArrowDown') {
      ev.preventDefault();
      const isSec = t.classList.contains('ss');
      const cur = parseInt(t.value || '0', 10) || 0;
      const v = clamp(cur + (ev.key === 'ArrowUp' ? 1 : -1), 0, isSec ? 59 : 99);
      t.value = isSec ? pad2(v) : String(v);
      commitRow(t.closest('li'));
    }
  });
  el.bellList.addEventListener('click', (ev) => {
    const btn = ev.target.closest('button');
    if (!btn) return;
    const i = Number(btn.closest('li').dataset.i);
    if (btn.classList.contains('test')) {
      audio.unlock();
      audio.ringNow(i + 1);
      for (let k = 0; k <= i; k++) setTimeout(animateBell, k * settings.gap * 1000);
    } else if (btn.classList.contains('del')) {
      if (settings.bells.length <= 1) return;
      settings.bells.splice(i, 1);
      bellsEdited(true);
    }
  });
  el.addBell.addEventListener('click', () => {
    if (settings.bells.length >= MAX_BELLS) return;
    const lastT = settings.bells[settings.bells.length - 1] || 0;
    settings.bells.push(clamp(lastT + 60, 0, MAX_SEC));
    bellsEdited(true);
  });

  // ===== 音と表示の設定 =====
  for (const [key, t] of Object.entries(TONES)) {
    const o = document.createElement('option');
    o.value = key;
    o.textContent = t.label;
    el.tone.appendChild(o);
  }
  function applySettingsToUI() {
    el.volume.value = String(Math.round(settings.volume * 100));
    el.volumeOut.textContent = el.volume.value + '%';
    el.gap.value = String(Math.round(settings.gap * 100));
    el.gapOut.textContent = settings.gap.toFixed(2) + '秒';
    el.tone.value = settings.tone;
    for (const r of document.querySelectorAll('input[name="view"]')) r.checked = r.value === settings.view;
  }
  el.volume.addEventListener('input', () => {
    settings.volume = Number(el.volume.value) / 100;
    el.volumeOut.textContent = el.volume.value + '%';
    audio.setVolume(settings.volume);
    saveSettings();
  });
  el.volume.addEventListener('change', () => { audio.unlock(); audio.ringNow(1); animateBell(); });
  el.gap.addEventListener('input', () => {
    settings.gap = Number(el.gap.value) / 100;
    el.gapOut.textContent = settings.gap.toFixed(2) + '秒';
    saveSettings();
    if (timer.running) { cancelPending(false); needsSchedule = true; }
  });
  el.gap.addEventListener('change', () => { audio.unlock(); audio.ringNow(3); });
  el.tone.addEventListener('change', () => {
    settings.tone = el.tone.value;
    saveSettings();
    if (timer.running) { cancelPending(false); needsSchedule = true; }
    audio.unlock();
    audio.ringNow(1);
    animateBell();
  });
  el.toneTest.addEventListener('click', () => { audio.unlock(); audio.ringNow(1); animateBell(); });
  for (const r of document.querySelectorAll('input[name="view"]')) {
    r.addEventListener('change', () => {
      if (!r.checked) return;
      settings.view = r.value;
      saveSettings();
      tick();
    });
  }
  el.resetSettings.addEventListener('click', () => {
    if (!window.confirm('ベルの時間・音量・音色などを初期状態に戻しますか？')) return;
    settings = defaultSettings();
    applySettingsToUI();
    audio.setVolume(settings.volume);
    onBellsChanged(true);
  });

  // ===== ボタン =====
  el.startBtn.addEventListener('click', toggleStart);
  el.resetBtn.addEventListener('click', requestReset);
  el.audioWarn.addEventListener('click', () => { audio.unlock(); tick(); });
  el.preset.addEventListener('change', () => applyPreset(el.preset.value));
  // スマホでベルの下のプルダウンから「カスタム」を選んだら、時間を変える欄へ移る
  el.presetQuick.addEventListener('change', () => {
    applyPreset(el.presetQuick.value);
    if (settings.preset === CUSTOM) {
      el.settings.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
    }
  });

  // ベルの絵：押した瞬間に鳴らす（click を待つと遅れるため pointerdown を使う）
  el.bellBtn.addEventListener('pointerdown', (ev) => {
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;
    ev.preventDefault();
    lastPointerRing = performance.now();
    manualRing();
  });
  // キーボードの Enter や読み上げソフトでの操作（pointerdown を伴わない click）
  el.bellBtn.addEventListener('click', () => {
    if (performance.now() - lastPointerRing < 1000) return;
    manualRing();
  });
  el.bellBtn.addEventListener('contextmenu', (ev) => ev.preventDefault());

  // どこかを操作したら、音と画面消灯防止を有効にする
  for (const type of ['pointerdown', 'pointerup', 'touchend', 'click', 'keydown']) {
    document.addEventListener(type, () => { audio.unlock(); wake.request(); }, { capture: true, passive: true });
  }

  // ===== キーボード =====
  function isTypingTarget(t) {
    if (!t || !t.tagName) return false;
    if (t.tagName === 'INPUT') return t.type !== 'range' && t.type !== 'radio';
    return t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || !!t.isContentEditable;
  }

  window.addEventListener('keydown', (ev) => {
    if (ev.isComposing || ev.ctrlKey || ev.metaKey || ev.altKey) return;
    const code = ev.code;
    const key = ev.key;
    if (code === 'Space' || key === ' ' || key === 'Spacebar' || code === 'KeyB' || key === 'b' || key === 'B') {
      ev.preventDefault();   // ページのスクロールやボタンの誤作動を止める
      if (!ev.repeat) manualRing();
      return;
    }
    if (el.adjust.open || isTypingTarget(ev.target)) return;
    if (code === 'KeyS' || key === 's' || key === 'S') {
      ev.preventDefault();
      if (!ev.repeat) toggleStart();
    } else if (code === 'KeyR' || key === 'r' || key === 'R') {
      ev.preventDefault();
      if (!ev.repeat) requestReset();
    } else if (code === 'KeyT' || key === 't' || key === 'T') {
      ev.preventDefault();
      if (!ev.repeat) openAdjust();
    } else if (code === 'KeyF' || key === 'f' || key === 'F') {
      ev.preventDefault();
      if (!ev.repeat) setFocus(!document.body.classList.contains('focus'));
    } else if (key === 'Escape' && document.body.classList.contains('focus')) {
      setFocus(false);
    }
  });
  // Space を離したときにボタンが押されたことにならないようにする
  window.addEventListener('keyup', (ev) => {
    if (ev.code === 'Space' || ev.key === ' ') ev.preventDefault();
  });

  // ===== 大きく表示（全画面） =====
  function setFocus(on) {
    document.body.classList.toggle('focus', on);
    el.focusBtn.textContent = on ? '元に戻す' : '大きく表示';
    el.focusBtn.setAttribute('aria-pressed', String(on));
    const d = document.documentElement;
    const req = d.requestFullscreen || d.webkitRequestFullscreen;
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    const exit = document.exitFullscreen || document.webkitExitFullscreen;
    try {
      if (on && req && !fsEl) {
        const p = req.call(d);
        if (p && p.catch) p.catch(() => {});
      } else if (!on && fsEl && exit) {
        const p = exit.call(document);
        if (p && p.catch) p.catch(() => {});
      }
    } catch (_) { /* 全画面にできない端末では表示の切り替えだけ行う */ }
  }
  el.focusBtn.addEventListener('click', () => setFocus(!document.body.classList.contains('focus')));
  const onFsChange = () => {
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    if (!fsEl && document.body.classList.contains('focus')) setFocus(false);
  };
  document.addEventListener('fullscreenchange', onFsChange);
  document.addEventListener('webkitfullscreenchange', onFsChange);

  // ===== 画面の自動消灯を防ぐ =====
  const wake = {
    lock: null,
    busy: false,
    supported: 'wakeLock' in navigator,
    async request() {
      if (!this.supported || this.lock || this.busy || document.visibilityState !== 'visible') return;
      this.busy = true;
      try {
        this.lock = await navigator.wakeLock.request('screen');
        this.lock.addEventListener('release', () => { this.lock = null; renderWake(); });
      } catch (_) {
        /* 許可されなかった。次の操作でまた試す */
      } finally {
        this.busy = false;
        renderWake();
      }
    },
  };
  function renderWake() {
    let s;
    if (!wake.supported) s = 'このブラウザでは画面の自動消灯を止められません。端末の設定で自動ロックまでの時間を長くしてください。';
    else if (wake.lock) s = '画面が自動で消えないようにしています。';
    else s = '画面に触れると、画面が自動で消えないようにします。';
    setText(el.wakeStatus, s);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      wake.request();
      if (audio.ctx && audio.ctx.state !== 'running') {
        const p = audio.ctx.resume();
        if (p && p.catch) p.catch(() => {});
      }
    }
    tick();
  });
  window.addEventListener('pageshow', () => tick());

  // ===== 起動 =====
  loadTimer();
  {
    const e = elapsed();
    fired = settings.bells.map((t) => (timer.running || e > 0) && t < e);
    played = fired.slice();
    needsSchedule = timer.running;
  }
  applySettingsToUI();
  renderBellList();
  renderMarkers();
  buildPresetOptions();
  renderPresetSelects();
  renderOrderWarn();
  renderWake();
  tick();
  setInterval(tick, 100);

  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    window.addEventListener('load', () => { navigator.serviceWorker.register('sw.js').catch(() => {}); });
  }

  // 動作確認用（ブラウザの開発者ツールから状態を見るため）
  window.__presentationBell = {
    TONES, buildStrike, makeNoise, volumeGain, stats,
    state: () => ({
      elapsed: elapsed(), running: timer.running, fired: fired.slice(), played: played.slice(),
      pending: [...pending.keys()], audioState: audio.ctx ? audio.ctx.state : 'none', settings,
    }),
  };
})();
