import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { isTauri } from './bridge'
import { Panel } from './Panel'
import './panel.css'

const root = document.documentElement
if (/Windows/i.test(navigator.userAgent)) root.dataset.os = 'windows'
// Outside the app (browser preview) draw a backdrop so the transparent card is visible.
if (!isTauri()) root.classList.add('preview')

createRoot(document.getElementById('panel-root')!).render(
  <StrictMode>
    <Panel />
  </StrictMode>,
)
