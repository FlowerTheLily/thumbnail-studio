const FRAME_W = 1920;
const FRAME_H = 1080;
const MAX_EXPORT_BYTES = 2 * 1024 * 1024;
const STORAGE_KEY = 'thumbnail_studio_state_v1';
const ROTATE_CURSOR = "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='24' height='24' viewBox='0 0 24 24' fill='none' stroke='%23ffffff' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M21 12a9 9 0 1 1-3-6.7'/%3E%3Cpolyline points='21 3 21 9 15 9'/%3E%3C/svg%3E\") 12 12, crosshair";

const $ = (s) => document.querySelector(s);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

const mainCanvas = $('#mainCanvas');
const ctx = mainCanvas.getContext('2d', { colorSpace: 'srgb' });
const miniCanvas = $('#miniCanvas');
const miniCtx = miniCanvas.getContext('2d', { colorSpace: 'srgb' });
const videoEl = $('#videoEl');

let img = null;
let imgUrl = null;
let videoUrl = null;
let videoMode = false;
let videoError = false;
let fontReady = false;

// transform state in 1920x1080 frame coordinates
const tf = {
  tx: 0,
  ty: 0,
  scale: 1,
  angle: 0
};

// viewport mapping from 1920x1080 frame space to canvas css pixels
const view = {
  k: 0.4,
  ox: 0,
  oy: 0,
  dpr: 1,
  w: 0,
  h: 0
};

let showHandles = true;
let showYtGuide = false;
let drag = null;
let snapGuides = { v: null, h: null };
let toastTimer = null;
let estTimer = null;
let dragDepth = 0;

// persistent app state for game tags and episode numbers
const store = loadStore();

function loadStore() {
  const fallback = {
    tags: ['HSR', 'ZZZ', 'WuWa'],
    activeTag: 'HSR',
    episodes: { HSR: '1', ZZZ: '1', WuWa: '1', '': '' },
    autoPlus: false
  };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return {
      tags: Array.isArray(parsed.tags) && parsed.tags.length ? parsed.tags : fallback.tags,
      activeTag: typeof parsed.activeTag === 'string' ? parsed.activeTag : fallback.activeTag,
      episodes: parsed.episodes && typeof parsed.episodes === 'object' ? parsed.episodes : fallback.episodes,
      autoPlus: Boolean(parsed.autoPlus)
    };
  } catch {
    return fallback;
  }
}

function saveStore() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch {
    // ignore storage errors in private mode
  }
}

function toast(msg, duration = 3600) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), duration);
}

// font loading helper

async function ensureFont() {
  if (fontReady) return true;
  try {
    await document.fonts.load('457px "Bebas Neue"');
    await document.fonts.ready;
  } catch {
    // fallback to system font if loading fails
  }
  fontReady = true;
  return true;
}

ensureFont().then(() => {
  draw();
  scheduleEstimate();
});

// geometry helpers for free transform

function baseScale() {
  if (!img) return 1;
  return Math.max(FRAME_W / img.width, FRAME_H / img.height);
}

function fitScaleForAngle(angleDeg) {
  if (!img) return 1;
  const rad = (angleDeg * Math.PI) / 180;
  const c = Math.abs(Math.cos(rad));
  const s = Math.abs(Math.sin(rad));
  const needW = FRAME_W * c + FRAME_H * s;
  const needH = FRAME_W * s + FRAME_H * c;
  const totalScale = Math.max(needW / img.width, needH / img.height);
  return totalScale / baseScale();
}

function imgDisplaySize() {
  const s = baseScale() * tf.scale;
  return { w: img.width * s, h: img.height * s };
}

function normalizeAngle(deg) {
  let a = ((deg + 180) % 360 + 360) % 360 - 180;
  if (Math.abs(a + 180) < 0.001) a = 180;
  return a;
}

function frameToScreen(fx, fy) {
  return {
    x: view.ox + fx * view.k,
    y: view.oy + fy * view.k
  };
}

function screenToFrame(sx, sy) {
  return {
    x: (sx - view.ox) / view.k,
    y: (sy - view.oy) / view.k
  };
}

function localToFrame(lx, ly) {
  const rad = (tf.angle * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return {
    x: FRAME_W / 2 + tf.tx + lx * c - ly * s,
    y: FRAME_H / 2 + tf.ty + lx * s + ly * c
  };
}

function frameToLocal(fx, fy) {
  const rad = (-tf.angle * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const dx = fx - (FRAME_W / 2 + tf.tx);
  const dy = fy - (FRAME_H / 2 + tf.ty);
  return {
    x: dx * c - dy * s,
    y: dx * s + dy * c
  };
}

function getTransformHandlesScreen() {
  const { w, h } = imgDisplaySize();
  const hw = w / 2;
  const hh = h / 2;
  const cornersLocal = [
    { name: 'tl', x: -hw, y: -hh, ox: hw, oy: hh },
    { name: 'tr', x: hw, y: -hh, ox: -hw, oy: hh },
    { name: 'br', x: hw, y: hh, ox: -hw, oy: -hh },
    { name: 'bl', x: -hw, y: hh, ox: hw, oy: -hh }
  ];
  const corners = cornersLocal.map((p) => {
    const f = localToFrame(p.x, p.y);
    const sc = frameToScreen(f.x, f.y);
    return { ...p, fx: f.x, fy: f.y, sx: sc.x, sy: sc.y };
  });
  const topMidFrame = localToFrame(0, -hh);
  const topMidScreen = frameToScreen(topMidFrame.x, topMidFrame.y);
  const rad = (tf.angle * Math.PI) / 180;
  // outward normal from top edge
  const nx = Math.sin(rad);
  const ny = -Math.cos(rad);
  const rotDist = 28;
  const rotHandle = {
    sx: topMidScreen.x + nx * rotDist,
    sy: topMidScreen.y + ny * rotDist
  };
  return { corners, topMidScreen, rotHandle };
}

function hitTest(sx, sy) {
  if (!img || videoMode) return { mode: 'none' };
  const f = screenToFrame(sx, sy);
  const loc = frameToLocal(f.x, f.y);
  const { w, h } = imgDisplaySize();
  const hw = w / 2;
  const hh = h / 2;

  if (showHandles) {
    const { corners, rotHandle } = getTransformHandlesScreen();
    if (Math.hypot(sx - rotHandle.sx, sy - rotHandle.sy) <= 13) {
      return { mode: 'rotate' };
    }
    for (const c of corners) {
      const dist = Math.hypot(sx - c.sx, sy - c.sy);
      if (dist <= 11) {
        return { mode: 'scale', corner: c };
      }
    }
    // outer corner rotate zone just outside each corner handle
    for (const c of corners) {
      const dist = Math.hypot(sx - c.sx, sy - c.sy);
      if (dist > 11 && dist <= 30 && (Math.abs(loc.x) > hw || Math.abs(loc.y) > hh)) {
        return { mode: 'rotate' };
      }
    }
  }

  // inside image bounds or inside 1920x1080 frame allows moving
  const inImage = Math.abs(loc.x) <= hw && Math.abs(loc.y) <= hh;
  const inFrame = f.x >= 0 && f.x <= FRAME_W && f.y >= 0 && f.y <= FRAME_H;
  if (inImage || inFrame) {
    return { mode: 'move' };
  }
  return { mode: 'none' };
}

function getCursorForHit(hit) {
  if (hit.mode === 'rotate') return ROTATE_CURSOR;
  if (hit.mode === 'move') return drag ? 'grabbing' : 'grab';
  if (hit.mode === 'scale') {
    const base = hit.corner.name === 'tl' || hit.corner.name === 'br' ? 135 : 45;
    const deg = ((base + tf.angle) % 180 + 180) % 180;
    if (deg < 22.5 || deg >= 157.5) return 'ew-resize';
    if (deg < 67.5) return 'nwse-resize';
    if (deg < 112.5) return 'ns-resize';
    return 'nesw-resize';
  }
  return 'default';
}

// reset and quick transform actions

function resetTransform() {
  tf.tx = 0;
  tf.ty = 0;
  tf.scale = 1;
  tf.angle = 0;
  snapGuides.v = null;
  snapGuides.h = null;
  updateReadouts();
  draw();
  scheduleEstimate();
}

function fitToFrame() {
  if (!img) return;
  tf.tx = 0;
  tf.ty = 0;
  tf.scale = fitScaleForAngle(tf.angle);
  updateReadouts();
  draw();
  scheduleEstimate();
}

function applyHideUi() {
  if (!img) return;
  tf.tx = 0;
  tf.ty = 0;
  tf.scale = fitScaleForAngle(tf.angle) * 1.22;
  updateReadouts();
  draw();
  scheduleEstimate();
}

function rotateBy(delta) {
  if (!img) return;
  tf.angle = normalizeAngle(Math.round(tf.angle + delta));
  updateReadouts();
  draw();
  scheduleEstimate();
}

function updateReadouts() {
  $('#readScale').textContent = `${Math.round(tf.scale * 100)}%`;
  const a = Math.round(tf.angle * 10) / 10;
  $('#readAngle').textContent = `${Object.is(a, -0) ? 0 : a}°`;
  const hasImg = Boolean(img);
  $('#btnDownload').disabled = !hasImg;
  $('#btnCopy').disabled = !hasImg;
}

// episode number stamp renderer in 1920x1080 space

function getEpisodeText() {
  return $('#inputEp').value.trim();
}

function drawEpisodeStamp(targetCtx) {
  const ep = getEpisodeText();
  if (!ep || !fontReady) return;
  const label = `#${ep}`;
  let fs = 457;
  if (ep.length === 3) fs = 414;
  else if (ep.length >= 4) fs = 344;

  targetCtx.save();
  targetCtx.font = `${fs}px "Bebas Neue", "Arial Black", sans-serif`;
  let tw = targetCtx.measureText(label).width;

  // auto scale down for 5 plus digit numbers without clipping
  const maxWidth = 640;
  if (tw > maxWidth) {
    fs = Math.max(120, Math.floor(fs * (maxWidth / tw)));
    targetCtx.font = `${fs}px "Bebas Neue", "Arial Black", sans-serif`;
    tw = targetCtx.measureText(label).width;
  }

  const strokeWidth = Math.max(24, Math.round(76 * (fs / 457)));
  const rightMargin = 108;
  const topMargin = 66;
  const cx = FRAME_W - rightMargin - tw / 2;
  const cy = fs * 0.58 + topMargin;

  targetCtx.translate(cx, cy);
  targetCtx.rotate((6 * Math.PI) / 180);
  targetCtx.textAlign = 'center';
  targetCtx.textBaseline = 'middle';
  targetCtx.lineJoin = 'round';
  targetCtx.miterLimit = 2;
  targetCtx.lineWidth = strokeWidth;
  targetCtx.strokeStyle = '#000000';
  targetCtx.strokeText(label, 0, 0);
  targetCtx.fillStyle = '#ffffff';
  targetCtx.fillText(label, 0, 0);
  targetCtx.restore();
}

// youtube overlay guide preview only never exported

function drawYoutubeGuide(targetCtx) {
  targetCtx.save();

  // bottom progress bar 36px tall at 1080p
  const barH = 36;
  targetCtx.fillStyle = 'rgba(255, 255, 255, 0.28)';
  targetCtx.fillRect(0, FRAME_H - barH, FRAME_W, barH);
  targetCtx.fillStyle = '#ff0033';
  targetCtx.fillRect(0, FRAME_H - barH, FRAME_W * 0.42, barH);

  // bottom right safe zone outline 360x180 px
  const zoneW = 360;
  const zoneH = 180;
  const zoneX = FRAME_W - zoneW;
  const zoneY = FRAME_H - zoneH;
  targetCtx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
  targetCtx.lineWidth = 3;
  targetCtx.setLineDash([12, 10]);
  targetCtx.strokeRect(zoneX, zoneY, zoneW, zoneH - barH);
  targetCtx.setLineDash([]);

  // duration badge pill inside bottom right safe zone
  const badgeW = 290;
  const badgeH = 92;
  const badgeX = FRAME_W - badgeW - 34;
  const badgeY = FRAME_H - barH - badgeH - 28;
  const r = 16;

  targetCtx.beginPath();
  targetCtx.moveTo(badgeX + r, badgeY);
  targetCtx.lineTo(badgeX + badgeW - r, badgeY);
  targetCtx.quadraticCurveTo(badgeX + badgeW, badgeY, badgeX + badgeW, badgeY + r);
  targetCtx.lineTo(badgeX + badgeW, badgeY + badgeH - r);
  targetCtx.quadraticCurveTo(badgeX + badgeW, badgeY + badgeH, badgeX + badgeW - r, badgeY + badgeH);
  targetCtx.lineTo(badgeX + r, badgeY + badgeH);
  targetCtx.quadraticCurveTo(badgeX, badgeY + badgeH, badgeX, badgeY + badgeH - r);
  targetCtx.lineTo(badgeX, badgeY + r);
  targetCtx.quadraticCurveTo(badgeX, badgeY, badgeX + r, badgeY);
  targetCtx.closePath();
  targetCtx.fillStyle = 'rgba(15, 15, 15, 0.84)';
  targetCtx.fill();

  targetCtx.fillStyle = '#ffffff';
  targetCtx.font = '600 58px system-ui, -apple-system, sans-serif';
  targetCtx.textAlign = 'center';
  targetCtx.textBaseline = 'middle';
  targetCtx.fillText('1:02:45', badgeX + badgeW / 2, badgeY + badgeH / 2 + 2);

  targetCtx.restore();
}

// core 1920x1080 frame renderer shared by canvas mini preview and export

function renderFrame(targetCtx, includeGuide) {
  targetCtx.fillStyle = '#000000';
  targetCtx.fillRect(0, 0, FRAME_W, FRAME_H);
  if (!img) return;

  const { w, h } = imgDisplaySize();
  targetCtx.save();
  targetCtx.translate(FRAME_W / 2 + tf.tx, FRAME_H / 2 + tf.ty);
  targetCtx.rotate((tf.angle * Math.PI) / 180);
  targetCtx.imageSmoothingEnabled = true;
  targetCtx.imageSmoothingQuality = 'high';
  targetCtx.drawImage(img, -w / 2, -h / 2, w, h);
  targetCtx.restore();

  drawEpisodeStamp(targetCtx);
  if (includeGuide) {
    drawYoutubeGuide(targetCtx);
  }
}

// main canvas and mini preview draw loop

function drawMiniPreview() {
  miniCtx.setTransform(1, 0, 0, 1, 0, 0);
  miniCtx.clearRect(0, 0, miniCanvas.width, miniCanvas.height);
  if (!img) {
    miniCtx.fillStyle = '#090a0d';
    miniCtx.fillRect(0, 0, miniCanvas.width, miniCanvas.height);
    return;
  }
  miniCtx.save();
  miniCtx.scale(miniCanvas.width / FRAME_W, miniCanvas.height / FRAME_H);
  renderFrame(miniCtx, showYtGuide);
  miniCtx.restore();
}

function draw() {
  const rect = mainCanvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const cw = Math.max(1, Math.round(rect.width * dpr));
  const ch = Math.max(1, Math.round(rect.height * dpr));
  if (mainCanvas.width !== cw || mainCanvas.height !== ch) {
    mainCanvas.width = cw;
    mainCanvas.height = ch;
  }

  view.dpr = dpr;
  view.w = rect.width;
  view.h = rect.height;

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, view.w, view.h);

  const hasContent = Boolean(img) || videoMode;
  $('#emptyState').hidden = hasContent;

  if (!img) {
    $('#stageStatus').textContent = '';
    drawMiniPreview();
    return;
  }

  // leave generous margin around 1920x1080 frame so free transform box extends cleanly
  const pad = showHandles ? 56 : 24;
  const availW = Math.max(100, view.w - pad * 2);
  const availH = Math.max(100, view.h - pad * 2);
  const fitRatio = showHandles ? 0.84 : 0.96;
  view.k = Math.min(availW / FRAME_W, availH / FRAME_H) * fitRatio;
  const fw = FRAME_W * view.k;
  const fh = FRAME_H * view.k;
  view.ox = (view.w - fw) / 2;
  view.oy = (view.h - fh) / 2;

  // draw full transformed image extending outside the 1920x1080 frame
  const { w, h } = imgDisplaySize();
  ctx.save();
  ctx.translate(view.ox, view.oy);
  ctx.scale(view.k, view.k);
  ctx.translate(FRAME_W / 2 + tf.tx, FRAME_H / 2 + tf.ty);
  ctx.rotate((tf.angle * Math.PI) / 180);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, -w / 2, -h / 2, w, h);
  ctx.restore();

  // dim cropped out area outside 1920x1080 frame
  ctx.fillStyle = 'rgba(7, 8, 12, 0.74)';
  ctx.beginPath();
  ctx.rect(0, 0, view.w, view.h);
  ctx.rect(view.ox, view.oy, fw, fh);
  ctx.fill('evenodd');

  // draw crisp 1920x1080 frame contents clipped to frame
  ctx.save();
  ctx.beginPath();
  ctx.rect(view.ox, view.oy, fw, fh);
  ctx.clip();
  ctx.translate(view.ox, view.oy);
  ctx.scale(view.k, view.k);
  renderFrame(ctx, showYtGuide);
  ctx.restore();

  // draw crisp frame border
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
  ctx.lineWidth = 1.5;
  ctx.strokeRect(view.ox - 0.75, view.oy - 0.75, fw + 1.5, fh + 1.5);

  // smart snap guides while transforming
  if (snapGuides.v !== null) {
    const sx = view.ox + snapGuides.v * view.k;
    ctx.save();
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(sx, view.oy - 18);
    ctx.lineTo(sx, view.oy + fh + 18);
    ctx.stroke();
    ctx.restore();
  }
  if (snapGuides.h !== null) {
    const sy = view.oy + snapGuides.h * view.k;
    ctx.save();
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(view.ox - 18, sy);
    ctx.lineTo(view.ox + fw + 18, sy);
    ctx.stroke();
    ctx.restore();
  }

  // free transform bounding box and handles
  if (showHandles) {
    const { corners, topMidScreen, rotHandle } = getTransformHandlesScreen();

    ctx.save();
    ctx.strokeStyle = '#3b82f6';
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    corners.forEach((c, idx) => {
      if (idx === 0) ctx.moveTo(c.sx, c.sy);
      else ctx.lineTo(c.sx, c.sy);
    });
    ctx.closePath();
    ctx.stroke();

    // rotate stem and handle
    ctx.beginPath();
    ctx.moveTo(topMidScreen.x, topMidScreen.y);
    ctx.lineTo(rotHandle.sx, rotHandle.sy);
    ctx.stroke();

    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = '#3b82f6';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(rotHandle.sx, rotHandle.sy, 5.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // corner square handles
    const hs = 9;
    for (const c of corners) {
      ctx.fillStyle = '#ffffff';
      ctx.strokeStyle = '#3b82f6';
      ctx.lineWidth = 1.5;
      ctx.fillRect(c.sx - hs / 2, c.sy - hs / 2, hs, hs);
      ctx.strokeRect(c.sx - hs / 2, c.sy - hs / 2, hs, hs);
    }

    // subtle center pivot mark
    const centerScreen = frameToScreen(FRAME_W / 2 + tf.tx, FRAME_H / 2 + tf.ty);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.7)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(centerScreen.x - 5, centerScreen.y);
    ctx.lineTo(centerScreen.x + 5, centerScreen.y);
    ctx.moveTo(centerScreen.x, centerScreen.y - 5);
    ctx.lineTo(centerScreen.x, centerScreen.y + 5);
    ctx.stroke();
    ctx.restore();
  }

  $('#stageStatus').textContent = showHandles
    ? 'Drag to move · Corners to scale (Alt center) · Top handle or outer corners to rotate (Shift 15°) · Wheel to zoom'
    : 'Clean preview · Click Handles to show transform controls';

  drawMiniPreview();
}

// pointer and wheel interactions for free transform

function getPointerCss(e) {
  const rect = mainCanvas.getBoundingClientRect();
  return { x: e.clientX - rect.left, y: e.clientY - rect.top };
}

function applyMoveSnapping(nextTx, nextTy, disableSnap) {
  snapGuides.v = null;
  snapGuides.h = null;
  if (disableSnap || !img) return { tx: nextTx, ty: nextTy };

  const threshold = 10 / Math.max(0.25, view.k);
  let tx = nextTx;
  let ty = nextTy;

  // snap image center to frame center
  if (Math.abs(tx) <= threshold) {
    tx = 0;
    snapGuides.v = FRAME_W / 2;
  }
  if (Math.abs(ty) <= threshold) {
    ty = 0;
    snapGuides.h = FRAME_H / 2;
  }

  // when axis aligned also snap image edges to frame edges
  const rotMod = ((Math.round(tf.angle * 10) / 10) % 90 + 90) % 90;
  if (rotMod < 0.05 || rotMod > 89.95) {
    const { w, h } = imgDisplaySize();
    const isSwapped = Math.abs(Math.round(tf.angle / 90)) % 2 === 1;
    const hw = (isSwapped ? h : w) / 2;
    const hh = (isSwapped ? w : h) / 2;

    const left = FRAME_W / 2 + tx - hw;
    const right = FRAME_W / 2 + tx + hw;
    const top = FRAME_H / 2 + ty - hh;
    const bottom = FRAME_H / 2 + ty + hh;

    if (snapGuides.v === null) {
      if (Math.abs(left) <= threshold) {
        tx = hw - FRAME_W / 2;
        snapGuides.v = 0;
      } else if (Math.abs(right - FRAME_W) <= threshold) {
        tx = FRAME_W / 2 - hw;
        snapGuides.v = FRAME_W;
      }
    }
    if (snapGuides.h === null) {
      if (Math.abs(top) <= threshold) {
        ty = hh - FRAME_H / 2;
        snapGuides.h = 0;
      } else if (Math.abs(bottom - FRAME_H) <= threshold) {
        ty = FRAME_H / 2 - hh;
        snapGuides.h = FRAME_H;
      }
    }
  }

  return { tx, ty };
}

mainCanvas.addEventListener('pointerdown', (e) => {
  if (!img || videoMode || e.button !== 0) return;
  const pt = getPointerCss(e);
  const hit = hitTest(pt.x, pt.y);
  if (hit.mode === 'none') return;

  mainCanvas.setPointerCapture(e.pointerId);
  const framePt = screenToFrame(pt.x, pt.y);

  if (hit.mode === 'move') {
    drag = {
      mode: 'move',
      startFrameX: framePt.x,
      startFrameY: framePt.y,
      startTx: tf.tx,
      startTy: tf.ty
    };
  } else if (hit.mode === 'rotate') {
    const cx = FRAME_W / 2 + tf.tx;
    const cy = FRAME_H / 2 + tf.ty;
    drag = {
      mode: 'rotate',
      cx,
      cy,
      startPtrAngle: Math.atan2(framePt.y - cy, framePt.x - cx),
      startAngle: tf.angle
    };
  } else if (hit.mode === 'scale') {
    const oppFrame = localToFrame(hit.corner.ox, hit.corner.oy);
    const centerFrame = { x: FRAME_W / 2 + tf.tx, y: FRAME_H / 2 + tf.ty };
    drag = {
      mode: 'scale',
      corner: hit.corner,
      startScale: tf.scale,
      startTx: tf.tx,
      startTy: tf.ty,
      oppFrame,
      centerFrame,
      startDistCenter: Math.max(1, Math.hypot(framePt.x - centerFrame.x, framePt.y - centerFrame.y)),
      startDistOpp: Math.max(1, Math.hypot(framePt.x - oppFrame.x, framePt.y - oppFrame.y))
    };
  }

  mainCanvas.style.cursor = getCursorForHit(hit);
});

mainCanvas.addEventListener('pointermove', (e) => {
  if (!img || videoMode) return;
  const pt = getPointerCss(e);

  if (!drag) {
    const hit = hitTest(pt.x, pt.y);
    mainCanvas.style.cursor = getCursorForHit(hit);
    return;
  }

  const framePt = screenToFrame(pt.x, pt.y);

  if (drag.mode === 'move') {
    const rawTx = drag.startTx + (framePt.x - drag.startFrameX);
    const rawTy = drag.startTy + (framePt.y - drag.startFrameY);
    const snapped = applyMoveSnapping(rawTx, rawTy, e.ctrlKey);
    tf.tx = snapped.tx;
    tf.ty = snapped.ty;
  } else if (drag.mode === 'rotate') {
    const curAngle = Math.atan2(framePt.y - drag.cy, framePt.x - drag.cx);
    let next = normalizeAngle(drag.startAngle + ((curAngle - drag.startPtrAngle) * 180) / Math.PI);
    if (e.shiftKey) {
      next = normalizeAngle(Math.round(next / 15) * 15);
    } else {
      const snaps = [-180, -90, 0, 90, 180];
      for (const s of snaps) {
        if (Math.abs(next - s) <= 3.2) {
          next = s === -180 ? 180 : s;
          break;
        }
      }
    }
    tf.angle = next;
  } else if (drag.mode === 'scale') {
    if (e.altKey) {
      const dist = Math.hypot(framePt.x - drag.centerFrame.x, framePt.y - drag.centerFrame.y);
      const ratio = dist / drag.startDistCenter;
      tf.scale = clamp(drag.startScale * ratio, 0.1, 10);
      tf.tx = drag.startTx;
      tf.ty = drag.startTy;
    } else {
      // anchor opposite corner so scaling feels like photoshop free transform
      const dist = Math.hypot(framePt.x - drag.oppFrame.x, framePt.y - drag.oppFrame.y);
      const ratio = dist / drag.startDistOpp;
      const nextScale = clamp(drag.startScale * ratio, 0.1, 10);
      const actualRatio = nextScale / drag.startScale;
      tf.scale = nextScale;
      const newCenterX = drag.oppFrame.x + (drag.centerFrame.x - drag.oppFrame.x) * actualRatio;
      const newCenterY = drag.oppFrame.y + (drag.centerFrame.y - drag.oppFrame.y) * actualRatio;
      tf.tx = newCenterX - FRAME_W / 2;
      tf.ty = newCenterY - FRAME_H / 2;
    }
  }

  updateReadouts();
  draw();
});

function endDrag() {
  if (!drag) return;
  drag = null;
  snapGuides.v = null;
  snapGuides.h = null;
  draw();
  scheduleEstimate();
}

mainCanvas.addEventListener('pointerup', endDrag);
mainCanvas.addEventListener('pointercancel', endDrag);

// scroll wheel zoom toward mouse cursor

mainCanvas.addEventListener('wheel', (e) => {
  if (!img || videoMode) return;
  e.preventDefault();
  const pt = getPointerCss(e);
  const f = screenToFrame(pt.x, pt.y);
  const factor = Math.exp(-e.deltaY * 0.0014);
  const nextScale = clamp(tf.scale * factor, 0.1, 10);
  const ratio = nextScale / tf.scale;

  const cx = FRAME_W / 2 + tf.tx;
  const cy = FRAME_H / 2 + tf.ty;
  tf.tx = f.x + (cx - f.x) * ratio - FRAME_W / 2;
  tf.ty = f.y + (cy - f.y) * ratio - FRAME_H / 2;
  tf.scale = nextScale;

  updateReadouts();
  draw();
  scheduleEstimate();
}, { passive: false });

// image and video loading

function revokeImageUrl() {
  if (imgUrl) {
    URL.revokeObjectURL(imgUrl);
    imgUrl = null;
  }
}

function revokeVideoUrl() {
  if (videoUrl) {
    URL.revokeObjectURL(videoUrl);
    videoUrl = null;
  }
}

function isVideoFile(file) {
  if (!file) return false;
  if (file.type && file.type.startsWith('video/')) return true;
  return /\.(mp4|webm|mov|mkv)$/i.test(file.name || '');
}

function loadImageFile(file) {
  if (!file) return;
  const nextUrl = URL.createObjectURL(file);
  const nextImg = new Image();
  nextImg.onload = () => {
    revokeImageUrl();
    imgUrl = nextUrl;
    img = nextImg;
    setVideoView(false);
    resetTransform();
    updateFilename();
  };
  nextImg.onerror = () => {
    URL.revokeObjectURL(nextUrl);
    toast('Could not read that file as an image.');
  };
  nextImg.src = nextUrl;
}

function loadVideoFile(file) {
  if (!file) return;
  revokeVideoUrl();
  videoUrl = URL.createObjectURL(file);
  videoError = false;
  $('#videoNote').classList.remove('error');
  $('#videoNote').textContent = 'Chrome and Firefox can slightly darken frames grabbed from video. Use VLC + Ctrl+V for exact color.';

  videoEl.pause();
  videoEl.src = videoUrl;
  videoEl.load();

  $('#videoDock').hidden = false;
  setVideoView(true);
  updateVideoToggleBtn();
}

function setVideoView(active) {
  videoMode = active && Boolean(videoUrl);
  $('#videoLayer').hidden = !videoMode;
  updateVideoToggleBtn();
  draw();
}

function updateVideoToggleBtn() {
  const btn = $('#btnVidToggle');
  if (!videoUrl || !img) {
    btn.hidden = true;
    return;
  }
  btn.hidden = false;
  btn.textContent = videoMode ? 'View Canvas' : 'View Video';
}

function closeVideo() {
  videoEl.pause();
  videoEl.removeAttribute('src');
  videoEl.load();
  revokeVideoUrl();
  videoMode = false;
  videoError = false;
  $('#videoLayer').hidden = true;
  $('#videoDock').hidden = true;
  draw();
}

function handleDroppedOrPickedFile(file) {
  if (!file) return;
  if (isVideoFile(file)) {
    loadVideoFile(file);
  } else if (file.type.startsWith('image/') || /\.(png|jpe?g|webp|bmp|gif|avif)$/i.test(file.name || '')) {
    loadImageFile(file);
  } else {
    toast('Unsupported file type. Drop an image or local video file.');
  }
}

// video scrubber and frame grab

function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '00:00';
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const p = (v) => String(v).padStart(2, '0');
  return h > 0 ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`;
}

function updateVideoTimeUi() {
  const cur = videoEl.currentTime || 0;
  const dur = videoEl.duration || 0;
  $('#vidTime').textContent = `${formatTime(cur)} / ${formatTime(dur)}`;
  if (dur > 0) {
    $('#vidSeek').value = String(Math.round((cur / dur) * 1000));
  }
}

function nudgeVideo(deltaSec) {
  if (!videoUrl || videoError || !Number.isFinite(videoEl.duration)) return;
  videoEl.pause();
  videoEl.currentTime = clamp((videoEl.currentTime || 0) + deltaSec, 0, videoEl.duration);
}

videoEl.addEventListener('loadedmetadata', () => {
  updateVideoTimeUi();
  $('#btnVidPlay').textContent = 'Play';
});

videoEl.addEventListener('timeupdate', updateVideoTimeUi);
videoEl.addEventListener('play', () => { $('#btnVidPlay').textContent = 'Pause'; });
videoEl.addEventListener('pause', () => { $('#btnVidPlay').textContent = 'Play'; });

videoEl.addEventListener('error', () => {
  if (!videoUrl) return;
  videoError = true;
  const msg = 'This video codec or format cannot play in the browser. Take a screenshot in VLC and press Ctrl+V instead.';
  $('#videoNote').textContent = msg;
  $('#videoNote').classList.add('error');
  toast(msg, 5000);
});

$('#btnVidPlay').addEventListener('click', () => {
  if (!videoUrl || videoError) return;
  if (videoEl.paused) {
    videoEl.play().catch(() => {});
  } else {
    videoEl.pause();
  }
});

$('#btnVidPrev').addEventListener('click', () => nudgeVideo(-1 / 30));
$('#btnVidNext').addEventListener('click', () => nudgeVideo(1 / 30));

$('#vidSeek').addEventListener('input', (e) => {
  if (!videoUrl || videoError || !Number.isFinite(videoEl.duration)) return;
  const frac = Number(e.target.value) / 1000;
  videoEl.currentTime = frac * videoEl.duration;
});

$('#btnVidToggle').addEventListener('click', () => {
  setVideoView(!videoMode);
});

$('#btnVidClose').addEventListener('click', closeVideo);

function waitForVideoFrameReady() {
  return new Promise((resolve, reject) => {
    if (videoError) {
      reject(new Error('video error'));
      return;
    }
    const finish = () => {
      if (videoEl.readyState >= 2 && videoEl.videoWidth > 0 && videoEl.videoHeight > 0) {
        resolve();
      } else {
        reject(new Error('frame not ready'));
      }
    };
    if (videoEl.seeking) {
      videoEl.addEventListener('seeked', finish, { once: true });
      return;
    }
    if (videoEl.readyState >= 2) {
      finish();
      return;
    }
    videoEl.addEventListener('loadeddata', finish, { once: true });
  });
}

async function grabCurrentVideoFrame() {
  if (!videoUrl) return;
  videoEl.pause();
  try {
    await waitForVideoFrameReady();
  } catch {
    toast('Video frame is not ready yet. If the codec is unsupported, take a screenshot in VLC and press Ctrl+V.', 4500);
    return;
  }

  const cap = document.createElement('canvas');
  cap.width = videoEl.videoWidth;
  cap.height = videoEl.videoHeight;
  const capCtx = cap.getContext('2d', { colorSpace: 'srgb' });
  capCtx.drawImage(videoEl, 0, 0, cap.width, cap.height);

  cap.toBlob((blob) => {
    if (!blob) {
      toast('Could not grab frame from video.');
      return;
    }
    loadImageFile(blob);
    toast('Frame grabbed to 1920x1080 canvas.');
  }, 'image/png');
}

$('#btnGrabFrame').addEventListener('click', grabCurrentVideoFrame);

// game tags and episode number controls

function renderTags() {
  const list = $('#tagList');
  list.innerHTML = '';

  const noneBtn = document.createElement('button');
  noneBtn.type = 'button';
  noneBtn.className = `tag-btn${store.activeTag === '' ? ' active' : ''}`;
  noneBtn.textContent = 'None';
  noneBtn.addEventListener('click', () => selectTag(''));
  list.appendChild(noneBtn);

  for (const tag of store.tags) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `tag-btn${store.activeTag === tag ? ' active' : ''}`;
    btn.textContent = tag;
    btn.addEventListener('click', () => selectTag(tag));
    list.appendChild(btn);
  }

  renderTagManager();
}

function renderTagManager() {
  const wrap = $('#tagManageList');
  wrap.innerHTML = '';
  store.tags.forEach((tag, idx) => {
    const row = document.createElement('div');
    row.className = 'tag-manage-row';

    const input = document.createElement('input');
    input.type = 'text';
    input.maxLength = 16;
    input.value = tag;
    input.addEventListener('change', () => {
      const cleaned = input.value.trim().replace(/[^a-zA-Z0-9_-]/g, '');
      if (!cleaned || (cleaned !== tag && store.tags.includes(cleaned))) {
        input.value = tag;
        return;
      }
      const prevEp = store.episodes[tag] ?? '';
      store.tags[idx] = cleaned;
      delete store.episodes[tag];
      store.episodes[cleaned] = prevEp;
      if (store.activeTag === tag) store.activeTag = cleaned;
      saveStore();
      renderTags();
      updateFilename();
    });

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'tag-del';
    del.textContent = '×';
    del.title = 'Remove tag';
    del.addEventListener('click', () => {
      store.tags.splice(idx, 1);
      if (store.activeTag === tag) store.activeTag = store.tags[0] || '';
      saveStore();
      selectTag(store.activeTag);
      renderTags();
    });

    row.appendChild(input);
    row.appendChild(del);
    wrap.appendChild(row);
  });
}

function selectTag(tag) {
  store.activeTag = tag;
  $('#inputEp').value = store.episodes[tag] ?? '';
  saveStore();
  renderTags();
  updateFilename();
  draw();
  scheduleEstimate();
}

function incrementEpisode() {
  const raw = $('#inputEp').value.trim();
  const num = parseInt(raw, 10);
  const next = Number.isFinite(num) ? String(num + 1) : '1';
  $('#inputEp').value = next;
  store.episodes[store.activeTag] = next;
  saveStore();
  updateFilename();
  draw();
  scheduleEstimate();
}

$('#btnEditTags').addEventListener('click', () => {
  const ed = $('#tagEditor');
  ed.hidden = !ed.hidden;
  $('#btnEditTags').textContent = ed.hidden ? 'Edit tags' : 'Done';
});

$('#btnAddTag').addEventListener('click', () => {
  const input = $('#inputNewTag');
  const cleaned = input.value.trim().replace(/[^a-zA-Z0-9_-]/g, '');
  if (!cleaned) return;
  if (!store.tags.includes(cleaned)) {
    store.tags.push(cleaned);
    store.episodes[cleaned] = store.episodes[cleaned] ?? '1';
    saveStore();
  }
  input.value = '';
  selectTag(cleaned);
});

$('#inputNewTag').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    $('#btnAddTag').click();
  }
});

$('#inputEp').addEventListener('input', (e) => {
  store.episodes[store.activeTag] = e.target.value.trim();
  saveStore();
  updateFilename();
  draw();
  scheduleEstimate();
});

$('#btnEpPlus').addEventListener('click', incrementEpisode);

$('#chkAutoPlus').checked = store.autoPlus;
$('#chkAutoPlus').addEventListener('change', (e) => {
  store.autoPlus = e.target.checked;
  saveStore();
});

// export jpeg under 2 mb and copy png to clipboard

function buildFilename() {
  const ep = getEpisodeText().replace(/[^a-zA-Z0-9_-]/g, '');
  const prefix = store.activeTag ? store.activeTag : 'thumbnail';
  return ep ? `${prefix}_${ep}.jpg` : `${prefix}.jpg`;
}

function updateFilename() {
  $('#filenamePreview').textContent = buildFilename();
}

async function renderExportCanvas() {
  await ensureFont();
  const ex = document.createElement('canvas');
  ex.width = FRAME_W;
  ex.height = FRAME_H;
  const exCtx = ex.getContext('2d', { colorSpace: 'srgb' });
  renderFrame(exCtx, false);
  return ex;
}

async function encodeJpegUnderLimit(canvas) {
  const toBlob = (q) => new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', q));
  let quality = 0.95;
  let blob = await toBlob(quality);
  while (blob && blob.size > MAX_EXPORT_BYTES && quality > 0.5) {
    quality = Math.max(0.5, Number((quality - 0.04).toFixed(2)));
    blob = await toBlob(quality);
  }
  return { blob, quality };
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

function scheduleEstimate() {
  clearTimeout(estTimer);
  if (!img) {
    $('#sizeEst').textContent = '—';
    return;
  }
  estTimer = setTimeout(async () => {
    if (!img) return;
    const ex = await renderExportCanvas();
    const { blob, quality } = await encodeJpegUnderLimit(ex);
    if (blob) {
      $('#sizeEst').textContent = `~${formatBytes(blob.size)} · Q${Math.round(quality * 100)}`;
    }
  }, 260);
}

async function downloadJpeg() {
  if (!img) return;
  const ex = await renderExportCanvas();
  const { blob, quality } = await encodeJpegUnderLimit(ex);
  if (!blob) {
    toast('Failed to export JPEG.');
    return;
  }
  const filename = buildFilename();
  const dlUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = dlUrl;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(dlUrl), 4000);

  $('#sizeEst').textContent = `${formatBytes(blob.size)} · Q${Math.round(quality * 100)}`;
  toast(`Saved ${filename} (${formatBytes(blob.size)})`);

  if (store.autoPlus && getEpisodeText()) {
    incrementEpisode();
  }
}

async function copyPngToClipboard() {
  if (!img) return;
  const canCheck = typeof ClipboardItem !== 'undefined' && typeof ClipboardItem.supports === 'function';
  if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write || (canCheck && !ClipboardItem.supports('image/png'))) {
    toast('Clipboard image copy is not supported in this browser.');
    return;
  }

  try {
    const ex = await renderExportCanvas();
    const blob = await new Promise((resolve) => ex.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('png encode failed');
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    toast('Copied 1920x1080 PNG to clipboard.');
  } catch {
    toast('Clipboard write was blocked by the browser.');
  }
}

// wire up toolbar and input buttons

$('#btnBrowseImg').addEventListener('click', () => $('#inputImg').click());
$('#btnBrowseVid').addEventListener('click', () => $('#inputVid').click());

$('#inputImg').addEventListener('change', (e) => {
  handleDroppedOrPickedFile(e.target.files[0]);
  e.target.value = '';
});

$('#inputVid').addEventListener('change', (e) => {
  handleDroppedOrPickedFile(e.target.files[0]);
  e.target.value = '';
});

$('#btnPaste').addEventListener('click', async () => {
  try {
    const items = await navigator.clipboard.read();
    for (const item of items) {
      for (const type of item.types) {
        if (type.startsWith('image/')) {
          const blob = await item.getType(type);
          loadImageFile(blob);
          return;
        }
      }
    }
    toast('No image found on the clipboard.');
  } catch {
    toast('Clipboard read blocked. Press Ctrl+V anywhere on the page instead.');
  }
});

$('#btnFit').addEventListener('click', fitToFrame);
$('#btnHideUi').addEventListener('click', applyHideUi);
$('#btnReset').addEventListener('click', resetTransform);
$('#btnRotL').addEventListener('click', () => rotateBy(-90));
$('#btnRotR').addEventListener('click', () => rotateBy(90));

$('#btnHandles').addEventListener('click', () => {
  showHandles = !showHandles;
  $('#btnHandles').classList.toggle('active', showHandles);
  draw();
});

$('#btnYtGuide').addEventListener('click', () => {
  showYtGuide = !showYtGuide;
  $('#btnYtGuide').classList.toggle('active', showYtGuide);
  draw();
});

$('#btnDownload').addEventListener('click', downloadJpeg);
$('#btnCopy').addEventListener('click', copyPngToClipboard);

// global paste drag drop and keyboard shortcuts

window.addEventListener('paste', (e) => {
  const items = e.clipboardData?.items || [];
  for (const item of items) {
    if (item.type.startsWith('image/')) {
      const file = item.getAsFile();
      if (file) {
        e.preventDefault();
        loadImageFile(file);
      }
      return;
    }
  }
});

window.addEventListener('dragenter', (e) => {
  e.preventDefault();
  dragDepth += 1;
  $('#dropOverlay').hidden = false;
});

window.addEventListener('dragover', (e) => {
  e.preventDefault();
});

window.addEventListener('dragleave', (e) => {
  e.preventDefault();
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) {
    $('#dropOverlay').hidden = true;
  }
});

window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('#dropOverlay').hidden = true;
  const file = e.dataTransfer?.files?.[0];
  if (file) handleDroppedOrPickedFile(file);
});

window.addEventListener('keydown', (e) => {
  const tag = document.activeElement?.tagName;
  const typing = tag === 'INPUT' || tag === 'TEXTAREA';

  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
    e.preventDefault();
    downloadJpeg();
    return;
  }

  if (typing) return;

  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 't') {
    e.preventDefault();
    $('#btnHandles').click();
    return;
  }

  // video scrubber arrow key nudge and space play pause
  if (videoMode) {
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      nudgeVideo(e.shiftKey ? -1 : -1 / 30);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      nudgeVideo(e.shiftKey ? 1 : 1 / 30);
    } else if (e.key === ' ') {
      e.preventDefault();
      $('#btnVidPlay').click();
    }
    return;
  }

  // canvas arrow key nudge
  if (img && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
    e.preventDefault();
    const step = e.shiftKey ? 20 : 2;
    if (e.key === 'ArrowUp') tf.ty -= step;
    if (e.key === 'ArrowDown') tf.ty += step;
    if (e.key === 'ArrowLeft') tf.tx -= step;
    if (e.key === 'ArrowRight') tf.tx += step;
    draw();
    scheduleEstimate();
  }
});

new ResizeObserver(() => draw()).observe($('#canvasWrap'));

// initial ui sync

renderTags();
$('#inputEp').value = store.episodes[store.activeTag] ?? '';
updateFilename();
updateReadouts();
draw();
