import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './styles/mobile.css'
import { App } from './App'

const mountNode = document.getElementById('root')
if (mountNode) {
  createRoot(mountNode).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
}
