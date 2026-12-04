'use strict';
// Vanta Cells background in its stock colours; the dark theme only dims it (style.css).
// Loaded after the file list is on screen, so it never delays opening.
(() => {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const load = (src) => new Promise((resolve, reject) => {
    const script = document.createElement('script');
    Object.assign(script, { src, onload: resolve, onerror: reject });
    document.head.append(script);
  });
  window.addEventListener('load', () => setTimeout(async () => {
    try {
      await load('vendor/three.r134.min.js');
      await load('vendor/vanta.cells-0.5.24.min.js');
      window.VANTA.CELLS({
        el: '#vanta', mouseControls: true, touchControls: true, gyroControls: false,
        minHeight: 200, minWidth: 200, scale: 1, scaleMobile: 2,
      });
    } catch {
      // No WebGL or a failed download: the plain theme background stays.
    }
  }, 50));
})();
