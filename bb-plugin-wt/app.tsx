import {
  definePluginApp,
  experimental_copyToClipboard as copyToClipboard,
  experimental_useSidebarThreads as useSidebarThreads,
  useBbContext,
  useSidebarSplitLayout,
} from "@get-bb/plugin-sdk/app";
import { useEffect, useRef } from "react";
import "./app.css";

const FOOTER = "[data-follow-up-composer-footer]";
const KIND = '[data-option-display][title^="Environment: "]';
const BRANCH = "[data-promptbox-hide-branch-compact]";
const COPIED_MS = 1200;

/** bb's own text stays in the page and is hidden by CSS: React owns that text, and leaves attributes it did not set alone. */
function label(chip: HTMLElement, name: string, sameAsBranch: boolean) {
  if (chip.dataset.wtName !== name) {
    chip.dataset.wtName = name;
    chip.title = `Copy worktree name: ${name}`;
    chip.setAttribute("aria-label", chip.title);
    chip.setAttribute("role", "button");
    chip.tabIndex = 0;
  }
  chip.toggleAttribute("data-wt-same-as-branch", sameAsBranch);
}

function unlabel(chip: HTMLElement) {
  for (const name of ["data-wt-name", "data-wt-same-as-branch", "data-wt-copied", "title", "aria-label", "role", "tabindex"]) chip.removeAttribute(name);
}

/** Draws nothing: a component is where a plugin has bb's threads. */
function WorktreeName() {
  const { threadId } = useBbContext();
  const { threads } = useSidebarThreads();
  const split = useSidebarSplitLayout();
  const mark = useRef(() => {});
  mark.current = () => {
    for (const footer of document.querySelectorAll(FOOTER)) {
      const chip = footer.querySelector(KIND)?.parentElement;
      if (!chip) continue;
      const paneId = footer.closest("[data-split-pane-id]")?.getAttribute("data-split-pane-id");
      const shown = split ? split.panes.find((pane) => pane.paneId === paneId)?.threadId : threadId;
      const environment = threads.find((t) => t.id === shown)?.environment;
      const name = environment?.isWorktree && environment.path?.split("/").filter(Boolean).at(-1);
      if (name) label(chip, name, name === chip.parentElement?.querySelector(BRANCH)?.textContent?.trim());
      else if (chip.dataset.wtName) unlabel(chip);
    }
  };

  useEffect(() => mark.current(), [threads, threadId, split]);
  useEffect(() => {
    const observer = new MutationObserver(() => mark.current());
    observer.observe(document.body, { childList: true, subtree: true });

    const copy = async (e: Event) => {
      const chip = e.target instanceof Element && e.target.closest<HTMLElement>("[data-wt-name]");
      const name = chip && chip.dataset.wtName;
      if (!name || !(await copyToClipboard({ text: name }))) return;
      // "Copied" is shorter than most names, and the row must not move.
      chip.style.minWidth = `${chip.offsetWidth}px`;
      chip.dataset.wtCopied = "";
      setTimeout(() => {
        chip.style.minWidth = "";
        chip.removeAttribute("data-wt-copied");
      }, COPIED_MS);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.key !== "Enter" && e.key !== " ") || !(e.target instanceof Element && e.target.matches("[data-wt-name]"))) return;
      e.preventDefault();
      void copy(e);
    };
    document.addEventListener("click", copy);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      observer.disconnect();
      document.removeEventListener("click", copy);
      document.removeEventListener("keydown", onKeyDown);
      document.querySelectorAll<HTMLElement>("[data-wt-name]").forEach(unlabel);
    };
  }, []);
  return null;
}

export default definePluginApp((app) => {
  app.slots.experimental_appOverlay({ id: "worktree-name", component: WorktreeName });
});
