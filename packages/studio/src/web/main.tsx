import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import './styles/tokens.css'
import './styles/app.css'
import './styles/navigation.css'
import './styles/hub-agents.css'
import './styles/appearance.css'
import './styles/dropdown.css'
import './styles/workbench.css'
import './styles/project-workspace.css'
import './styles/settings-surfaces.css'
import './styles/studio-polish.css'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
