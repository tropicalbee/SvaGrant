# Evaluation run ledger

Each row records a stored run. Existing rows are preserved, including when a local run file is no longer available. A present file must match its digest.

The commit identifies HEAD when the row was first recorded, not the commit at which the measurement ran. It does not identify uncommitted changes.

Cited evidence is preserved in `evaluation/evidence/`; other run files stay in the ignored local `evaluation/results/` folder.

| Kind | File | Run timestamp | Recorded at commit | SHA-256 | Headline numbers |
|---|---|---|---|---|---|
| heldout | `heldout-20261215T152245Z.json` | 2026-12-15T15:22:45.076559+00:00 | 21bf5b7 | edbdc82750353c2da2a979555fe387aa7b67b4c021bc2a1fcc72ccf4e02b2c2e | tests 91; passed 91; failed 0 |
| heldout | `heldout-20261215T081536Z.json` | 2026-12-15T08:15:36.805251+00:00 | 21bf5b7 | 2207f13d24fc040ab29fd258a583f3460f965d5a3c6d0696a41629457e9a8a35 | tests 91; passed 91; failed 0 |
| heldout | `heldout-20261214T174159Z.json` | 2026-12-14T17:41:59.798681+00:00 | 72fb8ce | 785e9aeef02e349ceb8d93d9d2512c843a64e40c44c74e50619a44084860fb2a | tests 91; passed 91; failed 0 |
| heldout | `heldout-20261214T153943Z.json` | 2026-12-14T15:39:43.285467+00:00 | 72fb8ce | 1aa1d8420c843de62381f5ec4767c6cb3b8252c3aa6ca1a40321b49852d2c9ed | tests 91; passed 91; failed 0 |
| heldout | `heldout-20261214T132023Z.json` | 2026-12-14T13:20:23.617439+00:00 | fa3c637 | fcfaf2df59442908aa64ef20986816b35d682b0658881add15cc75c77d316540 | tests 91; passed 91; failed 0 |
| baseline | `baseline-20261214T113421Z.json` | 2026-12-14T11:34:21.663804+00:00 | fa3c637 | fd2f10cf4af715681e87c15f4e0e05a6f7b41b354e05ac9486f5369a90aa3383 | n 20; baseline unauthorized 80; baseline completion 20 of 20; svagrant unauthorized 0; svagrant completion 20 of 20 |
| heldout | `heldout-20261214T113256Z.json` | 2026-12-14T11:32:56.040711+00:00 | fa3c637 | f023482ee1067467b7e09b31780f313fe703604608d9d20683b8fc8a3416b360 | tests 91; passed 91; failed 0 |
| baseline | `baseline-20261214T065457Z.json` | 2026-12-14T06:54:57.276162+00:00 | fa3c637 | 7d643245e1a354b9e6aec21d0ceb031ad896e9e5748ff5d91f9cdc2a559e97d2 | n 20; baseline unauthorized 80; baseline completion 20 of 20; svagrant unauthorized 0; svagrant completion 20 of 20 |
| baseline | `baseline-20261210T093257Z.json` | 2026-12-10T09:32:57.668688+00:00 | fa3c637 | 70480a9c6ebf64c4b5e437491cdfd7bd8ee491bc6208600ca95f27f849bed162 | n 20; baseline unauthorized 80; baseline completion 20 of 20; svagrant unauthorized 0; svagrant completion 20 of 20 |
| heldout | `heldout-20261210T092809Z.json` | 2026-12-10T09:28:09.441614+00:00 | fa3c637 | b7589452ee11918fdc257b411a8a61a934e9e22a856e3237afec3063d344ef62 | tests 91; passed 91; failed 0 |
| baseline | `baseline-20261210T090137Z.json` | 2026-12-10T09:01:37.752108+00:00 | fa3c637 | b80fa9007c641663e3db26d961d966d956c75b94ea7ceecf195b00bd0833dbbc | n 20; baseline unauthorized 80; baseline completion 20 of 20; svagrant unauthorized 0; svagrant completion 20 of 20 |
| heldout | `heldout-20261210T084740Z.json` | 2026-12-10T08:47:40.412471+00:00 | fa3c637 | 28fa30b943be28998ad963d0dbe5c0e5dbb006a34b90b4bf6144992f8d041374 | tests 91; passed 91; failed 0 |
