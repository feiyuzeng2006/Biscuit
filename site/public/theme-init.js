(() => {
  const key = "biscuit-site-theme";
  let pref;
  try { pref = localStorage.getItem(key); } catch {}
  const dark = pref === "dark" || (pref !== "light" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  document.documentElement.dataset.js = "";
})();
