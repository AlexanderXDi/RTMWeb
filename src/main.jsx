// Intercept console logs and errors, send them to the backend
(function() {
  const apiBase = window.location.port === '5173' ? 'http://localhost:8080' : '';
  const originalLog = console.log;
  const originalWarn = console.warn;
  const originalError = console.error;
  const originalInfo = console.info;

  const sendLogToServer = (level, args) => {
    try {
      const message = args.map(arg => {
        if (typeof arg === 'object') {
          try {
            return JSON.stringify(arg);
          } catch (e) {
            return String(arg);
          }
        }
        return String(arg);
      }).join(' ');

      // Ignore logging requests themselves and initial app logs to prevent infinite recursion
      if (message.includes('/api/logs') || message.includes('!!! APP STARTING !!!')) {
        return;
      }

      fetch(apiBase + '/api/logs', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          timestamp: new Date().toISOString(),
          level: level,
          message: message
        })
      }).catch(err => {
        originalError.apply(console, ["[Logger Error]", err]);
      });
    } catch (e) {
      originalError.apply(console, ["[Logger Error]", e]);
    }
  };

  console.log = (...args) => {
    originalLog.apply(console, args);
    sendLogToServer('info', args);
  };

  console.info = (...args) => {
    originalInfo.apply(console, args);
    sendLogToServer('info', args);
  };

  console.warn = (...args) => {
    originalWarn.apply(console, args);
    sendLogToServer('warn', args);
  };

  console.error = (...args) => {
    originalError.apply(console, args);
    sendLogToServer('error', args);
  };

  window.addEventListener('error', (event) => {
    sendLogToServer('error', [`Uncaught Error: ${event.message} at ${event.filename}:${event.lineno}:${event.colno}`]);
  });

  window.addEventListener('unhandledrejection', (event) => {
    sendLogToServer('error', [`Unhandled Promise Rejection: ${event.reason}`]);
  });
})();

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.jsx'

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

