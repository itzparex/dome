# E2E Spoken Voiceover Audio Provenance

All voiceover audio fixtures in `src/e2e/fixtures/` are real human English speech trimmed strictly from verified Public Domain recordings. No `/usr/bin/say`, synthetic tone generators, `anullsrc`, or commercial TTS engines are used.

## Source Recordings

### 1. `jfk.wav` (John F. Kennedy Inaugural Address excerpt)
- **Source URL:** `https://raw.githubusercontent.com/ggml-org/whisper.cpp/master/samples/jfk.wav`
- **Speaker:** President John F. Kennedy (January 20, 1961 inaugural address)
- **License / Status:** U.S. Federal Government Work — Public Domain (`17 U.S.C. § 105`)
- **Format:** `wav`, `pcm_s16le`, `16000 Hz`, mono, `11.000000 s`
- **SHA-256:** `59dfb9a4acb36fe2a2affc14bacbee2920ff435cb13cc314a08c13f66ba7860e`

### 2. `librivox-arow.mp3` -> `librivox-passage.wav` (Sun Tzu, *The Art of War*)
- **Source URL:** `https://archive.org/download/art_of_war_librivox/art_of_war_01-02_sun_tzu_64kb.mp3`
- **Speaker:** Moira Fogarty (LibriVox recording of Lionel Giles's public domain translation)
- **License / Status:** Public Domain (`http://creativecommons.org/licenses/publicdomain/`)
- **Original MP3 SHA-256 (`librivox-arow.mp3`):** `0849f5ce3621f2049b47513dbf37e883ce2b5c04ef4a14797a89ae527fa2125b`
- **Extracted 30 s Passage WAV (`librivox-passage.wav`, from `00:00:16` of `librivox-arow.mp3`):** `667631e670282216469f1926c969a787fd992d20e75cd2d11f167cd7df6cda01`

---

## Derived Fixtures

### `vo-c4-speech-1.wav`
- **Derived from:** `jfk.wav` (`59dfb9a4acb36fe2a2affc14bacbee2920ff435cb13cc314a08c13f66ba7860e`)
- **Spoken transcript:** `"And so my fellow Americans,"`
- **Exact `ffmpeg` command:**
  ```bash
  ffmpeg -v error -y -i jfk.wav \
    -af "atrim=0.25:2.25,asetpts=PTS-STARTPTS,aresample=48000" \
    -ac 1 -ar 48000 -c:a pcm_s16le \
    src/e2e/fixtures/vo-c4-speech-1.wav
  ```
- **Format:** `wav`, `pcm_s16le`, `48000 Hz`, mono, `2.000000 s` (`96000` samples, `192078` bytes)
- **Measured `volumedetect`:** `mean_volume: -13.1 dB`, `max_volume: -2.1 dB`
- **Lead-in & onset:** `0–70 ms` quiet floor (~`-42 dB`), speech onset crisp at `~70–80 ms` (`-34.5 dB` -> `-20.4 dB` -> `-12.0 dB`)
- **SHA-256:** `b3b81ddfcae9e14f66b7fce430e6b0c76ea509ebcca00a6dd57bd1d47d1325bf`

### `vo-c4-speech-2.wav`
- **Derived from:** `librivox-passage.wav` (`667631e670282216469f1926c969a787fd992d20e75cd2d11f167cd7df6cda01`), corresponding to `23.04–24.69 s` in `librivox-arow.mp3` (`0849f5ce3621f2049b47513dbf37e883ce2b5c04ef4a14797a89ae527fa2125b`)
- **Spoken transcript:** `"Laying plans."` (from `"Part 1, Laying Plans."`)
- **Exact `ffmpeg` command:**
  ```bash
  ffmpeg -v error -y -i librivox-passage.wav \
    -af "highpass=f=120,volume=6dB,atrim=7.04:8.69,asetpts=PTS-STARTPTS,aresample=48000" \
    -ac 1 -ar 48000 -c:a pcm_s16le \
    src/e2e/fixtures/vo-c4-speech-2.wav
  ```
  *(Note: `highpass=f=120` removes low-frequency room/tape hum from the vintage recording prior to `atrim`, dropping the lead-in noise floor from `-33 dB` to `-54 dB` without affecting voiceband speech.)*
- **Format:** `wav`, `pcm_s16le`, `48000 Hz`, mono, `1.650000 s` (`79200` samples, `158478` bytes)
- **Measured `volumedetect`:** `mean_volume: -21.7 dB`, `max_volume: -5.3 dB`
- **Lead-in & onset:** `0–70 ms` quiet floor (~`-54 dB`), speech onset crisp at `~70–85 ms` (`-39.8 dB` -> `-27.4 dB` -> `-19.3 dB`)
- **SHA-256:** `1e0241dda27cd0b559ce8578a7ab1ebcdad80c3d3fce6c4f1acc49bd7a6a7740`
