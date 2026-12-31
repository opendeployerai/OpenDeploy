import React from 'react'
import { AbsoluteFill, Audio, interpolate, Sequence, staticFile } from 'remotion'
import { LayoutProvider, makeLayout, type Format } from '../layout'
import { S1Hook } from '../scenes/S1Hook'
import { S2Problem } from '../scenes/S2Problem'
import { C } from '../theme'
import { V2After } from './V2After'
import { V2Agents } from './V2Agents'
import { V2Approve } from './V2Approve'
import { V2End } from './V2End'
import { V2Pipeline } from './V2Pipeline'
import { V2Rules } from './V2Rules'
import { V2Team } from './V2Team'

export type LaunchV2Props = { format: Format; music: string | null; sfx: boolean; narration: boolean }

// v2 storyboard, 60 fps. Scenes 1-2 are shared with v1; the rest uses real screenshots.
export const V2_SCENES = [
  { name: 'S1 hook', from: 0, dur: 240, C: S1Hook },
  { name: 'S2 problem', from: 236, dur: 424, C: S2Problem },
  { name: 'S3 meet the team', from: 656, dur: 440, C: V2Team },
  { name: 'S4 rules', from: 1092, dur: 480, C: V2Rules },
  { name: 'S5 two agents', from: 1568, dur: 460, C: V2Agents },
  { name: 'S6 pipeline', from: 2024, dur: 400, C: V2Pipeline },
  { name: 'S7 approve production', from: 2420, dur: 600, C: V2Approve },
  { name: 'S8 back-promote + audit', from: 3016, dur: 460, C: V2After },
  { name: 'S9 end', from: 3472, dur: 548, C: V2End },
] as const
export const V2_DURATION = 4020 // 67 s

const at = (i: number) => V2_SCENES[i].from

/** Narration clips (voice Eric, eleven_v4) with measured lengths in frames. */
export const V2_VO = [
  { file: 'vo-s1.mp3', at: 12, frames: 213 },
  { file: 'vo-s2.mp3', at: at(1) + 24, frames: 309 },
  { file: 'vo-v2-team.mp3', at: at(2) + 14, frames: 411 },
  { file: 'vo-v2-rules.mp3', at: at(3) + 14, frames: 444 },
  { file: 'vo-v2-agents.mp3', at: at(4) + 14, frames: 420 },
  { file: 'vo-v2-pipeline.mp3', at: at(5) + 20, frames: 348 },
  { file: 'vo-v2-approve.mp3', at: at(6) + 14, frames: 546 },
  { file: 'vo-v2-back.mp3', at: at(7) + 14, frames: 248 },
  { file: 'vo-v2-audit.mp3', at: at(7) + 262, frames: 162 },
  { file: 'vo-v2-end.mp3', at: at(8) + 20, frames: 488 },
]

type Cue = { file: string; at: number; volume: number; frames?: number }
const CUES: Cue[] = [
  ...[1, 2, 3, 4, 5, 6, 7, 8].map((i) => ({ file: 'whoosh.mp3', at: at(i) - 10, volume: 0.3 })),
  { file: 'pop.mp3', at: 100, volume: 0.4 },
  ...[62, 134, 262].map((f) => ({ file: 'click.mp3', at: at(1) + f, volume: 0.55 })),
  { file: 'typing.mp3', at: at(1) + 268, volume: 0.3, frames: 56 },
  { file: 'hint.mp3', at: at(1) + 328, volume: 0.3 },
  ...[70, 96].map((f) => ({ file: 'pop.mp3', at: at(2) + f, volume: 0.3 })),
  { file: 'pop.mp3', at: at(3) + 150, volume: 0.3 },
  { file: 'hint.mp3', at: at(3) + 270, volume: 0.35 },
  { file: 'typing.mp3', at: at(4) + 8, volume: 0.25, frames: 38 },
  { file: 'typing.mp3', at: at(4) + 70, volume: 0.25, frames: 42 },
  ...[74, 104, 142, 178, 220, 262].map((f) => ({ file: 'pop.mp3', at: at(4) + f, volume: 0.25 })),
  ...[64, 214].map((f) => ({ file: 'pop.mp3', at: at(5) + f, volume: 0.3 })),
  ...[150, 300].map((f) => ({ file: 'success.mp3', at: at(5) + f, volume: 0.25 })),
  { file: 'hint.mp3', at: at(6) + 12, volume: 0.4 },
  { file: 'click.mp3', at: at(6) + 118, volume: 0.55 },
  { file: 'click.mp3', at: at(6) + 322, volume: 0.55 },
  { file: 'typing.mp3', at: at(6) + 330, volume: 0.3, frames: 42 },
  { file: 'click.mp3', at: at(6) + 440, volume: 0.7 },
  { file: 'success.mp3', at: at(6) + 446, volume: 0.5 },
  { file: 'pop.mp3', at: at(7) + 104, volume: 0.3 },
  { file: 'pop.mp3', at: at(8) + 30, volume: 0.35 },
]

function duck(f: number, depth: number) {
  let g = 1
  for (const v of V2_VO) {
    const level = interpolate(f, [v.at - 15, v.at, v.at + v.frames, v.at + v.frames + 15], [1, depth, depth, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' })
    g = Math.min(g, level)
  }
  return g
}

export const LaunchV2: React.FC<LaunchV2Props> = ({ format, music, sfx, narration }) => (
  <LayoutProvider value={makeLayout(format)}>
    <AbsoluteFill style={{ background: C.night }}>
      {V2_SCENES.map((s) => (
        <Sequence key={s.name} name={s.name} from={s.from} durationInFrames={s.dur}>
          <s.C />
        </Sequence>
      ))}
      {music ? (
        <Audio
          src={staticFile(music)}
          loop
          volume={(f) =>
            interpolate(f, [0, 30, V2_DURATION - 120, V2_DURATION], [0, 0.5, 0.5, 0], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' }) * (narration ? duck(f, 0.4) : 1)
          }
        />
      ) : null}
      {sfx
        ? CUES.map((c, i) => (
            <Sequence key={i} name={`sfx ${c.file}`} from={c.at} durationInFrames={c.frames ?? 150}>
              <Audio src={staticFile(`audio/${c.file}`)} volume={c.volume * (narration ? duck(c.at, 0.6) : 1)} />
            </Sequence>
          ))
        : null}
      {narration
        ? V2_VO.map((v) => (
            <Sequence key={v.file} name={`vo ${v.file}`} from={v.at} durationInFrames={v.frames + 6}>
              <Audio src={staticFile(`audio/${v.file}`)} />
            </Sequence>
          ))
        : null}
    </AbsoluteFill>
  </LayoutProvider>
)
