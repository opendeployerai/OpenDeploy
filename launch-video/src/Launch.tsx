import React from 'react'
import { AbsoluteFill, Audio, interpolate, Sequence, staticFile } from 'remotion'
import { LayoutProvider, makeLayout, type Format } from './layout'
import { S1Hook } from './scenes/S1Hook'
import { S2Problem } from './scenes/S2Problem'
import { S3Agent, S3_CALLS } from './scenes/S3Agent'
import { S4Approval } from './scenes/S4Approval'
import { S5Logo } from './scenes/S5Logo'
import { C, DURATION } from './theme'

export type LaunchProps = {
  format: Format
  /** Music bed in public/, or null for none. */
  music: string | null
  /** Play the sound effects in public/audio/. */
  sfx: boolean
  /** Play the ElevenLabs narration (public/audio/vo-*.mp3). */
  narration: boolean
}

// Storyboard frame ranges at 60 fps (30 s = 1800 frames). Scenes overlap by a
// few frames so the next move starts before the last one settles.
export const SCENES = [
  { name: 'S1 hook', from: 0, dur: 240, C: S1Hook },
  { name: 'S2 problem', from: 236, dur: 424, C: S2Problem },
  { name: 'S3 agent ships it', from: 656, dur: 484, C: S3Agent },
  { name: 'S4 you approve production', from: 1140, dur: 360, C: S4Approval },
  { name: 'S5 logo', from: 1488, dur: 312, C: S5Logo },
] as const

const S2 = 236
const S3 = 656
const S4 = 1140
const S5 = 1488

/** One sound cue: file in public/audio, absolute frame, volume, optional length. */
type Cue = { file: string; at: number; volume: number; frames?: number }

export const CUES: Cue[] = [
  // Scene transitions
  ...[S2, S3, S4, S5].map((at) => ({ file: 'whoosh.mp3', at: at - 10, volume: 0.35 })),
  // Scene 1: the counter lands
  { file: 'pop.mp3', at: 100, volume: 0.4 },
  // Scene 2: copy, paste, terminal; typing the command; the failure
  ...[S2 + 62, S2 + 134, S2 + 262].map((at) => ({ file: 'click.mp3', at, volume: 0.6 })),
  { file: 'typing.mp3', at: S2 + 268, volume: 0.35, frames: 56 },
  { file: 'hint.mp3', at: S2 + 328, volume: 0.35 },
  // Scene 3: prompt typed and sent, each tool result, validation and deploy succeed
  { file: 'typing.mp3', at: S3 + 10, volume: 0.3, frames: 54 },
  { file: 'click.mp3', at: S3 + 64, volume: 0.5 },
  ...S3_CALLS.map((c) => ({ file: 'pop.mp3', at: S3 + c.done, volume: 0.28 })),
  { file: 'success.mp3', at: S3 + S3_CALLS[5].done, volume: 0.3 },
  { file: 'success.mp3', at: S3 + S3_CALLS[7].done, volume: 0.4 },
  // Scene 4: new prompt, the agent pauses, you type and approve
  { file: 'typing.mp3', at: S4 + 6, volume: 0.3, frames: 34 },
  { file: 'click.mp3', at: S4 + 40, volume: 0.5 },
  { file: 'hint.mp3', at: S4 + 152, volume: 0.45 },
  { file: 'click.mp3', at: S4 + 208, volume: 0.6 },
  { file: 'typing.mp3', at: S4 + 214, volume: 0.35, frames: 40 },
  { file: 'click.mp3', at: S4 + 280, volume: 0.7 },
  { file: 'success.mp3', at: S4 + 284, volume: 0.5 },
  // Scene 5: logo
  { file: 'pop.mp3', at: S5 + 40, volume: 0.35 },
]

/**
 * Narration clips (voice Eric, eleven_v4), placed at absolute frames. `frames` is each
 * clip's measured length at 60 fps; regenerate with scripts/narration.mjs and re-measure.
 */
export const VO = [
  { file: 'vo-s1.mp3', at: 12, frames: 213 },
  { file: 'vo-s2.mp3', at: S2 + 24, frames: 309 },
  { file: 'vo-s3.mp3', at: S3 + 2, frames: 478 },
  { file: 'vo-s4.mp3', at: S4 + 10, frames: 285 },
  { file: 'vo-s5.mp3', at: S5 + 12, frames: 295 },
]

/** 1 normally, down to `depth` while a narration clip plays, with 0.25 s ramps. */
function duck(f: number, depth: number) {
  let g = 1
  for (const v of VO) {
    const ramp = 15
    const level = interpolate(f, [v.at - ramp, v.at, v.at + v.frames, v.at + v.frames + ramp], [1, depth, depth, 1], {
      extrapolateLeft: 'clamp',
      extrapolateRight: 'clamp',
    })
    g = Math.min(g, level)
  }
  return g
}

export const Launch: React.FC<LaunchProps> = ({ format, music, sfx, narration }) => (
  <LayoutProvider value={makeLayout(format)}>
    <AbsoluteFill style={{ background: C.night }}>
      {SCENES.map((s) => (
        <Sequence key={s.name} name={s.name} from={s.from} durationInFrames={s.dur}>
          <s.C />
        </Sequence>
      ))}
      {music ? (
        <Audio
          src={staticFile(music)}
          // Fade in over 0.5 s, sit lower under the agent scenes, fade out over the last 1.5 s.
          volume={(f) =>
            interpolate(f, [0, 30, S3, S3 + 30, S5 - 30, S5, DURATION - 90, DURATION], [0, 0.55, 0.55, 0.42, 0.42, 0.6, 0.6, 0], {
              extrapolateLeft: 'clamp',
              extrapolateRight: 'clamp',
            }) * (narration ? duck(f, 0.4) : 1)
          }
        />
      ) : null}
      {sfx
        ? CUES.map((c, i) => (
            <Sequence key={i} name={`sfx ${c.file}`} from={c.at} durationInFrames={c.frames ?? 150}>
              {/* Effects sit a little lower under the voice so words stay clear. */}
              <Audio src={staticFile(`audio/${c.file}`)} volume={c.volume * (narration ? duck(c.at, 0.6) : 1)} />
            </Sequence>
          ))
        : null}
      {narration
        ? VO.map((v) => (
            <Sequence key={v.file} name={`vo ${v.file}`} from={v.at} durationInFrames={v.frames + 6}>
              <Audio src={staticFile(`audio/${v.file}`)} volume={1} />
            </Sequence>
          ))
        : null}
    </AbsoluteFill>
  </LayoutProvider>
)
