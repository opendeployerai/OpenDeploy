import React from 'react'
import { AbsoluteFill, useCurrentFrame } from 'remotion'
import { Headline } from '../components/ui'
import { Stage } from '../layout'
import { fall, rise } from '../motion'
import { C } from '../theme'
import { AppShot, cropAt, Highlight, IsoBackdrop, mapper, SHOT } from './kit'

// You set the rules once: the real Agent access screen. 480 frames.
const RECT = { x: 320, y: 180, w: 1280, h: 720 }

export const V2Rules: React.FC = () => {
  const frame = useCurrentFrame()
  const crop = cropAt(frame, [
    [0, 0, 0, 1440],
    [40, 0, 0, 1440],
    [110, 200, 470, 1040],
    [470, 200, 500, 1040],
  ])
  const m = mapper(RECT, crop)
  const nonProd = { x: 916, y: 621, w: 246, h: 179 } // Dev, QA, UAT, Hotfix selectors
  return (
    <AbsoluteFill style={{ opacity: Math.min(rise(frame, 0, 16), fall(frame, 464, 16)) }}>
      <IsoBackdrop tone="dark" />
      <Stage>
        <AppShot rect={RECT} url="127.0.0.1:3000/settings/agent" layers={[{ src: SHOT('03-agent-access'), opacity: 1 }]} crop={crop}>
          <Highlight b={m.local(nonProd)} start={150} end={300} label="Agents deploy here" labelSide="top" color={C.success} />
          <Highlight b={m.local({ x: 916, y: 817, w: 246, h: 32 })} start={270} label="Production needs your approval" labelSide="bottom" color={C.danger} />
        </AppShot>
      </Stage>
      <Headline text="You set the rules once." start={10} end={480} band="top" accent={['rules']} />
      <Headline text="Agents ship everywhere, except production." start={160} end={480} accent={['except', 'production.']} />
    </AbsoluteFill>
  )
}
