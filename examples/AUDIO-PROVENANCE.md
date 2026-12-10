# Example Audio Provenance

All voiceover files committed under `examples/` contain real, verified Public Domain human English speech — zero synthetic speech, zero `/usr/bin/say`, and zero commercial TTS assets.

## Upstream Public Domain Sources

| Source File | Speaker / Narrator & Title | Origin URL | License | Upstream SHA-256 |
| --- | --- | --- | --- | --- |
| `jfk.wav` | John F. Kennedy, *Inaugural Address* (January 20, 1961) | `https://raw.githubusercontent.com/ggml-org/whisper.cpp/master/samples/jfk.wav` | U.S. Federal Government Public Domain (`17 U.S.C. § 105`) | `59dfb9a4acb36fe2a2affc14bacbee2920ff435cb13cc314a08c13f66ba7860e` |
| `librivox-arow.mp3` | Sun Tzu (*The Art of War*, trans. Lionel Giles), read by Moira Fogarty for LibriVox | `https://archive.org/download/art_of_war_librivox/art_of_war_01-02_sun_tzu_64kb.mp3` | Creative Commons Public Domain Mark 1.0 (`http://creativecommons.org/licenses/publicdomain/`) | `0849f5ce3621f2049b47513dbf37e883ce2b5c04ef4a14797a89ae527fa2125b` |

## Committed Example Audio Files

### 1. `examples/screen-share-promo/vo-promo.wav`

- **SHA-256:** `eb718d223fc9927063390d6d25b06edd6162657670e910baab28b07a43069a0c`
- **Format / Duration:** `pcm_s16le`, `16000 Hz`, mono, `10.50 s`
- **Bundled Sample Copy:** `resources/sample-project/vo-promo.wav` is an exact byte-identical copy (`eb718d223fc9927063390d6d25b06edd6162657670e910baab28b07a43069a0c`) of `examples/screen-share-promo/vo-promo.wav`.
- **Exact ffmpeg command:**
  ```sh
  ffmpeg -v error -y -i jfk.wav -ss 0.00 -t 10.50 -ar 16000 -ac 1 -c:a pcm_s16le examples/screen-share-promo/vo-promo.wav
  ```
- **Whisper transcript (`whisper-cli -m ggml-base.en.bin -ojf`):**
  - `[00:00.000 --> 00:10.440]` *"And so my fellow Americans, ask not what your country can do for you, ask what you can do for your country."*

### 2. `examples/kinetic-typography/vo-kinetic.wav`

- **SHA-256:** `646d0902bbb4b5fc19ea3756082be94281215eaae179e9766a4abbd182b77ab8`
- **Format / Duration:** `pcm_s16le`, `16000 Hz`, mono, `10.48 s`
- **Exact ffmpeg command:**
  ```sh
  ffmpeg -v error -y -i librivox-arow.mp3 -ss 24.92 -t 10.48 -ar 16000 -ac 1 -c:a pcm_s16le examples/kinetic-typography/vo-kinetic.wav
  ```
- **Whisper transcript (`whisper-cli -m ggml-base.en.bin -ojf`):**
  - `[00:00.000 --> 00:05.560]` *"Sun Tzu said, \"The art of war is of vital importance to the state."*
  - `[00:05.560 --> 00:10.560]` *"It is a matter of life and death, a road either to safety or to breathe.\""* *(Lionel Giles translation: "a road either to safety or to ruin")*

### 3. `examples/aroll-broll-captions/vo-host.wav`

- **SHA-256:** `d741883bc16cca08b14d1c3546419bf284591844329a16008b4671da36ed9066`
- **Format / Duration:** `pcm_s16le`, `16000 Hz`, mono, `9.35 s`
- **Exact ffmpeg command:**
  ```sh
  ffmpeg -v error -y -i librivox-arow.mp3 -ss 35.60 -t 9.35 -ar 16000 -ac 1 -c:a pcm_s16le examples/aroll-broll-captions/vo-host.wav
  ```
- **Whisper transcript (`whisper-cli -m ggml-base.en.bin -ojf`):**
  - `[00:00.000 --> 00:06.180]` *"Hence, it is a subject of inquiry which can, on no account, be neglected."*
  - `[00:06.180 --> 00:09.420]` *"The Art of War, then, is governed by five constant factors."*
