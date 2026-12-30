import {
  buildMonotonicAnchors,
  mapEditorToPreviewY,
  mapPreviewToEditorY,
  resolveClickedSourceLine,
  resolveOutlineJumpAction,
} from './anchor-math.js';

const SPLIT_SCROLL_BRIDGE_TOKEN = Object.freeze({ id: 'looma.editor.split-scroll' });
const LOCK_DURATION_MS = 140;
const SCROLL_EPSILON_PX = 1;

function isEnglishLocale(ctx) {
  try {
    return String(ctx.i18n.getLocale() || '').toLowerCase().startsWith('en');
  } catch {
    return false;
  }
}

export function activate(ctx) {
  const bridge = ctx.services.tryGet(SPLIT_SCROLL_BRIDGE_TOKEN);
  if (!bridge) {
    ctx.notifications.notify(
      'warning',
      isEnglishLocale(ctx)
        ? 'Split Scroll Sync requires Looma >= 1.1.0 editor scroll bridge.'
        : '分屏精准同步滚动插件需要 Looma >= 1.1.0 编辑器滚动桥接接口。',
    );
    return;
  }

  // RAII: suppress built-in naive percentage scroll sync while this plugin is active;
  // automatically restored if the plugin is disabled or uninstalled.
  ctx.subscriptions.add(bridge.setBuiltinSyncSuppressed(true));

  const getSyncEnabled = () => ctx.config.get('syncScrollEnabled', true) !== false;
  const getClickLocateEnabled = () => ctx.config.get('clickLocateWhenUnsynced', true) !== false;
  const getSmoothLocate = () => ctx.config.get('smoothLocate', true) !== false;
  const getHighlightOnLocate = () => ctx.config.get('highlightOnLocate', true) !== false;
  const getLocateAlign = () => (ctx.config.get('locateAlign', 'center') === 'top' ? 'top' : 'center');

  // Bidirectional anti-oscillation direction lock (prevents A->B scroll from echoing back B->A)
  let lockOwner = null; // 'editor' | 'preview' | 'both' | null
  let lockUntil = 0;

  const acquireLock = (owner, durationMs = LOCK_DURATION_MS) => {
    lockOwner = owner;
    lockUntil = performance.now() + durationMs;
  };

  const isBlockedByLock = (incomingSource) => {
    if (!lockOwner) return false;
    if (performance.now() > lockUntil) {
      lockOwner = null;
      return false;
    }
    return lockOwner === 'both' || lockOwner !== incomingSource;
  };

  const computeCurrentAnchors = () => {
    const snap = bridge.getSnapshot();
    if (!snap || snap.viewMode !== 'split') return null;
    const previewBlocks = bridge.getPreviewBlockAnchors();
    const anchors = buildMonotonicAnchors({
      getEditorLineMetrics: (line) => bridge.getEditorLineMetrics(line),
      previewBlocks,
      totalLines: snap.totalLines,
      editorMaxScroll: snap.editorMaxScroll,
      previewMaxScroll: snap.previewMaxScroll,
    });
    return { snap, anchors };
  };

  const syncPreviewFromEditor = (editorScrollTop, smooth = false) => {
    const data = computeCurrentAnchors();
    if (!data) return;
    const targetY = mapEditorToPreviewY(editorScrollTop, data.anchors);
    if (Math.abs(targetY - data.snap.previewScrollTop) < SCROLL_EPSILON_PX) return;
    acquireLock('editor', smooth ? 360 : LOCK_DURATION_MS);
    bridge.scrollPreviewToY(targetY, smooth);
  };

  const syncEditorFromPreview = (previewScrollTop, smooth = false) => {
    const data = computeCurrentAnchors();
    if (!data) return;
    const targetY = mapPreviewToEditorY(previewScrollTop, data.anchors);
    if (Math.abs(targetY - data.snap.editorScrollTop) < SCROLL_EPSILON_PX) return;
    acquireLock('preview', smooth ? 360 : LOCK_DURATION_MS);
    bridge.scrollEditorToY(targetY, smooth);
  };

  // 1. Bidirectional strict piecewise-linear scroll synchronization
  ctx.subscriptions.add(
    bridge.onEditorScroll(({ scrollTop }) => {
      if (!getSyncEnabled()) return;
      if (isBlockedByLock('editor')) return;
      syncPreviewFromEditor(scrollTop, false);
    }),
  );

  ctx.subscriptions.add(
    bridge.onPreviewScroll(({ scrollTop }) => {
      if (!getSyncEnabled()) return;
      if (isBlockedByLock('preview')) return;
      syncEditorFromPreview(scrollTop, false);
    }),
  );

  // 2. Recalibrate alignment automatically when async images finish loading in Split mode
  let recalibrateRaf = 0;
  const scheduleRecalibrate = () => {
    if (!getSyncEnabled() || recalibrateRaf) return;
    recalibrateRaf = window.requestAnimationFrame(() => {
      recalibrateRaf = 0;
      const snap = bridge.getSnapshot();
      if (!snap || snap.viewMode !== 'split' || !getSyncEnabled()) return;
      syncPreviewFromEditor(snap.editorScrollTop, false);
    });
  };
  const onCaptureLoad = (event) => {
    const target = event.target;
    if (
      target &&
      target.tagName === 'IMG' &&
      typeof target.closest === 'function' &&
      target.closest('[data-looma-preview-pane]')
    ) {
      scheduleRecalibrate();
    }
  };
  document.addEventListener('load', onCaptureLoad, true);
  window.addEventListener('resize', scheduleRecalibrate, { passive: true });
  ctx.subscriptions.add({
    dispose() {
      document.removeEventListener('load', onCaptureLoad, true);
      window.removeEventListener('resize', scheduleRecalibrate);
      if (recalibrateRaf) window.cancelAnimationFrame(recalibrateRaf);
    },
  });

  // 3. Independent Click-to-Locate (active ONLY when Sync Scroll is OFF AND Click-Locate is ON)
  ctx.subscriptions.add(
    bridge.onEditorClick(({ line, fraction }) => {
      const snap = bridge.getSnapshot();
      if (!snap || snap.viewMode !== 'split') return;
      if (getSyncEnabled() || !getClickLocateEnabled()) return;
      acquireLock('both', 420);
      bridge.scrollPreviewToLine(line, {
        align: getLocateAlign(),
        smooth: getSmoothLocate(),
        highlight: getHighlightOnLocate(),
        fraction,
      });
    }),
  );

  ctx.subscriptions.add(
    bridge.onPreviewClick(({ line, endLine, fraction }) => {
      const snap = bridge.getSnapshot();
      if (!snap || snap.viewMode !== 'split') return;
      if (getSyncEnabled() || !getClickLocateEnabled()) return;
      const targetLine = resolveClickedSourceLine(line, endLine, fraction);
      acquireLock('both', 420);
      bridge.scrollEditorToLine(targetLine, {
        align: getLocateAlign(),
        smooth: getSmoothLocate(),
        highlight: getHighlightOnLocate(),
        moveCursor: true,
        focus: true,
      });
    }),
  );

  // 4. Outline click routing: ALWAYS jump active editing side (or BOTH if neither side is being edited!)
  ctx.subscriptions.add(
    bridge.onNavigateToLine((ev) => {
      const snap = bridge.getSnapshot();
      if (!snap || snap.viewMode !== 'split' || ev.source !== 'outline') return;

      ev.handled = true;
      const syncOn = getSyncEnabled();
      const align = getLocateAlign();
      const smooth = getSmoothLocate();
      const highlight = getHighlightOnLocate();
      const plan = resolveOutlineJumpAction({
        activeEditingPane: ev.activeEditingPane,
        syncScrollEnabled: syncOn,
      });

      // Lock bidirectional scroll echoing during programmatic Outline navigation
      acquireLock('both', smooth ? 460 : 180);

      if (plan.jumpEditor) {
        bridge.scrollEditorToLine(ev.line, {
          align,
          smooth,
          highlight,
          moveCursor: true,
          focus: ev.activeEditingPane === 'editor',
        });
      }
      if (plan.jumpPreview) {
        bridge.scrollPreviewToLine(ev.line, {
          align,
          smooth,
          highlight,
        });
      }
    }),
  );

  // 5. Commands & Default Keybindings
  const toggleSync = () => {
    const next = !getSyncEnabled();
    ctx.config.set('syncScrollEnabled', next);
    if (next) {
      const snap = bridge.getSnapshot();
      if (snap && snap.viewMode === 'split') {
        syncPreviewFromEditor(snap.editorScrollTop, false);
      }
    }
    const en = isEnglishLocale(ctx);
    ctx.notifications.notify(
      'info',
      next
        ? en
          ? 'Split Sync Scroll: ON (strict line-aligned)'
          : '分屏同步滚动：已开启（双侧内容严格对齐）'
        : en
          ? 'Split Sync Scroll: OFF (independent scrolling)'
          : '分屏同步滚动：已关闭（双侧独立滚动）',
    );
  };

  const toggleClickLocate = () => {
    const next = !getClickLocateEnabled();
    ctx.config.set('clickLocateWhenUnsynced', next);
    const en = isEnglishLocale(ctx);
    ctx.notifications.notify(
      'info',
      next
        ? en
          ? 'Click-to-Locate (when unsynced): ON'
          : '独立模式点击文本跳转：已开启'
        : en
          ? 'Click-to-Locate (when unsynced): OFF'
          : '独立模式点击文本跳转：已关闭',
    );
  };

  ctx.subscriptions.add(
    ctx.commands.register(
      {
        id: 'splitScroll.toggleSync',
        title: '分屏滚动：切换同步滚动开/关',
        category: '视图',
        when: 'hasActiveDoc',
        defaultKeybinding: 'Alt+Shift+S',
      },
      toggleSync,
      ctx.manifest.id,
    ),
  );
  ctx.subscriptions.add(
    ctx.keybindings.registerDefault('splitScroll.toggleSync', 'Alt+Shift+S', {
      when: 'hasActiveDoc',
      pluginId: ctx.manifest.id,
    }),
  );

  ctx.subscriptions.add(
    ctx.commands.register(
      {
        id: 'splitScroll.toggleClickLocate',
        title: '分屏滚动：切换独立模式点击跳转定位',
        category: '视图',
        when: 'hasActiveDoc',
        defaultKeybinding: 'Alt+Shift+L',
      },
      toggleClickLocate,
      ctx.manifest.id,
    ),
  );
  ctx.subscriptions.add(
    ctx.keybindings.registerDefault('splitScroll.toggleClickLocate', 'Alt+Shift+L', {
      when: 'hasActiveDoc',
      pluginId: ctx.manifest.id,
    }),
  );

  ctx.subscriptions.add(
    ctx.commands.register(
      {
        id: 'splitScroll.syncNow',
        title: '分屏滚动：立即对齐当前双侧视野',
        category: '视图',
        when: 'hasActiveDoc',
      },
      () => {
        const snap = bridge.getSnapshot();
        if (!snap || snap.viewMode !== 'split') return;
        syncPreviewFromEditor(snap.editorScrollTop, getSmoothLocate());
      },
      ctx.manifest.id,
    ),
  );

  // 6. Settings Center Section
  ctx.subscriptions.add(
    ctx.settings.registerSection({
      id: 'section.splitScrollSync',
      pluginId: ctx.manifest.id,
      title: '分屏同步滚动与定位',
      order: 24,
      fields: [
        {
          key: 'syncScrollEnabled',
          label: '开启左右分屏同步滚动 (Alt+Shift+S)',
          description: '基于全块级源码行号与分段线性插值，确保图片/表格/折行下双侧严格对应',
          kind: 'boolean',
          defaultValue: true,
        },
        {
          key: 'clickLocateWhenUnsynced',
          label: '取消同步滚动时，点击文本自动跳转另一侧 (Alt+Shift+L)',
          description: '关闭同步滚动后，可自由决定点击任一侧内容时是否自动跳转到另一侧对应位置',
          kind: 'boolean',
          defaultValue: true,
        },
        {
          key: 'locateAlign',
          label: '跳转定位视野对齐方式',
          description: '点击定位或点击大纲时，目标内容滚动到视口居中还是顶部',
          kind: 'select',
          defaultValue: 'center',
          options: [
            { value: 'center', label: '居中对齐（推荐 · 视野舒适）' },
            { value: 'top', label: '顶部对齐' },
          ],
        },
        {
          key: 'smoothLocate',
          label: '定位跳转平滑滚动动画',
          description: '关闭后点击定位与大纲跳转会瞬间定位，无过渡动画',
          kind: 'boolean',
          defaultValue: true,
        },
        {
          key: 'highlightOnLocate',
          label: '定位跳转后柔和闪烁高亮目标块',
          description: '跳转到达目标行或渲染块后短暂脉冲提示位置',
          kind: 'boolean',
          defaultValue: true,
        },
      ],
    }),
  );

  // 7. Status Bar Interactive Pills (visible ONLY in Split View!)
  ctx.subscriptions.add(
    ctx.slots.register({
      id: 'official.split-scroll-sync.statusbar',
      slot: 'statusbar.right',
      pluginId: ctx.manifest.id,
      order: 15,
      render: () => ({
        key: 'official.split-scroll-sync.statusbar',
        __loomaMount(host) {
          const group = document.createElement('div');
          group.className = 'looma-split-sync-group';
          group.setAttribute('data-looma-split-sync-bar', 'true');

          const syncBtn = document.createElement('button');
          syncBtn.type = 'button';
          syncBtn.className = 'looma-split-sync-pill';
          syncBtn.setAttribute('data-looma-split-sync-toggle', 'true');
          syncBtn.addEventListener('click', () => toggleSync());

          const locateBtn = document.createElement('button');
          locateBtn.type = 'button';
          locateBtn.className = 'looma-split-sync-pill';
          locateBtn.setAttribute('data-looma-split-click-locate-toggle', 'true');
          locateBtn.addEventListener('click', () => toggleClickLocate());

          group.appendChild(syncBtn);
          group.appendChild(locateBtn);
          host.appendChild(group);

          const updateUi = () => {
            const doc = ctx.documents.getActiveDocument();
            const isSplit = Boolean(doc && doc.viewMode === 'split');
            group.style.display = isSplit ? 'inline-flex' : 'none';
            if (!isSplit) return;

            const en = isEnglishLocale(ctx);
            const syncOn = getSyncEnabled();
            const locateOn = getClickLocateEnabled();

            syncBtn.className = `looma-split-sync-pill ${syncOn ? 'is-active' : 'is-muted'}`;
            syncBtn.innerHTML = '';
            const dot1 = document.createElement('span');
            dot1.className = 'looma-split-sync-dot';
            syncBtn.appendChild(dot1);
            syncBtn.appendChild(
              document.createTextNode(
                syncOn
                  ? en
                    ? 'Sync Scroll: ON'
                    : '同步滚动: 开'
                  : en
                    ? 'Sync Scroll: OFF'
                    : '同步滚动: 关',
              ),
            );
            syncBtn.title = en
              ? 'Toggle strict bidirectional split scroll sync (Alt+Shift+S)'
              : '切换左右分屏严格同步滚动 (Alt+Shift+S)';

            locateBtn.style.display = syncOn ? 'none' : 'inline-flex';
            locateBtn.className = `looma-split-sync-pill ${locateOn ? 'is-active' : 'is-muted'}`;
            locateBtn.innerHTML = '';
            const dot2 = document.createElement('span');
            dot2.className = 'looma-split-sync-dot';
            locateBtn.appendChild(dot2);
            locateBtn.appendChild(
              document.createTextNode(
                locateOn
                  ? en
                    ? 'Click Locate: ON'
                    : '点击定位: 开'
                  : en
                    ? 'Click Locate: OFF'
                    : '点击定位: 关',
              ),
            );
            locateBtn.title = en
              ? 'Toggle click-to-locate jump when sync scroll is off (Alt+Shift+L)'
              : '独立滚动时，切换点击文本是否自动跳转另一侧 (Alt+Shift+L)';
          };

          updateUi();
          const subs = [
            ctx.documents.onDidChange(updateUi),
            ctx.config.onDidChange(updateUi),
            ctx.i18n.onDidChange(updateUi),
          ];
          return () => {
            for (const s of subs) s.dispose();
          };
        },
      }),
    }),
  );
}
