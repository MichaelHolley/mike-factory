import { h, onBeforeUnmount, render, watch } from "vue";
import type { IssuePhase } from "../../../src/runStatus.ts";
import { stepLook } from "../phase.ts";

/** Mirror the viewed run's phase without changing installed-app or home-screen icons. */
export function useRunFavicon(phase: () => IssuePhase | undefined) {
  const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');

  if (!link) return;

  const original = link.href;
  const theme = window.matchMedia("(prefers-color-scheme: dark)");

  const update = () => {
    const current = phase();

    if (!current) {
      link.href = original;
      return;
    }

    const look = stepLook[current];
    const container = document.createElement("div");
    container.className = look.hue;
    container.hidden = true;
    document.body.append(container);

    // Resolve the app's theme color before serializing a self-contained SVG.
    const color = getComputedStyle(container).color;

    render(
      h("svg", { xmlns: "http://www.w3.org/2000/svg", viewBox: "0 0 32 32" }, [
        h("rect", { width: 32, height: 32, rx: 6, fill: color }),
        h(look.icon, { x: 4, y: 4, width: 24, height: 24, color: "#fff" }),
      ]),
      container,
    );

    link.href = `data:image/svg+xml,${encodeURIComponent(container.innerHTML)}`;
    render(null, container);
    container.remove();
  };

  watch(phase, update, { immediate: true });
  theme.addEventListener("change", update);

  onBeforeUnmount(() => {
    theme.removeEventListener("change", update);
    link.href = original;
  });
}
