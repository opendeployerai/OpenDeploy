import React, { createContext, useContext } from 'react'
import { AbsoluteFill } from 'remotion'
import { BOX, STAGE } from './theme'

export type Format = 'landscape' | 'square' | 'portrait'

export type Layout = {
  format: Format
  width: number
  height: number
  /** Scale applied to the 1920x1080 stage. */
  stageScale: number
  /** Safe box in canvas pixels. */
  box: { x: number; y: number; w: number; h: number }
  headlineSize: number
  /** Center y of the headline bands above and below the safe box. */
  topBand: number
  bottomBand: number
  headlineWidth: number
}

export function makeLayout(format: Format): Layout {
  const [width, height] = format === 'landscape' ? [1920, 1080] : format === 'square' ? [1080, 1080] : [1080, 1920]
  const stageScale = format === 'landscape' ? 1 : 0.84
  const ox = (width - STAGE.w * stageScale) / 2
  const oy = (height - STAGE.h * stageScale) / 2
  const box = { x: ox + BOX.x * stageScale, y: oy + BOX.y * stageScale, w: BOX.w * stageScale, h: BOX.h * stageScale }
  return {
    format,
    width,
    height,
    stageScale,
    box,
    headlineSize: format === 'landscape' ? 60 : format === 'square' ? 50 : 76,
    topBand: format === 'portrait' ? box.y * 0.55 : box.y / 2,
    bottomBand: box.y + box.h + (height - box.y - box.h) / 2,
    headlineWidth: format === 'landscape' ? 1600 : 960,
  }
}

const LayoutContext = createContext<Layout>(makeLayout('landscape'))
export const LayoutProvider = LayoutContext.Provider
export const useLayout = () => useContext(LayoutContext)

/** The 1920x1080 stage, scaled and centered on the canvas. */
export const Stage: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { stageScale } = useLayout()
  return (
    <AbsoluteFill>
      <div
        style={{
          position: 'absolute',
          left: '50%',
          top: '50%',
          width: STAGE.w,
          height: STAGE.h,
          transform: `translate(-50%, -50%) scale(${stageScale})`,
        }}
      >
        {children}
      </div>
    </AbsoluteFill>
  )
}

/** Camera: scales and moves the stage content around a focus point (stage px). */
export const Camera: React.FC<{
  scale?: number
  x?: number
  y?: number
  originX?: number
  originY?: number
  /** In the 1:1 and 9:16 cutdowns, hold the camera still so the full-width safe box never crops. */
  holdInCutdowns?: boolean
  children: React.ReactNode
}> = ({ scale = 1, x = 0, y = 0, originX = STAGE.w / 2, originY = STAGE.h / 2, holdInCutdowns, children }) => {
  const { format } = useLayout()
  const hold = holdInCutdowns && format !== 'landscape'
  const s = hold ? 1 : scale
  const ox = hold ? STAGE.w / 2 : originX
  const oy = hold ? STAGE.h / 2 : originY
  return (
    <div
      style={{
        position: 'absolute',
        inset: 0,
        transformOrigin: `${ox}px ${oy}px`,
        transform: `translate(${hold ? 0 : x}px, ${hold ? 0 : y}px) scale(${s})`,
      }}
    >
      {children}
    </div>
  )
}
