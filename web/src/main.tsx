import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import './inlineImages.css'
import './tips.css'
import App from './App.tsx'
import { installArrowFocus } from '@/lib/arrowFocus'
import { installImeGuard } from '@/lib/imeGuard'
import { installLeadBrackets } from '@/lib/leadBracket'
import { installClientLogs, reactErrorHandlers } from '@/lib/clientLogs'
import { installEdgeFades } from '@/lib/edgeFade'
import { installOverlayScroll } from '@/lib/overlayScroll'
import { installTips } from '@/lib/tips'

// **画面を作る前に据える**（設計§12-1）。描き始めてから据えると、最初の1描画で
// 起きたエラーだけが誰にも拾われない
installClientLogs()

const root = document.getElementById('root')!
/*
  **見張るのは `#root` ではなく `body`。** メモなどの面はポータルで `body` の直下へ
  出るので、`#root` だけを見ていると、**あとから出た面の端**が拾われない
  （2026-12-02 のレビュー対応。メモは `PopoverContent` の中でも繰る）。
*/
installEdgeFades(document.body)
installOverlayScroll()
installArrowFocus()
installImeGuard()
installLeadBrackets(document.body)
installTips()

createRoot(root, reactErrorHandlers()).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
