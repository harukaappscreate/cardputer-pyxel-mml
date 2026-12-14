# Cardputer-Adv Pyxel MML Player

M5Stack の小さなキーボード付きコンピュータ **Cardputer-Adv** で、Pyxel の音（MML）を鳴らすプレイヤーです。

- Pyxel 3.0.5 と同じ書き方の MML を、Cardputer-Adv のスピーカーとイヤホン端子で鳴らします
- 最大 24 チャンネル。拡張音色（`@4` 以降）、`@ENV`・`@VIB`・`@GLI` も鳴ります
- Mac のブラウザで動く「スタジオ」に曲のファイルを入れると、そのまま Cardputer-Adv に書き込めます
- 入れられる曲：[Pyxel MIDI to MML](https://github.com/harukaappscreate/pyxel-midi-to-mml) で書き出した `.py`、MIDI（`.mid`）、`.s3m`、MML のテキスト
- デモ曲 2 曲（NEON DRIFT、SKYLINE PULSE）は、このプレイヤーのために作ったオリジナルです

![スタジオの画面](images/studio.png)

## 要るもの

- M5Stack **Cardputer-Adv** と USB-C ケーブル
- **Mac**（ポートの探し方と起動スクリプトが Mac 用です）
- [Node.js](https://nodejs.org/)
- [arduino-cli](https://arduino.github.io/arduino-cli/) と、M5Stack のボード一式・ライブラリ

arduino-cli を入れたあと、ターミナルで 1 回だけ次を実行します。

```sh
arduino-cli config init
arduino-cli config add board_manager.additional_urls https://static-cdn.m5stack.com/resource/arduino/package_m5stack_index.json
arduino-cli core update-index
arduino-cli core install m5stack:esp32
arduino-cli lib install M5Cardputer
```

## 使い方

1. `Web起動.command` をダブルクリックします（ターミナルなら `./start_web.sh`）。ブラウザで `http://127.0.0.1:8773` が開きます
   - ダブルクリックで起動して、書き込むときに「M5Cardputer.h: No such file or directory」と出たら、ターミナルでこのフォルダに移り、`./start_web.sh` で起動してください（ターミナルに「書類」フォルダを見る許可がないと、arduino-cli がライブラリを見つけられないことがあります）
   - スタジオを止めるときは、ターミナルで `Control + C` を押します。止めずにもう一度起動すると「ポート 8773 はもう使われています」と出ます
2. 曲のファイルをドロップします。「▶ 試聴」で、書き込む前に音を聞けます
3. Cardputer-Adv を書き込みモードにして Mac につなぎます（電源を切る → `G0` ボタンを押しながら USB-C をつなぐ → 1〜2 秒後に離す）
4. 「ポートを探す」→「Cardputer-Adv に書き込む」を押します。書き込みには少し時間がかかります
5. 終わったら USB を抜いて電源を入れると、曲が鳴ります

書き込むたびに、`cardputer_mml_player/songs_data.h` が今のプレイリストで作り直されます。曲のデータは 640 KB まで入ります。

## 操作（Cardputer-Adv）

| キー | 動作 |
|---|---|
| `Space` | 再生 / 一時停止（くり返し OFF で曲が終わると、最初に戻って止まる） |
| `N` / `P`（`/` / `,` でも） | 次の曲 / 前の曲 |
| `1`〜`9` | チャンネル 1〜9 の消音を切り替える |
| `0` / `A` | 消音をすべて戻す |
| `L` | くり返し ON / OFF（はじめは ON） |
| `Tab` | トラッカー表示 ↔ 波形の表示 |
| `-` / `=` | 音量を下げる / 上げる |
| `G0` ボタン | 今の曲を最初から |
| `` ` ``（左上） | 画面を 180° 回す |

## 注意

- 非公式です。Pyxel や M5Stack の公式のものではありません。
- 無保証です。自己責任でお使いください。書き込むと、Cardputer-Adv の今のファームは置き換わります。元に戻すときは、M5Burner などで M5Stack の公式ファームを書き直してください
- 曲の権利は、元の曲の作者のものです。人の曲を変換して配るときは、元の曲の決まりを確かめてください。`.s3m` を「完全純 MML」などで変換すると、元の曲の音の波形もそのまま入ります
- くり返し ON のとき、チャンネルはそれぞれの長さでくり返します（Pyxel と同じ）
- 音が重い曲は、画面上の `C:` の数字（音の計算の重さ）が大きくなります

## 確かめたこと

- 実機の音のコードを PC 用に組み立ててデモ 2 曲などを鳴らし、スタジオの試聴（Pyxel MIDI to MML と同じ音のエンジン）と比べて、音量の差が 0.02 dB、音の大きさの動きの相関 0.997 以上
- テンポの遅い曲（T60）と、自動グライド（`@GLI` の `*`）を含む曲のデータが、範囲の外の数を含まずに作れること
- 別のウェブページからスタジオを操作できないこと
- 作者の Cardputer-Adv で、曲が正しいテンポで鳴ること

確かめ方は `verify/` に入っています（Node.js、arduino-cli、Google Chrome で動きます）。

```sh
node verify/verify_mml_player.cjs
```

## ライセンス

- このプレイヤーのコードは MIT License です（`LICENSE`、Copyright (c) 2026 haruka_apps）。
- 音の作りは Pyxel 3.0.5（MIT License、Copyright (c) 2018-2026 Takashi Kitao）に合わせています。曲の変換と試聴には、Pyxel MIDI to MML（MIT、同じ作者）のファイルを `vendor/` にそのまま入れて使っています。詳しくは `THIRD_PARTY_NOTICES.md` を見てください。
- Pyxel と M5Stack の公式のものではありません。

---

## English

A player for **M5Stack Cardputer-Adv** that plays Pyxel MML (Pyxel 3.0.5 compatible) on the built-in speaker and headphone jack. Up to 24 channels, extended tones (`@4`+), `@ENV`, `@VIB` and `@GLI`.

- A small studio runs in your browser on a Mac: drop a `.py` exported by [Pyxel MIDI to MML](https://github.com/harukaappscreate/pyxel-midi-to-mml), a `.mid`, a `.s3m` or MML text, preview it, and write it to the Cardputer-Adv.
- Needs a Mac, Node.js, arduino-cli, the M5Stack board package (`m5stack:esp32`) and the M5Cardputer library.
- The two demo songs are original.

License: MIT (Copyright (c) 2026 haruka_apps). The sound follows Pyxel 3.0.5 (MIT, Takashi Kitao). Four unchanged files from Pyxel MIDI to MML (MIT, same author) are in `vendor/`. See `THIRD_PARTY_NOTICES.md`. Not an official Pyxel or M5Stack product. No warranty; use at your own risk. Flashing replaces the current Cardputer-Adv firmware; to go back, write the official M5Stack firmware with M5Burner or similar.
