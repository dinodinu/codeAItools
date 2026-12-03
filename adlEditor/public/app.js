// ADL Airport Layout Editor — client app.
// Parses the generic JSON tree returned by the server into flat "shapes"
// (open paths, closed paths, segments, markers) and renders/edits them on canvas.

const canvas = document.getElementById('canvas');
const ctx = canvas.getContext('2d');
const pathInput = document.getElementById('pathInput');
const loadBtn = document.getElementById('loadBtn');
const saveBtn = document.getElementById('saveBtn');
const undoBtn = document.getElementById('undoBtn');
const discardBtn = document.getElementById('discardBtn');
const fitBtn = document.getElementById('fitBtn');
const rotationSlider = document.getElementById('rotationSlider');
const rotationValueEl = document.getElementById('rotationValue');
const rotateLeftBtn = document.getElementById('rotateLeftBtn');
const rotateRightBtn = document.getElementById('rotateRightBtn');
const resetRotationBtn = document.getElementById('resetRotationBtn');
const editModeChk = document.getElementById('editModeChk');
const statusEl = document.getElementById('status');
const layerListEl = document.getElementById('layerList');
const selectionInfoEl = document.getElementById('selectionInfo');
const deleteSelectedBtn = document.getElementById('deleteSelectedBtn');
const drawGroup = document.getElementById('drawGroup');
const addTypeSelect = document.getElementById('addTypeSelect');
const addStartBtn = document.getElementById('addStartBtn');
const addFinishBtn = document.getElementById('addFinishBtn');
const addCancelBtn = document.getElementById('addCancelBtn');
const drawHintEl = document.getElementById('drawHint');

let tree = null;          // full parsed XML JSON tree (mutated in place on edit)
let filePath = '';
let shapes = [];           // flat list of {id, kind, category, label, points, categoryFrame, rawPointArray}
let categories = new Map(); // category -> { visible, count }
let dirty = false;

let originalSnapshot = null; // tree state as last loaded from disk (for "discard changes")
let undoStack = [];           // stack of tree snapshots taken before each mutation
const UNDO_LIMIT = 50;

let selected = null; // { shape, pointIndex }

// ---------------- View / camera state ----------------
const view = { centerX: 0, centerY: 0, scale: 1, rotation: 0 }; // rotation in radians, clockwise on screen
let dragState = null; // {type:'pan'|'vertex'|'shape'|'rotate', ...}
let hoverPoint = null; // {shape, index}
let mouseDownPos = null; // screen pos at mousedown, for click-vs-drag detection
let dragMoved = false;

const VERTEX_HIT_RADIUS = 9;   // screen px
const SHAPE_HIT_RADIUS = 7;    // screen px
const CLICK_MOVE_THRESHOLD = 4; // screen px — below this a mouseup counts as a "click"

// ---------------- Drawing (add shape) state ----------------
let drawState = null; // { type: 'polygon'|'polyline'|'marker', points: [{x,y}] }

// ---------------- Tag classification ----------------
const OPEN_TAGS = new Set(['polyline']);
const CLOSED_TAGS = new Set(['polygon']);
const SEGMENT_TAGS = new Set(['line']);
const CATEGORY_TAGS = new Set([
  'taxiway', 'runway', 'stand', 'transition', 'intersection', 'stopBar',
  'routingPoint', 'pushbackRoutingPoint', 'turnoffReference', 'lineupPositionReference',
  'standReference', 'coreArea', 'exitArea', 'arrivalArea', 'departureArea',
  'localizerSafetyArea', 'responsibilityArea', 'logicalRunway',
]);

// Element to create under <airport> for each "Add" shape type.
const ADD_TARGETS = {
  polygon: { containerTag: 'intersection', idPrefix: 'NEW_INTERSECTION' },
  polyline: { containerTag: 'taxiway', idPrefix: 'NEW_TAXIWAY' },
  marker: { containerTag: 'routingPoint', idPrefix: 'NEW_ROUTINGPOINT' },
};

const PALETTE = {
  taxiway: '#58a6ff',
  runway: '#f0883e',
  stand: '#3fb950',
  transition: '#a371f7',
  intersection: '#f778ba',
  stopBar: '#f85149',
  routingPoint: '#8b949e',
  pushbackRoutingPoint: '#d29922',
  turnoffReference: '#79c0ff',
  lineupPositionReference: '#ffa657',
  standReference: '#56d364',
  coreArea: '#39c5cf',
  exitArea: '#e3b341',
  arrivalArea: '#ff7b72',
  departureArea: '#7ee787',
  localizerSafetyArea: '#bc8cff',
  responsibilityArea: '#ffdf5d',
  logicalRunway: '#f0883e',
  other: '#8b949e',
};
const FALLBACK_COLORS = ['#58a6ff', '#3fb950', '#f778ba', '#f0883e', '#a371f7', '#39c5cf'];

function colorFor(category) {
  if (PALETTE[category]) return PALETTE[category];
  const idx = [...categories.keys()].indexOf(category) % FALLBACK_COLORS.length;
  return FALLBACK_COLORS[idx] || '#8b949e';
}

// ---------------- Point proxies ----------------
function makePointProxy(raw) {
  return {
    raw,
    get x() { return parseFloat(raw['@_x']); },
    set x(v) { raw['@_x'] = v.toFixed(2); },
    get y() { return parseFloat(raw['@_y']); },
    set y(v) { raw['@_y'] = v.toFixed(2); },
  };
}
function makeLineEndProxy(raw, xKey, yKey) {
  return {
    raw,
    get x() { return parseFloat(raw[xKey]); },
    set x(v) { raw[xKey] = v.toFixed(2); },
    get y() { return parseFloat(raw[yKey]); },
    set y(v) { raw[yKey] = v.toFixed(2); },
  };
}
function makeRawPoint(x, y) {
  return { '@_x': x.toFixed(2), '@_y': y.toFixed(2) };
}

// ---------------- Shape extraction ----------------
// Walks the whole tree and flattens every polyline/polygon/line/lone-point into
// a "shape". Each shape also remembers the nearest meaningful ancestor element
// (its "categoryFrame": tag, id, the array it lives in, and the object itself)
// so the whole element can be deleted, or new info can be shown about it.
function extractShapes(root) {
  const out = [];
  let idCounter = 0;

  function walkArray(arr, tagName, ancestry) {
    if (!Array.isArray(arr)) return;
    for (const item of arr) walkNode(item, tagName, ancestry, arr);
  }

  function walkNode(node, tagName, ancestry, parentArray) {
    if (node === null || typeof node !== 'object') return;

    let ctxAncestry = ancestry;
    if (CATEGORY_TAGS.has(tagName)) {
      const frame = { tag: tagName, id: node['@_id'], parentArray, obj: node };
      ctxAncestry = [...ancestry, frame];
    }
    const ctxFrame = ctxAncestry.length ? ctxAncestry[ctxAncestry.length - 1] : null;

    if (OPEN_TAGS.has(tagName) || CLOSED_TAGS.has(tagName)) {
      const raws = node.point || [];
      const pts = raws.map(makePointProxy);
      if (pts.length) {
        out.push({
          id: idCounter++,
          kind: OPEN_TAGS.has(tagName) ? 'open' : 'closed',
          category: ctxFrame ? ctxFrame.tag : tagName,
          label: ctxFrame ? (ctxFrame.id || '') : (node['@_id'] || ''),
          points: pts,
          rawPointArray: raws,
          categoryFrame: ctxFrame,
          raw: node,
        });
      }
      return;
    }

    if (SEGMENT_TAGS.has(tagName)) {
      if (node['@_fromX'] !== undefined && node['@_toX'] !== undefined) {
        out.push({
          id: idCounter++,
          kind: 'segment',
          category: ctxFrame ? ctxFrame.tag : tagName,
          label: ctxFrame ? (ctxFrame.id || '') : '',
          points: [
            makeLineEndProxy(node, '@_fromX', '@_fromY'),
            makeLineEndProxy(node, '@_toX', '@_toY'),
          ],
          categoryFrame: ctxFrame,
          raw: node,
        });
      }
      return;
    }

    for (const key of Object.keys(node)) {
      if (key.startsWith('@_') || key === '#text') continue;
      const val = node[key];
      if (!Array.isArray(val)) continue;
      if (key === 'point') {
        for (const p of val) {
          out.push({
            id: idCounter++,
            kind: 'marker',
            category: ctxFrame ? ctxFrame.tag : tagName,
            label: ctxFrame ? (ctxFrame.id || '') : (node['@_id'] || ''),
            points: [makePointProxy(p)],
            rawPointArray: val,
            categoryFrame: ctxFrame,
            raw: node,
          });
        }
        continue;
      }
      walkArray(val, key, ctxAncestry);
    }
  }

  walkArray([root], 'root', []);
  return out;
}

function rebuildCategories() {
  const previous = categories;
  categories = new Map();
  for (const s of shapes) {
    if (!categories.has(s.category)) {
      categories.set(s.category, { visible: previous.has(s.category) ? previous.get(s.category).visible : true, count: 0 });
    }
    categories.get(s.category).count++;
  }
}

// Re-derive shapes/categories after any structural change (add/remove shape or vertex).
function rebuildAfterStructuralChange() {
  shapes = extractShapes(tree);
  rebuildCategories();
  renderLayerList();
  draw();
}

// ---------------- Undo / discard ----------------
function pushUndoSnapshot() {
  undoStack.push(structuredClone(tree));
  if (undoStack.length > UNDO_LIMIT) undoStack.shift();
  undoBtn.disabled = false;
}

function undo() {
  if (!undoStack.length) { setStatus('Nothing to undo', 'error'); return; }
  tree = undoStack.pop();
  undoBtn.disabled = undoStack.length === 0;
  selected = null;
  clearSelectionInfo();
  rebuildAfterStructuralChange();
  dirty = undoStack.length > 0;
  saveBtn.disabled = !dirty;
  setStatus(dirty ? 'Undone (unsaved changes remain)' : 'Undone — back to loaded state', dirty ? 'dirty' : 'ok');
}

async function discardChanges() {
  if (!dirty && undoStack.length === 0) { setStatus('No changes to discard'); return; }
  if (!confirm('Discard all unsaved changes and reload the file from disk?')) return;
  await loadFile(filePath);
}

// ---------------- Loading / saving ----------------
async function loadFile(p) {
  setStatus('Loading…');
  try {
    const res = await fetch(`/api/tree?path=${encodeURIComponent(p || '')}`);
    const data = await res.json();
    if (!data.ok) throw new Error(data.error);
    tree = data.tree;
    filePath = data.path;
    pathInput.value = filePath;
    originalSnapshot = structuredClone(tree);
    undoStack = [];
    undoBtn.disabled = true;
    selected = null;
    clearSelectionInfo();
    shapes = extractShapes(tree);
    rebuildCategories();
    renderLayerList();
    fitView();
    dirty = false;
    saveBtn.disabled = true;
    setStatus(`Loaded ${shapes.length.toLocaleString()} shapes from ${filePath}`, 'ok');
    draw();
  } catch (err) {
    setStatus(`Load failed: ${err.message}`, 'error');
  }
}

async function saveFile() {
  setStatus('Saving…');
  try {
    const res = await fetch('/api/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tree, path: filePath }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error);
    dirty = false;
    saveBtn.disabled = true;
    originalSnapshot = structuredClone(tree);
    setStatus(`Saved (backup: ${data.backup ? data.backup.split('/').pop() : 'none'})`, 'ok');
  } catch (err) {
    setStatus(`Save failed: ${err.message}`, 'error');
  }
}

function setStatus(msg, kind) {
  statusEl.textContent = msg;
  statusEl.className = kind || '';
}
function markDirty() {
  dirty = true;
  saveBtn.disabled = false;
  setStatus('Unsaved changes', 'dirty');
}

// ---------------- Layer list UI ----------------
function renderLayerList() {
  layerListEl.innerHTML = '';
  for (const [cat, info] of [...categories.entries()].sort()) {
    const label = document.createElement('label');
    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.checked = info.visible;
    chk.addEventListener('change', () => { info.visible = chk.checked; draw(); });
    const swatch = document.createElement('span');
    swatch.className = 'swatch';
    swatch.style.background = colorFor(cat);
    const count = document.createElement('span');
    count.className = 'count';
    count.textContent = info.count.toLocaleString();
    label.append(chk, swatch, document.createTextNode(' ' + cat), count);
    layerListEl.appendChild(label);
  }
}

// ---------------- Camera / transforms ----------------
// World -> screen also applies view.rotation (about the current view center) so
// the whole layout can be spun to any heading while editing still operates in
// true world coordinates underneath.
function worldToScreen(x, y) {
  const dx = x - view.centerX;
  const dy = y - view.centerY;
  const cos = Math.cos(view.rotation), sin = Math.sin(view.rotation);
  const rx = dx * cos + dy * sin;
  const ry = -dx * sin + dy * cos;
  return {
    sx: canvas.width / 2 + rx * view.scale,
    sy: canvas.height / 2 - ry * view.scale,
  };
}
function screenToWorld(sx, sy) {
  const rx = (sx - canvas.width / 2) / view.scale;
  const ry = (canvas.height / 2 - sy) / view.scale;
  const cos = Math.cos(view.rotation), sin = Math.sin(view.rotation);
  const dx = rx * cos - ry * sin;
  const dy = rx * sin + ry * cos;
  return { x: view.centerX + dx, y: view.centerY + dy };
}

function fitView() {
  if (!shapes.length) return;
  view.rotation = 0; // "Fit view" always straightens back to north-up
  updateRotationUI();
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const s of shapes) {
    for (const p of s.points) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
  }
  const w = Math.max(maxX - minX, 1);
  const h = Math.max(maxY - minY, 1);
  view.centerX = (minX + maxX) / 2;
  view.centerY = (minY + maxY) / 2;
  const scaleX = canvas.width / w;
  const scaleY = canvas.height / h;
  view.scale = Math.min(scaleX, scaleY) * 0.9;
}

function setRotation(radians) {
  view.rotation = radians;
  updateRotationUI();
  draw();
}
function rotateBy(deltaDegrees) {
  setRotation(view.rotation + (deltaDegrees * Math.PI) / 180);
}
function updateRotationUI() {
  let deg = Math.round((view.rotation * 180) / Math.PI);
  deg = ((deg + 180) % 360 + 360) % 360 - 180; // normalize to [-180, 180]
  rotationSlider.value = String(deg);
  rotationValueEl.textContent = `${deg}°`;
}
function angleFromCenter(sx, sy) {
  return Math.atan2(sy - canvas.height / 2, sx - canvas.width / 2);
}

// ---------------- Drawing (canvas render) ----------------
function resizeCanvas() {
  const rect = canvas.parentElement.getBoundingClientRect();
  canvas.width = rect.width;
  canvas.height = rect.height;
  draw();
}

function draw() {
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.save();

  // Group shapes by category for batched path drawing (perf: one stroke() per category).
  const byCategory = new Map();
  for (const s of shapes) {
    const info = categories.get(s.category);
    if (!info || !info.visible) continue;
    if (!byCategory.has(s.category)) byCategory.set(s.category, []);
    byCategory.get(s.category).push(s);
  }

  for (const [cat, list] of byCategory) {
    const color = colorFor(cat);
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = 1.4;
    const path = new Path2D();
    for (const s of list) {
      if (s.kind === 'marker') continue;
      const pts = s.points.map(p => worldToScreen(p.x, p.y));
      path.moveTo(pts[0].sx, pts[0].sy);
      for (let i = 1; i < pts.length; i++) path.lineTo(pts[i].sx, pts[i].sy);
      if (s.kind === 'closed') path.closePath();
    }
    ctx.stroke(path);

    // markers: small squares
    for (const s of list) {
      if (s.kind !== 'marker') continue;
      const { sx, sy } = worldToScreen(s.points[0].x, s.points[0].y);
      ctx.fillRect(sx - 2, sy - 2, 4, 4);
    }
  }

  // Selected shape highlight
  if (selected) {
    const s = selected.shape;
    ctx.strokeStyle = '#ffdf5d';
    ctx.lineWidth = 3;
    if (s.kind === 'marker') {
      const { sx, sy } = worldToScreen(s.points[0].x, s.points[0].y);
      ctx.strokeRect(sx - 6, sy - 6, 12, 12);
    } else {
      const path = new Path2D();
      const pts = s.points.map(p => worldToScreen(p.x, p.y));
      path.moveTo(pts[0].sx, pts[0].sy);
      for (let i = 1; i < pts.length; i++) path.lineTo(pts[i].sx, pts[i].sy);
      if (s.kind === 'closed') path.closePath();
      ctx.stroke(path);
    }
  }

  // Vertex handles in edit mode
  if (editModeChk.checked) {
    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = '#000000';
    for (const [cat, list] of byCategory) {
      for (const s of list) {
        if (s.kind === 'marker') continue;
        for (const p of s.points) {
          const { sx, sy } = worldToScreen(p.x, p.y);
          if (sx < -10 || sx > canvas.width + 10 || sy < -10 || sy > canvas.height + 10) continue;
          ctx.beginPath();
          ctx.arc(sx, sy, 2.5, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
    if (hoverPoint) {
      const { sx, sy } = worldToScreen(hoverPoint.shape.points[hoverPoint.index].x, hoverPoint.shape.points[hoverPoint.index].y);
      ctx.strokeStyle = '#ffdf5d';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(sx, sy, 7, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  // Draft shape being drawn ("Add" mode)
  if (drawState) {
    ctx.setLineDash([6, 4]);
    ctx.strokeStyle = '#3fb950';
    ctx.fillStyle = '#3fb950';
    ctx.lineWidth = 2;
    const pts = drawState.points.map(p => worldToScreen(p.x, p.y));
    if (pts.length) {
      ctx.beginPath();
      ctx.moveTo(pts[0].sx, pts[0].sy);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].sx, pts[i].sy);
      ctx.stroke();
      for (const p of pts) { ctx.beginPath(); ctx.arc(p.sx, p.sy, 4, 0, Math.PI * 2); ctx.fill(); }
    }
    ctx.setLineDash([]);
  }

  ctx.restore();
}

// ---------------- Hit testing ----------------
function findNearestVertex(sx, sy, radius) {
  let best = null;
  let bestDist = radius * radius;
  for (const s of shapes) {
    const info = categories.get(s.category);
    if (!info || !info.visible) continue;
    for (let i = 0; i < s.points.length; i++) {
      const p = s.points[i];
      const ps = worldToScreen(p.x, p.y);
      const dx = ps.sx - sx, dy = ps.sy - sy;
      const d2 = dx * dx + dy * dy;
      if (d2 < bestDist) { bestDist = d2; best = { shape: s, index: i }; }
    }
  }
  return best;
}

function distToSegmentSq(px, py, ax, ay, bx, by) {
  const abx = bx - ax, aby = by - ay;
  const apx = px - ax, apy = py - ay;
  const abLen2 = abx * abx + aby * aby;
  let t = abLen2 > 0 ? (apx * abx + apy * aby) / abLen2 : 0;
  t = Math.max(0, Math.min(1, t));
  const cx = ax + t * abx, cy = ay + t * aby;
  const dx = px - cx, dy = py - cy;
  return dx * dx + dy * dy;
}

function findNearestShapeByOutline(sx, sy, radius) {
  let best = null;
  let bestDist = radius * radius;
  let bestSegIndex = -1;
  for (const s of shapes) {
    const info = categories.get(s.category);
    if (!info || !info.visible) continue;
    if (s.kind === 'marker') continue;
    const pts = s.points.map(p => worldToScreen(p.x, p.y));
    const n = pts.length;
    const segCount = s.kind === 'closed' ? n : n - 1;
    for (let i = 0; i < segCount; i++) {
      const a = pts[i], b = pts[(i + 1) % n];
      const d2 = distToSegmentSq(sx, sy, a.sx, a.sy, b.sx, b.sy);
      if (d2 < bestDist) { bestDist = d2; best = s; bestSegIndex = i; }
    }
  }
  return best ? { shape: best, segIndex: bestSegIndex } : null;
}

function findNearestMarker(sx, sy, radius) {
  let best = null;
  let bestDist = radius * radius;
  for (const s of shapes) {
    if (s.kind !== 'marker') continue;
    const info = categories.get(s.category);
    if (!info || !info.visible) continue;
    const { sx: psx, sy: psy } = worldToScreen(s.points[0].x, s.points[0].y);
    const dx = psx - sx, dy = psy - sy;
    const d2 = dx * dx + dy * dy;
    if (d2 < bestDist) { bestDist = d2; best = s; }
  }
  return best;
}

// ---------------- Mouse interaction ----------------
function mousePos(evt) {
  const rect = canvas.getBoundingClientRect();
  return { sx: evt.clientX - rect.left, sy: evt.clientY - rect.top };
}

canvas.addEventListener('mousedown', (evt) => {
  const { sx, sy } = mousePos(evt);
  mouseDownPos = { sx, sy };
  dragMoved = false;

  if (evt.shiftKey && !drawState) {
    dragState = { type: 'rotate', startAngle: angleFromCenter(sx, sy), startRotation: view.rotation };
    canvas.classList.add('dragging');
    return;
  }

  // Drawing a new shape: clicks add draft vertices instead of interacting with the model.
  if (drawState) {
    const world = screenToWorld(sx, sy);
    drawState.points.push({ x: world.x, y: world.y });
    if (drawState.type === 'marker') finishDrawing();
    else updateDrawUI();
    draw();
    return;
  }

  if (editModeChk.checked) {
    const vertexHit = findNearestVertex(sx, sy, VERTEX_HIT_RADIUS);
    if (vertexHit && evt.altKey) {
      deleteVertex(vertexHit);
      return;
    }
    if (vertexHit) {
      pushUndoSnapshot();
      dragState = { type: 'vertex', shape: vertexHit.shape, index: vertexHit.index };
      canvas.classList.add('dragging');
      return;
    }
    if (evt.ctrlKey || evt.metaKey) {
      const shapeHit = findNearestShapeByOutline(sx, sy, SHAPE_HIT_RADIUS);
      if (shapeHit) {
        pushUndoSnapshot();
        const world = screenToWorld(sx, sy);
        dragState = { type: 'shape', shape: shapeHit.shape, lastX: world.x, lastY: world.y };
        canvas.classList.add('dragging');
        return;
      }
    }
  }
  dragState = { type: 'pan', lastSx: sx, lastSy: sy };
  canvas.classList.add('dragging');
});

canvas.addEventListener('mousemove', (evt) => {
  const { sx, sy } = mousePos(evt);

  if (drawState) {
    drawState.hover = screenToWorld(sx, sy);
    draw();
    return;
  }

  if (!dragState) {
    if (editModeChk.checked) {
      hoverPoint = findNearestVertex(sx, sy, VERTEX_HIT_RADIUS);
      draw();
    }
    return;
  }

  if (mouseDownPos) {
    const ddx = sx - mouseDownPos.sx, ddy = sy - mouseDownPos.sy;
    if (ddx * ddx + ddy * ddy > CLICK_MOVE_THRESHOLD * CLICK_MOVE_THRESHOLD) dragMoved = true;
  }

  if (dragState.type === 'pan') {
    const before = screenToWorld(dragState.lastSx, dragState.lastSy);
    const after = screenToWorld(sx, sy);
    view.centerX -= after.x - before.x;
    view.centerY -= after.y - before.y;
    dragState.lastSx = sx;
    dragState.lastSy = sy;
    draw();
  } else if (dragState.type === 'rotate') {
    const currentAngle = angleFromCenter(sx, sy);
    setRotation(dragState.startRotation + (currentAngle - dragState.startAngle));
  } else if (dragState.type === 'vertex') {
    const world = screenToWorld(sx, sy);
    dragState.shape.points[dragState.index].x = world.x;
    dragState.shape.points[dragState.index].y = world.y;
    markDirty();
    showObjectInfo(dragState.shape, dragState.index);
    draw();
  } else if (dragState.type === 'shape') {
    const world = screenToWorld(sx, sy);
    const dx = world.x - dragState.lastX;
    const dy = world.y - dragState.lastY;
    for (const p of dragState.shape.points) { p.x = p.x + dx; p.y = p.y + dy; }
    dragState.lastX = world.x;
    dragState.lastY = world.y;
    markDirty();
    showObjectInfo(dragState.shape, 0);
    draw();
  }
});

window.addEventListener('mouseup', (evt) => {
  if (dragState && !dragMoved && mouseDownPos) {
    handleClickSelect(dragState);
  }
  dragState = null;
  mouseDownPos = null;
  canvas.classList.remove('dragging');
});

function handleClickSelect(finishedDragState) {
  if (finishedDragState.type === 'vertex') {
    // An unmoved "vertex drag" is really just a click on that point — undo the
    // no-op snapshot we pushed speculatively so it doesn't clutter the undo stack.
    if (undoStack.length) undoStack.pop();
    undoBtn.disabled = undoStack.length === 0;
    selectShape(finishedDragState.shape, finishedDragState.index);
    return;
  }
  if (finishedDragState.type === 'shape') {
    if (undoStack.length) undoStack.pop();
    undoBtn.disabled = undoStack.length === 0;
    selectShape(finishedDragState.shape, 0);
    return;
  }
  if (finishedDragState.type === 'pan' && mouseDownPos) {
    const { sx, sy } = mouseDownPos;
    const marker = findNearestMarker(sx, sy, VERTEX_HIT_RADIUS);
    if (marker) { selectShape(marker, 0); return; }
    const outlineHit = findNearestShapeByOutline(sx, sy, SHAPE_HIT_RADIUS + 5);
    if (outlineHit) { selectShape(outlineHit.shape, 0); return; }
    selected = null;
    clearSelectionInfo();
    draw();
  }
}

canvas.addEventListener('dblclick', (evt) => {
  if (!editModeChk.checked || drawState) return;
  const { sx, sy } = mousePos(evt);
  const hit = findNearestShapeByOutline(sx, sy, SHAPE_HIT_RADIUS + 4);
  if (!hit || hit.shape.kind === 'marker' || hit.shape.kind === 'segment') return;
  insertVertex(hit.shape, hit.segIndex, sx, sy);
});

canvas.addEventListener('wheel', (evt) => {
  evt.preventDefault();
  const { sx, sy } = mousePos(evt);
  const before = screenToWorld(sx, sy);
  const factor = Math.exp(-evt.deltaY * 0.001);
  view.scale *= factor;
  const after = screenToWorld(sx, sy);
  view.centerX += before.x - after.x;
  view.centerY += before.y - after.y;
  draw();
}, { passive: false });

// ---------------- Selection / info panel ----------------
function selectShape(shape, pointIndex) {
  selected = { shape, pointIndex };
  deleteSelectedBtn.disabled = false;
  showObjectInfo(shape, pointIndex);
  draw();
}

function clearSelectionInfo() {
  selected = null;
  deleteSelectedBtn.disabled = true;
  selectionInfoEl.textContent = 'Nothing selected';
}

// Renders the simple scalar attributes/children of a raw XML node (skips nested
// geometry containers, which are already represented visually).
function summarizeRaw(obj) {
  if (!obj) return [];
  const lines = [];
  for (const key of Object.keys(obj)) {
    if (key.startsWith('@_')) { lines.push(`${key.slice(2)}: ${obj[key]}`); continue; }
    const val = obj[key];
    if (!Array.isArray(val)) continue;
    if (['point', 'polygon', 'polyline', 'centerline', 'line'].includes(key)) continue;
    if (val.every((v) => typeof v === 'string' || typeof v === 'number')) {
      lines.push(`${key}: ${val.join(', ')}`);
    } else {
      lines.push(`${key}: [${val.length} item(s)]`);
    }
  }
  return lines;
}

function showObjectInfo(shape, index) {
  const p = shape.points[index];
  const frame = shape.categoryFrame;
  const parts = [];
  parts.push(`<b>${shape.category}</b>${shape.label ? ' — ' + escapeHtml(shape.label) : ''}`);
  parts.push(`kind: ${shape.kind}, point ${index + 1}/${shape.points.length}`);
  parts.push(`x: ${p.x.toFixed(2)} &nbsp; y: ${p.y.toFixed(2)}`);
  const details = summarizeRaw(frame ? frame.obj : shape.raw);
  if (details.length) {
    parts.push('<hr style="border-color:#30363d">');
    parts.push(details.map(escapeHtml).join('<br>'));
  }
  selectionInfoEl.innerHTML = parts.join('<br>');
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------------- Vertex add / remove ----------------
function insertVertex(shape, segIndex, sx, sy) {
  const world = screenToWorld(sx, sy);
  pushUndoSnapshot();
  const newRaw = makeRawPoint(world.x, world.y);
  shape.rawPointArray.splice(segIndex + 1, 0, newRaw);
  markDirty();
  rebuildAfterStructuralChange();
  setStatus(`Inserted point into ${shape.category}${shape.label ? ' "' + shape.label + '"' : ''}`, 'dirty');
}

function deleteVertex(vertexHit) {
  const { shape, index } = vertexHit;
  const minPoints = shape.kind === 'closed' ? 3 : 2;
  if (!shape.rawPointArray || shape.rawPointArray.length <= minPoints) {
    setStatus(`Cannot remove point: ${shape.kind === 'closed' ? 'polygon' : 'polyline'} needs at least ${minPoints} points (delete the whole shape instead)`, 'error');
    return;
  }
  pushUndoSnapshot();
  const raw = shape.points[index].raw;
  const arrIdx = shape.rawPointArray.indexOf(raw);
  if (arrIdx === -1) { undoStack.pop(); return; }
  shape.rawPointArray.splice(arrIdx, 1);
  markDirty();
  if (selected && selected.shape === shape) clearSelectionInfo();
  rebuildAfterStructuralChange();
  setStatus(`Removed point from ${shape.category}${shape.label ? ' "' + shape.label + '"' : ''}`, 'dirty');
}

// ---------------- Delete whole element ----------------
function deleteSelectedShape() {
  if (!selected) return;
  const shape = selected.shape;
  const frame = shape.categoryFrame;
  if (!frame || !frame.parentArray) {
    setStatus('Cannot delete: no owning element found for this shape', 'error');
    return;
  }
  const label = `${frame.tag}${frame.id ? ` "${frame.id}"` : ''}`;
  if (!confirm(`Delete ${label} and all of its geometry? This can be undone with Undo.`)) return;
  pushUndoSnapshot();
  const idx = frame.parentArray.indexOf(frame.obj);
  if (idx === -1) { undoStack.pop(); setStatus('Delete failed: element not found', 'error'); return; }
  frame.parentArray.splice(idx, 1);
  markDirty();
  clearSelectionInfo();
  rebuildAfterStructuralChange();
  setStatus(`Deleted ${label}`, 'dirty');
}

// ---------------- Add new shape (drawing mode) ----------------
function startDrawing(type) {
  drawState = { type, points: [], hover: null };
  drawGroup.classList.add('active');
  addFinishBtn.disabled = true;
  addCancelBtn.disabled = false;
  if (!editModeChk.checked) { editModeChk.checked = true; editModeChk.dispatchEvent(new Event('change')); }
  updateDrawUI();
}

function updateDrawUI() {
  if (!drawState) return;
  const min = drawState.type === 'polygon' ? 3 : drawState.type === 'polyline' ? 2 : 1;
  addFinishBtn.disabled = drawState.points.length < min;
  const kindLabel = drawState.type === 'polygon' ? 'polygon' : drawState.type === 'polyline' ? 'polyline' : 'marker';
  drawHintEl.textContent = drawState.type === 'marker'
    ? 'Click on the canvas to place the marker.'
    : `Click to add points to the new ${kindLabel} (${drawState.points.length} so far, need ≥${min}). Press Enter/Finish when done.`;
}

function cancelDrawing() {
  drawState = null;
  drawGroup.classList.remove('active');
  addFinishBtn.disabled = true;
  addCancelBtn.disabled = true;
  drawHintEl.textContent = '';
  draw();
}

function finishDrawing() {
  if (!drawState) return;
  const min = drawState.type === 'polygon' ? 3 : drawState.type === 'polyline' ? 2 : 1;
  if (drawState.points.length < min) { setStatus(`Need at least ${min} point(s) to finish`, 'error'); return; }

  const target = ADD_TARGETS[drawState.type];
  const airport = tree?.adl?.[0]?.airport?.[0];
  if (!airport) { setStatus('Cannot add shape: no <airport> root found', 'error'); cancelDrawing(); return; }

  const idInput = prompt('ID for the new element:', `${target.idPrefix}_${Date.now()}`);
  if (idInput === null) return; // user cancelled the prompt, keep drawing
  const id = idInput.trim() || `${target.idPrefix}_${Date.now()}`;

  pushUndoSnapshot();
  const rawPoints = drawState.points.map((p) => makeRawPoint(p.x, p.y));
  let newNode;
  if (drawState.type === 'polygon') {
    newNode = { '@_id': id, polygon: [{ point: rawPoints }] };
  } else if (drawState.type === 'polyline') {
    newNode = { '@_id': id, centerline: [{ '@_id': id, polyline: [{ point: rawPoints }] }] };
  } else {
    newNode = { '@_id': id, point: [rawPoints[0]] };
  }

  if (!Array.isArray(airport[target.containerTag])) airport[target.containerTag] = [];
  airport[target.containerTag].push(newNode);

  markDirty();
  cancelDrawing();
  rebuildAfterStructuralChange();
  setStatus(`Added ${target.containerTag} "${id}"`, 'dirty');
}

// ---------------- Keyboard shortcuts ----------------
window.addEventListener('keydown', (evt) => {
  const tag = document.activeElement && document.activeElement.tagName;
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;

  if ((evt.ctrlKey || evt.metaKey) && evt.key.toLowerCase() === 'z') {
    evt.preventDefault();
    undo();
    return;
  }
  if (evt.key === '[') { evt.preventDefault(); rotateBy(-15); return; }
  if (evt.key === ']') { evt.preventDefault(); rotateBy(15); return; }
  if (drawState) {
    if (evt.key === 'Enter') { evt.preventDefault(); finishDrawing(); }
    else if (evt.key === 'Escape') { evt.preventDefault(); cancelDrawing(); }
    return;
  }
  if ((evt.key === 'Delete' || evt.key === 'Backspace') && selected) {
    evt.preventDefault();
    deleteSelectedShape();
  }
});

editModeChk.addEventListener('change', () => {
  canvas.classList.toggle('edit-mode', editModeChk.checked);
  hoverPoint = null;
  if (!editModeChk.checked && drawState) cancelDrawing();
  draw();
});

// ---------------- Wiring ----------------
loadBtn.addEventListener('click', () => loadFile(pathInput.value));
saveBtn.addEventListener('click', () => saveFile());
undoBtn.addEventListener('click', () => undo());
discardBtn.addEventListener('click', () => discardChanges());
fitBtn.addEventListener('click', () => { fitView(); draw(); });
rotationSlider.addEventListener('input', () => setRotation((parseFloat(rotationSlider.value) * Math.PI) / 180));
rotateLeftBtn.addEventListener('click', () => rotateBy(-15));
rotateRightBtn.addEventListener('click', () => rotateBy(15));
resetRotationBtn.addEventListener('click', () => setRotation(0));
deleteSelectedBtn.addEventListener('click', () => deleteSelectedShape());
addStartBtn.addEventListener('click', () => startDrawing(addTypeSelect.value));
addFinishBtn.addEventListener('click', () => finishDrawing());
addCancelBtn.addEventListener('click', () => cancelDrawing());
window.addEventListener('resize', resizeCanvas);

window.addEventListener('beforeunload', (e) => {
  if (dirty) { e.preventDefault(); e.returnValue = ''; }
});

resizeCanvas();
updateRotationUI();
loadFile('');

