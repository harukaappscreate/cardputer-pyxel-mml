// SPDX-License-Identifier: MIT
// Pyxel MIDI to MML — Copyright (c) 2026 haruka_apps
// Converts parsed SMF tracks to synchronized Pyxel 3.0.5 MML (4ch..16ch).

import {
  AUDIO_CLOCK_RATE,
  bpmToClocksPerTick,
  createDefaultTones,
  parseMml,
  getCommandsDurationSec,
  measureChannelAutoGains,
} from "./pyxel_audio_engine.js";

const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

// Valid tick chunks (in 48 TPQN units, max 192 = whole note).
// Every token is guaranteed accepted by Pyxel 3.0.5 mml_parser.rs.
const TICK_CHUNKS = [
  { ticks: 192, token: "1" },
  { ticks: 144, token: "2." },
  { ticks: 96, token: "2" },
  { ticks: 72, token: "4." },
  { ticks: 64, token: "3" },
  { ticks: 48, token: "4" },
  { ticks: 36, token: "8." },
  { ticks: 32, token: "6" },
  { ticks: 24, token: "8" },
  { ticks: 18, token: "16." },
  { ticks: 16, token: "12" },
  { ticks: 12, token: "16" },
  { ticks: 9, token: "32." },
  { ticks: 8, token: "24" },
  { ticks: 6, token: "32" },
  { ticks: 4, token: "48" },
  { ticks: 3, token: "64" },
  { ticks: 2, token: "96" },
  { ticks: 1, token: "192" },
];

export const ENVELOPE_PRESETS = [
  { id: "lead", label: "リード (標準)", cmd: "@ENV1{100,4,127,48,108,24,84}" },
  { id: "piano", label: "ピアノ減衰", cmd: "@ENV1{127,8,112,28,74,48,22}" },
  { id: "pluck", label: "ハープ / ギター", cmd: "@ENV1{127,6,92,16,32,20,0}" },
  { id: "bass", label: "ベース (太め)", cmd: "@ENV1{127,10,115,36,86}" },
  { id: "pad", label: "パッド (ふわっと)", cmd: "@ENV1{28,18,114,48,104}" },
  { id: "flat", label: "フラット (持続)", cmd: "@ENV1{127}" },
  { id: "drum", label: "ドラムキット", cmd: "@ENV1{127,8,0} @ENV2{127,12,0} @ENV3{76,5,0} @ENV4{92,22,0}" },
];

export const POLY_MODES = [
  { id: "split", label: "和音をチャンネル分割" },
  { id: "arp", label: "高速アルペジオ展開 (1ch)" },
  { id: "top", label: "単音 (高音優先)" },
  { id: "bass", label: "単音 (低音優先)" },
];

export const QUANTIZE_OPTIONS = [
  { grid: 12, label: "16分音符 (標準)" },
  { grid: 8, label: "3連符 (L12)" },
  { grid: 6, label: "32分音符 (細かい)" },
  { grid: 3, label: "64分音符 (精密)" },
  { grid: 2, label: "96分音符 (S3M精密)" },
];

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

export function decomposePyxelTicks(totalTicks) {
  let rem = Math.max(1, Math.round(totalTicks));
  const tokens = [];
  for (const chunk of TICK_CHUNKS) {
    while (rem >= chunk.ticks) {
      tokens.push(chunk.token);
      rem -= chunk.ticks;
    }
  }
  return tokens;
}

function mapDrumPitch(midiPitch) {
  // Returns { midi: O4..O7 note for @3 noise, envSlot: 1..4, prio: 1..10, drumKind, minTicks }
  // Priority ensures Kick/Snare beat Hi-Hats when hitting the same tick on 1 drum channel.
  if (midiPitch === 35 || midiPitch === 36) {
    return { midi: 60, envSlot: 1, prio: 10, drumKind: "kick", minTicks: 12 }; // Kick -> O4 C
  }
  if (midiPitch >= 37 && midiPitch <= 40) {
    return { midi: 77, envSlot: 2, prio: 9, drumKind: "snare", minTicks: 24 }; // Snare / Clap -> O5 F
  }
  if ([49, 52, 55, 57].includes(midiPitch)) {
    return { midi: 96, envSlot: 4, prio: 7, drumKind: "crash", minTicks: 48 }; // Crash / Splash -> O7 C
  }
  if (midiPitch === 41 || midiPitch === 43 || midiPitch === 45 || midiPitch === 47 || midiPitch === 48 || midiPitch === 50) {
    const tomMidi = clamp(60 + Math.round((midiPitch - 41) / 2), 60, 72);
    return { midi: tomMidi, envSlot: 2, prio: 6, drumKind: "tom", minTicks: 20 }; // Tom
  }
  if ([46, 51, 59].includes(midiPitch)) {
    return { midi: 96, envSlot: 5, prio: 4, drumKind: "openhat", minTicks: 32 }; // Open HH / Ride
  }
  return { midi: 94, envSlot: 3, prio: 2, drumKind: "hihat", minTicks: 8 }; // Closed HH / Shaker -> O6 A#
}

function splitLaneByPolyMode(notes, polyMode, maxVoices, arpStepTicks = 6) {
  if (notes.length === 0) return { lanes: [[]], dropped: 0 };

  if (polyMode === "top" || polyMode === "bass") {
    const sorted = [...notes].sort((a, b) =>
      a.s - b.s ||
      ((b.prio || 0) - (a.prio || 0)) ||
      (polyMode === "top" ? b.pitch - a.pitch : a.pitch - b.pitch)
    );
    const mono = [];
    for (const n of sorted) {
      if (mono.length === 0) {
        mono.push({ ...n });
        continue;
      }
      const prev = mono[mono.length - 1];
      if (n.s >= prev.e) {
        mono.push({ ...n });
      } else if (n.s > prev.s) {
        // Legato / pedal overlap at a strictly later tick always advances to the new note
        prev.e = n.s;
        mono.push({ ...n });
      }
    }
    return { lanes: [mono.filter((x) => x.e > x.s)], dropped: Math.max(0, notes.length - mono.length) };
  }

  if (polyMode === "arp") {
    const bounds = new Set();
    for (const n of notes) {
      bounds.add(n.s);
      bounds.add(n.e);
    }
    const pts = [...bounds].sort((a, b) => a - b);
    const out = [];
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      if (b <= a) continue;
      const active = notes.filter((n) => n.s <= a && n.e >= b).sort((x, y) => x.pitch - y.pitch);
      if (active.length === 0) continue;
      if (active.length === 1) {
        const a0 = active[0];
        out.push({
          s: a,
          e: b,
          pitch: a0.pitch,
          vel: a0.vel,
          tone: a0.tone,
          envSlot: a0.envSlot,
          detuneCents: a0.detuneCents,
          vibrato: a0.vibrato,
          glideFrom: a0.glideFrom,
          glideTicks: a0.glideTicks,
          drumKind: a0.drumKind,
        });
      } else {
        let cursor = a;
        let k = 0;
        while (cursor < b) {
          const stepEnd = Math.min(b, cursor + arpStepTicks);
          const pick = active[k % active.length];
          out.push({
            s: cursor,
            e: stepEnd,
            pitch: pick.pitch,
            vel: pick.vel,
            tone: pick.tone,
            envSlot: pick.envSlot,
            detuneCents: pick.detuneCents,
            vibrato: pick.vibrato,
            drumKind: pick.drumKind,
          });
          cursor = stepEnd;
          k += 1;
        }
      }
    }
    return { lanes: [mergeAdjacentSamePitch(out)], dropped: 0 };
  }

  // "split" polyphonic voice allocator
  const lanes = Array.from({ length: Math.max(1, maxVoices) }, () => []);
  const laneEnd = new Array(lanes.length).fill(0);
  const sorted = [...notes].sort((a, b) => a.s - b.s || b.pitch - a.pitch);
  let dropped = 0;

  for (const n of sorted) {
    let chosen = -1;
    for (let l = 0; l < lanes.length; l++) {
      if (laneEnd[l] <= n.s) {
        chosen = l;
        break;
      }
    }
    if (chosen === -1) {
      // Steal the lane whose current note started earliest (fixes sustain-pedal pileups)
      let oldestLane = -1;
      let oldestStart = Infinity;
      for (let l = 0; l < lanes.length; l++) {
        const arr = lanes[l];
        if (arr.length === 0) continue;
        const last = arr[arr.length - 1];
        if (last.s < n.s && last.s < oldestStart) {
          oldestStart = last.s;
          oldestLane = l;
        }
      }
      if (oldestLane !== -1) {
        const prevArr = lanes[oldestLane];
        prevArr[prevArr.length - 1].e = n.s;
        chosen = oldestLane;
      } else {
        dropped += 1;
        continue;
      }
    }
    lanes[chosen].push({ ...n });
    laneEnd[chosen] = n.e;
  }

  return { lanes: lanes.filter((l) => l.length > 0), dropped };
}

function mergeAdjacentSamePitch(list) {
  if (list.length <= 1) return list;
  const out = [list[0]];
  for (let i = 1; i < list.length; i++) {
    const prev = out[out.length - 1];
    const cur = list[i];
    if (cur.pitch === prev.pitch && cur.s === prev.e && cur.envSlot === prev.envSlot && cur.tone === prev.tone && (cur.e - cur.s) >= 24) {
      prev.e = cur.e;
    } else {
      out.push(cur);
    }
  }
  return out;
}

function formatMidiNoteSegments(midi, chunks, state) {
  const m = clamp(Math.round(midi), 0, 127);
  const oct = clamp(Math.floor(m / 12) - 1, -1, 9);
  const name = NOTE_NAMES[m % 12];
  const parts = [];
  if (state.oct === null || oct !== state.oct) {
    if (state.oct !== null && oct === state.oct + 1) parts.push(">");
    else if (state.oct !== null && oct === state.oct - 1) parts.push("<");
    else parts.push(`O${oct}`);
    state.oct = oct;
  }
  parts.push(`${name}${chunks.join("&")}`);
  return parts.join("");
}

function renderLaneToMml({
  laneNotes,
  totalTicks,
  tempoEvents,
  tone,
  envPreset,
  gate,
  baseVolume,
  isDrum,
  useVelocity,
  allowPerNoteTone = false,
  allowPerNoteEnv = false,
  useS3mSynthDrums = false,
  useDetune = false,
  maxToneId = 128,
  dynScale = null,
  dynSlotTicks = 24,
}) {
  const envObj = ENVELOPE_PRESETS.find((e) => e.id === envPreset) || ENVELOPE_PRESETS[0];
  let envCmd;
  if (isDrum) {
    envCmd = useS3mSynthDrums
      ? "@ENV1{127,4,96,6,0} @ENV2{127,3,108,14,24,10,0} @ENV3{84,4,22,4,0} @ENV4{112,16,84,36,42,36,0} @ENV5{96,6,68,18,22,12,0}"
      : ENVELOPE_PRESETS.find((e) => e.id === "drum").cmd;
  } else if (allowPerNoteEnv) {
    envCmd =
      "@ENV1{127,2,118,24,104,48,90} @ENV2{127,4,92,14,34,20,4} @ENV3{24,18,92,32,122,48,112} @ENV4{127,5,112,28,92} @ENV5{127,10,108,32,56,48,12} @ENV6{84,8,116,44,106} @ENV7{20,30,120,48,116,48,24}";
  } else {
    envCmd = envObj.cmd;
  }
  const initTempo = tempoEvents.length ? tempoEvents[0].bpm : 120;
  const hasVib = !isDrum && laneNotes.some((n) => Boolean(n.vibrato));

  // Build dense clean timeline segments [start, end, note|null] clipped to 0..totalTicks
  const segs = [];
  let cursor = 0;
  for (const n of laneNotes) {
    const s = Math.max(cursor, n.s);
    const e = Math.min(totalTicks, n.e);
    if (e <= s) continue;
    if (s > cursor) segs.push({ s: cursor, e: s, note: null });
    segs.push({ s, e, note: n });
    cursor = e;
  }
  if (cursor < totalTicks) {
    segs.push({ s: cursor, e: totalTicks, note: null });
  }

  // Split every segment at tempo change boundaries so all channels hit T<bpm> identically
  const splitSegs = [];
  for (const seg of segs) {
    let a = seg.s;
    for (const te of tempoEvents) {
      if (te.tick > a && te.tick < seg.e) {
        // Cut ties at tempo boundaries so Pyxel never merges across T<bpm> and drifts channels
        splitSegs.push({ s: a, e: te.tick, note: seg.note, tiedCont: false, nextTied: false });
        a = te.tick;
      }
    }
    splitSegs.push({
      s: a,
      e: seg.e,
      note: seg.note,
      tiedCont: a > seg.s && Boolean(seg.note),
      nextTied: false,
    });
  }

  const tempoByTick = new Map();
  for (const te of tempoEvents) {
    if (te.tick > 0 && te.tick < totalTicks) tempoByTick.set(te.tick, te.bpm);
  }

  const initialTone =
    !isDrum && allowPerNoteTone && laneNotes.length > 0 && laneNotes[0].tone !== undefined
      ? laneNotes[0].tone
      : tone;
  let curTone = clamp(Math.round(initialTone), 0, maxToneId);
  const tokens = [
    `T${initTempo}`,
    `Q${isDrum ? 95 : clamp(Math.round(gate), 50, 100)}`,
    `@${curTone}`,
    envCmd,
  ];
  if (!isDrum) tokens.push("@ENV1");
  if (hasVib) tokens.push("@VIB1{0,18,24} @VIB0");

  const startVol = clamp(Math.round(baseVolume), 20, 127);
  tokens.push(`V${startVol}`);

  const octState = { oct: null };
  let curEnvSlot = 1;
  let curVol = startVol;
  let curDetune = 0;
  let curVib = false;
  let glideActive = false;
  const velFloor = allowPerNoteEnv ? 14 : 26;
  const velStep = allowPerNoteEnv ? 6 : 12;

  for (let i = 0; i < splitSegs.length; i++) {
    const seg = splitSegs[i];
    const tChange = tempoByTick.get(seg.s);
    if (tChange !== undefined) {
      tokens.push(`T${tChange}`);
    }
    const lenTicks = seg.e - seg.s;
    if (lenTicks <= 0) continue;
    const chunks = decomposePyxelTicks(lenTicks);

    if (!seg.note) {
      tokens.push(`R${chunks.join("&")}`);
      continue;
    }

    let notePitch = seg.note.pitch;

    if (isDrum && useS3mSynthDrums) {
      const kind = seg.note.drumKind || "snare";
      if (kind === "kick") {
        if (curTone !== 0) {
          curTone = 0;
          tokens.push("@0");
        }
        if (curEnvSlot !== 1) {
          curEnvSlot = 1;
          tokens.push("@ENV1");
        }
        const gDur = clamp(Math.min(6, lenTicks), 2, 8);
        tokens.push(`@GLI1{1800,${gDur}}`);
        glideActive = true;
        notePitch = 31; // O1 G punchy kick sweep
      } else {
        if (glideActive) {
          tokens.push("@GLI0");
          glideActive = false;
        }
        if (kind === "hihat") {
          if (curTone !== 3) {
            curTone = 3;
            tokens.push("@3");
          }
          if (curEnvSlot !== 3) {
            curEnvSlot = 3;
            tokens.push("@ENV3");
          }
          notePitch = 94;
        } else if (kind === "openhat") {
          if (curTone !== 3) {
            curTone = 3;
            tokens.push("@3");
          }
          if (curEnvSlot !== 5) {
            curEnvSlot = 5;
            tokens.push("@ENV5");
          }
          notePitch = 94;
        } else if (kind === "crash") {
          if (curTone !== 3) {
            curTone = 3;
            tokens.push("@3");
          }
          if (curEnvSlot !== 4) {
            curEnvSlot = 4;
            tokens.push("@ENV4");
          }
          notePitch = 96;
        } else {
          if (curTone !== 3) {
            curTone = 3;
            tokens.push("@3");
          }
          if (curEnvSlot !== 2) {
            curEnvSlot = 2;
            tokens.push("@ENV2");
          }
        }
      }
    } else {
      if (!isDrum && allowPerNoteTone && seg.note.tone !== undefined) {
        const targetTone = clamp(Math.round(seg.note.tone), 0, maxToneId);
        if (targetTone !== curTone) {
          curTone = targetTone;
          tokens.push(`@${curTone}`);
        }
      }

      if (isDrum) {
        const drumEnvSlot = seg.note.envSlot > 4 ? 4 : seg.note.envSlot;
        if (drumEnvSlot !== curEnvSlot) {
          curEnvSlot = drumEnvSlot;
          tokens.push(`@ENV${curEnvSlot}`);
        }
      } else if (!isDrum && allowPerNoteEnv && seg.note.envSlot && seg.note.envSlot !== curEnvSlot) {
        curEnvSlot = seg.note.envSlot;
        tokens.push(`@ENV${curEnvSlot}`);
      }

      if (useDetune && !isDrum) {
        const targetDetune = clamp(Math.round(seg.note.detuneCents || 0), -50, 50);
        if (Math.abs(targetDetune - curDetune) >= 4) {
          curDetune = targetDetune;
          tokens.push(`Y${curDetune}`);
        }
      }

      if (hasVib) {
        const needVib = Boolean(seg.note.vibrato);
        if (needVib !== curVib) {
          curVib = needVib;
          tokens.push(curVib ? "@VIB1" : "@VIB0");
        }
      }

      if (
        !isDrum &&
        seg.note.glideFrom !== null &&
        seg.note.glideFrom !== undefined &&
        seg.note.glideFrom !== notePitch &&
        seg.note.glideTicks > 0
      ) {
        const offCents = clamp(Math.round((seg.note.glideFrom - notePitch) * 100), -2400, 2400);
        const gDur = clamp(Math.round(seg.note.glideTicks), 2, Math.max(2, lenTicks));
        tokens.push(`@GLI1{${offCents},${gDur}}`);
        glideActive = true;
      } else if (glideActive) {
        tokens.push("@GLI0");
        glideActive = false;
      }
    }

    const rawVel = useVelocity && seg.note.vel ? seg.note.vel : 100;
    if (dynScale || (useVelocity && seg.note.vel)) {
      let rawV = (baseVolume * rawVel) / 100;
      if (dynScale && dynScale.length > 0) {
        const sl = clamp(Math.floor(seg.s / dynSlotTicks), 0, dynScale.length - 1);
        rawV *= dynScale[sl];
      }
      const targetV = clamp(Math.round(rawV), velFloor, 127);
      if (Math.abs(targetV - curVol) >= velStep) {
        curVol = targetV;
        tokens.push(`V${curVol}`);
      }
    }

    const noteToken = formatMidiNoteSegments(notePitch, chunks, octState);
    if (seg.nextTied) {
      tokens.push(`${noteToken}&`);
    } else {
      tokens.push(noteToken);
    }
  }

  return tokens.join(" ");
}

const LONG_SAMPLE_WT_SR = 11025;
const O0_C_FREQ = 16.351597831287414;

function buildLongSampleWavetableTone(sample, offsetSec, toneId, opts = {}) {
  const src = sample?.pcmFloat32;
  if (!src || src.length === 0) return null;
  const cfg = typeof opts === "number" ? { gain: opts } : (opts || {});
  const isDrum = Boolean(cfg.isDrum || sample.kind === "drum");
  const targetSr = cfg.sampleRate || (isDrum ? 22050 : LONG_SAMPLE_WT_SR);
  const gain = cfg.gain ?? (isDrum ? 0.85 : 0.78);
  const basePlayRate =
    Math.max(1000, sample.c2spd || 8363) * Math.pow(2, ((sample.defaultBaseMidi ?? 60) - 60) / 12);
  const startSrc = Math.min(src.length - 1, Math.max(0, Math.floor((offsetSec || 0) * basePlayRate)));
  const remSrc = src.length - startSrc;
  const maxSec = isDrum ? 1.5 : 6.0;
  const maxSamples = Math.round(targetSr * maxSec);
  const wtLen = clamp(Math.round((remSrc / basePlayRate) * targetSr), 16, maxSamples);
  const wt = new Array(wtLen);
  const step = basePlayRate / targetSr;
  const scale = 122 / Math.max(1e-4, sample.peakNorm || 1);
  const needsEntryFade = (offsetSec || 0) > 0.004 || Math.abs(src[startSrc] || 0) > 0.14;
  const atkTaper = needsEntryFade ? Math.min(Math.floor(wtLen / 8), Math.round(targetSr * ((offsetSec || 0) > 0.004 ? 0.002 : 0.00035))) : 0;
  const relTaper = Math.min(Math.floor(wtLen / 6), Math.round(targetSr * 0.002));
  const useAa = step > 1.5;
  for (let i = 0; i < wtLen; i++) {
    const pos = startSrc + i * step;
    const i0 = Math.min(src.length - 1, Math.floor(pos));
    const i1 = Math.min(src.length - 1, i0 + 1);
    const frac = pos - i0;
    let s = src[i0] * (1 - frac) + src[i1] * frac;
    if (useAa && i0 > 0 && i0 + 1 < src.length) {
      s = 0.25 * src[i0 - 1] + 0.5 * s + 0.25 * src[i0 + 1];
    }
    let v = s * scale;
    if (atkTaper > 0 && i < atkTaper) v *= i / atkTaper;
    else if (relTaper > 0 && i >= wtLen - relTaper) v *= (wtLen - 1 - i) / relTaper;
    wt[i] = clamp(Math.round(128 + v), 0, 255);
  }
  wt[wtLen - 1] = 128;
  return {
    id: toneId,
    name: `S3M Sample #${toneId}`,
    shortName: `SMP#${toneId}`,
    mode: 0,
    sample_bits: 8,
    wavetable: wt,
    gain,
    custom: true,
    isLongSample: true,
    isDrumSample: isDrum,
    sliceDurSec: wtLen / targetSr,
  };
}

function renderLongSampleLaneToMml({
  laneHits,
  totalTicks,
  tempoEvents,
  resetToneId,
  initialToneId,
}) {
  const initTempo = tempoEvents.length ? tempoEvents[0].bpm : 120;
  const segs = [];
  let cursor = 0;
  for (const hit of laneHits) {
    const s = Math.max(cursor, hit.s);
    const e = Math.min(totalTicks, hit.e);
    if (e <= s) continue;
    if (s > cursor) segs.push({ s: cursor, e: s, hit: null });
    segs.push({ s, e, hit });
    cursor = e;
  }
  if (cursor < totalTicks) {
    segs.push({ s: cursor, e: totalTicks, hit: null });
  }

  const splitSegs = [];
  for (const seg of segs) {
    let a = seg.s;
    for (const te of tempoEvents) {
      if (te.tick > a && te.tick < seg.e) {
        splitSegs.push({ s: a, e: te.tick, hit: seg.hit, isCont: a > seg.s && Boolean(seg.hit) });
        a = te.tick;
      }
    }
    splitSegs.push({ s: a, e: seg.e, hit: seg.hit, isCont: a > seg.s && Boolean(seg.hit) });
  }

  const tempoByTick = new Map();
  for (const te of tempoEvents) {
    if (te.tick > 0 && te.tick < totalTicks) tempoByTick.set(te.tick, te.bpm);
  }

  const tokens = [`T${initTempo}`, "Q100", `@${initialToneId}`, "@ENV0", "O0"];
  let curVol = -1;
  let curCents = null;

  for (const seg of splitSegs) {
    const tChange = tempoByTick.get(seg.s);
    if (tChange !== undefined) tokens.push(`T${tChange}`);
    const lenTicks = seg.e - seg.s;
    if (lenTicks <= 0) continue;
    const chunks = decomposePyxelTicks(lenTicks);
    if (!seg.hit) {
      tokens.push(chunks.map((c) => `R${c}`).join(" "));
      continue;
    }
    const h = seg.hit;
    if (!seg.isCont) {
      tokens.push(`@${resetToneId}`);
      tokens.push(`@${h.toneId}`);
      if (h.cents !== curCents) {
        curCents = h.cents;
        tokens.push(`Y${curCents}`);
      }
      if (h.vol !== curVol) {
        curVol = h.vol;
        tokens.push(`V${curVol}`);
      }
    }
    tokens.push(`C${chunks.join("&")}`);
  }
  return tokens.join(" ");
}

export function pyxelTickToSec(targetTick, tempoEvents) {
  const tick = Math.max(0, Number(targetTick) || 0);
  if (tick <= 0) return 0;
  const events = tempoEvents && tempoEvents.length ? tempoEvents : [{ tick: 0, bpm: 120 }];
  let totalClocks = 0;
  for (let i = 0; i < events.length; i++) {
    const cur = events[i];
    const segStart = cur.tick;
    const clocksPerTick = bpmToClocksPerTick(cur.bpm || 120);
    const nextTick = i + 1 < events.length ? events[i + 1].tick : Infinity;
    if (tick <= nextTick) {
      totalClocks += Math.max(0, tick - segStart) * clocksPerTick;
      break;
    }
    totalClocks += Math.max(0, nextTick - segStart) * clocksPerTick;
  }
  return totalClocks / AUDIO_CLOCK_RATE;
}

export function secToPyxelTick(targetSec, tempoEvents) {
  const sec = Math.max(0, Number(targetSec) || 0);
  if (sec <= 0) return 0;
  const events = tempoEvents && tempoEvents.length ? tempoEvents : [{ tick: 0, bpm: 120 }];
  let remainingClocks = sec * AUDIO_CLOCK_RATE;
  for (let i = 0; i < events.length; i++) {
    const cur = events[i];
    const segStart = cur.tick;
    const clocksPerTick = bpmToClocksPerTick(cur.bpm || 120);
    const nextTick = i + 1 < events.length ? events[i + 1].tick : Infinity;
    if (!Number.isFinite(nextTick)) {
      return segStart + remainingClocks / clocksPerTick;
    }
    const segTicks = Math.max(0, nextTick - segStart);
    const segClocks = segTicks * clocksPerTick;
    if (remainingClocks <= segClocks) {
      return segStart + remainingClocks / clocksPerTick;
    }
    remainingClocks -= segClocks;
  }
  return 0;
}

export function convertMidiToMml(parsedMidi, trackConfigs, globalOpts = {}) {
  const channelBudget = clamp(Math.round(globalOpts.channelBudget || 48), 4, 48);
  const quantizeGrid = clamp(Math.round(globalOpts.quantizeGrid || 12), 1, 24);
  const tempoScale = clamp(Number(globalOpts.tempoScale || 1.0), 0.5, 2.0);
  const gate = clamp(Math.round(globalOpts.gate || 88), 50, 100);
  const useVelocity = globalOpts.useVelocity !== false;

  const startBar = clamp(Math.round(globalOpts.startBar || 1), 1, parsedMidi.totalBars);
  const endBar = clamp(Math.round(globalOpts.endBar || parsedMidi.totalBars), startBar, parsedMidi.totalBars);
  const rangeStartRaw = (startBar - 1) * parsedMidi.barTicks;
  const rangeEndRaw =
    endBar === parsedMidi.totalBars
      ? Math.max(parsedMidi.totalTicks, endBar * parsedMidi.barTicks)
      : Math.min(parsedMidi.totalTicks + parsedMidi.barTicks, endBar * parsedMidi.barTicks);

  const tpq = parsedMidi.ticksPerQuarter;
  const barPyxelTicks = Math.max(12, Math.round((parsedMidi.barTicks / tpq) * 48));
  const scaleToPyxel = (rawTick) => {
    const rawRel = ((rawTick - rangeStartRaw) / tpq) * 48;
    return Math.max(0, Math.round(rawRel / quantizeGrid) * quantizeGrid);
  };

  let totalPyxelTicks = Math.max(48, Math.ceil(((rangeEndRaw - rangeStartRaw) / tpq) * 48 / 48) * 48);

  // Build synchronized tempo events scaled by tempoScale
  const tempoAtStart =
    [...parsedMidi.tempoMap].reverse().find((t) => t.tick <= rangeStartRaw)?.bpm || 120;
  const tempoEvents = [{ tick: 0, bpm: clamp(Math.round(tempoAtStart * tempoScale), 30, 360) }];
  for (const te of parsedMidi.tempoMap) {
    if (te.tick > rangeStartRaw && te.tick < rangeEndRaw) {
      const pt = scaleToPyxel(te.tick);
      const bpm = clamp(Math.round(te.bpm * tempoScale), 30, 360);
      if (tempoEvents[tempoEvents.length - 1].tick === pt) {
        tempoEvents[tempoEvents.length - 1].bpm = bpm;
      } else {
        tempoEvents.push({ tick: pt, bpm });
      }
    }
  }

  const cfgMap = new Map(trackConfigs.map((c) => [c.trackId, c]));
  const anySolo = trackConfigs.some((c) => c.enabled && c.solo);
  const isS3m = parsedMidi.format === "S3M";
  const useS3mWavetable =
    isS3m &&
    globalOpts.s3mWavetableMode !== false &&
    Array.isArray(parsedMidi.customTones) &&
    parsedMidi.customTones.length > 0;
  const useS3mSynthDrums = isS3m && globalOpts.s3mWavetableMode !== false;
  const wantsLongSampleMml =
    globalOpts.s3mFullMmlSampleMode !== undefined
      ? globalOpts.s3mFullMmlSampleMode !== false
      : globalOpts.s3mHybridPcm !== false;
  const useS3mLongSampleMode =
    isS3m &&
    globalOpts.s3mWavetableMode !== false &&
    wantsLongSampleMml &&
    Array.isArray(parsedMidi.pcmSamples) &&
    parsedMidi.pcmSamples.length > 0;
  const activeTones = createDefaultTones(true).concat(useS3mWavetable ? parsedMidi.customTones : []);
  const maxToneId = Math.max(6, activeTones.length - 1);

  // First pass: collect candidate voice lanes per enabled track & complex S3M sample hits
  const candidates = [];
  const rawSampleHits = [];
  let droppedNotes = 0;

  for (const trk of parsedMidi.tracks) {
    const cfg = cfgMap.get(trk.id);
    if (!cfg || !cfg.enabled) continue;
    if (anySolo && !cfg.solo) continue;

    const allowPerNoteTone =
      Boolean(trk.hasPerNoteTimbre) && (cfg.autoTone === undefined || cfg.tone === cfg.autoTone);
    const allowPerNoteEnv =
      Boolean(trk.hasPerNoteTimbre) && (cfg.autoEnvPreset === undefined || cfg.envPreset === cfg.autoEnvPreset);

    const octShift = (cfg.octaveShift | 0) * 12;
    const clippedNotes = [];
    for (const n of trk.notes) {
      if (n.endTick <= rangeStartRaw || n.startTick >= rangeEndRaw) continue;
      const s = scaleToPyxel(Math.max(n.startTick, rangeStartRaw));
      let e = scaleToPyxel(Math.min(n.endTick, rangeEndRaw));
      if (e <= s) e = s + quantizeGrid;
      if (e > totalPyxelTicks) totalPyxelTicks = Math.ceil(e / 48) * 48;

      if (useS3mLongSampleMode && n.pcmSampleId >= 0 && parsedMidi.pcmSamples[n.pcmSampleId]) {
        if (!cfg.muted) {
          const sample = parsedMidi.pcmSamples[n.pcmSampleId];
          const baseMidi = clamp((n.baseMidi ?? 60) + octShift, 24, 108);
          const rateRatio = Math.pow(2, (baseMidi - (sample.defaultBaseMidi ?? 60)) / 12);
          const vol = clamp(Math.round(((n.pcmVol64 ?? 56) / 64) * 116), 16, 127);
          rawSampleHits.push({
            s,
            e,
            sampleId: n.pcmSampleId,
            vol,
            rateRatio,
            offsetSec: n.pcmOffsetSec || 0,
            trackId: trk.id,
          });
        }
        continue;
      }

      if (trk.isDrum) {
        const mapped = mapDrumPitch(n.pitch);
        const drumEnd = isS3m
          ? Math.min(e, s + Math.max(quantizeGrid * 2, n.effDurTicks || mapped.minTicks, mapped.minTicks))
          : Math.min(s + quantizeGrid * 2, e);
        clippedNotes.push({
          s,
          e: Math.max(s + quantizeGrid, drumEnd),
          pitch: mapped.midi,
          vel: n.velocity,
          envSlot: mapped.envSlot,
          prio: mapped.prio,
          drumKind: mapped.drumKind,
        });
      } else {
        const useWtNote = useS3mWavetable && allowPerNoteTone && n.wtTone >= 7;
        const shifted = useWtNote
          ? clamp((n.wtPitch ?? n.pitch) + octShift, 16, 108)
          : clamp(n.pitch + octShift, 24, 108);
        const rawGlideFrom = useWtNote ? (n.wtGlideFrom ?? n.glideFrom) : n.glideFrom;
        clippedNotes.push({
          s,
          e,
          pitch: shifted,
          vel: useWtNote ? (n.wtVelocity ?? n.velocity) : n.velocity,
          tone: useWtNote ? n.wtTone : n.tone,
          envSlot: n.envSlot || 1,
          detuneCents: useWtNote ? (n.detuneCents || 0) : 0,
          vibrato: Boolean(n.vibrato),
          glideFrom:
            rawGlideFrom !== null && rawGlideFrom !== undefined
              ? clamp(rawGlideFrom + octShift, useWtNote ? 16 : 24, 108)
              : null,
          glideTicks: n.glideTicks || 0,
        });
      }
    }
    if (clippedNotes.length === 0) continue;

    const requestedVoices = cfg.polyMode === "split" ? clamp(cfg.maxVoices || 2, 1, 4) : 1;
    const { lanes, dropped } = splitLaneByPolyMode(
      clippedNotes,
      cfg.polyMode,
      requestedVoices,
      quantizeGrid >= 12 ? 6 : 3
    );
    droppedNotes += dropped;

    lanes.forEach((laneNotes, voiceIdx) => {
      candidates.push({
        trackId: trk.id,
        trackName: trk.name,
        voiceIdx,
        priority: voiceIdx === 0 ? (trk.isDrum ? 0 : cfg.tone === 0 ? 1 : 2) : 10 + voiceIdx,
        isDrum: trk.isDrum,
        tone: trk.isDrum ? 3 : cfg.tone,
        envPreset: trk.isDrum ? "drum" : cfg.envPreset,
        volume: cfg.volume,
        muted: Boolean(cfg.muted),
        allowPerNoteTone,
        allowPerNoteEnv,
        useS3mSynthDrums,
        useDetune: useS3mWavetable && allowPerNoteTone,
        maxToneId,
        laneNotes,
      });
    });
  }

  // Every track's primary lane enters before any secondary chord split voice; prefer denser lanes on ties
  const sortedForBudget = [...candidates].sort(
    (a, b) => a.priority - b.priority || b.laneNotes.length - a.laneNotes.length
  );
  const selectedSet = new Set(sortedForBudget.slice(0, channelBudget));
  for (const c of sortedForBudget.slice(channelBudget)) {
    droppedNotes += c.laneNotes.length;
  }
  const activeTrackIds = new Set(candidates.map((c) => c.trackId));
  const includedTrackIds = new Set([...selectedSet].map((c) => c.trackId));
  const droppedTracks = [...activeTrackIds].filter((id) => !includedTrackIds.has(id)).length;

  const customToneSet = new Set();
  const orderedSelected = candidates.filter((c) => selectedSet.has(c));
  const autoVolumeBalance = globalOpts.autoVolumeBalance !== false;
  const dynSlotTicks = 24;
  let dynScale = null;
  let futureLoadScale = 1.0;
  if (autoVolumeBalance) {
    const numSlots = Math.max(1, Math.ceil(totalPyxelTicks / dynSlotTicks));
    const load = new Float64Array(numSlots);
    for (const item of orderedSelected) {
      if (item.muted) continue;
      for (const n of item.laneNotes) {
        const tId = item.isDrum
          ? 3
          : item.allowPerNoteTone && n.tone !== undefined
            ? n.tone
            : item.tone;
        const w = tId === 0 ? 1.55 : tId <= 2 ? 1.0 : tId === 3 ? 0.85 : tId <= 6 ? 0.95 : 1.0;
        const s0 = clamp(Math.floor(n.s / dynSlotTicks), 0, numSlots - 1);
        const s1 = clamp(Math.floor(Math.max(n.s, n.e - 1) / dynSlotTicks), s0, numSlots - 1);
        for (let sl = s0; sl <= s1; sl++) load[sl] += w;
      }
    }
    for (const h of rawSampleHits) {
      const s0 = clamp(Math.floor(h.s / dynSlotTicks), 0, numSlots - 1);
      const s1 = clamp(Math.floor(Math.max(h.s, h.e - 1) / dynSlotTicks), s0, numSlots - 1);
      for (let sl = s0; sl <= s1; sl++) load[sl] += 1.25;
    }
    const winEndSlot = clamp(Math.ceil(secToPyxelTick(10.0, tempoEvents) / dynSlotTicks), 1, numSlots);
    let peakLoadWin = 0;
    let peakLoadAll = 0;
    for (let i = 0; i < numSlots; i++) {
      if (load[i] > peakLoadAll) peakLoadAll = load[i];
      if (i < winEndSlot && load[i] > peakLoadWin) peakLoadWin = load[i];
    }
    futureLoadScale = peakLoadAll > peakLoadWin ? Math.sqrt(peakLoadAll / Math.max(0.5, peakLoadWin)) : 1.0;
    let cur = load;
    for (let pass = 0; pass < 2 && numSlots >= 3; pass++) {
      const nxt = new Float64Array(numSlots);
      for (let i = 0; i < numSlots; i++) {
        const a = i > 0 ? cur[i - 1] : cur[i];
        const b = cur[i];
        const c = i + 1 < numSlots ? cur[i + 1] : cur[i];
        nxt[i] = 0.25 * a + 0.5 * b + 0.25 * c;
      }
      cur = nxt;
    }
    const nz = [];
    for (let i = 0; i < numSlots; i++) {
      if (cur[i] > 0.08) nz.push(cur[i]);
    }
    nz.sort((a, b) => a - b);
    const refLoad = nz.length > 0 ? Math.max(0.85, nz[nz.length >> 1]) : 1.0;
    dynScale = new Float32Array(numSlots);
    for (let i = 0; i < numSlots; i++) {
      dynScale[i] = clamp(Math.pow(refLoad / Math.max(0.35, cur[i]), 0.44), 0.70, 1.35);
    }
  }

  const channels = orderedSelected.map((item, chIndex) => {
    const mml = renderLaneToMml({
      laneNotes: item.laneNotes,
      totalTicks: totalPyxelTicks,
      tempoEvents,
      tone: item.tone,
      envPreset: item.envPreset,
      gate,
      baseVolume: item.volume,
      isDrum: item.isDrum,
      useVelocity,
      allowPerNoteTone: item.allowPerNoteTone,
      allowPerNoteEnv: item.allowPerNoteEnv,
      useS3mSynthDrums: item.useS3mSynthDrums,
      useDetune: item.useDetune,
      maxToneId: item.maxToneId,
      dynScale,
      dynSlotTicks,
    });
    const cmds = parseMml(mml);
    const dur = getCommandsDurationSec(cmds) || 0;
    let firstTone = item.tone;
    let sawTone = false;
    for (const cmd of cmds) {
      if (cmd.type === "Tone") {
        if (!sawTone) {
          firstTone = cmd.tone;
          sawTone = true;
        }
        if (cmd.tone >= 4) customToneSet.add(cmd.tone);
      }
    }
    return {
      chIndex,
      trackId: item.trackId,
      label: item.voiceIdx > 0 ? `${item.trackName} #${item.voiceIdx + 1}` : item.trackName,
      tone: firstTone,
      muted: item.muted,
      noteCount: item.laneNotes.length,
      mml,
      bytes: mml.length,
      durationSec: dur,
      notes: item.laneNotes,
    };
  });

  // Build 100% pure-MML long & crisp one-shot drum Tone.wavetable sample channels
  const s3mSampleRateMode = globalOpts.s3mSampleRateMode || "auto";
  let longSampleToneCount = 0;
  let longSampleDrumCount = 0;
  let longSampleEventCount = 0;
  let resetToneId = -1;
  const maxSampleLanes = Math.min(5, Math.max(0, channelBudget - channels.length));
  const sampleLanesMeta = [];
  if (useS3mLongSampleMode && rawSampleHits.length > 0 && maxSampleLanes > 0) {
    rawSampleHits.sort((a, b) => a.s - b.s || b.vol - a.vol);
    resetToneId = activeTones.length;
    activeTones.push({
      id: resetToneId,
      name: "PhaseReset",
      shortName: "RST",
      mode: 0,
      sample_bits: 8,
      wavetable: [128],
      gain: 0.0,
      custom: true,
      isPhaseReset: true,
    });

    const sliceToneMap = new Map();
    const lanes = Array.from({ length: maxSampleLanes }, () => []);
    const laneEnd = new Array(maxSampleLanes).fill(0);

    for (const hit of rawSampleHits) {
      const sample = parsedMidi.pcmSamples[hit.sampleId];
      if (!sample) continue;
      const isDrum = sample.kind === "drum";
      const targetSr =
        s3mSampleRateMode === "22050"
          ? 22050
          : s3mSampleRateMode === "11025"
            ? 11025
            : isDrum || (sample.naturalDurSec || 0) < 0.9
              ? 22050
              : 11025;
      const offKey = Math.round((hit.offsetSec || 0) * 100) / 100;
      const key = `${hit.sampleId}:${offKey}:${targetSr}`;
      let toneObj = sliceToneMap.get(key);
      if (!toneObj) {
        const nextId = activeTones.length;
        toneObj = buildLongSampleWavetableTone(sample, hit.offsetSec || 0, nextId, {
          sampleRate: targetSr,
          isDrum,
          gain: isDrum ? 0.85 : 0.78,
        });
        if (!toneObj) continue;
        activeTones.push(toneObj);
        sliceToneMap.set(key, toneObj);
        longSampleToneCount++;
        if (isDrum) longSampleDrumCount++;
      }

      const playDurSec = toneObj.sliceDurSec / (hit.rateRatio || 1);
      const cents = clamp(Math.round(1200 * Math.log2((1.0 / Math.max(0.02, playDurSec)) / O0_C_FREQ)), -120000, 120000);
      const startSec = pyxelTickToSec(hit.s, tempoEvents);
      const maxEndTick = Math.max(hit.s + 1, Math.floor(secToPyxelTick(startSec + Math.max(0.02, playDurSec - 0.012), tempoEvents)));
      const hitEnd = Math.min(hit.e, maxEndTick, totalPyxelTicks);
      if (hitEnd <= hit.s) continue;

      let chosen = 0;
      let foundFree = false;
      for (let l = 0; l < maxSampleLanes; l++) {
        if (laneEnd[l] <= hit.s) {
          chosen = l;
          foundFree = true;
          break;
        }
      }
      if (!foundFree) {
        let earliest = 0;
        for (let l = 1; l < maxSampleLanes; l++) {
          if (laneEnd[l] < laneEnd[earliest]) earliest = l;
        }
        if (lanes[earliest].length > 0 && lanes[earliest][lanes[earliest].length - 1].s < hit.s) {
          lanes[earliest][lanes[earliest].length - 1].e = hit.s;
          chosen = earliest;
        } else {
          continue;
        }
      }
      laneEnd[chosen] = hitEnd;
      const sampleVol =
        dynScale && dynScale.length > 0
          ? clamp(
              Math.round(hit.vol * clamp(Math.pow(dynScale[clamp(Math.floor(hit.s / dynSlotTicks), 0, dynScale.length - 1)], 0.72), 0.78, 1.22)),
              18,
              127
            )
          : hit.vol;
      lanes[chosen].push({
        s: hit.s,
        e: hitEnd,
        pitch: 12, // O0 C (displayed on piano roll strip)
        toneId: toneObj.id,
        cents,
        vol: sampleVol,
      });
      longSampleEventCount++;
    }

    let sampleLaneNum = 0;
    for (const laneHits of lanes) {
      const validHits = laneHits.filter((h) => h.e > h.s);
      if (validHits.length === 0) continue;
      sampleLaneNum++;
      const chIndex = channels.length;
      const mml = renderLongSampleLaneToMml({
        laneHits: validHits,
        totalTicks: totalPyxelTicks,
        tempoEvents,
        resetToneId,
        initialToneId: validHits[0].toneId,
      });
      const cmds = parseMml(mml);
      const dur = getCommandsDurationSec(cmds) || 0;
      for (const cmd of cmds) {
        if (cmd.type === "Tone" && cmd.tone >= 4) customToneSet.add(cmd.tone);
      }
      sampleLanesMeta.push({ chIndex, validHits });
      channels.push({
        chIndex,
        trackId: `s3m_sample_${sampleLaneNum}`,
        label: `S3M Sample MML #${sampleLaneNum}`,
        tone: validHits[0].toneId,
        muted: false,
        noteCount: validHits.length,
        mml,
        bytes: mml.length,
        durationSec: dur,
        notes: validHits,
        isSampleChannel: true,
      });
    }
  }

  let maxDur = channels.reduce((mx, ch) => Math.max(mx, ch.durationSec), 0);
  const usesCustomTones = [...customToneSet].sort((a, b) => a - b);
  let recommendedGain = null;
  let measuredPeakRatio = null;
  const channelScales = channels.map(() => 1.0);

  if (autoVolumeBalance) {
    const autoGainInfo = measureChannelAutoGains(channels, activeTones, maxDur, {
      autoBalance: true,
      futureLoadScale,
    });
    const measuredScales = autoGainInfo.channelScales || channelScales;
    for (let i = 0; i < channels.length; i++) {
      channelScales[i] = Number((measuredScales[i] ?? 1.0).toFixed(3));
    }
    recommendedGain = autoGainInfo.recommendedGain;
    measuredPeakRatio = autoGainInfo.balancedPeakRatio;

    // Pass 2: Bake per-channel RMS balance directly into MML V tokens so both live playm(0)
    // and Pyxel's fixed-0.125 musics[0].save() / copied MML share the balanced mix.
    for (let i = 0; i < orderedSelected.length; i++) {
      const scale = channelScales[i] ?? 1.0;
      channels[i].autoBalanceScale = scale;
      if (!channels[i].muted && Math.abs(scale - 1.0) >= 0.05) {
        const item = orderedSelected[i];
        const mml = renderLaneToMml({
          laneNotes: item.laneNotes,
          totalTicks: totalPyxelTicks,
          tempoEvents,
          tone: item.tone,
          envPreset: item.envPreset,
          gate,
          baseVolume: clamp(Math.round(item.volume * scale), 20, 127),
          isDrum: item.isDrum,
          useVelocity,
          allowPerNoteTone: item.allowPerNoteTone,
          allowPerNoteEnv: item.allowPerNoteEnv,
          useS3mSynthDrums: item.useS3mSynthDrums,
          useDetune: item.useDetune,
          maxToneId: item.maxToneId,
          dynScale,
          dynSlotTicks,
        });
        const cmds = parseMml(mml);
        channels[i].mml = mml;
        channels[i].bytes = mml.length;
        channels[i].durationSec = getCommandsDurationSec(cmds) || 0;
      }
    }
    for (const meta of sampleLanesMeta) {
      const idx = meta.chIndex;
      const scale = channelScales[idx] ?? 1.0;
      channels[idx].autoBalanceScale = scale;
      if (!channels[idx].muted && Math.abs(scale - 1.0) >= 0.05) {
        const scaledHits = meta.validHits.map((h) => ({
          ...h,
          vol: clamp(Math.round(h.vol * scale), 18, 127),
        }));
        const mml = renderLongSampleLaneToMml({
          laneHits: scaledHits,
          totalTicks: totalPyxelTicks,
          tempoEvents,
          resetToneId,
          initialToneId: scaledHits[0].toneId,
        });
        const cmds = parseMml(mml);
        channels[idx].mml = mml;
        channels[idx].bytes = mml.length;
        channels[idx].durationSec = getCommandsDurationSec(cmds) || 0;
        channels[idx].notes = scaledHits;
      }
    }
    maxDur = channels.reduce((mx, ch) => Math.max(mx, ch.durationSec), 0);
  } else {
    for (let i = 0; i < channels.length; i++) {
      channels[i].autoBalanceScale = 1.0;
    }
  }

  return {
    channels,
    channelCount: channels.length,
    channelBudget,
    needsChannelExpansion: channels.length > 4,
    usesCustomTones,
    tones: activeTones,
    autoVolumeBalance,
    recommendedGain,
    channelScales,
    measuredPeakRatio,
    s3mWavetableMode: useS3mWavetable,
    s3mLongSampleMode: longSampleEventCount > 0,
    longSampleToneCount,
    longSampleDrumCount,
    longSampleEventCount,
    s3mSampleRateMode,
    s3mHybridPcm: false,
    pcmSamples: [],
    pcmEvents: [],
    pcmLaneCount: 0,
    totalDurationSec: maxDur,
    totalPyxelTicks,
    barPyxelTicks,
    droppedNotes,
    droppedTracks,
    startBar,
    endBar,
    tempoEvents,
  };
}
