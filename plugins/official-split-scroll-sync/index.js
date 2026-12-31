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

const ZH_MESSAGES = {
  'cmd.splitScroll.toggleSync': '分屏滚动：切换同步滚动开/关',
  'cmd.splitScroll.toggleClickLocate': '分屏滚动：切换独立模式点击跳转定位',
  'cmd.splitScroll.syncNow': '分屏滚动：立即对齐当前双侧视野',
  'settings.section.section.splitScrollSync': '分屏同步滚动与定位',
  'settings.field.syncScrollEnabled': '开启左右分屏同步滚动 (Alt+Shift+S)',
  'settings.desc.syncScrollEnabled':
    '基于全块级源码行号与分段线性插值，确保图片/表格/折行下双侧严格对应',
  'settings.field.clickLocateWhenUnsynced': '取消同步滚动时，点击文本自动跳转另一侧 (Alt+Shift+L)',
  'settings.desc.clickLocateWhenUnsynced':
    '关闭同步滚动后，可自由决定点击任一侧内容时是否自动跳转到另一侧对应位置',
  'settings.field.locateAlign': '跳转定位视野对齐方式',
  'settings.desc.locateAlign': '点击定位或点击大纲时，目标内容滚动到视口居中还是顶部',
  'settings.option.locateAlign.center': '居中对齐（推荐 · 视野舒适）',
  'settings.option.locateAlign.top': '顶部对齐',
  'settings.field.smoothLocate': '定位跳转平滑滚动动画',
  'settings.desc.smoothLocate': '关闭后点击定位与大纲跳转会瞬间定位，无过渡动画',
  'settings.field.highlightOnLocate': '定位跳转后柔和闪烁高亮目标块',
  'settings.desc.highlightOnLocate': '跳转到达目标行或渲染块后短暂脉冲提示位置',
};

const EN_MESSAGES = {
  'cmd.splitScroll.toggleSync': 'Split Scroll: Toggle Sync Scroll On/Off',
  'cmd.splitScroll.toggleClickLocate': 'Split Scroll: Toggle Click-to-Locate (Unsynced)',
  'cmd.splitScroll.syncNow': 'Split Scroll: Align Both Panes Now',
  'settings.section.section.splitScrollSync': 'Split Scroll Sync & Locate',
  'settings.field.syncScrollEnabled': 'Enable Split Sync Scroll (Alt+Shift+S)',
  'settings.desc.syncScrollEnabled':
    'Piecewise-linear source-line alignment keeps editor and preview strictly synced across images, tables, and wrapped lines',
  'settings.field.clickLocateWhenUnsynced': 'Click-to-Locate Opposite Pane When Unsynced (Alt+Shift+L)',
  'settings.desc.clickLocateWhenUnsynced':
    'When sync scroll is off, choose whether clicking content in either pane automatically jumps the opposite pane',
  'settings.field.locateAlign': 'Jump Alignment Position',
  'settings.desc.locateAlign': 'Align target block to viewport center or top on click-locate and outline jumps',
  'settings.option.locateAlign.center': 'Center (Recommended)',
  'settings.option.locateAlign.top': 'Top',
  'settings.field.smoothLocate': 'Smooth Scroll Animation on Jump',
  'settings.desc.smoothLocate': 'Disable for instant jumping without smooth scroll animation',
  'settings.field.highlightOnLocate': 'Flash Highlight Target Block on Jump',
  'settings.desc.highlightOnLocate': 'Briefly pulse the target line or rendered block after jumping',
};

function isEnglishLocale(ctx) {
  try {
    return String(ctx.i18n.getLocale() || '').toLowerCase().startsWith('en');
  } catch {
    return false;
  }
}

export function activate(ctx) {
  // M2-E1: Register full bilingual messages for commands, settings section, fields, descriptions & options
  if (typeof ctx.i18n?.registerLocale === 'function') {
    ctx.subscriptions.add(
      ctx.i18n.registerLocale(
        { locale: 'zh-CN', displayName: '简体中文', messages: ZH_MESSAGES },
        ctx.manifest.id,
      ),
    );
    ctx.subscriptions.add(
      ctx.i18n.registerLocale(
        { locale: 'en-US', displayName: 'English', messages: EN_MESSAGES },
        ctx.manifest.id,
      ),
    );
  }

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

  // M2-B3: Dynamically track SplitScrollBridgeToken so reloading `builtin.editor-cm6` rebinds cleanly!
  let activeBridge = null;
  let bridgeSubs = [];

  // M2-E1: rAF scroll batching avoids redundant DOM layout thrashing on high-refresh scroll wheels
  let pendingScrollRaf = 0;
  let pendingScrollDir = null;
  let pendingScrollTop = 0;

  const cancelPendingScroll = () => {
    if (pendingScrollRaf) {
      window.cancelAnimationFrame(pendingScrollRaf);
      pendingScrollRaf = 0;
    }
    pendingScrollDir = null;
  };

  const computeCurrentAnchors = (bridge) => {
    if (!bridge) return null;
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
    const bridge = activeBridge;
    const data = computeCurrentAnchors(bridge);
    if (!data || !bridge) return;
    const targetY = mapEditorToPreviewY(editorScrollTop, data.anchors);
    if (Math.abs(targetY - data.snap.previewScrollTop) < SCROLL_EPSILON_PX) return;
    acquireLock('editor', smooth ? 360 : LOCK_DURATION_MS);
    bridge.scrollPreviewToY(targetY, smooth);
  };

  const syncEditorFromPreview = (previewScrollTop, smooth = false) => {
    const bridge = activeBridge;
    const data = computeCurrentAnchors(bridge);
    if (!data || !bridge) return;
    const targetY = mapPreviewToEditorY(previewScrollTop, data.anchors);
    if (Math.abs(targetY - data.snap.editorScrollTop) < SCROLL_EPSILON_PX) return;
    acquireLock('preview', smooth ? 360 : LOCK_DURATION_MS);
    bridge.scrollEditorToY(targetY, smooth);
  };

  const scheduleScrollSync = (dir, scrollTop) => {
    pendingScrollDir = dir;
    pendingScrollTop = scrollTop;
    if (pendingScrollRaf) return;
    pendingScrollRaf = window.requestAnimationFrame(() => {
      pendingScrollRaf = 0;
      const d = pendingScrollDir;
      const top = pendingScrollTop;
      pendingScrollDir = null;
      if (!d || !getSyncEnabled()) return;
      if (d === 'editor') {
        if (!isBlockedByLock('editor')) syncPreviewFromEditor(top, false);
      } else {
        if (!isBlockedByLock('preview')) syncEditorFromPreview(top, false);
      }
    });
  };

  const disposeBridgeSubs = () => {
    cancelPendingScroll();
    for (let i = bridgeSubs.length - 1; i >= 0; i--) {
      try {
        bridgeSubs[i].dispose();
      } catch {
        // Ignore teardown faults
      }
    }
    bridgeSubs = [];
    activeBridge = null;
  };

  const bindBridge = (bridge) => {
    if (bridge === activeBridge) return;
    disposeBridgeSubs();
    if (!bridge) return;
    activeBridge = bridge;

    // RAII: suppress built-in naive percentage scroll sync while this bridge binding is active
    bridgeSubs.push(bridge.setBuiltinSyncSuppressed(true));

    // 1. Bidirectional strict piecewise-linear scroll synchronization (rAF batched)
    bridgeSubs.push(
      bridge.onEditorScroll(({ scrollTop }) => {
        if (!getSyncEnabled()) return;
        if (isBlockedByLock('editor')) return;
        scheduleScrollSync('editor', scrollTop);
      }),
    );

    bridgeSubs.push(
      bridge.onPreviewScroll(({ scrollTop }) => {
        if (!getSyncEnabled()) return;
        if (isBlockedByLock('preview')) return;
        scheduleScrollSync('preview', scrollTop);
      }),
    );

    // 2. Independent Click-to-Locate (active ONLY when Sync Scroll is OFF AND Click-Locate is ON)
    bridgeSubs.push(
      bridge.onEditorClick(({ line, fraction }) => {
        const snap = bridge.getSnapshot();
        if (!snap || snap.viewMode !== 'split') return;
        if (getSyncEnabled() || !getClickLocateEnabled()) return;
        cancelPendingScroll();
        acquireLock('both', 420);
        bridge.scrollPreviewToLine(line, {
          align: getLocateAlign(),
          smooth: getSmoothLocate(),
          highlight: getHighlightOnLocate(),
          fraction,
        });
      }),
    );

    bridgeSubs.push(
      bridge.onPreviewClick(({ line, endLine, fraction }) => {
        const snap = bridge.getSnapshot();
        if (!snap || snap.viewMode !== 'split') return;
        if (getSyncEnabled() || !getClickLocateEnabled()) return;
        const targetLine = resolveClickedSourceLine(line, endLine, fraction);
        cancelPendingScroll();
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

    // 3. Outline click routing: ALWAYS jump active editing side (or BOTH if neither side is being edited!)
    bridgeSubs.push(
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

        cancelPendingScroll();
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
  };

  bindBridge(ctx.services.tryGet(SPLIT_SCROLL_BRIDGE_TOKEN) ?? null);
  if (!activeBridge) {
    ctx.notifications.notify(
      'warning',
      isEnglishLocale(ctx)
        ? 'Split Scroll Sync is waiting for Looma >= 1.1.0 editor scroll bridge.'
        : '分屏精准同步滚动插件正在等待编辑器滚动桥接接口（需 Looma >= 1.1.0）。',
    );
  }
  ctx.subscriptions.add(
    ctx.services.onDidChange(SPLIT_SCROLL_BRIDGE_TOKEN, (next) => {
      bindBridge(next ?? null);
    }),
  );
  ctx.subscriptions.add({ dispose: disposeBridgeSubs });

  // 4. Recalibrate alignment automatically when async images finish loading in Split mode
  let recalibrateRaf = 0;
  const scheduleRecalibrate = () => {
    if (!getSyncEnabled() || recalibrateRaf) return;
    recalibrateRaf = window.requestAnimationFrame(() => {
      recalibrateRaf = 0;
      const bridge = activeBridge;
      if (!bridge) return;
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

  // 5. Commands & Default Keybindings
  const toggleSync = () => {
    const next = !getSyncEnabled();
    ctx.config.set('syncScrollEnabled', next);
    if (next && activeBridge) {
      const snap = activeBridge.getSnapshot();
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
        title: ZH_MESSAGES['cmd.splitScroll.toggleSync'],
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
        title: ZH_MESSAGES['cmd.splitScroll.toggleClickLocate'],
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
        title: ZH_MESSAGES['cmd.splitScroll.syncNow'],
        category: '视图',
        when: 'hasActiveDoc',
      },
      () => {
        if (!activeBridge) return;
        const snap = activeBridge.getSnapshot();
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
      title: ZH_MESSAGES['settings.section.section.splitScrollSync'],
      order: 24,
      fields: [
        {
          key: 'syncScrollEnabled',
          label: ZH_MESSAGES['settings.field.syncScrollEnabled'],
          description: ZH_MESSAGES['settings.desc.syncScrollEnabled'],
          kind: 'boolean',
          defaultValue: true,
        },
        {
          key: 'clickLocateWhenUnsynced',
          label: ZH_MESSAGES['settings.field.clickLocateWhenUnsynced'],
          description: ZH_MESSAGES['settings.desc.clickLocateWhenUnsynced'],
          kind: 'boolean',
          defaultValue: true,
        },
        {
          key: 'locateAlign',
          label: ZH_MESSAGES['settings.field.locateAlign'],
          description: ZH_MESSAGES['settings.desc.locateAlign'],
          kind: 'select',
          defaultValue: 'center',
          options: [
            { value: 'center', label: ZH_MESSAGES['settings.option.locateAlign.center'] },
            { value: 'top', label: ZH_MESSAGES['settings.option.locateAlign.top'] },
          ],
        },
        {
          key: 'smoothLocate',
          label: ZH_MESSAGES['settings.field.smoothLocate'],
          description: ZH_MESSAGES['settings.desc.smoothLocate'],
          kind: 'boolean',
          defaultValue: true,
        },
        {
          key: 'highlightOnLocate',
          label: ZH_MESSAGES['settings.field.highlightOnLocate'],
          description: ZH_MESSAGES['settings.desc.highlightOnLocate'],
          kind: 'boolean',
          defaultValue: true,
        },
      ],
    }),
  );

  // 7. Status Bar Interactive Pills (visible ONLY in Split View; M2-E1 zero keystroke DOM mutations!)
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
          const dot1 = document.createElement('span');
          dot1.className = 'looma-split-sync-dot';
          const label1 = document.createElement('span');
          syncBtn.appendChild(dot1);
          syncBtn.appendChild(label1);
          syncBtn.addEventListener('mousedown', (e) => e.preventDefault());
          syncBtn.addEventListener('click', () => toggleSync());

          const locateBtn = document.createElement('button');
          locateBtn.type = 'button';
          locateBtn.className = 'looma-split-sync-pill';
          locateBtn.setAttribute('data-looma-split-click-locate-toggle', 'true');
          const dot2 = document.createElement('span');
          dot2.className = 'looma-split-sync-dot';
          const label2 = document.createElement('span');
          locateBtn.appendChild(dot2);
          locateBtn.appendChild(label2);
          locateBtn.addEventListener('mousedown', (e) => e.preventDefault());
          locateBtn.addEventListener('click', () => toggleClickLocate());

          group.appendChild(syncBtn);
          group.appendChild(locateBtn);
          host.appendChild(group);

          let lastUiSig = '';
          const updateUi = () => {
            const doc = ctx.documents.getActiveDocument();
            const isSplit = Boolean(doc && doc.viewMode === 'split');
            const en = isEnglishLocale(ctx);
            const syncOn = getSyncEnabled();
            const locateOn = getClickLocateEnabled();
            const sig = isSplit
              ? `1|${en ? 'en' : 'zh'}|${syncOn ? '1' : '0'}|${locateOn ? '1' : '0'}`
              : '0';
            if (sig === lastUiSig) return;
            lastUiSig = sig;

            group.style.display = isSplit ? 'inline-flex' : 'none';
            if (!isSplit) return;

            syncBtn.className = `looma-split-sync-pill ${syncOn ? 'is-active' : 'is-muted'}`;
            label1.textContent = syncOn
              ? en
                ? 'Sync Scroll: ON'
                : '同步滚动: 开'
              : en
                ? 'Sync Scroll: OFF'
                : '同步滚动: 关';
            syncBtn.title = en
              ? 'Toggle strict bidirectional split scroll sync (Alt+Shift+S)'
              : '切换左右分屏严格同步滚动 (Alt+Shift+S)';

            locateBtn.style.display = syncOn ? 'none' : 'inline-flex';
            locateBtn.className = `looma-split-sync-pill ${locateOn ? 'is-active' : 'is-muted'}`;
            label2.textContent = locateOn
              ? en
                ? 'Click Locate: ON'
                : '点击定位: 开'
              : en
                ? 'Click Locate: OFF'
                : '点击定位: 关';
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
