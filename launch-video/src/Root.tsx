import React from 'react'
import { Composition } from 'remotion'
import { Launch, type LaunchProps } from './Launch'
import { LaunchV2, V2_DURATION, type LaunchV2Props } from './v2/LaunchV2'
import { DURATION, FPS } from './theme'

// Music and SFX are on by default. Swap the bed with
//   --props='{"music":"audio/music-infinity.mp3"}'  or turn audio off with '{"music":null,"sfx":false}'.
const base: Omit<LaunchProps, 'format'> = { music: 'audio/music-ramp-it-up.mp3', sfx: true, narration: true }

const v2: Omit<LaunchV2Props, 'format'> = { music: 'audio/music-ramp-it-up.mp3', sfx: true, narration: true }

export const Root: React.FC = () => (
  <>
    {/* v2: 67 s multi-agent story with real screenshots. v1 compositions below are unchanged. */}
    <Composition id="LaunchV2-16x9" component={LaunchV2} durationInFrames={V2_DURATION} fps={FPS} width={1920} height={1080} defaultProps={{ ...v2, format: 'landscape' as const }} />
    <Composition id="LaunchV2-1x1" component={LaunchV2} durationInFrames={V2_DURATION} fps={FPS} width={1080} height={1080} defaultProps={{ ...v2, format: 'square' as const }} />
    <Composition id="LaunchV2-9x16" component={LaunchV2} durationInFrames={V2_DURATION} fps={FPS} width={1080} height={1920} defaultProps={{ ...v2, format: 'portrait' as const }} />
    <Composition id="Launch16x9" component={Launch} durationInFrames={DURATION} fps={FPS} width={1920} height={1080} defaultProps={{ ...base, format: 'landscape' as const }} />
    <Composition id="Launch1x1" component={Launch} durationInFrames={DURATION} fps={FPS} width={1080} height={1080} defaultProps={{ ...base, format: 'square' as const }} />
    <Composition id="Launch9x16" component={Launch} durationInFrames={DURATION} fps={FPS} width={1080} height={1920} defaultProps={{ ...base, format: 'portrait' as const }} />
  </>
)
