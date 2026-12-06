#!/usr/bin/env node
// Converts .s3m / .mid / Pyxel .py / raw MML into compact C header songs_data.h
// for M5Stack Cardputer-Adv (Pyxel 3.0.5 MML Synth).
// MIT License — Copyright (c) 2026 haruka_apps

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");
// Parts of Pyxel MIDI to MML (same author, MIT), copied unchanged into vendor/.
const PYXEL_MML_SRC = path.join(ROOT, "vendor", "pyxel-midi-to-mml");

const { parseS3m, isS3mBytes } = await import(pathToFileURL(path.join(PYXEL_MML_SRC, "s3m_parser.js")).href);
const { parseMidi, recommendPyxelTrackConfig } = await import(
  pathToFileURL(path.join(PYXEL_MML_SRC, "midi_parser.js")).href
);
const { convertMidiToMml } = await import(pathToFileURL(path.join(PYXEL_MML_SRC, "mml_converter.js")).href);
const {
  createDefaultTones,
  parseMml,
  getCommandsDurationSec,
  AUDIO_SAMPLE_RATE,
  DEFAULT_CHANNEL_GAIN,
} = await import(pathToFileURL(path.join(PYXEL_MML_SRC, "pyxel_audio_engine.js")).href);

export const MAX_VOICES = 24;
export const MAX_FLASH_DATA_BYTES = 640 * 1024;
export const DEFAULT_OUT_HEADER = path.join(ROOT, "cardputer_mml_player", "songs_data.h");

export const DEFAULT_DEMO_SONGS = [
  {
    id: "demo_neon_drift",
    title: "NEON DRIFT",
    gain: 0.24,
    tones: createDefaultTones(true),
    channels: [
      {
        label: "LEAD",
        mml: "T148 @1 Q86 V96 O5 L8 [E.E.G A4G4 E4D4 C4D4 E.G.B >C4<B4 A4G4 E2]2",
      },
      {
        label: "ARP",
        mml: "T148 @2 Q75 V76 O4 L16 [EGB>E<]4 [DFA>D<]4 [CEG>C<]4 [DFA>D<]4 [EGB>E<]4 [DFA>D<]4 [CEG>C<]4 <[BDF#>B<]4>",
      },
      {
        label: "BASS",
        mml: "T148 @0 Q92 V108 O2 L8 [E8R8 E8E8 G8R8 A8R8 C8R8 D8R8 E8B8 G8E8]4",
      },
      {
        label: "DRUMS",
        mml: "T148 @3 Q65 V88 O4 L8 @ENV1{127,4,0} @ENV1 [C8R8 C8C8 G8R8 C8R8 C8R8 C8C8 >C16C16R8< C8R8]4",
      },
    ],
  },
  {
    id: "demo_skyline",
    title: "SKYLINE PULSE",
    gain: 0.21,
    tones: createDefaultTones(true),
    channels: [
      {
        label: "MELODY",
        mml: "T132 @1 Q88 V94 O5 L8 @VIB1{8,14,20} @VIB1 [C4E4G4 >C4 <B4G4E4D4 C4E4G4A4 G2.R4]2",
      },
      {
        label: "HARMONY",
        mml: "T132 @2 Q80 V72 O4 L8 [E4G4>C4E4 D4<B4G4F4 E4G4>C4D4< B2.R4]2",
      },
      {
        label: "PAD",
        mml: "T132 @4 Q96 V64 O4 L1 [C1 G1 A-1 G1]2",
      },
      {
        label: "BASS",
        mml: "T132 @0 Q90 V110 O2 L8 [C4C8C8 <G4G8G8 A4A8A8 G4G8G8>]4",
      },
      {
        label: "PLUCK",
        mml: "T132 @5 Q60 V68 O5 L16 @ENV2{110,8,0} @ENV2 [[CEG>C<]4 <[GB>DG<]4 [A>CEA<]4 [GB>DG<]4>]2",
      },
      {
        label: "PERC",
        mml: "T132 @3 Q60 V80 O4 L16 @ENV3{120,3,0} @ENV3 [C8R8 >G8R8< C8C8 >G8R8<]8",
      },
    ],
  },
];

function sanitizeTitle(raw, fallback = "PYXEL SONG") {
  const cleaned = String(raw || fallback)
    .replace(/\.[^.]+$/, "")
    .replace(/[^\x20-\x7e]/g, " ")
    .replace(/["\\]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 18);
  return cleaned || fallback;
}

function parsePyxelPythonSong(text, fileName) {
  const tones = createDefaultTones(true);
  const byId = new Map(tones.map((t) => [t.id, { ...t }]));

  const ensureTone = (id) => {
    if (!byId.has(id)) {
      byId.set(id, { id, name: `Custom ${id}`, mode: 0, sample_bits: 4, wavetable: [0], gain: 0.5, custom: true });
    }
    return byId.get(id);
  };

  for (const line of String(text || "").split(/\r?\n/)) {
    let m;
    if ((m = line.match(/_t(\d+)\.mode\s*=\s*(\d+)/))) {
      ensureTone(Number(m[1])).mode = Number(m[2]);
    } else if ((m = line.match(/_t(\d+)\.sample_bits\s*=\s*(\d+)/))) {
      ensureTone(Number(m[1])).sample_bits = Number(m[2]);
    } else if ((m = line.match(/_t(\d+)\.gain\s*=\s*([0-9.+-]+)/))) {
      ensureTone(Number(m[1])).gain = Number(m[2]);
    } else if ((m = line.match(/_t(\d+)\.wavetable\[:\]\s*=\s*list\(base64\.b64decode\("([^"]+)"\)\)/))) {
      ensureTone(Number(m[1])).wavetable = Array.from(Buffer.from(m[2], "base64"));
    } else if ((m = line.match(/_t(\d+)\.wavetable\[:\]\s*=\s*\[([^\]]*)\]/))) {
      const nums = m[2]
        .split(",")
        .map((x) => Number(x.trim()))
        .filter((x) => Number.isFinite(x));
      ensureTone(Number(m[1])).wavetable = nums;
    }
  }

  let gain = 0.2;
  const gm = text.match(/_gain\s*=\s*([0-9.+-]+)/);
  if (gm && Number.isFinite(Number(gm[1]))) gain = Math.max(0.05, Math.min(0.6, Number(gm[1])));

  const chMap = new Map();
  const mmlRe = /pyxel\.sounds\[(\d+)\]\.mml\("((?:[^"\\]|\\.)*)"\)(?:\s*#\s*CH\d+:\s*(.*))?/g;
  let mm;
  while ((mm = mmlRe.exec(text)) !== null) {
    const idx = Number(mm[1]);
    const unescaped = mm[2].replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    const label = sanitizeTitle(mm[3] || `CH${idx + 1}`, `CH${idx + 1}`).slice(0, 10);
    chMap.set(idx, { idx, label, mml: unescaped });
  }
  const channels = [...chMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .slice(0, MAX_VOICES)
    .map(([, c]) => ({ label: c.label, mml: c.mml }));

  if (channels.length === 0) {
    throw new Error("Python ファイル内に pyxel.sounds[i].mml(...) が見つかりませんでした。");
  }

  const maxToneId = Math.max(6, ...byId.keys());
  const toneArr = [];
  for (let i = 0; i <= maxToneId; i++) {
    toneArr.push(byId.get(i) || { id: i, mode: 0, sample_bits: 4, wavetable: [0], gain: 0.5 });
  }
  return {
    id: `song_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    title: sanitizeTitle(fileName, "PYXEL PY SONG"),
    gain,
    tones: toneArr,
    channels,
  };
}

function parseRawMmlSong(text, fileName) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#") && !l.startsWith("//") && !l.startsWith(";"));
  if (lines.length === 0) {
    throw new Error("有効な MML 行が見つかりませんでした。");
  }
  const channels = lines.slice(0, MAX_VOICES).map((mml, idx) => {
    parseMml(mml); // Validate early
    return { label: `CH${idx + 1}`, mml };
  });
  return {
    id: `song_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    title: sanitizeTitle(fileName, "MML SONG"),
    gain: Math.max(0.14, Number((0.25 * Math.sqrt(4 / Math.max(4, channels.length))).toFixed(3))),
    tones: createDefaultTones(true),
    channels,
  };
}

export function convertInputToSong({
  fileName = "song",
  bytes = null,
  text = null,
  s3mMode = "fullmml",
  channelBudget = 16,
  quantizeGrid = 12,
  autoVolumeBalance = true,
}) {
  const lower = String(fileName || "").toLowerCase();
  const budget = Math.max(4, Math.min(MAX_VOICES, Number(channelBudget) || 16));

  if (bytes && (lower.endsWith(".s3m") || isS3mBytes(bytes))) {
    const parsed = parseS3m(bytes, fileName);
    const trackConfigs = parsed.tracks.map((t) => recommendPyxelTrackConfig(t, budget));
    const converted = convertMidiToMml(parsed, trackConfigs, {
      channelBudget: budget,
      quantizeGrid,
      startBar: 1,
      endBar: parsed.totalBars,
      tempoScale: 1.0,
      gate: 88,
      useVelocity: false,
      autoVolumeBalance,
      s3mWavetableMode: s3mMode !== "chiptune",
      s3mFullMmlSampleMode: s3mMode === "fullmml",
      s3mSampleRateMode: "auto",
    });
    return {
      id: `song_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      title: sanitizeTitle(parsed.name || fileName, "S3M SONG"),
      gain: Number(converted.recommendedGain || 0.2),
      tones: converted.tones || createDefaultTones(true),
      channels: (converted.channels || []).slice(0, MAX_VOICES).map((ch, idx) => ({
        label: sanitizeTitle(ch.label || `CH${idx + 1}`, `CH${idx + 1}`).slice(0, 10),
        mml: ch.mml,
      })),
    };
  }

  if (bytes && (lower.endsWith(".mid") || lower.endsWith(".midi") || (bytes[0] === 0x4d && bytes[1] === 0x54 && bytes[2] === 0x68 && bytes[3] === 0x64))) {
    const parsed = parseMidi(bytes, fileName);
    const trackConfigs = parsed.tracks.map((t) => recommendPyxelTrackConfig(t, budget));
    const converted = convertMidiToMml(parsed, trackConfigs, {
      channelBudget: budget,
      quantizeGrid,
      startBar: 1,
      endBar: parsed.totalBars,
      tempoScale: 1.0,
      gate: 88,
      useVelocity: true,
      autoVolumeBalance,
    });
    return {
      id: `song_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      title: sanitizeTitle(parsed.name || fileName, "MIDI SONG"),
      gain: Number(converted.recommendedGain || 0.2),
      tones: converted.tones || createDefaultTones(true),
      channels: (converted.channels || []).slice(0, MAX_VOICES).map((ch, idx) => ({
        label: sanitizeTitle(ch.label || `CH${idx + 1}`, `CH${idx + 1}`).slice(0, 10),
        mml: ch.mml,
      })),
    };
  }

  const strText = text ?? (bytes ? Buffer.from(bytes).toString("utf8") : "");
  if (lower.endsWith(".py") || /pyxel\.sounds\[\d+\]\.mml\(/.test(strText)) {
    return parsePyxelPythonSong(strText, fileName);
  }
  return parseRawMmlSong(strText, fileName);
}

// Command opcodes matching cardputer_mml_player.ino
const OP = {
  Tempo: 1,
  Quantize: 2,
  Tone: 3,
  Volume: 4,
  Transpose: 5,
  Detune: 6,
  Envelope: 7,
  EnvelopeSet: 8,
  Vibrato: 9,
  VibratoSet: 10,
  Glide: 11,
  GlideSet: 12,
  Note: 13,
  Rest: 14,
  RepeatStart: 15,
  RepeatEnd: 16,
};

// Store any 16-bit pattern in the int16_t / uint16_t fields of songs_data.h.
// The player reads them back with casts, so a tempo like T60 (37287 clocks per tick)
// or an automatic glide (-1) must not be written as an out-of-range number.
function asI16(v) {
  const u = v & 0xffff;
  return u >= 0x8000 ? u - 0x10000 : u;
}
function asU16(v) {
  return v & 0xffff;
}

function clampI16(v) {
  return Math.max(-32768, Math.min(32767, Math.round(v)));
}

function quantizeToneI8(tone) {
  if (!tone || tone.mode !== 0 || !tone.wavetable || tone.wavetable.length === 0) return [];
  const bits = Math.max(1, Math.min(16, tone.sample_bits || 4));
  const maxSample = (1 << bits) - 1;
  const out = new Int8Array(tone.wavetable.length);
  for (let i = 0; i < tone.wavetable.length; i++) {
    const raw = Math.min(Math.max(0, tone.wavetable[i] | 0), maxSample);
    const norm = (raw / maxSample) * 2.0 - 1.0;
    const v = Math.round(norm * 127);
    out[i] = Math.max(-127, Math.min(127, v));
  }
  return Array.from(out);
}

export function summarizeSong(song) {
  let maxDur = 0;
  for (const ch of song.channels || []) {
    const cmds = parseMml(ch.mml);
    const d = getCommandsDurationSec(cmds) || 0;
    if (d > maxDur) maxDur = d;
  }
  return {
    id: song.id,
    title: song.title,
    numCh: (song.channels || []).length,
    durationSec: Number(maxDur.toFixed(2)),
    tonesCount: (song.tones || []).length,
    gain: song.gain ?? DEFAULT_CHANNEL_GAIN,
  };
}

export function bakeSongsHeader(songs, outPath = DEFAULT_OUT_HEADER) {
  if (!Array.isArray(songs) || songs.length === 0) {
    throw new Error("曲リストが空です。");
  }

  const allWf = [];
  const allTones = [];
  const allEnvSegs = [];
  const allCmds = [];
  const allChannels = [];
  const songMeta = [];

  for (const song of songs) {
    const tonePoolStart = allTones.length;
    const tonesList = song.tones && song.tones.length > 0 ? song.tones : createDefaultTones(true);

    // Collect only tone IDs referenced in this song to keep Flash small
    const parsedChannels = (song.channels || []).slice(0, MAX_VOICES).map((ch) => {
      const cmds = parseMml(ch.mml);
      const dur = getCommandsDurationSec(cmds) || 0;
      return { label: sanitizeTitle(ch.label || "CH", "CH").slice(0, 8), cmds, dur };
    });

    const usedToneIds = new Set([0, 1, 2, 3]);
    for (const pc of parsedChannels) {
      for (const c of pc.cmds) {
        if (c.type === "Tone") usedToneIds.add(c.tone);
      }
    }
    const localToGlobalTone = new Map();
    for (let tid = 0; tid < tonesList.length; tid++) {
      if (!usedToneIds.has(tid)) continue;
      const t = tonesList[tid] || tonesList[0];
      const wfOff = allWf.length;
      const wfBytes = quantizeToneI8(t);
      for (const b of wfBytes) allWf.push(b);
      localToGlobalTone.set(tid, allTones.length - tonePoolStart);
      allTones.push({
        wfOff,
        wfLen: wfBytes.length,
        mode: t.mode | 0,
        gainFixed: clampI16((t.gain ?? 1.0) * 16384),
      });
    }

    const chStart = allChannels.length;
    let songDur = 0;
    for (const pc of parsedChannels) {
      if (pc.dur > songDur) songDur = pc.dur;
      const cmdStart = allCmds.length;
      for (const c of pc.cmds) {
        switch (c.type) {
          case "Tempo":
            allCmds.push([OP.Tempo, 0, c.clocksPerTick & 0xffff, (c.clocksPerTick >>> 16) & 0xffff, 0]);
            break;
          case "Quantize":
            allCmds.push([OP.Quantize, 0, clampI16(c.gateRatio * 1000), 0, 0]);
            break;
          case "Tone": {
            const mapped = localToGlobalTone.get(c.tone) ?? 0;
            allCmds.push([OP.Tone, 0, mapped, 0, 0]);
            break;
          }
          case "Volume":
            allCmds.push([OP.Volume, 0, clampI16(c.level * 16384), 0, 0]);
            break;
          case "Transpose":
            allCmds.push([OP.Transpose, 0, clampI16(c.semitoneOffset), 0, 0]);
            break;
          case "Detune":
            allCmds.push([OP.Detune, 0, clampI16(c.semitoneOffset * 100), 0, 0]);
            break;
          case "Envelope":
            allCmds.push([OP.Envelope, c.slot & 255, 0, 0, 0]);
            break;
          case "EnvelopeSet": {
            const segStart = allEnvSegs.length;
            if (segStart > 0xffff) throw new Error("Too many @ENV segments (max 65535)");
            for (const [durTicks, lvl] of c.segments || []) {
              allEnvSegs.push([Math.min(0x7fffffff, Math.max(0, Math.round(durTicks))), clampI16(lvl * 16384)]);
            }
            allCmds.push([
              OP.EnvelopeSet,
              c.slot & 255,
              clampI16(c.initialLevel * 16384),
              segStart & 0xffff,
              c.segments.length,
            ]);
            break;
          }
          case "Vibrato":
            allCmds.push([OP.Vibrato, c.slot & 255, 0, 0, 0]);
            break;
          case "VibratoSet":
            allCmds.push([
              OP.VibratoSet,
              c.slot & 255,
              clampI16(c.delayTicks),
              clampI16(c.periodTicks),
              clampI16(c.semitoneDepth * 100),
            ]);
            break;
          case "Glide":
            allCmds.push([OP.Glide, c.slot & 255, 0, 0, 0]);
            break;
          case "GlideSet":
            allCmds.push([
              OP.GlideSet,
              c.slot & 255,
              c.semitoneOffset === null ? 32767 : clampI16(c.semitoneOffset * 100),
              c.durationTicks === null ? -1 : clampI16(c.durationTicks),
              0,
            ]);
            break;
          case "Note": {
            const dur = Math.max(0, Math.round(c.durationTicks));
            allCmds.push([OP.Note, 0, clampI16(c.midiNote), dur & 0xffff, (dur >>> 16) & 0xffff]);
            break;
          }
          case "Rest": {
            const dur = Math.max(0, Math.round(c.durationTicks));
            allCmds.push([OP.Rest, 0, 0, dur & 0xffff, (dur >>> 16) & 0xffff]);
            break;
          }
          case "RepeatStart":
            allCmds.push([OP.RepeatStart, 0, 0, 0, 0]);
            break;
          case "RepeatEnd":
            allCmds.push([OP.RepeatEnd, 0, Math.min(32767, c.playCount | 0), 0, 0]);
            break;
        }
      }
      allChannels.push({
        label: pc.label,
        cmdStart,
        cmdCount: allCmds.length - cmdStart,
      });
    }

    songMeta.push({
      title: sanitizeTitle(song.title, "SONG"),
      gainFixed: clampI16((song.gain ?? 0.2) * 16384),
      toneOffset: tonePoolStart,
      toneCount: allTones.length - tonePoolStart,
      chStart,
      chCount: allChannels.length - chStart,
      durMs: Math.round(songDur * 1000),
    });
  }

  const totalBinaryBytes =
    allWf.length +
    allTones.length * 12 +
    allEnvSegs.length * 6 +
    allCmds.length * 8 +
    allChannels.length * 20 +
    songMeta.length * 40;
  if (totalBinaryBytes > MAX_FLASH_DATA_BYTES) {
    throw new Error(`データ容量 (${totalBinaryBytes} B) が上限 (${MAX_FLASH_DATA_BYTES} B) を超えました。曲数を減らすか ch 数を下げてください。`);
  }

  const out = [];
  out.push("// Auto-generated by scripts/bake_mml_songs.mjs — DO NOT EDIT BY HAND");
  out.push("// Copyright (c) 2026 haruka_apps (MIT License)");
  out.push("// Includes Pyxel 3.0.5 compatible audio synthesis structures (MIT License, Copyright (c) 2018-2026 Takashi Kitao).");
  out.push("#pragma once");
  out.push("#include <stdint.h>\n");
  out.push(`static constexpr int NUM_SONGS = ${songMeta.length};`);
  out.push(`static constexpr int NUM_TONES = ${allTones.length};`);
  out.push(`static constexpr int NUM_ENV_SEGS = ${Math.max(1, allEnvSegs.length)};`);
  out.push(`static constexpr int NUM_CMDS = ${Math.max(1, allCmds.length)};`);
  out.push(`static constexpr int NUM_CHANNELS = ${Math.max(1, allChannels.length)};`);
  out.push(`static constexpr uint32_t SONGS_FLASH_BYTES = ${totalBinaryBytes}u;\n`);

  out.push("struct PyToneDef { uint32_t wfOff; uint32_t wfLen; uint8_t mode; int16_t gainFixed; };");
  out.push("struct PyEnvSeg { int32_t durTicks; int16_t targetFixed; };");
  out.push("struct PyMmlCmd { uint8_t op; uint8_t d; int16_t a; uint16_t b; int16_t c; };");
  out.push("struct PyChannelDef { char label[10]; uint32_t cmdStart; uint32_t cmdCount; };");
  out.push("struct PySongDef { char title[20]; int16_t gainFixed; uint16_t toneOffset; uint16_t toneCount; uint16_t chStart; uint16_t chCount; uint32_t durMs; };\n");

  out.push(`static const int8_t WAVE_POOL[${Math.max(1, allWf.length)}] = {`);
  out.push(allWf.length ? allWf.join(",") : "0");
  out.push("};\n");

  out.push("static const PyToneDef TONE_POOL[NUM_TONES] = {");
  out.push(allTones.map((t) => `{${t.wfOff}u,${t.wfLen}u,${t.mode},${t.gainFixed}}`).join(",\n"));
  out.push("};\n");

  out.push("static const PyEnvSeg ENV_SEG_POOL[NUM_ENV_SEGS] = {");
  out.push(allEnvSegs.length ? allEnvSegs.map(([d, v]) => `{${d},${v}}`).join(",") : "{0,16384}");
  out.push("};\n");

  out.push("static const PyMmlCmd CMD_POOL[NUM_CMDS] = {");
  out.push(allCmds.length ? allCmds.map(([op, d, a, b, c]) => `{${op},${d},${asI16(a)},${asU16(b)}u,${asI16(c)}}`).join(",") : "{14,0,0,48u,0}");
  out.push("};\n");

  out.push("static const PyChannelDef CHANNEL_POOL[NUM_CHANNELS] = {");
  out.push(allChannels.map((ch) => `{"${ch.label}",${ch.cmdStart}u,${ch.cmdCount}u}`).join(",\n"));
  out.push("};\n");

  out.push("static const PySongDef SONG_LIST[NUM_SONGS] = {");
  out.push(
    songMeta
      .map((s) => `{"${s.title}",${s.gainFixed},${s.toneOffset},${s.toneCount},${s.chStart},${s.chCount},${s.durMs}u}`)
      .join(",\n")
  );
  out.push("};\n");

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, out.join("\n"), "utf8");
  return { outPath, totalBinaryBytes, songs: songMeta };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const res = bakeSongsHeader(DEFAULT_DEMO_SONGS);
  console.log("BAKED_MML_SONGS_OK", JSON.stringify({ totalBinaryBytes: res.totalBinaryBytes, count: res.songs.length }));
}
