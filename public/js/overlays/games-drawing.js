import { showConfirmationDialog } from '../shared/confirmation-dialog.js';
import { colorDistance, createShapePoints, isShapeTool } from './games-drawing-geometry.js';

const DRAW_TOOLS = ['pen', 'eraser', 'line', 'rectangle', 'ellipse', 'picker'];
const DRAW_TOOL_BUTTONS = {
  pen: 'drawPenBtn',
  eraser: 'drawEraserBtn',
  line: 'drawLineBtn',
  rectangle: 'drawRectangleBtn',
  ellipse: 'drawEllipseBtn',
  picker: 'drawPickerBtn',
};

export function createDrawController({ byId, canDraw, getSession, loadSnapshot, renderDanmaku }) {
  let drawColor = '#222034';
  let drawWidth = 4;
  let drawTool = 'pen';
  let drawFlushTimer = null;
  let activeStroke = null;
  let prediction = null;
  const writableStrokes = new WeakMap();
  let drawSendChain = Promise.resolve();
  let drawDanmakuRenderTimer = null;
  let pendingDrawDanmakuItems = null;
  let drawDanmakuUpdateTimes = [];
  let drawDanmakuLastRenderedAt = 0;
  let drawDanmakuLastRenderDurationMs = 0;
  let drawClock = null;

  function setToolsEnabled(enabled) {
    const session = getSession();
    if (prediction?.preview !== session?.state?.canvas) prediction = null;
    const sameCanvas = activeStroke && activeStroke.sessionId === session?.sessionId && activeStroke.round === session?.state?.round;
    if (activeStroke && (!enabled || !sameCanvas)) {
      clearTimeout(drawFlushTimer);
      drawFlushTimer = null;
      activeStroke = null;
      if (sameCanvas) redrawCanvas(session.state.canvas);
    }
    byId('drawCanvas').classList.toggle('is-disabled', !enabled);
    document
      .querySelectorAll(
        '[data-draw-color], [data-draw-width], #drawClearBtn, #drawUndoBtn, #drawPenBtn, #drawEraserBtn, #drawLineBtn, #drawRectangleBtn, #drawEllipseBtn, #drawPickerBtn',
      )
      .forEach((button) => {
        button.disabled = !enabled;
      });
    syncUndoState();
  }

  function syncUndoState() {
    const button = byId('drawUndoBtn');
    if (!button) return;
    button.disabled = !canDraw() || !getSession()?.state?.canvas?.strokes?.length;
  }

  const drawClientId = `draw-${
    typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : Math.random().toString(36).slice(2)
  }`;

  function init() {
    const canvas = byId('drawCanvas');
    redrawCanvas({ strokes: [] });
    document.querySelectorAll('[data-draw-color]').forEach((button) =>
      button.addEventListener('click', () => {
        drawColor = button.dataset.drawColor;
        setActiveDrawTool('pen');
        updateDrawColorButtons();
      }),
    );
    for (const [tool, buttonId] of Object.entries(DRAW_TOOL_BUTTONS)) {
      byId(buttonId).addEventListener('click', () => setActiveDrawTool(tool));
    }
    document.querySelectorAll('[data-draw-width]').forEach((button) =>
      button.addEventListener('click', () => {
        setDrawWidth(Number(button.dataset.drawWidth));
      }),
    );
    byId('drawUndoBtn').addEventListener('click', undoLastDrawStroke);
    byId('drawClearBtn').addEventListener('click', clearDrawCanvas);
    document.addEventListener('keydown', handleDrawShortcut);
    canvas.addEventListener('pointerdown', startDrawing);
    canvas.addEventListener('pointermove', continueDrawing);
    canvas.addEventListener('pointerup', stopDrawing);
    canvas.addEventListener('pointercancel', stopDrawing);
    canvas.addEventListener('lostpointercapture', stopDrawing);
  }

  function scheduleDrawDanmakuRender(items) {
    pendingDrawDanmakuItems = Array.isArray(items) ? items : [];
    const now = performance.now();
    drawDanmakuUpdateTimes.push(now);
    drawDanmakuUpdateTimes = drawDanmakuUpdateTimes.filter((timestamp) => now - timestamp < 1000);
    if (drawDanmakuRenderTimer) return;
    const interval = getDrawDanmakuRenderInterval(now);
    const elapsed = drawDanmakuLastRenderedAt ? now - drawDanmakuLastRenderedAt : interval;
    const waitMs = Math.max(0, interval - elapsed);
    if (waitMs > 0) drawDanmakuRenderTimer = setTimeout(flushDrawDanmakuRender, waitMs);
    else flushDrawDanmakuRender();
  }

  function getDrawDanmakuRenderInterval(now = performance.now()) {
    const updatesPerSecond = drawDanmakuUpdateTimes.length;
    const renderWasRecentlySlow = drawDanmakuLastRenderedAt > 0 && now - drawDanmakuLastRenderedAt < 1000;
    if (updatesPerSecond >= 20 || (renderWasRecentlySlow && drawDanmakuLastRenderDurationMs >= 16)) return 500;
    if (updatesPerSecond >= 8 || (renderWasRecentlySlow && drawDanmakuLastRenderDurationMs >= 8)) return 200;
    return 0;
  }

  function flushDrawDanmakuRender() {
    clearTimeout(drawDanmakuRenderTimer);
    drawDanmakuRenderTimer = null;
    if (!pendingDrawDanmakuItems) return;
    const items = pendingDrawDanmakuItems;
    pendingDrawDanmakuItems = null;
    const startedAt = performance.now();
    renderDanmaku(items);
    drawDanmakuLastRenderedAt = performance.now();
    drawDanmakuLastRenderDurationMs = drawDanmakuLastRenderedAt - startedAt;
  }

  function resetDanmakuRenderScheduler() {
    clearTimeout(drawDanmakuRenderTimer);
    drawDanmakuRenderTimer = null;
    pendingDrawDanmakuItems = null;
    drawDanmakuUpdateTimes = [];
    drawDanmakuLastRenderedAt = 0;
    drawDanmakuLastRenderDurationMs = 0;
  }

  function updateCountdown() {
    const currentSession = getSession();
    if (currentSession?.game !== 'draw-guess' || currentSession.state?.phase !== 'drawing' || !drawClock) return;
    const remaining = Math.max(0, drawClock.remainingMs - (performance.now() - drawClock.receivedAt));
    const seconds = Math.ceil(remaining / 1000);
    const countdown = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
    byId('drawCountdown').textContent = countdown;
    byId('gameTurn').textContent =
      `第 ${currentSession.state.round} / ${currentSession.state.totalRounds} 局 · ${countdown}`;
    return remaining;
  }

  function setDrawingClock(nextClock) {
    drawClock = nextClock;
  }

  function setActiveDrawTool(tool) {
    drawTool = DRAW_TOOLS.includes(tool) ? tool : 'pen';
    const canvas = byId('drawCanvas');
    canvas.classList.toggle('is-eraser', drawTool === 'eraser');
    canvas.classList.toggle('is-shape', isShapeTool(drawTool));
    canvas.classList.toggle('is-picker', drawTool === 'picker');
    Object.entries(DRAW_TOOL_BUTTONS).forEach(([name, id]) => {
      byId(id).setAttribute('aria-pressed', String(drawTool === name));
    });
  }

  function updateDrawColorButtons() {
    document.querySelectorAll('[data-draw-color]').forEach((button) => {
      button.setAttribute('aria-pressed', String(button.dataset.drawColor === drawColor));
    });
  }

  function setDrawWidth(width) {
    const nextWidth = Number(width);
    if (![2, 4, 8, 12].includes(nextWidth)) return;
    drawWidth = nextWidth;
    document.querySelectorAll('[data-draw-width]').forEach((item) => {
      item.setAttribute('aria-pressed', String(Number(item.dataset.drawWidth) === drawWidth));
    });
  }

  function stepDrawWidth(direction) {
    const widths = [...document.querySelectorAll('[data-draw-width]')]
      .map((button) => Number(button.dataset.drawWidth))
      .filter((width) => Number.isFinite(width));
    const currentIndex = Math.max(0, widths.indexOf(drawWidth));
    const nextIndex = Math.max(0, Math.min(widths.length - 1, currentIndex + direction));
    setDrawWidth(widths[nextIndex]);
  }

  function handleDrawShortcut(event) {
    if (!canDraw() || isDrawTextInput(event.target) || event.target?.closest?.('.lira-confirm-backdrop')) return;
    const key = String(event.key || '').toLowerCase();
    if ((event.ctrlKey || event.metaKey) && !event.shiftKey && key === 'z') {
      event.preventDefault();
      undoLastDrawStroke();
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (key === 'b') {
      event.preventDefault();
      setActiveDrawTool('pen');
    } else if (key === 'e') {
      event.preventDefault();
      setActiveDrawTool('eraser');
    } else if (key === 'l') {
      event.preventDefault();
      setActiveDrawTool('line');
    } else if (key === 'r') {
      event.preventDefault();
      setActiveDrawTool('rectangle');
    } else if (key === 'o') {
      event.preventDefault();
      setActiveDrawTool('ellipse');
    } else if (key === 'i') {
      event.preventDefault();
      setActiveDrawTool('picker');
    } else if (key === '[') {
      event.preventDefault();
      stepDrawWidth(-1);
    } else if (key === ']') {
      event.preventDefault();
      stepDrawWidth(1);
    }
  }

  function isDrawTextInput(target) {
    const tagName = String(target?.tagName || '').toLowerCase();
    return tagName === 'input' || tagName === 'textarea' || tagName === 'select' || Boolean(target?.isContentEditable);
  }

  function startDrawing(event) {
    if (activeStroke || !canDraw() || (event.pointerType === 'mouse' && event.button !== 0)) return;
    event.preventDefault();
    if (drawTool === 'picker') {
      pickDrawColor(event);
      return;
    }
    const canvas = byId('drawCanvas');
    canvas.setPointerCapture(event.pointerId);
    const point = drawPointFromEvent(event);
    const { sessionId, state } = getSession();
    activeStroke = {
      sessionId,
      round: state.round,
      pointerId: event.pointerId,
      tool: drawTool,
      strokeId: `stroke-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`,
      color: drawTool === 'eraser' ? '#ffffff' : drawColor,
      width: drawWidth,
      startPoint: point,
      lastPoint: point,
      pendingPoints: isShapeTool(drawTool) ? [] : [point],
    };
    if (isShapeTool(drawTool)) {
      previewActiveShape();
      return;
    }
    drawCanvasPoints([point], activeStroke.color, drawWidth);
    scheduleDrawFlush();
  }

  function continueDrawing(event) {
    if (!activeStroke || activeStroke.pointerId !== event.pointerId || !canDraw()) return;
    event.preventDefault();
    const point = drawPointFromEvent(event);
    if (isShapeTool(activeStroke.tool)) {
      activeStroke.lastPoint = point;
      previewActiveShape();
      return;
    }
    if (Math.abs(point.x - activeStroke.lastPoint.x) + Math.abs(point.y - activeStroke.lastPoint.y) < 0.001) return;
    drawCanvasPoints([activeStroke.lastPoint, point], activeStroke.color, activeStroke.width);
    activeStroke.lastPoint = point;
    activeStroke.pendingPoints.push(point);
    if (activeStroke.pendingPoints.length >= 16) flushActiveStroke();
    else scheduleDrawFlush();
  }

  function stopDrawing(event) {
    if (!activeStroke || activeStroke.pointerId !== event.pointerId) return;
    event.preventDefault();
    finalizeActiveStroke();
  }

  function finalizeActiveStroke() {
    if (!activeStroke) return;
    if (isShapeTool(activeStroke.tool)) {
      const points = createShapePoints(activeStroke.tool, activeStroke.startPoint, activeStroke.lastPoint);
      activeStroke.pendingPoints = points;
      redrawCanvas(getSession()?.state?.canvas);
      drawCanvasPoints(points, activeStroke.color, activeStroke.width);
    }
    flushActiveStroke();
    clearTimeout(drawFlushTimer);
    drawFlushTimer = null;
    activeStroke = null;
  }

  function previewActiveShape() {
    if (!activeStroke || !isShapeTool(activeStroke.tool)) return;
    const points = createShapePoints(activeStroke.tool, activeStroke.startPoint, activeStroke.lastPoint);
    const canvas = byId('drawCanvas');
    let background = activeStroke.background;
    if (!background || background.width !== canvas.width || background.height !== canvas.height) {
      redrawCanvas(getSession()?.state?.canvas);
      background = document.createElement('canvas');
      background.width = canvas.width;
      background.height = canvas.height;
      background.getContext('2d').drawImage(canvas, 0, 0);
      activeStroke.background = background;
    } else {
      canvas.getContext('2d').drawImage(background, 0, 0);
    }
    drawCanvasPoints(points, activeStroke.color, activeStroke.width);
  }

  function pickDrawColor(event) {
    const canvas = byId('drawCanvas');
    const point = drawPointFromEvent(event);
    const context = canvas.getContext('2d');
    const pixel = context.getImageData(
      Math.min(canvas.width - 1, Math.max(0, Math.floor(point.x * canvas.width))),
      Math.min(canvas.height - 1, Math.max(0, Math.floor(point.y * canvas.height))),
      1,
      1,
    ).data;
    if (pixel[0] > 245 && pixel[1] > 245 && pixel[2] > 245) return;
    const palette = [...document.querySelectorAll('[data-draw-color]')].map((button) => button.dataset.drawColor);
    drawColor = palette.reduce(
      (nearest, color) => (colorDistance(color, pixel) < colorDistance(nearest, pixel) ? color : nearest),
      palette[0] || drawColor,
    );
    updateDrawColorButtons();
    setActiveDrawTool('pen');
  }

  function scheduleDrawFlush() {
    clearTimeout(drawFlushTimer);
    drawFlushTimer = setTimeout(flushActiveStroke, 40);
  }

  function flushActiveStroke() {
    if (!activeStroke?.pendingPoints.length) return;
    clearTimeout(drawFlushTimer);
    drawFlushTimer = null;
    while (activeStroke?.pendingPoints.length) {
      const operation = {
        action: 'append',
        clientId: drawClientId,
        strokeId: activeStroke.strokeId,
        color: activeStroke.color,
        width: activeStroke.width,
        points: activeStroke.pendingPoints.splice(0, 32),
      };
      predictOperation(operation);
      if (activeStroke.repaintOnFlush) redrawCanvas(getSession().state.canvas);
      queueDrawOperation(operation);
    }
  }

  async function clearDrawCanvas() {
    if (!canDraw()) return;
    finalizeActiveStroke();
    const { sessionId, state } = getSession();
    const round = state.round;
    if (!state.canvas.strokes.length) return;
    const confirmed = await showConfirmationDialog({
      variant: 'caution',
      title: '清空当前画布？',
      description: '当前画布上的所有笔画都会被移除，且会同步到其他游戏网页。',
      confirmLabel: '清空画布',
      cancelLabel: '取消',
    });
    if (!confirmed || !canDraw() || getSession().sessionId !== sessionId || getSession().state.round !== round) return;
    const operation = { action: 'clear', clientId: drawClientId };
    predictOperation(operation);
    redrawCanvas(getSession().state.canvas);
    queueDrawOperation(operation);
  }

  function undoLastDrawStroke() {
    if (!canDraw()) return;
    finalizeActiveStroke();
    if (!getSession().state.canvas.strokes.length) return;
    const operation = { action: 'undo', clientId: drawClientId };
    queueDrawOperation(operation);
  }

  function queueDrawOperation(operation) {
    const sessionId = getSession()?.sessionId;
    const round = getSession()?.state?.round;
    drawSendChain = drawSendChain
      .then(async () => {
        if (getSession()?.sessionId !== sessionId || getSession()?.state?.round !== round) return;
        const response = await fetch('/api/games/session/draw', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...operation, sessionId, round }),
        });
        const payload = await response.json();
        if (!payload.ok) throw new Error(payload.error || '画笔同步失败');
      })
      .catch(() => {
        byId('gameTurn').textContent = '画笔同步失败 · 正在恢复';
        loadSnapshot();
      });
  }

  // Keep the confirmed canvas so an intervening broadcast can rebase outstanding local strokes.
  function predictOperation(operation) {
    const state = getSession().state;
    if (prediction?.preview !== state.canvas) prediction = { confirmed: state.canvas, pending: [] };
    prediction.pending.push(operation);
    state.canvas = prediction.preview = advanceCanvas(state.canvas, operation, state.canvas.revision + 1);
    syncUndoState();
  }

  function applyBroadcast(operation) {
    const state = getSession()?.state;
    if (!operation || !state?.canvas) return;
    if (prediction?.preview !== state.canvas) prediction = null;
    const confirmed = prediction?.confirmed || state.canvas;
    if (operation.revision <= confirmed.revision) return;
    const next = advanceCanvas(confirmed, operation, operation.revision, prediction ? null : writableStrokes);
    const first = prediction?.pending[0];
    const predicted = operation.clientId === drawClientId && first?.action === operation.action &&
      first.strokeId === operation.strokeId;
    if (predicted) prediction.pending.shift();
    if (prediction) prediction.confirmed = next;
    state.canvas = next;
    for (const pending of prediction?.pending || []) {
      state.canvas = advanceCanvas(state.canvas, pending, state.canvas.revision + 1);
    }
    if (prediction?.pending.length) prediction.preview = state.canvas;
    else prediction = null;
    if (!predicted) {
      if (activeStroke) activeStroke.repaintOnFlush = true;
      if (!prediction && operation.action === 'append') {
        if (activeStroke) activeStroke.background = null;
        const stroke = next.strokes.find(stroke => stroke.id === operation.strokeId);
        const previous = stroke.points.at(-operation.points.length - 1);
        drawCanvasPoints(previous ? [previous, ...operation.points] : operation.points, operation.color, operation.width);
      } else redrawCanvas(state.canvas);
    }
    syncUndoState();
  }

  function redrawCanvas(canvasState = {}) {
    if (activeStroke) {
      activeStroke.background = null;
      activeStroke.repaintOnFlush = true;
    }
    const canvas = byId('drawCanvas');
    if (!canvas) return;
    const context = canvas.getContext('2d');
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    const batches = [];
    for (const stroke of canvasState.strokes || []) {
      let start = 0;
      for (const { revision, end } of stroke.segments || [{ revision: 0, end: stroke.points.length }]) {
        batches.push({ revision, stroke, start: Math.max(0, start - 1), end });
        start = end;
      }
    }
    batches.sort((a, b) => a.revision - b.revision);
    for (const { stroke, start, end } of batches) drawCanvasPoints(stroke.points.slice(start, end), stroke.color, stroke.width);
  }

  function drawCanvasPoints(points, color, width) {
    if (!Array.isArray(points) || !points.length) return;
    const canvas = byId('drawCanvas');
    const context = canvas.getContext('2d');
    context.strokeStyle = color;
    context.fillStyle = color;
    context.lineWidth = Number(width) * 2;
    context.lineCap = 'round';
    context.lineJoin = 'round';
    if (points.length === 1) {
      context.beginPath();
      context.arc(points[0].x * canvas.width, points[0].y * canvas.height, Number(width), 0, Math.PI * 2);
      context.fill();
      return;
    }
    context.beginPath();
    context.moveTo(points[0].x * canvas.width, points[0].y * canvas.height);
    for (let index = 1; index < points.length; index += 1) {
      context.lineTo(points[index].x * canvas.width, points[index].y * canvas.height);
    }
    context.stroke();
  }

  function drawPointFromEvent(event) {
    const rect = byId('drawCanvas').getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)),
    };
  }

  return {
    waitForPendingDraws() {
      finalizeActiveStroke();
      return drawSendChain;
    },
    applyBroadcast,
    init,
    redrawCanvas,
    resetDanmakuRenderScheduler,
    scheduleDrawDanmakuRender,
    setToolsEnabled,
    setDrawingClock,
    updateCountdown,
  };
}

function advanceCanvas(canvas, operation, revision, writableStrokes) {
  if (operation.action === 'clear') return { revision, totalPoints: 0, strokes: [] };
  const index = canvas.strokes.findIndex(stroke => stroke.id === operation.strokeId);
  let stroke = canvas.strokes[index];
  if (operation.action === 'undo') {
    const strokes = canvas.strokes.slice();
    if (stroke) strokes.splice(index, 1);
    return { revision, strokes, totalPoints: canvas.totalPoints - (stroke?.points.length || 0) };
  }

  // Only an exclusively owned broadcast canvas can grow in place. Snapshots and
  // prediction/replay branches keep their original points and revision boundaries.
  let owned = writableStrokes?.get(canvas);
  const next = owned ? canvas : { ...canvas, strokes: canvas.strokes.slice() };
  if (!owned && writableStrokes) {
    owned = new WeakSet();
    writableStrokes.set(next, owned);
  }
  if (!owned?.has(stroke)) {
    stroke = { id: operation.strokeId, color: operation.color, width: operation.width,
      points: stroke?.points.slice() || [],
      segments: stroke?.segments?.slice() || (stroke ? [{ revision: 0, end: stroke.points.length }] : []) };
    next.strokes[index < 0 ? next.strokes.length : index] = stroke;
    owned?.add(stroke);
  }
  stroke.points.push(...operation.points);
  stroke.segments.push({ revision, end: stroke.points.length });
  next.totalPoints += operation.points.length;
  next.revision = revision;
  return next;
}
