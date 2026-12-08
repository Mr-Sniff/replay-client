# Word-sync aligner benchmark

Generated 2026-12-08T02:58:16Z by `tools/wordsync/bench/score.py`. Raw alignments, no holds/overlap/min-length post-processing.

Metrics are means per variant. Line MAD = median |line shift - median shift|; lines off = share of lines more than 500 ms from the median; Whisper = share of words of 3+ letters Whisper heard within 0.5 s; <80 ms / >3 s = share of words with implausible durations.

## All songs

| Variant | Songs | Line MAD (ms) | Lines off (>500 ms) | Whisper mix | Whisper vocals | <80 ms | >3 s | Mean conf | Runtime (s) |
|---|---|---|---|---|---|---|---|---|---|
| lang-demucs | 20 | 183 | 11.5% | 17.4% | 58.5% | 12.2% | 1.4% | -1.960 | 18 |
| lang-roformer | 19 | 171 | 8.9% | 17.4% | 57.9% | 11.6% | 1.5% | -1.921 | 18 |
| mms-demucs | 20 | 181 | 13.1% | 16.9% | 58.6% | 9.5% | 1.8% | 0.338 | 18 |
| mms-roformer | 19 | 165 | 10.3% | 17.1% | 57.6% | 9.8% | 2.2% | 0.361 | 18 |
| qwen-demucs | 12 | 197 | 11.5% | 28.5% | 63.2% | 13.5% | 1.1% | 0.000 | 12 |

## English songs

| Variant | Songs | Line MAD (ms) | Lines off (>500 ms) | Whisper mix | Whisper vocals | <80 ms | >3 s | Mean conf | Runtime (s) |
|---|---|---|---|---|---|---|---|---|---|
| lang-demucs | 12 | 158 | 9.3% | 27.6% | 61.2% | 15.2% | 0.5% | -2.409 | 20 |
| lang-roformer | 12 | 173 | 9.0% | 27.6% | 61.0% | 14.4% | 0.7% | -2.373 | 20 |
| mms-demucs | 12 | 138 | 9.2% | 26.8% | 61.8% | 12.9% | 1.0% | 0.303 | 20 |
| mms-roformer | 12 | 144 | 8.6% | 27.1% | 60.9% | 13.5% | 1.3% | 0.326 | 20 |
| qwen-demucs | 12 | 197 | 11.5% | 28.5% | 63.2% | 13.5% | 1.1% | 0.000 | 12 |

## Swedish songs

| Variant | Songs | Line MAD (ms) | Lines off (>500 ms) | Whisper mix | Whisper vocals | <80 ms | >3 s | Mean conf | Runtime (s) |
|---|---|---|---|---|---|---|---|---|---|
| lang-demucs | 8 | 219 | 14.7% | 0.0% | 54.4% | 7.7% | 2.6% | -1.285 | 16 |
| lang-roformer | 7 | 167 | 8.7% | 0.0% | 52.5% | 6.8% | 2.9% | -1.145 | 16 |
| mms-demucs | 8 | 247 | 19.0% | 0.0% | 53.8% | 4.4% | 3.0% | 0.390 | 16 |
| mms-roformer | 7 | 202 | 13.1% | 0.0% | 52.0% | 3.5% | 3.6% | 0.421 | 16 |
| qwen-demucs | 0 | — | — | — | — | — | — | — | — |

## Per song

| Variant | Song | Lang | Line MAD (ms) | Lines off (>500 ms) | Whisper mix | Whisper vocals | <80 ms | >3 s | Mean conf | Runtime (s) |
|---|---|---|---|---|---|---|---|---|---|---|
| lang-demucs | [ingenting] - Dina Händer Är Fulla Av Blommor | sv | 160 | 0.0% | 0.0% | 39.8% | 7.5% | 6.0% | -1.143 | 26 |
| lang-demucs | Veronica Maggio - V för Vendetta | sv | 146 | 2.3% | 0.0% | 63.0% | 5.9% | 0.5% | -1.262 | 14 |
| lang-demucs | Död Mark - Jägarstyle | sv | 128 | 3.4% | 0.0% | 54.4% | 10.4% | 1.0% | -1.495 | 12 |
| lang-demucs | MIKE - Hunger | en | 61 | 0.0% | 83.2% | 81.2% | 18.7% | 0.0% | -2.240 | 5 |
| lang-demucs | Kanye West • Syleena - All Falls Down | en | 140 | 2.6% | 46.6% | 66.4% | 19.1% | 0.1% | -2.913 | 16 |
| lang-demucs | Syd Matters - Lost | en | 471 | 46.2% | 18.2% | 78.0% | 22.1% | 0.5% | -1.462 | 14 |
| lang-demucs | Kid Cudi - love. | en | 251 | 19.7% | 0.8% | 66.3% | 18.7% | 0.0% | -3.390 | 23 |
| lang-demucs | Ye - New Body | en | 101 | 1.5% | 46.4% | 68.6% | 14.1% | 0.2% | -2.451 | 17 |
| lang-demucs | Slowdive - Celia's Dream | en | 140 | 11.1% | 0.0% | 26.9% | 9.3% | 2.8% | -2.388 | 15 |
| lang-demucs | Car Seat Headrest - Sober to Death | en | 81 | 0.0% | 0.0% | 62.5% | 3.7% | 0.0% | -1.677 | 22 |
| lang-demucs | Fontaines D.C. - Favourite | en | 202 | 14.7% | 0.0% | 58.4% | 15.1% | 0.3% | -2.034 | 19 |
| lang-demucs | Dolce - Trapphus | sv | 149 | 15.0% | 0.0% | 62.2% | 11.8% | 5.5% | -1.485 | 12 |
| lang-demucs | Kanye West - Last Call | en | 117 | 1.1% | 75.9% | 78.0% | 25.3% | 0.0% | -1.936 | 62 |
| lang-demucs | Frank Ocean - Nights | en | 137 | 3.2% | 55.1% | 65.1% | 16.0% | 0.0% | -3.070 | 23 |
| lang-demucs | DISET - Luftslott | sv | 282 | 32.1% | 0.0% | 32.0% | 4.2% | 4.2% | -1.943 | 14 |
| lang-demucs | Steve Lacy - oh yeah? | en | 139 | 12.0% | 4.2% | 14.1% | 8.0% | 2.4% | -4.790 | 12 |
| lang-demucs | Vit Päls - Bättre hemma | sv | 647 | 60.0% | — | 69.9% | 12.9% | 0.0% | -1.100 | 16 |
| lang-demucs | Mac DeMarco - Terror | en | 61 | 0.0% | 0.9% | 68.8% | 12.0% | 0.0% | -0.561 | 13 |
| lang-demucs | kent - Vintervila | sv | 149 | 4.5% | 0.0% | 60.2% | 4.8% | 0.7% | -1.004 | 15 |
| lang-demucs | Hurula - Exorcist | sv | 91 | 0.0% | 0.0% | 53.5% | 4.2% | 3.0% | -0.848 | 18 |
| lang-roformer | [ingenting] - Dina Händer Är Fulla Av Blommor | sv | 159 | 4.3% | 0.0% | 40.8% | 6.0% | 4.5% | -0.848 | 26 |
| lang-roformer | Veronica Maggio - V för Vendetta | sv | 150 | 4.5% | 0.0% | 64.2% | 4.6% | 0.5% | -1.056 | 14 |
| lang-roformer | Död Mark - Jägarstyle | sv | 121 | 6.9% | 0.0% | 56.3% | 11.5% | 1.0% | -1.382 | 12 |
| lang-roformer | MIKE - Hunger | en | 61 | 0.0% | 79.2% | 77.9% | 14.3% | 0.0% | -2.489 | 5 |
| lang-roformer | Kanye West • Syleena - All Falls Down | en | 151 | 5.1% | 47.0% | 67.7% | 19.3% | 0.1% | -2.748 | 16 |
| lang-roformer | Syd Matters - Lost | en | 639 | 53.8% | 18.2% | 73.5% | 21.6% | 0.5% | -1.861 | 14 |
| lang-roformer | Kid Cudi - love. | en | 241 | 19.7% | 0.8% | 66.3% | 18.9% | 0.0% | -3.518 | 23 |
| lang-roformer | Ye - New Body | en | 97 | 1.5% | 47.5% | 69.9% | 14.8% | 0.2% | -2.334 | 17 |
| lang-roformer | Slowdive - Celia's Dream | en | 145 | 5.6% | 0.0% | 24.7% | 7.4% | 2.8% | -2.468 | 14 |
| lang-roformer | Car Seat Headrest - Sober to Death | en | 81 | 0.0% | 0.0% | 62.2% | 3.4% | 0.0% | -1.390 | 22 |
| lang-roformer | Fontaines D.C. - Favourite | en | 192 | 17.6% | 0.0% | 61.0% | 16.1% | 0.8% | -1.873 | 19 |
| lang-roformer | Dolce - Trapphus | sv | 140 | 5.0% | 0.0% | 60.8% | 9.1% | 6.4% | -1.229 | 12 |
| lang-roformer | Kanye West - Last Call | en | 120 | 0.4% | 76.5% | 78.4% | 25.1% | 0.0% | -1.866 | 62 |
| lang-roformer | Frank Ocean - Nights | en | 127 | 4.3% | 56.7% | 66.7% | 14.1% | 0.2% | -2.684 | 23 |
| lang-roformer | DISET - Luftslott | sv | 361 | 35.7% | 0.0% | 29.3% | 6.3% | 4.2% | -1.771 | 14 |
| lang-roformer | Steve Lacy - oh yeah? | en | 147 | 0.0% | 4.2% | 14.1% | 5.6% | 4.0% | -5.038 | 11 |
| lang-roformer | Mac DeMarco - Terror | en | 71 | 0.0% | 0.9% | 69.7% | 12.0% | 0.0% | -0.205 | 13 |
| lang-roformer | kent - Vintervila | sv | 140 | 4.5% | 0.0% | 60.2% | 7.5% | 0.7% | -0.853 | 15 |
| lang-roformer | Hurula - Exorcist | sv | 100 | 0.0% | 0.0% | 55.6% | 3.0% | 3.0% | -0.878 | 18 |
| mms-demucs | [ingenting] - Dina Händer Är Fulla Av Blommor | sv | 200 | 4.3% | 0.0% | 39.8% | 1.5% | 3.0% | 0.425 | 27 |
| mms-demucs | Veronica Maggio - V för Vendetta | sv | 140 | 0.0% | 0.0% | 61.8% | 2.7% | 0.0% | 0.374 | 14 |
| mms-demucs | Död Mark - Jägarstyle | sv | 132 | 3.4% | 0.0% | 54.4% | 4.7% | 1.6% | 0.388 | 12 |
| mms-demucs | MIKE - Hunger | en | 79 | 0.0% | 78.5% | 79.2% | 14.8% | 0.0% | 0.352 | 5 |
| mms-demucs | Kanye West • Syleena - All Falls Down | en | 86 | 5.1% | 44.6% | 65.5% | 17.1% | 0.1% | 0.291 | 16 |
| mms-demucs | Syd Matters - Lost | en | 336 | 42.3% | 18.2% | 78.8% | 16.3% | 2.1% | 0.458 | 14 |
| mms-demucs | Kid Cudi - love. | en | 261 | 22.7% | 0.8% | 71.5% | 10.7% | 0.0% | 0.243 | 22 |
| mms-demucs | Ye - New Body | en | 125 | 4.4% | 45.2% | 68.0% | 11.3% | 0.0% | 0.298 | 16 |
| mms-demucs | Slowdive - Celia's Dream | en | 180 | 0.0% | 0.0% | 31.2% | 8.3% | 1.9% | 0.271 | 14 |
| mms-demucs | Car Seat Headrest - Sober to Death | en | 80 | 3.3% | 0.0% | 60.3% | 4.8% | 0.8% | 0.259 | 22 |
| mms-demucs | Fontaines D.C. - Favourite | en | 111 | 13.2% | 0.0% | 61.3% | 14.3% | 0.3% | 0.306 | 18 |
| mms-demucs | Dolce - Trapphus | sv | 101 | 10.0% | 0.0% | 56.8% | 3.6% | 7.3% | 0.367 | 11 |
| mms-demucs | Kanye West - Last Call | en | 106 | 0.4% | 76.7% | 78.6% | 22.0% | 0.0% | 0.370 | 60 |
| mms-demucs | Frank Ocean - Nights | en | 80 | 3.2% | 52.9% | 62.7% | 15.0% | 0.6% | 0.187 | 22 |
| mms-demucs | DISET - Luftslott | sv | 627 | 64.3% | 0.0% | 32.0% | 3.2% | 4.2% | 0.321 | 14 |
| mms-demucs | Steve Lacy - oh yeah? | en | 111 | 16.0% | 4.2% | 12.7% | 7.2% | 4.8% | 0.120 | 12 |
| mms-demucs | Vit Päls - Bättre hemma | sv | 573 | 56.0% | — | 71.2% | 7.9% | 1.0% | 0.432 | 16 |
| mms-demucs | Mac DeMarco - Terror | en | 102 | 0.0% | 0.9% | 71.6% | 12.6% | 1.8% | 0.480 | 13 |
| mms-demucs | kent - Vintervila | sv | 110 | 13.6% | 0.0% | 60.2% | 2.7% | 0.0% | 0.424 | 15 |
| mms-demucs | Hurula - Exorcist | sv | 89 | 0.0% | 0.0% | 54.2% | 9.0% | 6.6% | 0.391 | 17 |
| mms-roformer | [ingenting] - Dina Händer Är Fulla Av Blommor | sv | 180 | 0.0% | 0.0% | 40.8% | 3.0% | 8.2% | 0.462 | 27 |
| mms-roformer | Veronica Maggio - V för Vendetta | sv | 150 | 0.0% | 0.0% | 61.8% | 2.3% | 0.0% | 0.417 | 14 |
| mms-roformer | Död Mark - Jägarstyle | sv | 139 | 17.2% | 0.0% | 53.8% | 5.7% | 0.5% | 0.440 | 12 |
| mms-roformer | MIKE - Hunger | en | 61 | 0.0% | 77.2% | 77.9% | 15.4% | 0.0% | 0.373 | 5 |
| mms-roformer | Kanye West • Syleena - All Falls Down | en | 101 | 6.4% | 46.1% | 65.9% | 17.1% | 0.1% | 0.321 | 16 |
| mms-roformer | Syd Matters - Lost | en | 357 | 38.5% | 18.9% | 72.7% | 19.5% | 3.7% | 0.458 | 14 |
| mms-roformer | Kid Cudi - love. | en | 188 | 21.2% | 0.8% | 67.4% | 15.2% | 0.0% | 0.251 | 22 |
| mms-roformer | Ye - New Body | en | 120 | 4.4% | 45.4% | 66.7% | 11.8% | 0.2% | 0.309 | 16 |
| mms-roformer | Slowdive - Celia's Dream | en | 242 | 0.0% | 0.0% | 32.3% | 8.3% | 3.7% | 0.316 | 14 |
| mms-roformer | Car Seat Headrest - Sober to Death | en | 67 | 0.0% | 0.0% | 61.8% | 5.1% | 0.8% | 0.306 | 21 |
| mms-roformer | Fontaines D.C. - Favourite | en | 171 | 13.2% | 0.0% | 60.0% | 13.8% | 0.3% | 0.304 | 18 |
| mms-roformer | Dolce - Trapphus | sv | 100 | 5.0% | 0.0% | 59.5% | 2.7% | 5.5% | 0.399 | 11 |
| mms-roformer | Kanye West - Last Call | en | 120 | 0.8% | 76.4% | 78.2% | 21.2% | 0.0% | 0.404 | 61 |
| mms-roformer | Frank Ocean - Nights | en | 88 | 3.2% | 55.3% | 65.7% | 15.9% | 0.3% | 0.199 | 22 |
| mms-roformer | DISET - Luftslott | sv | 601 | 60.7% | 0.0% | 33.3% | 4.2% | 4.2% | 0.338 | 14 |
| mms-roformer | Steve Lacy - oh yeah? | en | 128 | 16.0% | 4.2% | 11.3% | 6.4% | 6.4% | 0.115 | 11 |
| mms-roformer | Mac DeMarco - Terror | en | 90 | 0.0% | 0.9% | 70.6% | 12.0% | 0.6% | 0.551 | 13 |
| mms-roformer | kent - Vintervila | sv | 161 | 9.1% | 0.0% | 59.4% | 2.1% | 1.4% | 0.433 | 15 |
| mms-roformer | Hurula - Exorcist | sv | 80 | 0.0% | 0.0% | 55.6% | 4.8% | 5.4% | 0.455 | 17 |
| qwen-demucs | MIKE - Hunger | en | 130 | 0.0% | 85.2% | 84.6% | 12.6% | 0.0% | 0.000 | 4 |
| qwen-demucs | Kanye West • Syleena - All Falls Down | en | 170 | 9.0% | 46.6% | 61.8% | 21.5% | 0.0% | 0.000 | 11 |
| qwen-demucs | Syd Matters - Lost | en | 570 | 53.8% | 18.2% | 82.6% | 7.4% | 0.0% | 0.000 | 7 |
| qwen-demucs | Kid Cudi - love. | en | 305 | 30.3% | 0.8% | 72.3% | 16.7% | 0.0% | 0.000 | 12 |
| qwen-demucs | Ye - New Body | en | 90 | 7.4% | 48.5% | 70.1% | 9.1% | 0.0% | 0.000 | 10 |
| qwen-demucs | Slowdive - Celia's Dream | en | 320 | 0.0% | 0.0% | 26.9% | 13.9% | 4.6% | 0.000 | 6 |
| qwen-demucs | Car Seat Headrest - Sober to Death | en | 80 | 0.0% | 0.0% | 60.7% | 8.1% | 0.3% | 0.000 | 12 |
| qwen-demucs | Fontaines D.C. - Favourite | en | 225 | 8.8% | 0.0% | 65.9% | 12.7% | 0.5% | 0.000 | 11 |
| qwen-demucs | Kanye West - Last Call | en | 140 | 4.9% | 79.4% | 80.9% | 7.4% | 0.0% | 0.000 | 40 |
| qwen-demucs | Frank Ocean - Nights | en | 90 | 4.3% | 58.1% | 69.1% | 10.0% | 0.0% | 0.000 | 14 |
| qwen-demucs | Steve Lacy - oh yeah? | en | 160 | 20.0% | 4.2% | 12.7% | 38.4% | 7.2% | 0.000 | 5 |
| qwen-demucs | Mac DeMarco - Terror | en | 80 | 0.0% | 0.9% | 71.6% | 4.2% | 0.0% | 0.000 | 6 |

## Whisper WER against the known lyrics

| Song | Lang | Mix WER | Vocals WER | Mix words | Vocals words |
|---|---|---|---|---|---|
| [ingenting] - Dina Händer Är Fulla Av Blommor | sv | 100.0% | 53.7% | 0 | 66 |
| Veronica Maggio - V för Vendetta | sv | 99.1% | 31.1% | 9 | 199 |
| Död Mark - Jägarstyle | sv | 99.5% | 34.4% | 1 | 194 |
| MIKE - Hunger | en | 15.4% | 15.9% | 184 | 183 |
| Kanye West • Syleena - All Falls Down | en | 52.2% | 30.1% | 417 | 644 |
| Syd Matters - Lost | en | 82.1% | 21.6% | 42 | 207 |
| Kid Cudi - love. | en | 98.9% | 23.3% | 6 | 454 |
| Ye - New Body | en | 46.8% | 25.7% | 400 | 558 |
| Slowdive - Celia's Dream | en | 100.0% | 57.4% | 0 | 63 |
| Car Seat Headrest - Sober to Death | en | 100.0% | 30.3% | 0 | 279 |
| Fontaines D.C. - Favourite | en | 100.0% | 29.7% | 0 | 354 |
| Dolce - Trapphus | sv | 100.0% | 40.9% | 0 | 79 |
| Kanye West - Last Call | en | 20.8% | 18.2% | 2512 | 2655 |
| Frank Ocean - Nights | en | 38.9% | 28.6% | 505 | 588 |
| DISET - Luftslott | sv | 100.0% | 51.6% | 0 | 59 |
| Steve Lacy - oh yeah? | en | 95.2% | 91.2% | 6 | 39 |
| Vit Päls - Bättre hemma | sv | — | 45.6% | — | 234 |
| Mac DeMarco - Terror | en | 98.2% | 1.8% | 4 | 167 |
| kent - Vintervila | sv | 100.0% | 28.8% | 6 | 143 |
| Hurula - Exorcist | sv | 100.0% | 44.0% | 0 | 112 |
| **average (all)** | all | 81.4% | 35.2% |  |  |
| **average (en)** | en | 70.7% | 31.2% |  |  |
| **average (sv)** | sv | 99.8% | 41.3% |  |  |
