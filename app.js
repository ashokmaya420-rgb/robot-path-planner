(() => {
  "use strict";

  /* ------------------------------------------------------------------ *
   * Model — one plain 2D array with three terrain types:
   *   grid[row][col] === CELL.EMPTY | CELL.WALL | CELL.MUD
   * Walls are impassable. Mud is passable at 5× the movement cost, so the
   * cost-based planners naturally route around it.
   * Start and goal are kept out of the array so terrain cannot eat them.
   * ------------------------------------------------------------------ */

  const COLS = 35;
  const ROWS = 20;
  const CELL = Object.freeze({ EMPTY: 0, WALL: 1, MUD: 2 });
  const MUD_COST = 5;
  const SQRT2 = Math.SQRT2;
  const TOTAL = COLS * ROWS;

  const grid = Array.from({ length: ROWS }, () => new Array(COLS).fill(CELL.EMPTY));

  const start = { col: 3, row: 10 };
  const goal = { col: 31, row: 10 };

  const inBounds = (col, row) => col >= 0 && col < COLS && row >= 0 && row < ROWS;
  const isStart = (col, row) => start.col === col && start.row === row;
  const isGoal = (col, row) => goal.col === col && goal.row === row;
  const isWall = (col, row) => inBounds(col, row) && grid[row][col] === CELL.WALL;
  const mudCostAt = (col, row) => (grid[row][col] === CELL.MUD ? MUD_COST : 1);

  function setCell(col, row, value) {
    if (!inBounds(col, row) || isStart(col, row) || isGoal(col, row)) return false;
    if (grid[row][col] === value) return false;
    grid[row][col] = value;
    return true;
  }

  function countCells() {
    let walls = 0;
    let mud = 0;
    for (let row = 0; row < ROWS; row++) {
      for (let col = 0; col < COLS; col++) {
        if (grid[row][col] === CELL.WALL) walls += 1;
        else if (grid[row][col] === CELL.MUD) mud += 1;
      }
    }
    return { walls, mud };
  }

  function clearMap() {
    const cleared = countCells();
    for (let row = 0; row < ROWS; row++) {
      for (let col = 0; col < COLS; col++) {
        if (grid[row][col] !== CELL.EMPTY) grid[row][col] = CELL.EMPTY;
      }
    }
    return cleared;
  }

  /* ------------------------------------------------------------------ *
   * Preset maps — terrain only. Start, Goal, the radius slider and every
   * other control keep working exactly as they do for a hand-painted map.
   * ------------------------------------------------------------------ */

  // A pocket whose mouth opens east, away from Start, so both cost-based and
  // sampling planners have to drive around the arms and enter from the far side.
  function buildUTrap() {
    for (let row = 6; row <= 14; row++) setCell(26, row, CELL.WALL);
    for (let col = 26; col <= 32; col++) {
      setCell(col, 6, CELL.WALL);
      setCell(col, 14, CELL.WALL);
    }
  }

  // 4-way flood fill through free cells. C-space inflation is applied later,
  // so a maze can still be unsolvable for a robot with a body.
  function mazeHasRoute() {
    const startIndex = start.row * COLS + start.col;
    const goalIndex = goal.row * COLS + goal.col;
    const seen = new Uint8Array(TOTAL);
    const queue = [startIndex];
    const steps = [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ];
    seen[startIndex] = 1;

    for (let head = 0; head < queue.length; head++) {
      const index = queue[head];
      if (index === goalIndex) return true;
      const col = index % COLS;
      const row = (index - col) / COLS;
      for (let d = 0; d < steps.length; d++) {
        const nextCol = col + steps[d][0];
        const nextRow = row + steps[d][1];
        if (!inBounds(nextCol, nextRow)) continue;
        const next = nextRow * COLS + nextCol;
        if (seen[next] || grid[nextRow][nextCol] === CELL.WALL) continue;
        seen[next] = 1;
        queue.push(next);
      }
    }
    return false;
  }

  function buildRandomMaze() {
    const clearPocket = (col, row) =>
      (Math.abs(col - start.col) <= 1 && Math.abs(row - start.row) <= 1) ||
      (Math.abs(col - goal.col) <= 1 && Math.abs(row - goal.row) <= 1);

    for (let attempt = 0; attempt < 30; attempt++) {
      clearMap();
      for (let row = 0; row < ROWS; row++) {
        for (let col = 0; col < COLS; col++) {
          if (clearPocket(col, row)) continue;
          const roll = Math.random();
          if (roll < 0.24) grid[row][col] = CELL.WALL;
          else if (roll < 0.28) grid[row][col] = CELL.MUD;
        }
      }
      if (mazeHasRoute()) return;
    }
    clearMap(); // Practically unreachable, but never hand back a sealed maze.
  }

  const PRESETS = {
    empty: { label: "Empty map", build: () => {} },
    utrap: { label: "U-Trap", build: buildUTrap },
    maze: { label: "Random maze", build: buildRandomMaze },
  };

  function applyPreset(name) {
    const preset = PRESETS[name];
    if (!preset) return;

    clearMap();
    preset.build();
    computeInflation();
    lastCoverWarning = "";
    updateChips();
    resetSearch();
    warnCoveredEndpoints();

    const { walls, mud } = countCells();
    showToast(
      `${preset.label} loaded · ${walls} wall${walls === 1 ? "" : "s"}${
        mud > 0 ? `, ${mud} mud` : ""
      }.`,
    );
  }

  /* ------------------------------------------------------------------ *
   * C-space inflation — a disc of `robotRadius` cells is swept around every
   * wall cell. A cell whose centre falls inside that disc is an inflated
   * obstacle: free for a point robot, impassable for a robot with a body.
   * ------------------------------------------------------------------ */

  let robotRadius = 0;
  const inflated = new Uint8Array(TOTAL);
  let lastCoverWarning = "";

  function computeInflation() {
    inflated.fill(0);
    if (robotRadius <= 0) return;

    const reach = Math.ceil(robotRadius) + 1;
    const radius = robotRadius;

    for (let row = 0; row < ROWS; row++) {
      for (let col = 0; col < COLS; col++) {
        if (grid[row][col] !== CELL.WALL) continue;
        for (let dRow = -reach; dRow <= reach; dRow++) {
          for (let dCol = -reach; dCol <= reach; dCol++) {
            const nextCol = col + dCol;
            const nextRow = row + dRow;
            if (!inBounds(nextCol, nextRow)) continue;
            // Distance from the cell centre to the wall's square footprint.
            const dx = Math.max(0, Math.abs(dCol) - 0.5);
            const dy = Math.max(0, Math.abs(dRow) - 0.5);
            if (Math.hypot(dx, dy) <= radius + 1e-9) {
              inflated[nextRow * COLS + nextCol] = 1;
            }
          }
        }
      }
    }
  }

  const isInflated = (col, row) => inBounds(col, row) && inflated[row * COLS + col] === 1;
  const isObstacle = (col, row) => isWall(col, row) || isInflated(col, row);

  function coveredEndpoints() {
    const covered = [];
    if (isInflated(start.col, start.row)) covered.push("Start");
    if (isInflated(goal.col, goal.row)) covered.push("Goal");
    return covered;
  }

  function formatRadius() {
    const value = Number(robotRadius.toFixed(1));
    return `${value} ${value === 1 ? "cell" : "cells"}`;
  }

  function updateRadiusReadout() {
    radiusReadout.textContent = robotRadius <= 0 ? "off" : formatRadius();
  }

  function warnCoveredEndpoints() {
    const covered = robotRadius > 0 ? coveredEndpoints() : [];
    if (covered.length === 0) {
      lastCoverWarning = "";
      return;
    }
    const message = `Robot radius ${formatRadius()} covers the ${covered.join(" and ")} cell${
      covered.length > 1 ? "s" : ""
    } — shrink the radius or move the marker${covered.length > 1 ? "s" : ""}.`;
    if (message !== lastCoverWarning) showToast(message);
    lastCoverWarning = message;
  }

  /* ------------------------------------------------------------------ *
   * DOM + canvas setup
   * ------------------------------------------------------------------ */

  const stage = document.getElementById("stage");
  const canvas = document.getElementById("grid");
  const ctx = canvas.getContext("2d");
  const wallCountEl = document.getElementById("wall-count");
  const mudCountEl = document.getElementById("mud-count");
  const toastEl = document.getElementById("toast");
  const clearButton = document.getElementById("clear-walls");
  const runButton = document.getElementById("run-algorithm");
  const algorithmSelect = document.getElementById("algorithm");
  const speedSlider = document.getElementById("speed");
  const speedReadout = document.getElementById("speed-readout");
  const radiusSlider = document.getElementById("robot-radius");
  const radiusReadout = document.getElementById("radius-readout");
  const statAlgorithm = document.getElementById("stat-algorithm");
  const statNodes = document.getElementById("stat-nodes");
  const statPath = document.getElementById("stat-path");
  const statPathUnit = document.getElementById("stat-path-unit");
  const statTime = document.getElementById("stat-time");
  const statStatus = document.getElementById("stat-status");
  const presetSelect = document.getElementById("preset");
  const historyBody = document.getElementById("history-body");
  const historyCount = document.getElementById("history-count");
  const historyEmpty = document.getElementById("history-empty");
  const historyScroll = document.getElementById("history-scroll");
  const clearHistoryButton = document.getElementById("clear-history");
  const brushButtons = Array.from(document.querySelectorAll("[data-brush]"));

  const COLORS = {
    background: "#0c1118",
    empty: "#141b24",
    wall: "#3d4757",
    mud: "#5a3a24",
    mudTint: "rgba(94, 58, 30, 0.62)",
    mudHatch: "rgba(238, 198, 148, 0.42)",
    start: "#22c55e",
    startGlow: "rgba(34, 197, 94, 0.55)",
    startLabel: "#052e16",
    goal: "#ef4444",
    goalGlow: "rgba(239, 68, 68, 0.5)",
    goalLabel: "#450a0a",
    hover: "rgba(148, 180, 220, 0.55)",
    dragRing: "rgba(255, 255, 255, 0.85)",
    explored: "#5eb4f2",
    path: "#f8c34a",
    pathGlow: "rgba(248, 195, 74, 0.6)",
    cspace: "rgba(176, 58, 38, 0.42)",
    cspaceEdge: "rgba(251, 146, 60, 0.34)",
    tree: "rgba(94, 180, 242, 0.8)",
    treeGlow: "rgba(94, 180, 242, 0.35)",
  };

  let cellSize = 32;
  let cssWidth = COLS * cellSize;
  let cssHeight = ROWS * cellSize;

  let hover = null; // { col, row } under the pointer, or null
  let drag = null; // { type: "start" | "goal" | "paint", ... }

  let brush = CELL.WALL; // brush mode: CELL.WALL or CELL.MUD

  // Search overlay. The animation reveals cells/lines here; the algorithms
  // only ever read the grid, so an algorithm's own timing stays untouched.
  const view = {
    explored: new Uint8Array(TOTAL),
    path: new Uint8Array(TOTAL),
    treeEdges: [], // { ax, ay, bx, by } in cell coordinates
    treeCount: 0,
    treePath: [], // { x, y } in cell coordinates
    treePathCount: 0,
  };

  let renderQueued = false;

  function requestRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
      renderQueued = false;
      render();
    });
  }

  /* ------------------------------------------------------------------ *
   * Drawing
   * ------------------------------------------------------------------ */

  function roundedRectPath(target, x, y, width, height, radius) {
    const r = Math.max(0, Math.min(radius, width / 2, height / 2));
    target.beginPath();
    if (typeof target.roundRect === "function") {
      target.roundRect(x, y, width, height, r);
      return;
    }
    target.moveTo(x + r, y);
    target.arcTo(x + width, y, x + width, y + height, r);
    target.arcTo(x + width, y + height, x, y + height, r);
    target.arcTo(x, y + height, x, y, r);
    target.arcTo(x, y, x + width, y, r);
    target.closePath();
  }

  function drawMarker(marker, fill, glow, label, labelColor) {
    const x = marker.col * cellSize;
    const y = marker.row * cellSize;
    const inset = Math.max(1, cellSize * 0.06);
    const size = cellSize - inset * 2;
    const radius = Math.max(3, cellSize * 0.26);

    ctx.save();
    ctx.shadowColor = glow;
    ctx.shadowBlur = cellSize * 0.5;
    ctx.fillStyle = fill;
    roundedRectPath(ctx, x + inset, y + inset, size, size, radius);
    ctx.fill();
    ctx.restore();

    // Inner hairline keeps the marker readable on top of the glow.
    ctx.lineWidth = Math.max(1, cellSize * 0.035);
    ctx.strokeStyle = "rgba(255, 255, 255, 0.45)";
    roundedRectPath(ctx, x + inset + 1, y + inset + 1, size - 2, size - 2, Math.max(2, radius - 1));
    ctx.stroke();

    if (cellSize >= 16) {
      ctx.fillStyle = labelColor;
      ctx.font = `700 ${Math.round(cellSize * 0.44)}px ui-sans-serif, system-ui, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(label, x + cellSize / 2, y + cellSize / 2 + cellSize * 0.03);
    }
  }

  // Mud keeps a brown tint and a diagonal hatch even under the explored wash,
  // so the terrain that caused a detour stays visible.
  function drawMudTexture(col, row, gap, radius) {
    const x = col * cellSize + gap / 2;
    const y = row * cellSize + gap / 2;
    const size = cellSize - gap;
    const pad = Math.max(2, cellSize * 0.24);

    ctx.fillStyle = COLORS.mudTint;
    roundedRectPath(ctx, x, y, size, size, radius);
    ctx.fill();

    ctx.strokeStyle = COLORS.mudHatch;
    ctx.lineWidth = Math.max(1, cellSize * 0.05);
    ctx.beginPath();
    ctx.moveTo(x + pad, y + size - pad);
    ctx.lineTo(x + size - pad, y + pad);
    ctx.moveTo(x + pad + (size - pad * 2) * 0.45, y + size - pad);
    ctx.lineTo(x + size - pad, y + pad + (size - pad * 2) * 0.45);
    ctx.stroke();
  }

  // C-space obstacles read as a translucent red-amber wash with an amber
  // diagonal tick, clearly apart from solid grey walls and brown mud.
  function drawCspaceTexture(col, row, gap, radius) {
    const x = col * cellSize + gap / 2;
    const y = row * cellSize + gap / 2;
    const size = cellSize - gap;
    const pad = Math.max(2, cellSize * 0.22);

    ctx.fillStyle = COLORS.cspace;
    roundedRectPath(ctx, x, y, size, size, radius);
    ctx.fill();

    ctx.strokeStyle = COLORS.cspaceEdge;
    ctx.lineWidth = Math.max(1, cellSize * 0.055);
    ctx.beginPath();
    ctx.moveTo(x + pad, y + size - pad);
    ctx.lineTo(x + size - pad, y + pad);
    ctx.stroke();
  }

  function drawTree() {
    if (view.treeCount > 0) {
      ctx.save();
      ctx.strokeStyle = COLORS.tree;
      ctx.lineWidth = Math.max(1, cellSize * 0.07);
      ctx.lineCap = "round";
      ctx.shadowColor = COLORS.treeGlow;
      ctx.shadowBlur = Math.max(2, cellSize * 0.2);
      ctx.beginPath();
      const limit = Math.min(view.treeCount, view.treeEdges.length);
      for (let i = 0; i < limit; i++) {
        const edge = view.treeEdges[i];
        ctx.moveTo(edge.ax * cellSize, edge.ay * cellSize);
        ctx.lineTo(edge.bx * cellSize, edge.by * cellSize);
      }
      ctx.stroke();
      ctx.restore();
    }

    if (view.treePathCount > 1) {
      ctx.save();
      ctx.strokeStyle = COLORS.path;
      ctx.lineWidth = Math.max(2, cellSize * 0.16);
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.shadowColor = COLORS.pathGlow;
      ctx.shadowBlur = Math.max(4, cellSize * 0.7);
      ctx.beginPath();
      ctx.moveTo(view.treePath[0].x * cellSize, view.treePath[0].y * cellSize);
      for (let i = 1; i < view.treePathCount; i++) {
        ctx.lineTo(view.treePath[i].x * cellSize, view.treePath[i].y * cellSize);
      }
      ctx.stroke();
      ctx.restore();
    }
  }

  function render() {
    ctx.clearRect(0, 0, cssWidth, cssHeight);
    ctx.fillStyle = COLORS.background;
    ctx.fillRect(0, 0, cssWidth, cssHeight);

    const gap = cellSize >= 20 ? 2 : 1;
    const radius = Math.max(2, Math.min(4, cellSize * 0.16));

    for (let row = 0; row < ROWS; row++) {
      for (let col = 0; col < COLS; col++) {
        const terrain = grid[row][col];
        ctx.fillStyle =
          terrain === CELL.WALL ? COLORS.wall : terrain === CELL.MUD ? COLORS.mud : COLORS.empty;
        roundedRectPath(
          ctx,
          col * cellSize + gap / 2,
          row * cellSize + gap / 2,
          cellSize - gap,
          cellSize - gap,
          radius,
        );
        ctx.fill();
      }
    }

    // Explored wash and the backtracked path sit under the start/goal markers.
    for (let row = 0; row < ROWS; row++) {
      for (let col = 0; col < COLS; col++) {
        const index = row * COLS + col;
        const onPath = view.path[index] === 1;
        if (!onPath && view.explored[index] !== 1) continue;

        const x = col * cellSize + gap / 2;
        const y = row * cellSize + gap / 2;
        const size = cellSize - gap;

        if (onPath) {
          ctx.save();
          ctx.shadowColor = COLORS.pathGlow;
          ctx.shadowBlur = cellSize * 0.55;
          ctx.fillStyle = COLORS.path;
          roundedRectPath(ctx, x, y, size, size, radius);
          ctx.fill();
          ctx.restore();
        } else {
          ctx.fillStyle = COLORS.explored;
          roundedRectPath(ctx, x, y, size, size, radius);
          ctx.fill();
        }
      }
    }

    for (let row = 0; row < ROWS; row++) {
      for (let col = 0; col < COLS; col++) {
        if (grid[row][col] !== CELL.MUD) continue;
        if (view.path[row * COLS + col] === 1) continue;
        drawMudTexture(col, row, gap, radius);
      }
    }

    // C-space safety halo, drawn above the wash so it stays visible where a
    // planner has already explored. Solid walls keep their own colour.
    if (robotRadius > 0) {
      for (let row = 0; row < ROWS; row++) {
        for (let col = 0; col < COLS; col++) {
          const index = row * COLS + col;
          if (inflated[index] !== 1) continue;
          if (grid[row][col] === CELL.WALL) continue;
          if (view.path[index] === 1) continue;
          drawCspaceTexture(col, row, gap, radius);
        }
      }
    }

    // RRT draws a continuous tree instead of a per-cell wash.
    drawTree();

    if (hover && !isStart(hover.col, hover.row) && !isGoal(hover.col, hover.row)) {
      roundedRectPath(
        ctx,
        hover.col * cellSize + 1.5,
        hover.row * cellSize + 1.5,
        cellSize - 3,
        cellSize - 3,
        Math.max(2, cellSize * 0.16),
      );
      ctx.strokeStyle = COLORS.hover;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }

    drawMarker(start, COLORS.start, COLORS.startGlow, "S", COLORS.startLabel);
    drawMarker(goal, COLORS.goal, COLORS.goalGlow, "G", COLORS.goalLabel);

    if (drag && (drag.type === "start" || drag.type === "goal")) {
      const marker = drag.type === "start" ? start : goal;
      ctx.save();
      ctx.strokeStyle = COLORS.dragRing;
      ctx.lineWidth = Math.max(1.5, cellSize * 0.05);
      ctx.setLineDash([Math.max(3, cellSize * 0.18), Math.max(2, cellSize * 0.12)]);
      roundedRectPath(
        ctx,
        marker.col * cellSize + cellSize * 0.12,
        marker.row * cellSize + cellSize * 0.12,
        cellSize * 0.76,
        cellSize * 0.76,
        Math.max(3, cellSize * 0.2),
      );
      ctx.stroke();
      ctx.restore();
    }
  }

  function resize() {
    const styles = getComputedStyle(stage);
    const paddingX = parseFloat(styles.paddingLeft) + parseFloat(styles.paddingRight);
    const paddingY = parseFloat(styles.paddingTop) + parseFloat(styles.paddingBottom);
    const availableWidth = Math.max(140, stage.clientWidth - paddingX);
    const availableHeight = Math.max(80, stage.clientHeight - paddingY);

    const fit = Math.min(availableWidth / COLS, availableHeight / ROWS);
    cellSize = Math.max(8, Math.min(40, Math.floor(fit)));
    cssWidth = cellSize * COLS;
    cssHeight = cellSize * ROWS;

    const dpr = Math.max(1, window.devicePixelRatio || 1);
    canvas.style.width = `${cssWidth}px`;
    canvas.style.height = `${cssHeight}px`;
    canvas.width = Math.round(cssWidth * dpr);
    canvas.height = Math.round(cssHeight * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    requestRender();
  }

  /* ------------------------------------------------------------------ *
   * Pointer interaction
   * ------------------------------------------------------------------ */

  function cellFromEvent(event) {
    const rect = canvas.getBoundingClientRect();
    const col = Math.floor((event.clientX - rect.left) / cellSize);
    const row = Math.floor((event.clientY - rect.top) / cellSize);
    return inBounds(col, row) ? { col, row } : null;
  }

  // Bresenham line between two cells, so fast drags leave no gaps.
  function lineCells(from, to) {
    const cells = [];
    let col = from.col;
    let row = from.row;
    const deltaX = Math.abs(to.col - col);
    const deltaY = Math.abs(to.row - row);
    const stepX = col < to.col ? 1 : -1;
    const stepY = row < to.row ? 1 : -1;
    let error = deltaX - deltaY;

    for (;;) {
      cells.push({ col, row });
      if (col === to.col && row === to.row) break;
      const doubled = 2 * error;
      if (doubled > -deltaY) {
        error -= deltaY;
        col += stepX;
      }
      if (doubled < deltaX) {
        error += deltaX;
        row += stepY;
      }
    }
    return cells;
  }

  function paintLine(from, to, value) {
    let changed = false;
    for (const point of lineCells(from, to)) {
      if (setCell(point.col, point.row, value)) changed = true;
    }
    return changed;
  }

  function moveEndpoint(which, cell) {
    if (!cell || isWall(cell.col, cell.row)) return;
    const marker = which === "start" ? start : goal;
    const other = which === "start" ? goal : start;

    if (marker.col === cell.col && marker.row === cell.row) return;
    if (other.col === cell.col && other.row === cell.row) return;

    marker.col = cell.col;
    marker.row = cell.row;
    resetSearch();
  }

  function updateCursor() {
    if (drag && (drag.type === "start" || drag.type === "goal")) {
      canvas.style.cursor = "grabbing";
      return;
    }
    if (!hover) {
      canvas.style.cursor = "default";
      return;
    }
    if (isStart(hover.col, hover.row) || isGoal(hover.col, hover.row)) {
      canvas.style.cursor = "grab";
      return;
    }
    canvas.style.cursor = "crosshair";
  }

  function updateChips() {
    const { walls, mud } = countCells();
    wallCountEl.textContent = String(walls);
    mudCountEl.textContent = String(mud);
  }

  canvas.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 && event.button !== 2) return;
    const cell = cellFromEvent(event);
    if (!cell) return;

    event.preventDefault();
    canvas.setPointerCapture(event.pointerId);

    hover = cell;

    if (isStart(cell.col, cell.row)) {
      drag = { type: "start" };
    } else if (isGoal(cell.col, cell.row)) {
      drag = { type: "goal" };
    } else {
      // Left-drag paints the selected brush; starting on the same material
      // erases it. Right-drag / Shift-drag always erases.
      const existing = grid[cell.row][cell.col];
      const erasing = event.button === 2 || event.shiftKey || existing === brush;
      const value = erasing ? CELL.EMPTY : brush;
      drag = { type: "paint", value, last: cell };
      if (setCell(cell.col, cell.row, value)) {
        updateChips();
        computeInflation();
        warnCoveredEndpoints();
        resetSearch();
      }
    }

    updateCursor();
    requestRender();
  });

  canvas.addEventListener("pointermove", (event) => {
    const cell = cellFromEvent(event);
    hover = cell;

    if (!drag) {
      updateCursor();
      requestRender();
      return;
    }

    if (drag.type === "start" || drag.type === "goal") {
      moveEndpoint(drag.type, cell);
    } else if (cell) {
      if (drag.last.col !== cell.col || drag.last.row !== cell.row) {
        if (paintLine(drag.last, cell, drag.value)) {
          updateChips();
          computeInflation();
          warnCoveredEndpoints();
          resetSearch();
        }
        drag.last = cell;
      }
    }

    updateCursor();
    requestRender();
  });

  function endDrag(event) {
    if (!drag) return;
    drag = null;
    if (event && event.pointerType === "touch") hover = null;
    updateCursor();
    requestRender();
  }

  canvas.addEventListener("pointerup", endDrag);
  canvas.addEventListener("pointercancel", endDrag);
  canvas.addEventListener("pointerleave", () => {
    if (drag) return;
    hover = null;
    updateCursor();
    requestRender();
  });

  canvas.addEventListener("contextmenu", (event) => {
    event.preventDefault();
  });

  window.addEventListener("blur", () => {
    if (drag) endDrag(null);
  });

  /* ------------------------------------------------------------------ *
   * Pathfinding — four planners over the same grid[row][col].
   *
   *  dijkstra  uniform-cost, 4-way
   *  astar     A* + Manhattan, 4-way
   *  astar8    A* + Euclidean, 8-way (diagonals cost √2, no corner cutting)
   *  rrt       random tree in continuous coordinates with segment collision
   *
   * Every planner runs synchronously and returns a replayable record, so the
   * reported time is pure algorithm execution with no animation delay in it.
   * ------------------------------------------------------------------ */

  const ALGORITHM_LABELS = {
    dijkstra: "Dijkstra",
    astar: "A* · Manhattan",
    astar8: "A* · Euclidean (8-way)",
    rrt: "RRT",
  };

  const MOVES_4 = [
    [1, 0, 1],
    [-1, 0, 1],
    [0, 1, 1],
    [0, -1, 1],
  ];

  const MOVES_8 = MOVES_4.concat([
    [1, 1, SQRT2],
    [1, -1, SQRT2],
    [-1, 1, SQRT2],
    [-1, -1, SQRT2],
  ]);

  // Small binary min-heap over f-scores for the open set.
  function createOpenSet() {
    const heap = [];
    const swap = (a, b) => {
      const temp = heap[a];
      heap[a] = heap[b];
      heap[b] = temp;
    };

    return {
      get size() {
        return heap.length;
      },
      push(node, priority) {
        heap.push({ node, priority });
        let index = heap.length - 1;
        while (index > 0) {
          const parent = (index - 1) >> 1;
          if (heap[parent].priority <= heap[index].priority) break;
          swap(parent, index);
          index = parent;
        }
      },
      pop() {
        const top = heap[0];
        const last = heap.pop();
        if (heap.length > 0) {
          heap[0] = last;
          let index = 0;
          for (;;) {
            const left = index * 2 + 1;
            const right = left + 1;
            let smallest = index;
            if (left < heap.length && heap[left].priority < heap[smallest].priority) smallest = left;
            if (right < heap.length && heap[right].priority < heap[smallest].priority) smallest = right;
            if (smallest === index) break;
            swap(smallest, index);
            index = smallest;
          }
        }
        return top.node;
      },
    };
  }

  function manhattan(index) {
    const col = index % COLS;
    const row = (index - col) / COLS;
    return Math.abs(col - goal.col) + Math.abs(row - goal.row);
  }

  function euclidean(index) {
    const col = index % COLS;
    const row = (index - col) / COLS;
    return Math.hypot(col - goal.col, row - goal.row);
  }

  function searchGrid(algorithm) {
    const startIndex = start.row * COLS + start.col;
    const goalIndex = goal.row * COLS + goal.col;
    const gScore = new Float64Array(TOTAL).fill(Infinity);
    const parent = new Int32Array(TOTAL).fill(-1);
    const settled = new Uint8Array(TOTAL);
    const explored = [];
    const open = createOpenSet();
    const eightWay = algorithm === "astar8";
    const heuristic =
      algorithm === "astar" ? manhattan : algorithm === "astar8" ? euclidean : null;
    const moves = eightWay ? MOVES_8 : MOVES_4;

    gScore[startIndex] = 0;
    open.push(startIndex, heuristic ? heuristic(startIndex) : 0);

    while (open.size > 0) {
      const current = open.pop();
      if (settled[current]) continue;
      settled[current] = 1;
      explored.push(current);
      if (current === goalIndex) break;

      const col = current % COLS;
      const row = (current - col) / COLS;

      for (let d = 0; d < moves.length; d++) {
        const nextCol = col + moves[d][0];
        const nextRow = row + moves[d][1];
        if (!inBounds(nextCol, nextRow)) continue;
        // Solid walls and inflated C-space cells are both impassable.
        if (isObstacle(nextCol, nextRow)) continue;

        // A diagonal may not squeeze between two blocked cells.
        if (moves[d][2] !== 1) {
          if (isObstacle(nextCol, row) || isObstacle(col, nextRow)) continue;
        }

        const next = nextRow * COLS + nextCol;
        if (settled[next]) continue;

        const stepCost = gScore[current] + moves[d][2] * mudCostAt(nextCol, nextRow);
        if (stepCost >= gScore[next]) continue;
        gScore[next] = stepCost;
        parent[next] = current;
        open.push(next, stepCost + (heuristic ? heuristic(next) : 0));
      }
    }

    const path = [];
    if (settled[goalIndex]) {
      for (let node = goalIndex; node !== -1; node = parent[node]) {
        path.push(node);
        if (node === startIndex) break;
      }
      path.reverse();
    }

    return { kind: "grid", explored, path, length: path.length > 0 ? path.length - 1 : 0 };
  }

  /* --- RRT ------------------------------------------------------------- */

  const RRT = {
    step: 1.25, // growth per sample, in cells
    goalBias: 0.07, // share of samples aimed straight at the goal
    maxNodes: 2500,
  };

  // True when the grid cell is outside the map, a wall, or C-space obstacle.
  function cellBlocked(col, row) {
    return !inBounds(col, row) || grid[row][col] === CELL.WALL || inflated[row * COLS + col] === 1;
  }

  // Amanatides–Woo grid traversal: walks every cell the segment passes
  // through, so a branch cannot jump over a one-cell wall.
  function segmentBlocked(ax, ay, bx, by) {
    let col = Math.floor(ax);
    let row = Math.floor(ay);
    const endCol = Math.floor(bx);
    const endRow = Math.floor(by);
    if (cellBlocked(col, row) || cellBlocked(endCol, endRow)) return true;

    const dx = bx - ax;
    const dy = by - ay;
    const stepCol = dx > 0 ? 1 : dx < 0 ? -1 : 0;
    const stepRow = dy > 0 ? 1 : dy < 0 ? -1 : 0;
    const deltaX = dx !== 0 ? Math.abs(1 / dx) : Infinity;
    const deltaY = dy !== 0 ? Math.abs(1 / dy) : Infinity;
    let maxX =
      stepCol === 0 ? Infinity : (stepCol > 0 ? col + 1 - ax : ax - col) / Math.abs(dx);
    let maxY =
      stepRow === 0 ? Infinity : (stepRow > 0 ? row + 1 - ay : ay - row) / Math.abs(dy);

    for (let guard = 0; guard <= COLS + ROWS; guard++) {
      if (col === endCol && row === endRow) return false;
      if (maxX < maxY) {
        col += stepCol;
        maxX += deltaX;
      } else {
        row += stepRow;
        maxY += deltaY;
      }
      if (cellBlocked(col, row)) return true;
    }
    return false;
  }

  function searchRRT() {
    const startNode = { x: start.col + 0.5, y: start.row + 0.5, parent: -1 };
    const nodes = [startNode];
    const links = [];
    const goalX = goal.col + 0.5;
    const goalY = goal.row + 0.5;
    let goalNode = -1;

    for (let iteration = 0; iteration < RRT.maxNodes && goalNode < 0; iteration++) {
      const aimingAtGoal = Math.random() < RRT.goalBias;
      const sampleX = aimingAtGoal ? goalX : Math.random() * COLS;
      const sampleY = aimingAtGoal ? goalY : Math.random() * ROWS;

      let nearest = 0;
      let nearestDistance = Infinity;
      for (let n = 0; n < nodes.length; n++) {
        const dx = nodes[n].x - sampleX;
        const dy = nodes[n].y - sampleY;
        const distance = dx * dx + dy * dy;
        if (distance < nearestDistance) {
          nearestDistance = distance;
          nearest = n;
        }
      }

      const distance = Math.sqrt(nearestDistance);
      if (distance < 1e-6) continue;

      const length = Math.min(RRT.step, distance);
      const nextX = nodes[nearest].x + ((sampleX - nodes[nearest].x) / distance) * length;
      const nextY = nodes[nearest].y + ((sampleY - nodes[nearest].y) / distance) * length;
      if (segmentBlocked(nodes[nearest].x, nodes[nearest].y, nextX, nextY)) continue;

      nodes.push({ x: nextX, y: nextY, parent: nearest });
      const index = nodes.length - 1;
      links.push({ from: nearest, to: index });

      if (
        Math.hypot(nextX - goalX, nextY - goalY) <= RRT.step &&
        !segmentBlocked(nextX, nextY, goalX, goalY)
      ) {
        nodes.push({ x: goalX, y: goalY, parent: index });
        links.push({ from: index, to: nodes.length - 1 });
        goalNode = nodes.length - 1;
      }
    }

    const path = [];
    if (goalNode >= 0) {
      for (let n = goalNode; n !== -1; n = nodes[n].parent) path.push({ x: nodes[n].x, y: nodes[n].y });
      path.reverse();
    }

    let length = 0;
    for (let i = 1; i < path.length; i++) {
      length += Math.hypot(path[i].x - path[i - 1].x, path[i].y - path[i - 1].y);
    }

    const segments = links.map((link) => ({
      ax: nodes[link.from].x,
      ay: nodes[link.from].y,
      bx: nodes[link.to].x,
      by: nodes[link.to].y,
    }));

    return { kind: "tree", nodes, segments, path, length };
  }

  function search(algorithm) {
    return algorithm === "rrt" ? searchRRT() : searchGrid(algorithm);
  }

  /* ------------------------------------------------------------------ *
   * Stats + animation
   * ------------------------------------------------------------------ */

  const reduceMotion = Boolean(
    typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  );

  let animationFrame = 0;

  // Slider 1 → 45 ms per revealed unit, slider 100 → 0.45 ms.
  function stepDelay() {
    const speed = Number(speedSlider.value) || 1;
    return 45 / speed;
  }

  function updateSpeedReadout() {
    const delay = stepDelay();
    speedReadout.textContent = `${delay >= 10 ? delay.toFixed(0) : delay.toFixed(1)} ms/cell`;
  }

  function selectedAlgorithmLabel() {
    return ALGORITHM_LABELS[algorithmSelect.value] || "—";
  }

  function setStatus(text, state) {
    statStatus.textContent = text;
    statStatus.dataset.state = state;
  }

  /* ------------------------------------------------------------------ *
   * Run history — one compact row per completed run, so repeated runs on the
   * same map can be compared side by side. Cleared runs never reappear.
   * ------------------------------------------------------------------ */

  const runHistory = [];

  function updateHistoryMeta() {
    const count = runHistory.length;
    historyCount.textContent = `${count} ${count === 1 ? "run" : "runs"}`;
    historyEmpty.hidden = count > 0;
  }

  function recordRun(summary) {
    runHistory.push(summary);

    const row = document.createElement("tr");
    if (!summary.found) row.classList.add("is-miss");
    for (const value of [
      summary.algorithm,
      summary.radius,
      summary.nodes,
      summary.path,
      summary.time,
    ]) {
      const cell = document.createElement("td");
      cell.textContent = value;
      row.appendChild(cell);
    }

    historyBody.appendChild(row);
    updateHistoryMeta();
    historyScroll.scrollTop = historyScroll.scrollHeight;
  }

  function clearHistory() {
    if (runHistory.length === 0) {
      showToast("Run history is already empty.");
      return;
    }
    const cleared = runHistory.length;
    runHistory.length = 0;
    historyBody.replaceChildren();
    updateHistoryMeta();
    showToast(`Cleared ${cleared} run${cleared === 1 ? "" : "s"} from history.`);
  }

  function cancelAnimation() {
    if (animationFrame) cancelAnimationFrame(animationFrame);
    animationFrame = 0;
  }

  // Wipes the overlay + stats without touching a single wall or mud cell.
  function resetSearch() {
    cancelAnimation();
    view.explored.fill(0);
    view.path.fill(0);
    view.treeEdges = [];
    view.treePath = [];
    view.treeCount = 0;
    view.treePathCount = 0;
    statNodes.textContent = "0";
    statPath.textContent = "—";
    statPathUnit.textContent = "steps";
    statTime.textContent = "0.000";
    setStatus("Idle", "idle");
    requestRender();
  }

  function animateSearch(result, summary) {
    cancelAnimation();
    view.explored.fill(0);
    view.path.fill(0);
    view.treeEdges = result.kind === "tree" ? result.segments : [];
    view.treePath = result.kind === "tree" ? result.path : [];
    view.treeCount = 0;
    view.treePathCount = 0;

    const isTree = result.kind === "tree";
    const exploredOrder = isTree ? result.segments : result.explored;
    const pathOrder = result.path;
    const primaryTotal = exploredOrder.length;
    const pathTotal = pathOrder.length;

    const exploredDelay = reduceMotion ? 0 : stepDelay();
    const pathDelay = reduceMotion ? 0 : Math.max(1.2, exploredDelay * 0.6);

    let primaryIndex = 0;
    let pathIndex = 0;
    let budget = 0;
    let lastFrame = performance.now();
    let backtracking = false;

    setStatus(isTree ? "Sampling…" : "Exploring…", "running");

    const frame = (now) => {
      budget += Math.min(250, Math.max(0, now - lastFrame));
      lastFrame = now;

      if (primaryIndex < primaryTotal) {
        const advance =
          exploredDelay <= 0
            ? primaryTotal
            : Math.min(isTree ? 40 : 600, Math.floor(budget / exploredDelay));
        if (advance > 0) {
          const end = Math.min(primaryTotal, primaryIndex + advance);
          if (isTree) {
            view.treeCount = end;
          } else {
            for (let i = primaryIndex; i < end; i++) view.explored[exploredOrder[i]] = 1;
          }
          primaryIndex = end;
          budget = Math.max(0, budget - advance * exploredDelay);
        }
      } else if (pathIndex < pathTotal) {
        if (!backtracking) {
          backtracking = true;
          budget = 0;
          setStatus("Backtracking…", "running");
        }
        const advance =
          pathDelay <= 0 ? pathTotal : Math.min(isTree ? 24 : 80, Math.floor(budget / pathDelay));
        if (advance > 0) {
          const end = Math.min(pathTotal, pathIndex + advance);
          if (isTree) {
            view.treePathCount = end;
          } else {
            for (let i = pathIndex; i < end; i++) view.path[pathOrder[i]] = 1;
          }
          pathIndex = end;
          budget = Math.max(0, budget - advance * pathDelay);
        }
      } else {
        animationFrame = 0;
        if (isTree) {
          view.treeCount = primaryTotal;
          view.treePathCount = pathTotal;
        }
        const found = pathTotal > 0;
        if (summary) recordRun(summary);
        setStatus(found ? "Done" : "No path", found ? "done" : "fail");
        if (!found) {
          showToast(
            isTree
              ? "No path — RRT sampled the map without reaching the goal."
              : "No path — the goal is walled off.",
          );
        }
        requestRender();
        return;
      }

      requestRender();
      animationFrame = requestAnimationFrame(frame);
    };

    animationFrame = requestAnimationFrame(frame);
  }

  function runAlgorithm() {
    cancelAnimation();
    view.explored.fill(0);
    view.path.fill(0);
    view.treeEdges = [];
    view.treePath = [];
    view.treeCount = 0;
    view.treePathCount = 0;

    computeInflation();

    const covered = robotRadius > 0 ? coveredEndpoints() : [];
    if (covered.length > 0) {
      statAlgorithm.textContent = selectedAlgorithmLabel();
      statNodes.textContent = "0";
      statPath.textContent = "—";
      statPathUnit.textContent = "steps";
      statTime.textContent = "0.000";
      setStatus("Blocked", "fail");
      showToast(`Cannot plan: the ${covered.join(" and ")} cell sits inside the C-space obstacle.`);
      return;
    }

    const algorithm = algorithmSelect.value;
    const startedAt = performance.now();
    const result = search(algorithm);
    const elapsed = performance.now() - startedAt;
    const isTree = result.kind === "tree";

    const found = result.path.length > 0;
    const nodeCount = isTree ? result.nodes.length : result.explored.length;
    const pathLabel = found
      ? isTree
        ? `${result.length.toFixed(2)} cells`
        : `${result.length} steps`
      : "—";

    statAlgorithm.textContent = selectedAlgorithmLabel();
    statNodes.textContent = String(nodeCount);
    statPath.textContent = found ? (isTree ? result.length.toFixed(2) : String(result.length)) : "—";
    statPathUnit.textContent = isTree ? "cells" : "steps";
    statTime.textContent = elapsed.toFixed(3);

    animateSearch(result, {
      algorithm: selectedAlgorithmLabel(),
      radius: robotRadius <= 0 ? "off" : formatRadius(),
      nodes: String(nodeCount),
      path: pathLabel,
      time: elapsed.toFixed(3),
      found,
    });
  }

  /* ------------------------------------------------------------------ *
   * Toolbar actions
   * ------------------------------------------------------------------ */

  let toastTimer = 0;

  function showToast(message) {
    toastEl.textContent = message;
    toastEl.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => toastEl.classList.remove("show"), 2600);
  }

  function setBrush(value) {
    brush = value;
    for (const button of brushButtons) {
      const active = Number(button.dataset.brush) === value;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", String(active));
    }
    updateCursor();
  }

  for (const button of brushButtons) {
    button.addEventListener("click", () => setBrush(Number(button.dataset.brush)));
  }

  presetSelect.addEventListener("change", () => {
    const name = presetSelect.value;
    if (!name) return;
    applyPreset(name);
    presetSelect.value = "";
  });

  clearHistoryButton.addEventListener("click", clearHistory);

  clearButton.addEventListener("click", () => {
    const cleared = clearMap();
    computeInflation();
    lastCoverWarning = "";
    updateChips();
    resetSearch();
    if (cleared.walls === 0 && cleared.mud === 0) {
      showToast("The map is already clear.");
    } else {
      showToast(`Cleared ${cleared.walls} walls and ${cleared.mud} mud cells.`);
    }
  });

  runButton.addEventListener("click", () => {
    runAlgorithm();
  });

  algorithmSelect.addEventListener("change", () => {
    resetSearch();
    statAlgorithm.textContent = selectedAlgorithmLabel();
    showToast(`${selectedAlgorithmLabel()} selected — map kept.`);
  });

  speedSlider.addEventListener("input", updateSpeedReadout);

  radiusSlider.addEventListener("input", () => {
    robotRadius = Number(radiusSlider.value) || 0;
    updateRadiusReadout();
    computeInflation();
    warnCoveredEndpoints();
    resetSearch();
  });

  /* ------------------------------------------------------------------ *
   * Boot
   * ------------------------------------------------------------------ */

  updateChips();
  updateHistoryMeta();
  updateSpeedReadout();
  setBrush(CELL.WALL);
  robotRadius = Number(radiusSlider.value) || 0;
  updateRadiusReadout();
  computeInflation();
  statAlgorithm.textContent = selectedAlgorithmLabel();

  if (typeof ResizeObserver === "function") {
    new ResizeObserver(resize).observe(stage);
  } else {
    window.addEventListener("resize", resize);
  }

  resize();

  // Exposed so the next step can run algorithms against the live model:
  //   window.sandbox.grid[row][col] === window.sandbox.CELL.MUD
  window.sandbox = {
    COLS,
    ROWS,
    CELL,
    MUD_COST,
    grid,
    start,
    goal,
    isWall,
    setCell,
    countCells,
    clearMap,
    inflation: inflated,
    isObstacle,
    computeInflation,
    setRobotRadius: (value) => {
      robotRadius = Math.max(0, Math.min(3, Number(value) || 0));
      radiusSlider.value = String(robotRadius);
      updateRadiusReadout();
      computeInflation();
      warnCoveredEndpoints();
      resetSearch();
    },
    getRobotRadius: () => robotRadius,
    applyPreset,
    history: runHistory,
    clearHistory,
    segmentBlocked,
    overlay: view,
    search: (algorithm) => search(algorithm || algorithmSelect.value),
    run: runAlgorithm,
    setBrush,
    redraw: requestRender,
  };
})();
