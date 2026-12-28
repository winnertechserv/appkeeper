/* Runs before the page paints, so the saved light or dark choice never flashes the wrong one. */
(function () {
  var saved = null;
  try { saved = localStorage.getItem('ak-theme'); } catch (e) { /* storage is off: follow the system */ }
  var dark = matchMedia('(prefers-color-scheme: dark)');
  var apply = function () { document.documentElement.dataset.theme = saved || (dark.matches ? 'dark' : 'light'); };
  apply();
  dark.addEventListener('change', apply);
  window.setTheme = function (name) {
    saved = name;
    try { localStorage.setItem('ak-theme', name); } catch (e) { /* the choice lasts until reload */ }
    apply();
  };
})();
