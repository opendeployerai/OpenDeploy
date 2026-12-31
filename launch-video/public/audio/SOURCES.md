# Audio sources

All files come from [Mixkit](https://mixkit.co) under the Mixkit free license: free for commercial use, no attribution required, no sign-up. The license does not cover TV or radio broadcast, video games, or CDs/DVDs. See https://mixkit.co/license/ before using the video in those media.

| File | Mixkit item | Used for |
|---|---|---|
| `music-ramp-it-up.mp3` | "Ramp It Up" by Ahjay Stelino (Rhythmic Underscore), music #69 | Default music bed |
| `music-infinity.mp3` | "Infinity" by Arulo (Corporate), music #440 | Alternative bed |
| `music-close-up.mp3` | "Close Up" by Michael Ramir C. (Corporate), music #1167 | Alternative bed |
| `click.mp3` | "Cool interface click tone", sfx #2568 | Cursor clicks, sending prompts |
| `whoosh.mp3` | "Cinematic whoosh fast transition", sfx #1492 | Scene transitions |
| `success.mp3` | "Correct answer tone", sfx #2870 | Validation passed, deployed, approved |
| `hint.mp3` | "Interface hint notification", sfx #911 | Failed deploy, agent pauses for approval |
| `typing.mp3` | "Keyboard typing", sfx #1386 | Terminal command, prompts, typing the org label |
| `pop.mp3` | "Explainer video pops whoosh light pop", sfx #3005 | Counter landing, each MCP tool result |

## Narration

`vo-s1.mp3` to `vo-s5.mp3` are generated with ElevenLabs text-to-speech (model `eleven_v4`, premade voice "Eric", stability 0.5, similarity 0.75) by `scripts/narration.mjs`. The script text is in that file and in `narration.json`. Commercial use of ElevenLabs audio requires a paid ElevenLabs plan; these files were generated on the free plan, so regenerate them on a paid plan before publishing.

The SFX files are Mixkit's preview MP3s. For higher quality, download the full files from each item's page and keep the same names.
