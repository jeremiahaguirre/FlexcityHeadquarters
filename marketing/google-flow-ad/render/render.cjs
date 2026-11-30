// Renders one cut of the 20.0 s ad: node render.cjs <en|fr> <16x9|9x16> <out.mp4> [crf]
// Loads ad.html in headless Chromium and steps window.setTime() through 600 frames (30 fps).
// Motion blur: inside the stage's window.BLUR windows ([from, to, sub-frames]) a frame is the even average of
// 12, 16 or 32 sub-frames spread over a 180-degree shutter (accumulate.py); elsewhere it is one sharp frame.
// A sub-frame never reaches across a scene boundary (window.SEGMENTS, whole frames), so hard cuts stay hard.
// ffmpeg muxes the voice + music mix (voiceover/mix-<lang>.wav) as AAC 160k stereo 48 kHz and the captions
// (FH-ad-<LANG>.srt) as a mov_text subtitle track, and writes H.264 yuv420p with +faststart.
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const [lang = 'en', ar = '16x9', out = `FH-ad-${lang.toUpperCase()}-${ar}.mp4`, crf = '18'] = process.argv.slice(2);
const FPS = 30, DUR = 20, N = FPS * DUR, SHUTTER = 0.5;
const [w, h] = ar === '9x16' ? [1080, 1920] : [1920, 1080];

(async () => {
  const exe = process.env.CHROMIUM || (fs.existsSync('/opt/pw-browsers/chromium') ? '/opt/pw-browsers/chromium' : undefined);
  const browser = await chromium.launch({ executablePath: exe });
  const page = await browser.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: 1 });
  page.on('console', (m) => process.stdout.write(`${lang}-${ar} console: ${m.text()}\n`));
  const url = 'file://' + path.join(__dirname, 'ad.html') + `?lang=${lang}&ar=${ar}`;
  await page.goto(url);
  await page.evaluate(() => window.ready);
  const { BLUR, SEGMENTS } = await page.evaluate(() => ({ BLUR: window.BLUR, SEGMENTS: window.SEGMENTS }));
  const samples = (t) => BLUR.reduce((n, [a, b, k]) => (t >= a - 1 / FPS && t <= b ? Math.max(n, k) : n), 1);
  const segment = (t) => { let i = 0; while (i + 1 < SEGMENTS.length && SEGMENTS[i + 1] <= t + 1e-6) i++; return [SEGMENTS[i], SEGMENTS[i + 1]]; };

  const acc = spawn('python3', [path.join(__dirname, 'accumulate.py')], { stdio: ['pipe', 'pipe', 'inherit'] });
  const LANG3 = lang === 'fr' ? 'fra' : 'eng';
  const ff = spawn('ffmpeg', [
    '-loglevel', 'error', '-y',
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${w}x${h}`, '-framerate', String(FPS), '-i', '-',
    '-i', path.join(__dirname, 'voiceover', `mix-${lang}.wav`),
    '-i', path.join(__dirname, `FH-ad-${lang.toUpperCase()}.srt`),
    '-map', '0:v', '-map', '1:a', '-map', '2:s',
    '-c:v', 'libx264', '-preset', 'slow', '-crf', crf, '-pix_fmt', 'yuv420p', '-r', String(FPS), '-profile:v', 'high',
    '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2',
    '-c:s', 'mov_text', '-metadata:s:s:0', `language=${LANG3}`, '-metadata:s:a:0', `language=${LANG3}`,
    '-t', String(DUR), '-movflags', '+faststart', out,
  ], { stdio: ['pipe', 'inherit', 'inherit'] });
  acc.stdout.pipe(ff.stdin);

  const clip = { x: 0, y: 0, width: w, height: h };
  const send = async (buf) => { if (!acc.stdin.write(buf)) await new Promise((r) => acc.stdin.once('drain', r)); };
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  let blurred = 0;
  for (let i = 0; i < N; i++) {
    const t = i / FPS;
    const n = samples(t);
    const [s0, s1] = segment(t);
    await send(u32(n));
    for (let j = 0; j < n; j++) {
      // centred 180-degree shutter, clamped inside this frame's scene
      const ts = n === 1 ? t : Math.min(s1 - 1e-4, Math.max(s0, t + ((j + 0.5) / n - 0.5) * SHUTTER / FPS));
      await page.evaluate((x) => window.setTime(x), ts);
      const buf = await page.screenshot({ type: 'png', clip });
      await send(u32(buf.length)); await send(buf);
    }
    if (n > 1) blurred++;
    if (i % 100 === 0) process.stdout.write(`${lang}-${ar}: frame ${i}/${N}\n`);
  }
  acc.stdin.end();
  await new Promise((res, rej) => ff.on('close', (c) => (c === 0 ? res() : rej(new Error('ffmpeg exit ' + c)))));
  await browser.close();
  console.log(`wrote ${out} (${blurred} of ${N} frames motion-blurred)`);
})().catch((e) => { console.error(e); process.exit(1); });
