import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import Portal from './Portal'
import Manufacturing from './Manufacturing'
import './styles.css'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {/^\/manufacturing(\/(business|freelancer))?\/?$/.test(location.pathname) ? <Manufacturing /> : <Portal />}
  </StrictMode>,
)
