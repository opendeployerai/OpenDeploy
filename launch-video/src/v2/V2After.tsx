import React from 'react'
import { AbsoluteFill, useCurrentFrame } from 'remotion'
import { Headline } from '../components/ui'
import { Stage } from '../layout'
import { fall, rise } from '../motion'
import { C } from '../theme'
import { AgentToast, AppShot, cropAt, Highlight, IsoBackdrop, mapper, timeline } from './kit'

// Hotfix live, back-promoted to UAT, then the audit trail. 460 frames.
const RECT = { x: 320, y: 180, w: 1280, h: 720 }
const AUDIT = 250

export const V2After: React.FC = () => {
  const frame = useCurrentFrame()
  const crop = cropAt(frame, [
    [0, 170, 190, 1140],
    [AUDIT - 2, 170, 190, 1140],
    [AUDIT, 200, 60, 1040],
    [460, 200, 260, 1040],
  ])
  const m = mapper(RECT, crop)
  const layers = timeline(frame, [
    [0, '14-pipeline-hotfix-live'],
    [100, '15-pipeline-back-promoted'],
    [AUDIT, '18-agent-activity'],
  ], 12)
  return (
    <AbsoluteFill style={{ opacity: Math.min(rise(frame, 0, 16), fall(frame, 444, 16)) }}>
      <IsoBackdrop tone="dark" />
      <Stage>
        <AppShot rect={RECT} url={frame < AUDIT ? '127.0.0.1:3000/projects/…/pipeline' : '127.0.0.1:3000/settings/agent/activity'} layers={layers} crop={crop}>
          <Highlight b={m.local({ x: 1089, y: 270, w: 200, h: 72 })} start={10} end={100} color={C.success} label="Hotfix live" labelSide="bottom" />
          <Highlight b={m.local({ x: 185, y: 595, w: 1070, h: 45 })} start={110} end={AUDIT} pad={2} color="#A78BFA" label="Back-promoted to UAT" labelSide="bottom" />
        </AppShot>
        <AgentToast x={1040} y={196} w={540} start={104} end={AUDIT} agent="kiro" tool="back_promote_user_stories" text="Back-promoting US-0004 to UAT (P0004), so the fix isn’t lost." />
      </Stage>
      <Headline text="The fix flows back. Nothing gets lost." start={20} end={AUDIT} band="top" accent={['back.']} />
      <Headline text="Every tool call is on the record." start={AUDIT + 10} end={460} band="top" accent={['record.']} />
    </AbsoluteFill>
  )
}
