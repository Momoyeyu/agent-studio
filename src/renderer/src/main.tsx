import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { ToastProvider, TooltipProvider } from '@/ui'
import { BUILD_IDENTITY } from '../../shared/release-channel.ts'
import { App } from './App.tsx'
import './index.css'

document.title = BUILD_IDENTITY.appName

const rootElement = document.getElementById('root')
if (!rootElement) {
  throw new Error('Missing #root element')
}

createRoot(rootElement).render(
  <StrictMode>
    <TooltipProvider>
      <ToastProvider>
        <App />
      </ToastProvider>
    </TooltipProvider>
  </StrictMode>
)
