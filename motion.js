// Ambient motion videos (Higgsfield-generated loops). Progressive enhancement:
// the CSS gradient mesh under each video is the fallback, so a blocked/failed video changes nothing.
(() => {
  const reduce = matchMedia("(prefers-reduced-motion: reduce)");
  const conn = navigator.connection;
  const saveData = () => conn?.saveData === true || /(^|-)2g$/.test(conn?.effectiveType ?? "");
  const videos = [...document.querySelectorAll("video[data-motion]")];
  if (!videos.length) return;

  const wanted = video => {
    if (reduce.matches || saveData() || document.hidden) return false;
    // The board loop only loads once a board is open.
    if (video.dataset.motion === "board" && !document.body.classList.contains("board-open")) return false;
    return video.dataset.inView !== "0";
  };

  function attach(video) {
    if (video.dataset.attached) return;
    video.dataset.attached = "1";
    const base = video.dataset.src;
    [["video/webm", ".webm"], ["video/mp4", ".mp4"]].forEach(([type, ext]) => {
      const source = document.createElement("source");
      source.src = base + ext;
      source.type = type;
      video.append(source);
    });
    video.addEventListener("canplay", () => video.parentElement?.classList.add("is-ready"), { once: true });
    video.addEventListener("error", () => video.parentElement?.classList.remove("is-ready"), true);
    video.load();
  }

  function sync() {
    videos.forEach(video => {
      if (wanted(video)) {
        attach(video);
        video.play?.().catch(() => { /* autoplay blocked: the gradient fallback stays */ });
      } else {
        video.pause?.();
        if (reduce.matches || saveData()) video.parentElement?.classList.remove("is-ready");
      }
    });
  }

  if ("IntersectionObserver" in window) {
    const observer = new IntersectionObserver(entries => {
      entries.forEach(entry => { entry.target.dataset.inView = entry.isIntersecting ? "1" : "0"; });
      sync();
    });
    videos.forEach(video => observer.observe(video));
  }
  document.addEventListener("visibilitychange", sync);
  reduce.addEventListener?.("change", sync);
  new MutationObserver(sync).observe(document.body, { attributes: true, attributeFilter: ["class"] });
  sync();
})();
