import { onBeforeUnmount, watch } from "vue";
import type { IssuePhase } from "../../../src/runStatus.ts";
import factoryIcon from "../../public/icons/icon.svg?raw";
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

    container.remove();

    // Badge the original mark in its empty top-right corner, keeping the factory recognizable.
    const svg = factoryIcon.replace(
      /<\/svg>\s*$/,
      `<circle cx="416" cy="96" r="80" fill="${color}" stroke="#fff" stroke-width="24" /></svg>`,
    );

    link.href = `data:image/svg+xml,${encodeURIComponent(svg)}`;
  };

  watch(phase, update, { immediate: true });
  theme.addEventListener("change", update);

  onBeforeUnmount(() => {
    theme.removeEventListener("change", update);
    link.href = original;
  });
}
