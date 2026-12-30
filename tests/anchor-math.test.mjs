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

  // Anchor array must be strictly non-decreasing on BOTH axes
  for (let i = 1; i < anchors.length; i++) {
    assert.ok(anchors[i].editorY >= anchors[i - 1].editorY, 'editorY monotonic');
    assert.ok(anchors[i].previewY >= anchors[i - 1].previewY, 'previewY monotonic');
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

test('monotonic clamping prevents backward jumps when CSS margins overlap', () => {
  const anchors = buildMonotonicAnchors({
    getEditorLineMetrics: (line) => ({ line, top: line * 25, height: 25 }),
    previewBlocks: [
      { startLine: 2, endLine: 2, top: 200, height: 40 },
      { startLine: 3, endLine: 3, top: 190, height: 40 }, // simulated overlap
      { startLine: 5, endLine: 5, top: 320, height: 40 },
    ],
    totalLines: 10,
    editorMaxScroll: 500,
    previewMaxScroll: 600,
  });

  let prev = 0;
  for (let y = 0; y <= 500; y += 25) {
    const py = mapEditorToPreviewY(y, anchors);
    assert.ok(py >= prev - 1e-6, `Preview Y jumped backward: ${py} < ${prev} at editorY=${y}`);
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
