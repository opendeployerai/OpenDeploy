import { loadFont as loadGeist } from '@remotion/google-fonts/Geist'
import { loadFont as loadGeistMono } from '@remotion/google-fonts/GeistMono'

// loadFont blocks rendering (delayRender) until the files are ready, so frame 0
// already uses Geist instead of a fallback font.
export const SANS = loadGeist('normal', { weights: ['400', '500', '600', '700'], subsets: ['latin'] }).fontFamily
export const MONO = loadGeistMono('normal', { weights: ['400', '500'], subsets: ['latin'] }).fontFamily

// OpenDeployer's palette (app/globals.css, converted from oklch).
export const C = {
  night: '#050B17',
  navy: '#0A1730',
  navy2: '#102447',
  primary: '#1F4E8C',
  primaryBright: '#3B74C4',
  sky: '#8DB4F0',
  bg: '#F6F8FB',
  card: '#FFFFFF',
  border: '#E2E7EE',
  fg: '#121D2F',
  muted: '#5C6B82',
  soft: '#EEF2F8',
  success: '#1F9D63',
  successSoft: '#E3F5EC',
  danger: '#E5484D',
  dangerSoft: '#FDECEC',
  violet: '#7C3AED',
  violetSoft: '#F1EAFE',
  diffAdd: '#E6F6EC',
  diffAddFg: '#13693F',
}

export const FPS = 60
export const DURATION = 1800 // 30 s

// The stage is designed at 1920x1080. Everything that matters sits in this
// centered safe box, so the 1:1 and 9:16 cutdowns keep it in frame.
export const STAGE = { w: 1920, h: 1080 }
export const BOX = { x: 320, y: 180, w: 1280, h: 720 }
