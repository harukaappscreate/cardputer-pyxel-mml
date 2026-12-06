// End-to-End verification for Cardputer-Adv Pyxel MML / S3M Player:
// 1. Synthetic S3M -> POST /api/add-song -> GET /api/preview/:id (RIFF WAV) -> POST /api/build -> POST /api/reset-songs
// 2. Bad port 400 validation on POST /api/upload
// 3. Chrome CDP (sandbox enabled) 1400/1024/390: 0 overflow, 0 JS/console errors, 0 external requests
// 4. Hygiene check
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const ROOT = path.resolve(__dirname, "..");
const S3M_MOD = path.join(ROOT, "vendor", "pyxel-midi-to-mml", "s3m_parser.js");
// Set VERIFY_SKIP_ARDUINO=1 only where arduino-cli and the board package are not installed.
const SKIP_ARDUINO = process.env.VERIFY_SKIP_ARDUINO === "1";

function findChrome() {
  for (const p of [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
  ]) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error("Chrome not found");
}

function startServer() {
  return new Promise((resolve, reject) => {
    const child = spawn("node", [path.join(ROOT, "server.mjs"), "--port", "0"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let buf = "";
    const timer = setTimeout(() => reject(new Error("server start timeout")), 5000);
    child.stdout.on("data", (d) => {
      buf += d.toString();
      const m = buf.match(/CARDPUTER_MML_STUDIO_READY\s+(http:\/\/127\.0\.0\.1:\d+)/);
      if (m) {
        clearTimeout(timer);
        resolve({ child, baseUrl: m[1] });
      }
    });
    child.stderr.on("data", (d) => { buf += d.toString(); });
  });
}

async function waitCdp(port) {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`);
      const list = await r.json();
      const page = list.find((t) => t.type === "page");
      if (page) return page.webSocketDebuggerUrl;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("Chrome CDP timeout");
}

async function openSession(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((r) => ws.addEventListener("open", r));
  let id = 1;
  const pending = new Map();
  const events = [];
  ws.addEventListener("message", (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) reject(new Error(m.error.message));
      else resolve(m.result);
    } else if (m.method) {
      events.push(m);
    }
  });
  const call = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const mid = id++;
      pending.set(mid, { resolve, reject });
      ws.send(JSON.stringify({ id: mid, method, params }));
    });
  const evalJs = async (expression) => {
    const res = await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    }
    return res.result?.value;
  };
  await call("Page.enable");
  await call("Runtime.enable");
  await call("Log.enable");
  await call("Network.enable");
  return { ws, call, evalJs, events };
}

function runHygieneAudit() {
  const walk = (p, out = []) => {
    for (const e of fs.readdirSync(p, { withFileTypes: true })) {
      const fp = path.join(p, e.name);
      if (e.isDirectory()) walk(fp, out);
      else if (/\.(ino|h|mjs|cjs|html|css|js|sh|command|md)$/.test(e.name)) out.push(fp);
    }
    return out;
  };
  for (const fp of walk(ROOT)) {
    const rel = path.relative(ROOT, fp);
    if (rel === "verify/verify_mml_player.cjs") continue;
    const s = fs.readFileSync(fp, "utf8");
    assert.equal(/\/Users\//.test(s), false, `/Users/ path leak in ${rel}`);
    assert.equal(/192\.168\.50\./.test(s), false, `LAN IP leak in ${rel}`);
    // vendor/ holds unchanged files of an already published tool (their code uses names like v0).
    if (!rel.startsWith("vendor" + path.sep)) assert.equal(/\bv[0-9]+\b/.test(s), false, `Version tag in ${rel}`);
    assert.equal(/haruka/i.test(s.replace(/haruka(?:[-_]apps|appscreate)/gi, "")), false, `Bare name leak in ${rel}`);
  }
}

async function main() {
  const { buildS3mBytes } = await import(pathToFileURL(S3M_MOD).href);
  // Build a valid synthetic 2ch S3M song (tone + drum-like burst)
  const leadPcm = new Uint8Array(64);
  for (let i = 0; i < 64; i++) leadPcm[i] = i < 32 ? 210 : 46;
  const drumPcm = new Uint8Array(640);
  for (let i = 0; i < 640; i++) drumPcm[i] = Math.max(0, Math.min(255, Math.round(128 + Math.sin(i * 0.25) * 110 * (1 - i / 640))));

  const pat = Array.from({ length: 64 }, () => []);
  pat[0] = [{ ch: 0, note: 0x40, instr: 1, vol: 56 }, { ch: 1, note: 0x40, instr: 2, vol: 60 }];
  pat[8] = [{ ch: 0, note: 0x44, instr: 1, vol: 56 }];
  pat[16] = [{ ch: 0, note: 0x47, instr: 1, vol: 56 }, { ch: 1, note: 0x40, instr: 2, vol: 60 }];
  pat[24] = [{ ch: 0, note: 0x50, instr: 1, vol: 56 }];

  const s3mBytes = buildS3mBytes({
    title: "SYNTH S3M TEST",
    speed: 6,
    tempo: 132,
    channels: 4,
    orders: [0],
    instruments: [
      { name: "LEAD", pcm: leadPcm, c2spd: 8363, loopStart: 0, loopEnd: 64, looped: true, vol: 56 },
      { name: "KICK", pcm: drumPcm, c2spd: 8363, vol: 60 },
    ],
    patterns: [pat],
  });

  const { child: srvChild, baseUrl } = await startServer();
  const cdpPort = 9400 + Math.floor(Math.random() * 400);
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), "cp-mml-cdp-"));
  const chrome = spawn(findChrome(), [
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${tmpProfile}`,
    "--headless=new",
    "--disable-gpu",
    "--autoplay-policy=no-user-gesture-required",
    "--no-first-run",
    "--no-default-browser-check",
    "about:blank",
  ], { stdio: "ignore" });

  let session;
  try {
    // 1. Add synthetic S3M -> WAV preview -> arduino-cli compile with custom S3M songs_data.h
    const addRes = await (await fetch(`${baseUrl}/api/add-song`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fileName: "synth_test.s3m",
        base64: Buffer.from(s3mBytes).toString("base64"),
        s3mMode: "fullmml",
        channelBudget: 8,
      }),
    })).json();
    assert.equal(addRes.ok, true, `add-song failed: ${JSON.stringify(addRes)}`);
    assert.ok(addRes.songs.length === 3);

    // A slow song (T60: 37287 clocks per tick) and an automatic glide must still build.
    const slowRes = await (await fetch(`${baseUrl}/api/add-song`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileName: "slow_glide.mml", text: "T60 @1 V100 O4 L4 @GLI1{*,*} @GLI1 C E G >C" }),
    })).json();
    assert.equal(slowRes.ok, true, `slow add-song failed: ${JSON.stringify(slowRes)}`);
    assert.ok(slowRes.songs.length === 4);
    const header = fs.readFileSync(path.join(ROOT, "cardputer_mml_player", "songs_data.h"), "utf8");
    for (const m of header.matchAll(/\{(\d+),(\d+),(-?\d+),(-?\d+)u,(-?\d+)\}/g)) {
      const [a, b, c] = [Number(m[3]), Number(m[4]), Number(m[5])];
      assert.ok(a >= -32768 && a <= 32767 && b >= 0 && b <= 65535 && c >= -32768 && c <= 32767, `Out-of-range command field: ${m[0]}`);
    }

    const addedId = addRes.added.id;
    const wavBuf = Buffer.from(await (await fetch(`${baseUrl}/api/preview/${encodeURIComponent(addedId)}`)).arrayBuffer());
    assert.equal(wavBuf.subarray(0, 4).toString("ascii"), "RIFF");
    assert.equal(wavBuf.subarray(8, 12).toString("ascii"), "WAVE");
    assert.ok(wavBuf.length > 1000, `WAV preview too short: ${wavBuf.length}`);

    let buildRes = { flashBytes: null, ramBytes: null };
    if (SKIP_ARDUINO) {
      console.log("BUILD_SKIPPED (VERIFY_SKIP_ARDUINO=1)");
    } else {
      buildRes = await (await fetch(`${baseUrl}/api/build`, { method: "POST" })).json();
      assert.equal(buildRes.ok, true, `S3M + slow song baked build failed: ${buildRes.stderr}`);
      assert.ok(buildRes.flashBytes > 500000 && buildRes.flashBytes < 1310720);
    }

    // Other web pages must not be able to drive the studio.
    const evil = await fetch(`${baseUrl}/api/reset-songs`, { method: "POST", headers: { Origin: "https://evil.example" } });
    assert.equal(evil.status, 403);
    assert.equal(evil.headers.get("access-control-allow-origin"), null);

    const badUpload = await fetch(`${baseUrl}/api/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ port: "/tmp/bad" }),
    });
    assert.equal(badUpload.status, 400);

    // Reset back to default 2 demos
    await fetch(`${baseUrl}/api/reset-songs`, { method: "POST" });
    console.log(SKIP_ARDUINO ? "S3M_TO_MML_WAV_OK" : "S3M_TO_MML_WAV_AND_BUILD_OK", JSON.stringify({ added: addRes.added, flashBytes: buildRes.flashBytes, ramBytes: buildRes.ramBytes }));

    // 2. Chrome 3 viewports UI verification
    const wsUrl = await waitCdp(cdpPort);
    session = await openSession(wsUrl);
    const { call, evalJs, events } = session;

    for (const [vw, vh] of [[1400, 900], [1024, 768], [390, 844]]) {
      events.length = 0;
      await call("Emulation.setDeviceMetricsOverride", { width: vw, height: vh, deviceScaleFactor: 1, mobile: vw <= 420 });
      await call("Page.navigate", { url: baseUrl });
      await new Promise((r) => setTimeout(r, 400));
      const info = await evalJs(`(() => ({
        overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        songItems: document.querySelectorAll(".song-item").length,
      }))()`);
      const pageErrs = events.filter((e) => e.method === "Runtime.exceptionThrown");
      const consoleErrs = events.filter(
        (e) =>
          (e.method === "Runtime.consoleAPICalled" && e.params?.type === "error") ||
          (e.method === "Log.entryAdded" && e.params?.entry?.level === "error")
      );
      const extReqs = events
        .filter((e) => e.method === "Network.requestWillBeSent")
        .map((e) => e.params.request.url)
        .filter((u) => !u.startsWith(baseUrl) && !u.startsWith("data:") && !u.startsWith("blob:"));
      assert.equal(info.overflowX <= 0, true, `${vw}px overflowX=${info.overflowX}`);
      assert.equal(info.songItems, 2, `${vw}px expected 2 demo songs`);
      assert.equal(pageErrs.length, 0, `${vw}px JS errors`);
      assert.equal(consoleErrs.length, 0, `${vw}px console errors`);
      assert.equal(extReqs.length, 0, `${vw}px external reqs: ${extReqs}`);
    }
    console.log("CHROME_VIEWPORTS_3_OK");

    runHygieneAudit();
    console.log("HYGIENE_OK");
  } finally {
    try { session?.ws?.close(); } catch {}
    try { chrome.kill("SIGKILL"); } catch {}
    try { srvChild.kill("SIGTERM"); } catch {}
    fs.rmSync(tmpProfile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

main().catch((err) => {
  console.error("VERIFY_MML_PLAYER_FAILED:", err);
  process.exit(1);
});
