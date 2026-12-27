import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// In EchoMusic, yieldToMain returns to the browser event loop through MessageChannel.
// Under Node's test runner those ports keep the process alive, so use its setTimeout fallback.
globalThis.MessageChannel = undefined;

// The renderer is pure DSP; evaluate only that section so tests do not need an EchoMusic window.
const source = readFileSync(new URL("../index.js", import.meta.url), "utf8");
const core = source.slice(0, source.indexOf("const NATIVE_DECODE_RATES"));
assert.ok(core.includes("async function renderMultichannelPcm"));
const dsp = new Function(`${core}\nreturn { renderMultichannelPcm, createDefaultConfig, AUTHOR, AUTHOR_MORSE, PLUGIN_VERSION };`)();

const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;
const stereo = (frames, left, right) => ({
  sampleRate: 48000,
  length: frames,
  numberOfChannels: 2,
  getChannelData: (i) => (i === 0 ? left : right),
});

async function render(audio, cfg, endFrame = audio.length) {
  const result = await dsp.renderMultichannelPcm(audio, cfg, { endFrame });
  return {
    channels: result.channels,
    samples: new Float32Array(result.bytes.buffer, result.bytes.byteOffset, result.bytes.byteLength / 4),
  };
}

function defaults(layout) {
  const cfg = dsp.createDefaultConfig();
  cfg.layout = layout;
  return cfg;
}

test("5.1 stereo: virtual center (L+R)/2, original fronts, same-side surrounds", async () => {
  const frames = 4096;
  const audio = stereo(frames, new Float32Array(frames).fill(0.6), new Float32Array(frames).fill(-0.2));
  const cfg = defaults("5.1");
  cfg.channels.LFE.enabled = false;
  const { channels, samples } = await render(audio, cfg);
  assert.equal(channels, 6);
  const n = (frames - 1) * 6;
  [0.6, -0.2, 0.2, 0, 0.6, -0.2].forEach((expected, slot) => {
    assert.ok(near(samples[n + slot], expected), `slot ${slot}: ${samples[n + slot]} != ${expected}`);
  });
});

test("left-only stereo: virtual center is 50% of L, plugin FR stays silent", async () => {
  const frames = 4096;
  const audio = stereo(frames, new Float32Array(frames).fill(0.6), new Float32Array(frames));
  const cfg = defaults("5.1");
  cfg.channels.LFE.enabled = false;
  const { samples } = await render(audio, cfg);
  const n = (frames - 1) * 6;
  assert.ok(near(samples[n + 0], 0.6));
  assert.ok(near(samples[n + 1], 0));
  assert.ok(near(samples[n + 2], 0.3));
  assert.ok(near(samples[n + 4], 0.6));
  assert.ok(near(samples[n + 5], 0));
});

test("FC switch and volume only control virtual center", async () => {
  const frames = 4096;
  const audio = stereo(frames, new Float32Array(frames).fill(0.6), new Float32Array(frames));
  const cfg = defaults("5.1");
  cfg.channels.LFE.enabled = false;
  cfg.channels.FC.enabled = false;
  let { samples } = await render(audio, cfg);
  let n = (frames - 1) * 6;
  assert.ok(near(samples[n + 2], 0));
  assert.ok(near(samples[n + 0], 0.6) && near(samples[n + 1], 0));
  cfg.channels.FC = { enabled: true, volume: 70 };
  ({ samples } = await render(audio, cfg));
  assert.ok(near(samples[n + 2], 0.21));
  cfg.channels.FC = { enabled: true, volume: 0 };
  ({ samples } = await render(audio, cfg));
  assert.ok(near(samples[n + 2], 0));
});

test("7.1 generates all eight virtual channels from stereo", async () => {
  const frames = 4096;
  const audio = stereo(frames, new Float32Array(frames).fill(0.6), new Float32Array(frames).fill(-0.2));
  const cfg = defaults("7.1");
  cfg.channels.LFE.enabled = false;
  const { channels, samples } = await render(audio, cfg);
  assert.equal(channels, 8);
  const n = (frames - 1) * 8;
  [0.6, -0.2, 0.2, 0, 0.6, -0.2, 0.6, -0.2].forEach((expected, slot) => {
    assert.ok(near(samples[n + slot], expected), `slot ${slot}: ${samples[n + slot]} != ${expected}`);
  });
});

test("2.x and 4.x layouts never synthesize a center, even when FC is enabled at 100%", async () => {
  const frames = 4096;
  const audio = stereo(frames, new Float32Array(frames).fill(0.6), new Float32Array(frames).fill(-0.2));
  for (const [layout, carrier, rear] of [["4.0", 6, true], ["4.1", 6, true], ["2.1", 6, false], ["2.0", 2, false]]) {
    const cfg = defaults(layout);
    const { channels, samples } = await render(audio, cfg);
    assert.equal(channels, carrier, `${layout} carrier`);
    const n = (frames - 1) * carrier;
    assert.ok(near(samples[n], 0.6), `${layout} FL`);
    assert.ok(near(samples[n + 1], -0.2), `${layout} FR`);
    if (carrier === 6) {
      assert.ok(near(samples[n + 2], 0), `${layout} FC silent`);
      if (rear) {
        assert.ok(near(samples[n + 4], 0.6) && near(samples[n + 5], -0.2), `${layout} rear copies`);
      } else {
        assert.ok(near(samples[n + 4], 0) && near(samples[n + 5], 0), `${layout} rear slots silent`);
      }
      if (layout === "4.0") assert.ok(near(samples[n + 3], 0), "4.0 has no LFE");
      else assert.ok(Math.abs(samples[n + 3]) > 1e-4, `${layout} virtual LFE has settled low-frequency energy`);
    }
  }
});

test("mono source feeds both sides and an equal-amplitude virtual center", async () => {
  const frames = 4096;
  const mono = { sampleRate: 48000, length: frames, numberOfChannels: 1, getChannelData: () => new Float32Array(frames).fill(0.4) };
  const cfg = defaults("5.1");
  cfg.channels.LFE.enabled = false;
  const { samples } = await render(mono, cfg);
  const n = (frames - 1) * 6;
  for (const slot of [0, 1, 2, 4, 5]) assert.ok(near(samples[n + slot], 0.4), `slot ${slot}`);
});

test("original 5.1 source passes all same-named channels through without adding a center", async () => {
  const values = [0.11, 0.12, 0.13, 0.14, 0.15, 0.16];
  const native = {
    sampleRate: 48000,
    length: 256,
    numberOfChannels: 6,
    getChannelData: (i) => new Float32Array(256).fill(values[i]),
  };
  const { samples } = await render(native, defaults("5.1"));
  values.forEach((expected, slot) => assert.ok(near(samples[255 * 6 + slot], expected), `slot ${slot}`));
});

test("open-source metadata and Morse-code easter egg", () => {
  assert.equal(dsp.AUTHOR.name, "KILL-STAR SX");
  assert.equal(dsp.AUTHOR.repository, "https://github.com/KILLSTARSX/echo-multichannel");
  assert.equal(dsp.AUTHOR.issues, "https://github.com/KILLSTARSX/echo-multichannel/issues");
  assert.equal(dsp.AUTHOR.pulls, "https://github.com/KILLSTARSX/echo-multichannel/pulls");
  const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
  assert.equal(manifest.version, dsp.PLUGIN_VERSION);
  assert.equal(manifest.author, dsp.AUTHOR.name);
  assert.equal(manifest.id, "echo-multichannel");
  const table = { A: ".-", I: "..", K: "-.-", L: ".-..", R: ".-.", S: "...", T: "-", X: "-..-" };
  const decoded = dsp.AUTHOR_MORSE.split(" ").map((code) => Object.keys(table).find((k) => table[k] === code)).join("");
  assert.equal(decoded, "KILLSTARSX");
  const license = readFileSync(new URL("../LICENSE", import.meta.url), "utf8");
  assert.ok(license.includes("Apache License") && license.includes("Version 2.0"));
});
