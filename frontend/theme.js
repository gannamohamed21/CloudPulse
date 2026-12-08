(() => {
  const preference = window.matchMedia("(prefers-color-scheme: dark)");
  let selected;
  try { selected = localStorage.getItem("cloudpulse_theme"); } catch { /* Storage may be disabled. */ }
  if (selected !== "light" && selected !== "dark") selected = null;

  function applyTheme() {
    const theme = selected || (preference.matches ? "dark" : "light");
    document.documentElement.dataset.theme = theme;
    const toggle = document.getElementById("theme-toggle");
    if (toggle) {
      toggle.setAttribute("aria-pressed", String(theme === "dark"));
      toggle.querySelector(".theme-icon").textContent = theme === "dark" ? "☾" : "☀";
    }
    window.dispatchEvent(new Event("cloudpulse-theme"));
  }

  applyTheme();
  preference.addEventListener("change", () => { if (!selected) applyTheme(); });
  document.addEventListener("DOMContentLoaded", () => {
    document.getElementById("theme-toggle").addEventListener("click", () => {
      selected = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
      try { localStorage.setItem("cloudpulse_theme", selected); } catch { /* Keep the current tab preference. */ }
      applyTheme();
    });
    applyTheme();
  });
})();
