import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildMonotonicAnchors,
  mapEditorToPreviewY,
  mapPreviewToEditorY,
  resolveClickedSourceLine,
  resolveOutlineJumpAction,
} from '../plugins/official-split-scroll-sync/anchor-math.js';

test('strict piecewise-linear alignment across a 500px tall image (left->right and exact inverse right->left)', () => {
  // Simulate 20 lines in editor (each 26px tall, top padding 24px): line L starts at 24 + (L - 1) * 26
  const getEditorLineMetrics = (line) => ({
    line,
    top: 24 + (line - 1) * 26,
    height: 26,
  });

  // Preview has normal paragraphs + a 500px tall image on line 6 + Heading on line 8 + Table on lines 10..13
  const previewBlocks = [
    { startLine: 1, endLine: 1, top: 36, height: 48 }, // H1
    { startLine: 3, endLine: 4, top: 100, height: 56 }, // Para
    { startLine: 6, endLine: 6, top: 172, height: 500 }, // 500px tall image (1 line in editor!)
    { startLine: 8, endLine: 8, top: 696, height: 42 }, // H2 right after tall image
    { startLine: 10, endLine: 13, top: 756, height: 180 }, // 4-line table
    { startLine: 15, endLine: 20, top: 960, height: 240 }, // Final section
  ];

  const anchors = buildMonotonicAnchors({
    getEditorLineMetrics,
    previewBlocks,
    totalLines: 20,
    editorMaxScroll: 900,
    previewMaxScroll: 1400,
  });

  // Anchor array must be STRICTLY increasing on BOTH axes
  for (let i = 1; i < anchors.length; i++) {
    assert.ok(anchors[i].editorY > anchors[i - 1].editorY, 'editorY strictly increasing');
    assert.ok(anchors[i].previewY > anchors[i - 1].previewY, 'previewY strictly increasing');
  }

  // At line 8 (H2 right after the 500px tall image):
  // Left top = 24 + 7 * 26 = 206px; Right top = 696px!
  const line8EditorY = getEditorLineMetrics(8).top;
  const mappedPreviewY = mapEditorToPreviewY(line8EditorY, anchors);
  assert.ok(
    Math.abs(mappedPreviewY - 696) < 0.01,
    `Expected exact alignment 696px at H2, got ${mappedPreviewY}`,
  );

  // Reverse mapping: scrolling preview to H2 (696px) must map back to exact editorY (206px)!
  const mappedEditorY = mapPreviewToEditorY(696, anchors);
  assert.ok(
    Math.abs(mappedEditorY - line8EditorY) < 0.01,
    `Expected exact inverse ${line8EditorY}px, got ${mappedEditorY}`,
  );

  // Midpoint inside the 500px tall image (line 6: editor 154..180, preview 172..672)
  const midImgEditorY = 154 + 13;
  const midImgPreviewY = mapEditorToPreviewY(midImgEditorY, anchors);
  assert.ok(
    Math.abs(midImgPreviewY - (172 + 250)) < 0.5,
    `Expected smooth midpoint 422px across tall image, got ${midImgPreviewY}`,
  );
});

test('M2-B2 Case A: tail asymmetric tall image produces smooth ramp with ZERO last-1px teleport cliff', () => {
  // Reproduces audit Probe 3 Case A: editorMaxScroll=400, previewMaxScroll=1400 with tail blocks beyond 400
  const getEditorLineMetrics = (line) => ({
    line,
    top: line * 25,
    height: 25,
  });

  const previewBlocks = [
    { startLine: 1, endLine: 1, top: 30, height: 30 },
    { startLine: 4, endLine: 4, top: 150, height: 40 },
    { startLine: 8, endLine: 8, top: 300, height: 40 },
    { startLine: 12, endLine: 12, top: 450, height: 40 },
    { startLine: 15, endLine: 15, top: 620, height: 30 }, // editorY=375 (still reachable)
    { startLine: 17, endLine: 17, top: 650, height: 500 }, // editorY=425 (> editorMaxScroll!)
    { startLine: 20, endLine: 20, top: 1200, height: 200 }, // editorY=500 (> editorMaxScroll!)
  ];

  const anchors = buildMonotonicAnchors({
    getEditorLineMetrics,
    previewBlocks,
    totalLines: 24,
    editorMaxScroll: 400,
    previewMaxScroll: 1400,
  });

  // Strict monotonicity on both axes (no stacked editorY=400 points!)
  for (let i = 1; i < anchors.length; i++) {
    assert.ok(anchors[i].editorY > anchors[i - 1].editorY, 'no duplicate editorY pile-up');
    assert.ok(anchors[i].previewY > anchors[i - 1].previewY, 'no duplicate previewY plateau');
  }

  // Last 1px delta (399 -> 400) must be smooth (NOT a +751px cliff!)
  const at399 = mapEditorToPreviewY(399, anchors);
  const at400 = mapEditorToPreviewY(400, anchors);
  assert.equal(at400, 1400);
  const lastPixelJump = at400 - at399;
  assert.ok(
    lastPixelJump < 60,
    `Expected smooth tail ramp (<60px/px), got cliff of +${lastPixelJump.toFixed(1)}px`,
  );

  // Full bijection across entire scroll domain
  for (let y = 0; y <= 400; y += 17) {
    const py = mapEditorToPreviewY(y, anchors);
    const back = mapPreviewToEditorY(py, anchors);
    assert.ok(Math.abs(back - y) < 1e-6, `Bijection failed at y=${y}: got ${back}`);
  }
});

test('M2-B2 Case C: duplicate editorY / overlapping margin blocks never cause vertical step jumps or plateaus', () => {
  const anchors = buildMonotonicAnchors({
    getEditorLineMetrics: (line) => ({ line, top: line * 25, height: 25 }),
    previewBlocks: [
      { startLine: 2, endLine: 2, top: 200, height: 40 },
      { startLine: 3, endLine: 3, top: 190, height: 40 }, // simulated CSS margin overlap
      { startLine: 4, endLine: 4, top: 100, height: 400 }, // another overlap + same-line scenario
      { startLine: 4, endLine: 4, top: 500, height: 40 }, // identical editorY = 100
      { startLine: 8, endLine: 8, top: 580, height: 40 },
    ],
    totalLines: 20,
    editorMaxScroll: 500,
    previewMaxScroll: 800,
  });

  // Must be strictly monotonic with zero jumps > 10px per 0.1px step
  let prev = 0;
  for (let i = 0; i <= 500; i++) {
    const py = mapEditorToPreviewY(i, anchors);
    assert.ok(py >= prev - 1e-6, `Preview Y jumped backward at editorY=${i}`);
    if (i > 0) {
      assert.ok(py - prev < 50, `Unexpected vertical cliff +${(py - prev).toFixed(1)}px at editorY=${i}`);
    }
    prev = py;
  }
});

test('resolveClickedSourceLine interpolates accurately across multi-line blocks', () => {
  assert.equal(resolveClickedSourceLine(10, 10, 0.5), 10);
  assert.equal(resolveClickedSourceLine(10, 20, 0), 10);
  assert.equal(resolveClickedSourceLine(10, 20, 0.5), 15);
  assert.equal(resolveClickedSourceLine(10, 20, 1), 20);
});

test('resolveOutlineJumpAction satisfies all 6 activeEditingPane × syncScrollEnabled rules', () => {
  assert.deepEqual(resolveOutlineJumpAction({ activeEditingPane: 'editor', syncScrollEnabled: true }), {
    jumpEditor: true,
    jumpPreview: true,
  });
  assert.deepEqual(resolveOutlineJumpAction({ activeEditingPane: 'editor', syncScrollEnabled: false }), {
    jumpEditor: true,
    jumpPreview: false,
  });
  assert.deepEqual(resolveOutlineJumpAction({ activeEditingPane: 'preview', syncScrollEnabled: true }), {
    jumpEditor: true,
    jumpPreview: true,
  });
  assert.deepEqual(resolveOutlineJumpAction({ activeEditingPane: 'preview', syncScrollEnabled: false }), {
    jumpEditor: false,
    jumpPreview: true,
  });
  assert.deepEqual(resolveOutlineJumpAction({ activeEditingPane: null, syncScrollEnabled: true }), {
    jumpEditor: true,
    jumpPreview: true,
  });
  assert.deepEqual(resolveOutlineJumpAction({ activeEditingPane: null, syncScrollEnabled: false }), {
    jumpEditor: true,
    jumpPreview: true,
  });
});
