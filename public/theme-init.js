/*
 * Synchronous Theme Bootstrap (Zero-FOUC + Strict CSP Compatible)
 * ---------------------------------------------------------------------------
 * Runs render-blocking before first paint to set `data-theme` from localStorage
 * without requiring `'unsafe-inline'` in the Content-Security-Policy header.
 */
try {
  var savedTheme = localStorage.getItem('nasa-apod-theme');
  document.documentElement.setAttribute(
    'data-theme',
    savedTheme === 'light' || savedTheme === 'dark' ? savedTheme : 'dark'
  );
} catch (e) {
  document.documentElement.setAttribute('data-theme', 'dark');
}
