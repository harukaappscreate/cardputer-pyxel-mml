// Pyxel 3.0.5 Compatible Dual-Core MML & S3M Synth Player for M5Stack Cardputer-Adv
// Core 0: Real-time 22,050 Hz 24-voice Blip/Wavetable/LFSR Synth -> ES8311 Triple-Buffer Audio
// Core 1: ~30fps Tracker VU Meters, Oscilloscope, Channel Mutes & Playlist UI
// MIT License — Copyright (c) 2026 haruka_apps
// Includes Pyxel 3.0.5 audio engine design (MIT License, Copyright (c) 2018-2026 Takashi Kitao).

#include <M5Cardputer.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include "songs_data.h"

static constexpr int LCD_W = 240;
static constexpr int LCD_H = 135;
static constexpr uint32_t AUDIO_CLOCK_RATE = 1789773u;
static constexpr uint32_t SAMPLE_RATE = 22050u;
static constexpr int32_t NOTE_INTERP_CLOCKS = (int32_t)(AUDIO_CLOCK_RATE / 1250u); // 1431
static constexpr int32_t CONTROL_INTERVAL_CLOCKS = (int32_t)(AUDIO_CLOCK_RATE / 60u);
static constexpr int MAX_PLAY_VOICES = 24;
static constexpr int PCM_CHUNK = 1024;
static constexpr int MAX_SLOTS = 16;
static constexpr int SHORT_WF_MAX = 64;

// MML Command opcodes matching bake_mml_songs.mjs
enum MmlOp : uint8_t {
  OP_TEMPO = 1,
  OP_QUANTIZE = 2,
  OP_TONE = 3,
  OP_VOLUME = 4,
  OP_TRANSPOSE = 5,
  OP_DETUNE = 6,
  OP_ENV = 7,
  OP_ENV_SET = 8,
  OP_VIB = 9,
  OP_VIB_SET = 10,
  OP_GLI = 11,
  OP_GLI_SET = 12,
  OP_NOTE = 13,
  OP_REST = 14,
  OP_RPT_START = 15,
  OP_RPT_END = 16,
};

struct SlotEnv { bool defined; int16_t initFixed; uint16_t segStart; int16_t segCount; };
struct SlotVib { bool defined; int16_t delayTicks; int16_t periodTicks; int16_t depthCents; };
struct SlotGli { bool defined; bool autoOffset; bool autoDur; int16_t offsetCents; int16_t durTicks; };
struct RptPoint { uint32_t idx; uint16_t count; uint64_t startClock; };

struct PyVoice {
  bool active;
  bool playing;
  bool muted;
  uint32_t cmdStart;
  uint32_t cmdCount;
  uint32_t cmdIdx;
  uint16_t toneOffset;
  uint16_t toneCount;

  // Oscillator
  uint32_t wfOff;
  uint32_t wfLen;
  uint32_t wfIdx;
  uint16_t lfsr;
  uint8_t tapBit;
  int32_t oscSample; // -32767..+32767
  bool useLocalWf;
  int8_t localWf[SHORT_WF_MAX];

  // MML state
  uint32_t clocksPerTick;
  float invClocksPerTick;
  int32_t gatePermille;
  int32_t volFixed;     // 0..16384
  int32_t songGainFixed;
  int16_t transpose;
  float detuneSemis;
  float lastMidiNote;
  bool hasLastMidi;
  int32_t toneGainFixed;
  int32_t velBaseFixed;
  int32_t velCacheFixed;

  // Envelopes & LFOs (up to 16 slots each per voice)
  SlotEnv envSlots[MAX_SLOTS];
  SlotVib vibSlots[MAX_SLOTS];
  SlotGli gliSlots[MAX_SLOTS];
  bool envEnabled;
  int16_t envInitFixed;
  uint16_t envSegStart;
  int16_t envSegCount;
  int16_t envSegIdx;
  float envSegStartTick;
  int32_t envCurLvl;
  bool vibEnabled;
  int16_t vibDelay, vibPeriod, vibDepthCents;
  bool gliEnabled;
  bool gliAutoOffset;
  bool gliAutoDur;
  float gliOffsetSemis;
  int16_t gliDurTicks;
  bool gliPendingAuto;
  int16_t gliPendingDur;
  float vibPitchMul, gliPitchMul;

  // Note playback clocks
  uint64_t soundElapsedClocks;
  int64_t noteDurClocks;
  int32_t remNoteClocks;
  int32_t elapsedNoteClocks;
  float playbackTicks;
  int32_t nextModTickClock;
  int32_t nextGainUpdateClock;
  int32_t sampleClocks;
  int32_t sampleRemClocks;
  int32_t ctrlElapsedClocks;
  float baseFreq;
  int32_t lastGain;
  int32_t interpStartGain;
  int32_t interpEndGain;
  bool hasInterpStart, hasInterpEnd;
  int16_t currentMidiNote;

  RptPoint rpts[6];
  uint8_t rptDepth;
};

static PyVoice voices[MAX_PLAY_VOICES];
static int16_t pcmBuf[3][PCM_CHUNK];
static uint8_t pcmBufIdx = 0;
static float MIDI_FREQ_LUT[128] = {};

// Shared state between Core 0 (Audio) and Core 1 (UI)
static volatile int curSong = 0;
static volatile int reqSong = 0;
static volatile bool reqReload = true;
static volatile bool isPlaying = true;
static volatile bool loopEnabled = true;
static volatile bool chMute[MAX_PLAY_VOICES];
static volatile uint8_t chLevel[MAX_PLAY_VOICES];
static volatile int16_t chNote[MAX_PLAY_VOICES];
static volatile int16_t scopeSnap[120];
static volatile uint32_t elapsedSamples = 0;
static volatile uint8_t audioCpuPct = 0;
static volatile uint32_t underrunCount = 0;

static M5Canvas canvas(&M5Cardputer.Display);
static uint8_t speakerVol = 136;
static int32_t batLevel = -1;
static uint32_t lastBatMs = 0;
static bool fullScope = false;

static void initMidiFreqLut() {
  for (int i = 0; i < 128; i++) {
    MIDI_FREQ_LUT[i] = 440.0f * powf(2.0f, ((float)i - 69.0f) / 12.0f);
  }
}

static int32_t clampFixed(int32_t v) { return v < 0 ? 0 : (v > 32768 ? 32768 : v); }

static inline void oscUpdateSample(PyVoice& v) {
  if (v.tapBit == 0) {
    if (v.wfLen == 0) v.oscSample = 0;
    else v.oscSample = (int32_t)(v.useLocalWf ? v.localWf[v.wfIdx] : WAVE_POOL[v.wfOff + v.wfIdx]) * 258;
  } else {
    v.oscSample = (v.lfsr & 1) == 0 ? 32767 : -32767;
  }
}

static inline void oscAdvance(PyVoice& v) {
  if (v.tapBit == 0) {
    if (v.wfLen > 0) {
      uint32_t nx = v.wfIdx + 1u;
      v.wfIdx = (nx >= v.wfLen) ? 0u : nx;
    }
  } else {
    uint16_t fb = (v.lfsr ^ (v.lfsr >> v.tapBit)) & 1u;
    v.lfsr = ((v.lfsr >> 1) | (fb << 14)) & 0x7FFFu;
  }
  oscUpdateSample(v);
}

static void setVoiceTone(PyVoice& v, int localIdx) {
  if (localIdx < 0 || localIdx >= (int)v.toneCount) localIdx = 0;
  const PyToneDef& t = TONE_POOL[v.toneOffset + localIdx];
  v.toneGainFixed = t.gainFixed;
  v.velCacheFixed = (v.velBaseFixed * v.toneGainFixed) >> 14;
  if (t.mode == 0) {
    v.tapBit = 0;
    v.wfOff = t.wfOff;
    v.wfLen = t.wfLen;
    if (v.wfLen > 0 && v.wfLen <= (uint32_t)SHORT_WF_MAX) {
      memcpy(v.localWf, &WAVE_POOL[v.wfOff], v.wfLen);
      v.useLocalWf = true;
    } else {
      v.useLocalWf = false;
    }
    if (v.wfLen >= 128) v.wfIdx = 0; // Reset one-shot S3M drum/sample phase on trigger
    else if (v.wfIdx >= v.wfLen) v.wfIdx = 0;
  } else {
    v.useLocalWf = false;
    uint8_t tap = (t.mode == 1) ? 6 : 1;
    if (v.tapBit != tap) {
      v.lfsr = (t.mode == 1) ? 0x0201u : 0x7001u;
      v.tapBit = tap;
    }
  }
  oscUpdateSample(v);
}

static int32_t evalEnvFast(PyVoice& v, int32_t elapsedClks) {
  if (!v.envEnabled || v.envSegCount <= 0) return v.envEnabled ? v.envInitFixed : 16384;
  float ticks = (float)elapsedClks * v.invClocksPerTick;
  while (v.envSegIdx < v.envSegCount) {
    const PyEnvSeg& seg = ENV_SEG_POOL[v.envSegStart + v.envSegIdx];
    float segDur = (float)seg.durTicks;
    if (ticks < v.envSegStartTick + segDur) {
      float frac = (seg.durTicks > 0) ? ((ticks - v.envSegStartTick) / segDur) : 1.0f;
      return v.envCurLvl + (int32_t)((float)(seg.targetFixed - v.envCurLvl) * frac);
    }
    v.envSegStartTick += segDur;
    v.envCurLvl = seg.targetFixed;
    v.envSegIdx++;
  }
  return v.envCurLvl;
}

static void updateVoiceMods(PyVoice& v) {
  float noteTicks = (float)v.elapsedNoteClocks * v.invClocksPerTick;
  if (!v.vibEnabled || v.vibPeriod <= 0) {
    v.vibPitchMul = 1.0f;
  } else {
    float el = (v.vibDelay > 0) ? (noteTicks - (float)v.vibDelay) : v.playbackTicks;
    if (el < 0.0f) v.vibPitchMul = 1.0f;
    else {
      float phase = fmodf(el / (float)v.vibPeriod + 0.25f, 1.0f);
      if (phase < 0.0f) phase += 1.0f;
      float mod = 1.0f - 4.0f * fabsf(phase - 0.5f);
      v.vibPitchMul = powf(2.0f, (mod * ((float)v.vibDepthCents * 0.01f)) / 12.0f);
    }
  }
  if (!v.gliEnabled || v.gliDurTicks <= 0 || noteTicks >= (float)v.gliDurTicks) {
    v.gliPitchMul = 1.0f;
  } else {
    float off = v.gliOffsetSemis * (1.0f - noteTicks / (float)v.gliDurTicks);
    v.gliPitchMul = powf(2.0f, off / 12.0f);
  }
}

static void updateVoiceSampleClocks(PyVoice& v) {
  float freq = v.baseFreq * v.vibPitchMul * v.gliPitchMul;
  uint32_t perCycle = (v.tapBit == 0 && v.wfLen > 0) ? v.wfLen : 1u;
  int32_t sc = (int32_t)lroundf((float)AUDIO_CLOCK_RATE / (freq * (float)perCycle));
  v.sampleClocks = (sc < 1) ? 1 : sc;
}

static void startVoiceNote(PyVoice& v, float midi, int32_t velFixed, int32_t playClocks) {
  if (MIDI_FREQ_LUT[69] == 0.0f) initMidiFreqLut();
  int32_t prevSC = v.sampleClocks;
  int32_t prevRem = v.sampleRemClocks;
  int16_t midiInt = (int16_t)lroundf(midi);
  if (midiInt >= 0 && midiInt <= 127 && fabsf(midi - (float)midiInt) < 1e-4f) {
    v.baseFreq = MIDI_FREQ_LUT[midiInt];
  } else {
    v.baseFreq = 440.0f * powf(2.0f, (midi - 69.0f) / 12.0f);
  }
  v.velBaseFixed = velFixed;
  v.velCacheFixed = (velFixed * v.toneGainFixed) >> 14;
  v.remNoteClocks = playClocks + NOTE_INTERP_CLOCKS;
  v.elapsedNoteClocks = 0;
  v.nextModTickClock = (int32_t)v.clocksPerTick;
  v.nextGainUpdateClock = NOTE_INTERP_CLOCKS;
  v.hasInterpStart = false;
  v.hasInterpEnd = false;
  v.currentMidiNote = midiInt;
  v.envSegIdx = 0;
  v.envSegStartTick = 0.0f;
  v.envCurLvl = v.envInitFixed;

  updateVoiceMods(v);
  updateVoiceSampleClocks(v);
  if (prevRem <= 0 || prevSC <= 0) {
    v.sampleRemClocks = v.sampleClocks;
  } else {
    int32_t nextRem = (int32_t)ceilf(((float)prevRem * (float)v.sampleClocks) / (float)prevSC);
    v.sampleRemClocks = (nextRem < 1) ? 1 : nextRem;
  }
}

static void advanceVoiceCommand(PyVoice& v, bool doLoop) {
  while (v.playing) {
    if (v.cmdIdx >= v.cmdCount) {
      if (doLoop && v.soundElapsedClocks > 0) {
        v.cmdIdx = 0;
        v.rptDepth = 0;
        v.soundElapsedClocks = 0;
        continue;
      }
      v.playing = false;
      v.noteDurClocks = 0;
      return;
    }
    const PyMmlCmd& c = CMD_POOL[v.cmdStart + v.cmdIdx++];
    switch (c.op) {
      case OP_TEMPO:
        v.clocksPerTick = (uint32_t)(uint16_t)c.a | ((uint32_t)c.b << 16);
        if (v.clocksPerTick == 0) v.clocksPerTick = 12429;
        v.invClocksPerTick = 1.0f / (float)v.clocksPerTick;
        break;
      case OP_QUANTIZE:
        v.gatePermille = c.a;
        break;
      case OP_TONE:
        setVoiceTone(v, c.a);
        break;
      case OP_VOLUME:
        v.volFixed = clampFixed(c.a);
        break;
      case OP_TRANSPOSE:
        v.transpose = c.a;
        break;
      case OP_DETUNE:
        v.detuneSemis = (float)c.a * 0.01f;
        break;
      case OP_ENV: {
        uint8_t sl = c.d;
        if (sl > 0 && sl < MAX_SLOTS && v.envSlots[sl].defined) {
          v.envEnabled = true;
          v.envInitFixed = v.envSlots[sl].initFixed;
          v.envSegStart = v.envSlots[sl].segStart;
          v.envSegCount = v.envSlots[sl].segCount;
          v.envSegIdx = 0;
          v.envSegStartTick = 0.0f;
          v.envCurLvl = v.envInitFixed;
        } else {
          v.envEnabled = false;
        }
        break;
      }
      case OP_ENV_SET: {
        uint8_t sl = c.d;
        if (sl > 0 && sl < MAX_SLOTS) {
          v.envSlots[sl] = {true, c.a, c.b, c.c};
        }
        v.envEnabled = true;
        v.envInitFixed = c.a;
        v.envSegStart = c.b;
        v.envSegCount = c.c;
        v.envSegIdx = 0;
        v.envSegStartTick = 0.0f;
        v.envCurLvl = v.envInitFixed;
        break;
      }
      case OP_VIB: {
        uint8_t sl = c.d;
        if (sl > 0 && sl < MAX_SLOTS && v.vibSlots[sl].defined) {
          v.vibEnabled = true;
          v.vibDelay = v.vibSlots[sl].delayTicks;
          v.vibPeriod = v.vibSlots[sl].periodTicks;
          v.vibDepthCents = v.vibSlots[sl].depthCents;
        } else {
          v.vibEnabled = false;
        }
        break;
      }
      case OP_VIB_SET: {
        uint8_t sl = c.d;
        if (sl > 0 && sl < MAX_SLOTS) {
          v.vibSlots[sl] = {true, c.a, (int16_t)c.b, c.c};
        }
        v.vibEnabled = true;
        v.vibDelay = c.a;
        v.vibPeriod = (int16_t)c.b;
        v.vibDepthCents = c.c;
        break;
      }
      case OP_GLI: {
        uint8_t sl = c.d;
        if (sl > 0 && sl < MAX_SLOTS && v.gliSlots[sl].defined) {
          const SlotGli& g = v.gliSlots[sl];
          v.gliEnabled = true;
          v.gliAutoOffset = g.autoOffset;
          v.gliAutoDur = g.autoDur;
          v.gliPendingAuto = (g.autoOffset || g.autoDur);
          v.gliOffsetSemis = g.autoOffset ? 0.0f : ((float)g.offsetCents * 0.01f);
          v.gliDurTicks = g.autoDur ? 0 : g.durTicks;
          v.gliPendingDur = g.durTicks;
        } else {
          v.gliEnabled = false;
          v.gliPendingAuto = false;
        }
        break;
      }
      case OP_GLI_SET: {
        uint8_t sl = c.d;
        bool aOff = (c.a == 32767);
        int16_t durT = (int16_t)c.b;
        bool aDur = (durT < 0);
        if (sl > 0 && sl < MAX_SLOTS) {
          v.gliSlots[sl] = {true, aOff, aDur, c.a, durT};
        }
        v.gliEnabled = true;
        v.gliAutoOffset = aOff;
        v.gliAutoDur = aDur;
        v.gliPendingAuto = (aOff || aDur);
        v.gliOffsetSemis = aOff ? 0.0f : ((float)c.a * 0.01f);
        v.gliDurTicks = aDur ? 0 : durT;
        v.gliPendingDur = durT;
        break;
      }
      case OP_NOTE: {
        uint32_t durTicks = (uint32_t)c.b | ((uint32_t)(uint16_t)c.c << 16);
        float midi = (float)c.a + (float)v.transpose + v.detuneSemis;
        if (v.gliPendingAuto) {
          if (v.gliAutoOffset) {
            float prevM = v.hasLastMidi ? v.lastMidiNote : midi;
            v.gliOffsetSemis = prevM - midi;
          }
          if (v.gliAutoDur) {
            v.gliDurTicks = (int16_t)min<uint32_t>(32767u, durTicks);
          }
        }
        v.noteDurClocks = (int64_t)v.clocksPerTick * (int64_t)durTicks;
        int32_t playClks;
        if (v.noteDurClocks <= 2000000LL) {
          playClks = ((int32_t)v.noteDurClocks * v.gatePermille + 500) / 1000;
        } else {
          playClks = (int32_t)min<int64_t>(2147000000LL, (v.noteDurClocks * (int64_t)v.gatePermille + 500LL) / 1000LL);
        }
        int32_t velFixed = (v.songGainFixed * v.volFixed) >> 14;
        startVoiceNote(v, midi, velFixed, playClks);
        v.lastMidiNote = midi;
        v.hasLastMidi = true;
        return;
      }
      case OP_REST: {
        uint32_t durTicks = (uint32_t)c.b | ((uint32_t)(uint16_t)c.c << 16);
        v.noteDurClocks = (int64_t)v.clocksPerTick * (int64_t)durTicks;
        v.currentMidiNote = -1;
        return;
      }
      case OP_RPT_START:
        if (v.rptDepth < 6) {
          v.rpts[v.rptDepth++] = {v.cmdIdx, 0, v.soundElapsedClocks};
        }
        break;
      case OP_RPT_END:
        if (v.rptDepth > 0) {
          RptPoint& top = v.rpts[v.rptDepth - 1];
          if (v.soundElapsedClocks == top.startClock) {
            v.rptDepth--;
            if (c.a == 0) v.cmdIdx = v.cmdCount;
          } else if (c.a == 0 || (uint16_t)(top.count + 1) < (uint16_t)c.a) {
            top.count++;
            top.startClock = v.soundElapsedClocks;
            v.cmdIdx = top.idx;
          } else {
            v.rptDepth--;
          }
        }
        break;
    }
  }
}

static int32_t stepVoiceSample(PyVoice& v, int32_t windowClocks, int32_t invWinQ16, bool doLoop) {
  if (!v.active) return 0;
  int32_t rem = windowClocks;
  int32_t weightedSum = 0;

  int guard = 0;
  while (v.playing && v.noteDurClocks == 0 && ++guard < 512) advanceVoiceCommand(v, doLoop);

  while (rem > 0) {
    if (!v.playing && v.remNoteClocks <= 0) {
      v.lastGain = 0;
      break;
    }
    int32_t chunk = (!v.playing) ? rem : (int32_t)min<int64_t>(rem, v.noteDurClocks);
    if (chunk <= 0) break;

    v.playbackTicks += (float)chunk * v.invClocksPerTick;

    int32_t activeClks = min(chunk, v.remNoteClocks);
    if (activeClks > 0) {
      int32_t gain;
      if (v.elapsedNoteClocks < NOTE_INTERP_CLOCKS && v.remNoteClocks >= NOTE_INTERP_CLOCKS) {
        if (!v.hasInterpStart) { v.interpStartGain = v.lastGain; v.hasInterpStart = true; }
        int32_t envF = evalEnvFast(v, v.elapsedNoteClocks);
        int32_t tgt = (envF * v.velCacheFixed) >> 14;
        gain = (v.interpStartGain * (NOTE_INTERP_CLOCKS - v.elapsedNoteClocks) + tgt * v.elapsedNoteClocks + NOTE_INTERP_CLOCKS / 2) / NOTE_INTERP_CLOCKS;
      } else if (v.remNoteClocks > NOTE_INTERP_CLOCKS) {
        int32_t envF = evalEnvFast(v, v.elapsedNoteClocks);
        gain = (envF * v.velCacheFixed) >> 14;
      } else {
        if (!v.hasInterpEnd) { v.interpEndGain = v.lastGain; v.hasInterpEnd = true; }
        gain = (v.interpEndGain * v.remNoteClocks + NOTE_INTERP_CLOCKS / 2) / NOTE_INTERP_CLOCKS;
      }
      v.lastGain = gain;

      int32_t prevSC = v.sampleClocks;
      bool fastSingleSample = (activeClks == windowClocks && v.sampleRemClocks > activeClks);
      int32_t directOut = 0;

      if (fastSingleSample) {
        v.sampleRemClocks -= activeClks;
        v.remNoteClocks -= activeClks;
        v.elapsedNoteClocks += activeClks;
        directOut = (v.oscSample * gain) >> 14;
      } else {
        int32_t cLeft = activeClks;
        int32_t oscWeighted = 0;
        while (cLeft > 0) {
          int32_t step = (v.sampleRemClocks < cLeft) ? v.sampleRemClocks : cLeft;
          if (step < 1) step = 1;
          oscWeighted += step * v.oscSample;
          v.sampleRemClocks -= step;
          v.remNoteClocks -= step;
          v.elapsedNoteClocks += step;
          if (v.sampleRemClocks <= 0) {
            if (v.remNoteClocks > 0) {
              oscAdvance(v);
              v.sampleRemClocks = v.sampleClocks;
            } else {
              v.sampleRemClocks = 0;
            }
          }
          cLeft -= step;
        }
        weightedSum += (int32_t)(((int64_t)oscWeighted * gain) >> 14);
      }

      if (v.remNoteClocks <= 0) {
        v.sampleRemClocks = 0;
      } else {
        bool scChanged = false;
        if ((v.vibEnabled || v.gliEnabled) && v.elapsedNoteClocks >= v.nextModTickClock) {
          int32_t ticks = (int32_t)((float)v.elapsedNoteClocks * v.invClocksPerTick);
          v.nextModTickClock = (ticks + 1) * (int32_t)v.clocksPerTick;
          updateVoiceMods(v);
          updateVoiceSampleClocks(v);
          scChanged = (v.sampleClocks != prevSC);
        }
        v.ctrlElapsedClocks += activeClks;
        if (v.ctrlElapsedClocks >= CONTROL_INTERVAL_CLOCKS) {
          v.ctrlElapsedClocks -= CONTROL_INTERVAL_CLOCKS;
          if (v.vibEnabled || v.gliEnabled) {
            updateVoiceSampleClocks(v);
            scChanged = (v.sampleClocks != prevSC);
          }
        }
        if (scChanged && prevSC > 0) {
          int32_t nr = (int32_t)ceilf(((float)v.sampleRemClocks * (float)v.sampleClocks) / (float)prevSC);
          v.sampleRemClocks = (nr < 1) ? 1 : nr;
        }
      }

      if (fastSingleSample) {
        if (v.playing) {
          v.noteDurClocks -= chunk;
          v.soundElapsedClocks += (uint64_t)chunk;
          int g2 = 0;
          while (v.playing && v.noteDurClocks == 0 && ++g2 < 512) advanceVoiceCommand(v, doLoop);
        }
        return directOut;
      }
    } else {
      v.lastGain = 0;
    }

    if (v.playing) {
      rem -= chunk;
      v.noteDurClocks -= chunk;
      v.soundElapsedClocks += (uint64_t)chunk;
      int g2 = 0;
      while (v.playing && v.noteDurClocks == 0 && ++g2 < 512) advanceVoiceCommand(v, doLoop);
    } else {
      break;
    }
  }
  return (int32_t)(((int64_t)weightedSum * invWinQ16) >> 16);
}

static void loadSongVoices(int idx) {
  if (MIDI_FREQ_LUT[69] == 0.0f) initMidiFreqLut();
  if (idx < 0 || idx >= NUM_SONGS) idx = 0;
  curSong = idx;
  const PySongDef& s = SONG_LIST[idx];
  memset(voices, 0, sizeof(voices));
  int n = min<int>(s.chCount, MAX_PLAY_VOICES);
  for (int i = 0; i < n; i++) {
    PyVoice& v = voices[i];
    const PyChannelDef& ch = CHANNEL_POOL[s.chStart + i];
    v.active = true;
    v.playing = (ch.cmdCount > 0);
    v.cmdStart = ch.cmdStart;
    v.cmdCount = ch.cmdCount;
    v.cmdIdx = 0;
    v.toneOffset = s.toneOffset;
    v.toneCount = s.toneCount;
    v.clocksPerTick = AUDIO_CLOCK_RATE / 96u; // T120 default
    v.invClocksPerTick = 1.0f / (float)v.clocksPerTick;
    v.gatePermille = 800; // Q80
    v.volFixed = 12901; // V100
    v.songGainFixed = s.gainFixed;
    v.currentMidiNote = -1;
    setVoiceTone(v, 0);
    int g0 = 0;
    while (v.playing && v.noteDurClocks == 0 && ++g0 < 512) advanceVoiceCommand(v, loopEnabled);
    chLevel[i] = 0;
    chNote[i] = -1;
  }
  for (int i = n; i < MAX_PLAY_VOICES; i++) {
    chLevel[i] = 0;
    chNote[i] = -1;
  }
  elapsedSamples = 0;
}

static void audioTask(void* param) {
  static constexpr int32_t CLK_BASE = 81;
  static constexpr int32_t CLK_REM  = 3723;
  static constexpr int32_t CLK_DEN  = 22050;
  static constexpr uint32_t CHUNK_US = (uint32_t)(((uint64_t)PCM_CHUNK * 1000000ULL) / SAMPLE_RATE); // 46439 us
  int32_t hpIntegratorQ8 = 0;
  int32_t clkErr = CLK_DEN / 2;

  while (true) {
    if (reqReload) {
      reqReload = false;
      loadSongVoices(reqSong);
      hpIntegratorQ8 = 0;
      clkErr = CLK_DEN / 2;
      audioCpuPct = 0;
      underrunCount = 0;
    }

    if (!isPlaying) {
      vTaskDelay(pdMS_TO_TICKS(10));
      continue;
    }

    while (M5Cardputer.Speaker.isPlaying(0) >= 2 && isPlaying && !reqReload) {
      vTaskDelay(1);
    }
    if (!isPlaying || reqReload) continue;

    int16_t* dst = pcmBuf[pcmBufIdx];
    pcmBufIdx = (pcmBufIdx + 1) % 3;

    const PySongDef& s = SONG_LIST[curSong];
    int activeCh = min<int>(s.chCount, MAX_PLAY_VOICES);
    bool doLoop = loopEnabled;
    bool anyPlaying = false;

    uint32_t tStart = (uint32_t)micros();
    for (int i = 0; i < PCM_CHUNK; i++) {
      clkErr += CLK_REM;
      int32_t winClocks = CLK_BASE;
      int32_t invWinQ16 = 809;
      if (clkErr >= CLK_DEN) {
        clkErr -= CLK_DEN;
        winClocks = 82;
        invWinQ16 = 799;
      }

      int32_t mix = 0;
      for (int c = 0; c < activeCh; c++) {
        int32_t samp = stepVoiceSample(voices[c], winClocks, invWinQ16, doLoop);
        if (voices[c].playing) anyPlaying = true;
        if (!chMute[c]) mix += samp;
        if (i == PCM_CHUNK - 1) {
          int32_t lv = voices[c].remNoteClocks > 0 ? (abs(samp) >> 4) : 0;
          if (lv > 255) lv = 255;
          chLevel[c] = chMute[c] ? 0 : (uint8_t)lv;
          chNote[c] = voices[c].remNoteClocks > 0 ? voices[c].currentMidiNote : -1;
        }
      }

      int32_t scaledQ8 = mix * 563; // 563 / 256 = 2.1992x gain
      hpIntegratorQ8 += (scaledQ8 - hpIntegratorQ8) >> 9;
      int32_t hp = (scaledQ8 - hpIntegratorQ8) >> 8;
      if (hp > 32767) hp = 32767;
      if (hp < -32768) hp = -32768;
      dst[i] = (int16_t)hp;
      if ((i & 7) == 0 && (i >> 3) < 120) {
        scopeSnap[i >> 3] = (int16_t)(hp >> 9);
      }
    }
    uint32_t dtUs = (uint32_t)micros() - tStart;
    uint32_t pct = (dtUs * 100u) / CHUNK_US;
    if (pct > 199u) pct = 199u;
    audioCpuPct = (uint8_t)(((uint32_t)audioCpuPct * 3u + pct) >> 2);

    if (M5Cardputer.Speaker.isPlaying(0) == 0 && elapsedSamples > (uint32_t)PCM_CHUNK) {
      underrunCount++;
    }
    M5Cardputer.Speaker.playRaw(dst, PCM_CHUNK, SAMPLE_RATE, false, 1, 0, false);
    elapsedSamples += PCM_CHUNK;

    if (!anyPlaying) {
      // Loop off: stop and go back to the top, so the time shows 00:00
      // and Space plays the song again from the start.
      if (!doLoop) isPlaying = false;
      reqReload = true;
    }
  }
}

// =========================================================================
// Core 1 Tracker UI
// =========================================================================
static void noteName(int16_t midi, char* buf) {
  static const char* NAMES[12] = {"C-","C#","D-","D#","E-","F-","F#","G-","G#","A-","A#","B-"};
  if (midi < 0 || midi > 127) { strcpy(buf, "---"); return; }
  snprintf(buf, 5, "%s%d", NAMES[midi % 12], (midi / 12) - 1);
}

static void drawTrackerUI() {
  const PySongDef& s = SONG_LIST[curSong];
  LovyanGFX& g = canvas;
  g.fillScreen(0x0821);
  g.setTextSize(1);

  // Header
  g.fillRect(0, 0, LCD_W, 18, 0x10A3);
  g.drawFastHLine(0, 18, LCD_W, 0x39E7);
  g.setTextColor(0x07FF, 0x10A3);
  g.setCursor(4, 5);
  g.printf("%d/%d %s", curSong + 1, NUM_SONGS, s.title);

  g.setTextColor(0xFFE0, 0x10A3);
  g.setCursor(154, 5);
  g.printf("V:%3u", (unsigned)speakerVol);

  g.setTextColor(0x07E0, 0x10A3);
  g.setCursor(194, 5);
  if (batLevel >= 0 && batLevel <= 100) g.printf("B:%3ld%%", (long)batLevel);
  else g.print("B:USB");

  // Time + state sub-bar
  // With loop on, each channel repeats by itself and the song is never reloaded,
  // so show the time inside the current pass instead of the total playing time.
  uint32_t elMs = (uint32_t)((uint64_t)elapsedSamples * 1000u / SAMPLE_RATE);
  if (loopEnabled && s.durMs > 0) elMs %= s.durMs;
  uint32_t elSec = elMs / 1000u;
  uint32_t totSec = s.durMs / 1000u;
  g.setTextColor(isPlaying ? 0x07E0 : 0xF800, 0x0821);
  g.setCursor(5, 21);
  g.print(isPlaying ? "PLAY" : "PAUS");
  g.setTextColor(0xFFFF, 0x0821);
  g.setCursor(35, 21);
  g.printf("%02lu:%02lu/%02lu:%02lu", (unsigned long)(elSec / 60), (unsigned long)(elSec % 60),
           (unsigned long)(totSec / 60), (unsigned long)(totSec % 60));
  g.setTextColor(0xBDF7, 0x0821);
  g.setCursor(108, 21);
  g.printf("%2uCH L:%s C:%2u%%", (unsigned)s.chCount, loopEnabled ? "ON" : "OF", (unsigned)audioCpuPct);

  if (fullScope) {
    g.drawRect(4, 33, 232, 84, 0x2965);
    int prevY = 75;
    for (int i = 0; i < 116; i++) {
      int y = 75 - (scopeSnap[i] * 38) / 64;
      if (y < 35) y = 35; if (y > 115) y = 115;
      g.drawLine(6 + i * 2 - 2, prevY, 6 + i * 2, y, 0x07FF);
      prevY = y;
    }
  } else {
    // Channel VU meters (up to 16 visible in 2 columns of 8 rows)
    int visibleCh = min<int>(s.chCount, 16);
    for (int i = 0; i < visibleCh; i++) {
      int col = i / 8;
      int row = i % 8;
      int x = 4 + col * 118;
      int y = 33 + row * 10;
      char nb[6];
      noteName(chNote[i], nb);
      g.setTextColor(chMute[i] ? 0x7BEF : 0xFFE0, 0x0821);
      g.setCursor(x, y);
      g.printf("%02d%c%s", i + 1, chMute[i] ? 'M' : ':', nb);

      int barW = (chLevel[i] * 56) / 255;
      g.fillRect(x + 42, y + 1, 58, 6, 0x1082);
      if (barW > 0) g.fillRect(x + 42, y + 1, barW, 6, chMute[i] ? 0x4208 : (barW > 42 ? 0xFFE0 : 0x07E0));
    }

    // Mini oscilloscope strip at bottom
    g.drawRect(4, 114, 232, 10, 0x2965);
    for (int i = 0; i < 114; i++) {
      int y = 119 - (scopeSnap[i] * 4) / 64;
      if (y < 115) y = 115; if (y > 122) y = 122;
      g.drawPixel(6 + i * 2, y, 0x07FF);
    }
  }

  g.fillRect(0, 125, LCD_W, 10, 0x10A3);
  g.setTextColor(0xCE79, 0x10A3);
  g.setCursor(3, 126);
  g.print("SPC:PLY N/P:TRK 1-9:MUTE TAB:VIS");
  canvas.pushSprite(0, 0);
}

void setup() {
  Serial.begin(115200);
  delay(200);

  auto cfg = M5.config();
  M5Cardputer.begin(cfg, true);

  if (M5Cardputer.Display.width() < M5Cardputer.Display.height()) {
    M5Cardputer.Display.setRotation(1);
  }
  M5Cardputer.Display.setBrightness(210);
  canvas.setColorDepth(16);
  canvas.createSprite(LCD_W, LCD_H);

  initMidiFreqLut();
  M5Cardputer.Speaker.setVolume(speakerVol);
  batLevel = M5Cardputer.Power.getBatteryLevel();
  lastBatMs = millis();

  xTaskCreatePinnedToCore(audioTask, "pyxel_audio", 4096, nullptr, 1, nullptr, 0);
  Serial.printf("Pyxel MML Player ready: %d songs, flashData=%lu B\n", NUM_SONGS, (unsigned long)SONGS_FLASH_BYTES);
}

void loop() {
  M5Cardputer.update();

  if (millis() - lastBatMs > 2500) {
    batLevel = M5Cardputer.Power.getBatteryLevel();
    lastBatMs = millis();
  }

  bool keyEdge = M5Cardputer.Keyboard.isChange() && M5Cardputer.Keyboard.isPressed();
  Keyboard_Class::KeysState ks = M5Cardputer.Keyboard.keysState();

  if (keyEdge) {
    if (ks.tab) fullScope = !fullScope;
    for (char c : ks.word) {
      if (c == ' ') {
        isPlaying = !isPlaying;
      } else if (c == 'n' || c == 'N' || c == '/') {
        reqSong = (curSong + 1) % NUM_SONGS;
        reqReload = true;
        isPlaying = true;
      } else if (c == 'p' || c == 'P' || c == ',') {
        reqSong = (curSong - 1 + NUM_SONGS) % NUM_SONGS;
        reqReload = true;
        isPlaying = true;
      } else if (c == 'l' || c == 'L') {
        loopEnabled = !loopEnabled;
      } else if (c >= '1' && c <= '9') {
        int ch = c - '1';
        chMute[ch] = !chMute[ch];
      } else if (c == '0' || c == 'a' || c == 'A') {
        for (int i = 0; i < MAX_PLAY_VOICES; i++) chMute[i] = false;
      } else if (c == '-') {
        speakerVol = (speakerVol >= 16) ? speakerVol - 16 : 0;
        M5Cardputer.Speaker.setVolume(speakerVol);
      } else if (c == '=') {
        speakerVol = (speakerVol <= 239) ? speakerVol + 16 : 255;
        M5Cardputer.Speaker.setVolume(speakerVol);
      } else if (c == '`') {
        M5Cardputer.Display.setRotation((M5Cardputer.Display.getRotation() + 2) & 3);
      }
    }
  }

  if (M5Cardputer.BtnA.wasPressed()) {
    reqReload = true;
    isPlaying = true;
  }

  drawTrackerUI();
  static uint32_t lastDiagMs = 0;
  if (isPlaying && millis() - lastDiagMs > 3000) {
    lastDiagMs = millis();
    Serial.printf("Audio CPU=%u%% underruns=%lu\n", (unsigned)audioCpuPct, (unsigned long)underrunCount);
  }
  delay(33);
}
