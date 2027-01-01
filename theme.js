// Runs before the page is drawn, so a saved choice doesn't flash.
try { const t = localStorage.getItem("bastion-theme"); if (t) document.documentElement.dataset.theme = t; } catch {}
