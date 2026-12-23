// src/renderer/pages/LivePage.tsx
// ★ 2026-12-18（修复 p3.php 短时动态 mp4 流：mpegts mp4 模式 + suspend/ended 自动续播）
// ★ 2026-12-19（m3u8 流畅优化 v2：targetOver 秒级同步 + liveSyncMode:'edge' + edgeChaser + 健康源保护 + underrun 强证据降档）
import { useEffect, useRef, useState, useCallback } from 'react';
import Hls from 'hls.js';
import { client } from '../api/client';
import { ipcInvoke } from '../api/ipc';
import type {
  LiveGroup,
  LiveBean,
  LiveEpgEntry,
  EpgChannelRef,
  LiveSubscription,
} from '../../shared/types';
import { splitLine } from '../../engine/live/LiveUtils';
import {
  sharedHlsPlaylistProbe,
  containerHintForUrl,
  isHlsProbeCandidate,
  resolveDirectPlaybackMode,
  type PlaybackMode,
} from '../live/livePlaybackProbe';

// ============================================================================
// ===== TS 诊断日志 =====
// ============================================================================
const TS_DIAG_MAX = 1200;
const tsDiagBuffer: string[] = [];

function tsDiagSafeJson(v: unknown): string {
  try {
    if (v instanceof Error) {
      return JSON.stringify({ name: v.name, message: v.message, stack: v.stack?.split('\n').slice(0, 3) });
    }
    return JSON.stringify(v, (_k, val) => (typeof val === 'function' ? `[Function ${val.name || 'anonymous'}]` : val));
  } catch {
    return String(v);
  }
}

function tsDiag(tag: string, payload?: unknown): void {
  const ts = new Date().toISOString().slice(11, 23);
  const line = payload === undefined
    ? `[TS-DIAG ${ts}] ${tag}`
    : `[TS-DIAG ${ts}] ${tag} ${tsDiagSafeJson(payload)}`;
  tsDiagBuffer.push(line);
  if (tsDiagBuffer.length > TS_DIAG_MAX) tsDiagBuffer.shift();
  // eslint-disable-next-line no-console
  console.log(line);
}

function tsDiagCopyAll(): string {
  const text = tsDiagBuffer.join('\n');
  try { if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).catch(() => undefined); } catch { /* ignore */ }
  return text;
}

function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts.length >= 4) return `${u.origin}/${parts[0]}/***/***/${parts[parts.length - 1]}`;
    return `${u.origin}${u.pathname}`;
  } catch {
    return String(url).replace(/\/live\/[^/]+\/[^/]+\//, '/live/***/***/');
  }
}

function tsFamilyKey(url: string): string | null {
  try {
    const u = new URL(url);
    const m = u.pathname.match(/^(.*\/)\d+\.ts$/i);
    return m ? `${u.origin}${m[1]}#.ts` : null;
  } catch {
    const m = String(url).match(/^(.*\/)\d+\.ts(?:\?|#|$)/i);
    return m ? `${m[1]}#.ts` : null;
  }
}

// 判断是否短时动态 mp4 流（.php 等非标准扩展名，服务端返回 video/mp4 但每次只给一小段）
function isShortDynamicMp4Url(url: string): boolean {
  try {
    const u = new URL(url);
    const p = u.pathname.toLowerCase();
    if (/\.(mp4|m4v|mov|webm|mkv|avi)$/.test(p)) return false;
    if (/\.(m3u8|flv|ts)$/.test(p)) return false;
    return /\.php(\?|$)/.test(p) || p.endsWith('/') || !/\.\w{2,5}$/.test(p);
  } catch {
    return /\.php(?:\?|#|$)/i.test(url);
  }
}

// ============================================================================
// ===== m3u8 参数探测 =====
// ============================================================================
interface M3U8ProbeResult {
  ok: boolean;
  manifestMs: number;
  firstFragMs: number;
  targetDuration: number;
  segDurations: number[];
  segCount: number;
  isLive: boolean;
  hasDiscontinuity: boolean;
  hasMap: boolean;
  hasByteRange: boolean;
  fragHasMedia: boolean;
  codecHint: string;
  reason: string;
  jitterScore: number;      // 分片时长抖动（0-1）
  avgSegDuration: number;   // 平均分片时长
  bandwidthHint: number;    // master playlist 的 BANDWIDTH 最大值（bps）
  throughputBps: number;    // 采样前 3 片的总吞吐估计（bps）
}

function fetchWithTimeout(url: string, ms: number): Promise<Response> {
  const ctrl = new AbortController();
  const t = window.setTimeout(() => ctrl.abort(), ms);
  return fetch(url, { signal: ctrl.signal, mode: 'cors', credentials: 'omit' })
    .finally(() => window.clearTimeout(t));
}

function computeJitterScore(segDurations: number[], targetDuration: number): number {
  if (segDurations.length < 2) return 0;
  const minD = Math.min(...segDurations);
  const maxD = Math.max(...segDurations);
  if (maxD <= 0) return 0;
  const range = (maxD - minD) / maxD;
  return Math.min(1, Math.max(0, range));
}

function parseManifest(text: string) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let targetDuration = 0;
  const segDurations: number[] = [];
  const segUrls: string[] = [];
  let isLive = true, hasDiscontinuity = false, hasMap = false, hasByteRange = false, codecHint = '';
  let pendingDur = -1;
  let bandwidthHint = 0;
  for (const line of lines) {
    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      const v = parseFloat(line.slice('#EXT-X-TARGETDURATION:'.length));
      if (Number.isFinite(v)) targetDuration = v;
    } else if (line.startsWith('#EXTINF:')) {
      const v = parseFloat(line.slice('#EXTINF:'.length));
      pendingDur = Number.isFinite(v) ? v : 0;
    } else if (line.startsWith('#EXT-X-ENDLIST')) isLive = false;
    else if (line.startsWith('#EXT-X-DISCONTINUITY')) hasDiscontinuity = true;
    else if (line.startsWith('#EXT-X-MAP:')) hasMap = true;
    else if (line.startsWith('#EXT-X-BYTERANGE:')) hasByteRange = true;
    else if (line.startsWith('#EXT-X-STREAM-INF:')) {
      if (!codecHint) {
        const m = line.match(/CODECS="([^"]+)"/);
        if (m) codecHint = m[1];
      }
      const bm = line.match(/BANDWIDTH=(\d+)/);
      if (bm) {
        const bw = parseInt(bm[1], 10);
        if (Number.isFinite(bw) && bw > bandwidthHint) bandwidthHint = bw;
      }
    } else if (!line.startsWith('#') && pendingDur >= 0) {
      segDurations.push(pendingDur); segUrls.push(line); pendingDur = -1;
    }
  }
  return { targetDuration, segDurations, segUrls, isLive, hasDiscontinuity, hasMap, hasByteRange, codecHint, bandwidthHint };
}

function looksLikeMedia(buff: ArrayBuffer): boolean {
  const u8 = new Uint8Array(buff.slice(0, 4096));
  let tsCount = 0;
  for (let i = 0; i < u8.length; i++) {
    if (u8[i] === 0x47 && (i + 188 < u8.length ? u8[i + 188] === 0x47 : true)) tsCount++;
  }
  if (tsCount >= 2) return true;
  for (let i = 0; i + 4 <= Math.min(u8.length, 64); i += 4) {
    if (u8[i] === 0x66 && u8[i + 1] === 0x74 && u8[i + 2] === 0x79 && u8[i + 3] === 0x70) return true;
  }
  return false;
}

async function probeM3U8(url: string, timeoutMs = 8000): Promise<M3U8ProbeResult> {
  const base: M3U8ProbeResult = {
    ok: false, manifestMs: 0, firstFragMs: 0, targetDuration: 0, segDurations: [], segCount: 0,
    isLive: true, hasDiscontinuity: false, hasMap: false, hasByteRange: false,
    fragHasMedia: false, codecHint: '', reason: '',
    jitterScore: 0, avgSegDuration: 0, bandwidthHint: 0, throughputBps: 0,
  };
  const t0 = Date.now();
  let text = '';
  try {
    const res = await fetchWithTimeout(url, timeoutMs);
    base.manifestMs = Date.now() - t0;
    if (!res.ok) { base.reason = `manifest http ${res.status}`; return base; }
    text = await res.text();
  } catch (e) { base.reason = `manifest fetch fail: ${(e as Error)?.message || e}`; return base; }
  if (!text.trim().startsWith('#EXTM3U')) { base.reason = 'not m3u8'; return base; }

  const p = parseManifest(text);
  base.targetDuration = p.targetDuration;
  base.segDurations = p.segDurations;
  base.segCount = p.segUrls.length;
  base.isLive = p.isLive;
  base.hasDiscontinuity = p.hasDiscontinuity;
  base.hasMap = p.hasMap;
  base.hasByteRange = p.hasByteRange;
  base.codecHint = p.codecHint;
  base.bandwidthHint = p.bandwidthHint;
  base.avgSegDuration = p.segDurations.length > 0
    ? p.segDurations.reduce((a, b) => a + b, 0) / p.segDurations.length
    : 0;
  base.jitterScore = computeJitterScore(p.segDurations, p.targetDuration);

  const firstSegRel = p.segUrls[0];
  if (!firstSegRel) { base.reason = 'no seg in manifest'; base.ok = true; return base; }

  // 采样前 3 个分片，算可信吞吐
  const segUrlsToSample = p.segUrls.slice(0, 3);
  let totalBytes = 0, totalMs = 0;
  for (const rel of segUrlsToSample) {
    let abs = rel;
    try { abs = new URL(rel, url).toString(); } catch { /* keep */ }
    const t = Date.now();
    try {
      const res = await fetchWithTimeout(abs, timeoutMs);
      if (res.ok) {
        const buf = await res.arrayBuffer();
        totalBytes += buf.byteLength;
        totalMs += Date.now() - t;
      }
    } catch { /* 单分片失败不影响整体 */ }
  }
  base.throughputBps = totalMs > 0 ? Math.round((totalBytes * 8 * 1000) / totalMs) : 0;

  // 首片单独计时（TTFB 近似）
  let firstSegAbs = firstSegRel;
  try { firstSegAbs = new URL(firstSegRel, url).toString(); } catch { /* keep */ }
  const t1 = Date.now();
  try {
    const res = await fetchWithTimeout(firstSegAbs, timeoutMs);
    base.firstFragMs = Date.now() - t1;
    if (res.ok) {
      const buf = await res.arrayBuffer();
      base.fragHasMedia = buf.byteLength > 0 && looksLikeMedia(buf);
      if (!base.fragHasMedia) base.reason = 'first frag has no media';
    } else base.reason = `first frag http ${res.status}`;
  } catch (e) { base.firstFragMs = Date.now() - t1; base.reason = `first frag fetch fail: ${(e as Error)?.message || e}`; }
  base.ok = true;
  return base;
}

// ============================================================================
// ===== 内置 HLS 播放方案（Preset）=====
// ============================================================================
type HlsPresetName =
  | 'fast'
  | 'normal'
  | 'slow-first'
  | 'gap-prone'
  | 'no-media'
  | 'low-latency'
  | 'jitter'
  | 'high-buffer'
  | 'retry-heavy'
  | 'legacy';

interface HlsPreset {
  name: HlsPresetName;
  description: string;
  fragLoadingTimeOut: number;
  fragLoadingMaxRetry: number;
  fragLoadingRetryDelay: number;
  maxBufferHole: number;
  nudgeMaxRetry: number;
  nudgeOffset: number;
  skipBufferHolePadding: number;
  maxBufferLength: number;
  maxMaxBufferLength: number;
  liveSyncDurationCount: number;
  liveMaxLatencyDurationCount: number;
  startPosition: number;
  firstFragTimeoutMs: number;
  fragParsingErrorLimit: number;
  enableLowLatency: boolean;
}

const HLS_PRESETS: Record<HlsPresetName, HlsPreset> = {
  fast: {
    name: 'fast',
    description: '首片快、网络好：超时短、重试少、缓冲小',
    fragLoadingTimeOut: 10000,
    fragLoadingMaxRetry: 4,
    fragLoadingRetryDelay: 800,
    maxBufferHole: 0.4,
    nudgeMaxRetry: 15,
    nudgeOffset: 0.15,
    skipBufferHolePadding: 0.1,
    maxBufferLength: 30,
    maxMaxBufferLength: 45,
    liveSyncDurationCount: 2,
    liveMaxLatencyDurationCount: 4,
    startPosition: -1,
    firstFragTimeoutMs: 12000,
    fragParsingErrorLimit: 6,
    enableLowLatency: false,
  },
  normal: {
    name: 'normal',
    description: '默认均衡参数',
    fragLoadingTimeOut: 15000,
    fragLoadingMaxRetry: 6,
    fragLoadingRetryDelay: 1000,
    maxBufferHole: 0.5,
    nudgeMaxRetry: 20,
    nudgeOffset: 0.2,
    skipBufferHolePadding: 0.15,
    maxBufferLength: 30,
    maxMaxBufferLength: 60,
    liveSyncDurationCount: 2,
    liveMaxLatencyDurationCount: 4,
    startPosition: -1,
    firstFragTimeoutMs: 18000,
    fragParsingErrorLimit: 8,
    enableLowLatency: false,
  },
  'slow-first': {
    name: 'slow-first',
    description: '首片慢：超时长、首片看门狗 25s',
    fragLoadingTimeOut: 20000,
    fragLoadingMaxRetry: 5,
    fragLoadingRetryDelay: 1200,
    maxBufferHole: 0.5,
    nudgeMaxRetry: 20,
    nudgeOffset: 0.2,
    skipBufferHolePadding: 0.15,
    maxBufferLength: 30,
    maxMaxBufferLength: 60,
    liveSyncDurationCount: 2,
    liveMaxLatencyDurationCount: 4,
    startPosition: -1,
    firstFragTimeoutMs: 25000,
    fragParsingErrorLimit: 8,
    enableLowLatency: false,
  },
  'gap-prone': {
    name: 'gap-prone',
    description: '分片时间戳不连续/有洞：更大洞容忍、更激进 nudge',
    fragLoadingTimeOut: 16000,
    fragLoadingMaxRetry: 6,
    fragLoadingRetryDelay: 1000,
    maxBufferHole: 0.8,
    nudgeMaxRetry: 25,
    nudgeOffset: 0.25,
    skipBufferHolePadding: 0.2,
    maxBufferLength: 45,
    maxMaxBufferLength: 70,
    liveSyncDurationCount: 2,
    liveMaxLatencyDurationCount: 4,
    startPosition: -1,
    firstFragTimeoutMs: 20000,
    fragParsingErrorLimit: 6,
    enableLowLatency: false,
  },
  'no-media': {
    name: 'no-media',
    description: '首片无媒体：跳过首片起播、坏片阈值低',
    fragLoadingTimeOut: 12000,
    fragLoadingMaxRetry: 4,
    fragLoadingRetryDelay: 800,
    maxBufferHole: 0.6,
    nudgeMaxRetry: 22,
    nudgeOffset: 0.2,
    skipBufferHolePadding: 0.18,
    maxBufferLength: 30,
    maxMaxBufferLength: 60,
    liveSyncDurationCount: 2,
    liveMaxLatencyDurationCount: 4,
    startPosition: 1,
    firstFragTimeoutMs: 16000,
    fragParsingErrorLimit: 3,
    enableLowLatency: false,
  },
  'low-latency': {
    name: 'low-latency',
    description: '低延迟：紧追直播边、小 buffer',
    fragLoadingTimeOut: 12000,
    fragLoadingMaxRetry: 5,
    fragLoadingRetryDelay: 800,
    maxBufferHole: 0.4,
    nudgeMaxRetry: 18,
    nudgeOffset: 0.15,
    skipBufferHolePadding: 0.1,
    maxBufferLength: 20,
    maxMaxBufferLength: 35,
    liveSyncDurationCount: 1,
    liveMaxLatencyDurationCount: 3,
    startPosition: -1,
    firstFragTimeoutMs: 15000,
    fragParsingErrorLimit: 6,
    enableLowLatency: true,
  },
  jitter: {
    name: 'jitter',
    description: '网络抖动：大 buffer、容忍更大洞、慢 nudge',
    fragLoadingTimeOut: 18000,
    fragLoadingMaxRetry: 7,
    fragLoadingRetryDelay: 1500,
    maxBufferHole: 0.9,
    nudgeMaxRetry: 28,
    nudgeOffset: 0.3,
    skipBufferHolePadding: 0.25,
    maxBufferLength: 45,
    maxMaxBufferLength: 75,
    liveSyncDurationCount: 2,
    liveMaxLatencyDurationCount: 4,
    startPosition: -1,
    firstFragTimeoutMs: 22000,
    fragParsingErrorLimit: 8,
    enableLowLatency: false,
  },
  'high-buffer': {
    name: 'high-buffer',
    description: '高容忍兜底（有限队列）',
    fragLoadingTimeOut: 22000,
    fragLoadingMaxRetry: 8,
    fragLoadingRetryDelay: 1500,
    maxBufferHole: 1.0,
    nudgeMaxRetry: 30,
    nudgeOffset: 0.3,
    skipBufferHolePadding: 0.3,
    maxBufferLength: 50,
    maxMaxBufferLength: 80,
    liveSyncDurationCount: 2,
    liveMaxLatencyDurationCount: 4,
    startPosition: -1,
    firstFragTimeoutMs: 28000,
    fragParsingErrorLimit: 10,
    enableLowLatency: false,
  },
  'retry-heavy': {
    name: 'retry-heavy',
    description: '重试优先但有限（配合 underrun 降档）',
    fragLoadingTimeOut: 25000,
    fragLoadingMaxRetry: 8,
    fragLoadingRetryDelay: 1500,
    maxBufferHole: 0.8,
    nudgeMaxRetry: 28,
    nudgeOffset: 0.3,
    skipBufferHolePadding: 0.25,
    maxBufferLength: 45,
    maxMaxBufferLength: 75,
    liveSyncDurationCount: 2,
    liveMaxLatencyDurationCount: 4,
    startPosition: -1,
    firstFragTimeoutMs: 30000,
    fragParsingErrorLimit: 10,
    enableLowLatency: false,
  },
  legacy: {
    name: 'legacy',
    description: '兼容旧浏览器：关闭 worker',
    fragLoadingTimeOut: 20000,
    fragLoadingMaxRetry: 8,
    fragLoadingRetryDelay: 1500,
    maxBufferHole: 0.6,
    nudgeMaxRetry: 25,
    nudgeOffset: 0.2,
    skipBufferHolePadding: 0.2,
    maxBufferLength: 30,
    maxMaxBufferLength: 60,
    liveSyncDurationCount: 2,
    liveMaxLatencyDurationCount: 4,
    startPosition: -1,
    firstFragTimeoutMs: 20000,
    fragParsingErrorLimit: 8,
    enableLowLatency: false,
  },
};

function probeBasedPreset(probe: M3U8ProbeResult): HlsPresetName {
  const targetDur = probe.targetDuration || 0;
  const avgDur = probe.avgSegDuration || 0;
  // ★ targetOver：targetDuration 明显大于实际分片时长 → 不判 slow，避免误用 slow-first
  const targetOver = targetDur > 0 && avgDur > 0 && targetDur > avgDur * 1.15;
  if (probe.ok && !probe.fragHasMedia) return 'no-media';
  const gapProne = probe.hasDiscontinuity || probe.hasByteRange;
  const jitter = probe.jitterScore > 0.5;
  const slow = !targetOver && (probe.firstFragMs > 6000 || targetDur >= 6);
  const fast = !targetOver && probe.firstFragMs <= 1500 && targetDur <= 4;
  if (gapProne && jitter) return 'jitter';
  if (gapProne) return 'gap-prone';
  if (jitter) return 'jitter';
  if (slow) return 'slow-first';
  if (fast) return 'fast';
  return 'normal';
}

function choosePreset(probe: M3U8ProbeResult, mem?: PresetMemEntry | null): HlsPresetName {
  if (mem && mem.successCount > 0 && mem.consecutiveFails < 2 && !mem.excludedPresets.includes(mem.presetName)) {
    return mem.presetName;
  }
  if (probe.throughputBps > 0 && probe.throughputBps < 500_000) {
    return 'retry-heavy';
  }
  return probeBasedPreset(probe);
}

function generateCandidates(
  probe: M3U8ProbeResult,
  mem: PresetMemEntry | null,
  current?: HlsPresetName | null,
): HlsPresetName[] {
  const out: HlsPresetName[] = [];
  const excluded = new Set<HlsPresetName>(mem?.excludedPresets ?? []);
  if (current) excluded.add(current);
  const push = (name: HlsPresetName) => {
    if (excluded.has(name)) return;
    if (out.includes(name)) return;
    out.push(name);
  };

  if (mem && mem.successCount > 0 && mem.consecutiveFails < 2) push(mem.presetName);
  push(probeBasedPreset(probe));

  if (probe.ok) {
    const td = probe.targetDuration || 0;
    const avg = probe.avgSegDuration || 0;
    const targetOver = td > 0 && avg > 0 && td > avg * 1.15;
    if (probe.throughputBps > 0 && probe.throughputBps < 500_000) push('retry-heavy');
    if (probe.jitterScore > 0.3) push('jitter');
    if (!targetOver && probe.firstFragMs > 5000) push('slow-first');
    if (probe.hasDiscontinuity || probe.hasByteRange) push('gap-prone');
    if (!probe.fragHasMedia) push('no-media');
    if (!targetOver && td >= 6) push('slow-first');
    if (td <= 2) push('low-latency');
    if (probe.manifestMs > 4000) push('retry-heavy');
  }
  if (mem && mem.consecutiveFails >= 3) {
    push('high-buffer');
    push('retry-heavy');
    push('legacy');
    return out;
  }
  push('normal');
  push('fast');
  push('high-buffer');
  push('retry-heavy');
  push('legacy');
  return out;
}

// ============================================================================
// ===== 记忆 =====
// ============================================================================
const PRESET_MEM_KEY = 'winbox-hls-preset-v1';
const PRESET_MEM_MAX = 300;
interface PresetMemEntry {
  presetName: HlsPresetName;
  savedAt: number;
  lastProbe?: M3U8ProbeResult;
  successCount: number;
  failCount: number;
  consecutiveFails: number;
  excludedPresets: HlsPresetName[];
  probeFingerprint?: string;
}
const presetMem = new Map<string, PresetMemEntry>();
let presetMemLoaded = false;

function presetKey(url: string): string {
  try { const u = new URL(url); return `${u.origin}${u.pathname}`; } catch { return url; }
}

function normalizeMemEntry(v: any): PresetMemEntry | null {
  if (!v || typeof v.presetName !== 'string') return null;
  if (!HLS_PRESETS[v.presetName as HlsPresetName]) return null;
  return {
    presetName: v.presetName as HlsPresetName,
    savedAt: typeof v.savedAt === 'number' ? v.savedAt : Date.now(),
    lastProbe: v.lastProbe,
    successCount: typeof v.successCount === 'number' ? v.successCount : 0,
    failCount: typeof v.failCount === 'number' ? v.failCount : 0,
    consecutiveFails: typeof v.consecutiveFails === 'number' ? v.consecutiveFails : 0,
    excludedPresets: Array.isArray(v.excludedPresets)
      ? v.excludedPresets.filter((p: any) => HLS_PRESETS[p as HlsPresetName])
      : [],
    probeFingerprint: typeof v.probeFingerprint === 'string' ? v.probeFingerprint : undefined,
  };
}

function loadPresetMem(): void {
  if (presetMemLoaded) return;
  presetMemLoaded = true;
  try {
    const raw = localStorage.getItem(PRESET_MEM_KEY);
    if (!raw) return;
    const obj = JSON.parse(raw) as Record<string, any>;
    for (const [k, v] of Object.entries(obj)) {
      const norm = normalizeMemEntry(v);
      if (norm) presetMem.set(k, norm);
    }
    tsDiag('m3u8.preset.mem.loaded', { count: presetMem.size });
  } catch (e) { tsDiag('m3u8.preset.mem.load.fail', e); }
}

function savePresetMem(): void {
  try {
    if (presetMem.size > PRESET_MEM_MAX) {
      const arr = [...presetMem.entries()].sort((a, b) => a[1].savedAt - b[1].savedAt);
      const drop = presetMem.size - PRESET_MEM_MAX;
      for (let i = 0; i < drop; i++) presetMem.delete(arr[i][0]);
    }
    const obj: Record<string, PresetMemEntry> = {};
    for (const [k, v] of presetMem.entries()) obj[k] = v;
    localStorage.setItem(PRESET_MEM_KEY, JSON.stringify(obj));
  } catch { /* ignore */ }
}

function getPresetMem(url: string): PresetMemEntry | null { loadPresetMem(); return presetMem.get(presetKey(url)) ?? null; }

function updatePresetProbe(url: string, probe: M3U8ProbeResult): void {
  loadPresetMem();
  const key = presetKey(url);
  const existing = presetMem.get(key);
  if (!existing) return;
  existing.lastProbe = probe;
  existing.probeFingerprint = probeFingerprint(probe);
  presetMem.set(key, existing);
  savePresetMem();
}

function markPresetSuccess(url: string, presetName: HlsPresetName, probe?: M3U8ProbeResult): void {
  loadPresetMem();
  const key = presetKey(url);
  const existing = presetMem.get(key);
  const entry: PresetMemEntry = {
    presetName,
    savedAt: Date.now(),
    lastProbe: probe ?? existing?.lastProbe,
    successCount: (existing?.successCount ?? 0) + 1,
    failCount: existing?.failCount ?? 0,
    consecutiveFails: 0,
    excludedPresets: [],
    probeFingerprint: probe ? probeFingerprint(probe) : existing?.probeFingerprint,
  };
  presetMem.set(key, entry);
  savePresetMem();
  tsDiag('m3u8.preset.markSuccess', { key, presetName, successCount: entry.successCount });
}

function markPresetFailure(url: string, presetName: HlsPresetName): void {
  loadPresetMem();
  const key = presetKey(url);
  const existing = presetMem.get(key);
  const entry: PresetMemEntry = existing ? { ...existing } : {
    presetName,
    savedAt: Date.now(),
    successCount: 0,
    failCount: 0,
    consecutiveFails: 0,
    excludedPresets: [],
  };
  entry.failCount += 1;
  entry.consecutiveFails += 1;
  if (!entry.excludedPresets.includes(presetName)) entry.excludedPresets.push(presetName);
  if (entry.consecutiveFails >= 2) entry.successCount = 0;
  presetMem.set(key, entry);
  savePresetMem();
  tsDiag('m3u8.preset.markFailure', {
    key, presetName,
    failCount: entry.failCount,
    consecutiveFails: entry.consecutiveFails,
    excluded: entry.excludedPresets,
  });
}

function clearPresetExclusion(url: string): void {
  loadPresetMem();
  const key = presetKey(url);
  const existing = presetMem.get(key);
  if (!existing) return;
  existing.excludedPresets = [];
  presetMem.set(key, existing);
  savePresetMem();
  tsDiag('m3u8.preset.clearExclusion', { key });
}

function clearPresetMem(url: string): void { loadPresetMem(); if (presetMem.delete(presetKey(url))) savePresetMem(); }

function probeFingerprint(probe: M3U8ProbeResult): string {
  return JSON.stringify({
    td: Math.round((probe.targetDuration || 0) * 10),
    sc: probe.segCount,
    sd: probe.segDurations.slice(0, 5).map((d) => Math.round(d * 10)),
    hm: probe.hasMap,
    hb: probe.hasByteRange,
    hd: probe.hasDiscontinuity,
    fm: probe.fragHasMedia,
    c: probe.codecHint,
  });
}

// ============================================================================
// ===== HLS 源自适应 Profile =====
// ============================================================================
interface HlsSourceProfile { typicalFirstFragMs: number; samples: number; failCount: number }
const hlsProfiles = new Map<string, HlsSourceProfile>();

function getHlsProfile(url: string): HlsSourceProfile {
  const key = presetKey(url);
  let p = hlsProfiles.get(key);
  if (!p) { p = { typicalFirstFragMs: 0, samples: 0, failCount: 0 }; hlsProfiles.set(key, p); }
  return p;
}
function recordHlsFirstFrag(url: string, ms: number): void {
  if (!Number.isFinite(ms) || ms <= 0) return;
  const p = getHlsProfile(url);
  p.typicalFirstFragMs = p.samples === 0 ? ms : p.typicalFirstFragMs * 0.7 + ms * 0.3;
  p.samples += 1; p.failCount = 0;
  tsDiag('hls.profile.record', { key: presetKey(url), ms: Math.round(ms), typical: Math.round(p.typicalFirstFragMs), samples: p.samples });
}
function recordHlsFailure(url: string): void {
  const p = getHlsProfile(url);
  p.failCount += 1;
  tsDiag('hls.profile.fail', { key: presetKey(url), failCount: p.failCount, typical: Math.round(p.typicalFirstFragMs), samples: p.samples });
}

// ---- 频道选择记忆 ----
const LIVE_MEM_KEY = 'winbox-live-mem';
interface LiveMem { liveIdx?: number; groupName?: string; channelName?: string; lineIdx?: number }
function loadLiveMem(): LiveMem {
  try { return JSON.parse(localStorage.getItem(LIVE_MEM_KEY) || '{}') as LiveMem; } catch { return {}; }
}
function saveLiveMem(m: LiveMem): void {
  try { localStorage.setItem(LIVE_MEM_KEY, JSON.stringify(m)); } catch { /* ignore */ }
}

type EpgStatus = 'idle' | 'loading' | 'ok' | 'empty' | 'error';
interface LiveSubChangedPayload { updated: boolean; updatedIds: string[]; failedIds: string[]; reason: 'startup' | 'manual' | 'crud' }
type MediaKind = 'hls' | 'flv' | 'ts' | 'native' | 'short-mp4' | 'unknown';

class StreamDetector {
  static detectByUrl(url: string): MediaKind {
    const lower = url.toLowerCase();
    if (lower.includes('.m3u8')) return 'hls';
    if (lower.includes('.flv')) return 'flv';
    if (/\.ts(\?|#|$)/.test(lower)) return 'ts';
    if (/\.(mp4|mkv|mov|webm|m4v|avi)(\?|#|$)/.test(lower)) return 'native';
    if (isShortDynamicMp4Url(url)) return 'short-mp4';
    return 'unknown';
  }

  static async detect(url: string): Promise<MediaKind> {
    const byUrl = StreamDetector.detectByUrl(url);
    if (byUrl !== 'unknown') return byUrl;
    try {
      const res = await fetch(url, { method: 'HEAD', mode: 'cors' });
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      tsDiag('detect.HEAD', { url: redactUrl(url), status: res.status, contentType: ct });
      if (ct.includes('mpegurl') || ct.includes('m3u8')) return 'hls';
      if (ct.includes('flv')) return 'flv';
      if (ct.includes('mp2t') || ct.includes('mpegts')) return 'ts';
      if (ct.includes('video/mp4') || ct.includes('audio/mp4')) {
        if (isShortDynamicMp4Url(url)) return 'short-mp4';
        return 'native';
      }
      if (ct.includes('video/') || ct.includes('audio/')) return 'native';
    } catch (e) {
      tsDiag('detect.HEAD.fail', e);
      try {
        const res = await fetch(url, { method: 'GET', mode: 'cors' });
        const text = await res.text();
        tsDiag('detect.GET', { url: redactUrl(url), status: res.status, head: text.slice(0, 120) });
        if (text.trim().startsWith('#EXTM3U')) return 'hls';
        if (text.includes('FLV')) return 'flv';
        return 'hls';
      } catch (e2) { tsDiag('detect.GET.fail', e2); return 'unknown'; }
    }
    return 'hls';
  }
}

interface DetectedSource { kind: MediaKind; mode: PlaybackMode; reason: string }

async function detectPlaybackSource(url: string): Promise<DetectedSource> {
  const hint = containerHintForUrl(url);
  const urlKind = StreamDetector.detectByUrl(url);
  const isProbe = isHlsProbeCandidate(url);
  tsDiag('probe.start', { url: redactUrl(url), urlKind, hint: hint ?? null, isProbeCandidate: isProbe });
  if (hint) {
    const r = { kind: (urlKind === 'unknown' ? 'native' : urlKind) as MediaKind, mode: hint, reason: 'container' };
    tsDiag('probe.decision', r);
    return r;
  }
  if (isProbe) {
    const probe = await sharedHlsPlaylistProbe.probe(url);
    const decision = resolveDirectPlaybackMode({ url, probe });
    const r = { kind: 'hls' as MediaKind, mode: decision.mode, reason: decision.reason ?? '' };
    tsDiag('probe.hlsManifest', { probe, decision, result: r });
    return r;
  }
  if (urlKind !== 'unknown') {
    const r = { kind: urlKind, mode: 'live' as PlaybackMode, reason: urlKind === 'short-mp4' ? 'short-dynamic-mp4' : 'default-live' };
    tsDiag('probe.decision', r);
    return r;
  }
  const kind = await StreamDetector.detect(url);
  const r = { kind, mode: 'live' as PlaybackMode, reason: kind === 'short-mp4' ? 'short-dynamic-mp4' : 'default-live' };
  tsDiag('probe.decision', r);
  return r;
}

// ============================================================================
// ===== LiveEngine =====
// ============================================================================

interface EngineCallbacks {
  onVideoError: (msg: string) => void;
  onModeDetected?: (mode: PlaybackMode, reason: string) => void;
  onBadSegment?: (info: { readyState: number; decodedFrames: number; speed: number }) => void;
}

const FIRST_FRAME_GRACE_SECONDS = 15;
const MIDSTREAM_STUCK_SECONDS = 8;
const HEVC_MIDSTREAM_STUCK_SECONDS = 11;
const RETRY_INTERVAL_MS = 2000;
const SLOW_SPEED_THRESHOLD = 150;
const SLOW_SPEED_DURATION = 8;

const HLS_FIRST_FRAME_GRACE_SECONDS = 60;
const HLS_APPEND_STUCK_SECONDS = 30;
const HLS_NO_METADATA_SECONDS = 45;
const HLS_MIDSTREAM_STUCK_SECONDS = 30;
const HLS_RETRY_INTERVAL_MS = 6000;
const HLS_EDGE_WAIT_SECONDS = 10;
const HLS_NO_FRAG_START_SECONDS = 25;
const HLS_FRAG_PARSE_ERR_WINDOW_MS = 25000;

const FLUENT_WINDOW_MS = 10000;
const FLUENCY_CHECK_INTERVAL_MS = 8000;
const SWITCH_PRESET_MIN_INTERVAL_MS = 8000;
const MAX_PRESET_SWITCHES = 8;
const REPROBE_STUCK_TRIGGER = 15;
const REPROBE_FRAG_ERR_TRIGGER = 4;

// ★ 2026-12-19 v2：underrun 强证据降档
const UNDERRUN_WINDOW_MS = 15_000;         // 从 10s 提到 15s
const UNDERRUN_DOWNGRADE_THRESHOLD = 5;    // 从 3 提到 5
const UNDERRUN_COOLDOWN_MS = 30_000;       // 从 20s 提到 30s

// ★ edgeChaser 参数
const EDGE_CHASER_INTERVAL_MS = 250;
const EDGE_CHASER_AHEAD_THRESHOLD = 0.4;   // 剩余 <0.4s 才推
const EDGE_CHASER_MAX_STEP = 0.3;          // 单次最多推 0.3s

// ★ 短流续播参数
const SHORT_MP4_RETRY_MS = 300;
const SHORT_MP4_NEAR_END_SECONDS = 2.0;
const SHORT_MP4_SUSPEND_GRACE_MS = 800;

class LiveEngine {
  private video: HTMLVideoElement;
  private cb: EngineCallbacks;
  private destroyed = false;

  private hls: any = null;
  private mpegtsPlayer: any = null;

  private retryTimer: number | null = null;
  private lastRetryAt = 0;
  private diagTimer: number | null = null;
  private watchdogTimer: number | null = null;
  private hevcFailTimer: number | null = null;
  private shortRenewTimer: number | null = null;
  private edgeChaserTimer: number | null = null;

  private currentUrl = '';
  private currentFamily = '';
  private currentKind: MediaKind = 'unknown';
  private currentMode: PlaybackMode = 'live';
  private currentPreset: HlsPreset | null = null;
  private detectedHevc = false;

  private detectedByFamily = new Map<string, DetectedSource>();

  private lastWatchdogTime = 0;
  private stuckSeconds = 0;
  private diagTick = 0;
  private firstCanPlaySeen = false;
  private hlsHasPlayedOnce = false;

  private lastDecodedFrames = 0;
  private lastSpeed = 0;
  private lastBufferedEnd = 0;
  private slowSpeedSeconds = 0;
  private badSegmentMarked = false;
  private lastRateLogged = 1;
  private lastBenignDiagAt = 0;
  private fragParsingErrors = 0;
  private fragLoadingStarted = 0;
  private fragLoadedCount = 0;
  private hlsManifestAt = 0;
  private fragLoadingFirstAt = 0;
  private firstFragLoadedRecorded = false;
  private lastGoodFragAt = 0;

  private playStartedAt = 0;
  private stallCountSinceStart = 0;
  private fluencyChecked = false;
  private fluentTimer: number | null = null;

  private presetSwitchCount = 0;
  private lastPresetSwitchAt = 0;
  private reprobeInFlight = false;
  private lastProbeResult: M3U8ProbeResult | null = null;

  // underrun 滑动窗口
  private underrunWindow: number[] = [];
  private underrunDowngradeAt = 0;

  private boundVideoListeners: Array<[string, EventListener]> = [];

  constructor(video: HTMLVideoElement, cb: EngineCallbacks) {
    this.video = video;
    this.cb = cb;
    this.bindVideoEvents();
  }

  async switchTo(url: string): Promise<void> {
    if (this.destroyed || !url) return;
    this.badSegmentMarked = false;
    this.currentUrl = url;
    this.currentFamily = tsFamilyKey(url) ?? url;
    this.teardown();
    tsDiag('player.mount', { url: redactUrl(url) });

    let detected = this.detectedByFamily.get(this.currentFamily);
    if (!detected) {
      detected = await detectPlaybackSource(url);
      if (this.destroyed) return;
      this.detectedByFamily.set(this.currentFamily, detected);
    } else {
      tsDiag('probe.reuse', { family: this.currentFamily, kind: detected.kind, mode: detected.mode });
    }

    this.currentKind = detected.kind;
    this.currentMode = detected.mode;
    this.cb.onModeDetected?.(detected.mode, detected.reason);

    if (detected.kind === 'hls' || detected.kind === 'unknown') {
      this.startHlsWithMemOrDefault(url);
    } else if (detected.kind === 'flv') void this.playMpegts('flv', url, detected.mode);
    else if (detected.kind === 'ts') void this.playMpegts('mpegts', url, detected.mode);
    else if (detected.kind === 'short-mp4') void this.playMpegts('mp4', url, detected.mode);
    else if (detected.kind === 'native') this.playNative(url);
  }

  private startHlsWithMemOrDefault(url: string): void {
    const mem = getPresetMem(url);
    let chosen: HlsPresetName;

    if (mem && mem.successCount > 0 && mem.consecutiveFails < 2 && !mem.excludedPresets.includes(mem.presetName)) {
      chosen = mem.presetName;
      tsDiag('m3u8.preset.mem.hit', { key: presetKey(url), preset: chosen, successCount: mem.successCount });
    } else if (mem && mem.lastProbe) {
      chosen = choosePreset(mem.lastProbe, mem);
      tsDiag('m3u8.preset.mem.probe', { key: presetKey(url), preset: chosen });
    } else {
      chosen = 'normal';
      tsDiag('m3u8.preset.default', { key: presetKey(url), preset: 'normal' });
    }

    this.currentPreset = HLS_PRESETS[chosen];
    this.playHls(url);
    this.spawnProbe(url, false);
  }

  private spawnProbe(url: string, onlyUpdateMem: boolean): void {
    if (this.destroyed || this.reprobeInFlight) return;
    this.reprobeInFlight = true;
    tsDiag('m3u8.probe.spawn', { key: presetKey(url), onlyUpdateMem });
    void (async () => {
      try {
        const probe = await probeM3U8(url);
        if (this.destroyed) return;
        this.lastProbeResult = probe;
        const mem = getPresetMem(url);
        const suggested = choosePreset(probe, mem);
        tsDiag('m3u8.probe.result', {
          key: presetKey(url), ok: probe.ok, reason: probe.reason,
          manifestMs: probe.manifestMs, firstFragMs: probe.firstFragMs,
          targetDuration: probe.targetDuration, segCount: probe.segCount,
          segDurations: probe.segDurations.slice(0, 8),
          fragHasMedia: probe.fragHasMedia,
          hasDiscontinuity: probe.hasDiscontinuity,
          hasByteRange: probe.hasByteRange,
          jitterScore: +probe.jitterScore.toFixed(2),
          avgSegDuration: +probe.avgSegDuration.toFixed(2),
          bandwidthHint: probe.bandwidthHint,
          throughputBps: probe.throughputBps,
          suggestedPreset: suggested, currentPreset: this.currentPreset?.name,
        });
        if (url !== this.currentUrl) return;
        if (mem) { updatePresetProbe(url, probe); }
        if (onlyUpdateMem) return;
        if (mem && mem.successCount > 0 && mem.consecutiveFails < 2 && !mem.excludedPresets.includes(mem.presetName)) {
          tsDiag('m3u8.preset.mem.keep', { key: presetKey(url), preset: mem.presetName });
          return;
        }
        if (suggested !== this.currentPreset?.name && this.fragLoadedCount === 0 && !this.hlsHasPlayedOnce) {
          tsDiag('m3u8.preset.applyProbe', { key: presetKey(url), from: this.currentPreset?.name, to: suggested });
          this.applyPreset(suggested, probe, true);
        }
      } catch (e) { tsDiag('m3u8.probe.throw', e); }
      finally { this.reprobeInFlight = false; }
    })();
  }

  private applyPreset(name: HlsPresetName, probe?: M3U8ProbeResult, silent = false): void {
    const preset = HLS_PRESETS[name];
    if (!preset) return;
    this.currentPreset = preset;
    this.cb.onModeDetected?.(this.currentMode, `hls:${preset.name}`);
    tsDiag('m3u8.preset.apply', { key: presetKey(this.currentUrl), preset: preset.name, silent });
    this.restartCurrent();
  }

  private switchToNextPreset(reason: string): void {
    if (this.destroyed) return;
    const now = Date.now();
    if (now - this.lastPresetSwitchAt < SWITCH_PRESET_MIN_INTERVAL_MS) {
      tsDiag('m3u8.preset.switch.throttled', { key: presetKey(this.currentUrl), sinceLastMs: now - this.lastPresetSwitchAt, reason });
      return;
    }

    const cur = this.currentPreset?.name ?? 'normal';
    markPresetFailure(this.currentUrl, cur);

    if (this.presetSwitchCount >= MAX_PRESET_SWITCHES) {
      const fallback: HlsPresetName = 'high-buffer';
      if (cur === fallback) {
        tsDiag('m3u8.preset.switch.maxed', { key: presetKey(this.currentUrl), count: this.presetSwitchCount, reason });
        return;
      }
      this.presetSwitchCount += 1;
      this.lastPresetSwitchAt = now;
      tsDiag('m3u8.preset.switch.fallback', { key: presetKey(this.currentUrl), from: cur, to: fallback, reason });
      this.currentPreset = HLS_PRESETS[fallback];
      this.cb.onModeDetected?.(this.currentMode, `hls:${fallback}`);
      this.restartCurrent();
      return;
    }

    const mem = getPresetMem(this.currentUrl);
    const probe = this.lastProbeResult ?? mem?.lastProbe;
    let candidates = probe ? generateCandidates(probe, mem, cur) : [];
    if (candidates.length === 0) {
      clearPresetExclusion(this.currentUrl);
      const mem2 = getPresetMem(this.currentUrl);
      candidates = probe ? generateCandidates(probe, mem2, cur) : [];
    }
    const next: HlsPresetName = candidates[0] ?? 'high-buffer';

    this.presetSwitchCount += 1;
    this.lastPresetSwitchAt = now;
    tsDiag('m3u8.preset.switch', {
      key: presetKey(this.currentUrl), from: cur, to: next,
      reason, switchCount: this.presetSwitchCount, candidates,
    });
    this.currentPreset = HLS_PRESETS[next];
    this.cb.onModeDetected?.(this.currentMode, `hls:${next}`);
    this.restartCurrent();

    if (this.presetSwitchCount >= 2) this.spawnProbe(this.currentUrl, true);
  }

  // 判断当前是否在缓冲边缘
  private isAtEdge(): boolean {
    try {
      const b = this.video.buffered;
      if (b.length === 0) return false;
      const end = b.end(b.length - 1);
      return (end - this.video.currentTime) < 1.0;
    } catch { return false; }
  }

  // 判断源是否健康（吞吐高、抖动低、分片够长）
  private isHealthySource(): boolean {
    const probe = this.lastProbeResult;
    if (!probe || !probe.ok) return false;
    const goodThroughput = probe.throughputBps === 0 || probe.throughputBps >= 2_000_000;
    const goodJitter = probe.jitterScore < 0.2;
    const goodSegments = probe.avgSegDuration >= 3;
    return goodThroughput && goodJitter && goodSegments;
  }

  // 流畅度综合评估
  private evaluateFluency(): { fluent: boolean; score: number; reasons: string[] } {
    const reasons: string[] = [];
    let score = 100;

    if (this.stallCountSinceStart > 0) {
      score -= Math.min(60, this.stallCountSinceStart * 25);
      reasons.push(`stalls×${this.stallCountSinceStart}`);
    }
    const v = this.video;
    if (v.readyState < 2) {
      score -= 20;
      reasons.push(`readyState=${v.readyState}`);
    }
    try {
      const b = v.buffered;
      if (b.length) {
        const ahead = b.end(b.length - 1) - v.currentTime;
        if (ahead < 1) { score -= 15; reasons.push(`buffer=${ahead.toFixed(1)}s`); }
      } else {
        score -= 10; reasons.push('emptyBuffer');
      }
    } catch { /* ignore */ }
    if (this.lastDecodedFrames > 0 && this.lastDecodedFrames < 5) {
      score -= 10; reasons.push(`frames=${this.lastDecodedFrames}`);
    }

    return { fluent: score >= 60, score, reasons };
  }

  // underrun 滑动窗口
  private recordUnderrun(source: string): void {
    if (this.destroyed || this.currentKind !== 'hls' || !this.hlsHasPlayedOnce) return;
    if (this.isAtEdge()) {
      tsDiag('hls.underrun.skip', { reason: 'atEdge', source, preset: this.currentPreset?.name });
      return;
    }
    if (this.isHealthySource()) {
      tsDiag('hls.underrun.skip', {
        reason: 'healthySource', source, preset: this.currentPreset?.name,
        throughputBps: this.lastProbeResult?.throughputBps,
        jitterScore: this.lastProbeResult ? +this.lastProbeResult.jitterScore.toFixed(2) : undefined,
      });
      return;
    }
    const now = Date.now();
    if (now - this.underrunDowngradeAt < UNDERRUN_COOLDOWN_MS) return;

    this.underrunWindow.push(now);
    this.underrunWindow = this.underrunWindow.filter((t) => now - t <= UNDERRUN_WINDOW_MS);

    if (this.underrunWindow.length >= UNDERRUN_DOWNGRADE_THRESHOLD) {
      const count = this.underrunWindow.length;
      this.underrunWindow = [];
      this.underrunDowngradeAt = now;
      tsDiag('hls.underrun.window.downgrade', {
        key: presetKey(this.currentUrl), preset: this.currentPreset?.name, count, source,
        windowMs: UNDERRUN_WINDOW_MS, threshold: UNDERRUN_DOWNGRADE_THRESHOLD,
      });
      this.switchToNextPreset(`underrun-window×${count}`);
    }
  }

  private beginFluencyWindow(): void {
    this.clearFluentTimer();
    this.playStartedAt = Date.now();
    this.stallCountSinceStart = 0;
    this.fluencyChecked = false;
    const url = this.currentUrl;
    const presetName = this.currentPreset?.name;

    const check = (round: number) => {
      if (this.destroyed) return;
      if (url !== this.currentUrl) return;
      if (!this.currentPreset || this.currentPreset.name !== presetName) return;
      if (this.video.paused) return;

      const result = this.evaluateFluency();
      tsDiag('m3u8.fluency.check', { key: presetKey(url), preset: presetName, round, ...result });

      if (result.fluent) {
        if (round >= 2 || result.score >= 80) {
          this.fluencyChecked = true;
          markPresetSuccess(url, presetName!, this.lastProbeResult ?? undefined);
          tsDiag('m3u8.fluency.fluent', { key: presetKey(url), preset: presetName, score: result.score });
          return;
        }
        this.fluentTimer = window.setTimeout(() => check(round + 1), FLUENCY_CHECK_INTERVAL_MS);
        return;
      }

      if (round >= 1 || result.score < 40) {
        tsDiag('m3u8.fluency.notFluent', { key: presetKey(url), preset: presetName, ...result });
        markPresetFailure(url, presetName!);
        this.switchToNextPreset(`notFluent:${result.reasons.join(',')}`);
        return;
      }
      this.fluentTimer = window.setTimeout(() => check(round + 1), FLUENCY_CHECK_INTERVAL_MS);
    };

    this.fluentTimer = window.setTimeout(() => check(1), FLUENT_WINDOW_MS);
  }

  private clearFluentTimer(): void {
    if (this.fluentTimer != null) { window.clearTimeout(this.fluentTimer); this.fluentTimer = null; }
  }

  private safePlay() {
    const p = this.video.play();
    if (p && typeof p.catch === 'function') {
      p.catch((e: any) => {
        if (e?.name === 'AbortError') { tsDiag('video.play.abort', { message: e?.message }); return; }
        tsDiag('video.play.reject', e);
      });
    }
  }

  private playNative(url: string) {
    tsDiag('native.play', { url: redactUrl(url) });
    if (this.video.src !== url) { this.video.src = url; try { this.video.load(); } catch { /* ignore */ } }
    this.safePlay();
  }

  private scheduleShortRenew(reason: string): void {
    if (this.destroyed || this.currentKind !== 'short-mp4') return;
    if (this.shortRenewTimer != null) return;
    tsDiag('shortmp4.renew.schedule', { reason, currentTime: +this.video.currentTime.toFixed(2), duration: +this.video.duration.toFixed(2) });
    this.shortRenewTimer = window.setTimeout(() => {
      this.shortRenewTimer = null;
      if (this.destroyed || this.currentKind !== 'short-mp4') return;
      tsDiag('shortmp4.renew.fire', { reason });
      this.restartCurrent();
    }, SHORT_MP4_RETRY_MS);
  }

  // ---------- edgeChaser（★ 2026-12-19 v2）----------
  private startLiveEdgeChaser(): void {
    this.stopLiveEdgeChaser();
    const v = this.video;
    this.edgeChaserTimer = window.setInterval(() => {
      if (this.destroyed || this.currentKind !== 'hls' || this.currentMode !== 'live') return;
      if (v.paused || !this.hlsHasPlayedOnce) return;
      try {
        const b = v.buffered;
        if (!b.length) return;
        const end = b.end(b.length - 1);
        const ahead = end - v.currentTime;
        if (ahead > 0 && ahead < EDGE_CHASER_AHEAD_THRESHOLD) {
          const target = Math.min(end - 0.05, v.currentTime + EDGE_CHASER_MAX_STEP);
          if (target > v.currentTime + 0.02) {
            v.currentTime = target;
            tsDiag('hls.edgeChaser.nudge', {
              ahead: +ahead.toFixed(2), to: +target.toFixed(2), end: +end.toFixed(2),
              preset: this.currentPreset?.name,
            });
          }
        }
      } catch { /* ignore */ }
    }, EDGE_CHASER_INTERVAL_MS);
  }

  private stopLiveEdgeChaser(): void {
    if (this.edgeChaserTimer != null) { window.clearInterval(this.edgeChaserTimer); this.edgeChaserTimer = null; }
  }

  // ---------- HLS（★ 2026-12-19 v2：targetOver 秒级同步 + edge 模式）----------
  private playHls(sourceUrl: string) {
    this.destroyHls();
    if (!Hls.isSupported()) { tsDiag('hls.unsupported'); this.playNative(sourceUrl); return; }
    const preset = this.currentPreset ?? HLS_PRESETS.normal;
    const probe = this.lastProbeResult;

    const targetDur = probe?.targetDuration || 0;
    const avgDur = probe?.avgSegDuration || 0;
    // ★ targetOver：targetDuration 明显大于实际分片时长
    const targetOver = targetDur > 0 && avgDur > 0 && targetDur > avgDur * 1.15;
    const healthy = this.isHealthySource();

    // ★ 秒级同步参数（targetOver 源），否则用 count + cap
    const liveSyncDurationSec = targetOver ? Math.max(1.5, avgDur * 0.5) : undefined;
    const liveMaxLatencySec = targetOver ? Math.max(3, avgDur * 1.2) : undefined;
    const liveSyncCount = targetOver ? undefined : Math.min(preset.liveSyncDurationCount, 2);
    const liveMaxLatencyCount = targetOver ? undefined : Math.min(preset.liveMaxLatencyDurationCount, 4);

    tsDiag('hls.create', {
      sourceUrl: redactUrl(sourceUrl), preset: preset.name, presetDesc: preset.description,
      profile: getHlsProfile(sourceUrl),
      targetDur, avgDur, targetOver, healthy,
      liveSyncDurationSec, liveMaxLatencySec, liveSyncCount, liveMaxLatencyCount,
      liveSyncMode: 'edge',
    });

    const hls = new Hls({
      enableWorker: preset.name !== 'legacy',
      lowLatencyMode: false,
      useNativeHLS: false,
      testBandwidth: false,
      // ★ edge 模式：偏离时直接跳到 liveSyncPosition，不反复试探空洞
      liveSyncMode: 'edge',
      backBufferLength: 30,
      maxBufferLength: preset.maxBufferLength,
      maxMaxBufferLength: preset.maxMaxBufferLength,
      maxBufferSize: 60 * 1000 * 1000,
      maxBufferHole: preset.maxBufferHole,
      nudgeOffset: preset.nudgeOffset,
      nudgeMaxRetry: preset.nudgeMaxRetry,
      skipBufferHolePadding: preset.skipBufferHolePadding,
      detectStallWithCurrentTimeMs: 2500,
      highBufferWatchdogPeriod: 3,
      // ★ 秒级 / 计数级二选一
      ...(liveSyncDurationSec !== undefined
        ? { liveSyncDuration: liveSyncDurationSec, liveMaxLatencyDuration: liveMaxLatencySec }
        : { liveSyncDurationCount: liveSyncCount, liveMaxLatencyDurationCount: liveMaxLatencyCount }),
      liveDurationInfinity: true,
      fragLoadingMaxRetry: preset.fragLoadingMaxRetry,
      fragLoadingRetryDelay: preset.fragLoadingRetryDelay,
      fragLoadingTimeOut: preset.fragLoadingTimeOut,
      manifestLoadingTimeOut: 20000,
      manifestLoadingMaxRetry: 8,
      manifestLoadingRetryDelay: 500,
      levelLoadingTimeOut: 20000,
      appendErrorMaxRetry: 12,
      startPosition: preset.startPosition,
      xhrSetup: (xhr: XMLHttpRequest) => { xhr.withCredentials = false; },
    });
    this.hls = hls;
    hls.loadSource(sourceUrl);
    hls.attachMedia(this.video);

    tsDiag('hls.syncConfig', {
      liveSyncMode: 'edge',
      liveSyncDurationSec, liveMaxLatencySec, liveSyncCount, liveMaxLatencyCount,
      targetOver, healthy, preset: preset.name,
    });

    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      tsDiag('hls.manifestParsed', { preset: preset.name });
      this.hlsManifestAt = Date.now();
      if (this.destroyed) return;
      this.safePlay();
    });

    hls.on(Hls.Events.FRAG_LOADING, () => {
      this.fragLoadingStarted += 1;
      if (this.fragLoadingStarted === 1) {
        this.fragLoadingFirstAt = Date.now();
        tsDiag('hls.fragLoading.first', {
          sinceManifestMs: this.hlsManifestAt ? Date.now() - this.hlsManifestAt : -1,
          sinceRestartMs: this.lastRetryAt ? Date.now() - this.lastRetryAt : -1,
        });
      }
    });

    hls.on(Hls.Events.FRAG_LOADED, () => {
      this.fragLoadedCount += 1;
      this.lastGoodFragAt = Date.now();
      if (this.fragLoadedCount === 1) {
        const sinceFrag = this.fragLoadingFirstAt ? Date.now() - this.fragLoadingFirstAt : 0;
        tsDiag('hls.fragLoaded.first', { sinceFragLoadingMs: sinceFrag });
        if (sinceFrag > 0 && !this.firstFragLoadedRecorded) {
          this.firstFragLoadedRecorded = true;
          recordHlsFirstFrag(this.currentUrl, sinceFrag);
        }
      }
      if (this.fragParsingErrors > 0) {
        tsDiag('hls.fragParsingError.recovered', { totalLoaded: this.fragLoadedCount });
        this.fragParsingErrors = 0;
      }
    });

    hls.on(Hls.Events.ERROR, (_evt: unknown, data: any) => {
      const details = String(data?.details || '');
      if (details === 'fragParsingError') {
        this.fragParsingErrors += 1;
        tsDiag('hls.fragParsingError', { count: this.fragParsingErrors, reason: data?.reason, url: data?.url ? redactUrl(data.url) : undefined });
        if (this.fragParsingErrors >= REPROBE_FRAG_ERR_TRIGGER && !this.reprobeInFlight) {
          this.switchToNextPreset(`fragParsingError×${this.fragParsingErrors}`);
        }
        const anchor = this.lastGoodFragAt || this.fragLoadingFirstAt || Date.now();
        const sinceLastGoodFrag = Date.now() - anchor;
        if (this.fragParsingErrors >= preset.fragParsingErrorLimit && sinceLastGoodFrag > HLS_FRAG_PARSE_ERR_WINDOW_MS && !this.destroyed) {
          tsDiag('hls.source.noMedia.persistent', { count: this.fragParsingErrors, preset: preset.name });
          recordHlsFailure(this.currentUrl);
          this.cb.onVideoError('该线路分片异常，尝试重连…');
          this.switchToNextPreset('noMediaPersistent');
          this.scheduleRetry();
        }
        return;
      }
      const BENIGN = new Set(['bufferStalledError', 'bufferSeekOverHole', 'bufferNudgeOnStall', 'bufferAppendNoProgress']);
      if (!data?.fatal && BENIGN.has(details)) {
        const now = Date.now();
        if (now - this.lastBenignDiagAt > 30000) {
          this.lastBenignDiagAt = now;
          tsDiag('hls.error.benign', { details, reason: data?.reason });
        }
        return;
      }
      tsDiag('hls.error', { fatal: data?.fatal, type: data?.type, details, reason: data?.reason, url: data?.url ? redactUrl(data.url) : undefined });
      if (this.destroyed) return;
      if (!data?.fatal) return;
      if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
        try { hls.startLoad(); } catch { /* ignore */ }
        this.scheduleRetry();
      } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
        try { hls.recoverMediaError(); } catch { /* ignore */ }
      } else this.scheduleRetry();
    });

    this.startDiagnostics();
    this.startHlsWatchdog();
    this.startLiveEdgeChaser();
  }

  private destroyHls() {
    this.stopLiveEdgeChaser();
    if (this.hls) { try { this.hls.destroy(); } catch { /* ignore */ } this.hls = null; }
  }

  // ---------- HLS 看门狗 ----------
  private startHlsWatchdog() {
    if (this.watchdogTimer != null) { window.clearInterval(this.watchdogTimer); this.watchdogTimer = null; }
    const v = this.video;
    const preset = this.currentPreset;
    const firstFragTimeoutMs = preset?.firstFragTimeoutMs ?? 18000;

    this.lastWatchdogTime = v.currentTime;
    this.stuckSeconds = 0;
    this.firstCanPlaySeen = false;
    this.hlsHasPlayedOnce = false;
    let firstFrameStartAt = Date.now();
    let stuckNotified = false;
    let edgeWaitSeconds = 0;

    this.watchdogTimer = window.setInterval(() => {
      if (this.destroyed) return;
      if (this.currentMode !== 'live') return;
      if (v.currentTime > 0.1) this.hlsHasPlayedOnce = true;

      if (!this.hlsHasPlayedOnce) {
        const elapsed = (Date.now() - firstFrameStartAt) / 1000;
        const buf = v.buffered;
        const hasBuffer = buf.length > 0 && buf.end(buf.length - 1) > buf.start(buf.length - 1);
        const anchorAt = this.fragLoadingFirstAt || firstFrameStartAt;
        const sinceFragStart = (Date.now() - anchorAt) / 1000;

        if (sinceFragStart * 1000 >= firstFragTimeoutMs && v.readyState <= 1 && !hasBuffer && this.fragLoadedCount === 0) {
          tsDiag('hls.watchdog.firstFragTimeout', { sinceFragStart: Math.round(sinceFragStart), firstFragTimeoutMs, preset: preset?.name, fragLoadingStarted: this.fragLoadingStarted, fragLoadedCount: this.fragLoadedCount, readyState: v.readyState, buffered: bufferSnapshot(v) });
          recordHlsFailure(this.currentUrl);
          this.cb.onVideoError('首片加载超时，尝试重连…');
          this.switchToNextPreset('firstFragTimeout');
          firstFrameStartAt = Date.now(); this.fragLoadingFirstAt = 0; stuckNotified = false;
          return;
        }
        const sinceManifest = this.hlsManifestAt ? (Date.now() - this.hlsManifestAt) / 1000 : 0;
        if (sinceManifest >= HLS_NO_FRAG_START_SECONDS && v.readyState === 0 && !hasBuffer && this.fragLoadingStarted === 0) {
          tsDiag('hls.watchdog.noFragStart', { sinceManifest: Math.round(sinceManifest), fragLoadingStarted: this.fragLoadingStarted, fragLoadedCount: this.fragLoadedCount, readyState: v.readyState, buffered: bufferSnapshot(v) });
          recordHlsFailure(this.currentUrl);
          this.cb.onVideoError('该线路无响应，尝试重连…');
          this.switchToNextPreset('noFragStart');
          firstFrameStartAt = Date.now(); stuckNotified = false;
          return;
        }
        if (elapsed >= HLS_APPEND_STUCK_SECONDS && v.readyState >= 1 && !hasBuffer && !stuckNotified) {
          stuckNotified = true;
          tsDiag('hls.watchdog.appendStuck', { elapsed: Math.round(elapsed), readyState: v.readyState, currentTime: +v.currentTime.toFixed(2), buffered: bufferSnapshot(v) });
          this.cb.onVideoError('该线路加载缓慢，请稍候或切换其他线路');
        }
        if (elapsed >= HLS_NO_METADATA_SECONDS && v.readyState === 0 && !stuckNotified) {
          stuckNotified = true;
          tsDiag('hls.watchdog.noMetadata', { elapsed: Math.round(elapsed) });
          this.cb.onVideoError('该线路无法加载，建议切换其他线路');
        }
        if (elapsed >= HLS_FIRST_FRAME_GRACE_SECONDS) {
          tsDiag('hls.watchdog.firstFrameTimeout', { elapsed: Math.round(elapsed), readyState: v.readyState, currentTime: +v.currentTime.toFixed(2), buffered: bufferSnapshot(v) });
          recordHlsFailure(this.currentUrl);
          this.switchToNextPreset('firstFrameTimeout');
          firstFrameStartAt = Date.now(); stuckNotified = false;
        }
        return;
      }

      if (v.paused) { this.stuckSeconds = 0; edgeWaitSeconds = 0; this.lastWatchdogTime = v.currentTime; return; }

      let atEdge = false;
      try { const b = v.buffered; if (b.length) { const end = b.end(b.length - 1); atEdge = (end - v.currentTime) < 0.5; } } catch { /* ignore */ }

      if (Math.abs(v.currentTime - this.lastWatchdogTime) < 0.1) {
        this.stuckSeconds += 1;
        if (!atEdge) this.stallCountSinceStart += 1;
        // ★ stuck 起点即记一次 underrun（但 isAtEdge / isHealthySource 会跳过）
        if (!atEdge && this.stuckSeconds === 1) this.recordUnderrun('watchdog-stuck-start');
        if (!atEdge && this.stuckSeconds === REPROBE_STUCK_TRIGGER) this.switchToNextPreset(`stuck×${this.stuckSeconds}s`);
        if (atEdge) {
          edgeWaitSeconds += 1;
          if (edgeWaitSeconds >= HLS_EDGE_WAIT_SECONDS) {
            tsDiag('hls.watchdog.edgeStuck', { currentTime: +v.currentTime.toFixed(2), edgeWaitSeconds, buffered: bufferSnapshot(v) });
            edgeWaitSeconds = 0; this.stuckSeconds = 0; this.scheduleRetry();
          }
          return;
        } else edgeWaitSeconds = 0;
        if (this.stuckSeconds === 10) tsDiag('hls.watchdog.suspect10s', { readyState: v.readyState, currentTime: +v.currentTime.toFixed(2), buffered: bufferSnapshot(v) });
        if (this.stuckSeconds >= HLS_MIDSTREAM_STUCK_SECONDS) {
          tsDiag('hls.watchdog.stuck30s', { readyState: v.readyState, currentTime: +v.currentTime.toFixed(2), buffered: bufferSnapshot(v) });
          this.stuckSeconds = 0; this.switchToNextPreset('stuck30s');
        }
      } else { this.stuckSeconds = 0; edgeWaitSeconds = 0; this.lastWatchdogTime = v.currentTime; }
    }, 1000);
  }

  // ---------- TS / FLV / 短 MP4（原样保留）----------
  private async playMpegts(type: 'flv' | 'mpegts' | 'mp4', sourceUrl: string, mode: PlaybackMode) {
    this.destroyMpegts();
    this.firstCanPlaySeen = false;
    this.lastDecodedFrames = 0;
    this.lastSpeed = 0;
    this.lastBufferedEnd = 0;
    this.slowSpeedSeconds = 0;
    try {
      const mod = await import(/* @vite-ignore */ 'mpegts.js').catch((e: unknown) => { tsDiag('mpegts.import.fail', e); return null; });
      if (this.destroyed) return;
      const mpegts: any = (mod as any)?.default || (mod as any);
      if (!mpegts || typeof mpegts.isSupported !== 'function' || !mpegts.isSupported()) {
        tsDiag('mpegts.unsupported', { hasModule: !!mpegts });
        this.playNative(sourceUrl);
        return;
      }

      const playerConfig: any = {
        enableWorker: true,
        enableWorkerForMSE: false,
        enableStashBuffer: true,
        stashInitialSize: 2 * 1024 * 1024,
        lazyLoad: false,
        liveSync: mode === 'live' && type !== 'mp4',
        liveBufferLatencyChasing: false,
        liveBufferLatencyChasingOnPaused: false,
        accurateSeek: false,
        autoCleanupSourceBuffer: true,
        autoCleanupMaxBackwardDuration: 30,
        autoCleanupMinBackwardDuration: 10,
        deferLoadAfterSourceOpen: true,
        fixAudioTimestampGap: true,
        reuseRedirectedURL: true,
        xhrSetup: (xhr: XMLHttpRequest) => {
          try {
            const u = new URL(sourceUrl);
            xhr.setRequestHeader('Referer', `${u.origin}/`);
            xhr.setRequestHeader('Origin', u.origin);
          } catch { /* ignore */ }
        },
      };

      const mediaDataSource: any = { type, url: sourceUrl, isLive: mode === 'live', hasAudio: true, hasVideo: true };
      tsDiag('mpegts.create', { mediaDataSource: { ...mediaDataSource, url: redactUrl(sourceUrl) }, playerConfig: { ...playerConfig, xhrSetup: '[Function]' } });

      const player = mpegts.createPlayer(mediaDataSource, playerConfig);
      this.mpegtsPlayer = player;
      player.attachMediaElement(this.video);
      player.load();
      try { player.play(); } catch (e) { tsDiag('mpegts.play.throw', e); }

      this.detectedHevc = false;
      player.on((mpegts.Events as any)?.MEDIA_INFO, (info: any) => {
        tsDiag('mpegts.MEDIA_INFO', info);
        const codec = String(info?.videoCodec || '');
        if (codec.startsWith('hvc1') || codec.startsWith('hev1')) {
          this.detectedHevc = true;
          tsDiag('h265.detected', { codec });
          this.clearHevcTimer();
          this.hevcFailTimer = window.setTimeout(() => {
            if (this.destroyed) return;
            if (this.video.readyState === 0) {
              tsDiag('h265.unsupported.warn', { readyState: this.video.readyState, codec });
              this.cb.onVideoError('该 H.265 流可能无法解码，若黑屏请切换其他线路');
            }
          }, 5000);
        }
      });

      const diagEvents = ['ERROR', 'LOADING_COMPLETE', 'RECOVERED_EARLY_EOF', 'STATISTICS_INFO', 'LOG'];
      for (const name of diagEvents) {
        const ev = (mpegts.Events as any)?.[name];
        if (!ev) continue;
        player.on(ev, (info: unknown) => {
          if (name === 'STATISTICS_INFO') {
            const s: any = info;
            this.lastSpeed = Number(s?.speed ?? 0);
            this.lastDecodedFrames = Number(s?.decodedFrames ?? 0);
            tsDiag(`mpegts.${name}`, { speed: s?.speed, loaderType: s?.loaderType, currentSegmentIndex: s?.currentSegmentIndex, totalSegmentCount: s?.totalSegmentCount, decodedFrames: s?.decodedFrames, droppedFrames: s?.droppedFrames });
            return;
          }
          tsDiag(`mpegts.${name}`, info);
          if (name === 'LOADING_COMPLETE' && type === 'mp4') {
            this.scheduleShortRenew('mpegts.loadingComplete');
          }
          if (name === 'ERROR' && !this.destroyed && this.currentMode === 'live' && !this.detectedHevc) {
            if (type === 'mp4') this.scheduleShortRenew('mpegts.error');
            else this.scheduleRetry();
          }
        });
      }
      if (!(mpegts.Events as any)?.ERROR) {
        player.on('error', (info: unknown) => {
          tsDiag('mpegts.ERROR(fallback)', info);
          if (!this.destroyed && this.currentMode === 'live' && !this.detectedHevc) {
            if (type === 'mp4') this.scheduleShortRenew('mpegts.error.fallback');
            else this.scheduleRetry();
          }
        });
      }

      this.startDiagnostics();
      this.startTsWatchdog();
    } catch (e) {
      tsDiag('mpegts.playMpegts.throw', e);
      this.playNative(sourceUrl);
    }
  }

  private clearHevcTimer() {
    if (this.hevcFailTimer != null) { window.clearTimeout(this.hevcFailTimer); this.hevcFailTimer = null; }
  }

  private startDiagnostics() {
    if (this.diagTimer != null) { window.clearInterval(this.diagTimer); this.diagTimer = null; }
    this.diagTick = 0;
    const v = this.video;
    this.diagTimer = window.setInterval(() => {
      if (this.destroyed) return;
      this.diagTick++;
      tsDiag('video.state', {
        readyState: v.readyState, networkState: v.networkState, paused: v.paused,
        currentTime: +v.currentTime.toFixed(2), buffered: bufferSnapshot(v),
        playbackRate: +v.playbackRate.toFixed(2),
        error: v.error ? { code: v.error.code, message: v.error.message } : null,
      });
    }, 2000);
  }

  private updatePlaybackRate(stuckSeconds: number, ahead: number) {
    const v = this.video;
    const speed = this.lastSpeed;
    let target = 1.0;
    if (stuckSeconds >= 4 && speed > 0 && speed < 100 && ahead < 3) target = 0.9;
    else if (stuckSeconds >= 2 && speed > 0 && speed < 200 && ahead < 4) target = 0.95;
    else if (ahead > 30 && speed > 500) target = 1.15;
    else if (ahead > 15 && speed > 300) target = 1.10;
    else if (ahead > 8 && speed > 200) target = 1.05;
    if (Math.abs(v.playbackRate - target) > 0.01) {
      v.playbackRate = target;
      if (Math.abs(this.lastRateLogged - target) > 0.01) {
        this.lastRateLogged = target;
        tsDiag('rate.change', { to: target, ahead: +ahead.toFixed(2), stuck: stuckSeconds, speed: +speed.toFixed(0) });
      }
    }
  }

  private startTsWatchdog() {
    if (this.watchdogTimer != null) { window.clearInterval(this.watchdogTimer); this.watchdogTimer = null; }
    const v = this.video;
    this.lastWatchdogTime = v.currentTime;
    this.stuckSeconds = 0;

    this.watchdogTimer = window.setInterval(() => {
      if (this.destroyed || this.badSegmentMarked) return;
      if (this.currentMode !== 'live') return;

      if (this.currentKind === 'short-mp4' && Number.isFinite(v.duration) && v.duration > 0) {
        const remain = v.duration - v.currentTime;
        if (remain <= SHORT_MP4_NEAR_END_SECONDS && !v.paused) {
          this.scheduleShortRenew('nearEnd');
          return;
        }
      }

      let ahead = 0;
      try { const b = v.buffered; if (b.length) ahead = Math.max(0, b.end(b.length - 1) - v.currentTime); } catch { /* ignore */ }
      this.updatePlaybackRate(this.stuckSeconds, ahead);

      if (this.lastSpeed > 0 && this.lastSpeed < SLOW_SPEED_THRESHOLD) {
        this.slowSpeedSeconds += 1;
        if (this.slowSpeedSeconds === SLOW_SPEED_DURATION) {
          tsDiag('network.slow', { speed: this.lastSpeed, seconds: SLOW_SPEED_DURATION });
          this.cb.onVideoError('当前线路速度慢，如持续卡顿建议切换其他线路');
        }
      } else this.slowSpeedSeconds = 0;

      if (v.paused) { this.stuckSeconds = 0; this.lastWatchdogTime = v.currentTime; return; }

      if (Math.abs(v.currentTime - this.lastWatchdogTime) < 0.1) {
        this.stuckSeconds += 1;
        if (this.stuckSeconds === 3) tsDiag('watchdog.suspect3s', { readyState: v.readyState, speed: this.lastSpeed, decodedFrames: this.lastDecodedFrames, ahead: +ahead.toFixed(2) });
        if (this.stuckSeconds === 6 && this.detectedHevc) {
          tsDiag('watchdog.warn6s', { readyState: v.readyState, speed: this.lastSpeed, decodedFrames: this.lastDecodedFrames });
          this.cb.onVideoError('H.265 解码吃力，如持续卡顿请切换其他线路');
        }
        const threshold = !this.firstCanPlaySeen ? FIRST_FRAME_GRACE_SECONDS : (this.detectedHevc ? HEVC_MIDSTREAM_STUCK_SECONDS : MIDSTREAM_STUCK_SECONDS);
        if (this.stuckSeconds >= threshold) {
          const bufferedEnd = v.buffered.length ? v.buffered.end(v.buffered.length - 1) : 0;
          const bufferedDelta = bufferedEnd - this.lastBufferedEnd;
          this.lastBufferedEnd = bufferedEnd;
          if (!this.firstCanPlaySeen) {
            tsDiag('watchdog.firstFrameTimeout', { seconds: threshold, speed: this.lastSpeed, decodedFrames: this.lastDecodedFrames });
            this.stuckSeconds = 0;
            if (this.currentKind === 'short-mp4') this.scheduleShortRenew('firstFrameTimeout');
            else this.scheduleRetry();
            return;
          }
          if (this.lastSpeed === 0 && bufferedDelta < 0.3) {
            tsDiag('watchdog.noData', { seconds: threshold, speed: this.lastSpeed, bufferedDelta: +bufferedDelta.toFixed(2) });
            this.stuckSeconds = 0;
            if (this.currentKind === 'short-mp4') this.scheduleShortRenew('noData');
            else this.scheduleRetry();
          } else {
            tsDiag('segment.bad.detected', { seconds: threshold, readyState: v.readyState, decodedFrames: this.lastDecodedFrames, speed: this.lastSpeed, currentTime: +v.currentTime.toFixed(2), ahead: +ahead.toFixed(2) });
            this.markBadSegment();
          }
        }
      } else { this.stuckSeconds = 0; this.lastWatchdogTime = v.currentTime; }
    }, 1000);
  }

  private markBadSegment() {
    if (this.badSegmentMarked) return;
    this.badSegmentMarked = true;
    if (this.retryTimer != null) { window.clearTimeout(this.retryTimer); this.retryTimer = null; }
    tsDiag('segment.bad.marked', { url: redactUrl(this.currentUrl) });
    const snapshot = { readyState: this.video.readyState, decodedFrames: this.lastDecodedFrames, speed: this.lastSpeed };
    this.destroyHls();
    this.destroyMpegts();
    this.cb.onBadSegment?.(snapshot);
  }

  private scheduleRetry() {
    if (this.destroyed || this.currentMode !== 'live' || this.badSegmentMarked) return;
    if (this.retryTimer != null) return;
    const wait = this.currentKind === 'short-mp4'
      ? SHORT_MP4_RETRY_MS
      : (this.currentKind === 'hls' ? HLS_RETRY_INTERVAL_MS : RETRY_INTERVAL_MS);
    tsDiag('retry.schedule', { waitMs: wait, kind: this.currentKind });
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null;
      if (this.destroyed || this.currentMode !== 'live' || this.badSegmentMarked) return;
      this.lastRetryAt = Date.now();
      tsDiag('retry.fire', { kind: this.currentKind });
      this.restartCurrent();
    }, wait);
  }

  private restartCurrent() {
    if (this.destroyed || this.currentMode !== 'live') return;
    const url = this.currentUrl;
    const kind = this.currentKind;
    this.fragLoadingFirstAt = 0;
    this.fragLoadedCount = 0;
    this.fragLoadingStarted = 0;
    this.firstFragLoadedRecorded = false;
    this.fragParsingErrors = 0;
    this.lastGoodFragAt = 0;
    this.hlsHasPlayedOnce = false;
    this.clearFluentTimer();

    if (kind === 'hls') { this.destroyHls(); this.playHls(url); return; }
    this.teardown();
    if (kind === 'flv') void this.playMpegts('flv', url, 'live');
    else if (kind === 'ts') void this.playMpegts('mpegts', url, 'live');
    else if (kind === 'short-mp4') void this.playMpegts('mp4', url, 'live');
    else if (kind === 'native') this.playNative(url);
    else this.playHls(url);
  }

  private bindVideoEvents() {
    const v = this.video;
    const onEnded = () => {
      tsDiag('video.event.ended');
      if (this.currentKind === 'short-mp4') { this.scheduleShortRenew('ended'); return; }
      if (this.currentMode === 'live') this.scheduleRetry();
    };
    const onErr = () => {
      const code = v.error?.code;
      tsDiag('video.event.error', { code, message: v.error?.message });
      if (this.currentKind === 'short-mp4') { this.scheduleShortRenew('video.error'); return; }
      if (this.currentMode === 'live') this.scheduleRetry();
      else this.cb.onVideoError(code === 1 ? '用户中止' : code === 2 ? '网络错误' : code === 3 ? '解码错误' : code === 4 ? '源不支持' : `错误(${code ?? '?'})`);
    };
    const onPlaying = () => {
      tsDiag('video.event.playing');
      if (this.retryTimer != null) { window.clearTimeout(this.retryTimer); this.retryTimer = null; }
      this.cb.onVideoError('');
    };
    const onWaiting = () => {
      tsDiag('video.event.waiting');
      if (this.currentKind === 'hls' && this.hlsHasPlayedOnce) {
        this.stallCountSinceStart += 1;
        this.recordUnderrun('video-waiting');
      }
    };
    const onStalled = () => {
      tsDiag('video.event.stalled');
      if (this.currentKind === 'short-mp4') this.scheduleShortRenew('stalled');
    };
    const onSuspend = () => {
      tsDiag('video.event.suspend');
      if (this.currentKind !== 'short-mp4') return;
      if (this.shortRenewTimer != null) return;
      window.setTimeout(() => {
        if (this.destroyed || this.currentKind !== 'short-mp4') return;
        const remain = Number.isFinite(v.duration) && v.duration > 0 ? v.duration - v.currentTime : 0;
        const buf = v.buffered.length ? v.buffered.end(v.buffered.length - 1) - v.currentTime : 0;
        if (v.paused || remain <= SHORT_MP4_NEAR_END_SECONDS || buf < 0.5) {
          tsDiag('shortmp4.suspend.renew', { remain: +remain.toFixed(2), buf: +buf.toFixed(2), paused: v.paused });
          this.scheduleShortRenew('suspend');
        }
      }, SHORT_MP4_SUSPEND_GRACE_MS);
    };
    const onLoadedMetadata = () => tsDiag('video.event.loadedmetadata', { duration: v.duration, videoWidth: v.videoWidth, videoHeight: v.videoHeight });
    const onCanPlay = () => { this.firstCanPlaySeen = true; tsDiag('video.event.canplay'); };

    const onPlayStarted = () => {
      if (this.currentKind === 'hls' && !this.fluencyChecked && this.currentPreset) {
        if (!this.playStartedAt || Date.now() - this.playStartedAt > 3000) this.beginFluencyWindow();
      }
    };

    const list: Array<[string, EventListener]> = [
      ['ended', onEnded], ['error', onErr], ['playing', onPlaying], ['play', onPlaying],
      ['waiting', onWaiting], ['stalled', onStalled], ['suspend', onSuspend],
      ['loadedmetadata', onLoadedMetadata], ['canplay', onCanPlay],
    ];
    for (const [name, fn] of list) v.addEventListener(name, fn);
    this.boundVideoListeners = list;

    const playStartedHandler: EventListener = () => onPlayStarted();
    v.addEventListener('playing', playStartedHandler);
    this.boundVideoListeners.push(['playing', playStartedHandler]);
  }

  private destroyMpegts() {
    if (this.diagTimer != null) { window.clearInterval(this.diagTimer); this.diagTimer = null; }
    if (this.watchdogTimer != null) { window.clearInterval(this.watchdogTimer); this.watchdogTimer = null; }
    this.clearHevcTimer();
    if (this.shortRenewTimer != null) { window.clearTimeout(this.shortRenewTimer); this.shortRenewTimer = null; }
    if (this.mpegtsPlayer) { try { this.mpegtsPlayer.destroy(); } catch { /* ignore */ } this.mpegtsPlayer = null; }
    try { this.video.playbackRate = 1; } catch { /* ignore */ }
  }

  private teardown() {
    this.destroyHls();
    this.destroyMpegts();
    this.clearFluentTimer();
    this.detectedHevc = false;
    this.stuckSeconds = 0;
    this.lastWatchdogTime = 0;
    this.lastDecodedFrames = 0;
    this.lastSpeed = 0;
    this.lastBufferedEnd = 0;
    this.slowSpeedSeconds = 0;
    this.firstCanPlaySeen = false;
    this.hlsHasPlayedOnce = false;
    this.lastBenignDiagAt = 0;
    this.fragParsingErrors = 0;
    this.fragLoadingStarted = 0;
    this.fragLoadedCount = 0;
    this.hlsManifestAt = 0;
    this.fragLoadingFirstAt = 0;
    this.firstFragLoadedRecorded = false;
    this.lastGoodFragAt = 0;
    this.currentPreset = null;
    this.playStartedAt = 0;
    this.stallCountSinceStart = 0;
    this.fluencyChecked = false;
    this.presetSwitchCount = 0;
    this.lastPresetSwitchAt = 0;
    this.underrunWindow = [];
    this.underrunDowngradeAt = 0;
    if (this.retryTimer != null) { window.clearTimeout(this.retryTimer); this.retryTimer = null; }
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    tsDiag('player.unmount', { url: redactUrl(this.currentUrl) });
    this.teardown();
    for (const [n, fn] of this.boundVideoListeners) this.video.removeEventListener(n, fn);
    this.boundVideoListeners = [];
  }
}

function bufferSnapshot(v: HTMLVideoElement): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = [];
  try { for (let i = 0; i < v.buffered.length; i++) out.push({ start: +v.buffered.start(i).toFixed(2), end: +v.buffered.end(i).toFixed(2) }); } catch { /* ignore */ }
  return out;
}

// ============================================================================
// ===== LiveVideoPlayer =====
// ============================================================================
function LiveVideoPlayer({
  url, onVideoError, onModeDetected, onBadSegment,
}: {
  url: string;
  onVideoError: (msg: string) => void;
  onModeDetected?: (mode: PlaybackMode, reason: string) => void;
  onBadSegment?: (info: { readyState: number; decodedFrames: number; speed: number }) => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const engineRef = useRef<LiveEngine | null>(null);
  const cbRef = useRef({ onVideoError, onModeDetected, onBadSegment });
  cbRef.current = { onVideoError, onModeDetected, onBadSegment };

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const engine = new LiveEngine(v, {
      onVideoError: (msg) => cbRef.current.onVideoError(msg),
      onModeDetected: (mode, reason) => cbRef.current.onModeDetected?.(mode, reason),
      onBadSegment: (info) => cbRef.current.onBadSegment?.(info),
    });
    engineRef.current = engine;
    return () => { engine.destroy(); engineRef.current = null; };
  }, []);

  useEffect(() => { if (url) void engineRef.current?.switchTo(url); }, [url]);

  return (
    <video
      ref={videoRef}
      autoPlay
      playsInline
      controls
      style={{ width: '100%', height: '100%', background: '#000', display: 'block' }}
    />
  );
}

// ============================================================================
// ===== LivePage 主体 =====
// ============================================================================
export default function LivePage() {
  const [lives, setLives] = useState<LiveBean[]>([]);
  const [liveIdx, setLiveIdx] = useState(0);
  const [groups, setGroups] = useState<LiveGroup[]>([]);
  const [groupName, setGroupName] = useState('');
  const [channelName, setChannelName] = useState('');
  const [lineIdx, setLineIdx] = useState(0);
  const [playUrl, setPlayUrl] = useState('');
  const [playbackUrl, setPlaybackUrl] = useState('');
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  const [epg, setEpg] = useState<Record<string, LiveEpgEntry>>({});
  const [epgStatus, setEpgStatus] = useState<EpgStatus>('idle');
  const epgTimer = useRef<number | null>(null);

  const [subCount, setSubCount] = useState(0);
  const [subEnabled, setSubEnabled] = useState(0);
  const [reconnectMsg, setReconnectMsg] = useState('');
  const [playMode, setPlayMode] = useState<PlaybackMode>('live');
  const [playModeReason, setPlayModeReason] = useState('');
  const [diagCopied, setDiagCopied] = useState(false);

  const playStateRef = useRef({ liveIdx, groupName, channelName, lineIdx, playUrl });
  useEffect(() => { playStateRef.current = { liveIdx, groupName, channelName, lineIdx, playUrl }; }, [liveIdx, groupName, channelName, lineIdx, playUrl]);

  useEffect(() => {
    if (!playUrl) { setPlaybackUrl(''); return; }
    setPlaybackUrl(playUrl);
    setReconnectMsg('');
  }, [playUrl]);

  const handleVideoError = useCallback((msg: string) => { if (msg) setReconnectMsg(msg); }, []);
  const handleBadSegment = useCallback((info: { readyState: number; decodedFrames: number; speed: number }) => {
    console.warn('[Live] 坏分片', info);
    setReconnectMsg('当前分片异常，等待下一分片…');
  }, []);

  const reloadLives = useCallback(async () => {
    try {
      const m = await client.liveMeta();
      setLives(m);
      const idx = liveIdx < m.length ? liveIdx : 0;
      setLiveIdx(idx);
      if (m.length && idx !== liveIdx) await loadLiveInternal(idx, m);
    } catch (e) { console.warn('[Live] reload lives 失败：', e); }
  }, [liveIdx]);

  async function loadLiveInternal(index: number, meta?: LiveBean[], forceRefresh = false) {
    const m = meta ?? lives;
    if (!m.length) return;
    setLoading(true); setErr('');
    try {
      const r = await client.loadLive(index, { forceRefresh });
      setGroups(r.groups);
      if (r.groups.length) {
        const mem = loadLiveMem();
        const fromMem = mem.liveIdx === index;
        const g = fromMem && mem.groupName ? r.groups.find((x) => x.group === mem.groupName) : undefined;
        const group = g || r.groups[0];
        setGroupName(group.group);
        const ch = fromMem && mem.channelName && group.channels.some((c) => c.name === mem.channelName)
          ? group.channels.find((c) => c.name === mem.channelName)!
          : group.channels[0];
        if (group.channels.length && ch) pickChannelInternal(group, ch.name, fromMem ? (mem.lineIdx || 0) : 0, r.groups, index);
      } else {
        setGroups([]); setGroupName(''); setChannelName(''); setPlayUrl('');
      }
    } catch (e) { setErr((e as Error).message); }
    finally { setLoading(false); }
  }

  function pickLive(index: number, meta?: LiveBean[]) {
    const m = meta ?? lives;
    if (!m.length) return;
    setLiveIdx(index);
    client.cfgSetActiveLive(index).catch(() => undefined);
    void loadLiveInternal(index, m);
  }

  function pickChannelInternal(g: LiveGroup, name: string, li: number, all = groups, idx = liveIdx) {
    setGroupName(g.group); setChannelName(name); setLineIdx(li);
    saveLiveMem({ liveIdx: idx, groupName: g.group, channelName: name, lineIdx: li });
    const ch = g.channels.find((c) => c.name === name);
    if (ch && ch.urls.length) {
      const line = splitLine(ch.urls[li] || ch.urls[0], li + 1);
      setPlayUrl(line.url);
    }
    if (all !== groups) setGroups(all);
  }
  const pickChannel = pickChannelInternal;

  const loadSubStatus = useCallback(async () => {
    try {
      const list = await ipcInvoke<LiveSubscription[]>('live:subscription:list');
      const arr = Array.isArray(list) ? list : [];
      setSubCount(arr.length);
      setSubEnabled(arr.filter((s) => s.enabled).length);
    } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const cfg = await client.cfgGet();
        const m = await client.liveMeta();
        if (cancelled) return;
        setLives(m);
        if (m.length) {
          const start = cfg.ui.activeLiveIndex < m.length ? cfg.ui.activeLiveIndex : 0;
          setLiveIdx(start);
          await loadLiveInternal(start, m);
        }
      } catch (e) { if (!cancelled) setErr((e as Error).message); }
    })();
    void loadSubStatus();
    return () => { cancelled = true; };
  }, []);

  const applySubscriptionUpdate = useCallback(async () => {
    const cur = playStateRef.current;
    try {
      const newMeta = await client.liveMeta();
      if (!Array.isArray(newMeta) || newMeta.length === 0) return;
      setLives(newMeta);
      const idx = cur.liveIdx < newMeta.length ? cur.liveIdx : 0;
      if (idx !== cur.liveIdx) setLiveIdx(idx);
      const r = await client.loadLive(idx, { forceRefresh: true });
      const newGroups = r.groups;
      if (!cur.groupName || !cur.channelName) { setGroups(newGroups); return; }
      const curGroup = newGroups.find((g) => g.group === cur.groupName);
      const curChannel = curGroup?.channels.find((c) => c.name === cur.channelName);
      if (!curGroup || !curChannel) return;
      setGroups(newGroups);
      const newLine = splitLine(curChannel.urls[cur.lineIdx] || curChannel.urls[0], cur.lineIdx + 1);
      const newUrl = newLine.url || '';
      if (newUrl && newUrl !== cur.playUrl) setPlayUrl(newUrl);
    } catch (e) { console.warn('[Live] 处理订阅更新失败：', e); }
  }, []);

  useEffect(() => {
    const w = window as any;
    const off = w?.winboxIpc?.on?.('live:subscriptions-changed', (payload?: LiveSubChangedPayload) => {
      void loadSubStatus();
      if (!payload) { void reloadLives(); return; }
      if (!payload.updated) { if (payload.reason === 'crud') void reloadLives(); return; }
      void applySubscriptionUpdate();
    });
    return () => { if (typeof off === 'function') off(); };
  }, [loadSubStatus, reloadLives, applySubscriptionUpdate]);

  useEffect(() => {
    const w = window as any;
    const off = w?.winboxIpc?.on?.('live:changed', () => {
      void (async () => {
        try {
          const m = await client.liveMeta();
          setLives(m);
          const idx = liveIdx < m.length ? liveIdx : 0;
          if (idx !== liveIdx) setLiveIdx(idx);
          if (m.length) await loadLiveInternal(idx, m);
        } catch (e) { console.warn('[Live] live:changed 处理后失败：', e); }
      })();
    });
    return () => { if (typeof off === 'function') off(); };
  }, [liveIdx]);

  const curGroup = groups.find((g) => g.group === groupName);
  const curChannel = curGroup?.channels.find((c) => c.name === channelName);
  const curEpg = curChannel ? (epg[curChannel['tvg-id']] || epg[curChannel['tvg-name']] || epg[curChannel.name]) : undefined;
  const lines = curChannel ? curChannel.urls.map((u, i) => splitLine(u, i + 1)) : [];

  async function refreshEpg(index: number, gs: LiveGroup[], currentChannelName: string) {
    if (!currentChannelName) { setEpg({}); setEpgStatus('empty'); return; }
    const refs: EpgChannelRef[] = [];
    outer: for (const g of gs) {
      for (const c of g.channels) {
        if (c.name !== currentChannelName) continue;
        const r: EpgChannelRef = { tvgId: c['tvg-id'], tvgName: c['tvg-name'], name: c.name, epg: c.epg };
        if (r.tvgId || r.tvgName || r.name) refs.push(r);
        break outer;
      }
    }
    if (!refs.length) { setEpg({}); setEpgStatus('empty'); return; }
    setEpgStatus('loading');
    try {
      const r = await client.liveEpg(index, refs);
      setEpg(r.byKey);
      setEpgStatus(Object.keys(r.byKey).length ? 'ok' : 'empty');
    } catch (e) { setEpg({}); setEpgStatus('error'); console.warn('[EPG] 加载失败：', e); }
  }

  useEffect(() => {
    if (!groups.length) return;
    void refreshEpg(liveIdx, groups, channelName);
  }, [liveIdx, groups, channelName]);

  useEffect(() => {
    if (epgTimer.current != null) { window.clearTimeout(epgTimer.current); epgTimer.current = null; }
    if (!curChannel) return;
    const e = epg[curChannel['tvg-id']] || epg[curChannel['tvg-name']] || epg[curChannel.name];
    const at = e?.current?.endTime ?? e?.next?.startTime;
    if (!at) return;
    const delay = Math.max(1000, Math.min(at - Date.now() + 1000, 6 * 3600 * 1000));
    epgTimer.current = window.setTimeout(() => { void refreshEpg(liveIdx, groups, channelName); }, delay);
    return () => { if (epgTimer.current != null) { window.clearTimeout(epgTimer.current); epgTimer.current = null; } };
  }, [epg, groupName, channelName, liveIdx]);

  async function openPrograms(channel: { name: string; 'tvg-id'?: string; 'tvg-name'?: string }) {
    const name = (channel.name || '').trim();
    if (!name) return;
    const groupList = groups.map((g) => ({
      group: String(g.group || '').trim(),
      channels: g.channels.map((c) => ({
        name: String(c.name || '').trim(),
        tvgId: String(c['tvg-id'] || '').trim(),
        tvgName: String(c['tvg-name'] || '').trim(),
      })).filter((c) => !!c.name),
    })).filter((g) => !!g.group && g.channels.length > 0);
    try {
      await ipcInvoke('epg:openWindow', {
        channelName: name,
        tvgId: (channel['tvg-id'] || '').trim(),
        tvgName: (channel['tvg-name'] || '').trim(),
        groups: groupList, currentGroup: groupName,
      });
    } catch (e) { console.warn('[EPG] 打开节目单窗口失败', e); }
  }

  const epgStatusText =
    epgStatus === 'loading' ? '加载中…'
      : epgStatus === 'ok' ? `命中 ${Object.keys(epg).length} 键`
        : epgStatus === 'empty' ? '无节目单'
          : epgStatus === 'error' ? '失败（看日志）'
            : '未触发';

  const handleCopyDiag = useCallback(() => {
    tsDiagCopyAll();
    setDiagCopied(true);
    window.setTimeout(() => setDiagCopied(false), 1600);
  }, []);

  return (
    <>
      <div className="topbar">
        <select value={liveIdx} onChange={(e) => pickLive(Number(e.target.value))} disabled={loading}>
          {lives.map((l, i) => <option key={i} value={i}>{l.name}</option>)}
        </select>
        <span className="status" style={{ marginLeft: 'auto' }}>{loading ? '加载中…' : `${groups.length} 组`}</span>
        <span className="status" style={{ marginLeft: 12, fontSize: 12, opacity: 0.7 }}>订阅 {subEnabled}/{subCount}</span>
        <span className="status" style={{ marginLeft: 12, fontSize: 12, opacity: 0.7 }}>EPG：{epgStatusText}</span>
        <span className="status" style={{ marginLeft: 12, fontSize: 12, opacity: 0.7 }}>
          播放方式：{playMode === 'vod' ? '点播' : '直播'}{playModeReason ? `（${playModeReason}）` : ''}
        </span>
        <button type="button" onClick={handleCopyDiag}
          title="复制最近 1200 条 TS 诊断日志到剪贴板"
          style={{ marginLeft: 12, padding: '2px 10px', borderRadius: 4, border: '1px solid #555', background: diagCopied ? '#2e7d32' : '#333', color: '#fff', fontSize: 12, cursor: 'pointer' }}>
          {diagCopied ? '✓ 已复制' : '📋 复制 TS 诊断日志'}
        </button>
      </div>

      <div className="layout-2 content" style={{ padding: 12 }}>
        <div className="left">
          {groups.map((g) => (
            <div key={g.group} className={`nav-item ${g.group === groupName ? 'active' : ''}`}
              onClick={() => { setGroupName(g.group); if (g.channels.length) pickChannel(g, g.channels[0].name, 0, groups); }}>
              {g.group} <span className="muted">({g.channels.length})</span>
            </div>
          ))}
        </div>
        <div className="right">
          {err && <div className="err" style={{ marginBottom: 10 }}>{err}</div>}
          {curGroup ? (
            <>
              <div className="row" style={{ marginBottom: 10, maxHeight: 180, overflow: 'auto' }}>
                {curGroup.channels.map((c) => (
                  <span key={c.name} className={`tag ${c.name === channelName ? 'active' : ''}`}
                    onClick={() => pickChannel(curGroup, c.name, 0, groups)}
                    onDoubleClick={() => openPrograms(c)}
                    title="双击查看完整节目单">{c.name}</span>
                ))}
              </div>
              {lines.length > 1 && (
                <div className="row" style={{ marginBottom: 8 }}>
                  <span className="muted">线路：</span>
                  {lines.map((l) => (
                    <span key={l.index} className={`tag ${l.index - 1 === lineIdx ? 'active' : ''}`}
                      onClick={() => { setLineIdx(l.index - 1); setPlayUrl(l.url); saveLiveMem({ liveIdx, groupName, channelName, lineIdx: l.index - 1 }); }}>
                      {l.name}
                    </span>
                  ))}
                </div>
              )}
              {curEpg && (curEpg.current || curEpg.next) && curChannel && (
                <div className="live-epg" onClick={() => openPrograms(curChannel)} style={{ cursor: 'pointer' }} title="点击查看完整节目单">
                  {curEpg.current && <span className="live-epg-now"><b>正在播</b> {curEpg.current.start}~{curEpg.current.end} {curEpg.current.title || '（无标题）'}</span>}
                  {curEpg.next && <span className="muted"><b>下一档</b> {curEpg.next.start} {curEpg.next.title || '（无标题）'}</span>}
                  <span className="muted" style={{ marginLeft: 8, fontSize: 12 }}>📺</span>
                </div>
              )}
              {playUrl ? (
                <div className="live-player" style={{ position: 'relative' }}>
                  {playbackUrl ? (
                    <LiveVideoPlayer url={playbackUrl} onVideoError={handleVideoError} onBadSegment={handleBadSegment}
                      onModeDetected={(mode, reason) => { setPlayMode(mode); setPlayModeReason(reason); }} />
                  ) : (
                    <div className="empty" style={{ width: '100%', height: '100%' }}>加载中…</div>
                  )}
                  {reconnectMsg && (
                    <div style={{ position: 'absolute', top: 12, left: 12, padding: '6px 12px', borderRadius: 6, background: 'rgba(0,0,0,0.7)', color: '#ffb74d', fontSize: 13, pointerEvents: 'none', zIndex: 20 }}>{reconnectMsg}</div>
                  )}
                </div>
              ) : (<div className="empty">无播放地址</div>)}
            </>
          ) : (<div className="empty">{groups.length ? '选择左侧分组' : '无直播（请先导入含 lives 的配置）'}</div>)}
        </div>
      </div>
    </>
  );
}
