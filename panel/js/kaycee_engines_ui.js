/* ============================================================
   Kaycee Flow — Multi-Model Easing UI, Playhead Sync, Preview
                 & Kaycee-CEP Theme Controller
   Integrates cleanly alongside Flow v1.5.2 (panel.js + main.jsx)
   ============================================================ */
(function () {
  'use strict';

  var csInterface = (typeof CSInterface === 'function') ? new CSInterface() : null;
  var hasCEP = !!window.__adobe_cep__;
  var nodeReq = (typeof window.require === 'function') ? window.require : null;
  var nFs = nodeReq ? nodeReq('fs') : null;
  var nPath = nodeReq ? nodeReq('path') : null;
  var nOs = nodeReq ? nodeReq('os') : null;
  var nCp = nodeReq ? nodeReq('child_process') : null;

  var MODEL_COLORS = {
    bezier:  '#60a5fa',
    elastic: '#38bdf8',
    bounce:  '#34d399',
    steps:   '#c084fc',
    custom:  '#fb923c'
  };

  var DEFAULT_CUSTOM_ANCHORS = [
    { x: 0.00, y: 0.00, cx1: 0.00, cy1: 0.00, cx2: 0.14, cy2: 0.72 },
    { x: 0.36, y: 0.92, cx1: 0.24, cy1: 0.92, cx2: 0.48, cy2: 0.92 },
    { x: 0.66, y: 0.28, cx1: 0.56, cy1: 0.56, cx2: 0.80, cy2: 0.14 },
    { x: 1.00, y: 1.00, cx1: 0.88, cy1: 1.00, cx2: 1.00, cy2: 1.00 }
  ];

  var state = {
    activeModel: 'bezier',
    outputMode: 'bake',
    playheadSync: true,
    playheadT: null,
    playheadTimeStr: 'AE',
    shiftSnap: true,
    shiftDown: false,
    altDown: false,
    yMin: -0.1,
    yMax: 1.1,
    bezier: [0.42, 0.0, 0.58, 1.0],
    elastic: { amplitude: 1.0, frequency: 3.0, decay: 3.8, isMirrored: false },
    bounce:  { bounces: 3, stiffness: 0.55, isMirrored: false },
    steps:   { count: 8, position: 'end', isMirrored: false },
    custom:  { points: JSON.parse(JSON.stringify(DEFAULT_CUSTOM_ANCHORS)), isMirrored: false },
    dragTarget: null,
    snapGuide: null,
    previewRaf: null,
    previewProgress: 0,
    userPresets: []
  };

  function el(id) { return document.getElementById(id); }

  function setStatusToast(msg, kind) {
    var toast = el('kc-status-toast');
    if (!toast) return;
    toast.textContent = msg;
    toast.className = 'kc-status-line' + (kind === 'ok' ? ' ok' : (kind === 'err' ? ' err' : ''));
  }

  // ── Load Companion JSX Engine ─────────────────────────────────

  function loadExtendScriptEngines() {
    var dot = el('kc-ae-dot');
    if (!hasCEP || !csInterface) {
      if (dot) dot.classList.add('offline');
      return;
    }
    try {
      var extPath = csInterface.getSystemPath(SystemPath.EXTENSION);
      var jsxPath = (extPath + '/panel/jsx/kaycee_engines.jsx').replace(/\\/g, '/');
      csInterface.evalScript('$.evalFile(' + JSON.stringify(jsxPath) + '); kc_ping();', function (res) {
        try {
          var parsed = JSON.parse(res);
          if (parsed && parsed.ok) {
            if (dot) dot.classList.remove('offline');
            if (parsed.activeComp) setStatusToast('Synced · ' + parsed.activeComp, 'ok');
            return;
          }
        } catch (e) {}
        if (dot) dot.classList.add('offline');
      });
    } catch (e) {
      if (dot) dot.classList.add('offline');
    }
  }

  function runKcJSX(expr, cb) {
    if (!hasCEP || !csInterface) {
      setStatusToast('AE offline · Preview active', 'err');
      if (cb) cb(null);
      return;
    }
    csInterface.evalScript(expr, function (res) {
      try {
        var obj = JSON.parse(res);
        if (cb) cb(obj);
      } catch (e) {
        if (cb) cb({ ok: false, error: res || 'ExtendScript error' });
      }
    });
  }

  // ── Pure Mathematical Curve Evaluators ────────────────────────

  function evalCubicBezier(x, p1x, p1y, p2x, p2y) {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    var lo = 0, hi = 1, t = x;
    for (var i = 0; i < 16; i++) {
      var mt = 1 - t;
      var bx = 3 * mt * mt * t * p1x + 3 * mt * t * t * p2x + t * t * t;
      if (Math.abs(bx - x) < 0.0004) break;
      if (bx < x) lo = t; else hi = t;
      t = (lo + hi) * 0.5;
    }
    var mt2 = 1 - t;
    return 3 * mt2 * mt2 * t * p1y + 3 * mt2 * t * t * p2y + t * t * t;
  }

  function evalElastic(t, p) {
    var u = p.isMirrored ? (1 - t) : t;
    if (u <= 0) return p.isMirrored ? 1 : 0;
    if (u >= 1) return p.isMirrored ? 0 : 1;
    var v = 1 - p.amplitude * Math.exp(-p.decay * u) * Math.cos(p.frequency * Math.PI * 2 * u);
    return p.isMirrored ? (1 - v) : v;
  }

  function evalBounce(t, p) {
    var u = p.isMirrored ? (1 - t) : t;
    if (u <= 0) return p.isMirrored ? 1 : 0;
    if (u >= 1) return p.isMirrored ? 0 : 1;
    var B = Math.max(1, Math.min(10, Math.round(p.bounces || 3)));
    var k = Math.max(0.1, Math.min(0.95, p.stiffness || 0.55));
    var totalW = 1;
    for (var b = 1; b <= B; b++) totalW += 2 * Math.sqrt(Math.pow(k, b));
    var x = u * totalW;
    var ease = 1;
    if (x <= 1) {
      ease = x * x;
    } else {
      var acc = 1;
      for (var b2 = 1; b2 <= B; b2++) {
        var h = Math.pow(k, b2);
        var bw = 2 * Math.sqrt(h);
        if (x <= acc + bw || b2 === B) {
          var du = x - (acc + bw * 0.5);
          ease = 1 - Math.max(0, h - du * du);
          break;
        }
        acc += bw;
      }
    }
    return p.isMirrored ? (1 - ease) : ease;
  }

  function evalSteps(t, p) {
    var u = p.isMirrored ? (1 - t) : t;
    if (u <= 0) return p.isMirrored ? 1 : 0;
    if (u >= 1) return p.isMirrored ? 0 : 1;
    var n = Math.max(2, Math.round(p.count || 8));
    var v;
    if (p.position === 'start') v = Math.ceil(u * n) / n;
    else if (p.position === 'both') v = Math.round(u * n) / n;
    else v = Math.floor(u * n) / n;
    return p.isMirrored ? (1 - v) : v;
  }

  function evalCustomPoints(t, pts, isMirrored) {
    if (!pts || pts.length < 2) return t;
    var u = isMirrored ? (1 - t) : t;
    if (u <= 0) return isMirrored ? 1 : 0;
    if (u >= 1) return isMirrored ? 0 : 1;
    var seg = 0;
    for (var s = 0; s < pts.length - 1; s++) {
      if (u >= pts[s].x && u <= pts[s + 1].x) { seg = s; break; }
      if (s === pts.length - 2) seg = s;
    }
    var p0 = pts[seg], p3 = pts[seg + 1];
    var lo = 0, hi = 1, lt = 0.5;
    for (var i = 0; i < 14; i++) {
      lt = (lo + hi) * 0.5;
      var mt = 1 - lt;
      var bx = mt * mt * mt * p0.x + 3 * mt * mt * lt * p0.cx2 + 3 * mt * lt * lt * p3.cx1 + lt * lt * lt * p3.x;
      if (Math.abs(bx - u) < 0.0005) break;
      if (bx < u) lo = lt; else hi = lt;
    }
    var mt2 = 1 - lt;
    var ease = mt2 * mt2 * mt2 * p0.y + 3 * mt2 * mt2 * lt * p0.cy2 + 3 * mt2 * lt * lt * p3.cy1 + lt * lt * lt * p3.y;
    return isMirrored ? (1 - ease) : ease;
  }

  function evalModelAt(model, params, t) {
    if (model === 'bezier') return evalCubicBezier(t, params[0], params[1], params[2], params[3]);
    if (model === 'elastic') return evalElastic(t, params);
    if (model === 'bounce') return evalBounce(t, params);
    if (model === 'steps') return evalSteps(t, params);
    if (model === 'custom') return evalCustomPoints(t, params.points, params.isMirrored);
    return t;
  }

  function getLiveBezierArray() {
    try {
      if (typeof GraphPanel !== 'undefined' && GraphPanel.getBezierCanvas) {
        var bc = GraphPanel.getBezierCanvas();
        if (bc && bc.bezier && typeof bc.bezier.getValue === 'function') {
          var v = bc.bezier.getValue();
          if (v && v.length === 4 && v.every(function (n) { return typeof n === 'number' && !isNaN(n); })) {
            state.bezier = v;
            return v;
          }
        }
      }
    } catch (e) {}
    return state.bezier;
  }

  function evaluateActive(t) {
    if (state.activeModel === 'bezier') return evalModelAt('bezier', getLiveBezierArray(), t);
    return evalModelAt(state.activeModel, state[state.activeModel], t);
  }

  // ── Observe Flow's Native Bézier Value Pill ───────────────────

  function parseBezierFromFlowPill() {
    var pill = el('btn_editBezierValues');
    if (!pill) return;
    var nums = (pill.textContent || '').split(',').map(function (s) { return parseFloat(s.trim()); });
    if (nums.length === 4 && nums.every(function (n) { return !isNaN(n); })) {
      state.bezier = nums;
    }
  }

  function initBezierObserver() {
    var pill = el('btn_editBezierValues');
    if (!pill || typeof MutationObserver !== 'function') return;
    parseBezierFromFlowPill();
    new MutationObserver(function () {
      parseBezierFromFlowPill();
      resetPreviewPosition();
      updateExprModalIfOpen();
    }).observe(pill, { childList: true, characterData: true, subtree: true });
  }

  // ── Motion Preview Strip Animation (GPU 60fps, Curve-Synced like NeuCurve) ──

  var PLAY_SVG = '<svg width="8" height="8" viewBox="0 0 10 10" fill="currentColor"><path d="M2 1 L9 5 L2 9 Z" /></svg>';
  var PAUSE_SVG = '<svg width="8" height="8" viewBox="0 0 10 10" fill="currentColor"><rect x="2" y="1.5" width="2.2" height="7" rx="0.6" /><rect x="5.8" y="1.5" width="2.2" height="7" rx="0.6" /></svg>';

  function updatePreviewPlayButton(isPlaying) {
    var btn = el('kc-preview-play');
    if (!btn) return;
    btn.classList.toggle('playing', !!isPlaying);
    btn.innerHTML = isPlaying ? PAUSE_SVG : PLAY_SVG;
    btn.title = isPlaying ? 'Pause / Stop di Posisi Ini' : 'Play / Lanjutkan Preview';
  }

  function getActivePreviewRange() {
    var minY = 0, maxY = 1;
    try {
      for (var i = 0; i <= 40; i++) {
        var v = evaluateActive(i / 40);
        if (typeof v === 'number' && !isNaN(v)) {
          if (v < minY) minY = v;
          if (v > maxY) maxY = v;
        }
      }
    } catch (e) {}
    return { min: minY, max: maxY, span: Math.max(1, maxY - minY) };
  }

  function setPreviewVisualAt(normVal, trackW, col, range, endVal) {
    var ball = el('kc-preview-ball');
    var fill = el('kc-preview-fill');
    var track = el('kc-preview-track');
    var endMark = el('kc-preview-end-mark');
    if (!ball || !fill) return;
    var w = trackW || (track ? track.clientWidth : 100) || 100;
    var r = range || { min: 0, max: 1, span: 1 };
    var safeVal = (typeof normVal === 'number' && !isNaN(normVal)) ? normVal : 0;
    // Scale curve range [min..max] cleanly inside [0..trackW-9] so overshoot never leaves the track
    var normPos = Math.max(0, Math.min(1, (safeVal - r.min) / r.span));
    var maxTravel = Math.max(0, w - 9);
    var xPx = normPos * maxTravel;
    if (col) fill.style.background = col;
    ball.style.transform = 'translate3d(' + xPx.toFixed(2) + 'px, -50%, 0)';
    fill.style.transform = 'scaleX(' + normPos.toFixed(4) + ')';

    if (endMark) {
      var ey = (typeof endVal === 'number' && !isNaN(endVal)) ? endVal : 1;
      var endPos = Math.max(0, Math.min(1, (ey - r.min) / r.span));
      var endXPx = endPos * maxTravel + 3.5;
      endMark.style.transform = 'translate3d(' + endXPx.toFixed(2) + 'px, -50%, 0)';
    }
    return xPx;
  }

  function setPauseMarkVisible(show, xPx) {
    var pm = el('kc-preview-pause-mark');
    if (!pm) return;
    if (show && typeof xPx === 'number') {
      pm.classList.remove('hidden');
      pm.style.transform = 'translate3d(' + (xPx + 3.5).toFixed(2) + 'px, -50%, 0)';
    } else {
      pm.classList.add('hidden');
    }
  }

  function resetPreviewPosition() {
    if (state.previewRaf) return;
    var u = Math.max(0, Math.min(1, state.previewProgress || 0));
    var y = 0, yEnd = 1, range = getActivePreviewRange();
    try { y = evaluateActive(u); yEnd = evaluateActive(1); } catch (e) { y = 0; yEnd = 1; }
    var col = MODEL_COLORS[state.activeModel] || '#60a5fa';
    var xPx = setPreviewVisualAt(y, null, col, range, yEnd);
    setPauseMarkVisible(u > 0.005 && u < 0.995, xPx);
    updatePreviewPlayButton(false);
  }

  function startPreviewFrom(startU) {
    var ball = el('kc-preview-ball');
    var fill = el('kc-preview-fill');
    var track = el('kc-preview-track');
    if (!ball || !fill || !track) return;
    if (state.previewRaf) {
      cancelAnimationFrame(state.previewRaf);
      state.previewRaf = null;
    }

    var trackW = Math.max(40, track.clientWidth || 100);
    var dur = 1350;
    var u0 = Math.max(0, Math.min(0.999, startU || 0));
    var t0 = performance.now() - u0 * dur;
    var col = MODEL_COLORS[state.activeModel] || '#60a5fa';
    var range = getActivePreviewRange();
    var yEnd = 1;
    try { yEnd = evaluateActive(1); } catch (e) { yEnd = 1; }
    fill.style.background = col;
    setPauseMarkVisible(false);
    updatePreviewPlayButton(true);

    // Position immediately at curve(u0) so first frame has zero jump
    state.previewProgress = u0;
    setPreviewVisualAt(evaluateActive(u0), trackW, col, range, yEnd);

    function tick(now) {
      var u = Math.min(1, Math.max(0, (now - t0) / dur));
      state.previewProgress = u;
      var y = evaluateActive(u);
      setPreviewVisualAt(y, trackW, col, range, yEnd);
      if (u < 1) {
        state.previewRaf = requestAnimationFrame(tick);
      } else {
        // Stop right at the final end point (NO reset back to 0)
        state.previewRaf = null;
        state.previewProgress = 1;
        setPauseMarkVisible(false);
        updatePreviewPlayButton(false);
      }
    }
    state.previewRaf = requestAnimationFrame(tick);
  }

  function playPreviewMotion() {
    startPreviewFrom(0);
  }

  function togglePreviewPlayback() {
    if (state.previewRaf) {
      // Stop / Pause right where the preview currently is (NO reset to 0)
      cancelAnimationFrame(state.previewRaf);
      state.previewRaf = null;
      var track = el('kc-preview-track');
      var w = track ? Math.max(40, track.clientWidth || 100) : 100;
      var range = getActivePreviewRange();
      var y = 0, yEnd = 1;
      try { y = evaluateActive(state.previewProgress || 0); yEnd = evaluateActive(1); } catch (e) {}
      var xPx = setPreviewVisualAt(y, w, MODEL_COLORS[state.activeModel] || '#60a5fa', range, yEnd);
      setPauseMarkVisible(state.previewProgress > 0.005 && state.previewProgress < 0.995, xPx);
      updatePreviewPlayButton(false);
      return;
    }
    var resumeU = (state.previewProgress >= 0.995 || state.previewProgress < 0) ? 0 : state.previewProgress;
    startPreviewFrom(resumeU);
  }

  // ── Multi-Model Interactive Canvas + Auto-Zoom Y + Snap ───────

  function getCanvasBounds() {
    var cv = el('kc-model-canvas');
    if (!cv) return null;
    var rect = cv.getBoundingClientRect();
    var w = Math.max(120, Math.round(rect.width));
    var h = Math.max(120, Math.round(rect.height));
    if (cv.width !== w || cv.height !== h) {
      cv.width = w;
      cv.height = h;
    }
    var padX = 16, padY = 14;
    return { cv: cv, ctx: cv.getContext('2d'), w: w, h: h, padX: padX, padY: padY, pw: w - padX * 2, ph: h - padY * 2 };
  }

  function computeYRange() {
    if (state._dragYRange) {
      state.yMin = state._dragYRange.min;
      state.yMax = state._dragYRange.max;
      return;
    }
    var minY = 0, maxY = 1;
    for (var i = 0; i <= 80; i++) {
      var v = evaluateActive(i / 80);
      if (v < minY) minY = v;
      if (v > maxY) maxY = v;
    }
    if (state.activeModel === 'elastic') {
      var eyAmp = state.elastic.isMirrored ? state.elastic.amplitude : (1 - state.elastic.amplitude);
      if (eyAmp < minY) minY = eyAmp;
      if (eyAmp > maxY) maxY = eyAmp;
    }
    if (state.activeModel === 'custom') {
      state.custom.points.forEach(function (pt) {
        if (pt.cy1 !== undefined) { minY = Math.min(minY, pt.cy1); maxY = Math.max(maxY, pt.cy1); }
        if (pt.cy2 !== undefined) { minY = Math.min(minY, pt.cy2); maxY = Math.max(maxY, pt.cy2); }
      });
    }
    var span = Math.max(1, maxY - minY);
    var margin = Math.max(span * 0.12, 0.08);
    state.yMin = minY - margin;
    state.yMax = maxY + margin;
    var yTop = el('kc-y-top'), yBot = el('kc-y-bot');
    if (yTop && yBot) {
      if (state.activeModel === 'bezier') {
        yTop.classList.add('hidden');
        yBot.classList.add('hidden');
      } else {
        yTop.classList.remove('hidden');
        yBot.classList.remove('hidden');
        yTop.textContent = maxY.toFixed(1);
        yBot.textContent = minY.toFixed(1);
      }
    }
  }

  function toPx(b, nx, ny) {
    var normY = (ny - state.yMin) / Math.max(0.001, state.yMax - state.yMin);
    return { x: b.padX + nx * b.pw, y: b.padY + (1 - normY) * b.ph };
  }

  function fromPx(b, px, py) {
    var nx = (px - b.padX) / b.pw;
    var normY = 1 - (py - b.padY) / b.ph;
    return { x: nx, y: state.yMin + normY * (state.yMax - state.yMin) };
  }

  function renderModelCanvas() {
    if (state.activeModel === 'bezier') {
      computeYRange();
      renderPlayheadOverlay();
      return;
    }
    var b = getCanvasBounds();
    if (!b) return;
    var ctx = b.ctx;
    computeYRange();
    ctx.clearRect(0, 0, b.w, b.h);

    // 0.0 and 1.0 ceiling dashed bounds + diagonal
    var p00 = toPx(b, 0, 0);
    var p11 = toPx(b, 1, 1);
    ctx.save();
    ctx.strokeStyle = 'rgba(255,255,255,0.45)';
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(b.padX, p11.y);
    ctx.lineTo(b.padX + b.pw, p11.y);
    ctx.stroke();

    ctx.strokeStyle = 'rgba(255,255,255,0.22)';
    ctx.beginPath();
    ctx.moveTo(p00.x, p00.y);
    ctx.lineTo(p11.x, p11.y);
    ctx.stroke();

    if (state.shiftDown && state.shiftSnap) {
      ctx.strokeStyle = 'rgba(251, 191, 36, 0.45)';
      [0.25, 0.5, 0.75].forEach(function (g) {
        var gx = b.padX + g * b.pw;
        ctx.beginPath(); ctx.moveTo(gx, b.padY); ctx.lineTo(gx, b.padY + b.ph); ctx.stroke();
        var gy = toPx(b, 0, g).y;
        ctx.beginPath(); ctx.moveTo(b.padX, gy); ctx.lineTo(b.padX + b.pw, gy); ctx.stroke();
      });
    }
    ctx.restore();

    // Base X/Y axes
    ctx.strokeStyle = 'rgba(255,255,255,0.82)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(b.padX, b.padY);
    ctx.lineTo(b.padX, p00.y);
    ctx.lineTo(b.padX + b.pw, p00.y);
    ctx.stroke();

    // Plot curve path
    var col = MODEL_COLORS[state.activeModel] || '#ffffff';
    ctx.beginPath();
    var stepsCount = state.activeModel === 'steps' ? 240 : 120;
    for (var i = 0; i <= stepsCount; i++) {
      var u = i / stepsCount;
      var val = evaluateActive(u);
      var pt = toPx(b, u, val);
      if (i === 0) ctx.moveTo(pt.x, pt.y);
      else ctx.lineTo(pt.x, pt.y);
    }
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.strokeStyle = col;
    ctx.lineWidth = 2.4;
    ctx.shadowColor = col;
    ctx.shadowBlur = 8;
    ctx.stroke();
    ctx.shadowBlur = 0;

    function drawHandleDot(x, y, rad, fillCol, ringCol, active) {
      var r = active ? rad + 1.2 : rad;
      ctx.save();
      ctx.beginPath();
      ctx.arc(x, y, r + 3.2, 0, Math.PI * 2);
      ctx.fillStyle = active ? 'rgba(255,255,255,0.28)' : 'rgba(255,255,255,0.14)';
      ctx.fill();
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fillStyle = fillCol;
      ctx.strokeStyle = ringCol || '#ffffff';
      ctx.lineWidth = 1.6;
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    function drawHandleBadge(x, y, text) {
      if (!text) return;
      ctx.save();
      ctx.font = '600 8px ui-monospace, "Cascadia Mono", monospace';
      var tw = ctx.measureText(text).width;
      var bw = tw + 10, bh = 15;
      var bx = x + 9, by = y - 20;
      if (bx + bw > b.w - 4) bx = x - bw - 9;
      if (bx < 4) bx = 4;
      if (by < 4) by = y + 9;
      ctx.fillStyle = 'rgba(15, 25, 48, 0.88)';
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(bx, by, bw, bh, 4);
      else ctx.rect(bx, by, bw, bh);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#fde68a';
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      ctx.fillText(text, bx + 5, by + bh / 2 + 0.5);
      ctx.restore();
    }

    // Subtle step interval dividers behind staircase curve
    if (state.activeModel === 'steps') {
      var sc = Math.max(2, Math.round(state.steps.count || 8));
      ctx.save();
      ctx.strokeStyle = 'rgba(255,255,255,0.12)';
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 3]);
      for (var si = 1; si < sc; si++) {
        var sx = b.padX + (si / sc) * b.pw;
        ctx.beginPath(); ctx.moveTo(sx, b.padY); ctx.lineTo(sx, b.padY + b.ph); ctx.stroke();
      }
      ctx.restore();
    }

    // Interactive Handle Nodes across Elastic, Bounce, Steps & Custom
    var activeId = (state.dragTarget && state.dragTarget.id) || state.hoverHandleId || null;
    var activeBadge = null;

    if (state.activeModel === 'custom') {
      state.custom.points.forEach(function (anc, idx) {
        var aPt = toPx(b, anc.x, anc.y);
        if (idx > 0 && anc.cx1 !== undefined) {
          var h1 = toPx(b, anc.cx1, anc.cy1);
          ctx.strokeStyle = 'rgba(251,191,36,0.75)';
          ctx.lineWidth = 1.1;
          ctx.setLineDash([2, 2]);
          ctx.beginPath(); ctx.moveTo(aPt.x, aPt.y); ctx.lineTo(h1.x, h1.y); ctx.stroke();
          ctx.setLineDash([]);
          var isH1 = activeId === ('custom-cx1-' + idx);
          drawHandleDot(h1.x, h1.y, 3.6, '#fbbf24', '#ffffff', isH1);
          if (isH1) activeBadge = { x: h1.x, y: h1.y, text: anc.cx1.toFixed(2) + ', ' + anc.cy1.toFixed(2) };
        }
        if (idx < state.custom.points.length - 1 && anc.cx2 !== undefined) {
          var h2 = toPx(b, anc.cx2, anc.cy2);
          ctx.strokeStyle = 'rgba(251,191,36,0.75)';
          ctx.lineWidth = 1.1;
          ctx.setLineDash([2, 2]);
          ctx.beginPath(); ctx.moveTo(aPt.x, aPt.y); ctx.lineTo(h2.x, h2.y); ctx.stroke();
          ctx.setLineDash([]);
          var isH2 = activeId === ('custom-cx2-' + idx);
          drawHandleDot(h2.x, h2.y, 3.6, '#fbbf24', '#ffffff', isH2);
          if (isH2) activeBadge = { x: h2.x, y: h2.y, text: anc.cx2.toFixed(2) + ', ' + anc.cy2.toFixed(2) };
        }
        var isAnc = activeId === ('custom-anchor-' + idx);
        drawHandleDot(aPt.x, aPt.y, 4.4, '#ffffff', '#fb923c', isAnc);
        if (isAnc) activeBadge = { x: aPt.x, y: aPt.y, text: anc.x.toFixed(2) + ', ' + anc.y.toFixed(2) };
      });
    } else {
      var handles = getModelControlHandles(b);
      handles.forEach(function (hd) {
        if (hd.guideFrom) {
          ctx.save();
          ctx.strokeStyle = 'rgba(255,255,255,0.34)';
          ctx.lineWidth = 1;
          ctx.setLineDash([2, 3]);
          ctx.beginPath(); ctx.moveTo(hd.guideFrom.x, hd.guideFrom.y); ctx.lineTo(hd.guideTo ? hd.guideTo.x : hd.x, hd.guideTo ? hd.guideTo.y : hd.y); ctx.stroke();
          ctx.restore();
        }
        var isAct = activeId === hd.id;
        drawHandleDot(hd.x, hd.y, 4.3, hd.color, '#ffffff', isAct);
        if (isAct) activeBadge = { x: hd.x, y: hd.y, text: hd.badge };
      });
    }

    if (activeBadge) drawHandleBadge(activeBadge.x, activeBadge.y, activeBadge.text);

    renderPlayheadOverlay();
  }

  function getModelControlHandles(b) {
    var m = state.activeModel;
    var out = [];
    if (m === 'elastic') {
      var ep = state.elastic;
      var mapPt = function (u, y) {
        return toPx(b, ep.isMirrored ? (1 - u) : u, ep.isMirrored ? (1 - y) : y);
      };
      var pAmp = mapPt(0, 1 - ep.amplitude);
      var pBase = mapPt(0, 0);
      out.push({ id: 'elastic-amp', x: pAmp.x, y: pAmp.y, color: '#38bdf8', badge: 'Amp ' + ep.amplitude.toFixed(2), guideFrom: pBase });

      var ux = Math.min(0.85, 0.5 / Math.max(0.5, ep.frequency));
      var vy = 1 + ep.amplitude * Math.exp(-ep.decay * ux);
      var pFreq = mapPt(ux, vy);
      out.push({ id: 'elastic-freq', x: pFreq.x, y: pFreq.y, color: '#fbbf24', badge: 'Freq ' + ep.frequency.toFixed(1) });

      var dy = 1 - ep.amplitude * Math.exp(-ep.decay * 0.5);
      var pDec = mapPt(0.5, dy);
      var pDecEnd = mapPt(0.5, 1);
      out.push({ id: 'elastic-decay', x: pDec.x, y: pDec.y, color: '#a78bfa', badge: 'Decay ' + ep.decay.toFixed(1), guideFrom: pDecEnd });
    } else if (m === 'bounce') {
      var bp = state.bounce;
      var B = Math.max(1, Math.min(10, Math.round(bp.bounces || 3)));
      var k = Math.max(0.1, Math.min(0.95, bp.stiffness || 0.55));
      var totalW = 1;
      for (var bi = 1; bi <= B; bi++) totalW += 2 * Math.sqrt(Math.pow(k, bi));
      var uPeak1 = (1 + Math.sqrt(k)) / totalW;
      var mapB = function (u, y) {
        return toPx(b, bp.isMirrored ? (1 - u) : u, bp.isMirrored ? (1 - y) : y);
      };
      var pStiff = mapB(uPeak1, 1 - k);
      var pCeil = mapB(uPeak1, 1);
      out.push({ id: 'bounce-stiff', x: pStiff.x, y: pStiff.y, color: '#34d399', badge: 'Stiff ' + k.toFixed(2), guideFrom: pCeil });

      var uc = 0.1 + ((B - 1) / 9) * 0.8;
      var pCnt = mapB(uc, 0.16);
      var gA = mapB(0.1, 0.16), gB = mapB(0.9, 0.16);
      out.push({ id: 'bounce-count', x: pCnt.x, y: pCnt.y, color: '#fbbf24', badge: 'Bounces ' + B, guideFrom: gA, guideTo: gB });
    } else if (m === 'steps') {
      var c = Math.max(2, Math.min(30, Math.round(state.steps.count || 8)));
      var uxSteps = 0.08 + ((c - 2) / 28) * 0.84;
      var pStep = toPx(b, uxSteps, 0.5);
      var sA = toPx(b, 0.08, 0.5), sB = toPx(b, 0.92, 0.5);
      out.push({ id: 'steps-count', x: pStep.x, y: pStep.y, color: '#a78bfa', badge: 'Steps ' + c, guideFrom: sA, guideTo: sB });
    }
    return out;
  }

  function renderPlayheadOverlay() {
    var cv = el('kc-playhead-overlay');
    var pill = el('kc-playhead-pill');
    if (!cv) return;
    var rect = cv.getBoundingClientRect();
    var w = Math.max(80, Math.round(rect.width));
    var h = Math.max(80, Math.round(rect.height));
    if (cv.width !== w || cv.height !== h) {
      cv.width = w;
      cv.height = h;
    }
    var ctx = cv.getContext('2d');
    ctx.clearRect(0, 0, w, h);

    if (!state.playheadSync || state.playheadT === null) {
      if (pill) pill.classList.add('hidden');
      return;
    }
    if (pill) {
      pill.textContent = state.playheadTimeStr;
      pill.classList.remove('hidden');
    }
    var padX = (state.activeModel === 'bezier') ? 0 : 16;
    var cwEl = el('canvas-wrapper');
    var xPx;
    if (state.activeModel === 'bezier' && cwEl && cwEl.offsetWidth > 0) {
      var cwRect = cwEl.getBoundingClientRect();
      var relLeft = cwRect.left - rect.left;
      xPx = relLeft + Math.max(0, Math.min(1, state.playheadT)) * cwRect.width;
    } else {
      xPx = padX + Math.max(0, Math.min(1, state.playheadT)) * (w - padX * 2);
    }

    ctx.strokeStyle = '#fbbf24';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(xPx, 6);
    ctx.lineTo(xPx, h - 4);
    ctx.stroke();

    ctx.fillStyle = '#fbbf24';
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(xPx, 1);
    ctx.lineTo(xPx + 4.5, 5.5);
    ctx.lineTo(xPx, 10);
    ctx.lineTo(xPx - 4.5, 5.5);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  }

  // ── Interactive Graph Handles (Elastic / Bounce / Steps / Custom) ───

  function initCustomCanvasInteraction() {
    var cv = el('kc-model-canvas');
    if (!cv) return;

    function snapVal(nx, ny) {
      if (!state.shiftSnap && !state.shiftDown) return { x: nx, y: ny };
      var snapGrid = state.shiftDown ? 0.25 : null;
      var sx = nx, sy = ny;
      var xStops = [0, 0.1, 0.25, 0.5, 0.75, 0.9, 1];
      xStops.forEach(function (g) { if (Math.abs(nx - g) < 0.04) sx = g; });
      if (snapGrid) {
        var rY = Math.round(ny / snapGrid) * snapGrid;
        if (Math.abs(ny - rY) < 0.06) sy = rY;
        if (Math.abs(ny - nx) < 0.05) sy = sx;
      }
      return { x: sx, y: sy };
    }

    function hitTestHandle(b, mx, my) {
      var best = null, bestDist = 13;
      if (state.activeModel === 'custom') {
        state.custom.points.forEach(function (anc, idx) {
          if (idx > 0 && anc.cx1 !== undefined) {
            var h1 = toPx(b, anc.cx1, anc.cy1);
            var d1 = Math.hypot(mx - h1.x, my - h1.y);
            if (d1 < bestDist) { bestDist = d1; best = { idx: idx, type: 'cx1', id: 'custom-cx1-' + idx }; }
          }
          if (idx < state.custom.points.length - 1 && anc.cx2 !== undefined) {
            var h2 = toPx(b, anc.cx2, anc.cy2);
            var d2 = Math.hypot(mx - h2.x, my - h2.y);
            if (d2 < bestDist) { bestDist = d2; best = { idx: idx, type: 'cx2', id: 'custom-cx2-' + idx }; }
          }
          if (idx > 0 && idx < state.custom.points.length - 1) {
            var ap = toPx(b, anc.x, anc.y);
            var da = Math.hypot(mx - ap.x, my - ap.y);
            if (da < bestDist) { bestDist = da; best = { idx: idx, type: 'anchor', id: 'custom-anchor-' + idx }; }
          }
        });
        return best;
      }
      var handles = getModelControlHandles(b);
      handles.forEach(function (hd) {
        var d = Math.hypot(mx - hd.x, my - hd.y);
        if (d < bestDist) { bestDist = d; best = { id: hd.id, type: hd.id }; }
      });
      return best;
    }

    cv.addEventListener('mousedown', function (e) {
      if (state.activeModel === 'bezier') return;
      var b = getCanvasBounds();
      if (!b) return;
      var rect = cv.getBoundingClientRect();
      var mx = e.clientX - rect.left;
      var my = e.clientY - rect.top;
      var best = hitTestHandle(b, mx, my);
      state.dragTarget = best;
      if (best) {
        state._dragYRange = { min: state.yMin, max: state.yMax };
        cv.style.cursor = 'grabbing';
        renderModelCanvas();
      }
    });

    cv.addEventListener('mousemove', function (e) {
      if (state.dragTarget || state.activeModel === 'bezier') return;
      var b = getCanvasBounds();
      if (!b) return;
      var rect = cv.getBoundingClientRect();
      var hit = hitTestHandle(b, e.clientX - rect.left, e.clientY - rect.top);
      var newId = hit ? hit.id : null;
      cv.style.cursor = hit ? 'grab' : 'crosshair';
      if (newId !== state.hoverHandleId) {
        state.hoverHandleId = newId;
        renderModelCanvas();
      }
    });

    cv.addEventListener('mouseleave', function () {
      if (!state.dragTarget && state.hoverHandleId) {
        state.hoverHandleId = null;
        cv.style.cursor = 'crosshair';
        renderModelCanvas();
      }
    });

    window.addEventListener('mousemove', function (e) {
      if (!state.dragTarget || state.activeModel === 'bezier') return;
      var b = getCanvasBounds();
      if (!b) return;
      var rect = b.cv.getBoundingClientRect();
      var raw = fromPx(b, e.clientX - rect.left, e.clientY - rect.top);
      var dt = state.dragTarget;

      if (state.activeModel === 'elastic') {
        var em = state.elastic.isMirrored;
        var ex = em ? (1 - raw.x) : raw.x;
        var ey = em ? (1 - raw.y) : raw.y;
        if (dt.type === 'elastic-amp') {
          state.elastic.amplitude = parseFloat(Math.max(0.5, Math.min(2.5, 1 - ey)).toFixed(2));
        } else if (dt.type === 'elastic-freq') {
          var freq = 0.5 / Math.max(0.03, Math.min(0.85, ex));
          state.elastic.frequency = parseFloat(Math.max(1.0, Math.min(15.0, freq)).toFixed(1));
        } else if (dt.type === 'elastic-decay') {
          var ratio = Math.max(0.002, Math.min(0.95, (1 - ey) / Math.max(0.1, state.elastic.amplitude)));
          var dec = -Math.log(ratio) / 0.5;
          state.elastic.decay = parseFloat(Math.max(0.5, Math.min(12.0, dec)).toFixed(1));
        }
        syncParamControlsToState();
      } else if (state.activeModel === 'bounce') {
        var bm = state.bounce.isMirrored;
        var bx = bm ? (1 - raw.x) : raw.x;
        var by = bm ? (1 - raw.y) : raw.y;
        if (dt.type === 'bounce-stiff') {
          state.bounce.stiffness = parseFloat(Math.max(0.1, Math.min(0.95, 1 - by)).toFixed(2));
        } else if (dt.type === 'bounce-count') {
          var bNorm = Math.max(0, Math.min(1, (bx - 0.1) / 0.8));
          state.bounce.bounces = Math.round(1 + bNorm * 9);
        }
        syncParamControlsToState();
      } else if (state.activeModel === 'steps') {
        if (dt.type === 'steps-count') {
          var sNorm = Math.max(0, Math.min(1, (raw.x - 0.08) / 0.84));
          state.steps.count = Math.round(2 + sNorm * 28);
          syncParamControlsToState();
        }
      } else if (state.activeModel === 'custom') {
        var sn = e.shiftKey ? snapVal(raw.x, raw.y) : raw;
        var pts = state.custom.points;
        var cur = pts[dt.idx];

        if (dt.type === 'anchor') {
          var minX = pts[dt.idx - 1].x + 0.04;
          var maxX = pts[dt.idx + 1].x - 0.04;
          var nx = Math.max(minX, Math.min(maxX, sn.x));
          var dx = nx - cur.x, dy = sn.y - cur.y;
          cur.x = nx; cur.y = sn.y;
          if (cur.cx1 !== undefined) { cur.cx1 += dx; cur.cy1 += dy; }
          if (cur.cx2 !== undefined) { cur.cx2 += dx; cur.cy2 += dy; }
        } else if (dt.type === 'cx1') {
          var prevX = dt.idx > 0 ? pts[dt.idx - 1].x : 0;
          var cx1 = Math.max(prevX, Math.min(cur.x, sn.x));
          cur.cx1 = cx1; cur.cy1 = sn.y;
          if (!e.altKey && dt.idx < pts.length - 1 && cur.cx2 !== undefined) {
            var vx = cur.x - cx1, vy = cur.y - sn.y;
            var len = Math.hypot(vx, vy);
            if (len > 0.001) {
              var opp = Math.hypot(cur.cx2 - cur.x, cur.cy2 - cur.y);
              cur.cx2 = cur.x + (vx / len) * opp;
              cur.cy2 = cur.y + (vy / len) * opp;
            }
          }
        } else if (dt.type === 'cx2') {
          var nextX = dt.idx < pts.length - 1 ? pts[dt.idx + 1].x : 1;
          var cx2 = Math.max(cur.x, Math.min(nextX, sn.x));
          cur.cx2 = cx2; cur.cy2 = sn.y;
          if (!e.altKey && dt.idx > 0 && cur.cx1 !== undefined) {
            var vx2 = cx2 - cur.x, vy2 = sn.y - cur.y;
            var len2 = Math.hypot(vx2, vy2);
            if (len2 > 0.001) {
              var opp2 = Math.hypot(cur.cx1 - cur.x, cur.cy1 - cur.y);
              cur.cx1 = cur.x - (vx2 / len2) * opp2;
              cur.cy1 = cur.y - (vy2 / len2) * opp2;
            }
          }
        }
      }
      renderModelCanvas();
      resetPreviewPosition();
      updateExprModalIfOpen();
    });

    window.addEventListener('mouseup', function () {
      if (state.dragTarget && state.activeModel !== 'bezier') {
        state.dragTarget = null;
        state._dragYRange = null;
        cv.style.cursor = 'crosshair';
        renderModelCanvas();
        playPreviewMotion();
      } else {
        state.dragTarget = null;
        state._dragYRange = null;
      }
    });

    window.addEventListener('keydown', function (e) {
      if (e.key === 'Shift' && !state.shiftDown) { state.shiftDown = true; renderModelCanvas(); }
      if (e.key === 'Alt') state.altDown = true;
    });

    window.addEventListener('keyup', function (e) {
      if (e.key === 'Shift') { state.shiftDown = false; renderModelCanvas(); }
      if (e.key === 'Alt') state.altDown = false;
    });
  }

  // ── Switch Active Model (Bézier / Elastic / Bounce / Steps / Custom) ─

  function switchModel(modelName) {
    if (!MODEL_COLORS[modelName]) modelName = 'bezier';
    state.activeModel = modelName;
    if (state.previewRaf) { cancelAnimationFrame(state.previewRaf); state.previewRaf = null; }
    updatePreviewPlayButton(false);

    document.body.classList.remove('kc-mode-bezier', 'kc-mode-elastic', 'kc-mode-bounce', 'kc-mode-steps', 'kc-mode-custom');
    document.body.classList.add('kc-mode-' + modelName);

    document.querySelectorAll('.kc-rail-btn[data-model]').forEach(function (btn) {
      btn.classList.toggle('active', btn.getAttribute('data-model') === modelName);
    });

    ['elastic', 'bounce', 'steps', 'custom'].forEach(function (m) {
      var panel = el('kc-params-' + m);
      if (panel) panel.classList.toggle('hidden', m !== modelName);
    });

    var labels = {
      bezier: 'Bézier',
      elastic: 'Elastic',
      bounce: 'Bounce',
      steps: 'Steps',
      custom: 'Custom'
    };
    var hints = {
      elastic: 'Engine: Elastic Wave · Auto-Zoom Y',
      bounce:  'Engine: Gravity Bounce · Exact Endpoints',
      steps:   'Engine: Staircase Hold Keys · Frame Exact',
      custom:  'Engine: Multi-Anchor · Shift Snap · Alt Break'
    };
    if (el('kc-model-badge')) el('kc-model-badge').textContent = labels[modelName] || modelName;
    if (el('kc-engine-hint-row') && hints[modelName]) el('kc-engine-hint-row').textContent = hints[modelName];

    if (modelName === 'elastic' || modelName === 'bounce') {
      setOutputMode('expr');
    } else if (modelName === 'steps' || modelName === 'custom') {
      setOutputMode('bake');
    }

    if (modelName === 'bezier') {
      if (el('kc-y-top')) el('kc-y-top').classList.add('hidden');
      if (el('kc-y-bot')) el('kc-y-bot').classList.add('hidden');
    }

    syncGraphSquareSize();
    updateMascotGeometry();
    if (modelName === 'bezier' && typeof GraphPanel !== 'undefined' && GraphPanel.resizeCanvas) {
      setTimeout(function () {
        updateMascotGeometry();
        try { GraphPanel.resizeCanvas(); GraphPanel.renderBezierCanvas(); } catch (e) {}
        renderPlayheadOverlay();
      }, 30);
    } else {
      setTimeout(function () {
        updateMascotGeometry();
        renderModelCanvas();
        renderPlayheadOverlay();
      }, 20);
    }
    state.previewProgress = 0;
    resetPreviewPosition();
    updateExprModalIfOpen();
  }

  function syncGraphSquareSize() {
    var card = el('kc-graph-card');
    var gTop = el('graphPanel-top');
    if (!card || !gTop) return false;
    if (card.clientWidth < 40) return false;
    var cs = window.getComputedStyle(card);
    var padX = (parseFloat(cs.paddingLeft) || 6) + (parseFloat(cs.paddingRight) || 6);
    var padY = (parseFloat(cs.paddingTop) || 6) + (parseFloat(cs.paddingBottom) || 6);
    var gapY = parseFloat(cs.rowGap || cs.gap) || 4;

    var vw = window.innerWidth || 360;
    var vh = window.innerHeight || 640;
    var availW = Math.max(92, Math.floor(card.clientWidth - padX));
    var side;

    if (vw >= 560) {
      if (card.clientHeight < 40) return false;
      var usedH = padY;
      var visSibs = 0;
      for (var i = 0; i < card.children.length; i++) {
        var ch = card.children[i];
        if (ch === gTop) continue;
        if (window.getComputedStyle(ch).display === 'none') continue;
        usedH += ch.getBoundingClientRect().height;
        visSibs++;
      }
      usedH += gapY * visSibs;
      var availH = Math.max(92, Math.floor(card.clientHeight - usedH));
      side = Math.max(92, Math.min(availW, availH));
    } else if (vw <= 309) {
      var targetC = Math.round(Math.max(124, Math.min(176, vh * 0.27)));
      side = Math.max(92, Math.min(availW, targetC));
    } else {
      var targetP = Math.round(Math.max(156, Math.min(220, vh * 0.30)));
      side = Math.max(92, Math.min(availW, targetP));
    }

    var sidePx = side + 'px';
    if (gTop.style.width === sidePx && gTop.style.height === sidePx) return false;
    gTop.style.width = sidePx;
    gTop.style.height = sidePx;
    gTop.style.setProperty('--kc-graph-sq', sidePx);
    return true;
  }

  function updateMascotGeometry() {
    syncGraphSquareSize();
    var root = document.documentElement;
    var containerEl = el('container');
    var syncCard = el('kc-sync-card');
    var vw = window.innerWidth || 360;
    var vh = window.innerHeight || 640;

    if (kcTheme.mascotMode === 'side' && vw >= 310) {
      var containerRect = containerEl ? containerEl.getBoundingClientRect() : null;
      var syncRect = syncCard ? syncCard.getBoundingClientRect() : null;
      var userScale = (kcTheme.mascotScale || 100) / 100;

      if (vw >= 560) {
        // Landscape: fixed proportion independent of active model so mascot never resizes across tabs
        var topY = Math.max(150, Math.round(vh * 0.34));
        var leftEdge = syncRect && syncRect.width > 0
          ? Math.round(syncRect.right - 2)
          : (containerRect ? Math.round(containerRect.left + containerRect.width * 0.70 - 2) : Math.round(vw * 0.68));
        var availW = Math.max(145, Math.round(vw - leftEdge + 8));
        var availH = Math.max(190, Math.round(vh - topY + 6));
        root.style.setProperty('--kc-mascot-top', topY + 'px');
        root.style.setProperty('--kc-mascot-right', '-8px');
        root.style.setProperty('--kc-mascot-w', Math.round(Math.min(250, availW) * userScale) + 'px');
        root.style.setProperty('--kc-mascot-h', Math.round(Math.min(Math.round(vh * 0.65), availH) * userScale) + 'px');
        root.style.setProperty('--kc-mascot-scale', '1');
      } else {
        // Portrait: use steady #kc-right-top-stack & container column-11 (50%) anchor identical in ALL 5 modes
        var rightStack = el('kc-right-top-stack');
        var rightRect = rightStack ? rightStack.getBoundingClientRect() : null;
        var anchorBottom = Math.max(
          syncRect ? syncRect.bottom : 0,
          rightRect ? rightRect.bottom : 0
        ) || 200;
        var stableLeftEdge = containerRect && containerRect.width > 0
          ? Math.round(containerRect.left + containerRect.width * 0.50 - 3)
          : Math.round(vw * 0.56);

        var clearRightW = Math.max(130, Math.round(vw - stableLeftEdge));
        var pRight = -Math.min(34, Math.round(clearRightW * 0.16));
        var pW = clearRightW + Math.abs(pRight) - 2;
        var pH = Math.round(pW / 0.7036);
        var maxH = Math.max(210, Math.round(vh - anchorBottom - 8));
        if (pH > maxH) {
          pH = maxH;
          pW = Math.round(pH * 0.7036);
          pRight = Math.min(0, -Math.max(0, Math.round((pW - clearRightW) * 0.6)));
        }
        pW = Math.round(pW * userScale);
        pH = Math.round(pH * userScale);
        var pTop = Math.max(Math.round(anchorBottom + 8), Math.round(vh - pH));
        root.style.setProperty('--kc-mascot-top', pTop + 'px');
        root.style.setProperty('--kc-mascot-right', pRight + 'px');
        root.style.setProperty('--kc-mascot-w', pW + 'px');
        root.style.setProperty('--kc-mascot-h', pH + 'px');
        root.style.setProperty('--kc-mascot-scale', '1');
      }
    }
    updateMainPanelsTightWrap();
    updateSettingsTightWrap();
  }

  function getMascotDrawnBox() {
    var stage = el('kc-mascot-stage');
    var img = el('kc-mascot-img');
    if (!stage) return null;
    var sr = stage.getBoundingClientRect();
    if (!sr || sr.width <= 0 || sr.height <= 0) return null;
    if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
      var natAsp = img.naturalWidth / img.naturalHeight;
      var stageAsp = sr.width / sr.height;
      var drawnW = sr.width, drawnH = sr.height, drawnLeft = sr.left, drawnTop = sr.top;
      if (stageAsp > natAsp) {
        drawnH = sr.height;
        drawnW = drawnH * natAsp;
        drawnLeft = sr.right - drawnW;
      } else {
        drawnW = sr.width;
        drawnH = drawnW / natAsp;
        drawnTop = sr.bottom - drawnH;
      }
      return { left: drawnLeft, top: drawnTop, width: drawnW, height: drawnH, right: drawnLeft + drawnW, bottom: drawnTop + drawnH };
    }
    return { left: sr.left, top: sr.top, width: sr.width, height: sr.height, right: sr.right, bottom: sr.bottom };
  }

  function getMascotMinLeftInRange(box, yTop, yBot) {
    var minSilLeft = box.left;
    if (cachedMascotContour && cachedMascotContour.leftFrac && cachedMascotContour.leftFrac.length > 0) {
      var bands = cachedMascotContour.leftFrac.length;
      var found = false;
      var bandMin = box.right;
      for (var i = 0; i < bands; i++) {
        var bTop = box.top + (i * box.height) / bands;
        var bBot = box.top + ((i + 1) * box.height) / bands;
        if (bBot >= yTop && bTop <= yBot && cachedMascotContour.leftFrac[i] < 1) {
          var lx = box.left + cachedMascotContour.leftFrac[i] * box.width;
          if (!found || lx < bandMin) {
            bandMin = lx;
            found = true;
          }
        }
      }
      if (found) minSilLeft = bandMin;
    }
    return minSilLeft;
  }

  function updateMainPanelsTightWrap() {
    var libPanel = el('libraryPanel');
    var rightStack = el('kc-right-top-stack');
    if (libPanel) {
      libPanel.style.width = '';
      libPanel.style.maxWidth = '';
      libPanel.style.maxHeight = '';
    }
    if (rightStack) {
      rightStack.style.width = '';
      rightStack.style.maxWidth = '';
    }

    var vw = window.innerWidth || 360;
    if (!kcTheme.mascotEnabled || kcTheme.mascotMode === 'behind' || vw < 310) return;

    var box = getMascotDrawnBox();
    if (!box) return;

    if (vw >= 560) {
      if (libPanel) {
        var lRect = libPanel.getBoundingClientRect();
        if (lRect && lRect.height > 0 && lRect.right > box.left - 6 && lRect.bottom > box.top - 6) {
          var maxH = Math.max(110, Math.floor(box.top - lRect.top - 6));
          libPanel.style.maxHeight = maxH + 'px';
        }
      }
      if (rightStack) {
        var sRect = rightStack.getBoundingClientRect();
        if (sRect && sRect.height > 0) {
          var sTop = Math.max(sRect.top, box.top);
          var sBot = Math.min(sRect.bottom, box.bottom);
          if (sBot - sTop >= 8) {
            var sClear = getMascotMinLeftInRange(box, sTop, sBot) - 8;
            if (sClear < sRect.right - 1 && sClear - sRect.left >= 180) {
              var availSW = Math.floor(sClear - sRect.left);
              rightStack.style.width = availSW + 'px';
              rightStack.style.maxWidth = availSW + 'px';
            }
          }
        }
      }
    }
  }

  function updateSettingsTightWrap() {
    var panel = el('kc-settings-panel');
    if (!panel) return;
    var cards = panel.querySelectorAll('.kc-pref-card');
    var footer = panel.querySelector('.kc-settings-footer');
    var targets = [];
    cards.forEach(function (c) { targets.push(c); });
    if (footer) targets.push(footer);

    targets.forEach(function (t) {
      t.style.width = '';
      t.style.maxWidth = '';
    });

    if (!document.body.classList.contains('kc-settings-open') || !kcTheme.mascotEnabled || kcTheme.mascotMode === 'behind') {
      return;
    }

    var box = getMascotDrawnBox();
    var shell = panel.querySelector('.kc-settings-shell');
    if (!box || !shell) return;
    var shellRect = shell.getBoundingClientRect();
    if (!shellRect || shellRect.width <= 0) return;

    targets.forEach(function (t, idx) {
      var r = t.getBoundingClientRect();
      if (!r || r.height <= 0) return;
      var overlapTop = Math.max(r.top, box.top);
      var overlapBot = Math.min(r.bottom, box.bottom);
      // Keep topmost character card full-width if only grazed slightly at its bottom edge
      var minOverlapPx = idx === 0 ? 24 : 10;
      if (overlapBot - overlapTop < minOverlapPx) return;

      var minSilLeft = getMascotMinLeftInRange(box, overlapTop, overlapBot);
      var clearRight = minSilLeft - 8;
      if (clearRight < r.right - 2 && clearRight - r.left >= 135) {
        var availW = Math.floor(clearRight - r.left);
        t.style.width = availW + 'px';
        t.style.maxWidth = availW + 'px';
      }
    });
  }

  function syncShelfPlacement() {
    updateMascotGeometry();
  }

  var MODEL_PRESETS = {
    elastic: {
      spring: { amplitude: 1.0, frequency: 3.0, decay: 3.8, isMirrored: false },
      rubber: { amplitude: 1.35, frequency: 2.2, decay: 3.0, isMirrored: false },
      snappy: { amplitude: 0.85, frequency: 4.5, decay: 6.2, isMirrored: false }
    },
    bounce: {
      gravity:  { bounces: 3, stiffness: 0.55, isMirrored: false },
      heavy:    { bounces: 2, stiffness: 0.35, isMirrored: false },
      pingpong: { bounces: 6, stiffness: 0.78, isMirrored: false }
    },
    custom: {
      wave: {
        points: JSON.parse(JSON.stringify(DEFAULT_CUSTOM_ANCHORS)),
        isMirrored: false
      },
      dip: {
        points: [
          { x: 0.00, y: 0.00, cx1: 0.00, cy1: 0.00, cx2: 0.14, cy2: -0.28 },
          { x: 0.28, y: -0.18, cx1: 0.18, cy1: -0.25, cx2: 0.42, cy2: 0.06 },
          { x: 1.00, y: 1.00, cx1: 0.58, cy1: 1.00, cx2: 1.00, cy2: 1.00 }
        ],
        isMirrored: false
      },
      pop: {
        points: [
          { x: 0.00, y: 0.00, cx1: 0.00, cy1: 0.00, cx2: 0.12, cy2: 1.25 },
          { x: 0.54, y: 1.18, cx1: 0.34, cy1: 1.25, cx2: 0.74, cy2: 0.96 },
          { x: 1.00, y: 1.00, cx1: 0.88, cy1: 1.00, cx2: 1.00, cy2: 1.00 }
        ],
        isMirrored: false
      }
    }
  };

  function buildPresetGraphSvg(model, params) {
    var samples = [];
    if (model === 'steps') {
      var n = Math.max(2, Math.round((params && params.count) || 8));
      var pos = (params && params.position) || 'end';
      var steps = Math.max(60, n * 6);
      for (var s = 0; s <= steps; s++) {
        var su = s / steps;
        samples.push({ x: su, y: evalModelAt('steps', { count: n, position: pos, isMirrored: !!(params && params.isMirrored) }, su) });
      }
    } else {
      var count = 52;
      for (var i = 0; i <= count; i++) {
        var u = i / count;
        var val = evalModelAt(model, params, u);
        samples.push({ x: u, y: (typeof val === 'number' && !isNaN(val)) ? val : u });
      }
    }

    var minY = 0, maxY = 1;
    for (var k = 0; k < samples.length; k++) {
      if (samples[k].y < minY) minY = samples[k].y;
      if (samples[k].y > maxY) maxY = samples[k].y;
    }
    var span = Math.max(0.2, maxY - minY);
    var padX = 4, padY = 3.5, plotW = 32, plotH = 17;
    function mapX(uVal) { return padX + uVal * plotW; }
    function mapY(yVal) { return padY + (1 - (yVal - minY) / span) * plotH; }

    var d = '';
    for (var j = 0; j < samples.length; j++) {
      var px = mapX(samples[j].x).toFixed(2);
      var py = mapY(samples[j].y).toFixed(2);
      d += (j === 0 ? 'M' : 'L') + px + ' ' + py + ' ';
    }
    var y0 = mapY(0).toFixed(2);
    var y1 = mapY(1).toFixed(2);
    var first = samples[0], last = samples[samples.length - 1];
    return '<svg class="kc-chip-svg" viewBox="0 0 40 24" preserveAspectRatio="none">' +
      '<line x1="' + padX + '" y1="' + y1 + '" x2="' + (padX + plotW) + '" y2="' + y1 + '" />' +
      '<line x1="' + padX + '" y1="' + y0 + '" x2="' + (padX + plotW) + '" y2="' + y0 + '" />' +
      '<path d="' + d.trim() + '" />' +
      '<circle cx="' + mapX(first.x).toFixed(2) + '" cy="' + mapY(first.y).toFixed(2) + '" r="1.6" />' +
      '<circle cx="' + mapX(last.x).toFixed(2) + '" cy="' + mapY(last.y).toFixed(2) + '" r="1.6" />' +
      '</svg>';
  }

  function populatePresetChipPreview(btn, model, params, labelText) {
    if (!btn) return;
    var existingLbl = btn.querySelector('.kc-chip-lbl');
    var text = (typeof labelText === 'string') ? labelText : (existingLbl ? existingLbl.textContent : btn.textContent.trim());
    btn.classList.add('kc-preset-chip');
    btn.innerHTML = '<span class="kc-chip-svg-wrap">' + buildPresetGraphSvg(model, params) + '</span>' +
      '<span class="kc-chip-lbl"></span>';
    btn.querySelector('.kc-chip-lbl').textContent = text;
  }

  function renderQuickPresetPreviews() {
    document.querySelectorAll('[data-elastic-preset]').forEach(function (btn) {
      var key = btn.getAttribute('data-elastic-preset');
      if (MODEL_PRESETS.elastic[key]) {
        populatePresetChipPreview(btn, 'elastic', Object.assign({}, MODEL_PRESETS.elastic[key], { isMirrored: !!state.elastic.isMirrored }));
      }
    });
    document.querySelectorAll('[data-bounce-preset]').forEach(function (btn) {
      var key = btn.getAttribute('data-bounce-preset');
      if (MODEL_PRESETS.bounce[key]) {
        populatePresetChipPreview(btn, 'bounce', Object.assign({}, MODEL_PRESETS.bounce[key], { isMirrored: !!state.bounce.isMirrored }));
      }
    });
    document.querySelectorAll('[data-step-preset]').forEach(function (btn) {
      var n = parseInt(btn.getAttribute('data-step-preset'), 10);
      if (!isNaN(n)) populatePresetChipPreview(btn, 'steps', { count: n, position: state.steps.position, isMirrored: false });
    });
    document.querySelectorAll('[data-custom-preset]').forEach(function (btn) {
      var key = btn.getAttribute('data-custom-preset');
      if (MODEL_PRESETS.custom[key]) populatePresetChipPreview(btn, 'custom', MODEL_PRESETS.custom[key]);
    });
  }

  function renderSavedModelChips() {
    ['elastic', 'bounce', 'steps', 'custom'].forEach(function (m) {
      var row = el('kc-' + m + '-saved-row');
      if (!row) return;
      row.innerHTML = '';
      var items = state.userPresets.filter(function (p) { return p.model === m; });
      row.classList.toggle('hidden', items.length === 0);
      items.forEach(function (preset) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'kc-chip kc-preset-chip';
        populatePresetChipPreview(btn, m, preset.params, preset.name);
        btn.addEventListener('click', function () {
          state[m] = JSON.parse(JSON.stringify(preset.params));
          syncParamControlsToState();
          renderModelCanvas();
          playPreviewMotion();
        });
        var del = document.createElement('span');
        del.className = 'kc-saved-del';
        del.textContent = '×';
        del.title = 'Delete preset';
        del.addEventListener('click', function (ev) {
          ev.stopPropagation();
          state.userPresets = state.userPresets.filter(function (x) { return x.id !== preset.id; });
          saveUserPresets();
          renderSavedModelChips();
        });
        btn.appendChild(del);
        row.appendChild(btn);
      });
    });
  }

  function renderMixedPresets() {
    renderSavedModelChips();
  }

  var cachedMascotContour = null;

  function extractMascotDominantColor(imgEl) {
    if (!imgEl || !imgEl.naturalWidth || !imgEl.naturalHeight) return;
    try {
      var sampleW = Math.min(160, imgEl.naturalWidth);
      var sampleH = Math.max(20, Math.round(sampleW * (imgEl.naturalHeight / imgEl.naturalWidth)));
      var cv = document.createElement('canvas');
      cv.width = sampleW;
      cv.height = sampleH;
      var ctx = cv.getContext('2d');
      ctx.drawImage(imgEl, 0, 0, sampleW, sampleH);
      var data = ctx.getImageData(0, 0, sampleW, sampleH).data;

      // Build 32-band silhouette left contour for accurate settings tight-wrap
      var bands = 32;
      var leftFrac = [];
      for (var bIdx = 0; bIdx < bands; bIdx++) {
        var y0 = Math.floor((bIdx * sampleH) / bands);
        var y1 = Math.floor(((bIdx + 1) * sampleH) / bands);
        var minX = sampleW;
        for (var sy = y0; sy < y1; sy++) {
          var rowOff = sy * sampleW * 4;
          for (var sx = 0; sx < sampleW; sx++) {
            if (data[rowOff + sx * 4 + 3] >= 30) {
              if (sx < minX) minX = sx;
              break;
            }
          }
        }
        leftFrac.push(minX < sampleW ? (minX / sampleW) : 1);
      }
      cachedMascotContour = { leftFrac: leftFrac };
      requestAnimationFrame(function () {
        updateMainPanelsTightWrap();
        if (document.body.classList.contains('kc-settings-open')) updateSettingsTightWrap();
      });

      if (kcTheme.shadowAuto === false) return;

      var bins = [];
      var weights = [];
      for (var b = 0; b < 12; b++) { bins.push([]); weights.push(0); }
      var nonWhite = [];

      for (var i = 0; i < data.length; i += 8) {
        var r = data[i], g = data[i + 1], bCh = data[i + 2], a = data[i + 3];
        if (a < 180) continue;
        var rn = r / 255, gn = g / 255, bn = bCh / 255;
        var mx = Math.max(rn, gn, bn);
        var mn = Math.min(rn, gn, bn);
        var d = mx - mn;
        var sat = mx > 0 ? d / mx : 0;
        if (sat > 0.20 && mx > 0.18 && mx < 0.94) {
          var hue = 0;
          if (d > 0) {
            if (mx === rn) hue = ((gn - bn) / d + (gn < bn ? 6 : 0)) / 6;
            else if (mx === gn) hue = ((bn - rn) / d + 2) / 6;
            else hue = ((rn - gn) / d + 4) / 6;
          }
          var bi = Math.floor(hue * 12) % 12;
          bins[bi].push([r, g, bCh]);
          weights[bi] += 0.4 + sat;
        }
        if (mx < 0.86) nonWhite.push([r, g, bCh]);
      }

      var bestIdx = 0;
      for (var k = 1; k < 12; k++) {
        if (weights[k] > weights[bestIdx]) bestIdx = k;
      }
      var chosen = (bins[bestIdx] && bins[bestIdx].length > 15) ? bins[bestIdx] : nonWhite;
      if (chosen.length > 0) {
        var sr = 0, sg = 0, sb = 0;
        for (var j = 0; j < chosen.length; j++) {
          sr += chosen[j][0]; sg += chosen[j][1]; sb += chosen[j][2];
        }
        var ar = Math.round(sr / chosen.length);
        var ag = Math.round(sg / chosen.length);
        var ab = Math.round(sb / chosen.length);
        var col = 'rgba(' + ar + ', ' + ag + ', ' + ab + ', 0.88)';
        kcTheme.computedShadow = col;
        document.documentElement.style.setProperty('--kc-mascot-shadow', col);
        var hex = '#' + ((1 << 24) + (ar << 16) + (ag << 8) + ab).toString(16).slice(1);
        if (el('kc-pref-shadow-color')) el('kc-pref-shadow-color').value = hex;
        if (el('kc-pref-shadow-swatch')) el('kc-pref-shadow-swatch').textContent = 'Auto ' + hex.toUpperCase();
      }
    } catch (e) {}
  }

  function setOutputMode(mode) {
    state.outputMode = (mode === 'expr') ? 'expr' : 'bake';
    var bBake = el('kc-mode-bake'), bExpr = el('kc-mode-expr');
    if (bBake) bBake.classList.toggle('active', state.outputMode === 'bake');
    if (bExpr) bExpr.classList.toggle('active', state.outputMode === 'expr');
    var stepsBadge = el('kc-steps-badge');
    if (stepsBadge) stepsBadge.textContent = state.outputMode === 'expr' ? 'Expression' : 'Hold Keys ✓';
  }

  // ── Invert Active Curve ───────────────────────────────────────

  function invertActiveCurve() {
    var m = state.activeModel;
    if (m === 'bezier') {
      var b = getLiveBezierArray();
      var inv = [
        parseFloat((1 - b[2]).toFixed(3)),
        parseFloat((1 - b[3]).toFixed(3)),
        parseFloat((1 - b[0]).toFixed(3)),
        parseFloat((1 - b[1]).toFixed(3))
      ];
      state.bezier = inv;
      if (typeof GraphPanel !== 'undefined' && typeof CubicBezier === 'function') {
        try { GraphPanel.animateTo(new CubicBezier(inv)); } catch (e) {}
      }
      setStatusToast('Inverted Bézier curve', 'ok');
    } else if (m === 'elastic' || m === 'bounce') {
      state[m].isMirrored = !state[m].isMirrored;
      var chip = el('kc-' + m + '-mirror');
      if (chip) chip.classList.toggle('active', state[m].isMirrored);
      renderQuickPresetPreviews();
      renderModelCanvas();
      setStatusToast('Mirrored ' + m + ' curve', 'ok');
    } else if (m === 'steps') {
      state.steps.position = state.steps.position === 'end' ? 'start' : (state.steps.position === 'start' ? 'both' : 'end');
      document.querySelectorAll('.kc-step-pos').forEach(function (c) {
        var pos = c.getAttribute('data-pos');
        c.classList.toggle('active', pos === state.steps.position);
        c.textContent = (pos === 'start' ? 'Start' : pos === 'end' ? 'End' : 'Both') + (pos === state.steps.position ? ' ✓' : '');
      });
      renderQuickPresetPreviews();
      renderModelCanvas();
      setStatusToast('Steps position: ' + state.steps.position, 'ok');
    } else if (m === 'custom') {
      var orig = state.custom.points;
      var rev = [];
      for (var i = orig.length - 1; i >= 0; i--) {
        var s = orig[i];
        rev.push({
          x: parseFloat((1 - s.x).toFixed(3)),
          y: parseFloat((1 - s.y).toFixed(3)),
          cx1: s.cx2 !== undefined ? parseFloat((1 - s.cx2).toFixed(3)) : undefined,
          cy1: s.cy2 !== undefined ? parseFloat((1 - s.cy2).toFixed(3)) : undefined,
          cx2: s.cx1 !== undefined ? parseFloat((1 - s.cx1).toFixed(3)) : undefined,
          cy2: s.cy1 !== undefined ? parseFloat((1 - s.cy1).toFixed(3)) : undefined
        });
      }
      state.custom.points = rev;
      renderModelCanvas();
      setStatusToast('Inverted custom path', 'ok');
    }
    if (m === 'bezier') setTimeout(playPreviewMotion, 220);
    else playPreviewMotion();
    updateExprModalIfOpen();
  }

  // ── Expression Generation & Inspector Modal ───────────────────

  function buildExpressionString() {
    var m = state.activeModel;
    if (m === 'bezier') {
      parseBezierFromFlowPill();
      var b = state.bezier;
      return '// Flow / CSS Cubic-Bezier\ncubic-bezier(' +
        b[0].toFixed(2) + ', ' + b[1].toFixed(2) + ', ' + b[2].toFixed(2) + ', ' + b[3].toFixed(2) + ')';
    }
    if (m === 'elastic') {
      var ep = state.elastic;
      return [
        '// Kaycee Flow — Elastic Wave' + (ep.isMirrored ? ' (Mirrored)' : ''),
        'var amp = ' + ep.amplitude.toFixed(4) + ';',
        'var freq = ' + ep.frequency.toFixed(4) + ';',
        'var decay = ' + ep.decay.toFixed(4) + ';',
        'var isMirrored = ' + ep.isMirrored + ';',
        'var n = numKeys;',
        'if (n < 2) value;',
        'else {',
        '  var t1 = key(1).time, t2 = key(n).time;',
        '  var v1 = key(1).value, v2 = key(n).value;',
        '  var u = Math.max(0, Math.min(1, (time - t1) / Math.max(0.0001, t2 - t1)));',
        '  var t = isMirrored ? (1 - u) : u;',
        '  var ease = (t <= 0) ? 0 : (t >= 1) ? 1 : 1 - amp * Math.exp(-decay * t) * Math.cos(freq * Math.PI * 2 * t);',
        '  var fe = isMirrored ? (1 - ease) : ease;',
        '  if (v1.length !== undefined) {',
        '    var out = []; for (var i = 0; i < v1.length; i++) out[i] = v1[i] + (v2[i] - v1[i]) * fe; out;',
        '  } else v1 + (v2 - v1) * fe;',
        '}'
      ].join('\n');
    }
    if (m === 'bounce') {
      var bp = state.bounce;
      return [
        '// Kaycee Flow — Physical Bounce' + (bp.isMirrored ? ' (Mirrored)' : ''),
        'var bounces = ' + bp.bounces + ', k = ' + bp.stiffness.toFixed(4) + ';',
        'var isMirrored = ' + bp.isMirrored + ';',
        'var n = numKeys;',
        'if (n < 2) value;',
        'else {',
        '  var u = Math.max(0, Math.min(1, (time - key(1).time) / Math.max(0.0001, key(n).time - key(1).time)));',
        '  var t = isMirrored ? (1 - u) : u, totalW = 1;',
        '  for (var b = 1; b <= bounces; b++) totalW += 2 * Math.sqrt(Math.pow(k, b));',
        '  var x = t * totalW, ease = 1;',
        '  if (x <= 1) ease = x * x;',
        '  else { var acc = 1; for (var b = 1; b <= bounces; b++) { var h = Math.pow(k, b), bw = 2 * Math.sqrt(h);',
        '    if (x <= acc + bw || b === bounces) { var du = x - (acc + bw * 0.5); ease = 1 - Math.max(0, h - du * du); break; } acc += bw; } }',
        '  var fe = isMirrored ? (1 - ease) : ease;',
        '  linear(fe, 0, 1, key(1).value, key(n).value);',
        '}'
      ].join('\n');
    }
    if (m === 'steps') {
      var sp = state.steps;
      var fn = sp.position === 'start' ? 'Math.ceil' : (sp.position === 'both' ? 'Math.round' : 'Math.floor');
      return [
        '// Kaycee Flow — Steps (' + sp.count + ' · ' + sp.position + ')',
        'var steps = ' + sp.count + ';',
        'var u = Math.max(0, Math.min(1, (time - key(1).time) / Math.max(0.0001, key(numKeys).time - key(1).time)));',
        'var ease = ' + fn + '(u * steps) / steps;',
        'linear(ease, 0, 1, key(1).value, key(numKeys).value);'
      ].join('\n');
    }
    return [
      '// Kaycee Flow — Custom Multi-Anchor Path (' + state.custom.points.length + ' pts)',
      '// Mode: ' + (state.outputMode === 'expr' ? 'Piecewise Expression' : 'Smart Keyframe Bake'),
      'var pts = ' + JSON.stringify(state.custom.points.map(function (a) {
        return [+a.x.toFixed(3), +a.y.toFixed(3)];
      })) + ';'
    ].join('\n');
  }

  function updateExprModalIfOpen() {
    var modal = el('kc-expr-modal');
    if (!modal || !modal.classList.contains('open')) return;
    var badge = el('kc-expr-model-badge');
    var pre = el('kc-expr-code');
    if (badge) badge.textContent = state.activeModel.toUpperCase();
    if (pre) pre.textContent = buildExpressionString();
  }

  // ── Apply Active Model / Remove Expressions ───────────────────

  function applyActiveModel() {
    var m = state.activeModel;
    if (m === 'bezier') {
      var bApply = el('btn_applyValues');
      if (bApply) bApply.click();
      return;
    }
    setStatusToast('Applying ' + m + '...');
    var fnCall = '';
    if (m === 'elastic') fnCall = 'kc_applyElastic(' + JSON.stringify(JSON.stringify(state.elastic)) + ')';
    else if (m === 'bounce') fnCall = 'kc_applyBounce(' + JSON.stringify(JSON.stringify(state.bounce)) + ')';
    else if (m === 'steps') {
      var sp = Object.assign({ mode: state.outputMode }, state.steps);
      fnCall = 'kc_applySteps(' + JSON.stringify(JSON.stringify(sp)) + ')';
    } else if (m === 'custom') {
      var cp = Object.assign({ mode: state.outputMode }, state.custom);
      fnCall = 'kc_applyCustomPath(' + JSON.stringify(JSON.stringify(cp)) + ')';
    }
    runKcJSX(fnCall, function (res) {
      if (res && res.ok) {
        setStatusToast('Applied ' + m + ' (' + (res.modified || 0) + ')', 'ok');
      } else {
        setStatusToast((res && res.error) ? res.error : 'Select keyframes in AE', 'err');
      }
    });
  }

  function removeExpressions() {
    runKcJSX('kc_removeExpressions()', function (res) {
      if (res && res.ok) setStatusToast('Removed expr from ' + (res.modified || 0) + ' props', 'ok');
      else setStatusToast((res && res.error) ? res.error : 'AE offline', 'err');
    });
  }

  // ── AE Playhead Polling (Lightweight) ─────────────────────────

  function startPlayheadPolling() {
    setInterval(function () {
      if (!state.playheadSync || !hasCEP || document.hidden || state.previewRaf) return;
      runKcJSX('kc_getPlayheadInfo()', function (res) {
        if (res && res.ok && res.range && res.range[1] > res.range[0]) {
          var tNorm = (res.time - res.range[0]) / (res.range[1] - res.range[0]);
          state.playheadT = Math.max(0, Math.min(1, tNorm));
          var fps = res.frameRate || 24;
          var sec = Math.floor(Math.max(0, res.time));
          var frm = Math.round((Math.max(0, res.time) - sec) * fps);
          state.playheadTimeStr = String(sec).padStart(2, '0') + ':' + String(frm).padStart(2, '0');
          var mini = el('kc-sync-time-mini');
          if (mini) mini.textContent = state.playheadTimeStr;
          renderPlayheadOverlay();
        } else {
          if (state.playheadT !== null) {
            state.playheadT = null;
            renderPlayheadOverlay();
          }
        }
      });
    }, 450);
  }

  // ── Mixed Multi-Model Presets Grid ────────────────────────────

  function loadUserPresets() {
    try {
      var raw = localStorage.getItem('kaycee_flow_model_presets');
      state.userPresets = raw ? JSON.parse(raw) : [];
    } catch (e) { state.userPresets = []; }
  }

  function saveUserPresets() {
    try { localStorage.setItem('kaycee_flow_model_presets', JSON.stringify(state.userPresets)); } catch (e) {}
  }

  // ── Saved Presets Per Model (No Multi-Model Quick clutter) ──────

  function renderMixedPresets() {
    renderSavedModelChips();
  }

  // ── Parameter Slider & Preset Synchronization ─────────────────

  function syncParamControlsToState() {
    var e = state.elastic;
    if (el('kc-in-amp')) { el('kc-in-amp').value = e.amplitude; el('kc-val-amp').textContent = e.amplitude.toFixed(2); }
    if (el('kc-in-freq')) { el('kc-in-freq').value = e.frequency; el('kc-val-freq').textContent = e.frequency.toFixed(1); }
    if (el('kc-in-decay')) { el('kc-in-decay').value = e.decay; el('kc-val-decay').textContent = e.decay.toFixed(1); }
    if (el('kc-elastic-formula')) {
      el('kc-elastic-formula').textContent = '1 - ' + e.amplitude.toFixed(2) + '*exp(-' + e.decay.toFixed(1) + 't)*cos(' + e.frequency.toFixed(1) + '*2πt)';
    }

    var b = state.bounce;
    if (el('kc-in-bounces')) { el('kc-in-bounces').value = b.bounces; el('kc-val-bounces').textContent = b.bounces; }
    if (el('kc-in-stiff')) { el('kc-in-stiff').value = b.stiffness; el('kc-val-stiff').textContent = b.stiffness.toFixed(2); }

    var s = state.steps;
    if (el('kc-in-steps')) { el('kc-in-steps').value = s.count; el('kc-val-steps').textContent = s.count; }

    var cpBadge = el('kc-custom-pts-badge');
    if (cpBadge) cpBadge.textContent = state.custom.points.length + ' / 10 Pts';
  }

  function bindParameterControls() {
    if (el('kc-in-amp')) {
      el('kc-in-amp').addEventListener('input', function () {
        state.elastic.amplitude = parseFloat(this.value); syncParamControlsToState(); renderModelCanvas(); resetPreviewPosition();
      });
      el('kc-in-amp').addEventListener('change', playPreviewMotion);
    }
    if (el('kc-in-freq')) {
      el('kc-in-freq').addEventListener('input', function () {
        state.elastic.frequency = parseFloat(this.value); syncParamControlsToState(); renderModelCanvas(); resetPreviewPosition();
      });
      el('kc-in-freq').addEventListener('change', playPreviewMotion);
    }
    if (el('kc-in-decay')) {
      el('kc-in-decay').addEventListener('input', function () {
        state.elastic.decay = parseFloat(this.value); syncParamControlsToState(); renderModelCanvas(); resetPreviewPosition();
      });
      el('kc-in-decay').addEventListener('change', playPreviewMotion);
    }

    var elasticPresets = MODEL_PRESETS.elastic;
    document.querySelectorAll('[data-elastic-preset]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var key = this.getAttribute('data-elastic-preset');
        if (elasticPresets[key]) {
          state.elastic = Object.assign({}, elasticPresets[key]);
          document.querySelectorAll('[data-elastic-preset]').forEach(function (b) { b.classList.remove('active'); });
          this.classList.add('active');
          syncParamControlsToState();
          renderModelCanvas();
          playPreviewMotion();
        }
      });
    });

    if (el('kc-elastic-mirror')) el('kc-elastic-mirror').addEventListener('click', function () {
      invertActiveCurve();
    });

    if (el('kc-in-bounces')) {
      el('kc-in-bounces').addEventListener('input', function () {
        state.bounce.bounces = parseInt(this.value, 10); syncParamControlsToState(); renderModelCanvas(); resetPreviewPosition();
      });
      el('kc-in-bounces').addEventListener('change', playPreviewMotion);
    }
    if (el('kc-in-stiff')) {
      el('kc-in-stiff').addEventListener('input', function () {
        state.bounce.stiffness = parseFloat(this.value); syncParamControlsToState(); renderModelCanvas(); resetPreviewPosition();
      });
      el('kc-in-stiff').addEventListener('change', playPreviewMotion);
    }

    var bouncePresets = MODEL_PRESETS.bounce;
    document.querySelectorAll('[data-bounce-preset]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var key = this.getAttribute('data-bounce-preset');
        if (bouncePresets[key]) {
          state.bounce = Object.assign({}, bouncePresets[key]);
          document.querySelectorAll('[data-bounce-preset]').forEach(function (b) { b.classList.remove('active'); });
          this.classList.add('active');
          syncParamControlsToState();
          renderModelCanvas();
          playPreviewMotion();
        }
      });
    });
    if (el('kc-bounce-mirror')) el('kc-bounce-mirror').addEventListener('click', function () { invertActiveCurve(); });

    if (el('kc-in-steps')) {
      el('kc-in-steps').addEventListener('input', function () {
        state.steps.count = parseInt(this.value, 10); syncParamControlsToState(); renderModelCanvas(); resetPreviewPosition();
      });
      el('kc-in-steps').addEventListener('change', playPreviewMotion);
    }
    document.querySelectorAll('.kc-step-pos').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.steps.position = this.getAttribute('data-pos');
        document.querySelectorAll('.kc-step-pos').forEach(function (c) {
          var pos = c.getAttribute('data-pos');
          c.classList.toggle('active', pos === state.steps.position);
          c.textContent = (pos === 'start' ? 'Start' : pos === 'end' ? 'End' : 'Both') + (pos === state.steps.position ? ' ✓' : '');
        });
        renderQuickPresetPreviews();
        renderModelCanvas();
        playPreviewMotion();
      });
    });
    document.querySelectorAll('[data-step-preset]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.steps.count = parseInt(this.getAttribute('data-step-preset'), 10);
        document.querySelectorAll('[data-step-preset]').forEach(function (b) { b.classList.remove('active'); });
        this.classList.add('active');
        syncParamControlsToState();
        renderModelCanvas();
        playPreviewMotion();
      });
    });

    document.querySelectorAll('[data-custom-preset]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var key = this.getAttribute('data-custom-preset');
        if (MODEL_PRESETS.custom[key]) {
          state.custom = JSON.parse(JSON.stringify(MODEL_PRESETS.custom[key]));
          document.querySelectorAll('[data-custom-preset]').forEach(function (b) { b.classList.remove('active'); });
          this.classList.add('active');
          syncParamControlsToState();
          renderModelCanvas();
          playPreviewMotion();
        }
      });
    });

    renderQuickPresetPreviews();

    if (el('kc-custom-add')) el('kc-custom-add').addEventListener('click', function () {
      var pts = state.custom.points;
      if (pts.length >= 10) return;
      var a = pts[pts.length - 2], b = pts[pts.length - 1];
      var nx = (a.x + b.x) * 0.5, ny = (a.y + b.y) * 0.5;
      pts.splice(pts.length - 1, 0, { x: nx, y: ny, cx1: nx - 0.06, cy1: ny - 0.1, cx2: nx + 0.06, cy2: ny + 0.1 });
      syncParamControlsToState(); renderModelCanvas();
    });

    if (el('kc-custom-del')) el('kc-custom-del').addEventListener('click', function () {
      var pts = state.custom.points;
      if (pts.length <= 2) return;
      pts.splice(pts.length - 2, 1);
      syncParamControlsToState(); renderModelCanvas();
    });

    if (el('kc-custom-mirror')) el('kc-custom-mirror').addEventListener('click', function () { invertActiveCurve(); });
    if (el('kc-toggle-snap')) el('kc-toggle-snap').addEventListener('click', function () {
      state.shiftSnap = !state.shiftSnap;
      this.classList.toggle('active', state.shiftSnap);
      this.textContent = state.shiftSnap ? 'Shift · Snap Grid ✓' : 'Shift · Snap Grid';
    });
  }

  // ── Kaycee-CEP Theme, Wallpaper & Character Customizer ────────

  var kcTheme = {
    accent: '#1d6ff2',
    bgBlur: 0,
    cardBlur: 6,
    mascotEnabled: true,
    mascotMode: 'side', // 'side' (Open Sky) | 'front' (Foreground) | 'behind' (Behind UI)
    mascotScale: 108,
    mascotX: 0,
    mascotY: 0,
    mascotOpacity: 100,
    shadowAuto: true,
    shadowColor: '#d0b487',
    computedShadow: 'rgba(208, 180, 135, 0.88)',
    mascotName: 'Summer_Mascot.png',
    bgName: 'Anime_Sky.png',
    bgType: 'image',
    bgPath: '',
    bgCleared: false,
    hasCustomBg: false,
    hasCustomMascot: false
  };
  var cachedBgDataURL = null;
  var cachedMascotDataURL = null;

  function toFileUrl(fp) {
    if (!fp) return '';
    var norm = String(fp).replace(/\\/g, '/');
    if (norm.indexOf('file:///') === 0 || norm.indexOf('data:') === 0 || norm.indexOf('blob:') === 0) return norm;
    if (norm.charAt(0) !== '/') norm = '/' + norm;
    return encodeURI('file://' + norm).replace(/#/g, '%23');
  }

  function findFFmpegBin() {
    if (!nFs) return null;
    var candidates = [
      'C:\\Program Files\\Common Files\\Adobe\\CEP\\extensions\\Kaycee-CEP\\bin\\ffmpeg.exe',
      'D:\\Kaycee-CEP\\bin\\ffmpeg.exe'
    ];
    for (var i = 0; i < candidates.length; i++) {
      try { if (nFs.existsSync(candidates[i])) return candidates[i]; } catch (e) {}
    }
    return 'ffmpeg';
  }

  var activeTranscodes = {};
  function transcodeVideoToWebM(inputPath, cb) {
    if (!nCp || !nFs || !nPath || !nOs || !inputPath) {
      if (cb) cb(new Error('No Node/FFmpeg runtime'));
      return;
    }
    try {
      var cacheDir = nPath.join(nOs.tmpdir(), 'kc_flow_wallpapers');
      if (!nFs.existsSync(cacheDir)) nFs.mkdirSync(cacheDir, { recursive: true });
      var st = nFs.statSync(inputPath);
      var key = inputPath + '_' + st.size + '_' + Math.round(st.mtimeMs || 0);
      var h = 0;
      for (var i = 0; i < key.length; i++) { h = ((h << 5) - h) + key.charCodeAt(i); h |= 0; }
      var outWebM = nPath.join(cacheDir, 'bg_' + Math.abs(h) + '.webm');
      if (nFs.existsSync(outWebM) && nFs.statSync(outWebM).size > 2048) {
        if (cb) cb(null, outWebM);
        return;
      }
      if (activeTranscodes[outWebM]) {
        if (cb) activeTranscodes[outWebM].push(cb);
        return;
      }
      activeTranscodes[outWebM] = cb ? [cb] : [];
      var ff = findFFmpegBin();
      if (el('kc-bg-name')) el('kc-bg-name').textContent = 'Converting MP4 → WebM...';
      setStatusToast('Converting bg video...');
      var args = [
        '-y', '-i', inputPath, '-an',
        '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '4',
        '-crf', '24', '-b:v', '2500k',
        '-vf', "scale='min(1280,iw)':-2",
        outWebM
      ];
      nCp.execFile(ff, args, { windowsHide: true }, function (err) {
        var q = activeTranscodes[outWebM] || [];
        delete activeTranscodes[outWebM];
        q.forEach(function (fn) { fn(err, outWebM); });
      });
    } catch (ex) {
      if (cb) cb(ex);
    }
  }

  var kcDB = null;
  function openMediaDB(cb) {
    if (kcDB) { cb(kcDB); return; }
    if (!window.indexedDB) { cb(null); return; }
    var req = indexedDB.open('kcFlowMediaDB', 1);
    req.onupgradeneeded = function (e) { e.target.result.createObjectStore('media'); };
    req.onsuccess = function (e) { kcDB = e.target.result; cb(kcDB); };
    req.onerror = function () { cb(null); };
  }
  function dbPut(k, v) { openMediaDB(function (db) { if (db) db.transaction('media', 'readwrite').objectStore('media').put(v, k); }); }
  function dbGet(k, cb) {
    openMediaDB(function (db) {
      if (!db) { cb(null); return; }
      var r = db.transaction('media', 'readonly').objectStore('media').get(k);
      r.onsuccess = function () { cb(r.result || null); };
      r.onerror = function () { cb(null); };
    });
  }
  function dbDel(k) { openMediaDB(function (db) { if (db) db.transaction('media', 'readwrite').objectStore('media').delete(k); }); }

  function applyThemeVisuals(bgOverride, mascotOverride) {
    if (bgOverride !== undefined) cachedBgDataURL = bgOverride;
    if (mascotOverride !== undefined) cachedMascotDataURL = mascotOverride;

    var root = document.documentElement;
    var hex = kcTheme.accent || '#1d6ff2';
    var clean = hex.replace('#', '');
    var r = parseInt(clean.slice(0, 2), 16) || 29;
    var g = parseInt(clean.slice(2, 4), 16) || 111;
    var b = parseInt(clean.slice(4, 6), 16) || 242;
    root.style.setProperty('--kc-accent', hex);
    root.style.setProperty('--kc-accent-rgb', r + ',' + g + ',' + b);
    root.style.setProperty('--kc-accent-light', 'rgb(' + Math.min(255, r + 45) + ',' + Math.min(255, g + 45) + ',' + Math.min(255, b + 45) + ')');
    root.style.setProperty('--kc-blur-amount', kcTheme.bgBlur + 'px');
    root.style.setProperty('--kc-card-blur', kcTheme.cardBlur + 'px');
    document.body.classList.toggle('kc-no-bg-blur', !(kcTheme.bgBlur > 0));
    document.body.classList.toggle('kc-no-card-blur', !(kcTheme.cardBlur > 0));
    root.style.setProperty('--kc-mascot-scale', ((kcTheme.mascotScale || 115) / 100).toFixed(2));
    root.style.setProperty('--kc-mascot-x', (kcTheme.mascotX || 0) + 'px');
    root.style.setProperty('--kc-mascot-y', (kcTheme.mascotY || 0) + 'px');
    root.style.setProperty('--kc-mascot-opacity', ((kcTheme.mascotOpacity || 100) / 100).toFixed(2));

    if (kcTheme.shadowAuto === false && kcTheme.shadowColor) {
      var sc = kcTheme.shadowColor.replace('#', '');
      var sr = parseInt(sc.slice(0, 2), 16) || 208;
      var sg = parseInt(sc.slice(2, 4), 16) || 180;
      var sb = parseInt(sc.slice(4, 6), 16) || 135;
      root.style.setProperty('--kc-mascot-shadow', 'rgba(' + sr + ', ' + sg + ', ' + sb + ', 0.88)');
      if (el('kc-pref-shadow-swatch')) el('kc-pref-shadow-swatch').textContent = kcTheme.shadowColor.toUpperCase();
    } else if (kcTheme.computedShadow) {
      root.style.setProperty('--kc-mascot-shadow', kcTheme.computedShadow);
    }

    var mode = kcTheme.mascotMode || (kcTheme.mascotBehind ? 'behind' : 'side');
    kcTheme.mascotMode = mode;
    document.body.classList.toggle('kc-mascot-off', !kcTheme.mascotEnabled);
    document.body.classList.toggle('kc-mascot-front', kcTheme.mascotEnabled && mode === 'front');
    document.body.classList.toggle('kc-mascot-behind', kcTheme.mascotEnabled && mode === 'behind');

    var mImg = el('kc-mascot-img'), thumb = el('kc-char-thumb');
    var srcMascot = (kcTheme.hasCustomMascot && cachedMascotDataURL) ? cachedMascotDataURL : 'assets/Summer_Mascot.png';
    if (mImg && mImg.getAttribute('src') !== srcMascot) mImg.src = srcMascot;
    if (thumb && thumb.getAttribute('src') !== srcMascot) thumb.src = srcMascot;
    if (mImg && mImg.complete && mImg.naturalWidth > 0) {
      extractMascotDominantColor(mImg);
    }

    var bgLayer = el('kc-bg-layer');
    if (bgLayer) {
      var oldVid = bgLayer.querySelector('video');
      var diskBgUrl = '';
      if (kcTheme.bgPath && (!nFs || nFs.existsSync(kcTheme.bgPath))) {
        diskBgUrl = toFileUrl(kcTheme.bgPath);
      }
      var useBg = kcTheme.hasCustomBg ? (diskBgUrl || cachedBgDataURL) : null;
      var isVidBg = useBg && (
        kcTheme.bgType === 'video' ||
        useBg.indexOf('data:video') === 0 ||
        /\.(webm|mp4|mov|mkv|m4v|avi|ogv)(\?|#|$)/i.test(useBg)
      );
      if (kcTheme.bgCleared) {
        if (oldVid) { try { oldVid.pause(); } catch (e) {} oldVid.remove(); }
        bgLayer.classList.remove('has-image');
        bgLayer.style.backgroundImage = 'none';
        bgLayer.style.background = '';
      } else if (isVidBg) {
        bgLayer.classList.remove('has-image');
        bgLayer.style.backgroundImage = 'none';
        bgLayer.style.background = '#0d1528';
        if (!oldVid || oldVid.src !== useBg) {
          if (oldVid) { try { oldVid.pause(); } catch (e) {} oldVid.remove(); }
          var v = document.createElement('video');
          v.src = useBg;
          v.autoplay = true;
          v.loop = true;
          v.muted = true;
          v.playsInline = true;
          v.style.width = '100%';
          v.style.height = '100%';
          v.style.objectFit = 'cover';
          v.style.display = 'block';
          v.onerror = function () {
            if (kcTheme.bgPath && !/\.webm(\?|#|$)/i.test(kcTheme.bgPath) && !v.dataset.kcConverting) {
              v.dataset.kcConverting = '1';
              transcodeVideoToWebM(kcTheme.bgPath, function (err, webmPath) {
                if (!err && webmPath) {
                  kcTheme.bgType = 'video';
                  kcTheme.bgPath = webmPath;
                  saveThemeSettings();
                  applyThemeVisuals(undefined, undefined);
                  setStatusToast('Video background active', 'ok');
                } else {
                  setStatusToast('Unsupported video (use WebM)', 'err');
                  if (el('kc-bg-name')) el('kc-bg-name').textContent = 'Use .webm / ffmpeg err';
                }
              });
            }
          };
          bgLayer.appendChild(v);
          try {
            v.load();
            var p = v.play();
            if (p && typeof p.catch === 'function') {
              p.catch(function () {
                document.addEventListener('click', function retryVid() {
                  v.play().catch(function () {});
                  document.removeEventListener('click', retryVid);
                }, { once: true });
              });
            }
          } catch (e) {}
        }
      } else if (useBg) {
        if (oldVid) { try { oldVid.pause(); } catch (e) {} oldVid.remove(); }
        bgLayer.classList.add('has-image');
        bgLayer.style.background = '';
        bgLayer.style.backgroundImage = 'url("' + useBg + '")';
      } else {
        if (oldVid) { try { oldVid.pause(); } catch (e) {} oldVid.remove(); }
        bgLayer.classList.add('has-image');
        bgLayer.style.background = '';
        bgLayer.style.backgroundImage = '';
      }
    }

    if (el('kc-quick-mascot-toggle')) el('kc-quick-mascot-toggle').checked = kcTheme.mascotEnabled;
    if (el('kc-chip-wrap')) {
      var chipLbl = !kcTheme.mascotEnabled ? 'Hidden' : (mode === 'front' ? 'Front ✓' : mode === 'behind' ? 'Behind ✓' : 'Sky ✓');
      el('kc-chip-wrap').textContent = chipLbl;
      el('kc-chip-wrap').classList.toggle('active', kcTheme.mascotEnabled);
    }
    if (el('kc-pref-wrap-side')) {
      el('kc-pref-wrap-side').classList.toggle('active', mode === 'side');
      el('kc-pref-wrap-side').textContent = mode === 'side' ? 'Open Sky ✓' : 'Open Sky';
    }
    if (el('kc-pref-wrap-front')) {
      el('kc-pref-wrap-front').classList.toggle('active', mode === 'front');
      el('kc-pref-wrap-front').textContent = mode === 'front' ? 'Foreground ✓' : 'Foreground';
    }
    if (el('kc-pref-wrap-behind')) {
      el('kc-pref-wrap-behind').classList.toggle('active', mode === 'behind');
      el('kc-pref-wrap-behind').textContent = mode === 'behind' ? 'Behind UI ✓' : 'Behind UI';
    }
    if (el('kc-shadow-auto-btn')) {
      el('kc-shadow-auto-btn').classList.toggle('active', kcTheme.shadowAuto !== false);
      el('kc-shadow-auto-btn').textContent = kcTheme.shadowAuto !== false ? 'Auto ✓' : 'Auto';
    }
    if (el('kc-pref-scale-val')) el('kc-pref-scale-val').textContent = kcTheme.mascotScale + '%';
    if (el('kc-pref-mx-val')) el('kc-pref-mx-val').textContent = (kcTheme.mascotX || 0) + 'px';
    if (el('kc-pref-my-val')) el('kc-pref-my-val').textContent = (kcTheme.mascotY || 0) + 'px';
    if (el('kc-pref-op-val')) el('kc-pref-op-val').textContent = kcTheme.mascotOpacity + '%';
    if (el('kc-pref-blur-val')) el('kc-pref-blur-val').textContent = kcTheme.bgBlur + 'px';
    if (el('kc-pref-cblur-val')) el('kc-pref-cblur-val').textContent = kcTheme.cardBlur + 'px';
    if (el('kc-pref-accent-hex')) el('kc-pref-accent-hex').textContent = hex.toUpperCase();
    if (el('kc-bg-name')) el('kc-bg-name').textContent = kcTheme.bgCleared ? 'Sky Gradient' : kcTheme.bgName;
    if (el('kc-char-name')) el('kc-char-name').textContent = kcTheme.mascotName;

    setTimeout(function () {
      updateMascotGeometry();
      if (state.activeModel === 'bezier' && typeof GraphPanel !== 'undefined' && GraphPanel.resizeCanvas) {
        try { GraphPanel.resizeCanvas(); GraphPanel.renderBezierCanvas(); } catch (e) {}
      }
    }, 25);
  }

  function saveThemeSettings() {
    try { localStorage.setItem('kaycee_flow_theme_v1', JSON.stringify(kcTheme)); } catch (e) {}
  }

  function loadThemeSettings() {
    try {
      var raw = localStorage.getItem('kaycee_flow_theme_v1');
      if (raw) {
        var parsed = JSON.parse(raw);
        Object.assign(kcTheme, parsed);
        if (!parsed.mascotMode && parsed.mascotBehind !== undefined) {
          kcTheme.mascotMode = parsed.mascotBehind ? 'behind' : 'side';
        }
      }
    } catch (e) {}
    if (el('kc-pref-accent')) el('kc-pref-accent').value = kcTheme.accent;
    if (el('kc-pref-blur')) el('kc-pref-blur').value = kcTheme.bgBlur;
    if (el('kc-pref-cblur')) el('kc-pref-cblur').value = kcTheme.cardBlur;
    if (el('kc-pref-scale')) el('kc-pref-scale').value = kcTheme.mascotScale;
    if (el('kc-pref-mx')) el('kc-pref-mx').value = kcTheme.mascotX || 0;
    if (el('kc-pref-my')) el('kc-pref-my').value = kcTheme.mascotY || 0;
    if (el('kc-pref-op')) el('kc-pref-op').value = kcTheme.mascotOpacity;
    if (el('kc-pref-shadow-color') && kcTheme.shadowColor) el('kc-pref-shadow-color').value = kcTheme.shadowColor;

    var bgUrl = null, chUrl = null, pending = 2;
    function done() { if (--pending <= 0) applyThemeVisuals(bgUrl, chUrl); }
    if (kcTheme.hasCustomBg && !kcTheme.bgPath) dbGet('bg', function (u) { bgUrl = u; done(); }); else done();
    if (kcTheme.hasCustomMascot) dbGet('mascot', function (u) { chUrl = u; done(); }); else done();
  }

  // ── Navigation, Dock & Modal Bindings ─────────────────────────

  function bindShellActions() {
    document.querySelectorAll('.kc-rail-btn[data-model]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        switchModel(this.getAttribute('data-model'));
      });
    });

    if (el('kc-preview-play')) el('kc-preview-play').addEventListener('click', togglePreviewPlayback);
    if (el('kc-btn-invert')) el('kc-btn-invert').addEventListener('click', invertActiveCurve);
    if (el('kc-btn-invert-head')) el('kc-btn-invert-head').addEventListener('click', invertActiveCurve);
    if (el('kc-btn-invert-preview')) el('kc-btn-invert-preview').addEventListener('click', invertActiveCurve);
    if (el('kc-rail-invert')) el('kc-rail-invert').addEventListener('click', invertActiveCurve);

    // Sync Flow Auto-Apply switch with #btn_applyValues & PrefsHandler
    var autoToggle = el('kc-auto-apply-toggle');
    var nativeApply = el('btn_applyValues');
    if (autoToggle && nativeApply) {
      var syncAutoUI = function () {
        autoToggle.checked = nativeApply.classList.contains('auto-apply');
        if ((nativeApply.textContent || '').trim() !== 'APPLY') {
          nativeApply.textContent = 'APPLY';
        }
      };
      setTimeout(syncAutoUI, 150);
      if (typeof MutationObserver === 'function') {
        new MutationObserver(syncAutoUI).observe(nativeApply, { attributes: true, attributeFilter: ['class'], childList: true, characterData: true, subtree: true });
      }
      autoToggle.addEventListener('change', function () {
        var on = !!this.checked;
        try {
          if (typeof PrefsHandler !== 'undefined' && PrefsHandler.set) PrefsHandler.set('autoApplyCurve', on);
          if (typeof Controls !== 'undefined' && Controls.setAutoApplyEnabled) Controls.setAutoApplyEnabled(on);
        } catch (e) {}
      });
    }

    var libEl = el('library');
    if (libEl) {
      libEl.addEventListener('click', function () {
        setTimeout(playPreviewMotion, 230);
      });
    }

    if (el('kc-chip-sync')) el('kc-chip-sync').addEventListener('click', function () {
      state.playheadSync = !state.playheadSync;
      this.classList.toggle('active', state.playheadSync);
      renderPlayheadOverlay();
    });

    if (el('kc-mode-bake')) el('kc-mode-bake').addEventListener('click', function () { setOutputMode('bake'); });
    if (el('kc-mode-expr')) el('kc-mode-expr').addEventListener('click', function () { setOutputMode('expr'); });
    if (el('kc-btn-apply-model')) el('kc-btn-apply-model').addEventListener('click', applyActiveModel);
    if (el('kc-btn-rm-expr-top')) el('kc-btn-rm-expr-top').addEventListener('click', removeExpressions);

    if (el('kc-rail-read')) el('kc-rail-read').addEventListener('click', function () {
      if (state.activeModel !== 'bezier') switchModel('bezier');
      var rBtn = el('btn_readValue'); if (rBtn) rBtn.click();
    });

    if (el('kc-rail-expr')) el('kc-rail-expr').addEventListener('click', function () {
      if (el('kc-expr-modal')) el('kc-expr-modal').classList.add('open');
      updateExprModalIfOpen();
    });
    if (el('kc-expr-close')) el('kc-expr-close').addEventListener('click', function () { el('kc-expr-modal').classList.remove('open'); });
    if (el('kc-expr-remove')) el('kc-expr-remove').addEventListener('click', removeExpressions);
    if (el('kc-expr-apply')) el('kc-expr-apply').addEventListener('click', function () {
      el('kc-expr-modal').classList.remove('open');
      if (state.activeModel === 'bezier') setOutputMode('bake'); else setOutputMode('expr');
      applyActiveModel();
    });
    if (el('kc-expr-copy')) el('kc-expr-copy').addEventListener('click', function () {
      var txt = el('kc-expr-code') ? el('kc-expr-code').textContent : '';
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(txt).catch(function () {});
      }
      this.textContent = 'Copied!';
      var self = this;
      setTimeout(function () { self.textContent = 'Copy Expression'; }, 1400);
    });

    function openSaveAction() {
      if (state.activeModel === 'bezier') {
        var sBtn = el('btn_saveCurve'); if (sBtn) sBtn.click();
      } else {
        if (el('kc-save-summary')) el('kc-save-summary').textContent = state.activeModel.toUpperCase() + ' preset';
        if (el('kc-save-name-input')) el('kc-save-name-input').value = '';
        el('kc-save-modal').classList.add('open');
        setTimeout(function () { if (el('kc-save-name-input')) el('kc-save-name-input').focus(); }, 50);
      }
    }
    if (el('kc-rail-save')) el('kc-rail-save').addEventListener('click', openSaveAction);
    if (el('kc-save-close')) el('kc-save-close').addEventListener('click', function () { el('kc-save-modal').classList.remove('open'); });
    if (el('kc-save-cancel')) el('kc-save-cancel').addEventListener('click', function () { el('kc-save-modal').classList.remove('open'); });
    if (el('kc-save-confirm')) el('kc-save-confirm').addEventListener('click', function () {
      var name = (el('kc-save-name-input').value || '').trim() || (state.activeModel + ' ' + (state.userPresets.length + 1));
      state.userPresets.push({
        id: 'usr_' + Date.now(),
        name: name,
        model: state.activeModel,
        params: JSON.parse(JSON.stringify(state[state.activeModel]))
      });
      saveUserPresets();
      renderMixedPresets();
      el('kc-save-modal').classList.remove('open');
      setStatusToast('Saved "' + name + '"', 'ok');
    });

    // Inline Settings Panel
    function openSettings() {
      el('kc-settings-panel').classList.add('open');
      document.body.classList.add('kc-settings-open');
      updateMascotGeometry();
      requestAnimationFrame(updateSettingsTightWrap);
    }
    function closeSettings() {
      el('kc-settings-panel').classList.remove('open');
      document.body.classList.remove('kc-settings-open');
      updateMascotGeometry();
    }
    if (el('kc-rail-prefs')) el('kc-rail-prefs').addEventListener('click', openSettings);
    if (el('kc-settings-close')) el('kc-settings-close').addEventListener('click', closeSettings);
    if (el('kc-open-flow-prefs')) el('kc-open-flow-prefs').addEventListener('click', function () {
      if (csInterface && hasCEP) csInterface.requestOpenExtension('com.aescripts.flow.preferences', '');
    });

    if (el('kc-quick-mascot-toggle')) el('kc-quick-mascot-toggle').addEventListener('change', function () {
      kcTheme.mascotEnabled = !!this.checked; saveThemeSettings(); applyThemeVisuals();
    });
    if (el('kc-chip-wrap')) el('kc-chip-wrap').addEventListener('click', function () {
      var modes = ['side', 'front', 'behind'];
      if (!kcTheme.mascotEnabled) {
        kcTheme.mascotEnabled = true;
        kcTheme.mascotMode = 'side';
      } else {
        var idx = modes.indexOf(kcTheme.mascotMode || 'side');
        kcTheme.mascotMode = modes[(idx + 1) % modes.length];
      }
      saveThemeSettings(); applyThemeVisuals();
    });

    if (el('kc-mascot-img')) {
      el('kc-mascot-img').addEventListener('load', function () {
        extractMascotDominantColor(this);
      });
    }

    if (el('kc-pick-bg')) el('kc-pick-bg').addEventListener('click', function () { el('kc-bg-input').click(); });
    if (el('kc-bg-input')) el('kc-bg-input').addEventListener('change', function (e) {
      var f = e.target.files[0]; if (!f) return;
      var isVid = (f.type && f.type.indexOf('video') === 0) || /\.(mp4|webm|mov|mkv|m4v|avi|ogv)$/i.test(f.name || '');
      kcTheme.bgCleared = false;
      kcTheme.hasCustomBg = true;
      kcTheme.bgName = f.name || 'Custom';
      kcTheme.bgType = isVid ? 'video' : 'image';

      if (isVid && f.path) {
        dbDel('bg');
        if (/\.webm$/i.test(f.path) || /\.ogv$/i.test(f.path)) {
          kcTheme.bgPath = f.path;
          saveThemeSettings();
          applyThemeVisuals(null, undefined);
          setStatusToast('Video background active', 'ok');
        } else {
          // AE CEPHtmlEngine12 lacks proprietary H.264 codecs: try native & auto-convert MP4/MOV/MKV via local FFmpeg
          kcTheme.bgPath = f.path;
          saveThemeSettings();
          applyThemeVisuals(null, undefined);
          if (nCp) {
            transcodeVideoToWebM(f.path, function (err, webmPath) {
              if (!err && webmPath) {
                kcTheme.bgPath = webmPath;
                saveThemeSettings();
                applyThemeVisuals(null, undefined);
                setStatusToast('Video background active', 'ok');
              }
            });
          }
        }
        return;
      }

      if (isVid && typeof URL !== 'undefined' && URL.createObjectURL) {
        kcTheme.bgPath = '';
        var blobUrl = URL.createObjectURL(f);
        saveThemeSettings();
        applyThemeVisuals(blobUrl, undefined);
      }

      var rd = new FileReader();
      rd.onload = function (ev) {
        kcTheme.bgPath = '';
        if (!isVid || (ev.target.result && ev.target.result.length < 18 * 1024 * 1024)) {
          dbPut('bg', ev.target.result);
        }
        saveThemeSettings();
        applyThemeVisuals(ev.target.result, undefined);
      };
      rd.readAsDataURL(f);
    });
    if (el('kc-clear-bg')) el('kc-clear-bg').addEventListener('click', function () {
      kcTheme.bgCleared = true; kcTheme.hasCustomBg = false; kcTheme.bgType = 'cleared'; kcTheme.bgPath = '';
      dbDel('bg'); saveThemeSettings(); applyThemeVisuals(null, undefined);
    });

    if (el('kc-pick-char')) el('kc-pick-char').addEventListener('click', function () { el('kc-char-input').click(); });
    if (el('kc-char-input')) el('kc-char-input').addEventListener('change', function (e) {
      var f = e.target.files[0]; if (!f) return;
      var rd = new FileReader();
      rd.onload = function (ev) {
        kcTheme.mascotEnabled = true; kcTheme.hasCustomMascot = true; kcTheme.mascotName = f.name;
        dbPut('mascot', ev.target.result); saveThemeSettings(); applyThemeVisuals(undefined, ev.target.result);
      };
      rd.readAsDataURL(f);
    });
    if (el('kc-reset-char')) el('kc-reset-char').addEventListener('click', function () {
      kcTheme.mascotEnabled = true; kcTheme.hasCustomMascot = false; kcTheme.mascotName = 'Summer_Mascot.png';
      kcTheme.shadowAuto = true; dbDel('mascot'); saveThemeSettings(); applyThemeVisuals(undefined, null);
    });
    if (el('kc-toggle-char')) el('kc-toggle-char').addEventListener('click', function () {
      kcTheme.mascotEnabled = !kcTheme.mascotEnabled; saveThemeSettings(); applyThemeVisuals();
    });
    if (el('kc-pref-wrap-side')) el('kc-pref-wrap-side').addEventListener('click', function () {
      kcTheme.mascotEnabled = true; kcTheme.mascotMode = 'side'; saveThemeSettings(); applyThemeVisuals();
    });
    if (el('kc-pref-wrap-front')) el('kc-pref-wrap-front').addEventListener('click', function () {
      kcTheme.mascotEnabled = true; kcTheme.mascotMode = 'front'; saveThemeSettings(); applyThemeVisuals();
    });
    if (el('kc-pref-wrap-behind')) el('kc-pref-wrap-behind').addEventListener('click', function () {
      kcTheme.mascotEnabled = true; kcTheme.mascotMode = 'behind'; saveThemeSettings(); applyThemeVisuals();
    });
    if (el('kc-shadow-auto-btn')) el('kc-shadow-auto-btn').addEventListener('click', function () {
      kcTheme.shadowAuto = true;
      if (el('kc-mascot-img')) extractMascotDominantColor(el('kc-mascot-img'));
      saveThemeSettings(); applyThemeVisuals();
    });
    if (el('kc-pref-shadow-color')) el('kc-pref-shadow-color').addEventListener('input', function () {
      kcTheme.shadowAuto = false; kcTheme.shadowColor = this.value; applyThemeVisuals();
    });
    if (el('kc-pref-accent')) el('kc-pref-accent').addEventListener('input', function () {
      kcTheme.accent = this.value; applyThemeVisuals();
    });
    if (el('kc-pref-blur')) el('kc-pref-blur').addEventListener('input', function () {
      kcTheme.bgBlur = parseInt(this.value, 10); applyThemeVisuals();
    });
    if (el('kc-pref-cblur')) el('kc-pref-cblur').addEventListener('input', function () {
      kcTheme.cardBlur = parseInt(this.value, 10); applyThemeVisuals();
    });
    if (el('kc-pref-scale')) el('kc-pref-scale').addEventListener('input', function () {
      kcTheme.mascotScale = parseInt(this.value, 10); applyThemeVisuals();
    });
    if (el('kc-pref-mx')) el('kc-pref-mx').addEventListener('input', function () {
      kcTheme.mascotX = parseInt(this.value, 10); applyThemeVisuals();
    });
    if (el('kc-pref-my')) el('kc-pref-my').addEventListener('input', function () {
      kcTheme.mascotY = parseInt(this.value, 10); applyThemeVisuals();
    });
    if (el('kc-pref-op')) el('kc-pref-op').addEventListener('input', function () {
      kcTheme.mascotOpacity = parseInt(this.value, 10); applyThemeVisuals();
    });
    if (el('kc-settings-save')) el('kc-settings-save').addEventListener('click', function () {
      if (el('kc-pref-sync')) state.playheadSync = !!el('kc-pref-sync').checked;
      if (el('kc-pref-snap')) state.shiftSnap = !!el('kc-pref-snap').checked;
      saveThemeSettings();
      closeSettings();
      renderPlayheadOverlay();
    });
    if (el('kc-settings-reset')) el('kc-settings-reset').addEventListener('click', function () {
      dbDel('bg'); dbDel('mascot');
      kcTheme = {
        accent: '#1d6ff2', bgBlur: 0, cardBlur: 6,
        mascotEnabled: true, mascotMode: 'side', mascotScale: 108, mascotX: 0, mascotY: 0, mascotOpacity: 100,
        shadowAuto: true, shadowColor: '#d0b487', computedShadow: 'rgba(208, 180, 135, 0.88)',
        mascotName: 'Summer_Mascot.png', bgName: 'Anime_Sky.png', bgType: 'image', bgPath: '',
        bgCleared: false, hasCustomBg: false, hasCustomMascot: false
      };
      saveThemeSettings();
      loadThemeSettings();
    });

    function redrawGraphViewport() {
      syncShelfPlacement();
      if (state.activeModel === 'bezier' && typeof GraphPanel !== 'undefined' && GraphPanel.resizeCanvas) {
        try { GraphPanel.resizeCanvas(); GraphPanel.renderBezierCanvas(); } catch (e) {}
      } else {
        renderModelCanvas();
      }
      renderPlayheadOverlay();
      resetPreviewPosition();
    }

    window.addEventListener('resize', redrawGraphViewport);
    if (typeof ResizeObserver !== 'undefined' && el('kc-graph-card')) {
      new ResizeObserver(redrawGraphViewport).observe(el('kc-graph-card'));
    }

    // Lightweight CEF 12 Chromium GPU compositor repaint recovery & clean unload
    function nudgeRepaint() {
      if (document.hidden) return;
      requestAnimationFrame(function () {
        document.body.style.transform = 'translateZ(0)';
        requestAnimationFrame(function () { document.body.style.transform = ''; });
      });
    }
    window.addEventListener('focus', nudgeRepaint);
    window.addEventListener('pageshow', nudgeRepaint);
    document.addEventListener('visibilitychange', nudgeRepaint);
    window.addEventListener('load', function () {
      requestAnimationFrame(redrawGraphViewport);
    });
    window.addEventListener('beforeunload', function () {
      if (state.previewRaf) { cancelAnimationFrame(state.previewRaf); state.previewRaf = null; }
      var bgLayerEl = el('kc-bg-layer');
      var bgVid = bgLayerEl ? bgLayerEl.querySelector('video') : null;
      if (bgVid) {
        try {
          bgVid.pause();
          bgVid.removeAttribute('src');
          bgVid.load();
        } catch (e) {}
      }
    });
  }

  // ── Init ──────────────────────────────────────────────────────

  document.addEventListener('DOMContentLoaded', function () {
    loadUserPresets();
    loadThemeSettings();
    initBezierObserver();
    bindParameterControls();
    initCustomCanvasInteraction();
    bindShellActions();
    syncShelfPlacement();
    renderMixedPresets();
    syncParamControlsToState();
    switchModel('bezier');
    loadExtendScriptEngines();
    startPlayheadPolling();
  });
})();
