// SPDX-License-Identifier: MIT
// Pyxel MIDI to MML — Copyright (c) 2026 haruka_apps
// Faithful JavaScript port of Pyxel 3.0.5 audio synthesis, MML parser, and Web Audio player.
// Ported from Pyxel 3.0.5 (https://github.com/kitao/pyxel), MIT License,
// Copyright (c) 2018-2026 Takashi Kitao. See THIRD_PARTY_NOTICES.md.

export const AUDIO_CLOCK_RATE = 1_789_773;
export const AUDIO_SAMPLE_RATE = 22_050;
export const AUDIO_GAIN_SHIFT = 14;
export const AUDIO_GAIN_SCALE = 1 << AUDIO_GAIN_SHIFT; // 16384
export const VOICE_CONTROL_RATE = 60;
export const NOTE_INTERP_CLOCKS = Math.floor(AUDIO_CLOCK_RATE / 1250); // 1431
export const TICKS_PER_QUARTER_NOTE = 48;
export const SOUND_TICKS_PER_SECOND = 120;
export const DEFAULT_CHANNEL_GAIN = 0.125;

export const VIBRATO_PERIOD_TICKS = Math.floor(SOUND_TICKS_PER_SECOND / 6); // 20
export const VIBRATO_DEPTH_CENTS = 25;

const DEFAULT_TEMPO = 120;
const DEFAULT_QUANTIZE = 80;
const DEFAULT_VOLUME = 100;
const DEFAULT_OCTAVE = 4;
const DEFAULT_LENGTH = 4;

const A4_MIDI_NOTE = 69;
const A4_FREQUENCY = 440;
const VOICE_GAIN_ROUND_BIAS = 1 << (AUDIO_GAIN_SHIFT - 1);
const WHOLE_NOTE_TICKS = TICKS_PER_QUARTER_NOTE * 4; // 192

export const TONE_TRIANGLE = 0;
export const TONE_SQUARE = 1;
export const TONE_PULSE = 2;
export const TONE_NOISE = 3;

export const EFFECT_NONE = 0;
export const EFFECT_SLIDE = 1;
export const EFFECT_VIBRATO = 2;
export const EFFECT_FADEOUT = 3;
export const EFFECT_HALF_FADEOUT = 4;
export const EFFECT_QUARTER_FADEOUT = 5;

export function createDefaultTones(includeCustom = true) {
  const base = [
    {
      id: 0,
      name: "三角波 (Triangle)",
      shortName: "三角波",
      mode: 0, // Wavetable
      sample_bits: 4,
      wavetable: [
        8, 9, 10, 11, 12, 13, 14, 15, 15, 14, 13, 12, 11, 10, 9, 8,
        7, 6, 5, 4, 3, 2, 1, 0, 0, 1, 2, 3, 4, 5, 6, 7,
      ],
      gain: 1.0,
      custom: false,
    },
    {
      id: 1,
      name: "矩形波 (Square)",
      shortName: "矩形波",
      mode: 0,
      sample_bits: 1,
      wavetable: [1, 0],
      gain: 0.3,
      custom: false,
    },
    {
      id: 2,
      name: "パルス波 (Pulse 25%)",
      shortName: "パルス波",
      mode: 0,
      sample_bits: 1,
      wavetable: [1, 0, 0, 0],
      gain: 0.3,
      custom: false,
    },
    {
      id: 3,
      name: "ノイズ (Noise)",
      shortName: "ノイズ",
      mode: 2, // LongPeriodNoise
      sample_bits: 0,
      wavetable: [],
      gain: 0.6,
      custom: false,
    },
  ];
  if (!includeCustom) return base;
  return base.concat([
    {
      id: 4,
      name: "細パルス 12.5% (拡張)",
      shortName: "細パルス",
      mode: 0,
      sample_bits: 1,
      wavetable: [1, 0, 0, 0, 0, 0, 0, 0],
      gain: 0.3,
      custom: true,
    },
    {
      id: 5,
      name: "ノコギリ波 (拡張)",
      shortName: "ノコギリ",
      mode: 0,
      sample_bits: 4,
      wavetable: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
      gain: 0.45,
      custom: true,
    },
    {
      id: 6,
      name: "金属ノイズ (拡張)",
      shortName: "金属ノイズ",
      mode: 1, // ShortPeriodNoise
      sample_bits: 0,
      wavetable: [],
      gain: 0.55,
      custom: true,
    },
  ]);
}

function quantizeWaveform(tone) {
  if (tone.mode !== 0 || !tone.wavetable || tone.wavetable.length === 0) return [];
  const bits = Math.max(1, Math.min(16, tone.sample_bits || 4));
  const maxSample = (1 << bits) - 1;
  const wt = tone.wavetable;
  const out = new Int16Array(wt.length);
  for (let i = 0; i < wt.length; i++) {
    const raw = Math.min(Math.max(0, wt[i] | 0), maxSample);
    const norm = (raw / maxSample) * 2.0 - 1.0;
    const v = Math.round(norm * 32767);
    out[i] = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
  }
  return out;
}

/* ---------- MML Parser (matches mml_parser.rs) ---------- */

export function bpmToClocksPerTick(bpm) {
  const num = AUDIO_CLOCK_RATE * 60;
  const den = bpm * TICKS_PER_QUARTER_NOTE;
  return Math.max(1, Math.floor((num + Math.floor(den / 2)) / den));
}

class CharStream {
  constructor(input) {
    this.str = String(input || "");
    this.pos = 0;
  }
  skipWs() {
    while (this.pos < this.str.length && /\s/.test(this.str[this.pos])) {
      this.pos += 1;
    }
  }
  peek() {
    return this.pos < this.str.length ? this.str[this.pos] : null;
  }
  advance() {
    if (this.pos >= this.str.length) return null;
    return this.str[this.pos++];
  }
  err(msg) {
    return new Error(`MML:${this.pos}: ${msg}`);
  }
  matchLit(lit) {
    this.skipWs();
    const start = this.pos;
    for (let i = 0; i < lit.length; i++) {
      const c = this.str[this.pos];
      if (!c || c.toLowerCase() !== lit[i].toLowerCase()) {
        this.pos = start;
        return false;
      }
      this.pos += 1;
    }
    return true;
  }
  expectLit(lit) {
    if (!this.matchLit(lit)) {
      throw this.err(`Expected '${lit}'`);
    }
  }
  parseNumber(name, minVal, maxVal) {
    this.skipWs();
    const start = this.pos;
    let neg = false;
    if (this.peek() === "-") {
      neg = true;
      this.advance();
    }
    let val = 0;
    let hasDigit = false;
    while (true) {
      const c = this.peek();
      if (c && c >= "0" && c <= "9") {
        val = val * 10 + (c.charCodeAt(0) - 48);
        hasDigit = true;
        this.advance();
      } else {
        break;
      }
    }
    if (!hasDigit) {
      this.pos = start;
      return null;
    }
    if (neg) val = -val;
    if (val < minVal) throw this.err(`'${name}' is below minimum ${minVal}`);
    if (val > maxVal) throw this.err(`'${name}' exceeds maximum ${maxVal}`);
    return val;
  }
  expectNumber(name, minVal, maxVal) {
    const v = this.parseNumber(name, minVal, maxVal);
    if (v === null) throw this.err(`Expected value for '${name}'`);
    return v;
  }
  parseCommand(lit, minVal, maxVal) {
    if (!this.matchLit(lit)) return null;
    return this.expectNumber(lit, minVal, maxVal);
  }
}

function parseLengthTicks(stream, defaultTicks) {
  let noteTicks = defaultTicks;
  stream.skipWs();
  const c = stream.peek();
  if (c && c >= "0" && c <= "9") {
    const len = stream.expectNumber("Note length", 1, 192);
    if (WHOLE_NOTE_TICKS % len !== 0) {
      throw stream.err(`Invalid note length '${len}'`);
    }
    noteTicks = WHOLE_NOTE_TICKS / len;
  }
  let dotTicks = noteTicks;
  while (stream.matchLit(".")) {
    if (dotTicks % 2 !== 0) {
      throw stream.err("Cannot apply dot to this note length");
    }
    dotTicks = dotTicks / 2;
    noteTicks += dotTicks;
  }
  return noteTicks;
}

const NOTE_SEMITONES = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

function parseNoteCmd(stream, octave, noteTicks) {
  stream.skipWs();
  const ch = stream.peek();
  if (!ch) return null;
  const semi = NOTE_SEMITONES[ch.toUpperCase()];
  if (semi === undefined) return null;
  stream.advance();

  let midiNote = (octave + 1) * 12 + semi;
  if (stream.matchLit("#") || stream.matchLit("+")) {
    midiNote += 1;
  } else if (stream.matchLit("-")) {
    midiNote = Math.max(0, midiNote - 1);
  }

  let durationTicks = parseLengthTicks(stream, noteTicks);
  let isConnected = false;
  while (stream.matchLit("&")) {
    stream.skipWs();
    const nc = stream.peek();
    if (nc && nc >= "0" && nc <= "9") {
      durationTicks += parseLengthTicks(stream, noteTicks);
    } else {
      isConnected = true;
      break;
    }
  }
  return { cmd: { type: "Note", midiNote, durationTicks }, isConnected };
}

function parseRestCmd(stream, noteTicks) {
  if (!stream.matchLit("R")) return null;
  let durationTicks = parseLengthTicks(stream, noteTicks);
  while (stream.matchLit("&")) {
    stream.skipWs();
    const nc = stream.peek();
    if (!nc || nc < "0" || nc > "9") {
      throw stream.err("Tie '&' after a rest requires a length");
    }
    durationTicks += parseLengthTicks(stream, noteTicks);
  }
  return { type: "Rest", durationTicks };
}

export function parseMml(mml) {
  const stream = new CharStream(mml);
  const commands = [];
  let octave = DEFAULT_OCTAVE;
  let noteTicks = Math.floor((WHOLE_NOTE_TICKS) / DEFAULT_LENGTH);
  let quantize = DEFAULT_QUANTIZE;

  let isTempoSet = false;
  let isQuantizeSet = false;
  let isToneSet = false;
  let isVolumeSet = false;
  let isTransposeSet = false;
  let isDetuneSet = false;
  let isEnvelopeSet = false;
  let isVibratoSet = false;
  let isGlideSet = false;

  let connectedNote = null;
  let connectedGateIdx = null;
  let lastNoteIdx = null;
  let repeatDepth = 0;

  while (true) {
    stream.skipWs();
    if (stream.peek() === null) break;

    let v;
    if ((v = stream.parseCommand("T", 1, 100000)) !== null) {
      isTempoSet = true;
      commands.push({ type: "Tempo", clocksPerTick: bpmToClocksPerTick(v) });
    } else if ((v = stream.parseCommand("Q", 0, 100)) !== null) {
      isQuantizeSet = true;
      quantize = v;
      commands.push({ type: "Quantize", gateRatio: v / 100 });
    } else if ((v = stream.parseCommand("V", 0, 127)) !== null) {
      isVolumeSet = true;
      commands.push({ type: "Volume", level: v / 127 });
    } else if ((v = stream.parseCommand("K", -1200, 1200)) !== null) {
      isTransposeSet = true;
      commands.push({ type: "Transpose", semitoneOffset: v });
    } else if ((v = stream.parseCommand("Y", -120000, 120000)) !== null) {
      isDetuneSet = true;
      commands.push({ type: "Detune", semitoneOffset: v / 100 });
    } else if ((v = stream.parseCommand("@ENV", 0, 1000)) !== null) {
      isEnvelopeSet = true;
      if (!stream.matchLit("{")) {
        commands.push({ type: "Envelope", slot: v });
      } else {
        if (v === 0) throw stream.err("Envelope slot 0 is reserved for disable");
        const initVol = stream.expectNumber("init_vol", 0, 127);
        const segments = [];
        while (!stream.matchLit("}")) {
          stream.expectLit(",");
          const durTicks = stream.expectNumber("dur_ticks", 0, 1000000);
          stream.expectLit(",");
          const vol = stream.expectNumber("vol", 0, 127);
          segments.push([durTicks, vol / 127]);
        }
        commands.push({ type: "EnvelopeSet", slot: v, initialLevel: initVol / 127, segments });
      }
    } else if ((v = stream.parseCommand("@VIB", 0, 1000)) !== null) {
      isVibratoSet = true;
      if (!stream.matchLit("{")) {
        commands.push({ type: "Vibrato", slot: v });
      } else {
        if (v === 0) throw stream.err("Vibrato slot 0 is reserved for disable");
        const delayTicks = stream.expectNumber("delay_ticks", 0, 1000000);
        stream.expectLit(",");
        const periodTicks = stream.expectNumber("period_ticks", 0, 1000000);
        stream.expectLit(",");
        const depthCents = stream.expectNumber("depth_cents", -12000, 12000);
        stream.expectLit("}");
        commands.push({
          type: "VibratoSet",
          slot: v,
          delayTicks,
          periodTicks,
          semitoneDepth: depthCents / 100,
        });
      }
    } else if ((v = stream.parseCommand("@GLI", 0, 1000)) !== null) {
      isGlideSet = true;
      if (!stream.matchLit("{")) {
        commands.push({ type: "Glide", slot: v });
      } else {
        if (v === 0) throw stream.err("Glide slot 0 is reserved for disable");
        const semitoneOffset = stream.matchLit("*")
          ? null
          : stream.expectNumber("offset_cents", -12000, 12000) / 100;
        stream.expectLit(",");
        const durationTicks = stream.matchLit("*")
          ? null
          : stream.expectNumber("dur_ticks", 0, 1000000);
        stream.expectLit("}");
        commands.push({ type: "GlideSet", slot: v, semitoneOffset, durationTicks });
      }
    } else if ((v = stream.parseCommand("@", 0, 1000)) !== null) {
      isToneSet = true;
      commands.push({ type: "Tone", tone: v });
    } else if ((v = stream.parseCommand("O", -1, 9)) !== null) {
      octave = v;
    } else if (stream.matchLit(">")) {
      if (octave >= 9) throw stream.err("Octave exceeds maximum");
      octave += 1;
    } else if (stream.matchLit("<")) {
      if (octave <= -1) throw stream.err("Octave is below minimum");
      octave -= 1;
    } else if (stream.matchLit("L")) {
      noteTicks = parseLengthTicks(stream, noteTicks);
    } else {
      const noteParsed = parseNoteCmd(stream, octave, noteTicks);
      if (noteParsed) {
        const { cmd, isConnected } = noteParsed;
        if (connectedNote !== null && cmd.midiNote === connectedNote && lastNoteIdx !== null) {
          commands[lastNoteIdx].durationTicks += cmd.durationTicks;
          if (!isConnected) {
            const gateRatio = quantize / 100;
            if (connectedGateIdx !== null) {
              commands[connectedGateIdx] = { type: "Quantize", gateRatio };
              connectedGateIdx = null;
            } else if (quantize !== 100) {
              commands.splice(lastNoteIdx, 0, { type: "Quantize", gateRatio });
              lastNoteIdx += 1;
            }
            connectedNote = null;
          }
          continue;
        }
        connectedNote = null;

        if (!isTempoSet) {
          isTempoSet = true;
          commands.push({ type: "Tempo", clocksPerTick: bpmToClocksPerTick(DEFAULT_TEMPO) });
        }
        if (!isQuantizeSet) {
          isQuantizeSet = true;
          commands.push({ type: "Quantize", gateRatio: DEFAULT_QUANTIZE / 100 });
        }
        if (!isToneSet) {
          isToneSet = true;
          commands.push({ type: "Tone", tone: 0 });
        }
        if (!isVolumeSet) {
          isVolumeSet = true;
          commands.push({ type: "Volume", level: DEFAULT_VOLUME / 127 });
        }
        if (!isTransposeSet) {
          isTransposeSet = true;
          commands.push({ type: "Transpose", semitoneOffset: 0 });
        }
        if (!isDetuneSet) {
          isDetuneSet = true;
          commands.push({ type: "Detune", semitoneOffset: 0 });
        }
        if (!isEnvelopeSet) {
          isEnvelopeSet = true;
          commands.push({ type: "Envelope", slot: 0 });
        }
        if (!isVibratoSet) {
          isVibratoSet = true;
          commands.push({ type: "Vibrato", slot: 0 });
        }
        if (!isGlideSet) {
          isGlideSet = true;
          commands.push({ type: "Glide", slot: 0 });
        }

        connectedGateIdx = null;
        if (isConnected) {
          connectedGateIdx = commands.length;
          commands.push({ type: "Quantize", gateRatio: 1.0 });
          connectedNote = cmd.midiNote;
        } else if (quantize !== 100) {
          commands.push({ type: "Quantize", gateRatio: quantize / 100 });
        }
        lastNoteIdx = commands.length;
        commands.push(cmd);
      } else {
        const restParsed = parseRestCmd(stream, noteTicks);
        if (restParsed) {
          if (connectedNote !== null) {
            throw stream.err("Tie '&' is not followed by a note");
          }
          if (!isTempoSet) {
            isTempoSet = true;
            commands.push({ type: "Tempo", clocksPerTick: bpmToClocksPerTick(DEFAULT_TEMPO) });
          }
          commands.push(restParsed);
          lastNoteIdx = null;
        } else if (stream.matchLit("[")) {
          connectedNote = null;
          repeatDepth += 1;
          commands.push({ type: "RepeatStart" });
        } else if (stream.matchLit("]")) {
          connectedNote = null;
          if (repeatDepth === 0) throw stream.err("Repeat end ']' has no matching '['");
          repeatDepth -= 1;
          const cnt = stream.parseNumber("count", 0, 1000000);
          commands.push({ type: "RepeatEnd", playCount: cnt === null ? 0 : cnt });
        } else {
          throw stream.err(`Unexpected character '${stream.peek()}'`);
        }
      }
    }
  }

  if (connectedNote !== null) throw stream.err("Tie '&' is not followed by a note");
  if (repeatDepth > 0) throw stream.err("Repeat start '[' has no matching ']'");
  return commands;
}

export function classicToCommands(classic, tones = createDefaultTones()) {
  const commands = [];
  const speed = Math.max(1, classic.speed | 0);
  const notes = classic.notes || [];
  const tArr = classic.tones || [];
  const vArr = classic.volumes || [];
  const eArr = classic.effects || [];

  commands.push({ type: "Tempo", clocksPerTick: Math.floor(AUDIO_CLOCK_RATE / SOUND_TICKS_PER_SECOND) });
  commands.push({ type: "Quantize", gateRatio: 1.0 });
  commands.push({ type: "Transpose", semitoneOffset: 0 });
  commands.push({ type: "Detune", semitoneOffset: 0 });

  if (eArr.includes(EFFECT_FADEOUT)) {
    commands.push({ type: "EnvelopeSet", slot: 1, initialLevel: 1.0, segments: [[speed, 0.0]] });
  }
  if (eArr.includes(EFFECT_HALF_FADEOUT)) {
    const fadeTicks = Math.round(speed / 2);
    const holdTicks = speed - fadeTicks;
    commands.push({
      type: "EnvelopeSet",
      slot: 2,
      initialLevel: 1.0,
      segments: [[holdTicks, 1.0], [fadeTicks, 0.0]],
    });
  }
  if (eArr.includes(EFFECT_QUARTER_FADEOUT)) {
    const fadeTicks = Math.round(speed / 4);
    const holdTicks = speed - fadeTicks;
    commands.push({
      type: "EnvelopeSet",
      slot: 3,
      initialLevel: 1.0,
      segments: [[holdTicks, 1.0], [fadeTicks, 0.0]],
    });
  }
  if (eArr.includes(EFFECT_VIBRATO)) {
    commands.push({
      type: "VibratoSet",
      slot: 1,
      delayTicks: 0,
      periodTicks: VIBRATO_PERIOD_TICKS,
      semitoneDepth: VIBRATO_DEPTH_CENTS / 100,
    });
  } else {
    commands.push({ type: "Vibrato", slot: 0 });
  }
  if (eArr.includes(EFFECT_SLIDE)) {
    commands.push({ type: "GlideSet", slot: 1, semitoneOffset: null, durationTicks: null });
  } else {
    commands.push({ type: "Glide", slot: 0 });
  }

  let lastTone = null;
  let lastVol = null;
  let lastEff = null;
  for (let i = 0; i < notes.length; i++) {
    const note = notes[i];
    if (note < 0) {
      commands.push({ type: "Rest", durationTicks: speed });
      continue;
    }
    const tone = tArr.length ? tArr[i % tArr.length] : TONE_TRIANGLE;
    const vol = vArr.length ? vArr[i % vArr.length] : 7;
    const eff = eArr.length ? eArr[i % eArr.length] : EFFECT_NONE;
    if (lastTone !== tone) {
      lastTone = tone;
      commands.push({ type: "Tone", tone });
    }
    if (lastVol !== vol) {
      lastVol = vol;
      commands.push({ type: "Volume", level: vol / 7 });
    }
    if (lastEff !== eff) {
      lastEff = eff;
      const slot = eff === EFFECT_FADEOUT ? 1 : eff === EFFECT_HALF_FADEOUT ? 2 : eff === EFFECT_QUARTER_FADEOUT ? 3 : 0;
      commands.push({ type: "Envelope", slot });
      commands.push({ type: "Vibrato", slot: eff === EFFECT_VIBRATO ? 1 : 0 });
      commands.push({ type: "Glide", slot: eff === EFFECT_SLIDE ? 1 : 0 });
    }
    const tObj = tones[tone] || tones[0];
    const baseNote = tObj && tObj.mode === 0 ? 36 : 60;
    commands.push({ type: "Note", midiNote: note + baseNote, durationTicks: speed });
  }
  return commands;
}

export function getCommandsDurationSec(commands) {
  let clocksPerTick = bpmToClocksPerTick(DEFAULT_TEMPO);
  let totalClocks = 0;
  let idx = 0;
  const repeatStack = [];
  let guard = 0;

  while (idx < commands.length && guard < 2_000_000) {
    guard += 1;
    const cmd = commands[idx++];
    if (cmd.type === "Tempo") {
      clocksPerTick = cmd.clocksPerTick;
    } else if (cmd.type === "Note" || cmd.type === "Rest") {
      totalClocks += clocksPerTick * cmd.durationTicks;
    } else if (cmd.type === "RepeatStart") {
      repeatStack.push({ startIdx: idx, count: 0, startClocks: totalClocks });
    } else if (cmd.type === "RepeatEnd") {
      const top = repeatStack.pop();
      if (!top) continue;
      if (totalClocks === top.startClocks) {
        if (cmd.playCount === 0) return null;
        continue;
      }
      if (cmd.playCount === 0) return null; // infinite loop
      const nextCount = top.count + 1;
      if (nextCount < cmd.playCount) {
        repeatStack.push({ startIdx: top.startIdx, count: nextCount, startClocks: totalClocks });
        idx = top.startIdx;
      }
    }
  }
  return totalClocks / AUDIO_CLOCK_RATE;
}

export function getMmlDurationSec(mml) {
  return getCommandsDurationSec(parseMml(mml));
}

/* ---------- Exact Pyxel 3.0.5 Voice / Oscillator / Modulators ---------- */

class Oscillator {
  constructor() {
    this.waveform = [];
    this.waveformIndex = 0;
    this.lfsr = 0;
    this.tapBit = 0;
    this.sampleVal = 0;
  }
  setWaveform(samples) {
    this.waveform = samples;
    if (this.waveformIndex >= this.waveform.length) this.waveformIndex = 0;
    this.tapBit = 0;
    this.updateSample();
  }
  setNoise(shortPeriod) {
    const tap = shortPeriod ? 6 : 1;
    if (tap !== this.tapBit) {
      this.lfsr = shortPeriod ? 0x0201 : 0x7001;
      this.tapBit = tap;
    }
    this.updateSample();
  }
  samplesPerCycle() {
    return this.tapBit === 0 ? Math.max(1, this.waveform.length) : 1;
  }
  advance() {
    if (this.tapBit === 0) {
      if (this.waveform.length > 0) {
        this.waveformIndex = (this.waveformIndex + 1) % this.waveform.length;
      }
    } else {
      const fb = (this.lfsr ^ (this.lfsr >> this.tapBit)) & 1;
      this.lfsr = ((this.lfsr >> 1) | (fb << 14)) & 0x7fff;
    }
    this.updateSample();
  }
  updateSample() {
    if (this.tapBit === 0) {
      this.sampleVal = this.waveform.length === 0 ? 0 : this.waveform[this.waveformIndex];
    } else {
      this.sampleVal = (this.lfsr & 1) === 0 ? 32767 : -32767;
    }
  }
}

class Envelope {
  constructor() {
    this.segments = [{ startTick: 0, startLevel: 1.0, slope: 0.0 }];
    this.segIdx = 0;
    this.invClocksPerTick = 1.0;
    this.enabled = false;
  }
  set(initLevel, segs) {
    this.segments = [];
    let tick = 0;
    let level = initLevel;
    for (const [dur, target] of segs) {
      const slope = dur > 0 ? (target - level) / dur : 0.0;
      this.segments.push({ startTick: tick, startLevel: level, slope });
      tick += dur;
      level = target;
    }
    this.segments.push({ startTick: tick, startLevel: level, slope: 0.0 });
    this.segIdx = 0;
  }
  setClocksPerTick(c) {
    this.invClocksPerTick = 1.0 / c;
  }
  reset() {
    this.segIdx = 0;
  }
  levelAt(elapsedClocks) {
    if (!this.enabled) return 1.0;
    const t = elapsedClocks * this.invClocksPerTick;
    while (this.segIdx + 1 < this.segments.length && t >= this.segments[this.segIdx + 1].startTick) {
      this.segIdx += 1;
    }
    const seg = this.segments[this.segIdx];
    return seg.startLevel + seg.slope * (t - seg.startTick);
  }
}

class Vibrato {
  constructor() {
    this.delayTicks = 0;
    this.periodTicks = 1;
    this.invPeriod = 1.0;
    this.semitoneDepth = 0.0;
    this.enabled = false;
    this.pitchMul = 1.0;
  }
  set(delay, period, depthSemis) {
    this.delayTicks = delay;
    this.periodTicks = period;
    this.invPeriod = period > 0 ? 1.0 / period : 0.0;
    this.semitoneDepth = depthSemis;
  }
  updateAt(noteTicks, playbackTicks) {
    if (!this.enabled) {
      this.pitchMul = 1.0;
      return;
    }
    const elapsed = this.delayTicks > 0 ? noteTicks - this.delayTicks : playbackTicks;
    if (elapsed < 0) {
      this.pitchMul = 1.0;
      return;
    }
    const phase = elapsed * this.invPeriod;
    const frac = ((phase + 0.25) % 1 + 1) % 1;
    const mod = 1.0 - 4.0 * Math.abs(frac - 0.5);
    this.pitchMul = Math.pow(2, (mod * this.semitoneDepth) / 12.0);
  }
}

class Glide {
  constructor() {
    this.semitoneOffset = 0.0;
    this.durationTicks = 0;
    this.slope = 0.0;
    this.enabled = false;
    this.pitchMul = 1.0;
  }
  set(offset, durTicks) {
    this.semitoneOffset = offset;
    this.durationTicks = durTicks;
    this.slope = durTicks > 0 ? -offset / durTicks : 0.0;
  }
  updateAt(noteTicks) {
    if (!this.enabled || noteTicks >= this.durationTicks) {
      this.pitchMul = 1.0;
      return;
    }
    const offset = this.semitoneOffset + this.slope * noteTicks;
    this.pitchMul = Math.pow(2, offset / 12.0);
  }
}

function gainToFixed(g) {
  return Math.round(g * AUDIO_GAIN_SCALE);
}

function applyGainFixed(sample, gainFixed) {
  const prod = sample * gainFixed;
  if (prod >= 0) {
    return (prod + VOICE_GAIN_ROUND_BIAS) >> AUDIO_GAIN_SHIFT;
  }
  return -((-prod + VOICE_GAIN_ROUND_BIAS) >> AUDIO_GAIN_SHIFT);
}

class PyxelVoiceChannel {
  constructor(tones, gain = DEFAULT_CHANNEL_GAIN, preparedWaveforms = null) {
    this.tones = tones;
    this.preparedWaveforms = preparedWaveforms || tones.map(quantizeWaveform);
    this.gain = gain;
    this.osc = new Oscillator();
    this.env = new Envelope();
    this.vib = new Vibrato();
    this.gli = new Glide();

    this.clocksPerTick = bpmToClocksPerTick(DEFAULT_TEMPO);
    this.gateRatio = 1.0;
    this.volumeLevel = 1.0;
    this.transpose = 0;
    this.detune = 0;
    this.glidePending = null;
    this.lastMidiNote = null;
    this.envSlots = new Map();
    this.vibSlots = new Map();
    this.gliSlots = new Map();
    this.currentToneIdx = 0;
    this.toneGain = 1.0;

    this.commands = [];
    this.cmdIdx = 0;
    this.repeatPoints = [];
    this.isPlaying = false;
    this.shouldLoop = false;
    this.noteDurationClocks = 0;
    this.soundElapsedClocks = 0;

    this.baseFreq = 0;
    this.velocityBase = 0;
    this.velocityCache = 0;
    this.remainingNoteClocks = 0;
    this.elapsedNoteClocks = 0;
    this.playbackTicks = 0;
    this.nextModTickClock = 0;
    this.nextGainUpdateClock = 0;
    this.sampleClocks = 0;
    this.sampleRemainingClocks = 0;
    this.controlIntervalClocks = Math.floor(AUDIO_CLOCK_RATE / VOICE_CONTROL_RATE);
    this.controlElapsedClocks = 0;
    this.lastAmp = 0;
    this.interpStartGain = null;
    this.interpEndGain = null;
    this.lastGain = 0;
  }

  loadCommands(commands, loop = false) {
    this.commands = commands;
    this.shouldLoop = loop;
    this.cmdIdx = 0;
    this.repeatPoints = [];
    this.noteDurationClocks = 0;
    this.soundElapsedClocks = 0;
    this.playbackTicks = 0;
    this.lastMidiNote = null;
    this.isPlaying = commands.length > 0;
    if (this.isPlaying) {
      this.advanceCommand();
    }
  }

  setTone(toneIdx) {
    const idx = toneIdx >= 0 && toneIdx < this.tones.length ? toneIdx : 0;
    const t = this.tones[idx];
    this.currentToneIdx = idx;
    this.toneGain = t ? t.gain : 1.0;
    this.velocityCache = this.velocityBase * this.toneGain;
    if (!t) return;
    if (t.mode === 0) {
      this.osc.setWaveform(this.preparedWaveforms[idx]);
    } else if (t.mode === 1) {
      this.osc.setNoise(true);
    } else {
      this.osc.setNoise(false);
    }
  }

  advanceCommand() {
    while (this.isPlaying) {
      if (this.cmdIdx >= this.commands.length) {
        if (this.shouldLoop && this.soundElapsedClocks > 0) {
          this.cmdIdx = 0;
          this.repeatPoints = [];
          this.soundElapsedClocks = 0;
          continue;
        }
        this.isPlaying = false;
        this.noteDurationClocks = 0;
        return;
      }
      const cmd = this.commands[this.cmdIdx++];
      switch (cmd.type) {
        case "Tempo":
          this.clocksPerTick = cmd.clocksPerTick;
          this.env.setClocksPerTick(cmd.clocksPerTick);
          break;
        case "Quantize":
          this.gateRatio = cmd.gateRatio;
          break;
        case "Tone":
          this.setTone(cmd.tone);
          break;
        case "Volume":
          this.volumeLevel = cmd.level;
          break;
        case "Transpose":
          this.transpose = cmd.semitoneOffset;
          break;
        case "Detune":
          this.detune = cmd.semitoneOffset;
          break;
        case "Envelope": {
          const s = this.envSlots.get(cmd.slot);
          if (s) {
            this.env.set(s.initialLevel, s.segments);
            this.env.enabled = true;
          } else {
            this.env.enabled = false;
          }
          break;
        }
        case "EnvelopeSet":
          this.envSlots.set(cmd.slot, cmd);
          this.env.set(cmd.initialLevel, cmd.segments);
          this.env.enabled = true;
          break;
        case "Vibrato": {
          const s = this.vibSlots.get(cmd.slot);
          if (s) {
            this.vib.set(s.delayTicks, s.periodTicks, s.semitoneDepth);
            this.vib.enabled = true;
          } else {
            this.vib.enabled = false;
          }
          break;
        }
        case "VibratoSet":
          this.vibSlots.set(cmd.slot, cmd);
          this.vib.set(cmd.delayTicks, cmd.periodTicks, cmd.semitoneDepth);
          this.vib.enabled = true;
          break;
        case "Glide": {
          const s = this.gliSlots.get(cmd.slot);
          if (s) {
            if (s.semitoneOffset !== null && s.durationTicks !== null) {
              this.glidePending = null;
              this.gli.set(s.semitoneOffset, s.durationTicks);
            } else {
              this.glidePending = s;
            }
            this.gli.enabled = true;
          } else {
            this.glidePending = null;
            this.gli.enabled = false;
          }
          break;
        }
        case "GlideSet":
          this.gliSlots.set(cmd.slot, cmd);
          if (cmd.semitoneOffset !== null && cmd.durationTicks !== null) {
            this.glidePending = null;
            this.gli.set(cmd.semitoneOffset, cmd.durationTicks);
          } else {
            this.glidePending = cmd;
          }
          this.gli.enabled = true;
          break;
        case "Note": {
          const midi = cmd.midiNote + this.transpose + this.detune;
          const vel = this.gain * this.volumeLevel;
          this.noteDurationClocks = this.clocksPerTick * cmd.durationTicks;
          const playClocks = Math.round(this.noteDurationClocks * this.gateRatio);
          if (this.glidePending) {
            const off =
              this.glidePending.semitoneOffset !== null
                ? this.glidePending.semitoneOffset
                : (this.lastMidiNote !== null ? this.lastMidiNote : midi) - midi;
            const dur =
              this.glidePending.durationTicks !== null ? this.glidePending.durationTicks : cmd.durationTicks;
            this.gli.set(off, dur);
          }
          this.startVoiceNote(midi, vel, playClocks);
          this.lastMidiNote = midi;
          return;
        }
        case "Rest":
          this.noteDurationClocks = this.clocksPerTick * cmd.durationTicks;
          return;
        case "RepeatStart":
          this.repeatPoints.push({ index: this.cmdIdx, count: 0, startClock: this.soundElapsedClocks });
          break;
        case "RepeatEnd": {
          const top = this.repeatPoints.pop();
          if (!top) break;
          if (this.soundElapsedClocks === top.startClock) {
            if (cmd.playCount === 0) {
              this.cmdIdx = this.commands.length;
              this.repeatPoints = [];
            }
            break;
          }
          const nextCount = top.count + 1;
          if (cmd.playCount === 0 || nextCount < cmd.playCount) {
            this.repeatPoints.push({ index: top.index, count: nextCount, startClock: this.soundElapsedClocks });
            this.cmdIdx = top.index;
          }
          break;
        }
      }
    }
  }

  startVoiceNote(midiNote, velocityBase, durationClocks) {
    const prevSC = this.sampleClocks;
    const prevRem = this.sampleRemainingClocks;
    this.baseFreq = A4_FREQUENCY * Math.pow(2, (midiNote - A4_MIDI_NOTE) / 12.0);
    this.velocityBase = velocityBase;
    this.velocityCache = velocityBase * this.toneGain;
    this.remainingNoteClocks = durationClocks + NOTE_INTERP_CLOCKS;
    this.elapsedNoteClocks = 0;
    this.nextModTickClock = this.clocksPerTick;
    this.nextGainUpdateClock = NOTE_INTERP_CLOCKS;
    this.interpStartGain = null;
    this.interpEndGain = null;

    this.env.reset();
    this.updateModulators();
    this.updateSampleClocks();
    if (prevRem === 0 || prevSC === 0) {
      this.sampleRemainingClocks = this.sampleClocks;
    } else {
      this.sampleRemainingClocks = Math.max(1, Math.ceil((prevRem * this.sampleClocks) / prevSC));
    }
  }

  updateModulators() {
    const noteTicks = Math.floor(this.elapsedNoteClocks / this.clocksPerTick);
    this.vib.updateAt(noteTicks, this.playbackTicks);
    this.gli.updateAt(noteTicks);
  }

  updateSampleClocks() {
    const freq = this.baseFreq * this.vib.pitchMul * this.gli.pitchMul;
    this.sampleClocks = Math.max(1, Math.round(AUDIO_CLOCK_RATE / freq / this.osc.samplesPerCycle()));
  }

  stepVoice(clocksLeft, emitDelta) {
    let clockOffset = 0;
    while (clocksLeft > 0) {
      let amp = 0;
      if (this.remainingNoteClocks > 0) {
        let gain;
        if (this.elapsedNoteClocks < NOTE_INTERP_CLOCKS && this.remainingNoteClocks >= NOTE_INTERP_CLOCKS) {
          if (this.interpStartGain === null) this.interpStartGain = this.lastGain;
          const target = gainToFixed(this.env.levelAt(this.elapsedNoteClocks) * this.velocityCache);
          gain = Math.trunc(
            (this.interpStartGain * (NOTE_INTERP_CLOCKS - this.elapsedNoteClocks) +
              target * this.elapsedNoteClocks +
              NOTE_INTERP_CLOCKS / 2) /
              NOTE_INTERP_CLOCKS
          );
        } else if (this.remainingNoteClocks > NOTE_INTERP_CLOCKS) {
          gain = gainToFixed(this.env.levelAt(this.elapsedNoteClocks) * this.velocityCache);
        } else {
          if (this.interpEndGain === null) this.interpEndGain = this.lastGain;
          gain = Math.trunc(
            (this.interpEndGain * this.remainingNoteClocks + NOTE_INTERP_CLOCKS / 2) / NOTE_INTERP_CLOCKS
          );
        }
        this.lastGain = gain;
        amp = applyGainFixed(this.osc.sampleVal, gain);
      } else {
        this.lastGain = 0;
        amp = 0;
      }

      if (amp !== this.lastAmp) {
        emitDelta(clockOffset, amp - this.lastAmp);
        this.lastAmp = amp;
      }

      if (this.remainingNoteClocks === 0) {
        return;
      }

      const modActive =
        this.elapsedNoteClocks < NOTE_INTERP_CLOCKS ||
        this.env.enabled ||
        this.vib.enabled ||
        this.gli.enabled;
      const untilGain = modActive
        ? Math.max(1, this.nextGainUpdateClock - this.elapsedNoteClocks)
        : 1 << 30;
      const evClocks = Math.min(
        this.sampleRemainingClocks,
        this.remainingNoteClocks,
        untilGain,
        this.controlIntervalClocks - this.controlElapsedClocks
      );
      const step = Math.min(evClocks, clocksLeft);

      const prevSC = this.sampleClocks;
      this.remainingNoteClocks -= step;
      this.elapsedNoteClocks += step;
      this.playbackTicks += step / this.clocksPerTick;
      this.sampleRemainingClocks -= step;
      const oscBound = this.sampleRemainingClocks === 0;
      if (oscBound && this.remainingNoteClocks > 0) {
        this.osc.advance();
      }
      if (this.elapsedNoteClocks >= this.nextGainUpdateClock) {
        this.nextGainUpdateClock = (Math.floor(this.elapsedNoteClocks / NOTE_INTERP_CLOCKS) + 1) * NOTE_INTERP_CLOCKS;
      }
      if (step === evClocks && this.elapsedNoteClocks >= this.nextModTickClock) {
        const ticks = Math.floor(this.elapsedNoteClocks / this.clocksPerTick);
        this.nextModTickClock = (ticks + 1) * this.clocksPerTick;
        this.updateModulators();
        this.updateSampleClocks();
      }
      const untilCtrl = this.controlIntervalClocks - this.controlElapsedClocks;
      if (step >= untilCtrl) {
        this.controlElapsedClocks = (step - untilCtrl) % this.controlIntervalClocks;
        this.updateSampleClocks();
      } else {
        this.controlElapsedClocks += step;
      }

      if (this.remainingNoteClocks === 0) {
        this.sampleRemainingClocks = 0;
      } else if (oscBound) {
        this.sampleRemainingClocks = this.sampleClocks;
      } else if (this.sampleClocks !== prevSC) {
        this.sampleRemainingClocks = Math.max(1, Math.ceil((this.sampleRemainingClocks * this.sampleClocks) / prevSC));
      }

      clockOffset += step;
      clocksLeft -= step;
    }
  }

  renderWindow(clocksInSample, baseClockOffset, emitDelta) {
    let rem = clocksInSample;
    let off = 0;
    while (rem > 0) {
      if (!this.isPlaying) {
        this.stepVoice(rem, (cOff, d) => emitDelta(baseClockOffset + off + cOff, d));
        return;
      }
      const chunk = Math.min(rem, this.noteDurationClocks);
      if (chunk > 0) {
        this.stepVoice(chunk, (cOff, d) => emitDelta(baseClockOffset + off + cOff, d));
        off += chunk;
        rem -= chunk;
        this.noteDurationClocks -= chunk;
        this.soundElapsedClocks += chunk;
      }
      while (this.isPlaying && this.noteDurationClocks === 0) {
        this.advanceCommand();
      }
    }
  }
}

/**
 * Clock-accurate integrator + blip_buf high-pass filter for single or multi-channel rendering.
 */
export function renderCommandListsToPcm16(
  channelSpecs,
  durationSec,
  tones = createDefaultTones(),
  sharedWaveforms = null
) {
  const numSamples = Math.max(1, Math.round(durationSec * AUDIO_SAMPLE_RATE));
  const out = new Int16Array(numSamples);
  const wf = sharedWaveforms || tones.map(quantizeWaveform);
  const voices = channelSpecs.map((spec) => {
    const ch = new PyxelVoiceChannel(tones, spec.gain ?? DEFAULT_CHANNEL_GAIN, wf);
    ch.loadCommands(spec.commands, Boolean(spec.loop));
    return ch;
  });

  // High-pass leaky integrator matching blip_buf 0.2.1 (alpha ~ 1 - 1/512)
  let integrator = 0;
  let runningAmp = 0;
  let prevClock = 0;
  const clockStep = AUDIO_CLOCK_RATE / AUDIO_SAMPLE_RATE;

  // Reusable flat buffers avoid per-sample allocations on multi-minute songs.
  let cap = 64;
  let deltaOff = new Int32Array(cap);
  let deltaVal = new Int32Array(cap);
  let dLen = 0;
  const pushDelta = (cOff, d) => {
    if (d === 0) return;
    if (dLen >= cap) {
      const nextCap = cap * 2;
      const nOff = new Int32Array(nextCap);
      const nVal = new Int32Array(nextCap);
      nOff.set(deltaOff);
      nVal.set(deltaVal);
      deltaOff = nOff;
      deltaVal = nVal;
      cap = nextCap;
    }
    deltaOff[dLen] = cOff;
    deltaVal[dLen] = d;
    dLen += 1;
  };

  for (let i = 0; i < numSamples; i++) {
    const nextClock = Math.round((i + 1) * clockStep);
    const windowClocks = Math.max(1, nextClock - prevClock);
    dLen = 0;
    for (let vi = 0; vi < voices.length; vi++) {
      voices[vi].renderWindow(windowClocks, 0, pushDelta);
    }
    let avgAmp = runningAmp;
    if (dLen > 0) {
      if (dLen > 1) {
        for (let a = 1; a < dLen; a++) {
          const ko = deltaOff[a];
          const kv = deltaVal[a];
          let b = a - 1;
          while (b >= 0 && deltaOff[b] > ko) {
            deltaOff[b + 1] = deltaOff[b];
            deltaVal[b + 1] = deltaVal[b];
            b -= 1;
          }
          deltaOff[b + 1] = ko;
          deltaVal[b + 1] = kv;
        }
      }
      let weightedSum = 0;
      let cursor = 0;
      for (let k = 0; k < dLen; k++) {
        const cOff = deltaOff[k];
        if (cOff > cursor) {
          weightedSum += runningAmp * (cOff - cursor);
          cursor = cOff;
        }
        runningAmp += deltaVal[k];
      }
      if (cursor < windowClocks) {
        weightedSum += runningAmp * (windowClocks - cursor);
      }
      avgAmp = weightedSum / windowClocks;
    }

    // BlipBuf holds an integrated DC-blocked waveform: subtracting tiny fraction prevents DC drift
    // without distorting transients. Since avgAmp itself is already absolute amplitude around 0,
    // a mild DC blocker removes any asymmetric bias (e.g., 25% pulse wave).
    integrator += (avgAmp - integrator) / 512.0;
    const hpSample = avgAmp - integrator;
    out[i] = Math.max(-32768, Math.min(32767, Math.round(hpSample)));
    prevClock = nextClock;
  }

  return out;
}

export function renderMmlToPcm16(mml, opts = {}) {
  const tones = opts.tones || createDefaultTones();
  const commands = parseMml(mml);
  const rawSec = getCommandsDurationSec(commands);
  const durationSec = opts.durationSec || (rawSec === null ? 4.0 : rawSec + 0.04);
  return renderCommandListsToPcm16(
    [{ commands, gain: opts.gain ?? DEFAULT_CHANNEL_GAIN, loop: rawSec === null }],
    durationSec,
    tones
  );
}

export function renderClassicToPcm16(classic, opts = {}) {
  const tones = opts.tones || createDefaultTones(false);
  const commands = classicToCommands(classic, tones);
  const rawSec = getCommandsDurationSec(commands);
  const durationSec = opts.durationSec || (rawSec === null ? 2.0 : rawSec + 0.04);
  return renderCommandListsToPcm16(
    [{ commands, gain: opts.gain ?? DEFAULT_CHANNEL_GAIN, loop: false }],
    durationSec,
    tones
  );
}

export function renderBgmChannelsToPcm16(mmlArray, durationSec, opts = {}) {
  const tones = opts.tones || createDefaultTones(false);
  const specs = mmlArray.map((mml) => ({
    commands: parseMml(mml),
    gain: opts.gain ?? DEFAULT_CHANNEL_GAIN,
    loop: true,
  }));
  return renderCommandListsToPcm16(specs, durationSec, tones);
}

export function renderSongToPcm16(channelItems, durationSec, opts = {}) {
  const tones = opts.tones || createDefaultTones(true);
  const loop = opts.loop !== false;
  const specs = channelItems
    .filter((ch) => ch && !ch.muted && ch.mml && ch.mml.trim().length > 0)
    .map((ch) => ({
      commands: parseMml(ch.mml),
      gain: ch.gain ?? DEFAULT_CHANNEL_GAIN,
      loop,
    }));
  if (specs.length === 0) {
    return new Int16Array(Math.max(1, Math.round(durationSec * AUDIO_SAMPLE_RATE)));
  }
  return renderCommandListsToPcm16(specs, durationSec, tones);
}

/**
 * Measures per-channel active RMS and full-mix peak across active MML channels
 * to compute MML volume scale multipliers and a clip-safe uniform Pyxel channel gain.
 */
export function measureChannelAutoGains(channelItems, tones, totalDurationSec, opts = {}) {
  const autoBalance = opts.autoBalance !== false;
  const list = channelItems || [];
  if (list.length === 0) {
    return {
      channelScales: [],
      recommendedGain: DEFAULT_CHANNEL_GAIN,
      mixPeak: 0,
      balancedPeakRatio: 0,
      autoBalanced: autoBalance,
    };
  }
  const tList = tones || createDefaultTones(true);
  const measureSec = Math.min(10.0, Math.max(0.25, totalDurationSec));
  const targetPeakRatio = opts.targetPeakRatio ?? (totalDurationSec > measureSec ? 0.78 : 0.86);
  const sharedWf = tList.map(quantizeWaveform);

  const activeBufs = new Array(list.length).fill(null);
  const activeRms = new Float64Array(list.length);
  const validRms = [];

  for (let i = 0; i < list.length; i++) {
    const ch = list[i];
    if (!ch || ch.muted || !ch.mml || !ch.mml.trim()) continue;
    const cmds = parseMml(ch.mml);
    const buf = renderCommandListsToPcm16(
      [{ commands: cmds, gain: DEFAULT_CHANNEL_GAIN, loop: false }],
      measureSec,
      tList,
      sharedWf
    );
    activeBufs[i] = buf;
    let sq = 0;
    let cnt = 0;
    for (let s = 0; s < buf.length; s++) {
      const v = buf[s];
      const a = v < 0 ? -v : v;
      if (a > 16) {
        sq += v * v;
        cnt++;
      }
    }
    const rms = cnt >= 64 ? Math.sqrt(sq / cnt) : 0;
    activeRms[i] = rms;
    if (rms >= 40) validRms.push(rms);
  }

  validRms.sort((a, b) => a - b);
  const medianRms = validRms.length > 0 ? validRms[validRms.length >> 1] : 800;

  const bal = new Float64Array(list.length);
  bal.fill(1.0);
  if (autoBalance && validRms.length > 0) {
    for (let i = 0; i < list.length; i++) {
      const ch = list[i];
      if (!ch || activeRms[i] < 40) continue;
      const roleBias = ch.isSampleChannel
        ? 1.08
        : ch.tone === 3
          ? 0.95
          : ch.tone === 0
            ? 0.85
            : 1.08;
      const rawMul = Math.pow((medianRms * roleBias) / activeRms[i], 0.45);
      bal[i] = Math.max(0.55, Math.min(1.35, rawMul));
    }
  }

  const nSamples = activeBufs.reduce((mx, b) => (b ? Math.max(mx, b.length) : mx), 1);
  const mix = new Float64Array(nSamples);
  for (let i = 0; i < list.length; i++) {
    const b = activeBufs[i];
    if (!b) continue;
    const m = bal[i];
    for (let s = 0; s < b.length; s++) {
      mix[s] += b[s] * m;
    }
  }

  let mixPeak = 0;
  for (let s = 0; s < mix.length; s++) {
    const a = mix[s] < 0 ? -mix[s] : mix[s];
    if (a > mixPeak) mixPeak = a;
  }

  const futureLoadScale = Math.max(1.0, Number(opts.futureLoadScale) || 1.0);
  const effectiveMixPeak = mixPeak * futureLoadScale;

  const rawGain =
    effectiveMixPeak > 100
      ? DEFAULT_CHANNEL_GAIN * ((32767 * targetPeakRatio) / effectiveMixPeak)
      : DEFAULT_CHANNEL_GAIN;
  const recommendedGain = Number(Math.max(0.08, Math.min(0.32, rawGain)).toFixed(3));
  const balancedPeakRatio = Number(((effectiveMixPeak * (recommendedGain / DEFAULT_CHANNEL_GAIN)) / 32767).toFixed(3));

  return {
    channelScales: Array.from(bal, (v) => Number(v.toFixed(3))),
    recommendedGain,
    mixPeak: Math.round(effectiveMixPeak),
    balancedPeakRatio,
    autoBalanced: autoBalance,
  };
}

/* ---------- Web Audio Player (Multi-channel 1..48ch MIDI-to-MML Preview) ---------- */

export function computeAutoPeakGain(pcm16, targetPeak = 0.85, maxBoost = 4.5) {
  let maxAbs = 0;
  for (let i = 0; i < pcm16.length; i++) {
    const a = Math.abs(pcm16[i]);
    if (a > maxAbs) maxAbs = a;
  }
  const peakNorm = maxAbs / 32768.0;
  if (peakNorm <= 0.005) return 1.0;
  return Math.min(maxBoost, targetPeak / peakNorm);
}

export class PyxelSongPlayer {
  constructor() {
    this.ctx = null;
    this.masterGain = null;
    this.source = null;
    this.isPlaying = false;
    this.loop = true;
    this.volume = 1.0;
    this.durationSec = 0;
    this.fullDurationSec = 0;
    this.rangeStartSec = 0;
    this.rangeEndSec = 0;
    this.offsetSec = 0;
    this.startedAtCtxTime = 0;
    this.cachedBuffer = null;
    this.bufferCacheKey = "";
    this.tones = createDefaultTones(true);
  }

  setVolume(vol) {
    this.volume = Math.max(0.0, Math.min(1.5, Number(vol) || 0));
    if (this.masterGain) {
      this.masterGain.gain.value = this.volume;
    }
  }

  invalidateCache() {
    this.cachedBuffer = null;
    this.bufferCacheKey = "";
  }

  buildCacheKey(channelItems, durationSec, headroom, tones) {
    const active = channelItems
      .filter((c) => c && !c.muted && c.mml && c.mml.trim().length > 0)
      .map((c) => `${c.chIndex}:${c.tone}:${c.mml}`);
    const tList = tones || this.tones;
    const toneSig = tList
      .slice(4)
      .map((t) => {
        const wLen = t.wavetable?.length || 0;
        const wMid = wLen > 0 ? t.wavetable[wLen >> 1] : 0;
        return `${t.id}:${t.mode}:${t.sample_bits}:${wLen}:${t.wavetable?.[0] ?? 0}:${wMid}`;
      })
      .join(",");
    return `${durationSec.toFixed(6)}|${headroom.toFixed(6)}|${toneSig}|${active.join("||")}`;
  }

  async ensureContext() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AC({ sampleRate: AUDIO_SAMPLE_RATE });
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.volume;
      this.masterGain.connect(this.ctx.destination);
    }
    if (this.ctx.state === "suspended") {
      await this.ctx.resume();
    }
    return this.ctx;
  }

  pcmToBuffer(pcm16) {
    const autoGain = computeAutoPeakGain(pcm16, 0.85, 4.5);
    const buf = this.ctx.createBuffer(1, pcm16.length, AUDIO_SAMPLE_RATE);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < pcm16.length; i++) {
      const s = (pcm16[i] / 32768.0) * autoGain;
      ch[i] = s > 0.98 ? 0.98 : s < -0.98 ? -0.98 : s;
    }
    return buf;
  }

  async play(channelItems, durationSec, opts = {}) {
    this.stop();
    this.loop = opts.loop !== false;
    const activeCount = channelItems.filter((c) => c && !c.muted).length;
    const headroom = activeCount > 16 ? Math.sqrt(16 / activeCount) : 1.0;
    const tones = opts.tones || this.tones;
    const key = this.buildCacheKey(channelItems, durationSec, headroom, tones);
    let pcmToDecode = null;
    if (this.bufferCacheKey !== key || !this.cachedBuffer) {
      pcmToDecode = renderSongToPcm16(
        channelItems.map((c) => ({ ...c, gain: DEFAULT_CHANNEL_GAIN * headroom })),
        durationSec,
        { tones, loop: false }
      );
    }

    const ctx = await this.ensureContext();
    if (pcmToDecode) {
      this.cachedBuffer = this.pcmToBuffer(pcmToDecode);
      this.bufferCacheKey = key;
    }

    const buf = this.cachedBuffer;
    const fullDur = buf.duration;
    const clampVal = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const rangeStartSec = clampVal(Number(opts.rangeStartSec) || 0, 0, Math.max(0, fullDur - 0.02));
    const rawRangeEnd = opts.rangeEndSec != null ? Number(opts.rangeEndSec) : fullDur;
    const rangeEndSec = clampVal(rawRangeEnd, Math.min(fullDur, rangeStartSec + 0.02), fullDur);
    const span = Math.max(0.02, rangeEndSec - rangeStartSec);
    const rawOffset = opts.offsetSec != null ? Number(opts.offsetSec) : rangeStartSec;
    const startOffsetSec = clampVal(rawOffset, rangeStartSec, Math.max(rangeStartSec, rangeEndSec - 0.01));

    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.loop = this.loop;
    if (this.loop) {
      src.loopStart = rangeStartSec;
      src.loopEnd = rangeEndSec;
    }
    src.connect(this.masterGain);
    src.onended = () => {
      if (this.source === src && !this.loop) {
        this.isPlaying = false;
        this.source = null;
        if (typeof opts.onEnded === "function") opts.onEnded();
      }
    };

    const startAt = ctx.currentTime + 0.04;
    if (this.loop) {
      src.start(startAt, startOffsetSec);
    } else {
      src.start(startAt, startOffsetSec, Math.max(0.01, rangeEndSec - startOffsetSec));
    }

    this.source = src;
    this.fullDurationSec = fullDur;
    this.rangeStartSec = rangeStartSec;
    this.rangeEndSec = rangeEndSec;
    this.offsetSec = startOffsetSec;
    this.durationSec = span;
    this.startedAtCtxTime = startAt;
    this.isPlaying = true;
    return fullDur;
  }

  stop() {
    if (this.source) {
      try {
        this.source.stop();
      } catch {}
      this.source = null;
    }
    this.isPlaying = false;
  }

  getPlaybackPositionSec() {
    if (!this.isPlaying || !this.ctx || this.fullDurationSec <= 0) return 0;
    const elapsed = Math.max(0, this.ctx.currentTime - this.startedAtCtxTime);
    if (this.loop) {
      const span = Math.max(0.001, this.rangeEndSec - this.rangeStartSec);
      return this.rangeStartSec + ((this.offsetSec - this.rangeStartSec + elapsed) % span);
    }
    return Math.min(this.rangeEndSec, this.offsetSec + elapsed);
  }
}

export class PyxelAudioPlayer {
  constructor() {
    this.ctx = null;
    this.masterGain = null;
    this.bgmGain = null;
    this.sfxGain = null;
    this.bgmSource = null;
    this.activeSfxSource = null;
    this.bgmPlaying = false;
    this.tones = createDefaultTones(true);
  }

  async ensureContext() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AC({ sampleRate: AUDIO_SAMPLE_RATE });
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = 1.0;
      this.masterGain.connect(this.ctx.destination);

      this.bgmGain = this.ctx.createGain();
      this.bgmGain.gain.value = 0.85;
      this.bgmGain.connect(this.masterGain);

      this.sfxGain = this.ctx.createGain();
      this.sfxGain.gain.value = 1.0;
      this.sfxGain.connect(this.masterGain);
    }
    if (this.ctx.state === "suspended") {
      await this.ctx.resume();
    }
    return this.ctx;
  }

  pcmToBuffer(pcm16) {
    const buf = this.ctx.createBuffer(1, pcm16.length, AUDIO_SAMPLE_RATE);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < pcm16.length; i++) {
      ch[i] = pcm16[i] / 32768.0;
    }
    return buf;
  }

  async playMml(mml, gainBoost = 1.8) {
    const ctx = await this.ensureContext();
    if (this.activeSfxSource) {
      try {
        this.activeSfxSource.stop();
      } catch {}
    }
    const pcm16 = renderMmlToPcm16(mml, {
      tones: this.tones,
      gain: DEFAULT_CHANNEL_GAIN * gainBoost,
    });
    const buf = this.pcmToBuffer(pcm16);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.sfxGain);
    // Slightly duck BGM while SFX triggers (like channel 3 resume feel)
    if (this.bgmPlaying && this.bgmGain) {
      const now = ctx.currentTime;
      this.bgmGain.gain.cancelScheduledValues(now);
      this.bgmGain.gain.setValueAtTime(0.5, now);
      this.bgmGain.gain.linearRampToValueAtTime(0.85, now + Math.min(0.8, buf.duration));
    }
    src.start();
    this.activeSfxSource = src;
    return buf.duration;
  }

  async startBgm(channels) {
    const ctx = await this.ensureContext();
    this.stopBgm();
    const durations = channels.map((m) => getMmlDurationSec(m) || 8.0);
    const loopSec = Math.max(...durations);
    const pcm16 = renderBgmChannelsToPcm16(channels, loopSec, { tones: createDefaultTones(false) });
    const buf = this.pcmToBuffer(pcm16);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    src.connect(this.bgmGain);
    src.start();
    this.bgmSource = src;
    this.bgmPlaying = true;
    return loopSec;
  }

  stopBgm() {
    if (this.bgmSource) {
      try {
        this.bgmSource.stop();
      } catch {}
      this.bgmSource = null;
    }
    this.bgmPlaying = false;
  }
}
