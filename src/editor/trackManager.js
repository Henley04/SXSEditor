/**
 * 轨道管理模块
 * 负责 Track、Singer、Fragment 的增删改查
 * Fragment(分片) 包含 midi、f0、vol、L/R 等完整歌唱数据
 *
 * 歌声后端（backend）：
 *   · { type: 'sxs' } —— 内置 SoulX-Singer 推理，缺省值；
 *   · { type: 'plugin', pluginId, kindId, voiceId, params } —— 第三方/自定义插件后端，
 *     由插件契约 v1（src/shared/pluginContract.js）的 trackKind 决定轨道形态。
 * 后端判定统一走本文件的 getSingerBackend() / isPluginTrack()，不要在各处手写
 * `singer.backend?.type === 'plugin'`，否则插件被删除后的兼容策略会散落得到处都是。
 */

import { createDefaultPitchCurve, normalizePitchCurve } from '../shared/pitchCurveState.js';
import { normalizePitchMode } from '../shared/pitchControl.js';

/** 内置后端（缺省）。每次返回新对象，避免调用方共享引用后互相污染。 */
export function createBuiltinBackend() {
  return { type: 'sxs' };
}

/**
 * 规范化一个插件后端。pluginId/kindId 只做类型收敛，不做存在性校验 ——
 * 插件是否还装着要在拿到插件清单后才知道（见 renderer/pluginBackend.js），
 * 工程加载阶段缺插件只做标记，不改写 backend 本身。
 * @param {object} data
 * @returns {{type:'plugin', pluginId:string, kindId:string|null, voiceId:string|null, params:object}}
 */
export function createPluginBackend(data = {}) {
  const input = data || {};
  return {
    type: 'plugin',
    pluginId: typeof input.pluginId === 'string' ? input.pluginId : '',
    kindId: typeof input.kindId === 'string' ? input.kindId : null,
    voiceId: typeof input.voiceId === 'string' ? input.voiceId : null,
    params: input.params && typeof input.params === 'object' && !Array.isArray(input.params)
      ? { ...input.params }
      : {},
  };
}

/**
 * 把一个可能是任意来源（工程文件、IPC、旧数据）的 backend 收敛成合法形状。
 * 非法/缺失一律退回内置后端；type 不是 'plugin' 但确实是对象时原样保留，
 * 这样将来新增后端类型不会被静默降级成 sxs。
 * @param {unknown} backend
 */
export function normalizeBackend(backend) {
  if (!backend || typeof backend !== 'object' || Array.isArray(backend)) return createBuiltinBackend();
  if (backend.type === 'plugin') return createPluginBackend(backend);
  if (typeof backend.type !== 'string' || !backend.type) return createBuiltinBackend();
  return { ...backend };
}

/** 取轨道后端（一定返回对象，调用方无需判空）。 */
export function getSingerBackend(singer) {
  const backend = singer && singer.backend;
  if (backend && typeof backend === 'object') return backend;
  return createBuiltinBackend();
}

/** 是否插件后端。 */
export function isPluginTrack(singer) {
  return getSingerBackend(singer).type === 'plugin';
}

const TRACK_COLORS = [
  '#f87171', '#fb923c', '#fbbf24', '#4ade80',
  '#2dd4bf', '#5b8def', '#a78bfa', '#f472b6',
  '#22d3ee', '#86efac', '#fdba74', '#f97316',
];

let _idCounter = 0;
function generateId() {
  return Date.now().toString(36) + (_idCounter++).toString(36) + Math.random().toString(36).substr(2, 5);
}

function _hashCode(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) - hash) + str.charCodeAt(i);
    hash |= 0;
  }
  return Math.abs(hash);
}

function createEnvelope(defaultValue = 1) {
  return {
    keyframes: [
      { time: 0, value: defaultValue, smoothness: 0 }
    ]
  };
}

function createSinger(data = {}) {
  const id = data.id ?? generateId();
  return {
    id,
    type: data.type ?? 'singer', // 'singer' | 'accompaniment'
    trackName: data.trackName ?? `轨道 ${id}`,
    singerName: data.singerName ?? `歌手 ${id}`,
    avatarPath: data.avatarPath ?? null,
    wavPath: data.wavPath ?? null,
    midiPath: data.midiPath ?? null,
    color: data.color ?? TRACK_COLORS[_hashCode(String(id)) % TRACK_COLORS.length],
    // 轨道开关：静音 / 独奏。判定规则集中在 shared/trackAudibility.js，
    // 这里只负责存取 —— 白名单重建时漏掉这两个字段，工程一存一读就失效。
    mute: data.mute === true,
    solo: data.solo === true,
    singerFilePath: data.singerFilePath ?? null,
    singerFileMissing: data.singerFileMissing ?? false,
    // Accompaniment track fields (only used when type === 'accompaniment')
    audioFilePath: data.audioFilePath ?? null,
    audioFileMissing: data.audioFileMissing ?? false,
    audioFileName: data.audioFileName ?? null,
    audioDuration: data.audioDuration ?? null,
    embeddedAudioData: data.embeddedAudioData ?? null,
    accompanimentStartTime: data.accompanimentStartTime ?? 0,
    accompanimentVolume: data.accompanimentVolume ?? 1,
    audioSampleRate: data.audioSampleRate ?? null,
    numberOfChannels: data.numberOfChannels ?? 1,
    // 'sxs' = 内置 SoulX-Singer 推理（缺省）；'plugin' = 第三方/自定义歌声后端
    backend: normalizeBackend(data.backend),
    // 插件扩展域（轨道级）。白名单重建时必须显式列出，否则 round-trip 一过
    // 就丢 —— 而这个字段的价值恰恰只在"打开再保存"这一趟里体现。
    ext: data.ext ?? undefined,
  };
}

function createPitchCurve() {
  // 新建分片默认开启自动音高曲线（开箱即用）。
  // 加载旧工程走 normalizePitchCurve(raw)（autoDefault=false）—— 旧工程没有
  // auto 字段，归一化后 auto.enabled=false，听感与旧版本逐位一致。
  return createDefaultPitchCurve({ autoDefault: true });
}

function createFragment(data = {}) {
  const id = data.id ?? generateId();
  const envelopes = data.envelopes ?? {
    volume: createEnvelope(1),
    pan: createEnvelope(0),
  };
  return {
    id,
    singerId: data.singerId ?? null,
    startTime: data.startTime ?? 0,
    duration: data.duration ?? 4,
    name: data.name ?? `分片 ${id}`,
    color: data.color ?? TRACK_COLORS[_hashCode(String(data.singerId ?? id)) % TRACK_COLORS.length],
    notes: data.notes ?? [],
    envelopes,
    // pitchCurve 走"合并式归一化"而不是白名单重建：既补齐 auto/bakedSegments 的
    // 默认值，又保留未来新增的未知字段（否则下一版加字段又会重演 F2 的静默丢失）。
    // 有 pitchCurve 字段 = 来自工程/更新（缺 auto 即关闭）；没有 = 新建分片（自动开启）。
    pitchCurve: data.pitchCurve ? normalizePitchCurve(data.pitchCurve) : createPitchCurve(),
    // 音高来源：'auto'（未选择，按内容判定）/ 'manual' / 'score'。
    // 同样是白名单字段 —— 漏登记会让用户的选择在"存盘 → 重新打开"后丢失，
    // 退回 auto，于是"显式 manual 的空曲线"会被判成 score 而变声。
    pitchMode: normalizePitchMode(data.pitchMode),
    // 汉字分组与音色/后处理曲线都是分片的持久化字段：createFragment 是显式
    // 白名单对象，漏登记的字段会在工程 load→addFragment 时被静默丢弃
    // （postprocess 丢失后编辑器回退全默认，首次自动保存还会把默认值写回）。
    kanjiGroups: data.kanjiGroups ?? [],
    postprocess: data.postprocess ?? null,
    // 插件扩展域（分片级）。同 ext 在 singer 上的理由：白名单重建是 F2 那类
    // "存一次就永久丢失"的老坑，新字段必须显式登记。
    ext: data.ext ?? undefined,
  };
}

class TrackManager {
  constructor() {
    this.singers = [];
    this.fragments = [];
    this.activeFragmentId = null;
    this.usedColorIndices = new Set();
    // id -> 对象 的索引。拖拽、播放、渲染等热路径每帧都会按 id 查找，
    // 原先的 Array.find 是 O(n)，这里降为 O(1)。
    // 所有增删都走 addSinger/removeSinger/addFragment/removeFragment/clearAll，
    // 索引可保证与数组同步。
    this._singerIndex = new Map();
    this._fragmentIndex = new Map();
  }

  _getNextColorIndex() {
    for (let i = 0; i < TRACK_COLORS.length; i++) {
      if (!this.usedColorIndices.has(i)) return i;
    }
    return this.singers.length % TRACK_COLORS.length;
  }

  addSinger(data = {}) {
    // ID 唯一性不变量（issue #48）：工程文件或外部调用可能带来重复 ID，
    // 直接 append 会让索引指向后一份，而数组里仍留着多份同 ID 轨道。
    // 遇到冲突时重新生成 ID，保证 singers[] 与 _singerIndex 始终一一对应。
    let singerData = data;
    if (data.id != null && this._singerIndex.has(data.id)) {
      console.warn(`[TrackManager] Duplicate singer id "${data.id}" ignored; assigning a new id`);
      singerData = { ...data, id: undefined };
    }
    const colorIdx = this._getNextColorIndex();
    const singer = createSinger({
      ...singerData,
      color: singerData.color ?? TRACK_COLORS[colorIdx],
    });
    this.singers.push(singer);
    this._singerIndex.set(singer.id, singer);
    this.usedColorIndices.add(colorIdx);
    return singer;
  }

  removeSinger(singerId) {
    if (this.singers.length <= 1) return false;
    let removed = 0;
    // 删除所有同 ID 的数组项，而不是只删第一条。历史上重复加载可能在
    // singers[] 里留下多份同 ID 副本；只删第一条并 delete 索引会留下
    // "可见但无法通过索引访问"的孤儿轨道（issue #48）。
    for (let i = this.singers.length - 1; i >= 0; i--) {
      if (this.singers[i].id === singerId) {
        this.singers.splice(i, 1);
        removed++;
      }
    }
    if (removed === 0) return false;
    // 从数组重建索引，保证索引与数组完全一致（而不是只删除单个 key）。
    this._singerIndex.clear();
    this.singers.forEach(s => this._singerIndex.set(s.id, s));
    this.usedColorIndices.clear();
    this.singers.forEach(s => {
      const ci = TRACK_COLORS.indexOf(s.color);
      if (ci !== -1) this.usedColorIndices.add(ci);
    });
    return true;
  }

  getSinger(singerId) {
    return this._singerIndex.get(singerId) ?? null;
  }

  updateSinger(singerId, data) {
    const singer = this.getSinger(singerId);
    if (!singer) return false;
    Object.assign(singer, data);
    return true;
  }

  getSingers() {
    return this.singers;
  }

  addFragment(data = {}) {
    const singer = this.getSinger(data.singerId);
    const defaultColor = singer ? singer.color : TRACK_COLORS[0];
    // 保留已存在的 color（如从 .sxsproj 加载时），否则使用歌手颜色
    const fragment = createFragment({ ...data, color: data.color ?? defaultColor });
    this.fragments.push(fragment);
    this._fragmentIndex.set(fragment.id, fragment);
    return fragment;
  }

  removeFragment(fragmentId) {
    const idx = this.fragments.findIndex(f => f.id === fragmentId);
    if (idx === -1) return false;
    this.fragments.splice(idx, 1);
    this._fragmentIndex.delete(fragmentId);
    if (this.activeFragmentId === fragmentId) {
      this.activeFragmentId = this.fragments[0]?.id ?? null;
    }
    return true;
  }

  getFragment(fragmentId) {
    return this._fragmentIndex.get(fragmentId) ?? null;
  }

  getActiveFragment() {
    return this._fragmentIndex.get(this.activeFragmentId) ?? null;
  }

  setActiveFragment(fragmentId) {
    if (this._fragmentIndex.has(fragmentId)) {
      this.activeFragmentId = fragmentId;
    }
  }

  updateFragment(fragmentId, data) {
    const fragment = this.getFragment(fragmentId);
    if (!fragment) return false;
    Object.assign(fragment, data);
    return true;
  }

  getFragments() {
    return this.fragments;
  }

  clearAll() {
    this.singers.length = 0;
    this.fragments.length = 0;
    this._singerIndex.clear();
    this._fragmentIndex.clear();
    this.usedColorIndices.clear();
    this.activeFragmentId = null;
  }

  /**
   * 从当前数组重建 id 索引与配色占用表。
   *
   * 正常增删都走 addSinger/removeSinger/addFragment/removeFragment/clearAll，
   * 索引自然同步；只有"外部直接 splice 数组"的场景（MCP 原子回滚）需要显式
   * 调用。少了这一步，数组里明明有旧轨道，`getSinger()` 却因为索引被 clear
   * 过而返回 null —— 界面照常显示歌手，播放/推理却找不到人，听感退回默认音色。
   */
  rebuildIndexes() {
    this._singerIndex.clear();
    this.usedColorIndices.clear();
    for (const singer of this.singers) {
      this._singerIndex.set(singer.id, singer);
      const ci = TRACK_COLORS.indexOf(singer.color);
      if (ci !== -1) this.usedColorIndices.add(ci);
    }
    this._fragmentIndex.clear();
    for (const fragment of this.fragments) {
      this._fragmentIndex.set(fragment.id, fragment);
    }
    if (this.activeFragmentId && !this._fragmentIndex.has(this.activeFragmentId)) {
      this.activeFragmentId = this.fragments[0]?.id ?? null;
    }
  }

  getColors() {
    return TRACK_COLORS;
  }
}

export { TrackManager, TRACK_COLORS, createSinger };
