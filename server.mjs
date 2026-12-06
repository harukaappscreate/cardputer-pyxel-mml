// Local Drag-and-Drop Web Studio for Cardputer-Adv Pyxel MML / S3M Player (port 8773)
// MIT License — Copyright (c) 2026 haruka_apps

import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DEFAULT_DEMO_SONGS,
  MAX_FLASH_DATA_BYTES,
  bakeSongsHeader,
  convertInputToSong,
  summarizeSong,
} from "./scripts/bake_mml_songs.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = __dirname;
const WEB_DIR = path.join(ROOT, "web");
const SKETCH_DIR = path.join(ROOT, "cardputer_mml_player");
// Parts of Pyxel MIDI to MML (same author, MIT), copied unchanged into vendor/.
const PYXEL_MML_SRC = path.join(ROOT, "vendor", "pyxel-midi-to-mml");
const FQBN = "m5stack:esp32:m5stack_cardputer";

const {
  AUDIO_SAMPLE_RATE,
  DEFAULT_CHANNEL_GAIN,
  computeAutoPeakGain,
  createDefaultTones,
  renderSongToPcm16,
} = await import(pathToFileURL(path.join(PYXEL_MML_SRC, "pyxel_audio_engine.js")).href);
function encodeInt16MonoWav(pcm16, sampleRate) {
  const dataBytes = pcm16.length * 2;
  const out = Buffer.alloc(44 + dataBytes);
  out.write("RIFF", 0, "ascii");
  out.writeUInt32LE(36 + dataBytes, 4);
  out.write("WAVEfmt ", 8, "ascii");
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20); // PCM
  out.writeUInt16LE(1, 22); // mono
  out.writeUInt32LE(sampleRate, 24);
  out.writeUInt32LE(sampleRate * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write("data", 36, "ascii");
  out.writeUInt32LE(dataBytes, 40);
  Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength).copy(out, 44);
  return out;
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

let playlist = DEFAULT_DEMO_SONGS.map((s) => ({ ...s }));
let lastBakeBytes = bakeSongsHeader(playlist).totalBinaryBytes;
let busy = false;
let lastBuild = null;

function listSerialPorts() {
  try {
    return fs
      .readdirSync("/dev")
      .filter((n) => /^(cu\.usbmodem|cu\.usbserial)/.test(n))
      .sort()
      .map((n) => `/dev/${n}`);
  } catch {
    return [];
  }
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > 8 * 1024 * 1024) {
        reject(new Error("Payload too large (> 8 MB)"));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function runArduinoCli(args, timeoutMs = 150000) {
  return new Promise((resolve) => {
    execFile("arduino-cli", args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: stdout || "",
        stderr: stderr || (err && err.killed ? "Timed out running arduino-cli" : err ? err.message : ""),
      });
    });
  });
}

function parseBuildSizes(stdout) {
  const fm = stdout.match(/Sketch uses (\d+) bytes \((\d+)%\)/);
  const rm = stdout.match(/Global variables use (\d+) bytes \((\d+)%\).*?leaving (\d+) bytes/);
  return {
    flashBytes: fm ? Number(fm[1]) : null,
    flashPct: fm ? Number(fm[2]) : null,
    ramBytes: rm ? Number(rm[1]) : null,
    ramPct: rm ? Number(rm[2]) : null,
    ramFreeBytes: rm ? Number(rm[3]) : null,
  };
}

function renderPreviewWav(song) {
  const summary = summarizeSong(song);
  const previewSec = Math.max(0.2, Math.min(28, summary.durationSec || 6));
  const songGain = Number(song.gain) || DEFAULT_CHANNEL_GAIN;
  const raw = renderSongToPcm16(
    song.channels.map((ch) => ({ mml: ch.mml, gain: songGain })),
    previewSec,
    { tones: song.tones || createDefaultTones(true), loop: false }
  );
  const autoGain = computeAutoPeakGain(raw, 0.85, 4.5);
  const pcm16 = new Int16Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    const v = Math.round(raw[i] * autoGain);
    pcm16[i] = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
  }
  return encodeInt16MonoWav(pcm16, AUDIO_SAMPLE_RATE);
}

function isAllowedHost(host) {
  const port = server.address()?.port;
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url || "/", "http://127.0.0.1");
  const pathname = urlObj.pathname;

  // Only this studio page may use the studio. Other web pages open in the same
  // browser must not be able to add songs, build or write to the Cardputer.
  if (!isAllowedHost(req.headers.host)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== `http://${req.headers.host}`) {
      sendJson(res, 403, { ok: false, error: "Requests from other web pages are not allowed" });
      return;
    }
  }

  if (pathname === "/favicon.ico") {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method === "GET" && pathname === "/api/status") {
    return sendJson(res, 200, {
      ok: true,
      fqbn: FQBN,
      ports: listSerialPorts(),
      songs: playlist.map(summarizeSong),
      totalBytes: lastBakeBytes,
      budgetBytes: MAX_FLASH_DATA_BYTES,
      busy,
      lastBuild,
    });
  }

  if (req.method === "GET" && pathname === "/api/ports") {
    return sendJson(res, 200, { ok: true, ports: listSerialPorts() });
  }

  if (req.method === "POST" && pathname === "/api/add-song") {
    try {
      const body = await readJsonBody(req);
      const bytes = body.base64 ? Buffer.from(body.base64, "base64") : null;
      const song = convertInputToSong({
        fileName: body.fileName || "song.mml",
        bytes,
        text: body.text,
        s3mMode: body.s3mMode || "fullmml",
        channelBudget: Number(body.channelBudget) || 16,
      });
      const candidate = body.replace ? [song] : [...playlist, song];
      const baked = bakeSongsHeader(candidate);
      playlist = candidate;
      lastBakeBytes = baked.totalBinaryBytes;
      return sendJson(res, 200, {
        ok: true,
        added: summarizeSong(song),
        songs: playlist.map(summarizeSong),
        totalBytes: lastBakeBytes,
        budgetBytes: MAX_FLASH_DATA_BYTES,
      });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (req.method === "POST" && pathname === "/api/remove-song") {
    try {
      const body = await readJsonBody(req);
      if (playlist.length <= 1) {
        return sendJson(res, 400, { ok: false, error: "最低 1 曲は残す必要があります。" });
      }
      const next = playlist.filter((s) => s.id !== body.id);
      if (next.length === playlist.length) {
        return sendJson(res, 404, { ok: false, error: "指定された曲が見つかりません。" });
      }
      const baked = bakeSongsHeader(next);
      playlist = next;
      lastBakeBytes = baked.totalBinaryBytes;
      return sendJson(res, 200, {
        ok: true,
        songs: playlist.map(summarizeSong),
        totalBytes: lastBakeBytes,
        budgetBytes: MAX_FLASH_DATA_BYTES,
      });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (req.method === "POST" && pathname === "/api/reset-songs") {
    playlist = DEFAULT_DEMO_SONGS.map((s) => ({ ...s }));
    lastBakeBytes = bakeSongsHeader(playlist).totalBinaryBytes;
    return sendJson(res, 200, {
      ok: true,
      songs: playlist.map(summarizeSong),
      totalBytes: lastBakeBytes,
      budgetBytes: MAX_FLASH_DATA_BYTES,
    });
  }

  if (req.method === "GET" && pathname.startsWith("/api/preview/")) {
    const id = decodeURIComponent(pathname.slice("/api/preview/".length));
    const song = playlist.find((s) => s.id === id);
    if (!song) {
      res.writeHead(404);
      res.end("Song not found");
      return;
    }
    const wav = renderPreviewWav(song);
    res.writeHead(200, {
      "Content-Type": "audio/wav",
      "Content-Length": String(wav.length),
      "Cache-Control": "no-store",
    });
    res.end(Buffer.from(wav));
    return;
  }

  if (req.method === "POST" && pathname === "/api/build") {
    if (busy) return sendJson(res, 409, { ok: false, error: "別のビルド／書き込みを実行中です。" });
    busy = true;
    try {
      lastBakeBytes = bakeSongsHeader(playlist).totalBinaryBytes;
      const resCli = await runArduinoCli(["compile", "--fqbn", FQBN, SKETCH_DIR]);
      const sizes = parseBuildSizes(resCli.stdout);
      lastBuild = { ok: resCli.ok, at: new Date().toISOString(), ...sizes };
      return sendJson(res, resCli.ok ? 200 : 500, { ok: resCli.ok, ...sizes, stdout: resCli.stdout, stderr: resCli.stderr });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    } finally {
      busy = false;
    }
  }

  if (req.method === "POST" && pathname === "/api/upload") {
    if (busy) return sendJson(res, 409, { ok: false, error: "別のビルド／書き込みを実行中です。" });
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
    const port = typeof body.port === "string" ? body.port.trim() : "";
    if (!/^\/dev\/cu\.(usbmodem|usbserial)[A-Za-z0-9._-]+$/.test(port)) {
      return sendJson(res, 400, { ok: false, error: "不正なポート指定です (/dev/cu.usbmodem* または /dev/cu.usbserial* のみ許可)。" });
    }
    busy = true;
    try {
      lastBakeBytes = bakeSongsHeader(playlist).totalBinaryBytes;
      const compileRes = await runArduinoCli(["compile", "--fqbn", FQBN, SKETCH_DIR]);
      const sizes = parseBuildSizes(compileRes.stdout);
      lastBuild = { ok: compileRes.ok, at: new Date().toISOString(), ...sizes };
      if (!compileRes.ok) {
        return sendJson(res, 500, { ok: false, stage: "compile", ...sizes, stdout: compileRes.stdout, stderr: compileRes.stderr });
      }
      const uploadRes = await runArduinoCli(["upload", "-p", port, "--fqbn", FQBN, SKETCH_DIR]);
      return sendJson(res, uploadRes.ok ? 200 : 500, {
        ok: uploadRes.ok,
        port,
        ...sizes,
        stdout: `${compileRes.stdout}\n${uploadRes.stdout}`.trim(),
        stderr: uploadRes.stderr,
      });
    } finally {
      busy = false;
    }
  }

  if (req.method === "GET") {
    const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const target = path.resolve(WEB_DIR, rel);
    if (!target.startsWith(WEB_DIR + path.sep) || !fs.existsSync(target) || fs.statSync(target).isDirectory()) {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }
    res.writeHead(200, { "Content-Type": MIME[path.extname(target)] || "application/octet-stream" });
    fs.createReadStream(target).pipe(res);
    return;
  }

  res.writeHead(405);
  res.end("Method Not Allowed");
});

const argIdx = process.argv.indexOf("--port");
const portVal = argIdx >= 0 ? Number(process.argv[argIdx + 1]) : Number(process.env.PORT ?? 8773);
const listenPort = Number.isFinite(portVal) ? portVal : 8773;

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(`ポート ${listenPort} はもう使われています。前に開いたスタジオを Control + C で止めてから、もう一度起動してください。`);
    process.exit(1);
  }
  throw err;
});

server.listen(listenPort, "127.0.0.1", () => {
  console.log(`CARDPUTER_MML_STUDIO_READY http://127.0.0.1:${server.address().port}`);
});
