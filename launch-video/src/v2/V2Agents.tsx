import React from 'react'
import { AbsoluteFill, useCurrentFrame } from 'remotion'
import { AgentPanel, type ToolCall } from '../components/screens'
import { Headline } from '../components/ui'
import { Stage } from '../layout'
import { fall, keys, rise, tween } from '../motion'
import { C } from '../theme'
import { AppShot, cropAt, Highlight, IsoBackdrop, mapper, SHOT } from './kit'

// Two agents at once: kiro runs the release train, claude-code fixes an urgent bug. 460 frames.
// Tool calls and results are the real ones from the sample run (scenario-log).
const KIRO: ToolCall[] = [
  { at: 52, done: 74, tool: 'get_workflow_guide', result: 'Org-to-org and version control flows' },
  { at: 80, done: 104, tool: 'list_user_stories', result: 'US-0001, US-0002, US-0003 in Dev' },
  { at: 232, done: 262, tool: 'promote_user_stories', result: 'US-0001..0003 → QA · promotion P0001' },
]
const CLAUDE: ToolCall[] = [
  { at: 120, done: 142, tool: 'list_changes', result: '4 changes in Hotfix (source tracking)' },
  { at: 150, done: 178, tool: 'create_user_story', result: 'US-0004 “Invoice tier hotfix” on feature/US-0004' },
  { at: 186, done: 220, tool: 'commit_to_user_story', result: '2 components committed and pushed' },
]

const RIGHT = { x: 940, y: 180, w: 660, h: 720 }

export const V2Agents: React.FC = () => {
  const frame = useCurrentFrame()
  const crop = cropAt(frame, [
    [0, 185, 380, 760],
    [200, 185, 380, 760],
    [240, 185, 440, 760],
  ])
  const m = mapper(RIGHT, crop)
  const row = { x: 185, y: 676, w: 1070, h: 61 }
  return (
    <AbsoluteFill style={{ opacity: Math.min(rise(frame, 0, 16), fall(frame, 444, 16)) }}>
      <IsoBackdrop tone="dark" />
      <Stage>
        <AgentPanel
          frame={frame}
          rect={{ x: 320, y: 180, w: 600, h: 350 }}
          title="Kiro · MCP · Dev → QA → UAT"
          prompt="Promote US-0001 to US-0003 to QA."
          typeStart={8}
          sendAt={46}
          calls={KIRO}
          scroll={keys(frame, [[200, 0], [236, 70]])}
          focus={tween(frame, 40, 60, 0, 1) * (1 - tween(frame, 110, 130, 0, 1)) + tween(frame, 226, 244, 0, 1) * (1 - tween(frame, 300, 320, 0, 1))}
        />
        <AgentPanel
          frame={frame}
          rect={{ x: 320, y: 550, w: 600, h: 350 }}
          title="Claude Code · MCP · Hotfix"
          prompt="Fix the invoice tier bug in Hotfix."
          typeStart={70}
          sendAt={112}
          calls={CLAUDE}
          scroll={keys(frame, [[176, 0], [196, 60]])}
          focus={tween(frame, 108, 126, 0, 1) * (1 - tween(frame, 222, 240, 0, 1))}
        />
        <AppShot
          rect={RIGHT}
          url="127.0.0.1:3000/projects/…?tab=stories"
          layers={[{ src: SHOT('04-stories'), opacity: 1 }]}
          crop={crop}
          glow={tween(frame, 180, 200, 0, 1) * (1 - tween(frame, 330, 350, 0, 1))}
        >
          <Highlight b={m.local(row)} start={206} pad={2} color="#A78BFA" label="Opened by the agent" labelSide="bottom" />
        </AppShot>
      </Stage>
      <Headline text="Two agents. Two features. At the same time." start={10} end={460} band="top" stagger={4} accent={['same', 'time.']} />
      <Headline text="Each in its own org. No collisions." start={270} end={460} accent={['own', 'org.']} />
    </AbsoluteFill>
  )
}
