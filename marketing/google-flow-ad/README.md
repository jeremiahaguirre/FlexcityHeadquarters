# Google Flow ad kit (20 seconds)

A ready-to-use kit for making a 20-second FlexcityHeadquarters ad in Google Flow (Veo), in English and
Canadian French, at 16:9 and 9:16.

## What's here

| Path | What it is |
| --- | --- |
| `PROMPT.md` | The full package: concept, a 20.0 s shot list, copy-and-paste Flow prompts, the EN and FR voiceover, supers and end card, music, variants, Flow tips, and a claims checklist with sources |
| `screenshots/` | Fresh captures from the app's demo (fictional "City of Lakeview (demo)", sample people only), light mode, demo banner hidden. `*-9x16.png` are 1080×1920, `*-16x9.png` are 1920×1080, and `*-fr.png` are the French screens |
| `capture.cjs` | The Playwright script that made the screenshots, so they can be retaken after the app changes |

Screens: `01-punch-in` (slide to clock in), `02-schedule` (phone) and `02-schedule-builder` (laptop),
`03-working-alone`, `04-approvals`, `05-payroll`, `05-hr-overview` and `05-pay-statement`, and
`06-bilingual-sign-in` (EN and FR, with the sample city's logo).

## The rendered "hook" cut (`render/`)

Ready-to-post 20.0 s masters, made without Flow: a brand-first motion-graphics cut built from real
captures of the demo, with a finished ElevenLabs voiceover and music mix. It follows its own storyboard
(not the shot list in `PROMPT.md`):

1. **Hook (0–4 s).** A desk piling up from frame 0, on the music's eighth notes, with chat notifications,
   a "#REF!" cell, a crossed-out printout, sticky notes and a broken spreadsheet (one light direction, soft
   shadows, paper grain), around the question "Still juggling shifts by text, paper and spreadsheet?",
   whose first words are lit from frame 0 and the rest light up on the voice.
2. **Reveal.** On the beat, the desk is masked down into the FH mark on a mist field, tints to brand teal
   and hands over to the mark in a 3-frame dissolve; one light sweep, and the wordmark lands on "Flexcity
   Headquarters".
3. **What it is.** Left-aligned supers, each over the real control it names, about 1.25 s per beat: the
   schedule grid, the slide-to-clock-in control (dragged across in 0.82 s, frames captured mid-drag, its
   tick held before the cut), the payroll provider export (ADP picked, "Build and download"), the city's
   own crest and name beside FH in the app's header for "Built for Canadian cities", the language switch
   changing language, and three phone screens. The French cuts are captured from the demo in French,
   with the sample city's announcements, sites and name in French.
4. **Motto.** "Every shift. Every site. One HQ.", centred; "One HQ." is the film's only lime accent.
5. **End card.** Lockup in a 130 ms stagger; the button lands on "Try" / "Essayez" with one arrow nudge,
   then the card is perfectly still for the last 2.5 s or more while the music lands its final hit.

Craft rules the stage follows: every cut lands on the music's eighth-note grid (120 bpm, measured from
`voiceover/music.mp3`), rounded to a whole frame so cuts are clean; expo out for type and object entrances,
cubic in-out over 0.8 s for camera pushes, no linear tweens, no overshoot, no loops; each product beat
settles and holds before its cut; true shutter motion blur on fast moves; one type
scale with -0.02em display tracking; the 9:16 cuts are laid out on their own with key text between
y 269 and 1536 (the top 14% and bottom 20% stay clear for the platforms' UI). No job titles or role
cards in the copy.

| Path | What it is |
| --- | --- |
| `render/FH-ad-{EN,FR}-{16x9,9x16}.mp4` | The four cuts: 1920×1080 or 1080×1920, 30 fps, H.264 yuv420p, +faststart, AAC 160k 48 kHz stereo, and the captions as a mov_text subtitle track |
| `render/FH-ad-{EN,FR}.srt`, `.vtt` | Captions of the spoken script (SRT for Meta and LinkedIn uploads, WebVTT for the web): cues by breath, 17 characters per second at most, at least 67 ms apart. `render/captions.py` writes both |
| `render/FH-ad-*-contact.png` | Contact sheets, one frame per second (t = k + 0.27 s) |
| `render/ad.html` | The stage: one deterministic HTML/CSS page per cut (`?lang=en\|fr&ar=16x9\|9x16`); word times, beat grid, type scale and motion-blur windows are all in it |
| `render/assets/` | Hi-res captures the stage pushes in on (desktop pages at 3×, phone close-ups at 6×, the slide control frame by frame), EN and FR |
| `render/capture-assets.cjs` | Retakes `render/assets/` from the demo build (`ONLY=slide,signin` for some) |
| `render/render.cjs`, `render/accumulate.py` | Steps the stage frame by frame in headless Chromium and pipes it to ffmpeg with the mix and captions. Fast moves get a true 180° shutter: 12, 16 or 32 evenly weighted sub-frames, averaged by `accumulate.py` (numpy, Pillow), never reaching across a cut |
| `render/build.sh` | Rebuilds all four cuts, their contact sheets, and checks them with ffprobe |
| `render/voiceover/` | Voice takes, music, the two final mixes and `TIMINGS.md` (see its README) |

## Rebuilding the four MP4s and the captions

Everything in `render/` can be rebuilt from the files in this folder plus two from the repo
(`brand/fh-mark.svg` and the site font `apps/web/src/fonts/plus-jakarta-sans-latin-wght-normal.woff2`).
Run the steps from the repository root, in this order. Each step overwrites its outputs in place.

**What you need:** the repo's dependencies (`npm ci`, which brings Playwright; Node 26 per `.nvmrc`),
Playwright's Chromium, ffmpeg (6.1 was used), and Python 3 with numpy and Pillow. You also need these
fonts installed for the spreadsheet look in the hook: Carlito and Liberation Sans (Debian/Ubuntu
packages `fonts-crosextra-carlito` and `fonts-liberation`). The contact sheets also need Inter
(`fonts-inter`).

The scripts look for Chromium at `/opt/pw-browsers/chromium`; set `CHROMIUM=/path/to/chrome` to use
another.

1. **Captions**: `FH-ad-EN.srt`, `FH-ad-EN.vtt`, `FH-ad-FR.srt` and `FH-ad-FR.vtt`, English and French,
   timed from `voiceover/TIMINGS.md`:

   ```bash
   python3 marketing/google-flow-ad/render/captions.py marketing/google-flow-ad/render
   ```

   It prints each cue with its reading speed. It stops with an error if a cue goes over 17 characters
   per second, or if two cues are less than 67 ms apart.

2. **Audio mixes**: `voiceover/mix-en.wav` and `voiceover/mix-fr.wav`, from the voice takes and the music.
   This step is only needed if a stem changed:

   ```bash
   python3 marketing/google-flow-ad/render/voiceover/mix.py        # or: mix.py en  /  mix.py fr
   ```

3. **The four cuts**: `FH-ad-EN-16x9.mp4`, `FH-ad-EN-9x16.mp4`, `FH-ad-FR-16x9.mp4` and
   `FH-ad-FR-9x16.mp4`, with their contact sheets and an ffprobe check that each is 20.0 s. This takes
   about 75 minutes for all four on 4 cores:

   ```bash
   bash marketing/google-flow-ad/render/build.sh                 # all four cuts
   ONLY="fr-9x16" bash marketing/google-flow-ad/render/build.sh  # one cut
   CRF=16 bash marketing/google-flow-ad/render/build.sh          # higher quality (default 18)
   ```

   The captions from step 1 and the mixes from step 2 are muxed into each MP4. Run those steps first
   whenever the timings change.

Checked on 2026-12-01 from this folder:
- `captions.py` and `mix.py` rebuild the committed captions and mixes byte for byte.
- `ad.html` loads and draws every cut with no page errors, matching the masters frame for frame
  (one frame checked per cut).

The committed MP4s are the QA-approved masters, so the full 75-minute render was not re-run.

**Web encodes:** the site's clips (`apps/site/public/clips/ad-{en,fr}-{16x9,9x16}.mp4`) are made
from these masters with ffmpeg:
- 1280x720 or 720x1280, Lanczos scaling;
- `libx264 -profile:v high -level 3.1 -preset slow -crf 25 -pix_fmt yuv420p`;
- `-c:a aac -b:a 128k -ac 2 -movflags +faststart -map_metadata -1 -sn -dn`.

The site's posters are frames at 19.5 s, encoded with `-q:v 5`, and its VTTs are copied unchanged.

To retake the assets, serve the demo build as below on port 3310, then
`node marketing/google-flow-ad/render/capture-assets.cjs`, and look at every image before committing.
Before posting, watch each cut once with sound.

## Sources and licences

Every asset in this folder, and where it came from:

| Asset | Source | Licence or terms |
| --- | --- | --- |
| `screenshots/`, `render/assets/` | Captured by `capture.cjs` and `render/capture-assets.cjs` from FH's own static demo build. The city is the fictional "City of Lakeview (demo)" with invented people. | FH's own product screens. No third-party content. |
| The sample city's crest (in `cobrand*.png`, `signin*.png` and the sign-in screenshots) | The demo's placeholder emblem (`apps/web/scripts/demo-city-logo.png`, `apps/web/src/lib/demoLogo.ts`) | FH's own. It is not any real city's crest. |
| The FH mark and wordmark | `brand/fh-mark.svg` (see `brand/README.md`) | FH's own brand. |
| Plus Jakarta Sans, the ad's type | `apps/web/src/fonts/plus-jakarta-sans-latin-wght-normal.woff2`, the font the app and site use | SIL Open Font License 1.1 (`apps/web/src/fonts/OFL.txt`) |
| Carlito and Liberation Sans, the spreadsheet in the hook | System fonts, not committed | SIL Open Font License 1.1 |
| Inter, the time labels on the contact sheets only | System font, not committed | SIL Open Font License 1.1 |
| `render/voiceover/vo-en.mp3`, `vo-fr.mp3` | Generated with ElevenLabs text to speech, model `eleven_v4`, using the library voices "Noah - Confident Canadian Narrator" (EN) and "Mathieu – Warm French Canadian Narrator" (FR) | ElevenLabs Terms of Service, under the plan of the account that made them. Their free plan has no commercial licence and asks for credit when output is published: the owner confirms that the files were made under a paid plan, or has them made again under one, for the website as well as paid media. |
| `render/voiceover/music.mp3` | Generated with ElevenLabs Music, model `eleven_music_v2_5`, instrumental | ElevenLabs Terms of Service, as above. |
| The name "ADP", in the payroll export scene | Text on FH's own screen: the export format picked | A trademark of ADP, Inc., used only to name the format. No logo, and no partnership or endorsement is claimed. The owner confirms this use before the ad runs as paid media. |
| `render/voiceover/mix-*.wav`, `render/FH-ad-*.mp4`, `-contact.png`, `.srt` and `.vtt` | Made in this folder by `mix.py`, `build.sh` and `captions.py` from the files above | Same terms as their sources. |

**Not included:** no stock footage, stock photos, third-party music or third-party fonts are in the
kit. The Flow route in `PROMPT.md` would add Veo-generated clips; none are committed here.

**Size:** the kit is about 55 MB (52 MiB, 114 files). The largest file is a 7.6 MB master; nothing is over 20 MB.

## How to use it, in 5 steps

1. **Read `PROMPT.md` sections 2 and 3.** Veo films the people. The real screenshots are cut in
   afterwards, so the app's text is never redrawn by the model.
2. **Make the four characters** (lifeguard, arena operator, parks worker, HR manager) as reference
   images. Add them to Flow as ingredients.
3. **Generate clips A–D in Flow** with the prompts in section 3.1, once in 16:9 and once in 9:16. Make
   2–4 takes each and keep the best. Download the MP4s.
4. **Edit in any video editor** following the shot list: trim to the timings, drop in the screenshots,
   add the voiceover (section 4), supers, music and end card (sections 4–5). Use the `-fr` screens for
   the French cut.
5. **Check, then export** four masters (EN and FR, at 16:9 and 9:16). Tick every row of the claims
   checklist (section 8) before the ad goes out, and update the end-card web address once the site has
   its own domain.

## Retaking the screenshots

```bash
npm ci                                   # the lockfile needs npm 11 or later (Node 26 per .nvmrc)
(cd apps/api && npx prisma generate)     # the demo build imports the API's permission types
(cd apps/web && npm run build:demo)      # writes apps/web/out
node apps/web/e2e/serve-demo.cjs 3310 &  # serve it
node marketing/google-flow-ad/capture.cjs   # ONLY=01-punch-in,03-working-alone to redo some
```

The script launches Chromium from `/opt/pw-browsers/chromium` (override with `CHROMIUM=`). Look at every
new image before committing: sample names only, no spinners and no broken layouts.
