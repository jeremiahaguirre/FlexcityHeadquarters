#!/usr/bin/env python3
"""
Builds the final 20.000 s voice + music mixes for the hook ad (mix-en.wav, mix-fr.wav, 48 kHz stereo,
-15 LUFS integrated, true peak <= -1 dBTP) from the stems in this folder:

  python3 mix.py [en|fr ...]        (needs numpy and ffmpeg)

- Voice (vo-<lang>.mp3) starts at +0.10 s. The English take is de-essed: a split-band reduction above
  5.5 kHz, up to 6 dB, only on frames where the band is hot and dominates (the "s" sounds).
- Music (music.mp3, 120 bpm, first beat 0.4747 s): the last bars before the track's ending are repeated
  so the bed carries under the call to action and its final hit lands on the end card (EN 18.46 s,
  FR 18.96 s, on the beat grid), then a 0.5 s tail fade to 20.0 s. Splices are on beats, 15 ms equal-power.
  After the last word the bed rises 6 dB so the hit lands full on the end card.
- The music is first levelled (1 s windows, -6/+4 dB) so its loud sections don't need deeper ducks.
- Ducking: aims for the voice 15 dB over the music on each voiced 100 ms window, but never ducks more than
  15 dB under the bed (median voice over music about 22 dB). Inside a phrase (pauses under 0.40 s EN /
  0.55 s FR bridged) the duck holds across word gaps (the deepest need within +-150 ms), with a 120 ms
  lookahead, 30 ms attack and 250 ms release, so the bed comes up only between phrases, never between
  words. A voiced window is one over -30 dBFS (the voice's speech runs at about -20 dBFS).
"""
import numpy as np, subprocess, sys, os, json, tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
SR = 48000
DUR = 20.0
BEAT = 0.49970
G0 = 0.4747
VOICE_AT = 0.10
END_HIT = {'en': 18.46, 'fr': 18.96}       # where the music's final hit should land
MARGIN_DB = 15.0                           # voice over music on every voiced window
VOICED_DB = -30.0                          # a 100 ms window of the voice stem louder than this is speech
MAX_DUCK = 15.0                            # the duck is never deeper than this (dB under the bed)
BED_DB = -27.0                             # music bed level between phrases (dBFS RMS, before loudness norm)


def load(path, ch):
    raw = subprocess.run(['ffmpeg', '-loglevel', 'error', '-i', path, '-ac', str(ch), '-ar', str(SR), '-f', 'f32le', '-'],
                         capture_output=True, check=True).stdout
    a = np.frombuffer(raw, np.float32).astype(np.float64)
    return a.reshape(-1, ch) if ch > 1 else a


def rms_db(x, win):
    n = int(SR * win); m = len(x) // n
    if x.ndim > 1: x = x.mean(1)
    return 20 * np.log10(np.sqrt((x[:m * n].reshape(m, n) ** 2).mean(1)) + 1e-9)


def deess(v, lo=5500.0, thr_db=-38.0, max_gr=6.0, ratio=0.6):
    """STFT split-band de-esser: reduces the band above `lo` on frames where it is hot and dominant."""
    n, hop = 1024, 256
    win = np.hanning(n + 1)[:-1]
    pad = np.concatenate([np.zeros(n), v, np.zeros(n)])
    frames = np.lib.stride_tricks.sliding_window_view(pad, n)[::hop] * win
    S = np.fft.rfft(frames, axis=1)
    f = np.fft.rfftfreq(n, 1 / SR)
    hb = f >= lo
    hf = 10 * np.log10((np.abs(S[:, hb]) ** 2).sum(1) / n + 1e-12)
    tot = 10 * np.log10((np.abs(S) ** 2).sum(1) / n + 1e-12)
    over = np.clip(hf - thr_db, 0, None) * ratio
    gr = np.where(hf - tot > -6, np.minimum(over, max_gr), 0.0)          # only where the band dominates
    # smooth: fast attack, ~40 ms release
    sm = np.zeros_like(gr); a_rel = np.exp(-hop / SR / 0.04)
    for i in range(len(gr)):
        sm[i] = gr[i] if gr[i] > (sm[i - 1] if i else 0) else (sm[i - 1] * a_rel if i else 0)
    S[:, hb] *= (10 ** (-sm / 20))[:, None]
    out = np.fft.irfft(S, n, axis=1) * win
    y = np.zeros(len(pad)); norm = np.zeros(len(pad))
    for i, fr in enumerate(out):
        y[i * hop:i * hop + n] += fr; norm[i * hop:i * hop + n] += win ** 2
    y = y / np.maximum(norm, 1e-6)
    return y[n:n + len(v)], sm


def splice(parts, xf=0.015):
    """Joins sample ranges of the music with short equal-power crossfades."""
    k = int(SR * xf); out = parts[0].copy()
    for p in parts[1:]:
        t = np.linspace(0, np.pi / 2, k)[:, None]
        out[-k:] = out[-k:] * np.cos(t) + p[:k] * np.sin(t)
        out = np.concatenate([out, p[k:]])
    return out


def music_edit(m, lang):
    end_bar = G0 + 31 * BEAT                                # 15.966 s: the bar where the track starts to end
    L = round((END_HIT[lang] - end_bar) / BEAT) * BEAT      # whole beats to insert (EN 5, FR 6)
    a, b = int(end_bar * SR), int((end_bar - L) * SR)
    edited = splice([m[:a], m[b:a], m[a:]])
    edited = edited[:int(DUR * SR)]
    t = np.arange(len(edited)) / SR
    fade = np.clip((DUR - t) / 0.5, 0, 1) ** 2               # tail fade 19.5 -> 20.0
    return edited * fade[:, None], end_bar + L


# pauses shorter than this stay ducked. EN: 0.40 s, so the bed fills the pause before "Try the live demo";
# FR: 0.55 s, so the motto's three short phrases sit on one steady bed.
GAP = {'en': 0.40, 'fr': 0.55}


def level(m, win=1.0, rng=(-6.0, 4.0)):
    """A slow leveller: rides the music toward an even level (1 s windows, at most -6/+4 dB), so its loud
    sections don't force deeper ducks than its quiet ones."""
    db = rms_db(m, 0.05)
    k = int(win / 0.05)
    p = 10 ** (db / 10)
    sm = 10 * np.log10(np.convolve(p, np.ones(k) / k, mode='same') + 1e-12)
    target = np.percentile(sm[sm > -50], 50)
    g = np.clip(target - sm, *rng)
    g[sm < -50] = 0.0                                    # leave the tail fade alone
    t = np.arange(len(m)) / SR
    return m * (10 ** (np.interp(t, (np.arange(len(g)) + 0.5) * 0.05, g) / 20))[:, None]


def phrases(v_db, win, gap=0.55, thr=-40.0):
    act = v_db > thr
    idx = np.nonzero(act)[0]
    out = []
    for i in idx:
        if out and (i - out[-1][1]) * win <= gap: out[-1][1] = i
        else: out.append([i, i])
    return [(s * win, (e + 1) * win) for s, e in out if (e - s + 1) * win > 0.12]


def mix(lang):
    v = load(os.path.join(HERE, f'vo-{lang}.mp3'), 1)
    if lang == 'en': v, _ = deess(v)
    m = load(os.path.join(HERE, 'music.mp3'), 2)
    m, hit = music_edit(m, lang)
    m = level(m)
    N = int(DUR * SR)
    voice = np.zeros(N); s0 = int(VOICE_AT * SR); voice[s0:s0 + len(v)] = v[:N - s0]
    m = np.pad(m, ((0, max(0, N - len(m))), (0, 0)))[:N]

    # Gain is planned on a 10 ms grid from 100 ms loudness windows (the voice and the bed at its base level).
    H = 0.01
    def slide_db(x):                                     # 100 ms RMS every 10 ms
        p = 10 ** (rms_db(x, H) / 10)
        return 10 * np.log10(np.convolve(p, np.ones(10) / 10, mode='same') + 1e-12)
    mraw = slide_db(m)
    base = BED_DB - np.percentile(mraw[mraw > -60], 75)
    vdb = slide_db(voice)
    req = np.zeros(len(vdb))                             # dB relative to the bed, <= 0
    inside = np.zeros(len(vdb), bool)
    ph = phrases(rms_db(voice, H), H, gap=GAP[lang])
    for (a, b) in ph: inside[int(a / H):int(np.ceil(b / H))] = True
    voiced = vdb > VOICED_DB
    req[voiced] = np.minimum(0, vdb[voiced] - (mraw[voiced] + base) - MARGIN_DB)
    req = np.maximum(req, -MAX_DUCK)
    # inside a phrase the duck holds across word gaps: the deepest need within +-300 ms, never released early
    held = np.array([req[max(0, i - 15):i + 16].min() for i in range(len(req))])
    held[~inside & ~voiced] = 0
    # 120 ms lookahead, then a one-pole smoother: 30 ms attack, 250 ms release (about 0.6 s to settle)
    la = np.array([held[i:i + 13].min() for i in range(len(held))])
    gdb = np.zeros(len(la)); a_att, a_rel = 1 - np.exp(-H / 0.03), 1 - np.exp(-H / 0.25)
    for i in range(len(la)):
        prev = gdb[i - 1] if i else 0.0
        gdb[i] = prev + (la[i] - prev) * (a_att if la[i] < prev else a_rel)
    report = [(round(a, 2), round(b, 2), round(gdb[int(a / H):int(np.ceil(b / H))].min(), 1), round(np.median(gdb[int(a / H):int(np.ceil(b / H))]), 1)) for a, b in ph]
    t = np.arange(N) / SR
    target = base + np.interp(t, (np.arange(len(gdb)) + 0.5) * H, gdb)
    # after the last word the bed comes up 6 dB, so the final hit lands full on the end card
    last = ph[-1][1]
    target += 6.0 * (0.5 - 0.5 * np.cos(np.pi * np.clip((t - last - 0.1) / 0.3, 0, 1)))
    mus = m * (10 ** (target / 20))[:, None]
    out = mus + voice[:, None]
    return out, voice, mus, report, hit


def loudnorm(x, lang):
    tmp = os.path.join(tempfile.gettempdir(), f'mix-{lang}-pre.wav')
    write(tmp, x)
    meas = subprocess.run(['ffmpeg', '-hide_banner', '-i', tmp, '-af', 'loudnorm=I=-15:TP=-1.5:LRA=11:print_format=json', '-f', 'null', '-'],
                          capture_output=True, text=True).stderr
    j = json.loads(meas[meas.rindex('{'):meas.rindex('}') + 1])
    out = os.path.join(HERE, f'mix-{lang}.wav')
    af = (f"loudnorm=I=-15:TP=-1.5:LRA=11:measured_I={j['input_i']}:measured_TP={j['input_tp']}:measured_LRA={j['input_lra']}"
          f":measured_thresh={j['input_thresh']}:offset={j['target_offset']}:linear=true,aresample=48000")
    subprocess.run(['ffmpeg', '-loglevel', 'error', '-y', '-i', tmp, '-af', af, '-t', str(DUR), '-c:a', 'pcm_s16le', out], check=True)
    os.remove(tmp)
    return out


def write(path, x):
    x = np.clip(x, -1, 1).astype(np.float32)
    subprocess.run(['ffmpeg', '-loglevel', 'error', '-y', '-f', 'f32le', '-ar', str(SR), '-ac', '2', '-i', '-', '-c:a', 'pcm_f32le', path],
                   input=x.tobytes(), check=True)


if __name__ == '__main__':
    for lang in (sys.argv[1:] or ['en', 'fr']):
        out, voice, mus, report, hit = mix(lang)
        path = loudnorm(out, lang)
        print(lang, 'phrases (start, end, deepest and median duck in dB):', report)
        print(lang, 'music final hit at %.3f s ->' % hit, path)
