#!/usr/bin/env python3
"""Writes FH-ad-EN/FR .srt and .vtt: cues by breath, <= 17 characters per second, >= 67 ms between cues."""
import sys, os
OUT = sys.argv[1]
CUES = {
    'EN': [
        (0.21, 3.70, ['Still juggling shifts by text,', 'paper and spreadsheet?']),
        (4.16, 5.90, ['Meet Flexcity Headquarters!']),
        (6.30, 9.09, ['Scheduling, time clocks', 'and payroll export,']),
        (9.16, 10.70, ['built for Canadian cities,']),
        (10.77, 13.38, ['in English and French,', 'on any phone.']),
        (13.46, 16.58, ['Every shift. Every site. One HQ.']),
        (16.66, 19.50, ['Try the live demo now!']),
    ],
    'FR': [
        (0.21, 3.70, ['Encore des quarts gérés par texto,', 'papier et chiffrier?']),
        (3.78, 5.95, ['Découvrez Flexcity Headquarters!']),
        (6.27, 8.97, ['Horaires, pointage', 'et exportation de la paie,']),
        (9.04, 11.10, ['conçus pour les villes canadiennes,']),
        (11.17, 13.88, ['en français et en anglais,', 'sur tout téléphone.']),
        (13.95, 17.04, ['Chaque quart. Chaque site. Un seul QG.']),
        (17.11, 19.50, ['Essayez la démo dès maintenant!']),
    ],
}
def ts(t, sep):
    ms = round(t * 1000); return '%02d:%02d:%02d%s%03d' % (ms // 3600000, ms // 60000 % 60, ms // 1000 % 60, sep, ms % 1000)
for lang, cues in CUES.items():
    prev = None
    for a, b, lines in cues:
        cps = len(' '.join(lines)) / (b - a)
        assert cps <= 17.05, (lang, lines, round(cps, 1))
        assert prev is None or a - prev >= 0.066, (lang, lines, a - prev)
        prev = b
        print(lang, '%.2f-%.2f' % (a, b), '%.1f cps' % cps, ' / '.join(lines))
    srt = '\n'.join(f'{i}\n{ts(a, ",")} --> {ts(b, ",")}\n' + '\n'.join(l) + '\n' for i, (a, b, l) in enumerate(cues, 1))
    vtt = 'WEBVTT\n\n' + '\n'.join(f'{i}\n{ts(a, ".")} --> {ts(b, ".")}\n' + '\n'.join(l) + '\n' for i, (a, b, l) in enumerate(cues, 1))
    open(os.path.join(OUT, f'FH-ad-{lang}.srt'), 'w').write(srt)
    open(os.path.join(OUT, f'FH-ad-{lang}.vtt'), 'w').write(vtt)
