// SPDX-License-Identifier: MIT
// Pyxel MIDI to MML — Copyright (c) 2026 haruka_apps
// Standard MIDI File (SMF Format 0 & 1) binary parser and track analyzer.

const GM_FAMILIES = [
  "Acoustic Piano", "Bright Piano", "Electric Grand", "Honky-tonk", "E.Piano 1", "E.Piano 2", "Harpsichord", "Clavi",
  "Celesta", "Glockenspiel", "Music Box", "Vibraphone", "Marimba", "Xylophone", "Tubular Bells", "Dulcimer",
  "Drawbar Organ", "Perc Organ", "Rock Organ", "Church Organ", "Reed Organ", "Accordion", "Harmonica", "Tango Accordion",
  "Nylon Guitar", "Steel Guitar", "Jazz Guitar", "Clean Guitar", "Muted Guitar", "Overdrive Guitar", "Distortion Guitar", "Harmonics",
  "Acoustic Bass", "Finger Bass", "Pick Bass", "Fretless Bass", "Slap Bass 1", "Slap Bass 2", "Synth Bass 1", "Synth Bass 2",
  "Violin", "Viola", "Cello", "Contrabass", "Tremolo Strings", "Pizzicato", "Harp", "Timpani",
  "Strings 1", "Strings 2", "Synth Strings 1", "Synth Strings 2", "Choir Aahs", "Voice Oohs", "Synth Voice", "Orchestra Hit",
  "Trumpet", "Trombone", "Tuba", "Muted Trumpet", "French Horn", "Brass Section", "Synth Brass 1", "Synth Brass 2",
  "Soprano Sax", "Alto Sax", "Tenor Sax", "Baritone Sax", "Oboe", "English Horn", "Bassoon", "Clarinet",
  "Piccolo", "Flute", "Recorder", "Pan Flute", "Blown Bottle", "Shakuhachi", "Whistle", "Ocarina",
  "Square Lead", "Sawtooth Lead", "Calliope Lead", "Chiff Lead", "Charang Lead", "Voice Lead", "Fifths Lead", "Bass + Lead",
  "New Age Pad", "Warm Pad", "Polysynth Pad", "Choir Pad", "Bowed Pad", "Metallic Pad", "Halo Pad", "Sweep Pad",
  "FX Rain", "FX Soundtrack", "FX Crystal", "FX Atmosphere", "FX Brightness", "FX Goblins", "FX Echoes", "FX Sci-Fi",
  "Sitar", "Banjo", "Shamisen", "Koto", "Kalimba", "Bagpipe", "Fiddle", "Shanai",
  "Tinkle Bell", "Agogo", "Steel Drums", "Woodblock", "Taiko Drum", "Melodic Tom", "Synth Drum", "Reverse Cymbal",
  "Guitar Fret", "Breath Noise", "Seashore", "Bird Tweet", "Telephone", "Helicopter", "Applause", "Gunshot",
];

function readU32BE(bytes, off) {
  return ((bytes[off] << 24) | (bytes[off + 1] << 16) | (bytes[off + 2] << 8) | bytes[off + 3]) >>> 0;
}

function readU16BE(bytes, off) {
  return (bytes[off] << 8) | bytes[off + 1];
}

// Track names are often Shift_JIS in Japanese MIDI files and Latin-1 in older ones.
// Try UTF-8 first, then Shift_JIS, then Latin-1 (windows-1252), so names are not garbled.
function decodeText(bytes) {
  for (const enc of ["utf-8", "shift_jis"]) {
    try {
      return new TextDecoder(enc, { fatal: true }).decode(bytes).replace(/\0/g, "").trim();
    } catch {
      // not this encoding
    }
  }
  try {
    return new TextDecoder("windows-1252").decode(bytes).replace(/\0/g, "").trim();
  } catch {
    return "";
  }
}

export function getProgramName(program, isDrum) {
  if (isDrum) return "Drum Kit (Ch10)";
  const p = Math.max(0, Math.min(127, program | 0));
  return GM_FAMILIES[p] || `Program ${p}`;
}

export function parseMidi(input, fileName = "song.mid") {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < 14) {
    throw new Error("MIDI ファイルが短すぎます (14 バイト未満)");
  }
  const hdrTag = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (hdrTag !== "MThd") {
    throw new Error("SMF ヘッダ (MThd) が見つかりません。.mid ファイルか確認してください");
  }
  const hdrLen = readU32BE(bytes, 4);
  if (hdrLen < 6 || 8 + hdrLen > bytes.length) {
    throw new Error("MIDI ヘッダ長が不正です");
  }
  const format = readU16BE(bytes, 8);
  const numTracks = readU16BE(bytes, 10);
  const division = readU16BE(bytes, 12);
  if (division & 0x8000) {
    throw new Error("SMPTE タイムコード形式の MIDI には未対応です (PPQN 形式のみ対応)");
  }
  if (division === 0) {
    throw new Error("分解能 (PPQN) が 0 のため読み込めません");
  }
  const ticksPerQuarter = division;

  let pos = 8 + hdrLen;
  const tempoMap = [{ tick: 0, bpm: 120 }];
  const timeSigMap = [{ tick: 0, num: 4, den: 4 }];
  const buckets = new Map(); // `${trackIdx}:${ch}` -> bucket
  let maxTick = 0;

  const getBucket = (trackIdx, midiCh) => {
    const key = `${trackIdx}:${midiCh}`;
    let b = buckets.get(key);
    if (!b) {
      b = {
        rawTrackIdx: trackIdx,
        midiChannel: midiCh,
        isDrum: midiCh === 9,
        name: "",
        program: 0,
        ccVolume: 100,
        notes: [],
        active: new Map(), // pitch -> stack of active notes
        sustained: [],
        sustainOn: false,
      };
      buckets.set(key, b);
    }
    return b;
  };

  for (let trk = 0; trk < numTracks && pos + 8 <= bytes.length; trk++) {
    const tag = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);
    const trkLen = readU32BE(bytes, pos + 4);
    pos += 8;
    if (tag !== "MTrk") {
      pos = Math.min(bytes.length, pos + trkLen);
      continue;
    }
    const end = Math.min(bytes.length, pos + trkLen);
    let tick = 0;
    let runningStatus = 0;
    let trackTitle = "";

    const readVlq = () => {
      let val = 0;
      for (let i = 0; i < 4 && pos < end; i++) {
        const b = bytes[pos++];
        val = (val << 7) | (b & 0x7f);
        if ((b & 0x80) === 0) break;
      }
      return val >>> 0;
    };

    const closeNote = (b, pitch, atTick) => {
      const list = b.active.get(pitch);
      if (!list || list.length === 0) return;
      const n = list.shift();
      n.endTick = Math.max(n.startTick + 1, atTick);
      b.notes.push(n);
    };

    while (pos < end) {
      const delta = readVlq();
      tick += delta;
      if (tick > maxTick) maxTick = tick;
      if (pos >= end) break;

      let status = bytes[pos];
      if (status < 0x80) {
        if (!runningStatus) break;
        status = runningStatus;
      } else {
        pos += 1;
        if (status < 0xf0) runningStatus = status;
      }

      if (status === 0xff) {
        if (pos >= end) break;
        const metaType = bytes[pos++];
        const len = readVlq();
        const metaEnd = Math.min(end, pos + len);
        if (metaType === 0x03 && !trackTitle) {
          trackTitle = decodeText(bytes.subarray(pos, metaEnd));
        } else if (metaType === 0x51 && metaEnd - pos >= 3) {
          const usPerBeat = (bytes[pos] << 16) | (bytes[pos + 1] << 8) | bytes[pos + 2];
          if (usPerBeat > 0) {
            const bpm = Math.max(20, Math.min(360, Math.round(60_000_000 / usPerBeat)));
            if (tempoMap.length && tempoMap[tempoMap.length - 1].tick === tick) {
              tempoMap[tempoMap.length - 1].bpm = bpm;
            } else {
              tempoMap.push({ tick, bpm });
            }
          }
        } else if (metaType === 0x58 && metaEnd - pos >= 2) {
          const num = Math.max(1, bytes[pos]);
          const den = 1 << Math.min(6, bytes[pos + 1]);
          if (timeSigMap.length && timeSigMap[timeSigMap.length - 1].tick === tick) {
            timeSigMap[timeSigMap.length - 1] = { tick, num, den };
          } else {
            timeSigMap.push({ tick, num, den });
          }
        } else if (metaType === 0x2f) {
          pos = end;
          break;
        }
        pos = metaEnd;
      } else if (status === 0xf0 || status === 0xf7) {
        const len = readVlq();
        pos = Math.min(end, pos + len);
      } else if (status === 0xf1 || status === 0xf3) {
        pos = Math.min(end, pos + 1);
      } else if (status === 0xf2) {
        pos = Math.min(end, pos + 2);
      } else if (status >= 0xf4 && status <= 0xfe) {
        // System Real-Time / Tune Request (0 data bytes)
      } else {
        const hi = status & 0xf0;
        const ch = status & 0x0f;
        const d1 = pos < end ? bytes[pos++] : 0;
        if (hi === 0xc0) {
          const b = getBucket(trk, ch);
          b.program = d1 & 0x7f;
        } else if (hi === 0xd0) {
          // channel pressure (1 data byte already consumed)
        } else {
          const d2 = pos < end ? bytes[pos++] : 0;
          const b = getBucket(trk, ch);
          if (trackTitle && !b.name) b.name = trackTitle;
          if (hi === 0x90 && d2 > 0) {
            let list = b.active.get(d1);
            if (!list) {
              list = [];
              b.active.set(d1, list);
            }
            list.push({ startTick: tick, endTick: tick + Math.max(1, Math.round(ticksPerQuarter / 2)), pitch: d1, velocity: d2 });
          } else if (hi === 0x80 || (hi === 0x90 && d2 === 0)) {
            if (b.sustainOn) {
              b.sustained.push(d1);
            } else {
              closeNote(b, d1, tick);
            }
          } else if (hi === 0xb0) {
            if (d1 === 7) b.ccVolume = d2;
            if (d1 === 64) {
              if (d2 >= 64) {
                b.sustainOn = true;
              } else {
                b.sustainOn = false;
                while (b.sustained.length > 0) {
                  closeNote(b, b.sustained.shift(), tick);
                }
              }
            }
          }
        }
      }
    }

    // Flush unclosed notes at track end
    for (const b of buckets.values()) {
      if (b.rawTrackIdx !== trk) continue;
      if (trackTitle && !b.name && b.notes.length > 0) b.name = trackTitle;
      for (const list of b.active.values()) {
        for (const n of list) {
          n.endTick = Math.max(n.startTick + 1, Math.min(tick || maxTick, n.startTick + ticksPerQuarter * 2));
          b.notes.push(n);
        }
      }
      b.active.clear();
      b.sustained = [];
    }
    pos = end;
  }

  tempoMap.sort((a, b) => a.tick - b.tick);
  timeSigMap.sort((a, b) => a.tick - b.tick);

  const tracks = [];
  let idx = 0;
  for (const b of buckets.values()) {
    if (b.notes.length === 0) continue;
    b.notes.sort((a, c) => a.startTick - c.startTick || a.pitch - c.pitch);

    // Compute max simultaneous polyphony & pitch stats
    const pts = [];
    let sumPitch = 0;
    let minPitch = 127;
    let maxPitch = 0;
    for (const n of b.notes) {
      if (n.endTick > maxTick) maxTick = n.endTick;
      pts.push([n.startTick, 1], [n.endTick, -1]);
      sumPitch += n.pitch;
      minPitch = Math.min(minPitch, n.pitch);
      maxPitch = Math.max(maxPitch, n.pitch);
    }
    pts.sort((a, c) => a[0] - c[0] || a[1] - c[1]);
    let cur = 0;
    let maxPoly = 1;
    for (const [, d] of pts) {
      cur += d;
      if (cur > maxPoly) maxPoly = cur;
    }

    const avgPitch = sumPitch / b.notes.length;
    const progName = getProgramName(b.program, b.isDrum);
    const label = b.name || `${progName}${format === 0 ? ` (Ch${b.midiChannel + 1})` : ""}`;

    tracks.push({
      id: `trk_${idx++}`,
      rawTrackIdx: b.rawTrackIdx,
      midiChannel: b.midiChannel,
      isDrum: b.isDrum,
      program: b.program,
      programName: progName,
      name: label,
      ccVolume: b.ccVolume,
      notes: b.notes,
      noteCount: b.notes.length,
      maxPolyphony: maxPoly,
      avgPitch: Number(avgPitch.toFixed(1)),
      minPitch,
      maxPitch,
    });
  }

  if (tracks.length === 0) {
    throw new Error("音符データ (Note On) が 1 つも含まれていません");
  }

  const ts = timeSigMap[0] || { num: 4, den: 4 };
  const barTicks = Math.max(1, Math.round(ticksPerQuarter * 4 * (ts.num / ts.den)));
  const totalBars = Math.max(1, Math.ceil(maxTick / barTicks));

  return {
    name: String(fileName || "song.mid").replace(/\.mid$/i, ""),
    format,
    ticksPerQuarter,
    barTicks,
    totalTicks: maxTick,
    totalBars,
    tempoMap,
    timeSigMap,
    tracks,
  };
}

export function recommendPyxelTrackConfig(track, channelBudget = 48) {
  if (track.isDrum) {
    return {
      trackId: track.id,
      enabled: true,
      tone: 3,
      envPreset: "drum",
      polyMode: "top",
      maxVoices: 1,
      octaveShift: 0,
      volume: 100,
      muted: false,
      solo: false,
    };
  }
  const p = track.program;
  const isBass = (p >= 32 && p <= 39) || track.avgPitch < 48;
  const isPluck = p >= 24 && p <= 31 || p === 46 || (p >= 8 && p <= 15);
  const isPiano = p >= 0 && p <= 7;
  const isPad = p >= 48 && p <= 55 || (p >= 88 && p <= 95);
  const isBrassOrLead = (p >= 56 && p <= 87);

  let tone = 1; // Square
  let envPreset = "lead";
  if (isBass) {
    tone = 0; // Triangle
    envPreset = "bass";
  } else if (isPluck || isPiano) {
    tone = track.maxPolyphony >= 3 ? 2 : 1; // Pulse / Square
    envPreset = "piano";
  } else if (isPad) {
    tone = 2; // Pulse 25%
    envPreset = "pad";
  } else if (isBrassOrLead) {
    tone = track.avgPitch >= 66 ? 1 : 2;
    envPreset = "lead";
  }

  const polyMode = track.maxPolyphony >= 2 ? (channelBudget >= 8 ? "split" : "arp") : "top";
  const maxSplitCap = channelBudget >= 16 ? 4 : 3;
  const maxVoices = polyMode === "split" ? Math.min(maxSplitCap, track.maxPolyphony) : 1;

  return {
    trackId: track.id,
    enabled: true,
    tone,
    envPreset,
    polyMode,
    maxVoices,
    octaveShift: 0,
    volume: isBass ? 114 : isPad ? 76 : 96,
    autoTone: tone,
    autoEnvPreset: envPreset,
    muted: false,
    solo: false,
  };
}
