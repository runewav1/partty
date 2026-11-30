/**
 * Lightweight command palette: filter + list render batched in rAF, small static command set.
 */

import type { PtyProgress } from "../pty/ptyProgress";
import {
	filterAndRankLexical,
	type LexicalSearchItem,
	normalizeQuery,
} from "./../util/lexicalSearch.ts";
import { hideSurface, showSurface } from "./../util/motion.ts";
import type { CommandIslandApi } from "./commandIsland";
import { mouseCursorForceVisible } from "./mouseCursor.ts";
import { type OverlayHandle, pushOverlay } from "./overlayStack.ts";
import { createProgressRing, updateProgressRing } from "./progressRing.ts";
import { createThemeSwatches } from "./themeSwatches";

export type PaletteCommand = {
	id: string;
	label: string;
	/** Extra searchable text (not shown), space-separated keywords ok */
	keywords?: string;
	/** Shown dimmed on the right when set (e.g. Ctrl+Shift+E) */
	hotkey?: string;
	/** Rich HTML label (optional). When set, innerHTML is used instead of textContent. */
	labelHtml?: string;
	/** Null reserves a hidden indicator for rows that can receive progress. */
	progress?: PtyProgress | null;
	appearance?:
		| "workspace-tab"
		| "workspace-pane"
		| "workspace-remote"
		| "workspace-match";
	onTab?: () => void;
	/** Live trailing text (e.g. elapsed time); patched in place on refresh. */
	status?: string;
	swatches?: readonly string[];
	fontSample?: string;
	preview?: () => void;
	tabCompletion?: string;
	remove?: () => void | Promise<void>;
	removeLabel?: string;
} & (
	| { run: () => void | Promise<void>; completion?: never }
	| { completion: string; run?: never }
);

export type CommandPaletteMount = {
	root: HTMLElement;
	input: HTMLInputElement;
	list: HTMLElement;
	getCommands: () => readonly PaletteCommand[];
	/** Optional prefiltered view whose order must not be changed by the ranker. */
	getFilteredCommands?: (
		query: string,
		refresh: () => void,
	) => readonly PaletteCommand[] | undefined;
	filteredEmptyText?: string | ((query: string) => string);
	onFilterClosed?: () => void;
	/** Load persisted / refresh before showing (e.g. custom commands). */
	onBeforeOpen?: () => Promise<void>;
	/** Called after close (success or cancel) so host can refocus terminal */
	onClosed?: () => void;
	/** Submit the input itself in a custom mode. Null consumes Enter without running. */
	getInputCommand?: (
		query: string,
		selected: PaletteCommand | undefined,
	) => PaletteCommand | null | undefined;
	onSelectionChanged?: (selected: PaletteCommand | undefined) => void;
	/** If set, Tab can complete or change the current query.
	 *  Receives the current input value and the currently selected command;
	 *  returns the new input value or null to do nothing. */
	onTabComplete?: (
		currentInput: string,
		selectedCommand: PaletteCommand | null,
	) => string | null;
	/**
	 * Single-key quick select (profile aliases). Return a command to run, or null.
	 */
	onQuickSelectKey?: (
		key: string,
		currentInput: string,
	) => PaletteCommand | null;
	/** If set, re‑renders the list every N ms while open (for live-updating labels). */
	refreshMs?: number;
	/** Shared command island; the palette is presented as one of its views. */
	island?: CommandIslandApi;
};

export type CommandPaletteOpenOptions = {
	query?: string;
};

type RankedCommand = PaletteCommand & LexicalSearchItem;

/** Keep failed palette actions observable without blocking the terminal with a modal. */
function reportPaletteError(context: string, err: unknown): void {
	// biome-ignore lint/suspicious/noConsole: Palette failures would otherwise disappear; a modal would steal focus from the terminal.
	console.error(`command palette: ${context}`, err);
}

function filterAndRankCommands(
	all: readonly PaletteCommand[],
	parts: string[],
): PaletteCommand[] {
	return filterAndRankLexical(all as RankedCommand[], parts);
}

export function createCommandPalette(mount: CommandPaletteMount): {
	open(opts?: CommandPaletteOpenOptions): void;
	close(): void;
	isOpen(): boolean;
	dispose(): void;
} {
	const {
		root,
		input,
		list,
		getCommands,
		getFilteredCommands,
		filteredEmptyText,
		onFilterClosed,
		onBeforeOpen,
		onClosed,
		getInputCommand,
		onSelectionChanged,
		onTabComplete,
		onQuickSelectKey,
		refreshMs,
		island,
	} = mount;
	let open = false;
	let opening = false;
	let selected = 0;
	let filtered: readonly PaletteCommand[] = [];
	let filterRaf = 0;
	let refreshTimer = 0;
	let pendingOpen: CommandPaletteOpenOptions | null = null;
	let overlay: OverlayHandle | null = null;
	let lastRenderSignature: string | null = null;
	let emptyMessage = "";
	const progressRows: { index: number; row: HTMLElement; ring: HTMLElement }[] =
		[];
	const statusRows: { index: number; element: HTMLElement }[] = [];

	/** Ordered, collision-free fingerprint of the rows the DOM should show. */
	function commandRowSignature(rows: readonly PaletteCommand[]): string {
		return JSON.stringify(
			rows.map((cmd) => [
				cmd.id,
				cmd.label,
				cmd.labelHtml ?? null,
				cmd.progress !== undefined,
				cmd.appearance ?? null,
				cmd.status !== undefined,
				cmd.hotkey ?? null,
				cmd.remove ? 1 : 0,
				cmd.removeLabel ?? null,
				cmd.swatches ?? null,
				cmd.fontSample ?? null,
			]),
		);
	}

	/** Point the listbox at the selected row without touching any row nodes. */
	function syncActiveDescendant(): void {
		const cur = filtered[selected];
		if (cur)
			list.setAttribute("aria-activedescendant", `palette-opt-${cur.id}`);
		else list.removeAttribute("aria-activedescendant");
		onSelectionChanged?.(cur);
	}

	function applyFilter(skipUnchanged = false): void {
		const selectedId =
			skipUnchanged && !filterRaf ? filtered[selected]?.id : undefined;
		const custom = getFilteredCommands?.(input.value, refreshFilter);
		filtered =
			custom ??
			filterAndRankCommands(getCommands(), normalizeQuery(input.value));
		emptyMessage =
			custom && !filtered.length
				? typeof filteredEmptyText === "function"
					? filteredEmptyText(input.value)
					: (filteredEmptyText ?? "")
				: "";
		const retained = selectedId
			? filtered.findIndex((cmd) => cmd.id === selectedId)
			: -1;
		selected =
			retained >= 0
				? retained
				: Math.min(selected, Math.max(0, filtered.length - 1));
		const signature = emptyMessage || commandRowSignature(filtered);
		if (skipUnchanged && signature === lastRenderSignature) {
			// Rows already match, so skip node reconstruction (which would drop
			// hover state and could swallow a click mid-press). Re-derive the
			// active class + aria because an input may have reset `selected` and
			// its filter frame may not have run yet.
			updateSelectionClassesOnly();
			for (const { index, row, ring } of progressRows) {
				updateProgressRing(row, ring, filtered[index]?.progress);
			}
			for (const { index, element } of statusRows) {
				const status = filtered[index]?.status ?? "";
				if (element.textContent !== status) element.textContent = status;
			}
			return;
		}
		renderList();
		lastRenderSignature = signature;
	}

	function refreshFilter(): void {
		if (open && !filterRaf) applyFilter(true);
	}

	function scheduleFilter(): void {
		if (filterRaf) cancelAnimationFrame(filterRaf);
		filterRaf = requestAnimationFrame(() => {
			filterRaf = 0;
			applyFilter();
		});
	}

	function renderList(): void {
		progressRows.length = 0;
		statusRows.length = 0;
		const frag = document.createDocumentFragment();
		if (emptyMessage) {
			const empty = document.createElement("li");
			empty.className = "command-palette-empty";
			empty.setAttribute("role", "presentation");
			empty.textContent = emptyMessage;
			frag.appendChild(empty);
		}
		for (let i = 0; i < filtered.length; i++) {
			const cmd = filtered[i]!;
			const li = document.createElement("li");
			li.setAttribute("role", "option");
			li.id = `palette-opt-${cmd.id}`;
			li.className = "command-palette-item";
			if (cmd.appearance)
				li.classList.add(`command-palette-item--${cmd.appearance}`);
			if (i === selected) li.classList.add("command-palette-item--active");
			li.dataset.index = String(i);
			const row = document.createElement("div");
			row.className = "command-palette-item-row";
			if (cmd.progress !== undefined) {
				const ring = createProgressRing();
				updateProgressRing(li, ring, cmd.progress);
				progressRows.push({ index: i, row: li, ring });
				row.appendChild(ring);
			}
			const lab = document.createElement("span");
			lab.className = "command-palette-item-label";
			if (cmd.labelHtml) {
				lab.innerHTML = cmd.labelHtml;
			} else {
				lab.textContent = cmd.label;
			}
			row.appendChild(lab);
			if (cmd.fontSample) {
				lab.classList.add("command-palette-font-sample");
				lab.style.setProperty("--palette-font-sample", cmd.fontSample);
			}
			if (cmd.swatches?.length)
				row.appendChild(createThemeSwatches(cmd.swatches));
			if (cmd.preview || cmd.fontSample) {
				li.addEventListener("mouseenter", () => {
					selected = i;
					updateSelectionClassesOnly();
				});
			}
			if (cmd.status !== undefined) {
				const status = document.createElement("span");
				status.className = "command-palette-item-status";
				status.textContent = cmd.status;
				statusRows.push({ index: i, element: status });
				row.appendChild(status);
			}
			if (cmd.remove) {
				const index = i;
				const del = document.createElement("button");
				del.type = "button";
				del.className = "command-palette-item-remove";
				del.title = cmd.removeLabel ?? "Remove command";
				del.setAttribute("aria-label", cmd.removeLabel ?? "Remove command");
				del.textContent = "Remove";
				del.addEventListener("click", (e) => {
					e.preventDefault();
					e.stopPropagation();
					// Rows can be reused across interval refreshes, so resolve the
					// command from the current filtered list at click time instead
					// of the snapshot this node was originally built from.
					void (async () => {
						try {
							await filtered[index]?.remove?.();
						} catch (err) {
							reportPaletteError("remove command", err);
						} finally {
							// A partially applied remove should still refresh the list.
							applyFilter();
						}
					})();
				});
				row.appendChild(del);
			}
			if (cmd.hotkey?.trim()) {
				const hk = document.createElement("kbd");
				hk.className = "command-palette-item-hk";
				hk.textContent = cmd.hotkey.trim();
				row.appendChild(hk);
			}
			li.appendChild(row);
			frag.appendChild(li);
		}
		list.replaceChildren(frag);
		syncActiveDescendant();
	}

	function updateSelectionClassesOnly(): void {
		const items = list.querySelectorAll(".command-palette-item");
		items.forEach((el, i) => {
			el.classList.toggle("command-palette-item--active", i === selected);
		});
		syncActiveDescendant();
	}

	function scrollSelectedIntoView(): void {
		const el = list.querySelector(`[data-index="${selected}"]`);
		el?.scrollIntoView({ block: "nearest" });
	}

	async function runCommand(cmd: PaletteCommand): Promise<void> {
		if (cmd.completion !== undefined) {
			completeInput(cmd.completion);
			input.focus();
			return;
		}
		closePalette(true);
		try {
			await Promise.resolve(cmd.run());
		} catch (err) {
			reportPaletteError(`run "${cmd.id}"`, err);
		} finally {
			onClosed?.();
		}
	}

	function completeInput(value: string): void {
		input.value = value;
		input.setSelectionRange(value.length, value.length);
		selected = 0;
		scheduleFilter();
	}

	function runSelected(): void {
		const cmd = filtered[selected];
		if (!cmd) return;
		void runCommand(cmd);
	}

	function openPalette(opts?: CommandPaletteOpenOptions): void {
		if (open || opening) return;
		opening = true;
		pendingOpen = opts ?? null;
		void (async () => {
			try {
				await onBeforeOpen?.();
				if (open) return;
				open = true;
				overlay = pushOverlay(() => closePalette(false));
				island?.present("palette");
				mouseCursorForceVisible(true);
				showSurface(root, "command-palette--hidden");
				root.setAttribute("aria-hidden", "false");
				const q = pendingOpen?.query ?? "";
				pendingOpen = null;
				input.value = q;
				selected = 0;
				applyFilter();
				if (refreshMs) {
					refreshTimer = window.setInterval(() => applyFilter(true), refreshMs);
				}
				requestAnimationFrame(() => {
					input.focus();
					const len = input.value.length;
					input.setSelectionRange(len, len);
				});
			} catch (err) {
				reportPaletteError("open", err);
			} finally {
				opening = false;
			}
		})();
	}

	function closePalette(skipFocus = false): void {
		if (!open) return;
		open = false;
		onFilterClosed?.();
		if (filterRaf) cancelAnimationFrame(filterRaf);
		filterRaf = 0;
		overlay?.release();
		overlay = null;
		island?.dismiss("palette");
		mouseCursorForceVisible(false);
		root.setAttribute("aria-hidden", "true");
		if (refreshTimer) {
			window.clearInterval(refreshTimer);
			refreshTimer = 0;
		}
		if (!skipFocus) onClosed?.();
		hideSurface(root, "command-palette--hidden", () => {
			list.replaceChildren();
			progressRows.length = 0;
			statusRows.length = 0;
			lastRenderSignature = null;
		});
	}

	function onInput(): void {
		selected = 0;
		scheduleFilter();
	}

	function onRootPointerDown(e: PointerEvent): void {
		if (e.target === root) closePalette(false);
	}

	function onListClick(e: MouseEvent): void {
		const t = (e.target as HTMLElement).closest("[data-index]");
		if (!t) return;
		const idx = Number((t as HTMLElement).dataset.index);
		if (Number.isFinite(idx) && idx >= 0 && idx < filtered.length) {
			selected = idx;
			runSelected();
		}
	}

	function flushFilter(): void {
		if (!filterRaf) return;
		cancelAnimationFrame(filterRaf);
		filterRaf = 0;
		applyFilter();
	}

	function onKeyDown(e: KeyboardEvent): void {
		if (!open || e.isComposing) return;
		// Escape is handled by the shared overlay stack.
		if (e.key === "ArrowDown") {
			flushFilter();
			e.preventDefault();
			e.stopPropagation();
			if (filtered.length) selected = (selected + 1) % filtered.length;
			updateSelectionClassesOnly();
			scrollSelectedIntoView();
			return;
		}
		if (e.key === "ArrowUp") {
			flushFilter();
			e.preventDefault();
			e.stopPropagation();
			if (filtered.length)
				selected = (selected - 1 + filtered.length) % filtered.length;
			updateSelectionClassesOnly();
			scrollSelectedIntoView();
			return;
		}
		if (e.key === "Enter") {
			e.preventDefault();
			e.stopPropagation();
			flushFilter();
			const command = getInputCommand?.(input.value, filtered[selected]);
			if (command === undefined) runSelected();
			else if (command) void runCommand(command);
			return;
		}
		if (e.key === "Tab") flushFilter();
		if (e.key === "Tab" && (onTabComplete || filtered[selected]?.onTab)) {
			e.preventDefault();
			e.stopPropagation();
			const sel = filtered[selected] ?? null;
			if (sel?.onTab) {
				sel.onTab();
				applyFilter(true);
				return;
			}
			const next = onTabComplete?.(input.value, sel);
			if (next != null) completeInput(next);
			return;
		}
		if (
			onQuickSelectKey &&
			!e.ctrlKey &&
			!e.altKey &&
			!e.metaKey &&
			e.key.length === 1
		) {
			const cmd = onQuickSelectKey(e.key, input.value);
			if (cmd) {
				e.preventDefault();
				e.stopPropagation();
				void runCommand(cmd);
			}
		}
	}

	input.addEventListener("input", onInput);
	input.addEventListener("keydown", onKeyDown);
	root.addEventListener("pointerdown", onRootPointerDown);
	list.addEventListener("click", onListClick);

	island?.adopt({
		id: "palette",
		element: root,
		hiddenClass: "command-palette--hidden",
		isOpen: () => open,
		close: () => closePalette(false),
	});

	return {
		open: openPalette,
		close: closePalette,
		isOpen: () => open,
		dispose: () => {
			input.removeEventListener("input", onInput);
			input.removeEventListener("keydown", onKeyDown);
			root.removeEventListener("pointerdown", onRootPointerDown);
			list.removeEventListener("click", onListClick);
			if (filterRaf) cancelAnimationFrame(filterRaf);
			if (refreshTimer) window.clearInterval(refreshTimer);
			closePalette(true);
		},
	};
}
