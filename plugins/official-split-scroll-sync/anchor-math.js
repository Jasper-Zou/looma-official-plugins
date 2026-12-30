/**
 * Piecewise-linear monotonic anchor math for strict source-to-preview scroll alignment.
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
 * Build a strictly non-decreasing control-point table `[{ editorY, previewY }, ...]`
 * pairing every leaf preview block's top and bottom edges with exact CodeMirror 6 line pixel coordinates.
 *
 * Why both top AND bottom edges of every block?
 * When a 1-line image (`![fig](tall.png)`, 26px in left editor) renders as 500px on the right,
 * anchoring both top `(240, 240)` and bottom `(266, 740)` guarantees smooth interpolation across
 * the tall image AND pixel-exact re-alignment at the very next heading/paragraph boundary.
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
  const rawPoints = [{ editorY: 0, previewY: 0 }];

  const safeTotal = Math.max(1, totalLines || 1);
  for (const block of previewBlocks || []) {
    if (!block || !Number.isFinite(block.startLine) || block.startLine < 1) continue;
    const sLine = clamp(Math.round(block.startLine), 1, safeTotal);
    const eLine = clamp(Math.round(block.endLine || sLine), sLine, safeTotal);
    const startMetrics = getEditorLineMetrics(sLine);
    if (!startMetrics) continue;

    const previewTop = Math.max(0, block.top);
    const editorTop = Math.max(0, startMetrics.top);
    rawPoints.push({ editorY: editorTop, previewY: previewTop });

    const blockHeight = Math.max(0, block.height || 0);
    if (blockHeight >= 4) {
      const endMetrics = eLine === sLine ? startMetrics : getEditorLineMetrics(eLine);
      if (endMetrics) {
        const editorBottom = Math.max(editorTop, endMetrics.top + Math.max(1, endMetrics.height));
        const previewBottom = previewTop + blockHeight;
        rawPoints.push({ editorY: editorBottom, previewY: previewBottom });
      }
    }
  }

  rawPoints.sort((a, b) => a.editorY - b.editorY || a.previewY - b.previewY);

  // Enforce strict non-decreasing monotonicity on BOTH axes so minor CSS margin overlaps
  // or nested floats can never cause backward jumps while scrolling.
  const monotonic = [];
  let maxEd = 0;
  let maxPr = 0;
  for (const pt of rawPoints) {
    const ed = Math.max(maxEd, Math.min(safeEditorMax, pt.editorY));
    const pr = Math.max(maxPr, Math.min(safePreviewMax, pt.previewY));
    if (monotonic.length > 0) {
      const prev = monotonic[monotonic.length - 1];
      if (Math.abs(ed - prev.editorY) < 0.25 && Math.abs(pr - prev.previewY) < 0.25) {
        continue;
      }
    }
    monotonic.push({ editorY: ed, previewY: pr });
    maxEd = ed;
    maxPr = pr;
  }

  // Always anchor document tail to (editorMaxScroll, previewMaxScroll) so both ends reach 100%
  if (monotonic.length === 0) {
    monotonic.push({ editorY: 0, previewY: 0 });
  }
  const tail = monotonic[monotonic.length - 1];
  if (
    Math.abs(safeEditorMax - tail.editorY) >= 0.5 ||
    Math.abs(safePreviewMax - tail.previewY) >= 0.5
  ) {
    monotonic.push({
      editorY: Math.max(tail.editorY, safeEditorMax),
      previewY: Math.max(tail.previewY, safePreviewMax),
    });
  }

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
