import '../common.css';
import '../index.css';
import './plugins/pluginPanel.css';

// Import state and DOM references (initializes trackManager, history, and DOM elements)
import './state.js';

// Import all modules to register event handlers and IPC handlers
import './eventHandlers.js';
import { _invalidateContainerRect } from './eventHandlers.js';
import './ipcHandlers.js';
import { registerMcpAutomation } from './mcpAutomation.js';
registerMcpAutomation();

// Import and run initialization
import { updateProjectSettings } from './projectManager.js';
import { refreshAll, renderFragmentTimeline } from './timelineRenderer.js';
import { state, dom, trackManager } from './state.js';
import { installAutoRelayout } from '../shared/autoRelayout.js';
import { installPreviewStatus, refreshPreviewStatus } from '../shared/previewStatus.js';
import { playAll } from './audioPlayback.js';
import { TRANSPORT, setTransport } from './transport.js';
import { initWindowTheme } from '../themes/themeInit.js';
import { hydrateIcons } from '../icons/iconHelper.js';
import { initI18n, applyLocale, getLocale } from '../i18n/index.js';
import { installPluginPlaybackBridge } from './pluginBlockingOverlay.js';
import { installOpenFromOs, consumePendingOpenFile } from './openFromOs.js';
import { installPluginPanelHost } from './plugins/pluginPanelHost.js';
import { installPluginHost } from './plugins/pluginHost.js';
import { installProjectApplyBridge } from './plugins/projectApplyBridge.js';
import { installModelConsent } from './plugins/modelConsent.js';
import { installToolbarPopovers } from './toolbarPopovers.js';
import { installRecentProjectTracking } from './recentProjects.js';
import { installWelcomePage, showWelcome } from './welcomePage.js';
// 底部钢琴卷帘：必须在首次 refreshAll() 之前完成初始化，否则第一帧
// renderFragmentTimeline 末尾的 renderPianoRoll() 会被初始化守卫直接吞掉。
import { initPianoRoll } from './pianoRoll/index.js';

initPianoRoll();
state._ipcCleanups.push(installPreviewStatus(playAll));

// 首屏关键路径之外的工作（图标水合）延后到空闲帧执行，让主窗口更早呈现。
// 首屏的 i18n 文本替换必须先跑，否则用户会先看到英文再闪成中文。
const deferIdle = (fn) => {
  if (typeof requestIdleCallback === 'function') requestIdleCallback(fn, { timeout: 300 });
  else setTimeout(fn, 0);
};

// Locale first, then icons. applyLocale must not erase hydrated SVG children.
// i18n 只在这里初始化一次（ipcHandlers.js 不再重复调用）。
initI18n().then(() => {
  applyLocale();
  refreshPreviewStatus();
  document.documentElement.lang = getLocale();
  // 传输按钮的 title/aria-label 由状态机维护，而 applyLocale 会把它们重置成
  // 静态 data-i18n-title。这里在语言应用后重新派生一次，保证 busy 态下的
  // "取消推理"文案不会被覆盖回"播放"。
  setTransport(TRANSPORT.IDLE);
  deferIdle(() => hydrateIcons(document));
}).catch((err) => {
  console.error('[Renderer] i18n initialization failed:', err);
  // i18n 失败也要让传输控件可用，否则三个按钮永远是 disabled
  setTransport(TRANSPORT.IDLE);
});

// 任何祖先容器滚动都会让缓存的 getBoundingClientRect 失效（捕获阶段监听，
// 覆盖所有滚动容器）。
window.addEventListener('scroll', _invalidateContainerRect, true);

// 内容区尺寸变化自动重排：覆盖停靠式 DevTools 开关（window 'resize' 不触发）、
// 面板折叠、窗口缩放等场景。此前主窗口完全没有 resize 监听，DevTools 关闭后
// canvas 一直按旧尺寸绘制，必须手动操作触发一次渲染才恢复。
installAutoRelayout(
  [dom.fragmentContainer, dom.singerListEl],
  () => {
    // 布局变了 → 缓存的 getBoundingClientRect 失效，否则 hit-test 用旧坐标，
    // 出现「点击位置与预期不符」。
    _invalidateContainerRect();
    renderFragmentTimeline();
  },
);

// Initialize theme before first render so canvas reads correct tokens
initWindowTheme(state._ipcCleanups).then(() => {
  // Initial DOM-to-state synchronization is not a user edit. Marking dirty
  // here made a pristine new project prompt to save immediately on close.
  updateProjectSettings({ markDirty: false });
  refreshAll();
  // 欢迎页与最近工程记录必须先挂上监听：下面 consumePendingOpenFile() 一旦
  // 真的打开了文件，就会广播 PROJECT_APPLIED_EVENT，"记一笔历史"和"欢迎页
  // 不要闪现"都靠它。
  if (state._ipcCleanups) {
    state._ipcCleanups.push(installRecentProjectTracking());
    state._ipcCleanups.push(installWelcomePage());
  }
  // 界面就绪后再接管系统投递的文件：先挂监听（运行中被双击），再取一次
  // （冷启动时文件已经躺在 pending 槽里了，不会走到"有文件"通知）。
  installOpenFromOs();
  // 没投递文件 = 常规启动（双击桌面图标 / 从开始菜单打开）→ 显示欢迎页。
  // 投递的是歌手文件也算"通过文件打开"，同样不显示：用户的意图是打开东西。
  consumePendingOpenFile().then((opened) => {
    if (!opened) showWelcome();
  });
});

// 插件播放侧接线：阻滞播放浮层 + progress / diagnostics 输出通道。
// 浮层 DOM 是懒建的（没有插件阻滞事件时零开销），这里只订阅 IPC。
// 句柄交给 state._ipcCleanups：eventHandlers.js 的 beforeunload 已统一回收，
// 播放结束则由 stopPlayback() 调 clearPluginBlockingOverlay() 兜底。
if (state._ipcCleanups) {
  state._ipcCleanups.push(installPluginPlaybackBridge({
    getTimeDisplay: () => dom.timeDisplay,
  }));
}

// 插件系统 v2：工程读写落地端 + iframe 面板宿主。
// 两者都只挂监听、不主动拉数据 —— 没装插件时零开销（没有 IPC 往返、没有 DOM）。
// 句柄同样交给 state._ipcCleanups，beforeunload 时统一摘除。
if (state._ipcCleanups) {
  state._ipcCleanups.push(installProjectApplyBridge());
  state._ipcCleanups.push(installPluginPanelHost());
  // M2 界面贡献点（工具栏 / 状态栏 / 浮层 / 右键菜单 / 快捷键）。
  // 上下文按需计算：只有当某条贡献声明了 when 时才会被读到，没插件时零成本。
  // 首次调用某模型端点时的确认窗。装在主窗口，因为插件与 MCP 的调用都发生在
  // 这个窗口有焦点的时候；没有焦点时主进程直接按拒绝处理，不抢焦点弹框。
  if (window.electronAPI?.models) {
    state._ipcCleanups.push(installModelConsent(window.electronAPI.models));
  }
  state._ipcCleanups.push(installPluginHost({
    getContext: () => ({
      projectOpen: !!state.currentProjectFilePath,
      hasFragments: trackManager.getFragments().length > 0,
      hasSelection: !!state.selectedFragmentId,
      playing: !!state.isPlaying,
      idle: !state.isPlaying,
    }),
  }));
}

// 顶栏弹出层（拍号 4/4、⋯ 更多操作）。必须在 eventHandlers.js 之后安装：
// 触发按钮的 click 只是开关弹层，真正的动作仍由各自的 id 监听器处理。
{
  const disposePopovers = installToolbarPopovers();
  if (state._ipcCleanups) state._ipcCleanups.push(disposePopovers);
}

// Display app version.
// 版本号的唯一真源是 package.json 的 version（由 git tag 经 scripts/check-version.js
// 守卫对齐，打包时再由 scripts/generate-build-info.js 写进 src/build-info.json），
// 主进程 app:getVersion 直接返回 app.getVersion()（即 package.json version）。
// 取不到时不要写死 'v1.0.0' —— 那是第三套来源，真源一变就永久失真；保留 HTML
// 里的 'v-' 占位即可。
(async () => {
  try {
    const version = await window.electronAPI.getAppVersion();
    if (dom.versionDisplay && version) dom.versionDisplay.textContent = `v${version}`;
  } catch (err) {
    console.warn('[Renderer] Failed to read app version:', err && err.message ? err.message : err);
  }
})();

console.log('SXSEditor renderer started');
