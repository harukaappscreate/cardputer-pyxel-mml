(() => {
  const dropZone = document.getElementById("drop-zone");
  const fileInput = document.getElementById("file-input");
  const s3mMode = document.getElementById("s3m-mode");
  const chBudget = document.getElementById("ch-budget");
  const pasteName = document.getElementById("paste-name");
  const pasteMml = document.getElementById("paste-mml");
  const btnAddText = document.getElementById("btn-add-text");
  const btnReset = document.getElementById("btn-reset");
  const songList = document.getElementById("song-list");
  const previewAudio = document.getElementById("preview-audio");
  const budgetText = document.getElementById("budget-text");
  const budgetFill = document.getElementById("budget-fill");
  const portSelect = document.getElementById("port-select");
  const portPill = document.getElementById("port-pill");
  const flashPill = document.getElementById("flash-pill");
  const btnScan = document.getElementById("btn-scan");
  const btnBuild = document.getElementById("btn-build");
  const btnUpload = document.getElementById("btn-upload");
  const cliLog = document.getElementById("cli-log");

  function arrayBufferToBase64(buf) {
    const bytes = new Uint8Array(buf);
    let bin = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  function renderPorts(ports) {
    portSelect.innerHTML = "";
    if (!ports || ports.length === 0) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "(USB ポート未検出 — G0押しながら接続)";
      portSelect.appendChild(opt);
      portPill.textContent = "USB 未検出";
      portPill.className = "pill pill-warn";
    } else {
      for (const p of ports) {
        const opt = document.createElement("option");
        opt.value = p;
        opt.textContent = p;
        portSelect.appendChild(opt);
      }
      portPill.textContent = `USB OK (${ports[0].replace("/dev/", "")})`;
      portPill.className = "pill pill-ok";
    }
  }

  function renderSongs(songs, totalBytes, budgetBytes) {
    const kb = (totalBytes / 1024).toFixed(1);
    const maxKb = Math.round(budgetBytes / 1024);
    budgetText.textContent = `${kb} / ${maxKb} KB`;
    flashPill.textContent = `曲データ ${kb} KB`;
    budgetFill.style.width = `${Math.min(100, (totalBytes / budgetBytes) * 100).toFixed(1)}%`;

    songList.innerHTML = "";
    for (const s of songs) {
      const row = document.createElement("div");
      row.className = "song-item";
      const info = document.createElement("div");
      info.className = "song-info";
      info.innerHTML = `<div class="song-title"></div><div class="song-meta"></div>`;
      info.querySelector(".song-title").textContent = s.title;
      info.querySelector(".song-meta").textContent = `${s.numCh}ch / ${s.durationSec}s / tones:${s.tonesCount}`;

      const acts = document.createElement("div");
      acts.className = "song-actions";

      const playBtn = document.createElement("button");
      playBtn.type = "button";
      playBtn.className = "btn btn-sec";
      playBtn.textContent = "▶ 試聴";
      playBtn.addEventListener("click", () => {
        previewAudio.src = `/api/preview/${encodeURIComponent(s.id)}?t=${Date.now()}`;
        previewAudio.play().catch(() => {});
      });

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "btn btn-sec";
      delBtn.textContent = "削除";
      delBtn.disabled = songs.length <= 1;
      delBtn.addEventListener("click", async () => {
        const r = await fetch("/api/remove-song", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: s.id }),
        });
        const d = await r.json();
        if (d.ok) renderSongs(d.songs, d.totalBytes, d.budgetBytes);
      });

      acts.append(playBtn, delBtn);
      row.append(info, acts);
      songList.appendChild(row);
    }
  }

  async function refreshStatus() {
    const r = await fetch("/api/status");
    const d = await r.json();
    if (d.ok) {
      renderPorts(d.ports);
      renderSongs(d.songs, d.totalBytes, d.budgetBytes);
    }
  }

  async function addFile(file) {
    cliLog.textContent = `${file.name} を変換・波形パッキング中...`;
    const buf = await file.arrayBuffer();
    const r = await fetch("/api/add-song", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fileName: file.name,
        base64: arrayBufferToBase64(buf),
        s3mMode: s3mMode.value,
        channelBudget: Number(chBudget.value),
      }),
    });
    const d = await r.json();
    if (d.ok) {
      renderSongs(d.songs, d.totalBytes, d.budgetBytes);
      cliLog.textContent = `追加完了: ${d.added.title} (${d.added.numCh}ch, ${d.added.durationSec}s, tones=${d.added.tonesCount})`;
    } else {
      cliLog.textContent = `追加エラー: ${d.error}`;
    }
  }

  dropZone.addEventListener("dragover", (e) => { e.preventDefault(); dropZone.classList.add("drag"); });
  dropZone.addEventListener("dragleave", () => dropZone.classList.remove("drag"));
  dropZone.addEventListener("drop", (e) => {
    e.preventDefault();
    dropZone.classList.remove("drag");
    const f = e.dataTransfer?.files?.[0];
    if (f) addFile(f);
  });
  fileInput.addEventListener("change", () => {
    const f = fileInput.files?.[0];
    if (f) addFile(f);
    fileInput.value = "";
  });

  btnAddText.addEventListener("click", async () => {
    const txt = pasteMml.value.trim();
    if (!txt) return;
    const isPy = /pyxel\.sounds\[\d+\]\.mml\(/.test(txt);
    const fname = (pasteName.value.trim() || "MML SONG") + (isPy ? ".py" : ".mml");
    const r = await fetch("/api/add-song", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileName: fname, text: txt }),
    });
    const d = await r.json();
    if (d.ok) {
      renderSongs(d.songs, d.totalBytes, d.budgetBytes);
      cliLog.textContent = `テキストから追加しました: ${d.added.title} (${d.added.numCh}ch)`;
    } else {
      cliLog.textContent = `エラー: ${d.error}`;
    }
  });

  btnReset.addEventListener("click", async () => {
    const r = await fetch("/api/reset-songs", { method: "POST" });
    const d = await r.json();
    if (d.ok) {
      renderSongs(d.songs, d.totalBytes, d.budgetBytes);
      cliLog.textContent = "オリジナルデモ 2 曲に戻しました。";
    }
  });

  btnScan.addEventListener("click", async () => {
    const r = await fetch("/api/ports");
    const d = await r.json();
    if (d.ok) renderPorts(d.ports);
  });

  function setBusy(flag) {
    btnBuild.disabled = flag;
    btnUpload.disabled = flag;
  }

  btnBuild.addEventListener("click", async () => {
    setBusy(true);
    cliLog.textContent = "songs_data.h を生成して arduino-cli でビルド中...";
    try {
      const r = await fetch("/api/build", { method: "POST" });
      const d = await r.json();
      cliLog.textContent = [d.stdout, d.stderr, d.error].filter(Boolean).join("\n");
    } finally {
      setBusy(false);
    }
  });

  btnUpload.addEventListener("click", async () => {
    const port = portSelect.value;
    if (!port) {
      cliLog.textContent = "先に Cardputer-Adv を接続し「ポートを探す」を押してください（電源 OFF → G0 押しながら USB-C）。";
      return;
    }
    setBusy(true);
    cliLog.textContent = `${port} へコンパイル＆書き込み中...`;
    try {
      const r = await fetch("/api/upload", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ port }),
      });
      const d = await r.json();
      cliLog.textContent = [d.stdout, d.stderr, d.error].filter(Boolean).join("\n");
    } finally {
      setBusy(false);
    }
  });

  refreshStatus();
})();
