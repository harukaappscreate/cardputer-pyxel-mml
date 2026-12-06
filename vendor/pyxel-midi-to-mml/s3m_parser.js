// SPDX-License-Identifier: MIT
// Pyxel MIDI to MML — Copyright (c) 2026 haruka_apps
// Scream Tracker 3 (.s3m) binary parser, DSP sample analyzer, timeline expander, and binary builder.

import { getProgramName } from "./midi_parser.js";

const DRUM_NAME_RE =
  /(kick|\bbd\b|bdrum|bass ?dr|snare|\bsd\b|rimshot|\brim\b|clap|hihat|\bhh\b|hi-hat|cymbal|crash|ride|\btom\b|perc|shaker|cowbell|tamb|conga|bongo|clave)/i;
const BASS_NAME_RE = /(bass|\bbs\b|sub|808 ?bass)/i;
const PAD_NAME_RE = /(pad|string|choir|warm|synth|organ|sweep|brass)/i;
const PIANO_NAME_RE = /(piano|ep\b|key|harpsi|bell|chime|celesta|pluck|guitar|harp|arp)/i;
const VOICE_PCM_NAME_RE = /(vox|voice|vocal|speech|talk|say|laugh|shout|scream|break|loop|beat|fx\b)/i;

// Standard Scream Tracker 3 chromatic fine-period table (C..B)
const ST3_PERIODS = [1712, 1616, 1524, 1440, 1356, 1280, 1208, 1140, 1076, 1016, 960, 907];

const DRUM_LOWER_SET = new Set([35, 36, 37, 38, 39, 40, 41, 43, 45, 47, 48, 50]);

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function readU16LE(bytes, off) {
  return bytes[off] | (bytes[off + 1] << 8);
}

function readU32LE(bytes, off) {
  return (bytes[off] | (bytes[off + 1] << 8) | (bytes[off + 2] << 16) | (bytes[off + 3] << 24)) >>> 0;
}

function decodeAsciiZ(bytes, start, maxLen) {
  const end = Math.min(bytes.length, start + maxLen);
  let realEnd = start;
  while (realEnd < end && bytes[realEnd] !== 0) realEnd++;
  try {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(start, realEnd)).trim();
  } catch {
    return "";
  }
}

function s3mNoteToPeriod(oct, semi, c2spd) {
  return (8363 * 16 * ST3_PERIODS[semi]) / ((1 << Math.max(0, Math.min(10, oct))) * Math.max(1, c2spd));
}

function mapDrumNameToMidi(name, zcr, centroidHz = 2000, effDurSec = 0.5) {
  const low = (name || "").toLowerCase();
  if (/(kick|\bbd\b|bdrum|bass ?dr)/.test(low)) return 36;
  if (/(snare|\bsd\b|rim|clap)/.test(low)) return 38;
  if (/(open|opn|oh\b|ride)/.test(low)) return 46;
  if (/(crash|cymb|splash)/.test(low)) return 49;
  if (/(tom)/.test(low)) return 45;
  if (/(hat|\bhh\b|shaker|tamb)/.test(low)) return 42;
  if (centroidHz < 1100 && zcr < 0.12) return 36;
  if (effDurSec >= 1.1) return 49; // Long Crash / Boom / Wash
  if (centroidHz < 2200 && zcr < 0.18 && effDurSec < 0.85) return 36;
  if (effDurSec < 0.35 && centroidHz >= 2200) return 42;
  if (effDurSec >= 0.35 && effDurSec < 1.1 && centroidHz >= 2200) return 46;
  if (zcr > 0.45) return 42;
  if (zcr > 0.28) return 38;
  return 38;
}

/**
 * Iterative in-place Cooley-Tukey radix-2 complex FFT.
 */
function fftRadix2(re, im, inverse = false) {
  const n = re.length;
  let j = 0;
  for (let i = 1; i < n; i++) {
    let bit = n >> 1;
    while (j & bit) {
      j ^= bit;
      bit >>= 1;
    }
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }
  const sign = inverse ? 1 : -1;
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const angle = (sign * 2 * Math.PI) / size;
    const wStepRe = Math.cos(angle);
    const wStepIm = Math.sin(angle);
    for (let start = 0; start < n; start += size) {
      let wRe = 1;
      let wIm = 0;
      for (let k = 0; k < half; k++) {
        const idx0 = start + k;
        const idx1 = idx0 + half;
        const tRe = wRe * re[idx1] - wIm * im[idx1];
        const tIm = wRe * im[idx1] + wIm * re[idx1];
        re[idx1] = re[idx0] - tRe;
        im[idx1] = im[idx0] - tIm;
        re[idx0] += tRe;
        im[idx0] += tIm;
        const nextRe = wRe * wStepRe - wIm * wStepIm;
        wIm = wRe * wStepIm + wIm * wStepRe;
        wRe = nextRe;
      }
    }
  }
  if (inverse) {
    const invN = 1 / n;
    for (let i = 0; i < n; i++) {
      re[i] *= invN;
      im[i] *= invN;
    }
  }
}

function decodeInsPcmSamples(bytes, ins, ffi) {
  const off = ins.memOff;
  const len = ins.length;
  if (ins.type !== 1 || ins.pack !== 0 || !off || !len || off + 8 > bytes.length) return null;
  const is16 = (ins.flags & 4) !== 0;
  const step = is16 ? 2 : 1;
  const avail = Math.min(len, Math.floor((bytes.length - off) / step));
  if (avail < 16) return null;
  const signed = ffi === 1;
  const out = new Float64Array(avail);
  if (is16) {
    for (let i = 0; i < avail; i++) {
      const v16 = bytes[off + i * 2] | (bytes[off + i * 2 + 1] << 8);
      const sv = signed ? (v16 >= 32768 ? v16 - 65536 : v16) : v16 - 32768;
      out[i] = sv / 32768;
    }
  } else {
    for (let i = 0; i < avail; i++) {
      const b = bytes[off + i];
      const sv = signed ? (b >= 128 ? b - 256 : b) : b - 128;
      out[i] = sv / 128;
    }
  }
  return out;
}

/**
 * Pure-JS DSP pitch (FFT-YIN) and spectral feature analyzer for raw S3M PCM samples.
 */
function analyzePcmSample(bytes, ins, ffi) {
  const pcm = decodeInsPcmSamples(bytes, ins, ffi);
  if (!pcm || pcm.length < 16) return { valid: false };

  const len = pcm.length;
  const c2spd = Math.max(1000, ins.c2spd || 8363);

  // Full-sample active tail detection (20 ms blocks above 5% peak RMS) & 4-quarter envelope
  const blk = Math.max(64, Math.round(c2spd * 0.02));
  const numBlks = Math.max(1, Math.ceil(len / blk));
  const blkRms = new Float64Array(numBlks);
  let pkBlkRms = 0;
  for (let b = 0; b < numBlks; b++) {
    const s0 = b * blk;
    const s1 = Math.min(len, s0 + blk);
    let sq = 0;
    for (let i = s0; i < s1; i++) sq += pcm[i] * pcm[i];
    const r = Math.sqrt(sq / Math.max(1, s1 - s0));
    blkRms[b] = r;
    if (r > pkBlkRms) pkBlkRms = r;
  }
  let effEndSample = len;
  if (pkBlkRms > 1e-6) {
    let lastActiveBlk = 0;
    for (let b = 0; b < numBlks; b++) {
      if (blkRms[b] > 0.05 * pkBlkRms) lastActiveBlk = b;
    }
    effEndSample = Math.min(len, (lastActiveBlk + 1) * blk);
  }
  const effDurC4Sec = effEndSample / c2spd;

  // Temporal modulation features (50 ms blocks) for detecting speech/breakbeat/complex PCM
  const blk50 = Math.max(128, Math.round(c2spd * 0.05));
  const nBlk50 = Math.max(1, Math.floor(len / blk50));
  const rms50 = new Float64Array(nBlk50);
  const zcr50 = new Float64Array(nBlk50);
  let maxRms50 = 1e-6;
  for (let b = 0; b < nBlk50; b++) {
    const s0 = b * blk50;
    const s1 = s0 + blk50;
    let m50 = 0;
    for (let i = s0; i < s1; i++) m50 += pcm[i];
    m50 /= blk50;
    let sq50 = 0;
    let zc50 = 0;
    for (let i = s0; i < s1; i++) {
      const v = pcm[i] - m50;
      sq50 += v * v;
      if (i > s0 && (pcm[i - 1] - m50) * v < 0) zc50++;
    }
    const r = Math.sqrt(sq50 / blk50);
    rms50[b] = r;
    zcr50[b] = zc50 / blk50;
    if (r > maxRms50) maxRms50 = r;
  }
  const activeZcr = [];
  for (let b = 0; b < nBlk50; b++) {
    if (rms50[b] > 0.15 * maxRms50) activeZcr.push(zcr50[b]);
  }
  const activeDurSec = (activeZcr.length * blk50) / c2spd;
  const meanZcr50 = activeZcr.reduce((a, b) => a + b, 0) / Math.max(1, activeZcr.length);
  const zcrStd = Math.sqrt(
    activeZcr.reduce((a, b) => a + (b - meanZcr50) * (b - meanZcr50), 0) / Math.max(1, activeZcr.length)
  );
  let envMod = 0;
  for (let b = 1; b < nBlk50; b++) envMod += Math.abs(rms50[b] - rms50[b - 1]) / maxRms50;
  envMod /= Math.max(1, nBlk50 - 1);

  const qLen = Math.max(1, Math.floor(len / 4));
  const rms4 = [0, 0, 0, 0];
  let rms4Max = 1e-9;
  for (let q = 0; q < 4; q++) {
    const s0 = q * qLen;
    const s1 = q === 3 ? len : (q + 1) * qLen;
    let sq = 0;
    for (let i = s0; i < s1; i++) sq += pcm[i] * pcm[i];
    rms4[q] = Math.sqrt(sq / Math.max(1, s1 - s0));
    if (rms4[q] > rms4Max) rms4Max = rms4[q];
  }
  for (let q = 0; q < 4; q++) rms4[q] /= rms4Max;

  // Build N = 2048 analysis segment (tiled loop or post-transient non-loop body)
  const N = 2048;
  const isLooped = (ins.flags & 1) !== 0;
  let segStart = 0;
  let segEnd = len;
  if (isLooped && ins.loopEnd > ins.loopBeg && ins.loopBeg < len) {
    segStart = Math.max(0, ins.loopBeg);
    segEnd = Math.min(len, ins.loopEnd);
  } else {
    const skip = Math.min(Math.floor(len * 0.08), 256);
    if (len - skip >= 512) segStart = skip;
  }
  const sliceLen = Math.max(1, segEnd - segStart);
  const tiled = isLooped || sliceLen <= 128;
  const validLen = tiled ? N : Math.min(N, sliceLen);

  const ana = new Float64Array(N);
  if (tiled) {
    for (let i = 0; i < N; i++) ana[i] = pcm[segStart + (i % sliceLen)];
  } else {
    for (let i = 0; i < validLen; i++) ana[i] = pcm[segStart + i];
  }

  let mean = 0;
  for (let i = 0; i < validLen; i++) mean += ana[i];
  mean /= validLen;
  let sumSq = 0;
  let crossings = 0;
  let prevSign = 0;
  for (let i = 0; i < validLen; i++) {
    ana[i] -= mean;
    sumSq += ana[i] * ana[i];
    const s = ana[i] >= 0 ? 1 : -1;
    if (i > 0 && s !== prevSign) crossings++;
    prevSign = s;
  }
  const rms = Math.sqrt(sumSq / validLen);
  if (rms < 0.004) return { valid: false };
  const zcr = crossings / validLen;
  for (let i = 0; i < validLen; i++) ana[i] /= rms;

  // Compute Hann-windowed 2048-pt FFT spectrum for flatness & centroid
  const specRe = new Float64Array(N);
  const specIm = new Float64Array(N);
  const winDenom = Math.max(1, validLen - 1);
  for (let i = 0; i < validLen; i++) {
    const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / winDenom));
    specRe[i] = ana[i] * w;
  }
  fftRadix2(specRe, specIm, false);

  const halfN = N >> 1;
  const mag = new Float64Array(halfN + 1);
  let logSum = 0;
  let pwrSum = 0;
  let magSum = 0;
  let weightedFreqSum = 0;
  let maxMag = 0;
  for (let k = 1; k <= halfN; k++) {
    const pwr = specRe[k] * specRe[k] + specIm[k] * specIm[k] + 1e-18;
    const m = Math.sqrt(pwr);
    mag[k] = m;
    if (m > maxMag) maxMag = m;
    logSum += Math.log(pwr);
    pwrSum += pwr;
    const hz = (k * c2spd) / N;
    weightedFreqSum += hz * m;
    magSum += m;
  }
  const flat = Math.exp(logSum / halfN) / Math.max(1e-18, pwrSum / halfN);
  const centroidHz = magSum > 1e-12 ? weightedFreqSum / magSum : 0;

  // FFT-accelerated YIN pitch estimation
  const W = Math.min(1024, Math.floor(validLen / 2));
  const minLag = Math.max(2, Math.floor(c2spd / 2400));
  const maxLag = Math.min(1024, Math.floor(validLen - W - 1), Math.floor(c2spd / 32));
  let f0 = 0;
  let aperiodicity = 1;

  if (W >= 32 && maxLag > minLag + 2) {
    const faRe = new Float64Array(N);
    const faIm = new Float64Array(N);
    const fbRe = new Float64Array(N);
    const fbIm = new Float64Array(N);
    for (let i = 0; i < W; i++) faRe[i] = ana[i];
    const bLen = Math.min(validLen, W + maxLag + 1);
    for (let i = 0; i < bLen; i++) fbRe[i] = ana[i];

    fftRadix2(faRe, faIm, false);
    fftRadix2(fbRe, fbIm, false);

    // ifft(conj(fft(a)) * fft(b)) yields r[tau] = sum_{j=0}^{W-1} a[j] * b[j + tau]
    const ccRe = new Float64Array(N);
    const ccIm = new Float64Array(N);
    for (let k = 0; k < N; k++) {
      ccRe[k] = faRe[k] * fbRe[k] + faIm[k] * fbIm[k];
      ccIm[k] = faRe[k] * fbIm[k] - faIm[k] * fbRe[k];
    }
    fftRadix2(ccRe, ccIm, true);

    let e0 = 0;
    for (let i = 0; i < W; i++) e0 += ana[i] * ana[i];
    const cs = new Float64Array(bLen + 1);
    for (let i = 0; i < bLen; i++) cs[i + 1] = cs[i] + ana[i] * ana[i];

    const cmndf = new Float64Array(maxLag + 1);
    cmndf[0] = 1;
    let running = 0;
    for (let tau = 1; tau <= maxLag; tau++) {
      const eTau = cs[Math.min(bLen, W + tau)] - cs[Math.min(bLen, tau)];
      const d = Math.max(0, e0 + eTau - 2 * ccRe[tau]);
      running += d;
      cmndf[tau] = running > 1e-12 ? (d * tau) / running : 1;
    }

    let bestTau = -1;
    for (const thresh of [0.12, 0.22, 0.35]) {
      for (let t = minLag + 1; t < maxLag; t++) {
        if (cmndf[t] < thresh && cmndf[t] <= cmndf[t - 1] && cmndf[t] <= cmndf[t + 1]) {
          while (t + 1 < maxLag && cmndf[t + 1] < cmndf[t]) t++;
          bestTau = t;
          break;
        }
      }
      if (bestTau >= 0) break;
    }
    if (bestTau < 0) {
      bestTau = minLag;
      for (let t = minLag + 1; t < maxLag; t++) {
        if (cmndf[t] < cmndf[bestTau]) bestTau = t;
      }
    }

    let tauRef = bestTau;
    if (bestTau > 1 && bestTau < maxLag) {
      const y0 = cmndf[bestTau - 1];
      const y1 = cmndf[bestTau];
      const y2 = cmndf[bestTau + 1];
      const denom = y0 - 2 * y1 + y2;
      if (Math.abs(denom) > 1e-12) {
        tauRef = bestTau + clamp((0.5 * (y0 - y2)) / denom, -0.5, 0.5);
      }
    }
    f0 = c2spd / Math.max(1, tauRef);
    aperiodicity = cmndf[bestTau];
  }

  // Chorused/detuned looped synth FFT peak fallback when YIN periodicity is softened
  let effectiveAperiodicity = aperiodicity;
  if (isLooped && flat < 0.15 && (aperiodicity >= 0.65 || f0 < 32 || f0 > 2400)) {
    let bestBin = 0;
    let bestMag = 0;
    const minK = Math.max(1, Math.ceil((40 * N) / c2spd));
    const maxK = Math.min(halfN, Math.floor((2400 * N) / c2spd));
    for (let k = minK; k <= maxK; k++) {
      if (mag[k] > bestMag) {
        bestMag = mag[k];
        bestBin = k;
      }
    }
    if (bestBin > 0) {
      f0 = (bestBin * c2spd) / N;
      effectiveAperiodicity = Math.min(aperiodicity, 0.55);
    }
  }

  const rawF0 = f0;
  let wavetable = null;
  let wtTuneSemitones = 0;
  let wtDetuneCents = 0;

  if (rawF0 >= 32 && rawF0 <= 2400 && effectiveAperiodicity < 0.65) {
    const periodSamples = c2spd / rawF0;
    const wtLen = periodSamples >= 96 ? 128 : 64;
    const rawMidiAtC4 = 69 + 12 * Math.log2(rawF0 / 440);
    wtTuneSemitones = clamp(Math.round(rawMidiAtC4 - 60), -36, 36);
    wtDetuneCents = clamp(Math.round((rawMidiAtC4 - Math.round(rawMidiAtC4)) * 100), -50, 50);

    // Extract 1 clean period from steady-state slice and resample smoothly to 8-bit wavetable
    const srcLen = isLooped && sliceLen < Math.ceil(periodSamples) * 2 ? Math.max(sliceLen * 3, Math.ceil(periodSamples) + 8) : sliceLen;
    const src = new Float64Array(srcLen);
    let srcMean = 0;
    for (let i = 0; i < srcLen; i++) {
      const val = pcm[segStart + (i % sliceLen)];
      src[i] = val;
      srcMean += val;
    }
    srcMean /= srcLen;
    for (let i = 0; i < srcLen; i++) src[i] -= srcMean;

    const maxStart = Math.max(0, Math.floor(srcLen - periodSamples - 2));
    let z0 = Math.floor(maxStart * 0.35);
    const searchLo = Math.max(1, Math.floor(maxStart * 0.2));
    const searchHi = maxStart;
    let foundZero = false;
    for (let i = searchLo; i <= searchHi; i++) {
      if (src[i - 1] <= 0 && src[i] > 0) {
        z0 = i;
        foundZero = true;
        break;
      }
    }
    if (!foundZero) {
      for (let i = 1; i <= searchHi; i++) {
        if (src[i - 1] <= 0 && src[i] > 0) {
          z0 = i;
          break;
        }
      }
    }

    const cycle = new Float64Array(wtLen);
    for (let k = 0; k < wtLen; k++) {
      const pos = z0 + (k / wtLen) * periodSamples;
      const i0 = clamp(Math.floor(pos), 0, srcLen - 1);
      const i1 = clamp(i0 + 1, 0, srcLen - 1);
      const frac = pos - i0;
      cycle[k] = src[i0] * (1 - frac) + src[i1] * frac;
    }
    // Smooth boundary wrap so loop seam stays click-free
    if (wtLen >= 16) {
      cycle[wtLen - 4] = cycle[wtLen - 4] * 0.8 + cycle[0] * 0.2;
      cycle[wtLen - 3] = cycle[wtLen - 3] * 0.6 + cycle[0] * 0.4;
      cycle[wtLen - 2] = cycle[wtLen - 2] * 0.4 + cycle[0] * 0.6;
      cycle[wtLen - 1] = cycle[wtLen - 1] * 0.2 + cycle[0] * 0.8;
    } else if (wtLen >= 8) {
      cycle[wtLen - 2] = cycle[wtLen - 2] * (2 / 3) + cycle[0] * (1 / 3);
      cycle[wtLen - 1] = cycle[wtLen - 1] * (1 / 3) + cycle[0] * (2 / 3);
    }

    let cMean = 0;
    for (let k = 0; k < wtLen; k++) cMean += cycle[k];
    cMean /= wtLen;
    let cSq = 0;
    let cMax = 0;
    for (let k = 0; k < wtLen; k++) {
      cycle[k] -= cMean;
      cSq += cycle[k] * cycle[k];
      const a = Math.abs(cycle[k]);
      if (a > cMax) cMax = a;
    }
    const cRms = Math.sqrt(cSq / wtLen);
    if (cRms > 1e-4 && cMax > 1e-4) {
      const gainScale = Math.min(0.44 / cRms, 0.96 / cMax);
      wavetable = new Array(wtLen);
      for (let k = 0; k < wtLen; k++) {
        wavetable[k] = clamp(Math.round(128 + cycle[k] * gainScale * 126), 0, 255);
      }
    }
  }

  // Subharmonic illusion guard for standard 4-tone chiptune fallback under < 80 Hz
  if (f0 > 0 && f0 < 80 && maxMag > 1e-12) {
    const binF0 = Math.round((f0 * N) / c2spd);
    const bin2 = Math.round((2 * f0 * N) / c2spd);
    let pk1 = 0;
    for (let b = Math.max(1, binF0 - 1); b <= Math.min(halfN, binF0 + 1); b++) {
      if (mag[b] > pk1) pk1 = mag[b];
    }
    let pk2 = 0;
    for (let b = Math.max(1, bin2 - 2); b <= Math.min(halfN, bin2 + 2); b++) {
      if (mag[b] > pk2) pk2 = mag[b];
    }
    if (pk1 < 0.15 * maxMag && pk2 >= 0.45 * maxMag) {
      f0 *= 2;
    }
  }

  return {
    valid: true,
    f0,
    rawF0,
    aperiodicity,
    effectiveAperiodicity,
    flat,
    centroidHz,
    zcr,
    effEndSample,
    effDurC4Sec,
    activeDurSec,
    zcrStd,
    envMod,
    rawPcm: !(ins.flags & 1) && effDurC4Sec >= 0.02 ? pcm : null,
    rms4,
    wavetable,
    wtTuneSemitones,
    wtDetuneCents,
  };
}

function classifyInstrument(ins, bytes, ffi, distinctPitches) {
  const name = `${ins.name} ${ins.dosName}`.trim();
  const isLooped = (ins.flags & 1) !== 0;
  const ana =
    ins.type === 1 && ins.pack === 0
      ? analyzePcmSample(bytes, ins, ffi)
      : { valid: false };

  const zcr = ana.valid ? ana.zcr : 0;
  const centroidHz = ana.valid ? ana.centroidHz : 2000;
  const effDurC4Sec = ana.valid ? ana.effDurC4Sec : ins.length / Math.max(1000, ins.c2spd || 8363);
  const effEndSample = ana.valid ? ana.effEndSample : ins.length;

  const isComplexPcm =
    ana.valid &&
    !isLooped &&
    ana.activeDurSec >= 0.40 &&
    ((distinctPitches <= 3 && ana.activeDurSec >= 0.50 && (ana.envMod >= 0.14 || ana.zcrStd >= 0.10)) ||
      (distinctPitches <= 4 && ana.aperiodicity >= 0.65 && ana.zcrStd >= 0.10 && ana.activeDurSec >= 0.70) ||
      (distinctPitches <= 3 && VOICE_PCM_NAME_RE.test(name)));

  const nameLooksDrum = DRUM_NAME_RE.test(name);
  const dspLooksDrum =
    ana.valid &&
    ((!isLooped &&
      ((ana.aperiodicity >= 0.65 && (ana.flat >= 0.02 || distinctPitches <= 3)) ||
        (distinctPitches <= 3 && ana.f0 < 32) ||
        ana.flat >= 0.22 ||
        (ana.zcr >= 0.30 && ana.aperiodicity >= 0.55))) ||
      (isLooped && (ana.flat >= 0.08 || (ana.zcr >= 0.35 && ana.aperiodicity >= 0.65))));
  const isDrum = dspLooksDrum || (distinctPitches <= 3 && nameLooksDrum);
  const isDrumSample = Boolean(
    isDrum &&
      !isComplexPcm &&
      ana.valid &&
      !isLooped &&
      ana.rawPcm &&
      effDurC4Sec >= 0.02 &&
      effDurC4Sec <= 3.0
  );

  if (isDrum) {
    return {
      isDrum: true,
      isComplexPcm,
      isDrumSample,
      rawPcm: isComplexPcm || isDrumSample ? ana.rawPcm : null,
      pcmSampleId: -1,
      drumPitch: mapDrumNameToMidi(name, zcr, centroidHz, effDurC4Sec),
      program: 0,
      tuneSemitones: 0,
      wtTuneSemitones: 0,
      wtDetuneCents: 0,
      wavetable: null,
      wtToneId: 0,
      autoTone: 3,
      autoEnvSlot: 1,
      effEndSample,
      effDurC4Sec,
    };
  }

  let tuneSemitones = 0;
  const effAperiod = ana.effectiveAperiodicity ?? ana.aperiodicity;
  if (ana.valid && ana.f0 >= 32 && ana.f0 <= 2400 && effAperiod < 0.65) {
    const midiAtC4 = 69 + 12 * Math.log2(ana.f0 / 440);
    tuneSemitones = clamp(Math.round(midiAtC4 - 60), -36, 36);
  }
  const midiAtC4 = 60 + tuneSemitones;
  const wtTuneSemitones = ana.valid && ana.wavetable ? ana.wtTuneSemitones : tuneSemitones;
  const wtDetuneCents = ana.valid && ana.wavetable ? ana.wtDetuneCents : 0;

  let program = 80;
  let autoTone = 1;
  let autoEnvSlot = 1;

  const centroidOverF0 = ana.valid && ana.f0 > 0 ? centroidHz / ana.f0 : 4;
  if (BASS_NAME_RE.test(name) || midiAtC4 < 50 || (ana.valid && centroidHz < 650)) {
    program = 38;
    // Triangle (@0) has gain=1.0 and no even harmonics; use Pulse 25% (@2) when rich harmonics exist
    autoTone = ana.valid && centroidHz >= 480 && centroidOverF0 >= 4.5 ? 2 : 0;
    autoEnvSlot = 4;
  } else if (!isLooped && ana.valid && effDurC4Sec < 0.75) {
    program = 0;
    autoTone = centroidHz > 1800 ? 2 : 1;
    autoEnvSlot = 2;
  } else if (PAD_NAME_RE.test(name) || (isLooped && ana.valid && ana.rms4[0] < ana.rms4[1] * 0.6)) {
    program = 89;
    autoTone = midiAtC4 < 62 ? (centroidOverF0 >= 4.0 ? 2 : 0) : 1;
    autoEnvSlot = 3;
  } else if (PIANO_NAME_RE.test(name)) {
    program = 0;
    autoTone = 1;
    autoEnvSlot = 2;
  } else if (midiAtC4 >= 76 || (ana.valid && centroidHz >= 2100)) {
    program = 80;
    autoTone = 2;
    autoEnvSlot = 1;
  }

  return {
    isDrum: false,
    isComplexPcm,
    isDrumSample: false,
    rawPcm: isComplexPcm ? ana.rawPcm : null,
    pcmSampleId: -1,
    drumPitch: 36,
    program,
    tuneSemitones,
    wtTuneSemitones,
    wtDetuneCents,
    wavetable: ana.valid ? ana.wavetable : null,
    wtToneId: 0,
    autoTone,
    autoEnvSlot,
    effEndSample,
    effDurC4Sec,
  };
}

function unpackPattern(bytes, patOff) {
  const rows = Array.from({ length: 64 }, () => []);
  if (!patOff || patOff + 2 > bytes.length) return rows;
  const packedLen = readU16LE(bytes, patOff);
  let p = patOff + 2;
  const end = Math.min(bytes.length, patOff + Math.max(2, packedLen));
  let row = 0;
  while (row < 64 && p < end) {
    const what = bytes[p++];
    if (what === 0) {
      row++;
      continue;
    }
    const ch = what & 31;
    let note = 255;
    let instr = 0;
    let vol = 255;
    let cmd = 0;
    let param = 0;
    if (what & 32) {
      if (p + 1 >= end) break;
      note = bytes[p++];
      instr = bytes[p++];
    }
    if (what & 64) {
      if (p >= end) break;
      vol = bytes[p++];
    }
    if (what & 128) {
      if (p + 1 >= end) break;
      cmd = bytes[p++];
      param = bytes[p++];
    }
    rows[row].push({ ch, note, instr, vol, cmd, param });
  }
  return rows;
}

export function isS3mBytes(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < 96) return false;
  return (
    bytes[0x2c] === 0x53 &&
    bytes[0x2d] === 0x43 &&
    bytes[0x2e] === 0x52 &&
    bytes[0x2f] === 0x4d
  );
}

export function parseS3m(input, fileName = "song.s3m") {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (!isS3mBytes(bytes)) {
    throw new Error("S3M ヘッダ (SCRM) が見つかりません。.s3m ファイルか確認してください");
  }

  const songName = decodeAsciiZ(bytes, 0, 28) || String(fileName).replace(/\.s3m$/i, "");
  const ordNum = readU16LE(bytes, 0x20);
  const insNum = readU16LE(bytes, 0x22);
  const patNum = readU16LE(bytes, 0x24);
  const s3mFlags = readU16LE(bytes, 0x26);
  const ffi = readU16LE(bytes, 0x2a) || 2;
  const initSpeed = bytes[0x31] || 6;
  const initTempo = bytes[0x32] >= 32 ? bytes[0x32] : 125;

  const minHeaderEnd = 0x60 + ordNum + insNum * 2 + patNum * 2;
  if (minHeaderEnd > bytes.length) {
    throw new Error("S3M ヘッダ長またはテーブルサイズがファイル長を超えています");
  }

  const enabledChs = new Set();
  for (let ch = 0; ch < 32; ch++) {
    const s = bytes[0x40 + ch];
    if ((s & 0x80) === 0 && s < 16) {
      enabledChs.add(ch);
    }
  }

  const orders = [];
  for (let i = 0; i < ordNum; i++) {
    orders.push(bytes[0x60 + i]);
  }

  const insBase = 0x60 + ordNum;
  const patBase = insBase + insNum * 2;
  const patterns = [];
  for (let i = 0; i < patNum; i++) {
    const off = readU16LE(bytes, patBase + i * 2) * 16;
    patterns.push(unpackPattern(bytes, off));
  }

  // First pass: collect distinct pitches used per instrument across all patterns
  const insPitchSets = Array.from({ length: insNum + 1 }, () => new Set());
  const scanLastIns = new Int32Array(32);
  for (const pat of patterns) {
    for (const rowEvs of pat) {
      for (const ev of rowEvs) {
        if (ev.instr > 0 && ev.instr <= insNum) scanLastIns[ev.ch] = ev.instr;
        const useIns = ev.instr > 0 ? ev.instr : scanLastIns[ev.ch];
        if (ev.note < 254 && (ev.note & 0x0f) < 12 && useIns > 0 && useIns <= insNum) {
          insPitchSets[useIns].add(ev.note);
        }
      }
    }
  }

  const instruments = [null]; // 1-indexed
  for (let i = 0; i < insNum; i++) {
    const off = readU16LE(bytes, insBase + i * 2) * 16;
    if (!off || off + 80 > bytes.length) {
      instruments.push({
        type: 0,
        name: `Ins ${i + 1}`,
        dosName: "",
        defaultVol: 64,
        c2spd: 8363,
        length: 0,
        loopBeg: 0,
        loopEnd: 0,
        flags: 0,
        pack: 0,
        memOff: 0,
        isDrum: false,
        drumPitch: 36,
        program: 80,
        tuneSemitones: 0,
        wtTuneSemitones: 0,
        wtDetuneCents: 0,
        wavetable: null,
        wtToneId: 0,
        autoTone: 1,
        autoEnvSlot: 1,
        effEndSample: 0,
        effDurC4Sec: 0,
      });
      continue;
    }
    const memHi = bytes[off + 0x0d];
    const memLo = readU16LE(bytes, off + 0x0e);
    const ins = {
      type: bytes[off],
      dosName: decodeAsciiZ(bytes, off + 1, 12),
      memOff: ((memHi << 16) | memLo) * 16,
      length: readU32LE(bytes, off + 0x10),
      loopBeg: readU32LE(bytes, off + 0x14),
      loopEnd: readU32LE(bytes, off + 0x18),
      defaultVol: Math.min(64, bytes[off + 0x1c] || 64),
      pack: bytes[off + 0x1e],
      flags: bytes[off + 0x1f],
      c2spd: readU32LE(bytes, off + 0x20) || 8363,
      name: decodeAsciiZ(bytes, off + 0x30, 28) || `Ins ${i + 1}`,
    };
    const distinctCnt = insPitchSets[i + 1] ? insPitchSets[i + 1].size : 0;
    Object.assign(ins, classifyInstrument(ins, bytes, ffi, distinctCnt));
    instruments.push(ins);
  }

  // Deduplicate extracted 8-bit wavetables and allocate Pyxel custom tones starting at @7
  const customTones = [];
  const wtSigToId = new Map();
  let nextCustomToneId = 7;
  for (let i = 1; i < instruments.length; i++) {
    const ins = instruments[i];
    if (!ins || ins.isDrum || !ins.wavetable) continue;
    const sig = ins.wavetable.join(",");
    let tid = wtSigToId.get(sig);
    if (tid === undefined && customTones.length < 32) {
      tid = nextCustomToneId++;
      wtSigToId.set(sig, tid);
      const slotNum = tid - 6;
      customTones.push({
        id: tid,
        name: `S3M Wave #${slotNum}`,
        shortName: `S3M#${slotNum}`,
        mode: 0,
        sample_bits: 8,
        wavetable: ins.wavetable,
        gain: 0.35,
        custom: true,
      });
    }
    if (tid !== undefined) ins.wtToneId = tid;
  }

  // Register complex & one-shot drum non-looped PCM instruments for pure-MML wavetable playback
  const rawPcmCandidates = [];
  for (let i = 1; i < instruments.length; i++) {
    const ins = instruments[i];
    if (!ins || !ins.isComplexPcm || !ins.rawPcm || rawPcmCandidates.length >= 24) continue;
    ins.pcmSampleId = rawPcmCandidates.length;
    rawPcmCandidates.push({ id: ins.pcmSampleId, insIndex: i, ins, kind: "complex" });
  }
  for (let i = 1; i < instruments.length; i++) {
    const ins = instruments[i];
    if (!ins || ins.isComplexPcm || !ins.isDrumSample || !ins.rawPcm || rawPcmCandidates.length >= 40) continue;
    ins.pcmSampleId = rawPcmCandidates.length;
    rawPcmCandidates.push({ id: ins.pcmSampleId, insIndex: i, ins, kind: "drum" });
  }

  if (enabledChs.size === 0) {
    for (const pat of patterns) {
      for (const r of pat) {
        for (const ev of r) enabledChs.add(ev.ch);
      }
    }
  }

  // Timeline expansion (ticksPerQuarter = 48, 1 S3M tick = 2 ticks -> speed 6 = 12 ticks = 16th note)
  const ticksPerQuarter = 48;
  const barTicks = 192;
  const tempoMap = [{ tick: 0, bpm: initTempo }];
  let curSpeed = initSpeed;
  let curTempo = initTempo;
  let curTick = 0;

  const melNotes = Array.from({ length: 32 }, () => []);
  const allDrumNotes = [];
  const chState = Array.from({ length: 32 }, () => ({
    activeNote: null,
    lastInstr: 1,
    lastPitch: 60,
    vol64: 54,
    lastVol: 100,
    lastSharedParam: 0,
    lastGParam: 0,
    lastHParam: 0,
    lastOParam: 0,
    period: 0,
    portaTargetPeriod: 0,
    portaTargetPitch: 60,
    mainInstr: 0,
  }));

  const foldMidiToRange = (m) => {
    let p = Math.round(m);
    while (p < 24) p += 12;
    while (p > 108) p -= 12;
    return p;
  };

  const vol64ToMidi = (v64, tone = 1) => {
    if (v64 <= 0) return 0;
    const toneScale = tone === 0 ? 0.55 : 1.0; // Triangle @0 is 3.33x higher gain in Pyxel than @1/@2
    return clamp(Math.round((v64 / 64) * 122 * toneScale), 12, 127);
  };

  const closeActive = (st, atTick) => {
    const n = st.activeNote;
    if (!n) return;
    st.activeNote = null;
    if (n.volPeak <= 0) return;
    let endTick = n.naturalEndTick > 0 ? Math.min(atTick, n.naturalEndTick) : atTick;
    endTick = Math.max(n.startTick + 1, endTick);
    const avgVol64 = n.volTicks > 0 ? n.volSum / n.volTicks : n.volStart;
    const isPercussiveDecay = n.volEnd < n.volPeak * 0.45 && endTick - n.startTick < 144;
    const effVol64 = isPercussiveDecay
      ? Math.max(avgVol64, n.volPeak * 0.82)
      : Math.max(avgVol64, Math.min(n.volPeak, avgVol64 * 1.15));
    const velocity = vol64ToMidi(effVol64, n.tone);
    const wtVelocity = vol64ToMidi(effVol64, 1);
    if (velocity <= 0) return;

    let envSlot = n.baseEnvSlot || 1;
    if (!n.isDrum) {
      if (
        n.volStart <= 16 &&
        n.volPeak >= n.volStart + 18 &&
        n.volEnd <= n.volPeak * 0.5 &&
        endTick - n.startTick >= 48
      ) {
        envSlot = 7; // Arch swell-then-fade
      } else if (n.volStart <= 12 && n.volPeak >= n.volStart + 16) {
        envSlot = 3; // Swell / fade-in pad
      } else if (n.volPeak >= 24 && n.volEnd <= n.volPeak * 0.45 && endTick - n.startTick >= 24) {
        envSlot = 5; // Smooth fade-out
      } else if (n.skipAttack) {
        envSlot = 6; // Looped Oxx attack-skip
      }
      if ((envSlot === 3 || envSlot === 7) && endTick - n.startTick < 36) {
        envSlot = 1; // Fast attack for short arpeggio/16th notes
      }
    }

    const finalized = {
      ch: n.ch,
      isDrum: n.isDrum,
      startTick: n.startTick,
      endTick,
      pitch: n.pitch,
      wtPitch: n.wtPitch,
      velocity,
      wtVelocity,
      tone: n.tone,
      wtTone: n.wtTone,
      detuneCents: n.detuneCents,
      skipAttack: n.skipAttack,
      effDurTicks: n.effDurTicks || 0,
      envSlot,
      vibrato: n.vibrato,
      glideFrom: n.glideFrom,
      wtGlideFrom: n.wtGlideFrom,
      glideTicks: n.glideTicks,
      pcmSampleId: n.pcmSampleId ?? -1,
      baseMidi: n.baseMidi ?? 60,
      pcmOffsetSec: n.pcmOffsetSec || 0,
      pcmVol64: n.pcmVol64 ?? Math.round(effVol64),
    };
    if (finalized.isDrum) {
      allDrumNotes.push(finalized);
    } else {
      melNotes[finalized.ch].push(finalized);
    }
  };

  const makeActiveNote = ({
    ch,
    isDrum,
    startTick,
    rowTicks,
    pitch,
    wtPitch,
    vol64,
    insObj,
    naturalEndTick = 0,
    effDurTicks = 0,
    startPeriod = 0,
    vibrato = false,
    skipAttack = false,
    glideFrom = null,
    wtGlideFrom = null,
    glideTicks = 0,
    baseMidi = 60,
    pcmOffsetSec = 0,
  }) => ({
    ch,
    isDrum,
    startTick,
    endTick: startTick + Math.max(2, rowTicks),
    pitch,
    wtPitch: wtPitch ?? pitch,
    volStart: vol64,
    volPeak: vol64,
    volEnd: vol64,
    volSum: vol64 * rowTicks,
    volTicks: rowTicks,
    tone: insObj?.autoTone ?? 1,
    wtTone: insObj?.wtToneId || (insObj?.autoTone ?? 1),
    detuneCents: insObj?.wtDetuneCents || 0,
    baseEnvSlot: insObj?.autoEnvSlot ?? 1,
    vibrato,
    skipAttack,
    effDurTicks,
    glideFrom,
    wtGlideFrom,
    glideTicks,
    naturalEndTick,
    startPeriod,
    pcmSampleId: insObj?.pcmSampleId ?? -1,
    baseMidi,
    pcmOffsetSec,
    pcmVol64: vol64,
    rowTagged: true,
  });

  const visitSet = new Set();
  let ordIdx = 0;
  let startRow = 0;
  let rowCountGuard = 0;
  const MAX_ROWS = 16384;

  while (ordIdx < orders.length && rowCountGuard < MAX_ROWS) {
    const ordPat = orders[ordIdx];
    if (ordPat === 255) break;
    if (ordPat === 254 || ordPat >= patNum) {
      ordIdx++;
      startRow = 0;
      continue;
    }

    const pat = patterns[ordPat];
    let jumped = false;

    for (let row = startRow; row < 64 && rowCountGuard < MAX_ROWS; row++) {
      const visitKey = `${ordIdx}:${row}`;
      if (visitSet.has(visitKey)) {
        ordIdx = orders.length;
        jumped = true;
        break;
      }
      visitSet.add(visitKey);
      rowCountGuard++;

      // Expire non-looped notes before new row events arrive
      for (const ch of enabledChs) {
        const st = chState[ch];
        if (st.activeNote && st.activeNote.naturalEndTick > 0 && curTick >= st.activeNote.naturalEndTick) {
          closeActive(st, st.activeNote.naturalEndTick);
        }
      }

      const rowEvs = pat[row];
      let nextOrderJump = -1;
      let nextRowBreak = -1;

      for (const ev of rowEvs) {
        if (!enabledChs.has(ev.ch)) continue;
        if (ev.cmd === 1 && ev.param > 0) {
          curSpeed = ev.param;
        } else if (ev.cmd === 2 && ev.param < orders.length) {
          nextOrderJump = ev.param;
        } else if (ev.cmd === 3) {
          const bcd = ((ev.param >> 4) & 0x0f) * 10 + (ev.param & 0x0f);
          nextRowBreak = Math.max(0, Math.min(63, bcd));
        } else if (ev.cmd === 20 && ev.param >= 0x20) {
          curTempo = Math.max(32, Math.min(255, ev.param));
          if (tempoMap.length && tempoMap[tempoMap.length - 1].tick === curTick) {
            tempoMap[tempoMap.length - 1].bpm = curTempo;
          } else {
            tempoMap.push({ tick: curTick, bpm: curTempo });
          }
        }
      }

      const rowTicks = Math.max(2, curSpeed * 2);
      for (const ch of enabledChs) {
        if (chState[ch].activeNote) chState[ch].activeNote.rowTagged = false;
      }

      for (const ev of rowEvs) {
        if (!enabledChs.has(ev.ch)) continue;
        const st = chState[ev.ch];

        if (ev.param > 0) {
          if (
            ev.cmd === 4 || ev.cmd === 5 || ev.cmd === 6 || ev.cmd === 9 ||
            ev.cmd === 10 || ev.cmd === 11 || ev.cmd === 12 || ev.cmd === 17 ||
            ev.cmd === 18 || ev.cmd === 19
          ) {
            st.lastSharedParam = ev.param;
          }
          if (ev.cmd === 7) st.lastGParam = ev.param;
          if (ev.cmd === 8) st.lastHParam = ev.param;
          if (ev.cmd === 15) st.lastOParam = ev.param;
        }

        const insObjPrev = instruments[st.lastInstr];
        let instrId = st.lastInstr;
        const isTonePorta = ev.cmd === 7 || ev.cmd === 12;
        if (ev.instr > 0 && ev.instr < instruments.length) {
          instrId = ev.instr;
          st.lastInstr = instrId;
          const insObj = instruments[instrId];
          if (insObj) {
            st.vol64 = insObj.defaultVol;
            st.lastVol = vol64ToMidi(st.vol64);
            if (isTonePorta && st.activeNote && ev.note !== 254) {
              st.activeNote.volPeak = Math.max(st.activeNote.volPeak, st.vol64);
              st.activeNote.volEnd = st.vol64;
            }
          }
          if (insObj && !insObj.isDrum && !st.mainInstr) {
            st.mainInstr = instrId;
          }
        }
        if (ev.vol <= 64) {
          st.vol64 = ev.vol;
          st.lastVol = vol64ToMidi(st.vol64);
          if (st.activeNote && ev.note === 255) {
            st.activeNote.volPeak = Math.max(st.activeNote.volPeak, st.vol64);
            st.activeNote.volEnd = st.vol64;
          }
        }

        const insObj = instruments[instrId] || insObjPrev || instruments[1];
        const isDrum = Boolean(insObj?.isDrum);
        const s3mExtCmd = ev.cmd === 19 ? (ev.param >> 4) & 0x0f : -1;
        const s3mExtVal = ev.cmd === 19 ? ev.param & 0x0f : 0;

        const delayS3mTicks = s3mExtCmd === 0x0d ? Math.min(curSpeed - 1, s3mExtVal) : 0;
        const noteStartTick = curTick + delayS3mTicks * 2;
        const cutTick = s3mExtCmd === 0x0c ? curTick + Math.max(1, Math.min(curSpeed, s3mExtVal)) * 2 : -1;

        // Volume 0 stops sustaining note unless a slide-up happens on this row
        const dParamCheck = ev.param > 0 ? ev.param : st.lastSharedParam;
        const hasSlideUp = (ev.cmd === 4 || ev.cmd === 11 || ev.cmd === 12) && (dParamCheck & 0x0f) === 0 && dParamCheck > 0;
        let pendingZeroSlideCut = false;
        if (ev.vol === 0 && ev.note === 255 && !hasSlideUp) {
          closeActive(st, noteStartTick);
        }

        // Dxy (4), Kxy (11), Lxy (12) volume slide with ST3 shared memory
        if (ev.cmd === 4 || ev.cmd === 11 || ev.cmd === 12) {
          const dp = ev.param > 0 ? ev.param : st.lastSharedParam;
          if (dp > 0) {
            const hi = (dp >> 4) & 0x0f;
            const lo = dp & 0x0f;
            const slideSteps = (s3mFlags & 0x40) !== 0 ? curSpeed : Math.max(1, curSpeed - 1);
            if (hi === 0x0f && lo > 0) st.vol64 = Math.max(0, st.vol64 - lo);
            else if (lo === 0x0f && hi > 0) st.vol64 = Math.min(64, st.vol64 + hi);
            else if (hi > 0 && lo === 0) st.vol64 = Math.min(64, st.vol64 + hi * slideSteps);
            else if (lo > 0 && hi === 0) st.vol64 = Math.max(0, st.vol64 - lo * slideSteps);
            st.lastVol = vol64ToMidi(st.vol64);
            if (st.vol64 <= 0) {
              if (ev.note < 254) closeActive(st, noteStartTick);
              else pendingZeroSlideCut = true;
            } else if (st.activeNote && ev.note === 255) {
              st.activeNote.volPeak = Math.max(st.activeNote.volPeak, st.vol64);
              st.activeNote.volEnd = st.vol64;
            }
          }
        }

        // Kxy (11) & Hxy (8) vibrato tagging
        if ((ev.cmd === 8 || ev.cmd === 11) && st.activeNote && !st.activeNote.isDrum) {
          st.activeNote.vibrato = true;
        }

        const isArp = ev.cmd === 10 && (ev.param || st.lastSharedParam) > 0 && !isDrum;
        const arpParam = ev.param || st.lastSharedParam;
        const retriggerY = ev.cmd === 17 ? (ev.param || st.lastSharedParam) & 0x0f : 0;

        // Tone portamento stepping helper
        const applyPortaStep = () => {
          if (!st.activeNote || isDrum || st.period <= 0 || st.portaTargetPeriod <= 0) return;
          const prevPeriod = st.period;
          const perTickStep = Math.max(1, (st.lastGParam || 1) * 4);
          const step = perTickStep * Math.max(1, curSpeed - 1);
          if (st.period < st.portaTargetPeriod) {
            st.period = Math.min(st.portaTargetPeriod, st.period + step);
          } else if (st.period > st.portaTargetPeriod) {
            st.period = Math.max(st.portaTargetPeriod, st.period - step);
          }
          const movedPeriod = Math.abs(st.period - prevPeriod);
          const actualPyxelTicks = (movedPeriod / perTickStep) * 2;
          const emitGlide = actualPyxelTicks >= 2.0;
          const shift = st.activeNote.startPeriod > 0 ? 12 * Math.log2(st.activeNote.startPeriod / st.period) : 0;
          const nextPitch = clamp(st.activeNote.pitch + Math.round(shift), 24, 108);
          const nextWtPitch = clamp((st.activeNote.wtPitch ?? st.activeNote.pitch) + Math.round(shift), 16, 108);
          if (nextPitch !== st.activeNote.pitch && (Math.abs(shift) >= 1.5 || st.period === st.portaTargetPeriod)) {
            const prevPitch = st.activeNote.pitch;
            const prevWtPitch = st.activeNote.wtPitch ?? prevPitch;
            closeActive(st, noteStartTick);
            st.lastPitch = nextPitch;
            st.activeNote = makeActiveNote({
              ch: ev.ch,
              isDrum: false,
              startTick: noteStartTick,
              rowTicks,
              pitch: nextPitch,
              wtPitch: nextWtPitch,
              vol64: Math.max(1, st.vol64),
              insObj,
              startPeriod: st.period,
              vibrato: ev.cmd === 8 || ev.cmd === 11,
              glideFrom: emitGlide ? prevPitch : null,
              wtGlideFrom: emitGlide ? prevWtPitch : null,
              glideTicks: emitGlide ? clamp(Math.round(actualPyxelTicks), 2, Math.min(18, rowTicks * 2)) : 0,
            });
          }
        };

        if (ev.note === 254) {
          closeActive(st, noteStartTick);
        } else if (ev.note < 254) {
          const oct = (ev.note >> 4) & 0x0f;
          const semi = ev.note & 0x0f;
          if (semi < 12) {
            const baseMidi = (oct + 1) * 12 + semi;
            const pitch = isDrum
              ? insObj.drumPitch
              : foldMidiToRange(baseMidi + (insObj?.tuneSemitones || 0));
            const wtPitch = isDrum
              ? insObj.drumPitch
              : clamp(baseMidi + (insObj?.wtTuneSemitones ?? insObj?.tuneSemitones ?? 0), 16, 108);
            const notePer = s3mNoteToPeriod(oct, semi, insObj?.c2spd || 8363);

            // Handle Gxx / Lxy tone portamento onto a sustaining note cleanly without hard retrigger
            if (isTonePorta && st.activeNote && !isDrum && !st.activeNote.isDrum && st.period > 0) {
              st.portaTargetPeriod = notePer;
              st.portaTargetPitch = pitch;
              applyPortaStep();
            } else {
              closeActive(st, noteStartTick);
              st.period = notePer;
              st.portaTargetPeriod = notePer;
              st.portaTargetPitch = pitch;
              st.lastPitch = pitch;

              const isLoopedIns = Boolean(insObj && (insObj.flags & 1) !== 0);
              const skipAttack = Boolean(ev.cmd === 15 && (ev.param || st.lastOParam) > 0 && isLoopedIns);

              // Non-looped natural sample playback duration & Oxx offset
              let naturalEndTick = 0;
              let effDurTicks = 0;
              let pcmOffsetSec = 0;
              if (insObj && !isLoopedIns && insObj.effEndSample > 0) {
                const oParam = ev.cmd === 15 ? (ev.param || st.lastOParam) : 0;
                const offsetSamples = oParam * 256;
                const remSamples = Math.max(0, insObj.effEndSample - offsetSamples);
                if (remSamples <= 0) {
                  continue;
                }
                const playRate = (insObj.c2spd || 8363) * Math.pow(2, (baseMidi - 60) / 12);
                pcmOffsetSec = offsetSamples / Math.max(1000, playRate);
                const natTicks = Math.max(2, Math.round((remSamples / playRate) * (curTempo / 60) * ticksPerQuarter));
                naturalEndTick = noteStartTick + natTicks;
                effDurTicks = clamp(natTicks, 6, 64);
              }

              if (st.vol64 <= 0 && !pendingZeroSlideCut) continue;

              if (isArp) {
                const x = (arpParam >> 4) & 0x0f;
                const y = arpParam & 0x0f;
                const arpOffsets = [0, x, y];
                const arpStep = Math.max(3, Math.floor(rowTicks / 3));
                let stepIdx = 0;
                for (let t = noteStartTick; t < curTick + rowTicks; t += arpStep) {
                  const segEnd = Math.min(curTick + rowTicks, cutTick > t ? cutTick : curTick + rowTicks, t + arpStep);
                  if (segEnd <= t) break;
                  const offSemi = arpOffsets[stepIdx % 3];
                  melNotes[ev.ch].push({
                    ch: ev.ch,
                    isDrum: false,
                    startTick: t,
                    endTick: segEnd,
                    pitch: clamp(pitch + offSemi, 24, 108),
                    wtPitch: clamp(wtPitch + offSemi, 16, 108),
                    velocity: st.lastVol || 80,
                    wtVelocity: st.lastVol || 80,
                    tone: insObj?.autoTone ?? 1,
                    wtTone: insObj?.wtToneId || (insObj?.autoTone ?? 1),
                    detuneCents: insObj?.wtDetuneCents || 0,
                    skipAttack,
                    effDurTicks: 0,
                    envSlot: insObj?.autoEnvSlot ?? 1,
                    vibrato: false,
                    glideFrom: null,
                    wtGlideFrom: null,
                    glideTicks: 0,
                  });
                  stepIdx++;
                }
              } else if (retriggerY > 0) {
                const rStep = Math.max(3, retriggerY * 2);
                const stream = isDrum ? allDrumNotes : melNotes[ev.ch];
                for (let t = noteStartTick; t < curTick + rowTicks; t += rStep) {
                  const segEnd = Math.min(curTick + rowTicks, cutTick > t ? cutTick : curTick + rowTicks, t + rStep);
                  if (segEnd <= t) break;
                  stream.push({
                    ch: ev.ch,
                    isDrum,
                    startTick: t,
                    endTick: segEnd,
                    pitch,
                    wtPitch,
                    velocity: st.lastVol || 80,
                    wtVelocity: st.lastVol || 80,
                    tone: insObj?.autoTone ?? 1,
                    wtTone: insObj?.wtToneId || (insObj?.autoTone ?? 1),
                    detuneCents: insObj?.wtDetuneCents || 0,
                    skipAttack,
                    effDurTicks,
                    envSlot: insObj?.autoEnvSlot ?? 1,
                    vibrato: false,
                    glideFrom: null,
                    wtGlideFrom: null,
                    glideTicks: 0,
                    pcmSampleId: t === noteStartTick ? (insObj?.pcmSampleId ?? -1) : -1,
                    baseMidi,
                    pcmOffsetSec,
                    pcmVol64: st.vol64,
                  });
                }
              } else {
                st.activeNote = makeActiveNote({
                  ch: ev.ch,
                  isDrum,
                  startTick: noteStartTick,
                  rowTicks,
                  pitch,
                  wtPitch,
                  vol64: st.vol64,
                  insObj,
                  naturalEndTick,
                  effDurTicks,
                  startPeriod: notePer,
                  vibrato: ev.cmd === 8 || ev.cmd === 11,
                  skipAttack,
                  baseMidi,
                  pcmOffsetSec,
                });
                if (cutTick > noteStartTick) {
                  closeActive(st, cutTick);
                }
              }
            }
          }
        } else {
          // No new note on this row: handle continuous effects on sustaining note
          if (isTonePorta) {
            applyPortaStep();
          } else if ((ev.cmd === 5 || ev.cmd === 6) && st.period > 0) {
            const p = ev.param > 0 ? ev.param : st.lastSharedParam;
            const hi = (p >> 4) & 0x0f;
            const lo = p & 0x0f;
            let delta = 0;
            if (hi === 0x0f) delta = lo * 4;
            else if (hi === 0x0e) delta = lo;
            else if (p < 0xe0) delta = p * 4 * Math.max(1, curSpeed - 1);
            if (delta > 0) {
              st.period = ev.cmd === 5 ? st.period + delta : Math.max(56, st.period - delta);
              if (st.activeNote && !st.activeNote.isDrum && st.activeNote.startPeriod > 0) {
                const semiDelta = 12 * Math.log2(st.activeNote.startPeriod / st.period);
                if (Math.abs(semiDelta) >= 1.5) {
                  const prevPitch = st.activeNote.pitch;
                  const prevWtPitch = st.activeNote.wtPitch ?? prevPitch;
                  const nextPitch = clamp(prevPitch + Math.round(semiDelta), 24, 108);
                  const nextWtPitch = clamp(prevWtPitch + Math.round(semiDelta), 16, 108);
                  if (nextPitch !== prevPitch) {
                    const emitGlide = p < 0xe0;
                    closeActive(st, curTick);
                    st.lastPitch = nextPitch;
                    st.activeNote = makeActiveNote({
                      ch: ev.ch,
                      isDrum: false,
                      startTick: curTick,
                      rowTicks,
                      pitch: nextPitch,
                      wtPitch: nextWtPitch,
                      vol64: Math.max(1, st.vol64),
                      insObj,
                      startPeriod: st.period,
                      glideFrom: emitGlide ? prevPitch : null,
                      wtGlideFrom: emitGlide ? prevWtPitch : null,
                      glideTicks: emitGlide ? clamp(Math.max(1, curSpeed - 1) * 2, 2, Math.max(4, rowTicks)) : 0,
                    });
                  }
                }
              }
            }
          }

          if (isArp && (st.activeNote || st.lastPitch) && st.vol64 > 0) {
            const baseP = st.activeNote ? st.activeNote.pitch : st.lastPitch;
            const baseWtP = st.activeNote ? st.activeNote.wtPitch : st.lastPitch;
            closeActive(st, curTick);
            const x = (arpParam >> 4) & 0x0f;
            const y = arpParam & 0x0f;
            const arpOffsets = [0, x, y];
            const arpStep = Math.max(3, Math.floor(rowTicks / 3));
            let stepIdx = 0;
            for (let t = curTick; t < curTick + rowTicks; t += arpStep) {
              const segEnd = Math.min(curTick + rowTicks, t + arpStep);
              if (segEnd <= t) break;
              const offSemi = arpOffsets[stepIdx % 3];
              melNotes[ev.ch].push({
                ch: ev.ch,
                isDrum: false,
                startTick: t,
                endTick: segEnd,
                pitch: clamp(baseP + offSemi, 24, 108),
                wtPitch: clamp(baseWtP + offSemi, 16, 108),
                velocity: st.lastVol || 80,
                wtVelocity: st.lastVol || 80,
                tone: insObj?.autoTone ?? 1,
                wtTone: insObj?.wtToneId || (insObj?.autoTone ?? 1),
                detuneCents: insObj?.wtDetuneCents || 0,
                skipAttack: false,
                effDurTicks: 0,
                envSlot: insObj?.autoEnvSlot ?? 1,
                vibrato: false,
                glideFrom: null,
                wtGlideFrom: null,
                glideTicks: 0,
              });
              stepIdx++;
            }
          } else if (retriggerY > 0 && st.activeNote && st.vol64 > 0) {
            const prevActive = st.activeNote;
            closeActive(st, curTick);
            const rStep = Math.max(3, retriggerY * 2);
            const stream = prevActive.isDrum ? allDrumNotes : melNotes[ev.ch];
            for (let t = curTick; t < curTick + rowTicks; t += rStep) {
              const segEnd = Math.min(curTick + rowTicks, t + rStep);
              if (segEnd <= t) break;
              stream.push({
                ch: ev.ch,
                isDrum: prevActive.isDrum,
                startTick: t,
                endTick: segEnd,
                pitch: prevActive.pitch,
                wtPitch: prevActive.wtPitch,
                velocity: st.lastVol || 80,
                wtVelocity: st.lastVol || 80,
                tone: prevActive.tone,
                wtTone: prevActive.wtTone,
                detuneCents: prevActive.detuneCents || 0,
                skipAttack: false,
                effDurTicks: prevActive.effDurTicks || 0,
                envSlot: prevActive.baseEnvSlot,
                vibrato: false,
                glideFrom: null,
                wtGlideFrom: null,
                glideTicks: 0,
              });
            }
          } else if (cutTick > curTick && st.activeNote) {
            closeActive(st, cutTick);
          }
        }

        if (pendingZeroSlideCut && st.activeNote) {
          closeActive(st, curTick + rowTicks);
        }
      }

      // Accumulate volume envelope area and re-stage multi-bar sustained swells/crescendos
      for (const ch of enabledChs) {
        const st = chState[ch];
        if (st.activeNote && !st.activeNote.rowTagged) {
          st.activeNote.volSum += st.vol64 * rowTicks;
          st.activeNote.volTicks += rowTicks;
          if (
            !st.activeNote.isDrum &&
            curTick - st.activeNote.startTick >= 96 &&
            Math.abs(st.vol64 - st.activeNote.volStart) >= 16 &&
            st.vol64 > 0
          ) {
            const cont = {
              ch,
              pitch: st.activeNote.pitch,
              wtPitch: st.activeNote.wtPitch,
              tone: st.activeNote.tone,
              wtTone: st.activeNote.wtTone,
              detuneCents: st.activeNote.detuneCents,
              baseEnvSlot: st.activeNote.baseEnvSlot,
              startPeriod: st.activeNote.startPeriod,
              naturalEndTick: st.activeNote.naturalEndTick,
              vibrato: st.activeNote.vibrato,
            };
            closeActive(st, curTick);
            st.activeNote = makeActiveNote({
              ch: cont.ch,
              isDrum: false,
              startTick: curTick,
              rowTicks,
              pitch: cont.pitch,
              wtPitch: cont.wtPitch,
              vol64: st.vol64,
              insObj: {
                autoTone: cont.tone,
                wtToneId: cont.wtTone,
                wtDetuneCents: cont.detuneCents,
                autoEnvSlot: cont.baseEnvSlot,
              },
              naturalEndTick: cont.naturalEndTick,
              startPeriod: cont.startPeriod,
              vibrato: cont.vibrato,
            });
          }
        }
      }

      curTick += rowTicks;

      if (nextOrderJump >= 0) {
        ordIdx = nextOrderJump;
        startRow = nextRowBreak >= 0 ? nextRowBreak : 0;
        jumped = true;
        break;
      }
      if (nextRowBreak >= 0) {
        ordIdx++;
        startRow = nextRowBreak;
        jumped = true;
        break;
      }
    }

    if (!jumped) {
      ordIdx++;
      startRow = 0;
    }
  }

  for (let ch = 0; ch < 32; ch++) {
    closeActive(chState[ch], curTick);
  }

  const tracks = [];
  let idx = 0;

  for (let ch = 0; ch < 32; ch++) {
    const notes = melNotes[ch];
    if (notes.length === 0) continue;
    notes.sort((a, b) => a.startTick - b.startTick || a.pitch - b.pitch);
    let sumPitch = 0;
    let minPitch = 127;
    let maxPitch = 0;
    for (const n of notes) {
      sumPitch += n.pitch;
      if (n.pitch < minPitch) minPitch = n.pitch;
      if (n.pitch > maxPitch) maxPitch = n.pitch;
    }
    const avgPitch = sumPitch / notes.length;
    const insObj = instruments[chState[ch].mainInstr || chState[ch].lastInstr];
    let prog = insObj?.program ?? 80;
    if (avgPitch < 48) prog = 38;
    const progName = getProgramName(prog, false);
    const insTag = insObj?.name && !/^Ins \d+$/.test(insObj.name) ? ` (${insObj.name})` : "";
    tracks.push({
      id: `trk_${idx++}`,
      rawTrackIdx: ch,
      midiChannel: ch % 16,
      isDrum: false,
      hasPerNoteTimbre: true,
      program: prog,
      programName: progName,
      name: `S3M Ch${ch + 1}${insTag}`,
      ccVolume: chState[ch].lastVol || 100,
      notes,
      noteCount: notes.length,
      maxPolyphony: 1,
      avgPitch: Number(avgPitch.toFixed(1)),
      minPitch,
      maxPitch,
    });
  }

  // Consolidate drum hits across channels into Kick/Snare and Hi-Hat/Cymbal streams
  const dedupDrums = (list) => {
    if (list.length === 0) return [];
    const byKey = new Map();
    for (const d of list) {
      const k = `${d.startTick}:${d.pitch}`;
      const prev = byKey.get(k);
      if (!prev || d.velocity > prev.velocity) byKey.set(k, d);
    }
    return [...byKey.values()].sort((a, b) => a.startTick - b.startTick || a.pitch - b.pitch);
  };

  const kickSnareDrums = dedupDrums(allDrumNotes.filter((n) => DRUM_LOWER_SET.has(n.pitch)));
  const hatCymDrums = dedupDrums(allDrumNotes.filter((n) => !DRUM_LOWER_SET.has(n.pitch)));

  for (const [label, notes] of [
    ["S3M Drums (Kick/Snare)", kickSnareDrums],
    ["S3M Drums (Hi-Hat/Cym)", hatCymDrums],
  ]) {
    if (notes.length === 0) continue;
    let sumPitch = 0;
    let minPitch = 127;
    let maxPitch = 0;
    for (const n of notes) {
      sumPitch += n.pitch;
      if (n.pitch < minPitch) minPitch = n.pitch;
      if (n.pitch > maxPitch) maxPitch = n.pitch;
    }
    tracks.push({
      id: `trk_${idx++}`,
      rawTrackIdx: idx,
      midiChannel: 9,
      isDrum: true,
      hasPerNoteTimbre: false,
      program: 0,
      programName: "Drums / Percussion",
      name: label,
      ccVolume: 108,
      notes,
      noteCount: notes.length,
      maxPolyphony: 1,
      avgPitch: Number((sumPitch / notes.length).toFixed(1)),
      minPitch,
      maxPitch,
    });
  }

  if (tracks.length === 0) {
    throw new Error("S3M ファイル内に有効な音符データが見つかりませんでした");
  }

  // Pick coarsest exact grid that captures all note and tempo ticks cleanly
  let div12 = true;
  let div6 = true;
  let div3 = true;
  for (const te of tempoMap) {
    if (te.tick % 12 !== 0) div12 = false;
    if (te.tick % 6 !== 0) div6 = false;
    if (te.tick % 3 !== 0) div3 = false;
  }
  for (const t of tracks) {
    for (const n of t.notes) {
      if (n.startTick % 12 !== 0 || n.endTick % 12 !== 0) div12 = false;
      if (n.startTick % 6 !== 0 || n.endTick % 6 !== 0) div6 = false;
      if (n.startTick % 3 !== 0 || n.endTick % 3 !== 0) div3 = false;
    }
  }
  const recommendedQuantizeGrid = div12 ? 12 : div6 ? 6 : div3 ? 3 : 2;

  const totalTicks = Math.max(barTicks, curTick);
  const totalBars = Math.max(1, Math.ceil(totalTicks / barTicks));

  // Finalize compact hybrid Sound.pcm() sample bank indexed by pcmSampleId
  const pcmUsage = rawPcmCandidates.map(() => ({ count: 0, midiCounts: new Map() }));
  for (const trk of tracks) {
    for (const n of trk.notes) {
      const sid = n.pcmSampleId;
      if (sid >= 0 && sid < pcmUsage.length) {
        pcmUsage[sid].count++;
        const bm = n.baseMidi ?? 60;
        pcmUsage[sid].midiCounts.set(bm, (pcmUsage[sid].midiCounts.get(bm) || 0) + 1);
      }
    }
  }
  const pcmSamples = rawPcmCandidates.map((cand, sid) => {
    const usage = pcmUsage[sid];
    let defaultBaseMidi = 60;
    let bestCnt = -1;
    for (const [bm, c] of usage.midiCounts.entries()) {
      if (c > bestCnt) {
        bestCnt = c;
        defaultBaseMidi = bm;
      }
    }
    const raw = cand.ins.rawPcm;
    const c2spd = cand.ins.c2spd || 8363;
    const trimEnd = Math.min(raw.length, Math.max(16, (cand.ins.effEndSample || raw.length) + Math.round(c2spd * 0.05)));
    const f32 = new Float32Array(trimEnd);
    let pk = 0;
    for (let k = 0; k < trimEnd; k++) {
      f32[k] = raw[k];
      const a = Math.abs(raw[k]);
      if (a > pk) pk = a;
    }
    cand.ins.rawPcm = null; // Free full un-trimmed Float64 array
    return {
      id: sid,
      insIndex: cand.insIndex,
      kind: cand.kind || "complex",
      name: `pcm_${String(sid).padStart(2, "0")}`,
      c2spd,
      defaultBaseMidi,
      pcmFloat32: f32,
      peakNorm: pk || 1e-4,
      naturalDurSec: trimEnd / (c2spd * Math.pow(2, (defaultBaseMidi - 60) / 12)),
      triggerCount: usage.count,
    };
  });

  return {
    name: String(fileName || songName || "song.s3m").replace(/\.s3m$/i, ""),
    format: "S3M",
    sourceExt: "s3m",
    ticksPerQuarter,
    barTicks,
    totalTicks,
    totalBars,
    tempoMap,
    timeSigMap: [{ tick: 0, num: 4, den: 4 }],
    tracks,
    customTones,
    pcmSamples,
    recommendedQuantizeGrid,
  };
}

/**
 * Builds a valid Scream Tracker 3 (.s3m) binary module from structured patterns and instruments.
 * @param {object} spec Song definition { title, speed, tempo, channels, orders, instruments, patterns }.
 * @returns {Uint8Array} Valid .s3m file bytes.
 */
export function buildS3mBytes({
  title = "Demo S3M",
  speed = 6,
  tempo = 125,
  channels = 4,
  orders = [0],
  instruments = [],
  patterns = [],
}) {
  const chCount = Math.max(1, Math.min(16, channels | 0));
  const ordList = [...orders, 255];
  if (ordList.length & 1) ordList.push(255);
  const ordNum = ordList.length;
  const insNum = instruments.length;
  const patNum = patterns.length;

  const headerBaseLen = 0x60 + ordNum + insNum * 2 + patNum * 2;
  const align16 = (v) => (v + 15) & ~15;

  let cursor = align16(headerBaseLen);
  const insOffs = [];
  for (let i = 0; i < insNum; i++) {
    insOffs.push(cursor);
    cursor += 80;
  }

  const packedPats = patterns.map((pat) => {
    const buf = [0, 0];
    for (let r = 0; r < 64; r++) {
      const evs = pat[r] || [];
      for (const ev of evs) {
        let what = ev.ch & 31;
        const hasNote = ev.note !== undefined && ev.note !== 255;
        const hasInstr = ev.instr !== undefined && ev.instr > 0;
        const hasVol = ev.vol !== undefined && ev.vol <= 64;
        const hasCmd = ev.cmd !== undefined && ev.cmd > 0;
        if (hasNote || hasInstr) what |= 32;
        if (hasVol) what |= 64;
        if (hasCmd) what |= 128;
        if (what === (ev.ch & 31)) continue;
        buf.push(what);
        if (what & 32) {
          buf.push(hasNote ? ev.note & 0xff : 255);
          buf.push(hasInstr ? ev.instr & 0xff : 0);
        }
        if (what & 64) buf.push(ev.vol & 0xff);
        if (what & 128) {
          buf.push(ev.cmd & 0xff);
          buf.push((ev.param || 0) & 0xff);
        }
      }
      buf.push(0);
    }
    buf[0] = buf.length & 0xff;
    buf[1] = (buf.length >>> 8) & 0xff;
    return new Uint8Array(buf);
  });

  const patOffs = [];
  for (let i = 0; i < patNum; i++) {
    patOffs.push(cursor);
    cursor = align16(cursor + packedPats[i].length);
  }

  const pcmOffs = [];
  for (let i = 0; i < insNum; i++) {
    const pcm = instruments[i].pcm;
    if (pcm && pcm.length > 0) {
      pcmOffs.push(cursor);
      cursor = align16(cursor + pcm.length);
    } else {
      pcmOffs.push(0);
    }
  }

  const out = new Uint8Array(cursor);
  const enc = new TextEncoder();
  const titleBytes = enc.encode(title).slice(0, 27);
  out.set(titleBytes, 0);
  out[0x1c] = 0x1a;
  out[0x1d] = 0x10;
  out[0x20] = ordNum & 0xff;
  out[0x21] = (ordNum >>> 8) & 0xff;
  out[0x22] = insNum & 0xff;
  out[0x23] = (insNum >>> 8) & 0xff;
  out[0x24] = patNum & 0xff;
  out[0x25] = (patNum >>> 8) & 0xff;
  out[0x2a] = 2; // unsigned PCM
  out[0x2b] = 0;
  out.set([0x53, 0x43, 0x52, 0x4d], 0x2c); // "SCRM"
  out[0x30] = 64;
  out[0x31] = speed & 0xff;
  out[0x32] = tempo & 0xff;
  out[0x33] = 0xb0;

  for (let ch = 0; ch < 32; ch++) {
    out[0x40 + ch] = ch < chCount ? (ch & 1 ? 8 + Math.min(7, ch >> 1) : Math.min(7, ch >> 1)) : 255;
  }

  for (let i = 0; i < ordNum; i++) out[0x60 + i] = ordList[i] & 0xff;
  const insPtrBase = 0x60 + ordNum;
  for (let i = 0; i < insNum; i++) {
    const para = insOffs[i] >>> 4;
    out[insPtrBase + i * 2] = para & 0xff;
    out[insPtrBase + i * 2 + 1] = (para >>> 8) & 0xff;
  }
  const patPtrBase = insPtrBase + insNum * 2;
  for (let i = 0; i < patNum; i++) {
    const para = patOffs[i] >>> 4;
    out[patPtrBase + i * 2] = para & 0xff;
    out[patPtrBase + i * 2 + 1] = (para >>> 8) & 0xff;
  }

  for (let i = 0; i < insNum; i++) {
    const ins = instruments[i];
    const off = insOffs[i];
    const pcm = ins.pcm || null;
    const pcmLen = pcm ? pcm.length : 0;
    const pcmPara = pcmOffs[i] >>> 4;
    out[off] = pcmLen > 0 ? 1 : 0;
    out[off + 0x0d] = (pcmPara >>> 16) & 0xff;
    out[off + 0x0e] = pcmPara & 0xff;
    out[off + 0x0f] = (pcmPara >>> 8) & 0xff;
    out[off + 0x10] = pcmLen & 0xff;
    out[off + 0x11] = (pcmLen >>> 8) & 0xff;
    out[off + 0x12] = (pcmLen >>> 16) & 0xff;
    out[off + 0x13] = (pcmLen >>> 24) & 0xff;
    const lBeg = ins.loop ? Math.min(pcmLen, ins.loopBeg || 0) : 0;
    const lEnd = ins.loop ? Math.min(pcmLen, ins.loopEnd || pcmLen) : 0;
    out[off + 0x14] = lBeg & 0xff;
    out[off + 0x15] = (lBeg >>> 8) & 0xff;
    out[off + 0x16] = (lBeg >>> 16) & 0xff;
    out[off + 0x17] = (lBeg >>> 24) & 0xff;
    out[off + 0x18] = lEnd & 0xff;
    out[off + 0x19] = (lEnd >>> 8) & 0xff;
    out[off + 0x1a] = (lEnd >>> 16) & 0xff;
    out[off + 0x1b] = (lEnd >>> 24) & 0xff;
    const c2 = ins.c2spd || 8363;
    out[off + 0x20] = c2 & 0xff;
    out[off + 0x21] = (c2 >>> 8) & 0xff;
    out[off + 0x22] = (c2 >>> 16) & 0xff;
    out[off + 0x23] = (c2 >>> 24) & 0xff;
    out[off + 0x1c] = Math.min(64, ins.defaultVol ?? 64);
    out[off + 0x1f] = ins.loop ? 1 : 0;
    const nm = enc.encode(ins.name || `Sample ${i + 1}`).slice(0, 27);
    out.set(nm, off + 0x30);
    if (pcmLen > 0) {
      out.set([0x53, 0x43, 0x52, 0x53], off + 0x4c);
      out.set(pcm, pcmOffs[i]);
    }
  }

  for (let i = 0; i < patNum; i++) {
    out.set(packedPats[i], patOffs[i]);
  }
  return out;
}
