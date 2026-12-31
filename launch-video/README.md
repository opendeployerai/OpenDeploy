# OpenDeployer launch video

A 30-second launch video built entirely in code with [Remotion](https://www.remotion.dev): 60 fps, vector UI rebuilt from the real app screens, music and sound effects.

| Output | Size |
|---|---|
| `out/opendeployer-launch-16x9.mp4` | 1920×1080 master |
| `out/opendeployer-launch-1x1.mp4` | 1080×1080 cutdown |
| `out/opendeployer-launch-9x16.mp4` | 1080×1920 cutdown |

## v2: multi-agent release story (67 s)

`out/v2/opendeployer-launch-v2-{16x9,1x1,9x16}.mp4`, compositions `LaunchV2-*`, source in `src/v2/`. v1 (below) is unchanged.

The product scenes use real screenshots (`public/screens/v2/`) captured with Playwright from OpenDeployer in **sample mode**: five simulated orgs (Dev, QA, UAT, Hotfix, Production), a real Git repo, and two scripted MCP agents (`kiro`, `claude-code`) calling the real tools over stdio. No real org was contacted.

| Scene | Frames | Story |
|---|---|---|
| Hook, problem | 0–660 | Same as v1 |
| Meet the team | 656–1096 | Two agents, five orgs, one pipeline |
| Rules | 1092–1572 | Agent access screen: non-production for sandboxes, approval for Production |
| Two agents | 1568–2028 | kiro promotes US-0001..0003; claude-code opens US-0004 hotfix in Hotfix |
| Pipeline | 2024–2424 | Dev → QA → UAT promotions on the pipeline screen |
| Approve | 2420–3020 | Hotfix pauses at Production; you review and type `Production` to approve |
| After | 3016–3476 | Hotfix back-promoted to UAT; agent activity log |
| End | 3472–4020 | Tagline, npm and the Windows desktop app, supported clients |

The backdrop behind the screens is a tilted wall of the same screenshots (`IsoBackdrop` in `src/v2/kit.tsx`). Narration: `scripts/narration-v2.mjs` (files `vo-v2-*.mp3`), plus `vo-s1`/`vo-s2` from v1.

To recapture the screens, run a sample-mode server on port 3100 with its own data folder (`PORT=3100 OPENDEPLOY_DATA_DIR=<temp> OPENDEPLOY_ORG_SOURCE=sample node scripts/start-standalone.mjs` from the repo root), enable Agent access, and run the scenario script.

## v1 storyboard (60 fps, 1800 frames)

| Scene | Time | Frames | File |
|---|---|---|---|
| Hook: 2,604 metadata changes pile up | 0:00–0:04 | 0–240 | `src/scenes/S1Hook.tsx` |
| Problem: spreadsheet → change set → failed deploy | 0:04–0:11 | 236–660 | `src/scenes/S2Problem.tsx` |
| Agent ships it: an MCP client runs OpenDeployer's tools while the review screen updates | 0:11–0:19 | 656–1140 | `src/scenes/S3Agent.tsx` |
| You approve production: the `deploy` call pauses, you type the org label on the Approvals screen | 0:19–0:25 | 1140–1500 | `src/scenes/S4Approval.tsx` |
| Logo + CTA: site tagline, install commands, supported clients | 0:25–0:30 | 1488–1800 | `src/scenes/S5Logo.tsx` |

Taglines follow opendeployer.dev: "Rapid Salesforce delivery, automated through MCP." and "Salesforce deployments your AI agent can run." The tool names in scene 3 are real OpenDeployer MCP tools (`list_environments`, `list_changes`, `create_deployment`, `select_changes`, `validate_deployment`, `wait_for_job`, `deploy`, `get_deployment`).

- Scene timing and the sound cue sheet (`CUES`) are in `src/Launch.tsx`.
- Colors and fonts (Geist, Geist Mono) are in `src/theme.ts`.
- Motion rules (easing, overshoot, arcs, count-ups) are in `src/motion.ts`.
- The app screens (agent panel, deployment review, approval request) are in `src/components/screens.tsx`.
- Everything important stays in a centered 1280×720 safe box. In the 1:1 and 9:16 cutdowns, the two split-screen scenes hold the camera still so neither pane crops.

## Commands

```sh
npm install
npx remotion studio src/index.ts                       # live preview
node scripts/stills.mjs Launch16x9 150,900,1420         # review stills
npx remotion render src/index.ts Launch16x9 out/opendeployer-launch-16x9.mp4 --codec h264 --crf 18 --audio-codec aac
```

## Narration

Narration is on by default: one ElevenLabs clip per scene (voice "Eric", model `eleven_v4`), placed in `VO` in `src/Launch.tsx`. Music drops to 40% and effects to 60% while a line plays.

```sh
node scripts/narration.mjs                        # regenerate all lines (uses the ElevenLabs CLI sign-in)
node scripts/narration.mjs <voiceId> s3           # redo one line, optionally with another voice
elevenlabs voices search --category premade       # list voices
```

After regenerating, measure each clip and update its `frames` in `VO` (seconds × 60) so the music ducks for the right length.

## Audio

Music and effects are on by default. The sources and licenses are listed in `public/audio/SOURCES.md` (all Mixkit, free for commercial use, no attribution).

```sh
# Another music bed
npx remotion render src/index.ts Launch16x9 out/alt.mp4 --props='{"music":"audio/music-infinity.mp3","sfx":true}'
# Without narration
npx remotion render src/index.ts Launch16x9 out/no-vo.mp4 --props='{"music":"audio/music-ramp-it-up.mp3","sfx":true,"narration":false}'
# Silent
npx remotion render src/index.ts Launch16x9 out/silent.mp4 --props='{"music":null,"sfx":false,"narration":false}'
```

## Not in git

Rendered videos (`out/`), stills (`stills/`) and audio files (`public/audio/*.mp3`) are not committed. Renders are build outputs, and the Mixkit and ElevenLabs audio is third-party content that should not be redistributed from a public repository. To render locally, download the Mixkit files listed in `public/audio/SOURCES.md` into `public/audio/` and regenerate the narration with `scripts/narration.mjs` and `scripts/narration-v2.mjs`. Publish finished videos as GitHub Release assets.
