/**
 * EchoMusic 多声道输出插件（Echo Multichannel）
 * Copyright 2026 KILL-STAR SX
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 * Source and feedback: https://github.com/KILLSTARSX/echo-multichannel
 *
 * 工作原理（声道复制、音量与虚拟低音管理，不做混响）：
 *  1. 通过宿主音频源 transform，把正在播放的曲目交给本插件处理；
 *  2. 解码音源后，按 2.0 / 2.1 / 4.0 / 4.1 / 5.1 / 7.1 布局把左/右声道复制到
 *     同侧扬声器，每个声道只乘自己的音量系数，封装为多声道 WAV 字节流；
 *  3. 通过插件本地 Web 服务把 WAV 流按需交给 EchoMusic 原生播放器，并预取队列中的下一首；
 *  4. 启用时把宿主的 audioChannels 切到 auto（保留源声道数）并重启音频引擎，
 *     原生播放器即可把多声道 PCM 送到 WASAPI 输出设备（默认共享输出，可边听边用其他应用）。
 *
 * 复制规则：FL/FR 取左/右声道，后置/侧置只复制同侧声道，直达声道互不串音。
 * 5.1/7.1 播双声道源时，中置 FC 默认生成虚拟中置 (L+R)/2，可单独关闭或调音量；
 * 2.0/2.1/4.0/4.1 的逻辑声道不含中置，不会生成。多声道原始音源的中置等声道按原名直通。
 * LFE 由左/右各一半单声道求和后经 100 Hz 四阶低通（两路 Q=0.7071 二阶节）生成，只取虚拟低音；
 * 前置直达声不缩放、不叠加中置/低音/后置，因此 2.0 与各多声道模式的前置输出逐采样一致。
 * 所有声道默认 100%，插件只做中性的声道复制与开关/音量；前后响度校准由宿主/Equalizer APO 等负责。
 * 每个声道可单独开关、调音量。
 */

const PLUGIN_ID = "echo-multichannel";
const PLUGIN_VERSION = "1.5.0";
const AUTHOR = Object.freeze({
  name: "KILL-STAR SX",
  github: "github.com/KILLSTARSX",
  repository: "https://github.com/KILLSTARSX/echo-multichannel",
  issues: "https://github.com/KILLSTARSX/echo-multichannel/issues",
  pulls: "https://github.com/KILLSTARSX/echo-multichannel/pulls",
});
// 隐藏彩蛋：作者 GitHub 用户名 KILLSTARSX 的摩斯码，只留在源码里，不在界面展示、不参与音频处理。
const AUTHOR_MORSE = "-.- .. .-.. .-.. ... - .- .-. ... -..-";
const STORAGE_KEY = "config";
const SNAPSHOT_KEY = "hostSnapshot";
const SAMPLE_RATE = 48000;
const WAV_HEADER_SIZE = 68;
const BYTES_PER_SAMPLE = 4;
const CHUNK_FRAMES = 32768;
const MAX_STREAM_CHUNK = 3 * 1024 * 1024;
const MAX_RESPONSE_CHUNKS = 4;
const CHUNK_CACHE_LIMIT = 24;
const STREAM_KEEP = 2;
const RETIRED_STREAM_KEEP = 4;
const RETIRED_STREAM_GRACE_MS = 20000;
const PREFETCH_DELAY_MS = 1800;

const CHANNELS = [
  { id: "FL", label: "前置左", en: "Front Left", role: "front" },
  { id: "FR", label: "前置右", en: "Front Right", role: "front" },
  { id: "FC", label: "中置", en: "Front Center", role: "center" },
  { id: "LFE", label: "低音炮", en: "LFE / Subwoofer", role: "lfe" },
  { id: "BL", label: "后置左", en: "Back Left", role: "back" },
  { id: "BR", label: "后置右", en: "Back Right", role: "back" },
  { id: "SL", label: "侧置左", en: "Side Left", role: "side" },
  { id: "SR", label: "侧置右", en: "Side Right", role: "side" },
];

const LAYOUTS = {
  "2.0": {
    id: "2.0",
    label: "2.0 立体声",
    short: "2.0",
    channels: ["FL", "FR"],
    mask: 0x3,
    description: "2 声道：前置左/右直通，与多声道模式的前置完全一致",
  },
  "2.1": {
    id: "2.1",
    label: "2.1 虚拟低音",
    short: "2.1",
    channels: ["FL", "FR", "LFE"],
    carrier: ["FL", "FR", "FC", "LFE", "BL", "BR"],
    mask: 0x60f,
    description: "前置左/右直通 + 100 Hz 以下虚拟低音；用标准 5.1 容器输出，其余声道空置",
  },
  "4.0": {
    id: "4.0",
    label: "4.0 四声道",
    short: "4.0",
    channels: ["FL", "FR", "BL", "BR"],
    carrier: ["FL", "FR", "FC", "LFE", "BL", "BR"],
    mask: 0x60f,
    description: "前置左/右 + 同侧复制到后置左/右；用标准 5.1 容器输出，中置/低音空置",
  },
  "4.1": {
    id: "4.1",
    label: "4.1 四声道加虚拟低音",
    short: "4.1",
    channels: ["FL", "FR", "LFE", "BL", "BR"],
    carrier: ["FL", "FR", "FC", "LFE", "BL", "BR"],
    mask: 0x60f,
    description: "4.0 的基础上增加 100 Hz 以下虚拟低音；用标准 5.1 容器输出，中置空置",
  },
  "5.1": {
    id: "5.1",
    label: "5.1 环绕声",
    short: "5.1",
    channels: ["FL", "FR", "FC", "LFE", "BL", "BR"],
    // Windows 默认的 5.1 布局是 FL FR FC LFE SL SR（0x60F，环绕在两侧），
    // 而不是 0x3F 的 5.1-back。掩码和终点布局不一致时，主机/系统会把中置、环绕再矩阵衰减，
    // 所以这里按 Windows 的标准 5.1 side 掩码输出（UI 里的 BL/BR 即这两路环绕）。
    mask: 0x60f,
    description: "6 声道：前置左/右、虚拟中置、低音炮、后置左/右；双声道源的中置默认取 (L+R)/2，可关闭",
  },
  "7.1": {
    id: "7.1",
    label: "7.1 环绕声",
    short: "7.1",
    channels: ["FL", "FR", "FC", "LFE", "BL", "BR", "SL", "SR"],
    mask: 0x63f,
    description: "8 声道：前置左/右、虚拟中置、低音炮、后置及侧置；双声道源的中置默认取 (L+R)/2，可关闭",
  },
};

const CHANNEL_ORDER_6 = ["FL", "FR", "FC", "LFE", "BL", "BR"];
const CHANNEL_ORDER_8 = ["FL", "FR", "FC", "LFE", "BL", "BR", "SL", "SR"];

// Windows/WASAPI 对原生 3/4/5 声道 PCM 的映射并不统一：4.0 的 BL 测试音会被主机播到两个后置上。
// 因此除标准立体声 2.0、标准 5.1（6 声道）和 7.1（8 声道）外，2.1/4.0/4.1 都借用标准 5.1 容器，
// 只启用各自逻辑声明的声道，其他槽位保持静音。逻辑声道由 carrier 中的同名槽位承载。
const layoutCarrier = (layout) => layout.carrier || layout.channels;
const layoutOutputChannels = (layout) => layoutCarrier(layout).length;

const DEFAULT_CHANNELS = {
  FL: { enabled: true, volume: 100 },
  FR: { enabled: true, volume: 100 },
  FC: { enabled: true, volume: 100 },
  LFE: { enabled: true, volume: 100 },
  // 所有声道默认 100%，插件保持中性；前后响度、后置衰减和虚拟低音由宿主音量、音频设备/Equalizer APO 负责。
  BL: { enabled: true, volume: 100 },
  BR: { enabled: true, volume: 100 },
  SL: { enabled: true, volume: 100 },
  SR: { enabled: true, volume: 100 },
};

const clamp = (value, min, max) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
};

const clampPercent = (value, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.round(Math.max(0, Math.min(100, n)));
};

const plain = (value) => JSON.parse(JSON.stringify(value));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const yieldToMain = () =>
  new Promise((resolve) => {
    if (typeof MessageChannel === "function") {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => resolve();
      channel.port2.postMessage(0);
    } else {
      setTimeout(resolve, 0);
    }
  });

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

function createDefaultConfig() {
  return {
    version: 5,
    enabled: false,
    layout: "5.1",
    device: "default",
    // 默认走共享输出，不抢占其他应用的声音；需要独占时由用户在页面上手动开启。
    exclusive: false,
    testToneVolume: 50,
    channels: plain(DEFAULT_CHANNELS),
  };
}

const REAR_CHANNEL_IDS = new Set(["BL", "BR", "SL", "SR"]);

function normalizeChannels(raw, restoreRearVolume = false) {
  const source = raw && typeof raw === "object" ? raw : {};
  const result = {};
  for (const channel of CHANNELS) {
    const defaults = DEFAULT_CHANNELS[channel.id];
    const value = source[channel.id] && typeof source[channel.id] === "object" ? source[channel.id] : {};
    const volume = value.volume !== undefined ? value.volume : value.gain;
    let normalizedVolume = clampPercent(volume, defaults.volume);
    // 4.x 曾把后置/侧置默认音量折半为 50%；5.x 起插件所有声道回到中性 100%，
    // 通道响度校准交给播放设备/Equalizer APO，避免其他播放软件绕过插件时前后比例不一致。
    if (restoreRearVolume && REAR_CHANNEL_IDS.has(channel.id)) normalizedVolume = Math.min(100, normalizedVolume * 2);
    result[channel.id] = {
      enabled: value.enabled === undefined ? defaults.enabled : Boolean(value.enabled),
      volume: normalizedVolume,
    };
  }
  return result;
}

function normalizeConfig(raw) {
  const base = createDefaultConfig();
  const source = raw && typeof raw === "object" ? raw : {};
  const restoreRearVolume = Number(source.version) === 4;
  return {
    version: 5,
    enabled: Boolean(source.enabled),
    layout: LAYOUTS[source.layout] ? source.layout : "5.1",
    device: typeof source.device === "string" && source.device ? source.device : "default",
    exclusive: source.exclusive === undefined ? base.exclusive : Boolean(source.exclusive),
    testToneVolume: clampPercent(source.testToneVolume, base.testToneVolume),
    channels: normalizeChannels(source.channels, restoreRearVolume),
  };
}

// ---------------------------------------------------------------------------
// 音频处理
// ---------------------------------------------------------------------------

function makeWavHeader(channels, mask, frames, sampleRate) {
  const dataSize = frames * channels * BYTES_PER_SAMPLE;
  const buffer = new ArrayBuffer(WAV_HEADER_SIZE);
  const view = new DataView(buffer);
  let offset = 0;
  const writeAscii = (text) => {
    for (let i = 0; i < text.length; i += 1) {
      view.setUint8(offset, text.charCodeAt(i));
      offset += 1;
    }
  };
  writeAscii("RIFF");
  view.setUint32(offset, 60 + dataSize, true);
  offset += 4;
  writeAscii("WAVE");
  writeAscii("fmt ");
  view.setUint32(offset, 40, true);
  offset += 4;
  view.setUint16(offset, 0xfffe, true);
  offset += 2;
  view.setUint16(offset, channels, true);
  offset += 2;
  view.setUint32(offset, sampleRate, true);
  offset += 4;
  view.setUint32(offset, sampleRate * channels * BYTES_PER_SAMPLE, true);
  offset += 4;
  view.setUint16(offset, channels * BYTES_PER_SAMPLE, true);
  offset += 2;
  view.setUint16(offset, 32, true);
  offset += 2;
  view.setUint16(offset, 22, true);
  offset += 2;
  view.setUint16(offset, 32, true);
  offset += 2;
  view.setUint32(offset, mask, true);
  offset += 4;
  // KSDATAFORMAT_SUBTYPE_IEEE_FLOAT: preserve decoded float samples, including inter-sample peaks above 0 dBFS.
  const guid = [3, 0, 0, 0, 0, 0, 16, 0, 128, 0, 0, 170, 0, 56, 155, 113];
  for (const byte of guid) {
    view.setUint8(offset, byte);
    offset += 1;
  }
  writeAscii("data");
  view.setUint32(offset, dataSize, true);
  return new Uint8Array(buffer);
}

function buildChannelPlan(config, layout) {
  const carrier = layoutCarrier(layout);
  return layout.channels.map((id) => {
    const source = config.channels[id] || DEFAULT_CHANNELS[id];
    return {
      id,
      index: carrier.indexOf(id),
      enabled: Boolean(source.enabled),
      gain: clamp(source.volume / 100, 0, 1),
    };
  });
}

// 双声道源 → 各输出声道的分配关系。
// 直达声道只复制同侧：左声道只去 FL / BL / SL，右声道只去 FR / BR / SR，左右互不串音。
// 中置是为通用 5.1/7.1 播放生成的虚拟中置：FC = 0.5·L + 0.5·R（再乘 FC 自己的音量）。
// 只有逻辑声道包含 FC 的 5.1/7.1 会使用它；4.0/4.1/2.x 的 FC 槽保持静音。关闭 FC 即不生成。
const STEREO_COPY = {
  FL: [["L", 1]],
  FR: [["R", 1]],
  FC: [["L", 0.5], ["R", 0.5]],
  LFE: [["L", 0.5], ["R", 0.5]],
  BL: [["L", 1]],
  BR: [["R", 1]],
  SL: [["L", 1]],
  SR: [["R", 1]],
};

// 虚拟低音：只把左右各一半求和后的低频送进 LFE，前置直达声不经过这条支路。
// 100 Hz、两路 Q=0.70710678 的二阶低通级联（四阶 Linkwitz-Riley 响应）：
// 通带增益 0 dB，-6 dB 点在 100 Hz，150 Hz 处约 -15.6 dB，与 150 Hz 硬件分频衔接。
// 高通带增益 ≤1，所以这一路不会抬高峰值；左右同相满幅低频时 LFE 峰值也只是 1.0。
const LFE_LOWPASS_HZ = 100;
const LFE_LOWPASS_Q = Math.SQRT1_2;
const LFE_WARMUP_SECONDS = 1.5;

function makeLfeLowpassSections(sampleRate) {
  const rate = Number(sampleRate) > 0 ? Number(sampleRate) : SAMPLE_RATE;
  const w0 = (2 * Math.PI * LFE_LOWPASS_HZ) / rate;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * LFE_LOWPASS_Q);
  const a0 = 1 + alpha;
  const section = {
    b0: (1 - cos) / 2 / a0,
    b1: (1 - cos) / a0,
    b2: (1 - cos) / 2 / a0,
    a1: (-2 * cos) / a0,
    a2: (1 - alpha) / a0,
  };
  return [section, { ...section }];
}

/**
 * 把解码后的 AudioBuffer 复制成多声道 32-bit IEEE float WAV 数据。
 * 浮点输出不截断超过 ±1.0 的峰值；响度和峰值余量交给 EchoMusic 的浮点播放链处理。
 * 双声道源：按 STEREO_COPY 分配，直达声道同侧复制且不缩放前置；5.1/7.1 的 FC 为虚拟中置；LFE 走独立的 100 Hz 虚拟低音支路。
 * 多声道源：同名声道直通，缺少的声道静音。
 * 每个输出声道只乘自己的音量，没有混响或其他处理。
 *
 * 返回的是从 startFrame 开始的裸 PCM（不带 WAV 头）；WAV 头由流服务按完整时长生成。
 * onChunk(endFrame) 在每个分块写完后回调，用于边渲染边播放。
 */
async function renderMultichannelPcm(audioBuffer, config, options = {}) {
  const startFrame = Math.max(0, Math.floor(Number(options.startFrame) || 0));
  const onProgress = options.onProgress;
  const onChunk = options.onChunk;
  const layout = LAYOUTS[config.layout] || LAYOUTS["5.1"];
  const plan = buildChannelPlan(config, layout);
  const outChannels = layoutOutputChannels(layout);
  const srcChannels = audioBuffer.numberOfChannels;
  const frames = audioBuffer.length;
  const sampleRate = audioBuffer.sampleRate;
  const endFrame = Math.min(frames, Math.max(startFrame, Math.floor(Number(options.endFrame) || frames)));
  const renderFrames = Math.max(0, endFrame - startFrame);
  // output 传入完整曲目的缓冲区时，直接写入对应偏移（用于按需/乱序渲染分块）
  const shared = options.output instanceof Uint8Array;
  const bytes = shared ? options.output : new Uint8Array(renderFrames * outChannels * BYTES_PER_SAMPLE);
  const baseFrame = shared ? Math.max(0, Math.floor(Number(options.outputBaseFrame) || 0)) : startFrame;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (typeof options.onBuffer === "function") options.onBuffer(bytes);

  const sourceCache = new Map();
  const sourceChannel = (index) => {
    if (!sourceCache.has(index)) sourceCache.set(index, audioBuffer.getChannelData(index));
    return sourceCache.get(index);
  };
  const left = sourceChannel(0);
  const right = srcChannels >= 2 ? sourceChannel(1) : left;

  const routes = plan.map((item) => {
    if (!item.enabled || item.gain === 0) return [];
    if (srcChannels <= 2) {
      if (item.id === "LFE") return [{ lfeLowpass: true, coeff: item.gain }];
      return (STEREO_COPY[item.id] || []).map(([side, coeff]) => ({
        data: side === "L" ? left : right,
        coeff: coeff * item.gain,
      }));
    }
    let sourceIndex = -1;
    if (srcChannels === 6) sourceIndex = CHANNEL_ORDER_6.indexOf(item.id);
    else if (srcChannels === 8) sourceIndex = CHANNEL_ORDER_8.indexOf(item.id);
    else if (item.index < srcChannels) sourceIndex = item.index;
    if (sourceIndex >= 0) return [{ data: sourceChannel(sourceIndex), coeff: item.gain }];
    // 多声道源缺少某个声道时保持静音，不额外复制同侧声道，避免叠加抬高音量。
    return [];
  });

  const CHUNK_FRAMES = 32768;
  for (let start = startFrame; start < endFrame; start += CHUNK_FRAMES) {
    if (typeof options.shouldStop === "function" && options.shouldStop()) throw new Error("cancelled");
    const end = Math.min(endFrame, start + CHUNK_FRAMES);
    const count = end - start;
    for (let p = 0; p < plan.length; p += 1) {
      const item = plan[p];
      const route = routes[p];
      if (!route.length) continue;
      if (route.length === 1 && route[0].lfeLowpass) {
        // 低通是有状态的：向前多读 1.5 秒做预热，让按需渲染的分块与整首连续渲染结果一致。
        const sections = makeLfeLowpassSections(sampleRate);
        const state = sections.map(() => ({ z1: 0, z2: 0 }));
        const warmup = Math.min(startFrame, Math.ceil(sampleRate * LFE_WARMUP_SECONDS));
        const filterFrom = startFrame - warmup;
        const coeff = route[0].coeff;
        for (let n = filterFrom; n < end; n += 1) {
          let x = 0.5 * left[n] + 0.5 * right[n];
          for (let s = 0; s < sections.length; s += 1) {
            const sec = sections[s];
            const z = state[s];
            const y = sec.b0 * x + z.z1;
            z.z1 = sec.b1 * x - sec.a1 * y + z.z2;
            z.z2 = sec.b2 * x - sec.a2 * y;
            x = y;
          }
          if (n < startFrame) continue;
          view.setFloat32(((n - baseFrame) * outChannels + item.index) * BYTES_PER_SAMPLE, x * coeff, true);
        }
        continue;
      }
      for (let i = 0; i < count; i += 1) {
        let value = 0;
        for (let r = 0; r < route.length; r += 1) {
          value += route[r].data[start + i] * route[r].coeff;
        }
        view.setFloat32((((start - baseFrame) + i) * outChannels + item.index) * BYTES_PER_SAMPLE, value, true);
      }
    }

    if (typeof onProgress === "function") onProgress(end / frames);
    if (typeof onChunk === "function") onChunk(end);
    await yieldToMain();
  }

  return {
    bytes,
    channels: outChannels,
    frames,
    startFrame,
    endFrame,
    sampleRate,
    sourceChannels: srcChannels,
    layout: layout.id,
  };
}

const NATIVE_DECODE_RATES = new Set([8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000, 88200, 96000]);

/** 读取无损容器的原始采样率，避免 decodeAudioData 先重采样到 48 kHz 再做声道复制。 */
function detectSourceSampleRate(arrayBuffer) {
  try {
    const bytes = new Uint8Array(arrayBuffer, 0, Math.min(44, arrayBuffer.byteLength));
    const tag = (start, end) => String.fromCharCode(...bytes.subarray(start, end));
    if (bytes.length >= 42 && tag(0, 4) === "fLaC") {
      // FLAC STREAMINFO: 20-bit sample rate starts at byte 18.
      const rate = (bytes[18] << 12) | (bytes[19] << 4) | (bytes[20] >> 4);
      if (NATIVE_DECODE_RATES.has(rate)) return rate;
    }
    if (bytes.length >= 44 && tag(0, 4) === "RIFF" && tag(8, 12) === "WAVE") {
      const rate = new DataView(arrayBuffer, 0, 44).getUint32(24, true);
      if (NATIVE_DECODE_RATES.has(rate)) return rate;
    }
  } catch {
    /* 非标准容器用默认解码率 */
  }
  return SAMPLE_RATE;
}

async function decodeAudio(arrayBuffer) {
  const Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!Offline) throw new Error("当前环境不支持 Web Audio 解码");
  const preferred = detectSourceSampleRate(arrayBuffer);
  if (preferred === SAMPLE_RATE) return await new Offline(2, 1, SAMPLE_RATE).decodeAudioData(arrayBuffer);
  const backup = arrayBuffer.slice(0);
  try {
    // 保持源采样率，省掉解码阶段的 44.1→48 kHz 重采样；原生引擎会按输出设备采样率统一播放。
    return await new Offline(2, 1, preferred).decodeAudioData(arrayBuffer);
  } catch (error) {
    console.warn("[echo-multichannel] native-rate decode failed, falling back to 48 kHz:", preferred, error);
    return await new Offline(2, 1, SAMPLE_RATE).decodeAudioData(backup);
  }
}

// ---------------------------------------------------------------------------
// 运行时
// ---------------------------------------------------------------------------

let ctxRef = null;
let state = null;
let hostSnapshot = null;
let styleDispose = null;
let unregisterTransform = null;
let pageRegistered = false;
let settingsRegistered = false;
let saveTimer = 0;
let dirtyTimer = 0;
let autoApplyTimer = 0;
let autoApplying = false;
let toneTimer = 0;
let toneGeneration = 0;
let toneActive = false;
let toneSavedPlayback = null;
let toneRestorePromise = null;
let webOrigin = "";
let webReady = false;
let streamSeq = 0;
let unsubscribers = [];
let debugApi = null;
let trackSourcesLoaded = false;
let trackSourcesSaveTimer = 0;
let prefetchTimer = 0;
let prefetchGeneration = 0;
let prefetchInfo = { state: "idle", title: "", url: "", ms: 0 };

/** 原始音源地址映射：trackId -> 未被宿主替换前的 URL（刷新页面后用于重新生成多声道流）。 */
const trackSources = new Map();
/** 每个曲目最近一次解析拿到的响度信息，重放 preResolved 时要一并还给宿主做响度归一化。 */
const trackLoudness = new Map();

/** @type {Map<string, any>} 正在播放/渲染的虚拟 WAV 流 */
const streams = new Map();
/** @type {Map<string, any>} 刚退役的流：停止承接新连接，但在宽限期内让已开始的读取正常收尾 */
const retiredStreams = new Map();
const retiredStreamTimers = new Map();
/** @type {Map<string, Promise<any>>} */
const pendingJobs = new Map();
/** @type {Map<string, {buffer: AudioBuffer, at: number}>} 解码缓存，避免调音量时重新解码 */
const decodedCache = new Map();
const DECODE_CACHE_LIMIT = 2;
const DECODED_CACHE_BYTES_LIMIT = 320 * 1024 * 1024;
/** @type {Map<string, Promise<AudioBuffer>>} 同一音源的并发解码合并，预取与正式切歌不重复下载解码 */
const decodeJobs = new Map();
/** 压缩源字节暂存：只用于预取下一首的下载→解码交接，解码完成后立即释放。 */
const rawSourceCache = new Map();
const RAW_CACHE_LIMIT = 2;
const RAW_CACHE_BYTES_LIMIT = 120 * 1024 * 1024;
let prefetchAbort = null;
let streamCancelGeneration = 0;
let mediaEpoch = 0;

function isActive() {
  return Boolean(state && state.config.enabled && webReady);
}

function setRuntime(patch) {
  if (!state) return;
  Object.assign(state.runtime, patch);
}

function streamKeyFor(url, config) {
  return [url, config.layout, JSON.stringify(config.channels)].join("|");
}

function findStreamByKey(key) {
  for (const entry of streams.values()) {
    if (entry.key === key) return entry;
  }
  return null;
}

function pruneStreams() {
  if (streams.size <= STREAM_KEEP) return;
  const sorted = [...streams.values()].sort((a, b) => a.createdAt - b.createdAt);
  while (sorted.length > STREAM_KEEP) {
    const oldest = sorted.shift();
    if (oldest) retireStream(oldest);
  }
}

function createStreamEntry(key, title) {
  const id = String(++streamSeq);
  const entry = {
    id,
    key,
    url: `${webOrigin}/stream/${id}.wav`,
    title: title || "",
    createdAt: Date.now(),
    header: null,
    data: null,
    meta: null,
    startFrame: 0,
    dataStartByte: 0,
    totalBytes: 0,
    readyByte: 0,
    waiters: [],
    error: null,
  };
  streams.set(id, entry);
  pruneStreams();
  return entry;
}

function markStreamReady(entry, readyByte) {
  if (!entry) return;
  entry.readyByte = Math.max(entry.readyByte, readyByte);
  for (let i = entry.waiters.length - 1; i >= 0; i -= 1) {
    const waiter = entry.waiters[i];
    if (entry.error) {
      waiter.reject(entry.error);
      entry.waiters.splice(i, 1);
    } else if (waiter.endByte <= entry.readyByte) {
      waiter.resolve();
      entry.waiters.splice(i, 1);
    }
  }
}

function failStream(entry, error) {
  if (!entry) return;
  entry.error = error instanceof Error ? error : new Error(String(error));
  for (const waiter of entry.waiters.splice(0)) waiter.reject(entry.error);
}

function cancelStreamEntry(entry, reason = "cancelled") {
  if (!entry) return;
  entry.cancelled = true;
  if (entry.chunkData) entry.chunkData.clear();
  entry.data = null;
  failStream(entry, new Error(reason));
}

/** 先停止分配新连接，不打断已经开始传输的 HTTP 响应，避免原生播放器重连时把正常切轨误报为 I/O 错误。 */
function retireStream(entry) {
  if (!entry || entry.cancelled) return;
  if (streams.get(entry.id) === entry) streams.delete(entry.id);
  if (retiredStreams.get(entry.id) === entry) return;
  entry.retired = true;
  retiredStreams.set(entry.id, entry);
  const oldTimer = retiredStreamTimers.get(entry.id);
  if (oldTimer) clearTimeout(oldTimer);
  const timer = setTimeout(() => {
    retiredStreamTimers.delete(entry.id);
    if (retiredStreams.get(entry.id) === entry) {
      retiredStreams.delete(entry.id);
      cancelStreamEntry(entry, "stream retired");
    }
  }, RETIRED_STREAM_GRACE_MS);
  if (timer && typeof timer.unref === "function") timer.unref();
  retiredStreamTimers.set(entry.id, timer);
  while (retiredStreams.size > RETIRED_STREAM_KEEP) {
    const oldestId = retiredStreams.keys().next().value;
    const oldest = retiredStreams.get(oldestId);
    retiredStreams.delete(oldestId);
    const pendingTimer = retiredStreamTimers.get(oldestId);
    if (pendingTimer) clearTimeout(pendingTimer);
    retiredStreamTimers.delete(oldestId);
    cancelStreamEntry(oldest, "stream retired");
  }
}

function releaseStreamsExcept(keepUrl) {
  for (const entry of [...streams.values()]) {
    if (keepUrl && entry.url === keepUrl) continue;
    retireStream(entry);
  }
}

function cancelAllStreams() {
  streamCancelGeneration += 1;
  for (const timer of retiredStreamTimers.values()) clearTimeout(timer);
  retiredStreamTimers.clear();
  for (const entry of streams.values()) cancelStreamEntry(entry);
  for (const entry of retiredStreams.values()) cancelStreamEntry(entry);
  streams.clear();
  retiredStreams.clear();
  pendingJobs.clear();
}

function waitForStream(entry, endByte) {
  if (entry.error) return Promise.reject(entry.error);
  if (entry.readyByte >= endByte) return Promise.resolve();
  return new Promise((resolve, reject) => {
    entry.waiters.push({ endByte, resolve, reject });
  });
}

/**
 * 按虚拟 WAV 文件布局读取：头 + 整首音频数据。
 * 分块还没渲染到的位置会按需现场渲染（往回拖、跳着拖都能立刻取到真实音频），
 * 只有旧式测试条目才走 readyByte 水位线等待。
 */
function copyRenderedChunks(out, rendered, firstChunk, start, end, dataStartByte, chunkBytes) {
  for (let index = 0; index < rendered.length; index += 1) {
    const buf = rendered[index];
    if (!buf) continue;
    const chunkStartByte = dataStartByte + (firstChunk + index) * chunkBytes;
    const from = Math.max(start, chunkStartByte);
    const to = Math.min(end, chunkStartByte + buf.length - 1);
    if (to >= from) out.set(buf.subarray(from - chunkStartByte, to - chunkStartByte + 1), from - start);
  }
}

async function readStreamBytes(entry, start, end) {
  if (entry.error) throw entry.error;
  if (entry.cancelled) throw new Error("stream cancelled");
  let rendered = null;
  if (typeof entry.renderChunk === "function" && end >= entry.dataStartByte) {
    const firstChunk = Math.floor(Math.max(0, start - entry.dataStartByte) / entry.chunkBytes);
    const lastChunk = Math.floor(Math.max(0, end - entry.dataStartByte) / entry.chunkBytes);
    const tasks = [];
    for (let index = firstChunk; index <= lastChunk; index += 1) tasks.push(entry.renderChunk(index));
    rendered = await Promise.all(tasks);
  } else {
    await waitForStream(entry, end + 1);
  }
  const length = end - start + 1;
  const out = new Uint8Array(length);
  if (start < WAV_HEADER_SIZE && entry.header) {
    const count = Math.min(end + 1, WAV_HEADER_SIZE) - start;
    out.set(entry.header.subarray(start, start + count), 0);
  }
  if (rendered) {
    const firstChunk = Math.floor(Math.max(0, start - entry.dataStartByte) / entry.chunkBytes);
    copyRenderedChunks(out, rendered, firstChunk, start, end, entry.dataStartByte, entry.chunkBytes);
  } else if (end >= entry.dataStartByte && entry.data) {
    const from = Math.max(start, entry.dataStartByte);
    const srcStart = from - entry.dataStartByte;
    const srcEnd = end - entry.dataStartByte;
    out.set(entry.data.subarray(srcStart, srcEnd + 1), from - start);
  }
  return out;
}

async function handleStreamRequest(request) {
  const rawPath = String(request.path || request.url || "/").split("?")[0];
  const match = /^\/stream\/([A-Za-z0-9_-]+)(?:\.wav)?$/.exec(rawPath);
  if (!match) {
    return {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8" },
      body: "Echo Multichannel: stream not found",
    };
  }
  const entry = streams.get(match[1]) || retiredStreams.get(match[1]);
  if (!entry || entry.cancelled) {
    return {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8" },
      body: "Echo Multichannel: stream expired",
    };
  }

  const headers = {};
  for (const key of Object.keys(request.headers || {})) {
    headers[key.toLowerCase()] = request.headers[key];
  }
  const method = String(request.method || "GET").toUpperCase();
  const total = entry.totalBytes;
  const range = headers.range;

  if (method === "OPTIONS") {
    return {
      status: 204,
      headers: {
        "accept-ranges": "bytes",
        "access-control-allow-origin": "*",
        "access-control-allow-headers": "range",
      },
      body: new Uint8Array(0),
    };
  }

  let start = 0;
  let end = total - 1;
  let partial = false;
  if (range) {
    const parsed = /bytes=(\d*)-(\d*)/.exec(String(range));
    if (parsed) {
      if (parsed[1] === "" && parsed[2] !== "") {
        start = Math.max(0, total - parseInt(parsed[2], 10));
        end = total - 1;
      } else {
        if (parsed[1] !== "") start = parseInt(parsed[1], 10);
        if (parsed[2] !== "") end = parseInt(parsed[2], 10);
      }
      partial = true;
    }
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || end < start) {
    return {
      status: 416,
      headers: { "content-range": `bytes */${total}`, "accept-ranges": "bytes" },
      body: new Uint8Array(0),
    };
  }
  if (end >= total) end = total - 1;
  // Several smaller responses keep each renderer callback short; the native reader simply asks for the next Range.
  const responseBytes = Math.min(MAX_STREAM_CHUNK, (entry.chunkBytes || MAX_STREAM_CHUNK) * MAX_RESPONSE_CHUNKS);
  const limit = start + responseBytes - 1;
  if (end > limit) end = limit;
  if (end < total - 1) partial = true;

  const responseHeaders = {
    "content-type": "audio/wav",
    "accept-ranges": "bytes",
    "cache-control": "no-store",
    "access-control-allow-origin": "*",
    "content-length": String(end - start + 1),
  };
  if (partial) responseHeaders["content-range"] = `bytes ${start}-${end}/${total}`;

  if (method === "HEAD") {
    return { status: 200, headers: { ...responseHeaders, "content-length": String(total) }, body: new Uint8Array(0) };
  }
  let body;
  try {
    body = await readStreamBytes(entry, start, end);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn("[echo-multichannel] stream read failed:", { id: entry.id, start, end, message });
    return {
      status: 500,
      headers: { "content-type": "text/plain; charset=utf-8" },
      body: `Echo Multichannel: ${message}`,
    };
  }
  return {
    status: partial ? 206 : 200,
    headers: responseHeaders,
    body,
  };
}

async function ensureWebServer() {
  if (webReady) return true;
  try {
    const result = await ctxRef.webServer.listen(async (request) => await handleStreamRequest(request));
    if (!result || !result.ok) {
      throw new Error(result && result.error ? result.error : "本地流服务启动失败");
    }
    webOrigin = result.origin || `http://${result.host}:${result.port}`;
    webReady = true;
    return true;
  } catch (error) {
    setRuntime({ status: "error", message: `本地流服务不可用：${error instanceof Error ? error.message : String(error)}` });
    return false;
  }
}

function rawCacheTotalBytes() {
  let total = 0;
  for (const entry of rawSourceCache.values()) total += entry.bytes;
  return total;
}

function rememberRawSource(url, data) {
  const bytes = data && typeof data.byteLength === "number" ? data.byteLength : 0;
  if (!bytes) return;
  if (rawSourceCache.has(url)) rawSourceCache.delete(url);
  // 缓存保留原始压缩字节；调用方拿独立副本，decodeAudioData 转移所有权时不会带走缓存。
  rawSourceCache.set(url, { data: data.slice(0), bytes, at: Date.now() });
  while (rawSourceCache.size > RAW_CACHE_LIMIT || rawCacheTotalBytes() > RAW_CACHE_BYTES_LIMIT) {
    const oldest = rawSourceCache.keys().next().value;
    if (!oldest || oldest === url) break;
    rawSourceCache.delete(oldest);
  }
}

function abortedError() {
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
}

async function fetchSourceBytes(url, options = {}) {
  const target = String(url || "");
  const signal = options.signal || null;
  const cache = options.cache !== false;
  if (!target) throw new Error("音源地址为空");
  if (signal && signal.aborted) throw abortedError();
  const cachedRaw = rawSourceCache.get(target);
  if (cachedRaw) {
    cachedRaw.at = Date.now();
    return cachedRaw.data.slice(0);
  }
  if (target.startsWith("file:")) {
    const response = await fetch(target, { signal });
    if (!response.ok) throw new Error(`读取本地音频失败（${response.status}）`);
    const data = await response.arrayBuffer();
    if (signal && signal.aborted) throw abortedError();
    if (cache) rememberRawSource(target, data);
    return data;
  }
  if (!/^https?:/i.test(target)) throw new Error("暂不支持该音源协议");
  let lastError = null;
  try {
    const response = await fetch(target, { cache: "no-store", signal });
    if (response.ok) {
      const data = await response.arrayBuffer();
      if (signal && signal.aborted) throw abortedError();
      if (cache) rememberRawSource(target, data);
      return data;
    }
    lastError = new Error(`下载音频失败（HTTP ${response.status}）`);
  } catch (error) {
    if ((signal && signal.aborted) || (error && error.name === "AbortError")) throw error;
    lastError = error;
  }
  if (signal && signal.aborted) throw abortedError();
  try {
    const response = await ctxRef.net.request({
      url: target,
      method: "GET",
      responseType: "arrayBuffer",
      timeoutMs: 0,
      maxResponseBytes: 0,
      maxRedirects: 8,
    });
    if (signal && signal.aborted) throw abortedError();
    if (response && response.status >= 200 && response.status < 300 && response.data) {
      if (cache) rememberRawSource(target, response.data);
      return response.data;
    }
    lastError = new Error(`下载音频失败（HTTP ${response ? response.status : "?"}）`);
  } catch (error) {
    if ((signal && signal.aborted) || (error && error.name === "AbortError")) throw error;
    lastError = error;
  }
  throw lastError instanceof Error ? lastError : new Error("下载音频失败");
}

function decodedBufferBytes(buffer) {
  return buffer ? buffer.length * buffer.numberOfChannels * 4 : 0;
}

function decodedCacheTotalBytes() {
  let total = 0;
  for (const entry of decodedCache.values()) total += decodedBufferBytes(entry.buffer);
  return total;
}

function clearMediaCaches() {
  mediaEpoch += 1;
  decodedCache.clear();
  rawSourceCache.clear();
  decodeJobs.clear();
}

/** 解码并缓存音源；当前曲目直接下载解码，预取暂存的压缩字节在交接后立即释放。 */
async function getDecodedAudio(url, options = {}) {
  const cached = decodedCache.get(url);
  if (cached) {
    cached.at = Date.now();
    return cached.buffer;
  }
  const running = decodeJobs.get(url);
  if (running) {
    try {
      return await running;
    } catch (error) {
      // 正式切到正在预取的曲目时，预取可能刚被取消（下载被 Abort）。正式请求自己重试一次，不能跟着预取失败。
      if (error && error.name === "AbortError") {
        await Promise.resolve();
        return await getDecodedAudio(url, {});
      }
      throw error;
    }
  }
  const epoch = mediaEpoch;
  const job = (async () => {
    let arrayBuffer;
    const staged = rawSourceCache.get(url);
    if (staged) {
      // 预取已经下载好压缩源：把所有权直接交给解码器，不再复制一份。
      rawSourceCache.delete(url);
      arrayBuffer = staged.data;
    } else {
      arrayBuffer = await fetchSourceBytes(url, { cache: false, signal: options.signal });
    }
    if (options.signal && options.signal.aborted) throw abortedError();
    const buffer = await decodeAudio(arrayBuffer);
    if ((options.signal && options.signal.aborted) || epoch !== mediaEpoch) throw abortedError();
    decodedCache.set(url, { buffer, at: Date.now() });
    while (
      decodedCache.size > DECODE_CACHE_LIMIT ||
      (decodedCache.size > 1 && decodedCacheTotalBytes() > DECODED_CACHE_BYTES_LIMIT)
    ) {
      let oldestKey = null;
      let oldestAt = Infinity;
      for (const [key, value] of decodedCache) {
        if (value.at < oldestAt) {
          oldestAt = value.at;
          oldestKey = key;
        }
      }
      if (!oldestKey || oldestKey === url) break;
      decodedCache.delete(oldestKey);
    }
    // 压缩源只是下载→解码的交接缓冲。保留它会和整首 PCM 重复占几百 MB。
    rawSourceCache.delete(url);
    return buffer;
  })();
  decodeJobs.set(url, job);
  try {
    return await job;
  } finally {
    if (decodeJobs.get(url) === job) decodeJobs.delete(url);
  }
}

/** 按当前播放队列规则挑选最可能马上播放的一首；只做预取，不改变播放状态。 */
function pickNextTrackForPrefetch() {
  try {
    const store = ctxRef && ctxRef.stores && ctxRef.stores.player;
    if (!store) return null;
    const playlist = Array.isArray(store.currentPlaylist) ? store.currentPlaylist : [];
    if (!playlist.length) return null;
    const currentId = String(store.currentTrackId || "");
    const currentIndex = playlist.findIndex((track) => String(track.id) === currentId);
    if (currentIndex < 0) return null;
    const mode = String(store.playMode || "list");
    if (mode === "single") return null;
    if (mode === "random") {
      const queue = Array.isArray(store.shuffleQueue) ? store.shuffleQueue : [];
      for (const index of queue) {
        const track = playlist[index];
        if (track && String(track.id) !== currentId) return track;
      }
      // 随机队列还没生成时宿主自己也不知道下一首；宁可这次不预取，也不凭猜测解码一整首无关音乐。
      return null;
    }
    const nextIndex = currentIndex + 1;
    if (nextIndex >= playlist.length) return null;
    return playlist[nextIndex] || null;
  } catch {
    return null;
  }
}

function originalUrlForTrack(track) {
  if (!track) return "";
  const id = String(track.id || "");
  const mapped = id ? trackSources.get(id) : "";
  const raw = mapped || (typeof track.audioUrl === "string" ? track.audioUrl : "");
  if (!raw || isOwnStreamUrl(raw)) return "";
  return /^(https?:|file:)/i.test(raw) ? raw : "";
}

/** 按概率顺序列出接下来可能播放的曲目；随机队列未生成时覆盖所有候选，只预取压缩字节。 */
function pickPrefetchCandidates() {
  try {
    const store = ctxRef && ctxRef.stores && ctxRef.stores.player;
    if (!store) return [];
    const playlist = Array.isArray(store.currentPlaylist) ? store.currentPlaylist : [];
    const currentId = String(store.currentTrackId || "");
    const currentIndex = playlist.findIndex((track) => String(track.id) === currentId);
    if (currentIndex < 0) return [];
    const mode = String(store.playMode || "list");
    if (mode === "single") return [];
    const out = [];
    const seen = new Set();
    const add = (track) => {
      if (!track) return;
      const id = String(track.id || "");
      if (!id || id === currentId || seen.has(id)) return;
      seen.add(id);
      out.push(track);
    };
    if (mode === "random") {
      const queue = Array.isArray(store.shuffleQueue) ? store.shuffleQueue : [];
      for (const index of queue) add(playlist[index]);
      const played = store.shufflePlayed instanceof Set ? store.shufflePlayed : new Set();
      playlist.forEach((track, index) => { if (!played.has(index)) add(track); });
      playlist.forEach((track) => add(track));
    } else {
      for (let i = currentIndex + 1; i < playlist.length; i += 1) add(playlist[i]);
      for (let i = 0; i < currentIndex; i += 1) add(playlist[i]);
    }
    return out.slice(0, RAW_CACHE_LIMIT);
  } catch {
    return [];
  }
}

function isHostPlaying() {
  try {
    return Boolean(ctxRef && ctxRef.stores && ctxRef.stores.player && ctxRef.stores.player.isPlaying);
  } catch {
    return false;
  }
}

/**
 * 只在真正播放时、只预取最可能的下一首。
 * 旧版一次下载队列里 8 首并解码 2 首，会把渲染器撑到几百 MB，并和当前曲目抢网络 / CPU。
 */
async function prefetchNextTrack(generation) {
  if (generation !== prefetchGeneration || !isActive() || !isHostPlaying()) return;
  const predicted = pickNextTrackForPrefetch();
  if (!predicted) {
    prefetchInfo = { state: "idle", title: "", url: "", ms: 0 };
    return;
  }
  const predictedId = String((predicted && predicted.id) || "");
  let predictedUrl = originalUrlForTrack(predicted);
  const startedAt = performance.now();
  const title = String(predicted.title || predicted.name || "");
  const stale = () => generation !== prefetchGeneration || !isActive() || !isHostPlaying();
  if (!predictedUrl && predictedId) {
    // 新队列里的曲目在真正播放前 audioUrl 还是空的；只做只读解析拿到地址，不切歌、不改播放状态。
    try {
      const resolved = await ctxRef.stores.player.resolveAudioUrl(predicted);
      if (stale()) return;
      const candidateUrl = resolved && typeof resolved.url === "string" ? resolved.url : "";
      if (candidateUrl && !isOwnStreamUrl(candidateUrl) && /^(https?:|file:)/i.test(candidateUrl)) {
        predictedUrl = candidateUrl;
        rememberTrackSource(predictedId, candidateUrl);
      }
    } catch (error) {
      console.warn("[echo-multichannel] next-track URL prefetch failed:", error);
    }
  }
  if (!predictedUrl || stale()) return;
  const controller = new AbortController();
  prefetchAbort = controller;
  prefetchInfo = { state: "loading", title, url: predictedUrl, ms: 0, raw: rawSourceCache.size, decoded: decodedCache.has(predictedUrl) };
  try {
    if (decodedCache.has(predictedUrl)) {
      decodedCache.get(predictedUrl).at = Date.now();
    } else {
      // 预取与正式切歌共享同一个 decodeJobs Promise；正式请求不会重复下载解码。
      await getDecodedAudio(predictedUrl, { signal: controller.signal });
    }
    if (stale()) return;
    prefetchInfo = {
      state: "ready",
      title,
      url: predictedUrl,
      ms: Math.round(performance.now() - startedAt),
      raw: rawSourceCache.size,
      decoded: decodedCache.has(predictedUrl),
    };
  } catch (error) {
    rawSourceCache.delete(predictedUrl);
    if (error && error.name === "AbortError") return;
    if (stale()) return;
    console.warn("[echo-multichannel] next-track prefetch failed:", error);
    prefetchInfo = { state: "error", title, url: predictedUrl, ms: Math.round(performance.now() - startedAt), raw: rawSourceCache.size, decoded: false };
  } finally {
    if (prefetchAbort === controller) prefetchAbort = null;
  }
}

function scheduleNextTrackPrefetch(delay = PREFETCH_DELAY_MS) {
  clearTimeout(prefetchTimer);
  prefetchTimer = 0;
  const generation = ++prefetchGeneration;
  if (prefetchAbort) {
    try {
      prefetchAbort.abort();
    } catch {
      /* ignore */
    }
    prefetchAbort = null;
  }
  if (!isActive() || !isHostPlaying()) {
    prefetchInfo = { state: "idle", title: "", url: "", ms: 0 };
    return;
  }
  prefetchInfo = { state: "waiting", title: "", url: "", ms: 0 };
  prefetchTimer = setTimeout(() => {
    prefetchTimer = 0;
    void prefetchNextTrack(generation);
  }, delay);
}

function cancelNextTrackPrefetch() {
  clearTimeout(prefetchTimer);
  prefetchTimer = 0;
  prefetchGeneration += 1;
  if (prefetchAbort) {
    try {
      prefetchAbort.abort();
    } catch {
      /* ignore */
    }
    prefetchAbort = null;
  }
  rawSourceCache.clear();
  prefetchInfo = { state: "idle", title: "", url: "", ms: 0 };
}

/**
 * 为一个音源准备多声道 WAV 流：解码完成后立刻返回可播放的 URL，
 * PCM 在后台边复制边写入，播放器读到哪就等到哪，不再整首等待。
 */
async function prepareStream(url, track, overrideConfig, options = {}) {
  if (!webReady) {
    const ok = await ensureWebServer();
    if (!ok) throw new Error("本地流服务不可用");
  }
  const config = plain(overrideConfig || state.config);
  const startTime = Math.max(0, Number(options.startTime) || 0);
  // 同一个音源+同一套声道设置共用一个完整流的缓存，与开始播放的位置无关。
  const key = streamKeyFor(url, config);
  const existing = findStreamByKey(key);
  if (existing) {
    existing.createdAt = Date.now();
    setRuntime({
      streamKey: key,
      streamUrl: existing.url,
      status: "ready",
      progress: 100,
      message: `已复用 ${config.layout} 多声道流`,
      meta: existing.meta,
      dirty: false,
    });
    scheduleNextTrackPrefetch();
    return existing;
  }
  if (pendingJobs.has(key)) return await pendingJobs.get(key);

  const job = (async () => {
    const lifecycle = streamCancelGeneration;
    const startedAt = performance.now();
    setRuntime({
      status: "decode",
      progress: 10,
      message: "正在读取并解码音源…",
      error: "",
      streamKey: key,
      meta: null,
    });
    const audioBuffer = await getDecodedAudio(url);
    if (lifecycle !== streamCancelGeneration || !state || !state.config.enabled) throw new Error("cancelled");
    // 流始终从第 0 帧开始（WAV 头覆盖整首）。不再后台整首预渲染：
    // 播放器读到哪一块、进度条拖到哪一块，HTTP 读流时才现场生成那一块。
    // 这样切歌只需下载、解码和很小的首块生成，也不会有一整首 PCM 的常驻内存。
    const startFrame = Math.max(0, Math.min(audioBuffer.length, Math.floor(startTime * audioBuffer.sampleRate)));
    const layout = LAYOUTS[config.layout] || LAYOUTS["5.1"];
    const outChannels = layoutOutputChannels(layout);
    const frames = audioBuffer.length;
    const sampleRate = audioBuffer.sampleRate;
    const sourceChannels = audioBuffer.numberOfChannels;
    const mixLabel = sourceChannels > 2 ? `正在按 ${sourceChannels} 声道原源直通…` : `正在复制到 ${config.layout}…`;

    const chunkFrames = CHUNK_FRAMES;
    const chunkBytes = chunkFrames * outChannels * BYTES_PER_SAMPLE;
    const chunkCount = Math.max(1, Math.ceil(frames / chunkFrames));
    const renderedOnce = new Uint8Array(chunkCount);
    /** 有界 LRU：只保留最近读过的分块，长期播放不会把整首多声道 PCM 越攒越大。 */
    const chunkData = new Map();
    const chunkJobs = new Map();
    let renderedFrames = 0;

    const entry = createStreamEntry(key, (track && (track.title || track.name)) || "");
    entry.startFrame = 0;
    entry.dataStartByte = WAV_HEADER_SIZE;
    entry.totalBytes = WAV_HEADER_SIZE + frames * outChannels * BYTES_PER_SAMPLE;
    entry.header = makeWavHeader(outChannels, layout.mask, frames, sampleRate);
    entry.chunkFrames = chunkFrames;
    entry.chunkBytes = chunkBytes;
    entry.chunkCount = chunkCount;
    entry.chunkData = chunkData;
    entry.meta = {
      channels: outChannels,
      frames,
      sampleRate,
      sourceChannels,
      layout: layout.id,
      duration: frames / sampleRate,
      bytes: entry.totalBytes,
      title: (track && (track.title || track.name)) || "",
    };
    entry.readyByte = entry.totalBytes;
    setRuntime({
      streamKey: key,
      streamUrl: entry.url,
      status: "ready",
      progress: 0,
      message: mixLabel,
      meta: entry.meta,
      dirty: false,
    });

    const rememberRenderedChunk = (index, bytes) => {
      chunkData.delete(index);
      chunkData.set(index, bytes);
      while (chunkData.size > CHUNK_CACHE_LIMIT) {
        const oldest = chunkData.keys().next().value;
        if (oldest === index) break;
        chunkData.delete(oldest);
      }
    };
    // 返回分块本身，HTTP 响应直接引用已完成的缓冲；即使随后 LRU 回收了旧分块，当前读取也不会拿到空洞。
    const renderChunk = (index) => {
      if (index < 0 || index >= chunkCount) return Promise.resolve(null);
      const cached = chunkData.get(index);
      if (cached) {
        chunkData.delete(index);
        chunkData.set(index, cached);
        return Promise.resolve(cached);
      }
      if (chunkJobs.has(index)) return chunkJobs.get(index);
      const task = (async () => {
        const from = index * chunkFrames;
        const to = Math.min(frames, from + chunkFrames);
        let bytes = null;
        let lastError = null;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          if (entry.cancelled) throw new Error("cancelled");
          try {
            bytes = new Uint8Array((to - from) * outChannels * BYTES_PER_SAMPLE);
            await renderMultichannelPcm(audioBuffer, config, {
              startFrame: from,
              endFrame: to,
              output: bytes,
              outputBaseFrame: from,
              shouldStop: () => Boolean(entry.cancelled),
            });
            break;
          } catch (error) {
            lastError = error;
            bytes = null;
            if (entry.cancelled || attempt === 1) throw error;
            // 给界面与音频线程一个空隙后重试一次，瞬时错误不直接变成宿主 FFmpeg 的 I/O 失败。
            await sleep(0);
          }
        }
        if (!bytes) throw lastError || new Error("empty audio chunk");
        if (entry.cancelled) throw new Error("cancelled");
        rememberRenderedChunk(index, bytes);
        if (!renderedOnce[index]) {
          renderedOnce[index] = 1;
          renderedFrames += to - from;
          if (state && state.runtime.streamKey === key) {
            const pct = Math.round((renderedFrames / frames) * 100);
            setRuntime({ progress: pct, message: pct >= 100 ? `${config.layout} 实时复制已就绪` : `${mixLabel} ${pct}%` });
          }
        }
        return bytes;
      })();
      chunkJobs.set(index, task);
      task.catch(() => {}).then(() => {
        if (chunkJobs.get(index) === task) chunkJobs.delete(index);
      });
      return task;
    };
    entry.renderChunk = renderChunk;
    entry.meta.elapsedMs = Math.round(performance.now() - startedAt);
    setRuntime({ status: "ready", progress: 0, message: `${config.layout} 实时复制已就绪`, meta: entry.meta });
    scheduleNextTrackPrefetch();
    return entry;
  })();

  pendingJobs.set(key, job);
  try {
    return await job;
  } catch (error) {
    if (!(error instanceof Error && error.message === "cancelled")) {
      setRuntime({
        status: "error",
        progress: 0,
        message: `多声道处理失败，已回退立体声：${error instanceof Error ? error.message : String(error)}`,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    throw error;
  } finally {
    pendingJobs.delete(key);
  }
}

// ---------------------------------------------------------------------------
// 宿主设置与音源接管
// ---------------------------------------------------------------------------

function registerTransform() {
  if (unregisterTransform) return;
  unregisterTransform = ctxRef.player.audioSource.register({
    id: "multichannel-upmix",
    order: 100,
    match({ track }) {
      return isActive();
    },
    async transform({ track, source }) {
      if (!isActive()) return null;
      const url = source && source.url;
      if (!url) return null;
      if (isOwnStreamUrl(url)) return null;
      if (track && track.id) {
        rememberTrackSource(String(track.id), url);
        rememberTrackLoudness(String(track.id), source && source.loudness);
      }
      try {
        const entry = await prepareStream(url, track);
        if (!entry) return null;
        return {
          url: entry.url,
          urls: [entry.url],
          loudness: (source && source.loudness) || null,
          quality: source && source.quality,
          effect: source && source.effect,
          sourceKind: source && source.sourceKind,
        };
      } catch (error) {
        console.warn("[echo-multichannel] transform failed:", error);
        return null;
      }
    },
  });
}

async function loadTrackSources() {
  if (trackSourcesLoaded) return;
  trackSourcesLoaded = true;
  try {
    const saved = await ctxRef.storage.get("trackSources");
    if (saved && typeof saved === "object") {
      for (const [id, url] of Object.entries(saved)) {
        if (typeof url === "string" && !trackSources.has(id)) trackSources.set(id, url);
      }
    }
    const savedLoudness = await ctxRef.storage.get("trackLoudness");
    if (savedLoudness && typeof savedLoudness === "object") {
      for (const [id, value] of Object.entries(savedLoudness)) {
        if (value && typeof value === "object" && !trackLoudness.has(id)) trackLoudness.set(id, value);
      }
    }
  } catch (error) {
    console.warn("[echo-multichannel] load track sources failed:", error);
  }
}

function scheduleTrackSourcesSave() {
  clearTimeout(trackSourcesSaveTimer);
  trackSourcesSaveTimer = setTimeout(() => {
    try {
      const entries = [...trackSources.entries()].slice(-40);
      ctxRef?.storage.set("trackSources", Object.fromEntries(entries)).catch(() => {});
      const loudnessEntries = [...trackLoudness.entries()].slice(-40);
      ctxRef?.storage.set("trackLoudness", Object.fromEntries(loudnessEntries)).catch(() => {});
    } catch {
      /* ignore */
    }
  }, 200);
}

function rememberTrackSource(trackId, url) {
  if (!trackId || !url) return;
  if (isOwnStreamUrl(url)) return;
  if (trackSources.get(trackId) === url) return;
  trackSources.set(trackId, url);
  scheduleTrackSourcesSave();
}

function rememberTrackLoudness(trackId, loudness) {
  if (!trackId || !loudness || typeof loudness !== "object") return;
  if (!Number.isFinite(Number(loudness.lufs))) return;
  const prev = trackLoudness.get(trackId);
  if (prev && prev.lufs === loudness.lufs && prev.peak === loudness.peak && prev.gain === loudness.gain) return;
  trackLoudness.set(trackId, {
    lufs: Number(loudness.lufs),
    gain: Number.isFinite(Number(loudness.gain)) ? Number(loudness.gain) : 0,
    peak: loudness.peak == null ? null : Number(loudness.peak),
  });
  scheduleTrackSourcesSave();
}

function isOwnStreamUrl(url) {
  if (!url) return false;
  if (webOrigin && url.startsWith(webOrigin)) return true;
  return /^http:\/\/(127\.0\.0\.1|localhost):\d+\/stream\/[A-Za-z0-9_-]+\.wav/.test(url);
}

function unregisterTransformRegistration() {
  if (!unregisterTransform) return;
  try {
    unregisterTransform();
  } catch (error) {
    console.warn("[echo-multichannel] unregister transform failed:", error);
  }
  unregisterTransform = null;
}

async function capturePlayback() {
  try {
    const store = ctxRef.stores.player;
    const fallback = {
      trackId: store.currentTrackId ? String(store.currentTrackId) : "",
      time: Number(store.currentTime) || 0,
      wasPlaying: Boolean(store.isPlaying),
      title: store.currentTrackSnapshot && store.currentTrackSnapshot.title ? store.currentTrackSnapshot.title : "",
    };
    if (!fallback.trackId) return fallback;
    try {
      const nativeState = await window.electron.player.getState();
      if (nativeState) {
        const timePos = Number(nativeState.timePos);
        return {
          ...fallback,
          time: Number.isFinite(timePos) && timePos >= 0 ? timePos : fallback.time,
          wasPlaying: nativeState.playing !== undefined ? Boolean(nativeState.playing) : fallback.wasPlaying,
        };
      }
    } catch {
      /* 用 store 的值 */
    }
    return fallback;
  } catch {
    return { trackId: "", time: 0, wasPlaying: false, title: "" };
  }
}

async function restorePlayback(playback) {
  if (!playback || !playback.trackId) return false;
  const startTime = playback.time > 1 ? playback.time - 0.25 : 0;
  return await reloadCurrentTrack({ autoPlay: playback.wasPlaying, seekTo: playback.time, startTime });
}

async function applyOutputDevice(device, exclusive) {
  try {
    const target = !device || device === "default" ? "auto" : device;
    await window.electron.player.setAudioOutput(target, Boolean(exclusive));
    try {
      const store = ctxRef.stores.player;
      if (store) {
        store.appliedOutputDeviceId = device || "default";
        store._lastAppliedExclusive = Boolean(exclusive);
      }
    } catch {
      /* 状态字段仅用于展示 */
    }
    return true;
  } catch (error) {
    console.warn("[echo-multichannel] applyOutputDevice failed:", error);
    setRuntime({ message: `切换输出设备失败：${error instanceof Error ? error.message : String(error)}` });
    return false;
  }
}

/**
 * EchoMusic 调用 restart 后会创建一个全新的原生播放器实例，之前设置在引擎上的状态都会回到默认值：
 *  - 音量回到 100%（界面上显示的还是用户原来的音量）；
 *  - 响度归一化增益回到 0 dB（而渲染层缓存的 normalizationGain 还以为是旧值，直接重新播放不会重新下发）。
 * 这两项都会让声音比原来大很多甚至破音，重启引擎后必须重新写回去，以宿主/外部音量设置为准。
 */
async function reapplyHostAudioState() {
  try {
    const store = ctxRef.stores.player;
    const volume = Number(store.volume);
    if (Number.isFinite(volume)) {
      if (ctxRef.player && typeof ctxRef.player.setVolume === "function") {
        ctxRef.player.setVolume(volume);
      } else {
        await window.electron.player.setVolume(Math.max(0, Math.min(100, volume)));
      }
    }
  } catch (error) {
    console.warn("[echo-multichannel] reapply app volume failed:", error);
  }

  try {
    const settings = ctxRef.stores.settings;
    const store = ctxRef.stores.player;
    if (settings.volumeNormalization !== false && typeof store.setVolumeNormalization === "function") {
      // 先关再开，让 PlayerEngine 清掉缓存的增益并把当前曲目的响度增益重新下发给新引擎。
      store.setVolumeNormalization(false);
      await sleep(30);
      store.setVolumeNormalization(true);
    }
  } catch (error) {
    console.warn("[echo-multichannel] reapply loudness normalization failed:", error);
  }

  try {
    const rate = Number(ctxRef.stores.player.playbackRate);
    if (Number.isFinite(rate) && Math.abs(rate - 1) > 0.001 && typeof ctxRef.stores.player.setPlaybackRate === "function") {
      ctxRef.stores.player.setPlaybackRate(rate);
    }
  } catch (error) {
    console.warn("[echo-multichannel] reapply playback rate failed:", error);
  }
}

async function saveSnapshot(snapshot) {
  hostSnapshot = snapshot;
  try {
    await ctxRef.storage.set(SNAPSHOT_KEY, snapshot);
  } catch (error) {
    console.warn("[echo-multichannel] save snapshot failed:", error);
  }
}

async function clearSnapshot() {
  hostSnapshot = null;
  try {
    await ctxRef.storage.set(SNAPSHOT_KEY, null);
  } catch {
    /* ignore */
  }
}

/**
 * 打开多声道输出：保存宿主原始设置，把 audioChannels 切到 auto 并重启音频引擎。
 */
async function applyHost(options = {}) {
  if (!state) return false;
  const settings = ctxRef.stores.settings;
  if (!hostSnapshot) {
    await saveSnapshot({
      audioChannels: settings.audioChannels,
      exclusiveAudioDevice: settings.exclusiveAudioDevice,
      outputDevice: settings.outputDevice,
      trackTransitionMode: settings.trackTransitionMode,
    });
  }
  const playback = options.resume === false ? null : await capturePlayback();
  setRuntime({ status: "applying", progress: 0, message: "正在切换音频引擎到多声道模式…" });
  try {
    settings.audioChannels = "auto";
    settings.exclusiveAudioDevice = Boolean(state.config.exclusive);
    settings.outputDevice = state.config.device || "default";
    settings.trackTransitionMode = "none";
    await sleep(500);
    await window.electron.player.restart();
    await sleep(350);
    releaseStreamsExcept(null);
    await applyOutputDevice(state.config.device, state.config.exclusive);
    await reapplyHostAudioState();
    registerTransform();
    if (playback) await restorePlayback(playback);
    setRuntime({ status: "idle", progress: 0, message: "多声道引擎已启用" });
    return true;
  } catch (error) {
    console.error("[echo-multichannel] applyHost failed:", error);
    setRuntime({ status: "error", message: `启用多声道失败：${error instanceof Error ? error.message : String(error)}` });
    return false;
  }
}

/**
 * 关闭多声道输出：恢复启用前的宿主设置并重启音频引擎。
 */
async function restoreHost(options = {}) {
  if (!state) return false;
  const settings = ctxRef.stores.settings;
  const playback = options.resume === false ? null : await capturePlayback();
  unregisterTransformRegistration();
  cancelAllStreams();
  cancelNextTrackPrefetch();
  setRuntime({ status: "applying", progress: 0, message: "正在恢复原始音频设置…", streamUrl: "", meta: null, dirty: false });
  try {
    const snapshot = hostSnapshot;
    if (snapshot) {
      settings.audioChannels = snapshot.audioChannels || "auto-safe";
      settings.exclusiveAudioDevice = Boolean(snapshot.exclusiveAudioDevice);
      settings.outputDevice = snapshot.outputDevice || "default";
      settings.trackTransitionMode = snapshot.trackTransitionMode || "none";
      await sleep(500);
    }
    await window.electron.player.restart();
    await sleep(350);
    if (snapshot) await applyOutputDevice(snapshot.outputDevice || "default", Boolean(snapshot.exclusiveAudioDevice));
    await reapplyHostAudioState();
    await clearSnapshot();
    if (playback) await restorePlayback(playback);
    setRuntime({ status: "idle", progress: 0, message: "已恢复原始音频设置" });
    return true;
  } catch (error) {
    console.error("[echo-multichannel] restoreHost failed:", error);
    setRuntime({ status: "error", message: `恢复设置失败：${error instanceof Error ? error.message : String(error)}` });
    return false;
  }
}

/** 启动时如果配置里是启用状态，只需确认宿主设置并注册 transform（避免每次启动都重启引擎）。 */
async function ensureHostOnBoot() {
  const settings = ctxRef.stores.settings;
  try {
    if (settings.audioChannels !== "auto") {
      await applyHost({ resume: false });
      return;
    }
    if (Boolean(settings.exclusiveAudioDevice) !== Boolean(state.config.exclusive)) {
      settings.exclusiveAudioDevice = Boolean(state.config.exclusive);
      await sleep(400);
    }
    if ((settings.outputDevice || "default") !== (state.config.device || "default")) {
      settings.outputDevice = state.config.device || "default";
      await sleep(400);
    }
    await sleep(200);
    await applyOutputDevice(state.config.device, state.config.exclusive);
    registerTransform();
  } catch (error) {
    console.warn("[echo-multichannel] boot host check failed:", error);
  }
}

async function setEnabled(enabled) {
  if (!state) return;
  const next = Boolean(enabled);
  if (next === state.config.enabled) return;
  state.config.enabled = next;
  persistConfig();
  if (next) {
    await applyHost();
  } else {
    await restoreHost();
  }
}

function persistConfig() {
  if (!state || !ctxRef) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      ctxRef.storage.set(STORAGE_KEY, plain(state.config)).catch((error) => console.warn("[echo-multichannel] persist config failed:", error));
    } catch (error) {
      console.warn("[echo-multichannel] persist config failed:", error);
    }
  }, 180);
}

function markDirty() {
  clearTimeout(dirtyTimer);
  dirtyTimer = setTimeout(() => {
    if (state && state.config.enabled) state.runtime.dirty = true;
  }, 60);
}

async function syncOutputSettings() {
  if (!state) return;
  const settings = ctxRef.stores.settings;
  if (state.config.enabled) {
    settings.exclusiveAudioDevice = Boolean(state.config.exclusive);
    settings.outputDevice = state.config.device || "default";
    await sleep(450);
    await applyOutputDevice(state.config.device, state.config.exclusive);
  }
  persistConfig();
}

function updateChannel(id, patch) {
  if (!state) return;
  const current = state.config.channels[id] || plain(DEFAULT_CHANNELS[id]);
  const next = { ...current, ...patch };
  state.config.channels[id] = {
    enabled: Boolean(next.enabled),
    volume: clampPercent(next.volume, current.volume),
  };
  persistConfig();
  markDirty();
  scheduleAutoApply();
}

/** 拖动音量后稍等一下自动应用，不需要再点确认。 */
function scheduleAutoApply() {
  clearTimeout(autoApplyTimer);
  autoApplyTimer = setTimeout(() => {
    void applyChannelMixNow();
  }, 350);
}

async function applyChannelMixNow() {
  if (!state || !state.config.enabled || autoApplying) return;
  const store = ctxRef.stores.player;
  if (!store.currentTrackId) return;
  let time = Number(store.currentTime);
  let playing = Boolean(store.isPlaying);
  try {
    const nativeState = await window.electron.player.getState();
    if (Number.isFinite(Number(nativeState.timePos))) time = Number(nativeState.timePos);
    playing = Boolean(nativeState.playing);
  } catch {
    /* 用 store 的值 */
  }
  if (!Number.isFinite(time) || time < 0) time = 0;
  autoApplying = true;
  try {
    const startTime = Math.max(0, time - 0.25);
    await reloadCurrentTrack({ autoPlay: playing, seekTo: time, startTime });
    setRuntime({ message: `已实时应用 ${state.config.layout} 声道音量` });
  } finally {
    autoApplying = false;
  }
}

async function reloadCurrentTrack(options = {}) {
  if (!state) return false;
  const store = ctxRef.stores.player;
  const trackId = store.currentTrackId ? String(store.currentTrackId) : "";
  if (!trackId) {
    setRuntime({ message: "当前没有可重新加载的曲目" });
    return false;
  }
  try {
    let nativePlaying = false;
    let nativeTime = NaN;
    try {
      const nativeState = await window.electron.player.getState();
      nativePlaying = Boolean(nativeState && nativeState.playing);
      if (nativeState && Number.isFinite(Number(nativeState.timePos))) nativeTime = Number(nativeState.timePos);
    } catch {
      nativePlaying = false;
    }
    const wasPlaying = options.autoPlay !== undefined ? Boolean(options.autoPlay) : Boolean(store.isPlaying || nativePlaying);
    const track = store.currentTrackSnapshot;
    state.runtime.dirty = false;
    await loadTrackSources();
    // 在 playTrack 清空状态之前记下宿主当前的响度 / 音质信息，重放时原样带给宿主做响度归一化。
    // 不带 loudness 时宿主会把归一化增益重置为 0 dB，声音会明显变大甚至破音。
    const prevLoudness = store.currentResolvedAudioLoudness || (track && track.loudness) || trackLoudness.get(trackId) || null;
    const prevQuality = store.currentResolvedAudioQuality || undefined;
    const prevEffect = store.currentResolvedAudioEffect || "none";
    const prevSourceKind = store.currentResolvedSourceKind || "catalog";

    let originalUrl = trackSources.get(trackId) || "";
    if (!originalUrl && track && track.audioUrl && !isOwnStreamUrl(track.audioUrl)) {
      originalUrl = track.audioUrl;
    }
    if (track) {
      if (originalUrl) {
        track.audioUrl = originalUrl;
      } else if (isOwnStreamUrl(track.audioUrl) && track.hash) {
        // 没有记录到原始地址时，让宿主按曲目 hash 重新解析一次。
        track.audioUrl = "";
      }
    }
    let resolved = null;
    let startTime = Math.max(0, Number(options.startTime) || 0);
    if (!options.startTime && nativeTime > 1) startTime = nativeTime - 0.25;
    const enabled = Boolean(state.config.enabled) && !options.originalOnly;
    const meta = { loudness: prevLoudness, quality: prevQuality, effect: prevEffect, sourceKind: prevSourceKind };
    // 如果当前曲目还没有解析过响度（例如软件刚启动时重载暂停的曲目，或还没播放过就来回开关），
    // 直接重放缓存地址会让宿主按“无响度信息”处理，归一化增益变成 0 dB，声音会凭空变大。
    // 这时先让宿主重新解析一次音源，拿到响度信息再重放。
    if (!prevLoudness && track && typeof store.resolveAudioUrl === "function") {
      try {
        resolved = await store.resolveAudioUrl(track, { forceReload: true });
      } catch (error) {
        console.warn("[echo-multichannel] resolve audio url for loudness failed:", error);
        resolved = null;
      }
      if (resolved && resolved.url) resolved = { ...meta, ...resolved };
      else resolved = null;
    }
    if (!resolved && enabled && originalUrl) {
      try {
        const entry = await prepareStream(originalUrl, track, state.config, { startTime });
        resolved = { ...meta, url: entry.url, urls: [entry.url] };
      } catch (error) {
        console.warn("[echo-multichannel] prepare stream during reload failed, fallback to host resolve:", error);
      }
    } else if (!resolved && !enabled && originalUrl) {
      // 关闭多声道后直接重放原始音源，不能再生成 / 播放多声道流。
      resolved = { ...meta, url: originalUrl, urls: [originalUrl] };
    }
    if (!resolved && track && typeof store.resolveAudioUrl === "function") {
      try {
        resolved = await store.resolveAudioUrl(track, { forceReload: true });
      } catch (error) {
        console.warn("[echo-multichannel] resolve audio url during reload failed:", error);
      }
    }
    if (resolved && resolved.url && !resolved.loudness && prevLoudness) {
      resolved = { ...resolved, loudness: prevLoudness };
    }
    if (resolved && resolved.url) {
      await store.playTrack(trackId, store.currentPlaylist || undefined, {
        preResolved: resolved,
        autoPlay: wasPlaying,
      });
    } else {
      await ctxRef.player.playTrack(trackId, { autoPlay: wasPlaying });
    }
    if (resolved && resolved.url && isOwnStreamUrl(resolved.url)) releaseStreamsExcept(resolved.url);
    const seekTarget = options.seekTo && options.seekTo > 0.2 ? options.seekTo : nativeTime > 0.2 ? nativeTime : 0;
    if (seekTarget > 0.2) {
      try {
        await ctxRef.player.seek(seekTarget);
      } catch (error) {
        console.warn("[echo-multichannel] restore position failed:", error);
      }
    }
    if (!wasPlaying) {
      try {
        ctxRef.player.pause();
      } catch {
        /* ignore */
      }
    }
    return true;
  } catch (error) {
    console.warn("[echo-multichannel] reload current track failed:", error);
    setRuntime({ message: `重新加载当前歌曲失败：${error instanceof Error ? error.message : String(error)}` });
    return false;
  }
}

/**
 * 重新应用当前歌曲：如果引擎当前输出声道数与目标布局不一致（例如 2.0 ↔ 4.1 切换），
 * 需要重启引擎重新协商声道数；否则只需重新解析音源生成新的多声道流。
 */
async function reapply() {
  if (!state) return false;
  try {
    const layout = LAYOUTS[state.config.layout] || LAYOUTS["5.1"];
    const layoutChannels = layoutOutputChannels(layout);
    let current = 0;
    try {
      const graph = await window.electron.player.getAudioGraph();
      current = Number(graph && graph.outputFormat && graph.outputFormat.channels) || 0;
    } catch {
      current = 0;
    }
    if (current && current !== layoutChannels) {
      return await applyHost();
    }
  } catch (error) {
    console.warn("[echo-multichannel] reapply check failed:", error);
  }
  return await reloadCurrentTrack();
}

// ---------------------------------------------------------------------------
// 声道测试音（短提示音，只从选定的那个声道输出）
// ---------------------------------------------------------------------------

// 五音短句：C3 → C4 → G4 → C5 → C6，覆盖低中高频，像一小段琶音。
// 每个扬声器播放的都是同一段音频（同样的音高、节奏和时长），方便横向比较。
const TEST_TONE_NOTES = [130.81, 261.63, 392.0, 523.25, 1046.5];
const TEST_TONE_NOTE_SECONDS = 0.14;
const TEST_TONE_SECONDS = TEST_TONE_NOTES.length * TEST_TONE_NOTE_SECONDS;
// 100% 测试音音量时的峰值；默认 50% 时约 0.11（约 -19 dBFS），比较轻，不吵。
const TEST_TONE_PEAK = 0.22;

/** 生成只在指定声道有信号的 32-bit float 多声道 WAV 数据（五音琶音，带起音/衰减/收音，避免爆音）。 */
function buildTestToneData(layout, channelId, toneVolume) {
  const carrier = layoutCarrier(layout);
  const channelIndex = carrier.indexOf(channelId);
  if (channelIndex < 0) return null;
  const sampleRate = SAMPLE_RATE;
  const frames = Math.round(sampleRate * TEST_TONE_SECONDS);
  const noteFrames = Math.round(sampleRate * TEST_TONE_NOTE_SECONDS);
  const channels = layoutOutputChannels(layout);
  const data = new Uint8Array(frames * channels * BYTES_PER_SAMPLE);
  const view = new DataView(data.buffer);
  const volume = clampPercent(toneVolume, 50) / 100;
  const peak = TEST_TONE_PEAK * volume;
  const attack = Math.max(1, Math.round(sampleRate * 0.008));
  const release = Math.max(1, Math.round(sampleRate * 0.02));
  const decay = Math.max(1, Math.round(sampleRate * 0.12));
  for (let i = 0; i < frames; i += 1) {
    const noteIndex = Math.min(TEST_TONE_NOTES.length - 1, Math.floor(i / noteFrames));
    const local = i - noteIndex * noteFrames;
    const freq = TEST_TONE_NOTES[noteIndex];
    const env =
      Math.min(1, local / attack) *
      Math.min(1, Math.max(0, noteFrames - 1 - local) / release) *
      Math.exp(-local / decay);
    const sample = Math.sin((2 * Math.PI * freq * local) / sampleRate) * peak * env;
    view.setFloat32((i * channels + channelIndex) * BYTES_PER_SAMPLE, sample, true);
  }
  return { data, frames, channels, sampleRate, frequencies: TEST_TONE_NOTES.slice(), peak };
}

function buildTestToneEntry(layout, channelId, toneVolume) {
  const tone = buildTestToneData(layout, channelId, toneVolume);
  if (!tone) return null;
  const header = makeWavHeader(tone.channels, layout.mask, tone.frames, tone.sampleRate);
  const entry = createStreamEntry(`tone:${layout.id}:${channelId}`, `test-tone-${channelId}`);
  entry.isTone = true;
  entry.channel = channelId;
  entry.header = header;
  entry.data = tone.data;
  entry.startFrame = 0;
  entry.dataStartByte = WAV_HEADER_SIZE;
  entry.totalBytes = WAV_HEADER_SIZE + tone.data.length;
  entry.readyByte = entry.totalBytes;
  entry.meta = {
    channels: tone.channels,
    frames: tone.frames,
    sampleRate: tone.sampleRate,
    sourceChannels: tone.channels,
    layout: layout.id,
    duration: Number(TEST_TONE_SECONDS.toFixed(3)),
    bytes: entry.totalBytes,
    title: `测试音 ${channelId}`,
    testTone: true,
    channel: channelId,
    frequencies: tone.frequencies,
    peak: Number(tone.peak.toFixed(4)),
  };
  return { entry, tone };
}

function dropToneEntries() {
  for (const [id, entry] of streams) {
    if (entry && entry.isTone) streams.delete(id);
  }
}

/**
 * 点击某声道的测试音：暂停正在播放的音乐（记下位置），用原生引擎播一小段只含该声道信号的 WAV，
 * 播完（或切换测试另一个声道）后恢复原来的曲目与播放位置。
 * 测试音临时按引擎 100% 音量、0 dB 响度增益播放，响度只由「测试音音量」控制，默认 50% 比较轻。
 */
async function playChannelTestTone(channelId) {
  if (!state || !ctxRef) return false;
  if (!state.config.enabled) {
    try { ctxRef.toast?.warning?.("请先打开多声道输出开关，再试听声道测试音"); } catch { /* ignore */ }
    return false;
  }
  const layout = LAYOUTS[state.config.layout] || LAYOUTS["5.1"];
  if (!layout.channels.includes(channelId)) return false;
  if (toneRestorePromise) {
    try { await toneRestorePromise; } catch { /* ignore */ }
  }
  if (!state || !ctxRef) return false;
  const generation = ++toneGeneration;
  clearTimeout(toneTimer);
  toneTimer = 0;
  if (!toneActive) {
    toneSavedPlayback = await capturePlayback();
  }
  if (generation !== toneGeneration || !state) return false;
  let entry = null;
  try {
    const built = buildTestToneEntry(layout, channelId, state.config.testToneVolume);
    if (!built) throw new Error("无法生成测试音");
    entry = built.entry;
  } catch (error) {
    console.warn("[echo-multichannel] build test tone failed:", error);
    try { ctxRef.toast?.warning?.(`无法生成测试音：${error instanceof Error ? error.message : String(error)}`); } catch { /* ignore */ }
    return false;
  }
  try {
    if (!toneActive && toneSavedPlayback && toneSavedPlayback.wasPlaying) {
      try { ctxRef.player.pause(); } catch { /* ignore */ }
    }
    try { await window.electron.player.setNormalizationGain(0); } catch { /* 没有归一化节点时忽略 */ }
    try { await window.electron.player.setVolume(100); } catch { /* ignore */ }
    const token = await window.electron.player.beginSourceChange();
    await window.electron.player.load(entry.url, token);
    await window.electron.player.play(token);
    if (generation !== toneGeneration || !state) return false;
    toneActive = true;
    setRuntime({ testingChannel: channelId, message: `正在试听 ${channelId} ${layout.label} 测试音…` });
    toneTimer = setTimeout(() => { void finishChannelTestTone(generation); }, TEST_TONE_SECONDS * 1000 + 400);
    return true;
  } catch (error) {
    console.warn("[echo-multichannel] test tone playback failed:", error);
    try { ctxRef.toast?.warning?.(`测试音播放失败：${error instanceof Error ? error.message : String(error)}`); } catch { /* ignore */ }
    if (!toneActive && toneSavedPlayback) await finishChannelTestTone(generation);
    return false;
  }
}

async function finishChannelTestTone(generation) {
  if (generation !== toneGeneration || !state) return;
  clearTimeout(toneTimer);
  toneTimer = 0;
  toneActive = false;
  const playback = toneSavedPlayback;
  toneSavedPlayback = null;
  setRuntime({ testingChannel: "" });
  const task = (async () => {
    try {
      if (ctxRef) await reapplyHostAudioState();
    } catch (error) {
      console.warn("[echo-multichannel] restore audio state after test tone failed:", error);
    }
    try {
      if (playback && playback.trackId && state && ctxRef) {
        const startTime = playback.time > 1 ? playback.time - 0.25 : 0;
        await reloadCurrentTrack({
          autoPlay: playback.wasPlaying,
          seekTo: playback.time,
          startTime,
          originalOnly: !state.config.enabled,
        });
      } else {
        try { await window.electron.player.stop(); } catch { /* ignore */ }
      }
    } catch (error) {
      console.warn("[echo-multichannel] restore playback after test tone failed:", error);
    }
    dropToneEntries();
    if (state) setRuntime({ testingChannel: "" });
  })();
  toneRestorePromise = task;
  try { await task; } finally { if (toneRestorePromise === task) toneRestorePromise = null; }
}

// ---------------------------------------------------------------------------
// 样式
// ---------------------------------------------------------------------------

const CSS = `
.emc-scroll {
  height: 100%;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  scrollbar-color: rgba(127, 127, 127, 0.45) transparent;
}
.emc-scroll::-webkit-scrollbar { width: 10px; }
.emc-scroll::-webkit-scrollbar-track { background: transparent; }
.emc-scroll::-webkit-scrollbar-thumb { background: rgba(127, 127, 127, 0.4); border-radius: 99px; border: 2px solid transparent; background-clip: content-box; }
.emc-scroll::-webkit-scrollbar-thumb:hover { background: rgba(127, 127, 127, 0.68); background-clip: content-box; }
.emc-page {
  --emc-card: rgba(127, 127, 127, 0.08);
  --emc-card-strong: rgba(127, 127, 127, 0.14);
  --emc-border: rgba(127, 127, 127, 0.2);
  --emc-text: var(--color-text-main, inherit);
  --emc-muted: rgba(127, 127, 127, 0.95);
  --emc-accent: var(--color-primary, #00cc65);
  display: flex;
  flex-direction: column;
  gap: 16px;
  /* 底部播放条是悬浮在页面上的，留出足够空间，避免最后一行声道卡片被遮住 */
  padding: 24px clamp(16px, 3vw, 40px) 156px;
  max-width: 1180px;
  margin: 0 auto;
  width: 100%;
  box-sizing: border-box;
  color: var(--emc-text);
}
.emc-hero {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 20px 22px;
  border-radius: 18px;
  border: 1px solid var(--emc-border);
  background: var(--emc-card);
  flex-wrap: wrap;
}
.emc-hero-icon {
  width: 52px;
  height: 52px;
  border-radius: 14px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: #fff;
  background: linear-gradient(135deg, #1fd68a, #0a8f6a);
  flex: none;
}
.emc-hero-copy { flex: 1; min-width: 220px; }
.emc-hero-copy h1 { margin: 0; font-size: 22px; font-weight: 700; line-height: 1.3; }
.emc-hero-copy p { margin: 4px 0 0; font-size: 13px; color: var(--emc-muted); }
.emc-hero-switch { display: flex; align-items: center; gap: 12px; font-size: 14px; font-weight: 600; }
.emc-status-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 10px;
}
.emc-stat {
  border: 1px solid var(--emc-border);
  background: var(--emc-card);
  border-radius: 14px;
  padding: 12px 14px;
  min-width: 0;
}
.emc-stat-label { font-size: 11px; letter-spacing: 0.04em; color: var(--emc-muted); text-transform: uppercase; }
.emc-stat-value { margin-top: 4px; font-size: 16px; font-weight: 650; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.emc-stat-sub { margin-top: 2px; font-size: 12px; color: var(--emc-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.emc-panel {
  border: 1px solid var(--emc-border);
  background: var(--emc-card);
  border-radius: 18px;
  padding: 18px 20px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.emc-panel-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.emc-panel-head h2 { margin: 0; font-size: 16px; font-weight: 650; }
.emc-panel-head span { font-size: 12px; color: var(--emc-muted); }
.emc-field-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px 18px; }
.emc-field { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.emc-field-label { font-size: 12px; color: var(--emc-muted); }
.emc-inline { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.emc-inline-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.emc-inline-text small { font-size: 12px; color: var(--emc-muted); }
.emc-banner {
  border-radius: 12px;
  padding: 10px 14px;
  font-size: 13px;
  line-height: 1.55;
  border: 1px solid var(--emc-border);
  background: var(--emc-card-strong);
}
.emc-banner.warn { border-color: rgba(245, 158, 11, 0.5); background: rgba(245, 158, 11, 0.12); }
.emc-banner.ok { border-color: rgba(16, 185, 129, 0.45); background: rgba(16, 185, 129, 0.12); }
.emc-banner.err { border-color: rgba(239, 68, 68, 0.5); background: rgba(239, 68, 68, 0.12); }
.emc-progress { height: 6px; border-radius: 99px; background: rgba(127, 127, 127, 0.2); overflow: hidden; }
.emc-progress > i { display: block; height: 100%; border-radius: 99px; background: var(--emc-accent); transition: width 0.2s ease; }
.emc-speakers {
  position: relative;
  height: 190px;
  border-radius: 14px;
  border: 1px dashed var(--emc-border);
  background: var(--emc-card);
  overflow: hidden;
  flex: 1 1 300px;
  min-width: 260px;
}
.emc-listener {
  position: absolute;
  left: 50%;
  top: 62%;
  width: 34px;
  height: 34px;
  margin: -17px 0 0 -17px;
  border-radius: 50%;
  border: 2px solid var(--emc-border);
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 14px;
  opacity: 0.8;
}
.emc-spk {
  position: absolute;
  transform: translate(-50%, -50%);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 3px;
  font-size: 11px;
  color: var(--emc-muted);
  cursor: pointer;
  background: none;
  border: none;
  padding: 0;
  font-family: inherit;
}
.emc-spk-dot {
  width: 34px;
  height: 34px;
  border-radius: 10px;
  border: 1px solid var(--emc-border);
  background: var(--emc-card-strong);
  display: flex;
  align-items: center;
  justify-content: center;
  font-weight: 700;
  font-size: 11px;
  color: var(--emc-muted);
  transition: all 0.15s ease;
}
.emc-spk.on .emc-spk-dot { background: var(--emc-accent); border-color: var(--emc-accent); color: #04140c; }
.emc-spk.on { color: var(--emc-text); }
.emc-map-layout { display: flex; gap: 16px; flex-wrap: wrap; align-items: stretch; }
.emc-channel-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 12px; }
.emc-channel {
  border: 1px solid var(--emc-border);
  background: var(--emc-card);
  border-radius: 14px;
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  transition: opacity 0.15s ease;
}
.emc-channel.off { opacity: 0.62; }
.emc-channel-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.emc-channel-tools { display: flex; align-items: center; gap: 6px; flex: none; }
.emc-channel-title { display: flex; align-items: baseline; gap: 8px; }
.emc-channel-title b { font-size: 15px; }
.emc-channel-title span { font-size: 12px; color: var(--emc-muted); }
.emc-channel .emc-slider-row { display: grid; grid-template-columns: 52px 1fr; align-items: center; gap: 8px; font-size: 12px; color: var(--emc-muted); }
.emc-channel .emc-slider-row > span:first-child { white-space: nowrap; }
.emc-channel-note { font-size: 11px; color: var(--emc-muted); }
.emc-tone-box { display: flex; flex-direction: column; gap: 6px; padding: 10px 12px; border-radius: 10px; background: rgba(127, 127, 127, 0.08); }
.emc-tone-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 10px; font-size: 12px; }
.emc-tone-head > span:first-child { font-weight: 600; color: var(--emc-fg, inherit); }
.emc-tone-head > span:last-child { font-size: 11px; color: var(--emc-muted); }
.emc-actions { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
.emc-hint { margin: 0; font-size: 12px; line-height: 1.7; color: var(--emc-muted); }
.emc-credit {
  display: flex;
  flex-direction: row;
  justify-content: center;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 14px;
  margin-top: 4px;
  padding: 12px 8px 4px;
  border-top: 1px dashed var(--emc-border);
  color: var(--emc-muted);
  font-size: 11px;
  line-height: 1.7;
  text-align: center;
}
.emc-credit strong { color: var(--emc-text); font-weight: 650; letter-spacing: 0.04em; }
.emc-credit-links { display: inline-flex; align-items: center; justify-content: center; flex-wrap: wrap; gap: 6px; }
.emc-credit-link {
  display: inline-flex;
  align-items: center;
  padding: 2px 10px;
  border: 1px solid var(--emc-border);
  border-radius: 999px;
  color: var(--emc-text);
  font-size: 11px;
  line-height: 1.75;
  text-decoration: none;
  cursor: pointer;
  transition: color 0.15s ease, border-color 0.15s ease;
}
.emc-credit-link:hover, .emc-credit-link:focus-visible { color: var(--emc-accent); border-color: var(--emc-accent); outline: none; }
.emc-code { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11px; }
.emc-divider { height: 1px; background: var(--emc-border); margin: 2px 0; }
@media (max-width: 720px) {
  .emc-page { padding: 16px 12px 156px; }
  .emc-hero { padding: 16px; }
}
`;

// ---------------------------------------------------------------------------
// UI
// ---------------------------------------------------------------------------

function createUi(ctx) {
  const { defineAsyncComponent, defineComponent, h, computed, ref, onMounted, onUnmounted } = ctx.vue;
  const Button = defineAsyncComponent(ctx.ui.components.Button);
  const Select = defineAsyncComponent(ctx.ui.components.Select);
  const Switch = defineAsyncComponent(ctx.ui.components.Switch);
  const Slider = defineAsyncComponent(ctx.ui.components.Slider);

  const MultichannelPage = defineComponent({
    name: "EchoMultichannelPage",
    setup() {
      const config = computed(() => state.config);
      const runtime = computed(() => state.runtime);
      const settingsStore = computed(() => ctx.stores.settings);
      const nativeDevices = ref([]);

      const deviceOptions = computed(() => {
        const map = new Map([["default", "系统默认"]]);
        const list = Array.isArray(settingsStore.value.outputDevices) ? settingsStore.value.outputDevices : [];
        for (const item of list) {
          if (item && item.value) map.set(String(item.value), item.label || String(item.value));
        }
        for (const item of nativeDevices.value) {
          if (!item || !item.name) continue;
          const value = item.name === "auto" ? "default" : String(item.name);
          map.set(value, item.description || value);
        }
        if (config.value.device && !map.has(config.value.device)) {
          map.set(config.value.device, `${config.value.device}（不可用）`);
        }
        return [...map.entries()].map(([value, label]) => ({ label, value }));
      });

      const layoutOptions = computed(() => Object.values(LAYOUTS).map((item) => ({ label: `${item.label} · ${item.description}`, value: item.id })));

      const actual = computed(() => {
        const stats = runtime.value.stats;
        const graph = runtime.value.graph;
        if (stats && stats.channels) {
          return {
            backend: stats.backend || "",
            channels: Number(stats.channels) || 0,
            sampleRate: Number(stats.sampleRate) || 0,
            format: stats.format || "",
          };
        }
        const device = graph && graph.deviceOutput;
        if (device && device.format) {
          return {
            backend: device.backend || "",
            channels: Number(device.format.channels) || 0,
            sampleRate: Number(device.format.sampleRate) || 0,
            format: device.format.sampleFormat || "",
          };
        }
        const out = graph && graph.outputFormat;
        return {
          backend: device && device.backend ? device.backend : "",
          channels: out ? Number(out.channels) || 0 : 0,
          sampleRate: out ? Number(out.sampleRate) || 0 : 0,
          format: out ? out.sampleFormat || "" : "",
        };
      });

      const expectedChannels = computed(() => {
        const layout = LAYOUTS[config.value.layout] || LAYOUTS["5.1"];
        return layoutOutputChannels(layout);
      });
      const isApplied = computed(() => config.value.enabled);
      const activeChannels = computed(() => {
        const layout = LAYOUTS[config.value.layout] || LAYOUTS["5.1"];
        return layout.channels.map((id) => ({ ...CHANNELS.find((item) => item.id === id), ...config.value.channels[id] }));
      });
      const statusText = computed(() => {
        const r = runtime.value;
        if (r.status === "applying") return r.message || "正在切换音频引擎…";
        if (r.status === "fetch") return r.message || "正在读取音源…";
        if (r.status === "decode") return r.message || "正在解码音频…";
        if (r.status === "mix") return `${r.message || "正在复制声道…"} ${r.progress || 0}%`;
        if (r.status === "ready") return r.message || "多声道流已就绪";
        if (r.status === "error") return r.message || "处理失败";
        return config.value.enabled ? "多声道已启用，等待播放" : "多声道未启用";
      });
      const backendLabel = computed(() => {
        const backend = actual.value.backend;
        if (!backend) return "—";
        if (backend === "wasapi-exclusive") return "WASAPI 独占";
        if (backend === "wasapi") return "WASAPI 共享";
        return backend;
      });
      const formatLabel = computed(() => {
        const a = actual.value;
        if (!a.channels) return "等待输出协商";
        return `${a.channels} 声道 · ${a.sampleRate ? (a.sampleRate / 1000).toFixed(a.sampleRate % 1000 === 0 ? 0 : 1) + " kHz" : "—"} · ${a.format || "—"}`;
      });
      const mismatch = computed(() => config.value.enabled && actual.value.channels > 0 && actual.value.channels < expectedChannels.value);
      const okOutput = computed(() => config.value.enabled && actual.value.channels >= expectedChannels.value);
      const streamMeta = computed(() => runtime.value.meta || null);
      const dirty = computed(() => Boolean(runtime.value.dirty));
      const busy = computed(() => ["applying", "fetch", "decode", "mix"].includes(runtime.value.status));

      let timer = 0;
      onMounted(() => {
        ctx.stores.player.refreshOutputDevices?.(true)?.catch?.(() => {});
        window.electron.player.getAudioDevices?.().then((list) => {
          if (Array.isArray(list)) nativeDevices.value = list;
        }).catch(() => {});
        timer = setInterval(() => {
          window.electron.player.getAudioGraph?.().then((graph) => {
            if (graph && graph.outputFormat && graph.outputFormat.channels) runtime.value.graph = graph;
          }).catch(() => {});
        }, 1500);
      });
      onUnmounted(() => {
        clearInterval(timer);
      });

      const speakerPosition = (id) => {
        const map = {
          FL: { left: "18%", top: "30%" },
          FR: { left: "82%", top: "30%" },
          FC: { left: "50%", top: "16%" },
          LFE: { left: "50%", top: "82%" },
          BL: { left: "16%", top: "76%" },
          BR: { left: "84%", top: "76%" },
          SL: { left: "8%", top: "52%" },
          SR: { left: "92%", top: "52%" },
        };
        return map[id] || { left: "50%", top: "50%" };
      };

      const toggleChannel = (id) => {
        const current = config.value.channels[id];
        updateChannel(id, { enabled: !current.enabled });
      };

      const creditLink = (label, url, tip) =>
        h("a", {
          class: "emc-credit-link",
          href: url,
          target: "_blank",
          rel: "noopener noreferrer",
          title: tip,
          onClick: (event) => {
            try {
              const bridge = window.electron && window.electron.ipcRenderer;
              if (bridge && typeof bridge.send === "function") {
                event.preventDefault();
                bridge.send("open-external", url);
              }
            } catch {
              /* 没有桌面桥接时保留普通外链行为。 */
            }
          },
        }, label);

      const COPY_TEXT = {
        FL: "复制左声道 L",
        FR: "复制右声道 R",
        FC: "虚拟中置 0.5 × (L + R)",
        LFE: "低频取 0.5 × (L + R)",
        BL: "复制左声道 L",
        BR: "复制右声道 R",
        SL: "复制左声道 L",
        SR: "复制右声道 R",
      };

      const renderSliderRow = (id, key, label, title) =>
        h("div", { class: "emc-slider-row", title }, [
          h("span", label),
          h(Slider, {
            modelValue: config.value.channels[id][key],
            min: 0,
            max: 100,
            step: 1,
            showValue: true,
            valueSuffix: "%",
            "onUpdate:modelValue": (value) => updateChannel(id, { [key]: Number(value) }),
          }),
        ]);

      const renderChannelCard = (channel) => {
        const value = config.value.channels[channel.id];
        const on = Boolean(value.enabled);
        const testing = runtime.value.testingChannel === channel.id;
        return h("div", { class: ["emc-channel", on ? "" : "off"], key: channel.id }, [
          h("div", { class: "emc-channel-head" }, [
            h("div", { class: "emc-channel-title" }, [h("b", channel.id), h("span", channel.label)]),
            h("div", { class: "emc-channel-tools" }, [
              h(Button, {
                size: "xs",
                variant: testing ? "primary" : "outline",
                disabled: busy.value,
                title: `只在 ${channel.id} ${channel.label} 声道播放约 0.7 秒的五音短句（每个扬声器都是同一段音频，不受该声道开关、音乐音量和声道音量影响）`,
                onClick: () => { void playChannelTestTone(channel.id); },
              }, { default: () => (testing ? "播放中…" : "测试音") }),
              h(Switch, {
                modelValue: on,
                "onUpdate:modelValue": (next) => updateChannel(channel.id, { enabled: Boolean(next) }),
              }),
            ]),
          ]),
          renderSliderRow(channel.id, "volume", "音量", "该输出声道的音量；100% 即原始电平，所有声道默认 100%"),
          h("div", { class: "emc-channel-note" }, `${channel.en} · 双声道源：${COPY_TEXT[channel.id]} · 多声道源：同名直通`),
        ]);
      };

      const renderSpeakers = () =>
        h("div", { class: "emc-speakers" }, [
          h("div", { class: "emc-listener", title: "听者位置" }, "🙂"),
          ...activeChannels.value.map((channel) =>
            h(
              "button",
              {
                key: channel.id,
                type: "button",
                class: ["emc-spk", channel.enabled ? "on" : ""],
                style: { left: speakerPosition(channel.id).left, top: speakerPosition(channel.id).top },
                title: `${channel.id} ${channel.label}（点击启用/禁用）`,
                onClick: () => toggleChannel(channel.id),
              },
              [
                h("span", { class: "emc-spk-dot" }, channel.id),
                h("span", channel.label),
              ],
            ),
          ),
        ]);

      const renderResetButton = () =>
        h("div", { class: "emc-actions" }, [
          h(
            Button,
            {
              size: "xs",
              variant: "outline",
              onClick: () => {
                state.config.channels = normalizeChannels(DEFAULT_CHANNELS);
                persistConfig();
                markDirty();
                scheduleAutoApply();
              },
            },
            { default: () => "恢复默认音量" },
          ),
        ]);

      return () =>
        h("div", { class: "emc-scroll" }, [
        h("div", { class: "emc-page" }, [
          h("div", { class: "emc-hero" }, [
            h(
              "div",
              { class: "emc-hero-icon" },
              [
                h("svg", { width: 28, height: 28, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": 1.8, "stroke-linecap": "round", "stroke-linejoin": "round" }, [
                  h("path", { d: "M11 5 6 9H3v6h3l5 4z" }),
                  h("path", { d: "M15.5 8.5a5 5 0 0 1 0 7" }),
                  h("path", { d: "M18.5 5.5a9 9 0 0 1 0 13" }),
                ]),
              ],
            ),
            h("div", { class: "emc-hero-copy" }, [
              h("h1", "多声道输出"),
              h("p", "2.0 / 2.1 / 4.0 / 4.1 / 5.1 / 7.1 可选；5.1 / 7.1 支持虚拟中置，每个扬声器都能单独开关、调音量。"),
            ]),
            h("div", { class: "emc-hero-switch" }, [
              h("span", isApplied.value ? "多声道已启用" : "启用多声道"),
              h(Switch, {
                modelValue: isApplied.value,
                disabled: busy.value,
                "onUpdate:modelValue": (next) => {
                  void setEnabled(Boolean(next)).catch((error) => {
                    ctx.toast.warning(`切换多声道输出失败：${error instanceof Error ? error.message : String(error)}`);
                  });
                },
              }),
            ]),
          ]),

          h("div", { class: "emc-status-grid" }, [
            h("div", { class: "emc-stat" }, [
              h("div", { class: "emc-stat-label" }, "目标布局"),
              h("div", { class: "emc-stat-value" }, config.value.enabled ? LAYOUTS[config.value.layout].label : "立体声直通"),
              h("div", { class: "emc-stat-sub" }, config.value.enabled ? LAYOUTS[config.value.layout].description : "尚未启用多声道扩展"),
            ]),
            h("div", { class: "emc-stat" }, [
              h("div", { class: "emc-stat-label" }, "实际输出"),
              h("div", { class: "emc-stat-value" }, formatLabel.value),
              h("div", { class: "emc-stat-sub" }, `${backendLabel.value}${okOutput.value ? " · 多声道已生效" : ""}`),
            ]),
            h("div", { class: "emc-stat" }, [
              h("div", { class: "emc-stat-label" }, "当前歌曲"),
              h("div", { class: "emc-stat-value" }, runtime.value.trackTitle || (ctx.player.currentTrack.value && ctx.player.currentTrack.value.title) || "未在播放"),
              h("div", { class: "emc-stat-sub" }, streamMeta.value ? `源 ${streamMeta.value.sourceChannels} 声道 → 输出 ${streamMeta.value.channels} 声道 · ${streamMeta.value.sampleRate} Hz` : "—"),
            ]),
            h("div", { class: "emc-stat" }, [
              h("div", { class: "emc-stat-label" }, "处理状态"),
              h("div", { class: "emc-stat-value" }, busy.value ? `${runtime.value.progress || 0}%` : runtime.value.status === "ready" ? "就绪" : runtime.value.status === "error" ? "失败" : "空闲"),
              h("div", { class: "emc-stat-sub" }, statusText.value),
            ]),
          ]),

          busy.value ? h("div", { class: "emc-progress", title: statusText.value }, [h("i", { style: { width: `${clamp(runtime.value.progress || 0, 0, 100)}%` } })]) : null,

          mismatch.value
            ? h("div", { class: "emc-banner warn" }, `当前输出被协商为 ${actual.value.channels} 声道，低于 ${config.value.layout} 需要的 ${expectedChannels.value} 声道。请确认 Windows 声音设置里该播放设备的扬声器配置支持所需声道数，或尝试开启「独占输出」。`)
            : null,
          okOutput.value
            ? h("div", { class: "emc-banner ok" }, `多声道输出已生效：${backendLabel.value}，${actual.value.channels} 声道 @ ${actual.value.sampleRate} Hz。`)
            : null,
          runtime.value.status === "error" && runtime.value.error
            ? h("div", { class: "emc-banner err" }, `处理失败：${runtime.value.error}。已回退到原始立体声音源，当前歌曲仍可正常播放。`)
            : null,
          h("section", { class: "emc-panel" }, [
            h("div", { class: "emc-panel-head" }, [h("h2", "输出配置"), h("span", "启用时会重启音频引擎并从头重新播放当前歌曲")]),
            h("div", { class: "emc-field-row" }, [
              h("label", { class: "emc-field" }, [
                h("span", { class: "emc-field-label" }, "扬声器布局"),
                h(Select, {
                  modelValue: config.value.layout,
                  options: layoutOptions.value,
                  "onUpdate:modelValue": (next) => {
                    state.config.layout = LAYOUTS[next] ? next : "5.1";
                    persistConfig();
                    markDirty();
                    void reapply();
                  },
                }),
              ]),
              h("label", { class: "emc-field" }, [
                h("span", { class: "emc-field-label" }, "输出设备"),
                h(Select, {
                  modelValue: config.value.device,
                  options: deviceOptions.value,
                  "wrap-options": "",
                  "onUpdate:modelValue": (next) => {
                    state.config.device = String(next || "default");
                    void syncOutputSettings();
                  },
                }),
              ]),
              h("label", { class: "emc-field" }, [
                h("span", { class: "emc-field-label" }, "独占输出"),
                h("div", { class: "emc-inline" }, [
                  h("span", { class: "emc-inline-text" }, [h("span", "WASAPI 独占"), h("small", "默认关闭，使用共享输出；开启后会绕过系统混音器，其他应用可能暂时无法使用该设备")]),
                  h(Switch, {
                    modelValue: config.value.exclusive,
                    "onUpdate:modelValue": (next) => {
                      state.config.exclusive = Boolean(next);
                      void syncOutputSettings();
                    },
                  }),
                ]),
              ]),
            ]),
          ]),

          h("section", { class: "emc-panel" }, [
            h("div", { class: "emc-panel-head" }, [
              h("h2", `声道音量 · ${config.value.layout}`),
              h("span", "点击示意图中的扬声器也可以单独开关"),
            ]),
            h("div", { class: "emc-map-layout" }, [
              renderSpeakers(),
              h("div", { style: "flex:1 1 320px;display:flex;flex-direction:column;gap:10px" }, [
                h("div", { class: "emc-channel-note" }, "双声道源分配规则：FL/FR 取左/右原声，不缩放；BL/BR 与 SL/SR 只复制同侧声道（默认 100%，后置响度由设备/Equalizer APO 校准）；5.1/7.1 的 FC 默认生成虚拟中置 (L+R)/2，可单独关闭或调音量，4.0/4.1 的 FC 槽保持静音；LFE 取左右各一半单声道求和后过 100 Hz 四阶低通，只送虚拟低音。多声道原音源按同名声道直通。"),
                h("div", { class: "emc-channel-note" }, "只做声道分配、复制和音量：每个声道 0%–100%，不做混响或其他音效。多声道原源按同名声道直通，缺少的声道保持静音。"),
                h("div", { class: "emc-tone-box" }, [
                  h("div", { class: "emc-tone-head" }, [
                    h("span", "测试音音量"),
                    h("span", "默认 50%；约 0.7 秒的五音短句，每个扬声器播放同一段音频；点各声道卡片上的「测试音」单独试听，不占音乐音量"),
                  ]),
                  h(Slider, {
                    modelValue: config.value.testToneVolume,
                    min: 0,
                    max: 100,
                    step: 1,
                    showValue: true,
                    valueSuffix: "%",
                    "onUpdate:modelValue": (value) => {
                      if (!state) return;
                      state.config.testToneVolume = clampPercent(Number(value), 50);
                      persistConfig();
                    },
                  }),
                ]),
                renderResetButton(),
              ]),
            ]),
            h("div", { class: "emc-divider" }),
            h("div", { class: "emc-channel-grid" }, activeChannels.value.map((channel) => renderChannelCard(channel))),
          ]),

          h("section", { class: "emc-panel" }, [
            h("div", { class: "emc-panel-head" }, [h("h2", "操作"), h("span", "音量修改会自动应用；只有切换布局或设备才需要重启引擎")]),
            h("div", { class: "emc-actions" }, [
              h(Button, {
                size: "xs",
                variant: "outline",
                disabled: busy.value,
                onClick: () => {
                  window.electron.player.getAudioGraph?.().then((graph) => {
                    runtime.value.graph = graph;
                    ctx.toast.info(graph && graph.outputFormat && graph.outputFormat.channels ? `当前引擎输出 ${graph.outputFormat.channels} 声道` : "当前没有已加载的音频");
                  }).catch((error) => ctx.toast.warning(`读取引擎状态失败：${String(error)}`));
                },
              }, { default: () => "刷新引擎状态" }),
              h(Button, {
                size: "xs",
                variant: "ghost",
                disabled: busy.value || !config.value.enabled,
                onClick: () => {
                  void setEnabled(false).catch((error) => ctx.toast.warning(String(error)));
                },
              }, { default: () => "关闭多声道并恢复宿主设置" }),
            ]),
            h("p", { class: "emc-hint" }, "使用说明：1）选择 2.0 / 2.1 / 4.0 / 4.1 / 5.1 / 7.1 布局与输出设备，默认共享输出；2）点击右上角开关启用，正在播放的歌曲会自动接着播放，关闭开关立即恢复原始立体声；3）左声道只去左侧扬声器，右声道只去右侧扬声器，所有声道默认 100% 原始电平；4）5.1 / 7.1 的双声道音乐默认生成虚拟中置 (L+R)/2，不需要时关闭 FC，或直接选不含中置的 4.0 / 4.1；5）LFE 只取 100 Hz 以下的单声道低音。需要针对音箱做后置衰减、低音分配等校准，请在播放设备上使用 Equalizer APO 等统一处理。"),
            h("p", { class: "emc-hint" }, "说明：插件只做声道分配、音量与虚拟低音所需的低通滤波，不做混响或其他音效；播放时边解码边生成，不需要等待整首处理，再次播放会复用解码缓存。响度归一化沿用软件原有设置，重启引擎后会自动重新生效。DSD、加密音源、HLS 等无法解码的格式会自动回退为原始立体声。"),
          ]),
          h("footer", { class: "emc-credit" }, [
            h("span", [h("strong", AUTHOR.name), ` · v${PLUGIN_VERSION}`]),
            h("span", { class: "emc-credit-links", "aria-label": "项目链接与反馈" }, [
              creditLink("查看仓库", AUTHOR.repository, "在 GitHub 查看源码、版本和 README"),
              creditLink("反馈问题", AUTHOR.issues, "在 GitHub 报告问题或提出建议"),
              creditLink("提交 PR", AUTHOR.pulls, "在 GitHub 提交代码改进"),
            ]),
          ]),
        ]),
      ]);
    },
  });

  return { MultichannelPage };
}

// ---------------------------------------------------------------------------
// 激活 / 停用
// ---------------------------------------------------------------------------

export async function activate(ctx) {
  ctxRef = ctx;
  const saved = await ctx.storage.get(STORAGE_KEY);
  state = ctx.vue.reactive({
    config: normalizeConfig(saved),
    runtime: {
      status: "idle",
      progress: 0,
      message: "",
      error: "",
      graph: null,
      stats: null,
      streamUrl: "",
      streamKey: "",
      meta: null,
      dirty: false,
      trackTitle: "",
      testingChannel: "",
    },
  });
  // 旧版配置迁移（v4 → v5、旧布局名归一化）后立即写回，避免每次启动重复处理。
  if (saved && (Number(saved.version) !== state.config.version || saved.layout !== state.config.layout)) persistConfig();
  try {
    hostSnapshot = (await ctx.storage.get(SNAPSHOT_KEY)) || null;
  } catch {
    hostSnapshot = null;
  }

  styleDispose = ctx.css.inject(CSS, { id: "echo-multichannel-style" });

  const ui = createUi(ctx);
  ctx.ui.addPage({
    id: "multichannel",
    title: "多声道输出",
    icon: "tabler:volume",
    component: ui.MultichannelPage,
    sidebar: { section: "plugins", sectionTitle: "插件", order: 30 },
  });
  pageRegistered = true;
  ctx.ui.settings.define({
    title: "Echo 多声道输出",
    description: "2.0 / 2.1 / 4.0 / 4.1 / 5.1 / 7.1 多声道输出、同侧复制、100 Hz 虚拟低音与逐声道音量设置。",
    component: ui.MultichannelPage,
  });
  settingsRegistered = true;

  await ensureWebServer();

  try {
    unsubscribers.push(window.electron.player.onAudioGraphChange((graph) => {
      if (state && graph) {
        state.runtime.graph = graph;
        const device = graph.deviceOutput;
        if (device && device.format && device.format.channels) {
          state.runtime.stats = {
            backend: device.backend,
            channels: device.format.channels,
            sampleRate: device.format.sampleRate,
            format: device.format.sampleFormat,
          };
        }
      }
    }));
    unsubscribers.push(window.electron.player.onAudioOutputStats((stats) => {
      if (state && stats && stats.channels) {
        state.runtime.stats = {
          backend: stats.backend,
          channels: stats.channels,
          sampleRate: stats.sampleRate,
          format: stats.format,
        };
      }
    }));
    unsubscribers.push(window.electron.player.onAudioDeviceListChanged(() => {
      ctx.stores.player.refreshOutputDevices?.(true)?.catch?.(() => {});
    }));
  } catch (error) {
    console.warn("[echo-multichannel] subscribe player events failed:", error);
  }

  try {
    unsubscribers.push(ctx.events.onTrackChange((track) => {
      cancelNextTrackPrefetch();
      if (state) state.runtime.trackTitle = (track && (track.title || track.name)) || "";
    }));
  } catch (error) {
    console.warn("[echo-multichannel] subscribe track change failed:", error);
  }

  try {
    unsubscribers.push(ctx.events.onPlaybackStateChange((status) => {
      if (!state || !state.config.enabled) return;
      if (status === "playing") scheduleNextTrackPrefetch();
      else if (status === "paused" || status === "error" || status === "loading" || status === "ended") cancelNextTrackPrefetch();
    }));
  } catch (error) {
    console.warn("[echo-multichannel] subscribe playback state failed:", error);
  }

  if (state.config.enabled) {
    await ensureHostOnBoot();
    await loadTrackSources();
    // 页面刷新或插件热重载后，旧的内存流已经失效；稍等宿主初始化完成再重建当前曲目的流。
    setTimeout(async () => {
      try {
        if (!state || !state.config.enabled) return;
        const store = ctx.stores.player;
        const current = store.currentAudioUrl || (store.currentTrackSnapshot && store.currentTrackSnapshot.audioUrl) || "";
        let nativePath = "";
        try {
          const nativeState = await window.electron.player.getState();
          nativePath = (nativeState && nativeState.path) || "";
        } catch {
          nativePath = "";
        }
        if (store.currentTrackId && streams.size === 0 && (isOwnStreamUrl(current) || isOwnStreamUrl(nativePath))) {
          await reloadCurrentTrack();
        }
      } catch (error) {
        console.warn("[echo-multichannel] deferred reload failed:", error);
      }
    }, 1500);
  }

  debugApi = {
    ctx,
    get state() { return state; },
    get hostSnapshot() { return hostSnapshot; },
    get webOrigin() { return webOrigin; },
    get streams() { return streams; },
    get prefetchInfo() { return prefetchInfo; },
    get decodedCache() { return decodedCache; },
    get rawSourceCache() { return rawSourceCache; },
    prepareStream,
    decodeAudio,
    detectSourceSampleRate,
    pickNextTrackForPrefetch,
    pickPrefetchCandidates,
    renderMultichannelPcm,
    fetchSourceBytes,
    applyHost,
    restoreHost,
    setEnabled,
    reloadCurrentTrack,
    reapply,
    playChannelTestTone,
    buildTestToneEntry,
    buildTestToneData,
    applyOutputDevice,
    syncOutputSettings,
    persistConfig,
    updateChannel,
    getGraph: () => window.electron.player.getAudioGraph(),
    getState: () => window.electron.player.getState(),
    async playTestUrl(url, token) {
      const tok = token || (await window.electron.player.beginSourceChange());
      const loaded = await window.electron.player.load(url, tok);
      await window.electron.player.play(tok);
      return loaded;
    },
    plain,
  };
  window.__echoMultichannel = debugApi;
  console.log("[echo-multichannel] activated", { webOrigin, enabled: state.config.enabled });
}

export async function deactivate() {
  try {
    unregisterTransformRegistration();
    for (const off of unsubscribers.splice(0)) {
      try { off?.(); } catch { /* ignore */ }
    }
    if (state && state.config.enabled) {
      // 插件被禁用时尽量把宿主设置恢复，避免留下独占/多声道配置。
      try {
        if (ctxRef && ctxRef.stores && ctxRef.stores.settings && hostSnapshot) {
          const settings = ctxRef.stores.settings;
          settings.audioChannels = hostSnapshot.audioChannels || "auto-safe";
          settings.exclusiveAudioDevice = Boolean(hostSnapshot.exclusiveAudioDevice);
          settings.outputDevice = hostSnapshot.outputDevice || "default";
          settings.trackTransitionMode = hostSnapshot.trackTransitionMode || "none";
          await sleep(450);
          await window.electron.player.restart();
          await reapplyHostAudioState();
        }
      } catch (error) {
        console.warn("[echo-multichannel] deactivate restore failed:", error);
      }
    }
  } catch (error) {
    console.warn("[echo-multichannel] deactivate error:", error);
  } finally {
    clearTimeout(saveTimer);
    clearTimeout(dirtyTimer);
    clearTimeout(trackSourcesSaveTimer);
    clearTimeout(toneTimer);
    cancelNextTrackPrefetch();
    toneGeneration += 1;
    toneActive = false;
    toneSavedPlayback = null;
    toneRestorePromise = null;
    if (styleDispose) {
      try { styleDispose(); } catch { /* ignore */ }
      styleDispose = null;
    }
    cancelAllStreams();
    clearMediaCaches();
    if (window.__echoMultichannel === debugApi) delete window.__echoMultichannel;
    debugApi = null;
    state = null;
    ctxRef = null;
    webReady = false;
    webOrigin = "";
    hostSnapshot = null;
  }
}
