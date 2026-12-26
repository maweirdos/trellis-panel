import '@workspace/theme.css'
import '@workspace/styles/my-scrollbar.css'
import './style.css'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { installOverlayScrollbars } from '@workspace/overlay-scrollbar'
import { installTitleTooltips } from '@workspace/title-tooltip'
import { App } from './App'

installOverlayScrollbars()
installTitleTooltips()

const root = document.getElementById('root')
if (!root) throw Error('Missing application root')
createRoot(root).render(<React.StrictMode><App /></React.StrictMode>)
