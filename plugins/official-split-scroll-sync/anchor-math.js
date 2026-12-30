/**
 * Piecewise-linear strictly monotonic anchor math for exact source-to-preview scroll alignment.
 * Pure zero-dependency ES module (importable both in browser via `looma-plugin://` and Node tests).
 */

/**
 * Clamp a numeric value to `[min, max]`.
 */
export function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

/**
 * Build a strictly increasing bijective control-point table `[{ editorY, previewY }, ...]`
 * pairing every reachable leaf preview block's top and bottom edges with exact CodeMirror 6 line coordinates.
 *
 * Key invariants (v1.0.1 / M2-B2):
 * 1. Only interior anchors strictly inside `(0, editorMaxScroll) × (0, previewMaxScroll)` are included;
 *    tail blocks inside the final viewport page never pile up on `editorY = editorMaxScroll` (eliminating
 *    any last-1px teleport cliff when one pane is much taller near the end of the document).
 * 2. Both `editorY` and `previewY` are strictly increasing across consecutive interior anchors (no vertical
 *    step discontinuities on identical `editorY` and no flat plateaus on overlapping CSS margins), making
 *    `mapEditorToPreviewY` and `mapPreviewToEditorY` exact continuous mathematical inverses!
 *
 * @param {object} params
 * @param {(line: number) => ({ line: number, top: number, height: number } | null)} params.getEditorLineMetrics
 * @param {ReadonlyArray<{ startLine: number, endLine: number, top: number, height: number }>} params.previewBlocks
 * @param {number} params.totalLines
 * @param {number} params.editorMaxScroll
 * @param {number} params.previewMaxScroll
 * @returns {Array<{ editorY: number, previewY: number }>}
 */
export function buildMonotonicAnchors({
  getEditorLineMetrics,
  previewBlocks,
  totalLines,
  editorMaxScroll,
  previewMaxScroll,
}) {
  const safeEditorMax = Math.max(0, Number.isFinite(editorMaxScroll) ? editorMaxScroll : 0);
  const safePreviewMax = Math.max(0, Number.isFinite(previewMaxScroll) ? previewMaxScroll : 0);

  if (safeEditorMax <= 0.5 && safePreviewMax <= 0.5) {
    return [{ editorY: 0, previewY: 0 }];
  }
  if (safeEditorMax <= 0.5 || safePreviewMax <= 0.5) {
    return [
      { editorY: 0, previewY: 0 },
      { editorY: safeEditorMax, previewY: safePreviewMax },
    ];
  }

  const rawPoints = [];
  const safeTotal = Math.max(1, totalLines || 1);
  const EPS = 0.5;

  for (const block of previewBlocks || []) {
    if (!block || !Number.isFinite(block.startLine) || block.startLine < 1) continue;
    const sLine = clamp(Math.round(block.startLine), 1, safeTotal);
    const eLine = clamp(Math.round(block.endLine || sLine), sLine, safeTotal);
    const startMetrics = getEditorLineMetrics(sLine);
    if (!startMetrics) continue;

    const previewTop = Math.max(0, block.top);
    const editorTop = Math.max(0, startMetrics.top);
    if (
      editorTop > EPS &&
      editorTop < safeEditorMax - EPS &&
      previewTop > EPS &&
      previewTop < safePreviewMax - EPS
    ) {
      rawPoints.push({ editorY: editorTop, previewY: previewTop, isTop: true });
    }

    const blockHeight = Math.max(0, block.height || 0);
    if (blockHeight >= 4) {
      const endMetrics = eLine === sLine ? startMetrics : getEditorLineMetrics(eLine);
      if (endMetrics) {
        const editorBottom = Math.max(editorTop, endMetrics.top + Math.max(1, endMetrics.height));
        const previewBottom = previewTop + blockHeight;
        if (
          editorBottom > EPS &&
          editorBottom < safeEditorMax - EPS &&
          previewBottom > EPS &&
          previewBottom < safePreviewMax - EPS
        ) {
          rawPoints.push({ editorY: editorBottom, previewY: previewBottom, isTop: false });
        }
      }
    }
  }

  // Sort by editorY ascending; on tied editorY prefer block tops over preceding block bottoms
  rawPoints.sort(
    (a, b) => a.editorY - b.editorY || Number(b.isTop) - Number(a.isTop) || a.previewY - b.previewY,
  );

  // Build strictly increasing sequence on BOTH axes (zero vertical cliffs, zero horizontal plateaus)
  const working = [{ editorY: 0, previewY: 0, isTop: true }];
  for (const pt of rawPoints) {
    const prev = working[working.length - 1];
    if (pt.editorY <= prev.editorY + EPS) {
      // Same editorY: if a block top follows a block bottom, prefer the block top while keeping strict monotonicity
      if (pt.isTop && !prev.isTop && working.length >= 2) {
        const prevPrev = working[working.length - 2];
        if (pt.previewY > prevPrev.previewY + EPS && pt.previewY < safePreviewMax - EPS) {
          working[working.length - 1] = pt;
        }
      }
      continue;
    }
    if (pt.previewY <= prev.previewY + EPS) {
      // Overlapping margin / regressive previewY: skip so no horizontal plateau is introduced
      continue;
    }
    working.push(pt);
  }

  const monotonic = working.map(({ editorY, previewY }) => ({ editorY, previewY }));
  monotonic.push({ editorY: safeEditorMax, previewY: safePreviewMax });
  return monotonic;
}

/**
 * Piecewise-linear interpolation along a chosen axis (`fromKey` -> `toKey`) in O(log N).
 */
function interpolateAlongAxis(value, anchors, fromKey, toKey) {
  if (!anchors || anchors.length === 0) return 0;
  const first = anchors[0];
  const last = anchors[anchors.length - 1];
  if (value <= first[fromKey]) return first[toKey];
  if (value >= last[fromKey]) return last[toKey];

  // Binary search for largest index `lo` where anchors[lo][fromKey] <= value (like C++ std::upper_bound - 1)
  let lo = 0;
  let hi = anchors.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (anchors[mid][fromKey] <= value) {
      lo = mid;
    } else {
      hi = mid;
    }
  }

  const a = anchors[lo];
  const b = anchors[hi];
  const span = b[fromKey] - a[fromKey];
  if (span <= 1e-6) return a[toKey];
  const t = clamp((value - a[fromKey]) / span, 0, 1);
  return a[toKey] + t * (b[toKey] - a[toKey]);
}

/**
 * Map left editor `scrollTop` -> strictly aligned right preview `scrollTop`.
 */
export function mapEditorToPreviewY(editorScrollTop, anchors) {
  return interpolateAlongAxis(editorScrollTop, anchors, 'editorY', 'previewY');
}

/**
 * Exact mathematical inverse: map right preview `scrollTop` -> strictly aligned left editor `scrollTop`.
 */
export function mapPreviewToEditorY(previewScrollTop, anchors) {
  return interpolateAlongAxis(previewScrollTop, anchors, 'previewY', 'editorY');
}

/**
 * Resolve exact clicked 1-based source line within a multi-line preview block `[startLine, endLine]`.
 */
export function resolveClickedSourceLine(startLine, endLine, fraction) {
  const s = Math.max(1, Math.round(startLine || 1));
  const e = Math.max(s, Math.round(endLine || s));
  if (e === s) return s;
  const t = clamp(fraction, 0, 1);
  return s + Math.round(t * (e - s));
}

/**
 * Decide which split pane(s) must jump when the user clicks an item in the left sidebar Outline:
 * - Currently editing left (`editor`)  -> ALWAYS jump left; right jumps iff syncScrollEnabled.
 * - Currently editing right (`preview`) -> ALWAYS jump right; left jumps iff syncScrollEnabled.
 * - Neither side actively being edited (`null`) -> ALWAYS jump BOTH sides!
 */
export function resolveOutlineJumpAction({ activeEditingPane, syncScrollEnabled }) {
  if (activeEditingPane === 'editor') {
    return { jumpEditor: true, jumpPreview: Boolean(syncScrollEnabled) };
  }
  if (activeEditingPane === 'preview') {
    return { jumpEditor: Boolean(syncScrollEnabled), jumpPreview: true };
  }
  return { jumpEditor: true, jumpPreview: true };
}
