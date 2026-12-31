import React from 'react'
import { AbsoluteFill, useCurrentFrame } from 'remotion'
import { Headline } from '../components/ui'
import { Stage } from '../layout'
import { fall, rise } from '../motion'
import { C } from '../theme'
import { AgentToast, AppShot, cropAt, Highlight, IsoBackdrop, mapper, timeline } from './kit'

// The release train moves through the real pipeline screen. 400 frames.
const RECT = { x: 320, y: 180, w: 1280, h: 720 }
const STAGE_BOX = {
  QA: { x: 497, y: 270, w: 200, h: 72 },
  UAT: { x: 793, y: 226, w: 200, h: 72 },
}
const ROW = (y: number) => ({ x: 185, y, w: 1070, h: 45 })

export const V2Pipeline: React.FC = () => {
  const frame = useCurrentFrame()
  const crop = cropAt(frame, [
    [0, 170, 150, 1140],
    [60, 170, 170, 1140],
    [380, 170, 190, 1140],
  ])
  const m = mapper(RECT, crop)
  const layers = timeline(frame, [
    [0, '02-pipeline-start'],
    [60, '05-pipeline-dev-qa-running'],
    [150, '06-pipeline-in-qa'],
    [210, '07-pipeline-qa-uat-running'],
    [300, '08-pipeline-in-uat'],
  ])
  return (
    <AbsoluteFill style={{ opacity: Math.min(rise(frame, 0, 16), fall(frame, 384, 16)) }}>
      <IsoBackdrop tone="dark" />
      <Stage>
        <AppShot rect={RECT} url="127.0.0.1:3000/projects/…/pipeline" layers={layers} crop={crop}>
          <Highlight b={m.local(STAGE_BOX.QA)} start={64} end={200} label="Merge · validate · deploy" labelSide="bottom" />
          <Highlight b={m.local(ROW(460))} start={150} end={210} pad={2} color={C.success} />
          <Highlight b={m.local(STAGE_BOX.UAT)} start={214} end={390} label="Next stage" labelSide="top" />
          <Highlight b={m.local(ROW(505))} start={300} end={390} pad={2} color={C.success} />
        </AppShot>
        <AgentToast x={1040} y={720} start={64} end={200} agent="kiro" tool="promote_user_stories" text="Promoting US-0001, US-0002, US-0003 to QA (P0001): check-only validation running." />
        <AgentToast x={1040} y={720} start={214} end={390} agent="kiro" tool="wait_for_job" text="P0002 succeeded. US-0001 and US-0002 are in UAT." />
      </Stage>
      <Headline text="Dev → QA → UAT. One stage at a time." start={10} end={400} band="top" stagger={4} accent={['One', 'stage']} />
      <Headline text="Every promotion merges, validates, and deploys." start={150} end={400} accent={['validates,']} />
    </AbsoluteFill>
  )
}
