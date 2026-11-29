import { FitAddon } from "@xterm/addon-fit";
import type { ImageAddon } from "@xterm/addon-image";
import type { LigaturesAddon } from "@xterm/addon-ligatures";
import type { SerializeAddon } from "@xterm/addon-serialize";
import { UnicodeGraphemesAddon } from "@xterm/addon-unicode-graphemes";
import { type ITerminalOptions, type ITheme, Terminal } from "@xterm/xterm";
import {
	afterAnimationFrames,
	animateClass,
	motionDisabled,
} from "./../util/motion";
import type { CursorTrailOptions } from "./cursorTrail";
import { scheduleReclaim } from "./wbmem";
import { clampZoomFontSize } from "./zoomStep";

const MAIN_PANE_ID = "main";

export type XtermFontWeight =
	| "normal"
	| "bold"
	| "100"
	| "200"
	| "300"
	| "400"
	| "500"
	| "600"
	| "700"
	| "800"
	| "900";

export type PaneLeaf = { kind: "leaf"; id: string };
export type PaneSplit = {
	kind: "split";
	dir: "h" | "v";
	/** 0–1 fraction allocated to `a` */
	ratio: number;
	a: PaneNode;
	b: PaneNode;
};
export type PaneNode = PaneLeaf | PaneSplit;

export type PaneTerminal = {
	term: Terminal;
	fit: FitAddon;
	image?: ImageAddon;
	ligatures?: LigaturesAddon;
	serialize?: SerializeAddon;
	host: HTMLElement;
	/** Row wrapping the terminal host element. */
	row: HTMLElement;
	/** Current pane id in the owning host's terminal map (tracks renames). */
	paneId: string;
	/** Stable per-terminal id used for PTY association. Never changes when the
	 * pane is re-keyed or moved between tabs, so the session always resolves to
	 * the same process deterministically. */
	sessionId: string;
	/** Absent when this terminal follows the global font size. */
	zoomFontSize?: number;
};

/** Monotonic component so ids never recur, even within the same millisecond. */
let sessionIdSequence = 0;

/**
 * Stable per-terminal id for PTY association. Timestamp + sequence + a short
 * random marker: cheap, never recurring, and self-documenting for logging.
 */
function createSessionId(): string {
	const ts = Date.now().toString(36);
	const seq = (sessionIdSequence++).toString(36).padStart(2, "0");
	const marker = Math.random().toString(36).slice(2, 8);
	return `${ts}-${seq}${marker}`;
}

export type FloatingPaneState = {
	x: number;
	y: number;
	width: number;
	height: number;
	z: number;
	/** Stay on screen across workspace tab switches (not default). */
	follow?: boolean;
};

export type PaneDescriptor = {
	id: string;
	name?: string;
	type: "terminal";
	focused: boolean;
	floating: boolean;
	cols?: number;
	rows?: number;
	cellWidth?: number;
	cellHeight?: number;
	fontSize?: number;
};

/** Hyprland-inspired tiled insert styles (see `insertPaneNearFocused`). */
export type SplitLayoutStyle = "balanced" | "dwindle" | "master";

/** Default master-area fraction (Hyprland-style mfact). */
const MASTER_SPLIT_RATIO = 0.68;

export type PaneHostOptions = {
	scrollbackLines: number;
	fontStack: string;
	/** Load the image addon (requires the OpenConsole-sideloaded PTY host). */
	sideloadOpenconsole: boolean;
	cursorStyle: "block" | "underline" | "bar";
	cursorBlink: boolean;
	cursorInactiveStyle?: "outline" | "block" | "bar" | "underline" | "none";
	cursorWidth?: number;
	/** Flat kitty-style cursor trail options (see `CursorTrailOptions`). */
	cursorTrail?: number;
	cursorTrailDecay?: [number, number];
	cursorTrailStartThreshold?: number | [number, number];
	cursorTrailColor?: string;
	altClickMovesCursor: boolean;
	fontSize: number;
	fontWeight?: string;
	fontWeightBold?: string;
	lineHeight?: number;
	letterSpacing?: number;
	drawBoldTextInBrightColors: boolean;
	smoothScrollDuration: number;
	scrollSensitivity?: number;
	fastScrollSensitivity?: number;
	minimumContrastRatio?: number;
	getTheme: (paneId: string) => ITheme;
	getPaneName?: (paneId: string) => string | undefined;
	getPaneCssVars?: (paneId: string) => Record<string, string> | null;
	getSplitLayoutStyle?: () => SplitLayoutStyle;
	focusFollowsCursor: () => boolean;
	onPaneFocus: (paneId: string, created?: boolean) => void;
	onPaneSwapAdjacent?: (paneId: string, dir: "h" | "v") => boolean;
	onPaneCreated: (paneId: string, pt: PaneTerminal) => void;
	onPaneDisposed: (paneId: string, sessionId: string) => void;
	/** When true, skip the pane-enter scale/fade (e.g. webview rehydrate boot). */
	suppressEnterAnimation?: () => boolean;
	/** Called after internal layout changes (split, gutter drag, mount) so PTY cols/rows stay in sync. */
	onPaneLayout?: () => void;
	/** Called while resize interactions preview DOM geometry so terminal fitting can be deferred. */
	onPaneLayoutDrag?: (dragging: boolean) => void;
	/** Called after pane positions change (e.g. drag-drop swap) so layout can be persisted. */
	onPaneReorder?: () => void;
	/** Global mount for `follow` floats (stays visible across tab switches). */
	followMount?: HTMLElement;
	/** Apply focused styling across all pane hosts (variable opacity, etc.). */
	applyPaneFocusClasses?: (focusedId: string) => void;
	/** Global keyboard/visual focus (may differ from host `focusedId` when follow is on). */
	getGlobalFocusedPaneId?: () => string | null;
	/** Give the app first choice of focus after a pane layout action. */
	resolveFocusAfterLayout?: (fallback: string) => boolean;
	/** Root leaf id (per workspace tab). Defaults to `"main"`. */
	rootPaneId?: string;
	/** Allocate a live pane id (`{tab}{slot}` / `*{slot}`). */
	allocPaneId?: () => string;
	/** Handler for OSC 8 semantic hyperlinks. */
	linkHandler?: {
		activate: (event: MouseEvent, uri: string) => void;
		hover?: (event: MouseEvent, uri: string) => void;
		leave?: () => void;
	};
};

type SplitResizeAxis = "h" | "v";
type CornerEdge = "left" | "right" | "top" | "bottom";
type ResizeEdgeX = "left" | "right" | "none";
type ResizeEdgeY = "top" | "bottom" | "none";

type AncestorSplitInfo = {
	splitEl: HTMLElement;
	dir: SplitResizeAxis;
	sign: number;
	span: number;
	startRatio: number;
};

export type LeafGeometry = {
	id: string;
	left: number;
	top: number;
	right: number;
	bottom: number;
	cx: number;
	cy: number;
};

type PaneRect = {
	left: number;
	top: number;
	width: number;
	height: number;
};

type PaneMotionSnapshot = Map<string, DOMRect>;

/** Current uniform focus-scale factor on a pane leaf (1 when not scaled). */
function focusScaleOf(el: HTMLElement): number {
	const value = getComputedStyle(el).scale;
	if (!value || value === "none") return 1;
	const scale = Number.parseFloat(value);
	return Number.isFinite(scale) && scale > 0 ? scale : 1;
}

/**
 * Destination rect without the centre-origin focus scale, which is disabled
 * by `.pane-leaf--moving`. The source snapshot stays visual so the animation
 * starts where the pane was actually displayed, including interrupted motion.
 */
function paneLayoutRect(el: HTMLElement): PaneRect {
	const rect = el.getBoundingClientRect();
	const scale = focusScaleOf(el);
	if (scale === 1) return rect;
	const width = rect.width / scale;
	const height = rect.height / scale;
	return {
		left: rect.left + (rect.width - width) / 2,
		top: rect.top + (rect.height - height) / 2,
		width,
		height,
	};
}

type FocusDir =
	| "h"
	| "v"
	| "left"
	| "right"
	| "up"
	| "down"
	| "ArrowLeft"
	| "ArrowRight"
	| "ArrowUp"
	| "ArrowDown";

export function directionalAdjacentLeafId(
	geometries: LeafGeometry[],
	fromId: string,
	dir: FocusDir,
): string | null {
	const current = geometries.find((leaf) => leaf.id === fromId);
	if (!current) return null;
	const normalized =
		dir === "ArrowLeft"
			? "left"
			: dir === "ArrowRight"
				? "right"
				: dir === "ArrowUp"
					? "up"
					: dir === "ArrowDown"
						? "down"
						: dir;
	const horizontal = normalized === "left" || normalized === "right";
	const neg = normalized === "left" || normalized === "up";

	let best: { id: string; score: number } | null = null;
	for (const leaf of geometries) {
		if (leaf.id === fromId) continue;
		const dx = leaf.cx - current.cx;
		const dy = leaf.cy - current.cy;
		const directional = horizontal
			? neg
				? dx < -6
				: dx > 6
			: neg
				? dy < -6
				: dy > 6;
		if (!directional) continue;

		const overlap = horizontal
			? overlapLen(current.top, current.bottom, leaf.top, leaf.bottom)
			: overlapLen(current.left, current.right, leaf.left, leaf.right);
		const primary = horizontal ? Math.abs(dx) : Math.abs(dy);
		const secondary = horizontal ? Math.abs(dy) : Math.abs(dx);
		const score = primary + secondary * 0.75 - overlap * 0.2;

		if (!best || score < best.score) best = { id: leaf.id, score };
	}
	return best?.id ?? null;
}

export function findPaneLeaf(tree: PaneNode, id: string): PaneLeaf | null {
	if (tree.kind === "leaf") return tree.id === id ? tree : null;
	return findPaneLeaf(tree.a, id) ?? findPaneLeaf(tree.b, id);
}

function replaceLeaf(
	tree: PaneNode,
	leafId: string,
	replacement: PaneNode,
): PaneNode | null {
	if (tree.kind === "leaf") {
		return tree.id === leafId ? replacement : null;
	}
	const na = replaceLeaf(tree.a, leafId, replacement);
	if (na) return { ...tree, a: na };
	const nb = replaceLeaf(tree.b, leafId, replacement);
	if (nb) return { ...tree, b: nb };
	return null;
}

export function collectLeafIds(tree: PaneNode, out: string[]): void {
	if (tree.kind === "leaf") {
		out.push(tree.id);
		return;
	}
	collectLeafIds(tree.a, out);
	collectLeafIds(tree.b, out);
}

let serializeModule: typeof import("@xterm/addon-serialize") | null = null;

/** Load SerializeAddon on demand (hide/stash path only). */
export async function ensurePaneSerialize(
	pt: PaneTerminal,
): Promise<SerializeAddon> {
	if (pt.serialize) return pt.serialize;
	if (!serializeModule) {
		serializeModule = await import("@xterm/addon-serialize");
	}
	const serializeAddon = new serializeModule.SerializeAddon();
	pt.term.loadAddon(serializeAddon);
	pt.serialize = serializeAddon;
	return serializeAddon;
}

function scheduleLigaturesAddon(pt: PaneTerminal): void {
	const attach = (): void => {
		if (pt.ligatures) return;
		void import("@xterm/addon-ligatures").then(({ LigaturesAddon }) => {
			if (pt.ligatures) return;
			const ligaturesAddon = new LigaturesAddon();
			pt.term.loadAddon(ligaturesAddon);
			pt.ligatures = ligaturesAddon;
		});
	};
	if (typeof requestIdleCallback === "undefined") {
		queueMicrotask(attach);
	} else {
		requestIdleCallback(() => attach(), { timeout: 2000 });
	}
}

/**
 * Loads the image addon lazily, only when the OpenConsole-sideloaded PTY
 * host is enabled (`terminal.experimental.sideload_openconsole`) — the only
 * configuration where image protocols survive the PTY layer.
 */
function scheduleImageAddon(pt: PaneTerminal, enabled: boolean): void {
	if (!enabled) return;
	const attach = (): void => {
		if (pt.image) return;
		void import("@xterm/addon-image").then(({ ImageAddon }) => {
			if (pt.image) return;
			const imageAddon = new ImageAddon();
			pt.term.loadAddon(imageAddon);
			pt.image = imageAddon;
		});
	};
	if (typeof requestIdleCallback === "undefined") {
		queueMicrotask(attach);
	} else {
		requestIdleCallback(() => attach(), { timeout: 2000 });
	}
}

function overlapLen(a0: number, a1: number, b0: number, b1: number): number {
	return Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
}

/** DFS path as "a"/"b" string (e.g. `"aa"` → root.a.a). Empty string = root node. */
function getPathToLeaf(tree: PaneNode, id: string): string | null {
	if (tree.kind === "leaf") return tree.id === id ? "" : null;
	const l = getPathToLeaf(tree.a, id);
	if (l !== null) return `a${l}`;
	const r = getPathToLeaf(tree.b, id);
	if (r !== null) return `b${r}`;
	return null;
}

export function paneIdsByTreeDistance(tree: PaneNode, from: string): string[] {
	const origin = getPathToLeaf(tree, from);
	const leaves: { id: string; distance: number }[] = [];
	function visit(node: PaneNode, depth: number, shared: number): void {
		if (node.kind === "leaf") {
			leaves.push({
				id: node.id,
				distance: depth + (origin?.length ?? 0) - 2 * shared,
			});
			return;
		}
		visit(
			node.a,
			depth + 1,
			shared + Number(shared === depth && origin?.[depth] === "a"),
		);
		visit(
			node.b,
			depth + 1,
			shared + Number(shared === depth && origin?.[depth] === "b"),
		);
	}
	visit(tree, 0, 0);
	return (
		origin === null ? leaves : leaves.sort((a, b) => a.distance - b.distance)
	).map(({ id }) => id);
}

function getNodeByPath(tree: PaneNode, path: string): PaneNode {
	let cur: PaneNode = tree;
	for (const ch of path) {
		// biome-ignore lint/security/noSecrets: Tree traversal error message, not a credential.
		if (cur.kind !== "split") throw new Error("getNodeByPath: path too deep");
		cur = ch === "a" ? cur.a : cur.b;
	}
	return cur;
}

function setNodeByPath(
	tree: PaneNode,
	path: string,
	newNode: PaneNode,
): PaneNode {
	if (path === "") return newNode;
	const ch = path[0];
	const rest = path.slice(1);
	if (tree.kind !== "split") {
		// biome-ignore lint/security/noSecrets: Tree traversal error message, not a credential.
		throw new Error("setNodeByPath: path into leaf");
	}
	if (ch === "a") return { ...tree, a: setNodeByPath(tree.a, rest, newNode) };
	return { ...tree, b: setNodeByPath(tree.b, rest, newNode) };
}

/** Swap two leaf positions in the split tree (leaf ids / PTY bindings unchanged). */
function swapLeafNodesInTree(
	tree: PaneNode,
	idA: string,
	idB: string,
): PaneNode | null {
	if (idA === idB) return tree;
	const pA = getPathToLeaf(tree, idA);
	const pB = getPathToLeaf(tree, idB);
	if (pA === null || pB === null) return null;
	const nodeA = getNodeByPath(tree, pA);
	const nodeB = getNodeByPath(tree, pB);
	if (nodeA.kind !== "leaf" || nodeB.kind !== "leaf") return null;
	let next = setNodeByPath(tree, pA, nodeB);
	next = setNodeByPath(next, pB, nodeA);
	return next;
}

export type PaneHostInit = {
	initialTree?: PaneNode;
	initialFocusedId?: string;
	initialFloating?: Record<string, FloatingPaneState>;
	initialSessionIds?: Record<string, string>;
	initialZoomFontSizes?: Record<string, number>;
	/** Terminals moved from another tab/host — mounted without calling `onPaneCreated`. */
	preloadedPanes?: Record<string, PaneTerminal>;
};

export class PaneHost {
	private tree: PaneNode;
	private focusedId: string;
	private rootPaneId: string;
	private readonly terminals = new Map<string, PaneTerminal>();
	private readonly container: HTMLElement;
	private readonly opts: PaneHostOptions;
	private readonly initialSessionIds: Map<string, string>;
	private readonly initialZoomFontSizes?: Map<string, number>;
	private readonly closingPanes = new Set<PaneTerminal>();
	private readonly root: HTMLElement;
	private readonly floating = new Map<string, FloatingPaneState>();
	private readonly justFloated = new Set<string>();
	private readonly justTiled = new Set<string>();
	private paneMoveRollback: {
		tree: PaneNode;
		focusedId: string;
		rootPaneId: string;
		floating: Map<string, FloatingPaneState>;
	} | null = null;
	private floatingZ = 50;
	private resizeObs: ResizeObserver | null = null;
	private layoutDragDepth = 0;
	private paneDragActive = false;
	/** Cached leaf rects for directional focus; invalidated on layout/mount. */
	private leafGeometryCache: LeafGeometry[] | null = null;

	private readonly onRootLeafPointerDown = (e: PointerEvent): void => {
		const leaf = (e.target as HTMLElement).closest(
			".pane-leaf",
		) as HTMLElement | null;
		if (!(leaf && this.ownsLeafElement(leaf))) return;
		const id = leaf.dataset.paneId;
		if (id) this.setFocusedPaneId(id);
	};

	private readonly onFollowMountPointerDown = (e: PointerEvent): void => {
		const leaf = (e.target as HTMLElement).closest(
			".pane-leaf",
		) as HTMLElement | null;
		const id = leaf?.dataset.paneId;
		if (!(id && this.floating.get(id)?.follow)) return;
		if (!findPaneLeaf(this.tree, id)) return;
		this.focusPane(id, { retainHostFocus: true });
	};

	private readonly onPaneAltDragPointerDown = (e: PointerEvent): void => {
		if (!(e.altKey && e.ctrlKey) || e.button !== 0) return;
		const t = e.target as HTMLElement | null;
		if (!t) return;
		if (t.closest(".pane-gutter") || t.closest(".pane-corner-handle")) return;
		const leaf = t.closest(".pane-leaf") as HTMLElement | null;
		if (!(leaf && this.ownsLeafElement(leaf))) return;
		const paneId = leaf.dataset.paneId;
		if (!paneId) return;
		const ids: string[] = [];
		collectLeafIds(this.tree, ids);
		if (ids.length < 2) return;
		e.preventDefault();
		e.stopPropagation();
		if (this.floating.has(paneId)) this.beginFloatingPaneMove(leaf, paneId, e);
		else this.beginPaneSwapDrag(leaf, paneId, e);
	};

	constructor(
		container: HTMLElement,
		opts: PaneHostOptions,
		init?: PaneHostInit,
	) {
		this.container = container;
		this.opts = opts;
		this.initialSessionIds = new Map(
			Object.entries(init?.initialSessionIds ?? {}),
		);
		if (init?.initialZoomFontSizes) {
			this.initialZoomFontSizes = new Map(
				Object.entries(init.initialZoomFontSizes),
			);
		}
		this.rootPaneId = opts.rootPaneId ?? MAIN_PANE_ID;
		this.tree = { kind: "leaf", id: this.rootPaneId };
		this.focusedId = this.rootPaneId;
		if (init?.initialTree && findPaneLeaf(init.initialTree, this.rootPaneId)) {
			this.tree = init.initialTree;
			const fid = init.initialFocusedId;
			if (fid && findPaneLeaf(this.tree, fid)) this.focusedId = fid;
		}
		for (const [id, state] of Object.entries(init?.initialFloating ?? {})) {
			if (!findPaneLeaf(this.tree, id)) continue;
			this.floating.set(id, { ...state });
			this.floatingZ = Math.max(this.floatingZ, state.z + 1);
		}
		for (const [id, pt] of Object.entries(init?.preloadedPanes ?? {})) {
			if (!findPaneLeaf(this.tree, id)) continue;
			this.setTerminal(id, pt);
		}
		this.root = document.createElement("div");
		this.root.className = "pane-host";
		this.container.appendChild(this.root);
		this.root.addEventListener(
			"pointerdown",
			this.onPaneAltDragPointerDown,
			true,
		);
		// Bubble-phase leaf focus is stable for the host lifetime: mountTree only
		// replaces descendants, so re-registering this on every remount would
		// accumulate duplicate handlers on `root`.
		this.root.addEventListener("pointerdown", this.onRootLeafPointerDown);
		this.opts.followMount?.addEventListener(
			"pointerdown",
			this.onPaneAltDragPointerDown,
			true,
		);
		this.opts.followMount?.addEventListener(
			"pointerdown",
			this.onFollowMountPointerDown,
			true,
		);
		this.mountTree();
		this.resizeObs = new ResizeObserver(() => {
			if (this.layoutDragDepth > 0) return;
			this.leafGeometryCache = null;
			this.opts.onPaneLayout?.();
		});
		this.resizeObs.observe(this.root);
	}

	getTree(): PaneNode {
		return this.tree;
	}

	getFloatingState(): Record<string, FloatingPaneState> {
		for (const [id, state] of this.floating) {
			const el = this.floatingLeafEl(id);
			if (!el) continue;
			state.width = el.offsetWidth || state.width;
			state.height = el.offsetHeight || state.height;
			state.x = el.offsetLeft;
			state.y = el.offsetTop;
		}
		return Object.fromEntries(
			[...this.floating.entries()].map(([id, state]) => [id, { ...state }]),
		);
	}

	isPaneFloating(paneId: string): boolean {
		return this.floating.has(paneId);
	}

	isPaneFollowing(paneId: string): boolean {
		return !!this.floating.get(paneId)?.follow;
	}

	/** True while a pane drag/resize is in progress (suppresses pointer-follow-focus). */
	isPaneInteractionActive(): boolean {
		return this.paneDragActive || this.layoutDragDepth > 0;
	}

	getPaneDescriptors(): PaneDescriptor[] {
		const ids: string[] = [];
		collectLeafIds(this.tree, ids);
		return ids.map((id) => ({
			id,
			name: this.opts.getPaneName?.(id),
			type: "terminal" as const,
			focused: id === this.focusedId,
			floating: this.floating.has(id),
		}));
	}

	getFocusedPaneDescriptor(): PaneDescriptor | null {
		return this.getPaneDescriptor(this.focusedId);
	}

	getLeafGeometries(): LeafGeometry[] {
		if (this.leafGeometryCache) return this.leafGeometryCache;
		const ids: string[] = [];
		collectLeafIds(this.tree, ids);
		const geometries: LeafGeometry[] = [];
		for (const id of ids) {
			const el = this.leafEl(id);
			if (!el) continue;
			const r = el.getBoundingClientRect();
			geometries.push({
				id,
				left: r.left,
				top: r.top,
				right: r.right,
				bottom: r.bottom,
				cx: r.left + r.width / 2,
				cy: r.top + r.height / 2,
			});
		}
		this.leafGeometryCache = geometries;
		return geometries;
	}

	/** Following floats only (for cross-tab focus hops). */
	getFollowingLeafGeometries(): LeafGeometry[] {
		const geometries: LeafGeometry[] = [];
		for (const id of this.getFloatingIdsInTreeOrder()) {
			if (!this.floating.get(id)?.follow) continue;
			const el = this.floatingLeafEl(id);
			if (!el) continue;
			const r = el.getBoundingClientRect();
			if (r.width < 2 || r.height < 2) continue;
			geometries.push({
				id,
				left: r.left,
				top: r.top,
				right: r.right,
				bottom: r.bottom,
				cx: r.left + r.width / 2,
				cy: r.top + r.height / 2,
			});
		}
		return geometries;
	}

	getDirectionalAdjacentLeafId(fromId: string, dir: FocusDir): string | null {
		if (!findPaneLeaf(this.tree, fromId)) return null;
		return directionalAdjacentLeafId(this.getLeafGeometries(), fromId, dir);
	}

	swapPaneWithAdjacent(
		paneId: string,
		dir:
			| "h"
			| "v"
			| "left"
			| "right"
			| "up"
			| "down"
			| "ArrowLeft"
			| "ArrowRight"
			| "ArrowUp"
			| "ArrowDown",
	): boolean {
		if (this.floating.has(paneId)) return false;
		const targetId = this.getDirectionalAdjacentLeafId(paneId, dir);
		if (!targetId) return false;
		return this.swapPanes(paneId, targetId);
	}

	getPaneDescriptor(
		paneId: string,
		includeMetrics = false,
	): PaneDescriptor | null {
		if (!findPaneLeaf(this.tree, paneId)) return null;
		const base: PaneDescriptor = {
			id: paneId,
			name: this.opts.getPaneName?.(paneId),
			type: "terminal",
			focused: paneId === this.focusedId,
			floating: this.floating.has(paneId),
		};
		if (!includeMetrics) return base;
		const pt = this.terminals.get(paneId);
		if (!pt)
			return {
				...base,
				cols: 0,
				rows: 0,
				cellWidth: 0,
				cellHeight: 0,
				fontSize: 12,
			};
		const rect = pt.host.getBoundingClientRect();
		const cols = pt.term.cols;
		const rows = pt.term.rows;
		return {
			...base,
			cols,
			rows,
			cellWidth: cols > 0 ? rect.width / cols : 0,
			cellHeight: rows > 0 ? rect.height / rows : 0,
			fontSize: Number(pt.term.options.fontSize ?? 12),
		};
	}

	setPaneFontSize(paneId: string, fontSize: number): boolean {
		const pt = this.terminals.get(paneId);
		if (!pt || !Number.isFinite(fontSize)) return false;
		const size = clampZoomFontSize(fontSize);
		pt.zoomFontSize = size === this.opts.fontSize ? undefined : size;
		pt.term.options.fontSize = size;
		pt.fit.fit();
		this.opts.onPaneLayout?.();
		return true;
	}

	/** Global preference changes still apply to every pane following the default. */
	setBaseFontSize(fontSize: number): void {
		if (fontSize === this.opts.fontSize) return;
		this.opts.fontSize = fontSize;
		for (const pt of this.terminals.values()) {
			if (pt.zoomFontSize === undefined) pt.term.options.fontSize = fontSize;
		}
	}

	setFontStack(fontStack: string): void {
		if (fontStack === this.opts.fontStack) return;
		this.opts.fontStack = fontStack;
		for (const pt of this.terminals.values()) {
			pt.term.options.fontFamily = fontStack;
		}
	}

	setSideloadOpenconsole(enabled: boolean): void {
		this.opts.sideloadOpenconsole = enabled;
	}

	setScrollbackLines(lines: number): void {
		const scrollback = Math.max(0, Math.min(50_000, Math.floor(lines)));
		const shrank = scrollback < this.opts.scrollbackLines;
		this.opts.scrollbackLines = scrollback;
		for (const pt of this.terminals.values()) {
			pt.term.options.scrollback = scrollback;
		}
		// Shrinking discards whole buffer lines; reclaim them once settled.
		if (shrank) scheduleReclaim();
	}

	setCursorStyle(style: "block" | "underline" | "bar"): void {
		this.opts.cursorStyle = style;
		for (const pt of this.terminals.values()) {
			pt.term.options.cursorStyle = style;
		}
	}

	/**
	 * Apply flat cursor trail options to this host's live and future panes. The
	 * adapter returns a fresh `cursorTrailDecay` array for each resolve, so the
	 * core's reference check always sees a change.
	 */
	setCursorTrail(trail: CursorTrailOptions): void {
		this.opts.cursorTrail = trail.cursorTrail;
		this.opts.cursorTrailDecay = trail.cursorTrailDecay;
		this.opts.cursorTrailStartThreshold = trail.cursorTrailStartThreshold;
		this.opts.cursorTrailColor = trail.cursorTrailColor;
		for (const pt of this.terminals.values()) {
			pt.term.options.cursorTrail = trail.cursorTrail;
			pt.term.options.cursorTrailDecay = trail.cursorTrailDecay;
			pt.term.options.cursorTrailStartThreshold =
				trail.cursorTrailStartThreshold;
			pt.term.options.cursorTrailColor = trail.cursorTrailColor;
		}
	}

	/** Root `.pane-host` element (for layout snapshot before webview teardown). */
	getHostRoot(): HTMLElement {
		return this.root;
	}

	getFocusedPaneId(): string {
		return this.focusedId;
	}

	/** Root leaf id for this tab; advances to the next tree-order leaf when the current root is removed. */
	getRootPaneId(): string {
		return this.rootPaneId;
	}

	/** Register a terminal under `id`, keeping its live pane id in sync. */
	private setTerminal(id: string, pt: PaneTerminal): void {
		pt.paneId = id;
		this.terminals.set(id, pt);
	}

	/** Retarget a live pane id without disposing the terminal. */
	rekeyPane(from: string, to: string): boolean {
		if (from === to) return true;
		if (!findPaneLeaf(this.tree, from) || findPaneLeaf(this.tree, to))
			return false;
		const mapNode = (n: PaneNode): PaneNode => {
			if (n.kind === "leaf")
				return n.id === from ? { kind: "leaf", id: to } : n;
			return { ...n, a: mapNode(n.a), b: mapNode(n.b) };
		};
		this.tree = mapNode(this.tree);
		const pt = this.terminals.get(from);
		if (pt) {
			this.terminals.delete(from);
			this.setTerminal(to, pt);
		}
		const fl = this.floating.get(from);
		if (fl) {
			// Follow shells are keyed by pane id — drop the old-id copy on rekey.
			if (fl.follow) this.removeFollowMountLeaf(from);
			this.floating.delete(from);
			this.floating.set(to, fl);
		}
		if (this.justFloated.delete(from)) this.justFloated.add(to);
		if (this.justTiled.delete(from)) this.justTiled.add(to);
		if (this.focusedId === from) this.focusedId = to;
		if (this.rootPaneId === from) this.rootPaneId = to;
		this.mountTree();
		return true;
	}

	setFocusedPaneId(id: string): void {
		this.focusPane(id);
	}

	private focusAfterLayout(fallback: string, retainHostFocus = false): void {
		if (!this.opts.resolveFocusAfterLayout?.(fallback))
			this.focusPane(
				fallback,
				retainHostFocus ? { retainHostFocus } : undefined,
			);
	}

	canFocusPane(id: string): boolean {
		const pt = this.terminals.get(id);
		return pt !== undefined && !this.closingPanes.has(pt);
	}

	/**
	 * Focus a pane. When `retainHostFocus` is set (following float), the tab
	 * host keeps its tiled focus anchor while global styling targets `paneId`.
	 */
	focusPane(
		paneId: string,
		opts?: { retainHostFocus?: boolean; created?: boolean },
	): void {
		if (!this.canFocusPane(paneId)) return;
		if (!opts?.retainHostFocus) {
			const prev = this.focusedId;
			if (paneId !== prev) {
				this.focusedId = paneId;
				if (!this.opts.applyPaneFocusClasses) {
					this.updateFocusClass(prev, paneId);
				}
			}
		}
		if (this.opts.applyPaneFocusClasses) {
			this.opts.applyPaneFocusClasses(paneId);
		} else if (opts?.retainHostFocus) {
			this.updateFocusClass(undefined, paneId);
		}
		this.opts.onPaneFocus(paneId, opts?.created);
		if (this.floating.has(paneId)) this.bringFloatingPaneToFront(paneId);
	}

	private updateFocusClass(prevId?: string, nextId?: string): void {
		const focused = nextId ?? this.focusedId;
		if (prevId && prevId !== focused) {
			this.leafEl(prevId)?.classList.remove("pane-leaf--focused");
			this.leafEl(focused)?.classList.add("pane-leaf--focused");
			return;
		}
		for (const id of this.getLeafIdsInOrder()) {
			this.leafEl(id)?.classList.toggle("pane-leaf--focused", id === focused);
		}
	}

	/**
	 * Split the focused pane. `dir` is honored for **balanced**; dwindle/master
	 * choose direction from layout rules (Hyprland-inspired). Explicit hotkeys
	 * still call this with h/v — those act as hints only outside balanced.
	 */
	splitFocused(dir: "h" | "v"): string | null {
		if (this.floating.has(this.focusedId) || !this.canFocusPane(this.focusedId))
			return null;
		const newId = this.opts.allocPaneId?.() ?? crypto.randomUUID();
		return this.insertPaneNearFocused(newId, dir);
	}

	/** Insert a new leaf already floated (no split-then-toggle). */
	createFloatingPane(dir: "h" | "v" = "v"): string | null {
		const paneId = this.opts.allocPaneId?.() ?? crypto.randomUUID();
		const anchor = this.tiledInsertAnchor();
		if (!this.graftPaneAtAnchor(paneId, anchor, dir)) return null;

		const { x, y, width, height } = this.defaultFloatingGeometry();
		this.floating.set(paneId, { x, y, width, height, z: this.floatingZ++ });
		this.justFloated.add(paneId);
		this.mountTree();
		this.focusPane(paneId, { created: true });
		this.opts.onPaneLayout?.();
		this.opts.onPaneReorder?.();
		return paneId;
	}

	/** Tiled leaf to split when focus is on a float or for explicit float create. */
	private tiledInsertAnchor(): string {
		if (
			!this.floating.has(this.focusedId) &&
			this.canFocusPane(this.focusedId)
		) {
			return this.focusedId;
		}
		return this.firstTiledPane(this.tree) ?? this.rootPaneId;
	}

	private defaultFloatingGeometry(): {
		x: number;
		y: number;
		width: number;
		height: number;
	} {
		const hostRect = this.root.getBoundingClientRect();
		const fallbackW = Math.max(320, Math.floor(hostRect.width * 0.48));
		const fallbackH = Math.max(220, Math.floor(hostRect.height * 0.48));
		const width = Math.max(220, Math.min(fallbackW, hostRect.width));
		const height = Math.max(160, Math.min(fallbackH, hostRect.height));
		const cascade = this.floating.size;
		const baseX = 24 + cascade * 24;
		const baseY = 24 + cascade * 24;
		const x = Math.max(
			-hostRect.left,
			Math.min(baseX, window.innerWidth - hostRect.left - width),
		);
		const y = Math.max(
			-hostRect.top,
			Math.min(baseY, window.innerHeight - hostRect.top - height),
		);
		return { x, y, width, height };
	}

	/** Graft `paneId` beside `anchorId` without mounting (caller sets float + mountTree). */
	private graftPaneAtAnchor(
		paneId: string,
		anchorId: string,
		dir: "h" | "v",
	): boolean {
		if (!findPaneLeaf(this.tree, anchorId)) return false;
		const style = this.layoutStyle();

		if (style === "master" && this.insertIntoMasterStack(paneId)) {
			return true;
		}

		const resolvedDir =
			style === "dwindle" ? this.dwindleDirForPane(anchorId, dir) : dir;
		const rep: PaneSplit = {
			kind: "split",
			dir: resolvedDir,
			ratio: 0.5,
			a: { kind: "leaf", id: anchorId },
			b: { kind: "leaf", id: paneId },
		};
		const next = replaceLeaf(this.tree, anchorId, rep);
		if (!next) return false;
		this.tree = next;
		return true;
	}

	takePane(
		paneId: string,
		opts?: { saveRollback?: boolean },
	): PaneTerminal | null {
		const pt = this.terminals.get(paneId);
		if (!pt || this.closingPanes.has(pt)) return null;
		if (opts?.saveRollback) {
			this.paneMoveRollback = {
				tree: structuredClone(this.tree),
				focusedId: this.focusedId,
				rootPaneId: this.rootPaneId,
				floating: new Map(
					[...this.floating.entries()].map(([id, state]) => [id, { ...state }]),
				),
			};
		}
		const fallback = this.detachLeafFromTree(paneId);
		if (!fallback) {
			if (opts?.saveRollback) this.paneMoveRollback = null;
			return null;
		}
		this.terminals.delete(paneId);
		this.floating.delete(paneId);
		this.removeFollowMountLeaf(paneId);
		this.mountAfterPaneDetach(paneId, fallback);
		return pt;
	}

	/**
	 * Detach the only leaf in this tab (PTY preserved). The tab shell is closed by the caller.
	 */
	takeSolePane(
		paneId: string,
		opts?: { saveRollback?: boolean },
	): PaneTerminal | null {
		if (!this.isPristineRootTab()) return null;
		if (!findPaneLeaf(this.tree, paneId)) return null;
		const pt = this.terminals.get(paneId);
		if (!pt) return null;
		if (opts?.saveRollback) {
			this.paneMoveRollback = {
				tree: structuredClone(this.tree),
				focusedId: this.focusedId,
				rootPaneId: this.rootPaneId,
				floating: new Map(
					[...this.floating.entries()].map(([id, state]) => [id, { ...state }]),
				),
			};
		}
		try {
			pt.row.remove();
		} catch {
			/* ignore */
		}
		this.removeFollowMountLeaf(paneId);
		this.terminals.delete(paneId);
		this.floating.delete(paneId);
		return pt;
	}

	clearPaneMoveRollback(): void {
		this.paneMoveRollback = null;
	}

	restoreTakenPane(paneId: string, pt: PaneTerminal): boolean {
		const snap = this.paneMoveRollback;
		if (!snap) return false;
		if (this.rootPaneId !== snap.rootPaneId) {
			const placeholderPt = this.terminals.get(this.rootPaneId);
			if (placeholderPt && placeholderPt !== pt) {
				try {
					placeholderPt.fit.dispose();
					placeholderPt.term.dispose();
					scheduleReclaim();
				} catch {
					/* ignore */
				}
				this.terminals.delete(this.rootPaneId);
				this.opts.onPaneDisposed(this.rootPaneId, placeholderPt.sessionId);
			}
		}
		this.tree = snap.tree;
		this.focusedId = snap.focusedId;
		this.rootPaneId = snap.rootPaneId;
		this.floating.clear();
		for (const [id, state] of snap.floating) this.floating.set(id, state);
		this.setTerminal(paneId, pt);
		this.paneMoveRollback = null;
		this.mountTree();
		this.opts.onPaneLayout?.();
		if (this.focusedId === paneId) {
			this.setFocusedPaneId(paneId);
		} else {
			this.updateFocusClass();
		}
		return true;
	}

	/** True when this tab is a lone root leaf (single-pane tab shell). */
	isPristineRootTab(): boolean {
		const ids: string[] = [];
		collectLeafIds(this.tree, ids);
		return ids.length === 1 && ids[0] === this.rootPaneId;
	}

	/**
	 * Replace a placeholder root tab with a transferred pane (PTY id unchanged).
	 * Disposes the empty root terminal if one was created on tab open.
	 */
	rebindAsTransferredRoot(paneId: string, pt: PaneTerminal): boolean {
		if (!this.isPristineRootTab()) return false;
		const placeholderId = this.rootPaneId;
		const placeholderPt = this.terminals.get(placeholderId);
		if (placeholderPt && placeholderPt !== pt) {
			try {
				placeholderPt.fit.dispose();
				placeholderPt.term.dispose();
				scheduleReclaim();
			} catch {
				/* ignore */
			}
			this.terminals.delete(placeholderId);
			this.opts.onPaneDisposed(placeholderId, placeholderPt.sessionId);
		}
		this.rootPaneId = paneId;
		this.tree = { kind: "leaf", id: paneId };
		this.setTerminal(paneId, pt);
		this.focusedId = paneId;
		this.floating.delete(paneId);
		this.mountTree();
		this.opts.onPaneLayout?.();
		this.setFocusedPaneId(paneId);
		return true;
	}

	/** Insert a transferred pane by splitting the tab root leaf (preserves target tab structure). */
	receivePaneAtRoot(
		paneId: string,
		pt: PaneTerminal,
		dir: "h" | "v" = "h",
	): boolean {
		if (findPaneLeaf(this.tree, paneId)) return false;
		if (this.floating.has(this.rootPaneId)) return false;
		this.setTerminal(paneId, pt);
		const inserted = this.insertPaneAtRoot(paneId, dir);
		if (!inserted) {
			this.terminals.delete(paneId);
			return false;
		}
		this.setFocusedPaneId(paneId);
		return true;
	}

	private layoutStyle(): SplitLayoutStyle {
		return this.opts.getSplitLayoutStyle?.() ?? "balanced";
	}

	/** Host content box for a leaf; used by dwindle aspect picking. */
	private leafHostSize(paneId: string): { w: number; h: number } | null {
		const pt = this.terminals.get(paneId);
		if (pt) {
			const w = pt.host.clientWidth;
			const h = pt.host.clientHeight;
			if (w >= 2 && h >= 2) return { w, h };
		}
		const leaf = this.root.querySelector(
			`.pane-leaf[data-pane-id="${CSS.escape(paneId)}"]`,
		) as HTMLElement | null;
		if (!leaf) return null;
		const r = leaf.getBoundingClientRect();
		if (r.width < 2 || r.height < 2) return null;
		return { w: r.width, h: r.height };
	}

	/**
	 * Hyprland dwindle: split along the longer axis of the target pane
	 * (W > H → side-by-side `h`, else stacked `v`). Falls back to `hint`.
	 */
	private dwindleDirForPane(paneId: string, hint: "h" | "v"): "h" | "v" {
		const size = this.leafHostSize(paneId);
		if (!size) return hint;
		return size.w >= size.h ? "h" : "v";
	}

	/**
	 * Find the master/stack root split: horizontal split whose `a` subtree
	 * contains `rootPaneId` (master on the left).
	 */
	private findMasterRootSplit(node: PaneNode): PaneSplit | null {
		if (node.kind !== "split") return null;
		if (node.dir === "h" && findPaneLeaf(node.a, this.rootPaneId)) {
			return node;
		}
		return this.findMasterRootSplit(node.a) ?? this.findMasterRootSplit(node.b);
	}

	/**
	 * Append `paneId` into the master layout's stack (right of master), splitting
	 * the deepest stack leaf vertically. Creates the master/stack root if the
	 * tab is still a single leaf. Returns false if master structure can't be
	 * applied (caller should fall back to a normal focused split).
	 */
	private insertIntoMasterStack(paneId: string): boolean {
		const found = this.findMasterRootSplit(this.tree);
		if (!found) {
			if (this.tree.kind !== "leaf" || this.tree.id !== this.rootPaneId) {
				return false;
			}
			// First split: master (root) | new stack leaf
			this.tree = {
				kind: "split",
				dir: "h",
				ratio: MASTER_SPLIT_RATIO,
				a: { kind: "leaf", id: this.rootPaneId },
				b: { kind: "leaf", id: paneId },
			};
			return true;
		}

		// Deepest leaf in stack (prefer `b` recursively — newest at bottom)
		const deepestLeaf = (n: PaneNode): PaneLeaf => {
			if (n.kind === "leaf") return n;
			return deepestLeaf(n.b);
		};
		const targetId = deepestLeaf(found.b).id;
		const rep: PaneSplit = {
			kind: "split",
			dir: "v",
			ratio: 0.5,
			a: { kind: "leaf", id: targetId },
			b: { kind: "leaf", id: paneId },
		};
		const next = replaceLeaf(this.tree, targetId, rep);
		if (!next) return false;
		this.tree = next;
		return true;
	}

	private insertPaneAtRoot(paneId: string, dir: "h" | "v"): boolean {
		const motion = this.capturePaneMotion();
		const style = this.layoutStyle();
		if (style === "master") {
			if (this.insertIntoMasterStack(paneId)) {
				this.mountTree();
				this.playPaneMotion(motion);
				this.opts.onPaneLayout?.();
				return true;
			}
			// Existing non-master tree: fall through to a normal root split.
		}

		const from = this.rootPaneId;
		const resolvedDir =
			style === "dwindle" ? this.dwindleDirForPane(from, dir) : dir;
		const rep: PaneSplit = {
			kind: "split",
			dir: resolvedDir,
			ratio: 0.5,
			a: { kind: "leaf", id: from },
			b: { kind: "leaf", id: paneId },
		};
		const next = replaceLeaf(this.tree, from, rep);
		if (!next) return false;
		this.tree = next;
		this.mountTree();
		this.playPaneMotion(motion);
		this.opts.onPaneLayout?.();
		return true;
	}

	private insertPaneNearFocused(paneId: string, dir: "h" | "v"): string | null {
		const motion = this.capturePaneMotion();
		const style = this.layoutStyle();
		const from = this.focusedId;

		// Master mode tries the stack first; other layouts split the focused leaf.
		if (style !== "master" || !this.insertIntoMasterStack(paneId)) {
			const next = replaceLeaf(this.tree, from, {
				kind: "split",
				dir: style === "dwindle" ? this.dwindleDirForPane(from, dir) : dir,
				ratio: 0.5,
				a: { kind: "leaf", id: from },
				b: { kind: "leaf", id: paneId },
			});
			if (!next) return null;
			this.tree = next;
		}
		this.mountTree();
		this.focusPane(paneId, { created: true });
		this.playPaneMotion(motion);
		this.opts.onPaneLayout?.();
		return paneId;
	}

	private firstTiledPane(node: PaneNode): string | null {
		if (node.kind === "leaf") {
			return !this.floating.has(node.id) && this.canFocusPane(node.id)
				? node.id
				: null;
		}
		return this.firstTiledPane(node.a) ?? this.firstTiledPane(node.b);
	}

	/** Keep root promotion in tree order, but prefer the nearest tiled sibling for focus. */
	private detachLeafFromTree(paneId: string): string | null {
		const path = getPathToLeaf(this.tree, paneId);
		if (!path) return null;
		let fallback: string | null = null;
		const branch = (node: PaneNode, depth: number): PaneNode | null => {
			if (node.kind === "leaf") return null;
			const side = path[depth] === "a" ? "a" : "b";
			const sibling = node[side === "a" ? "b" : "a"];
			const remaining = branch(node[side], depth + 1);
			fallback ??= this.firstTiledPane(sibling);
			return remaining ? { ...node, [side]: remaining } : sibling;
		};
		const next = branch(this.tree, 0);
		if (!next) return null;
		this.tree = next;
		if (this.rootPaneId === paneId) {
			let first = next;
			while (first.kind === "split") first = first.a;
			this.rootPaneId = first.id;
		}
		if (fallback) return fallback;
		for (const id of this.getLeafIdsInOrder()) {
			if (this.canFocusPane(id)) return id;
		}
		return this.rootPaneId;
	}

	private mountAfterPaneDetach(paneId: string, fallback: string): void {
		const globalId = this.opts.getGlobalFocusedPaneId?.() ?? this.focusedId;
		const focused = this.terminals.get(globalId);
		const restoreFocus =
			document.activeElement && focused?.row.contains(document.activeElement);
		if (this.focusedId === paneId) this.focusedId = fallback;
		this.mountTree();
		if (globalId === paneId) {
			this.focusAfterLayout(fallback);
		} else if (restoreFocus) {
			focused?.term.focus();
		}
	}

	removePane(
		paneId: string,
		opts?: { notifyDisposed?: boolean; onRemoved?: () => void },
	): boolean {
		const pt = this.terminals.get(paneId);
		if (
			!pt ||
			this.closingPanes.has(pt) ||
			this.terminals.size - this.closingPanes.size <= 1
		)
			return false;
		this.closingPanes.add(pt);
		const leafEl = this.leafEl(paneId);
		const run = (): void => {
			this.closingPanes.delete(pt);
			// A rekey may have happened while the exit animation was running.
			const id = pt.paneId;
			if (this.terminals.get(id) !== pt) return;
			const motion = this.capturePaneMotion(
				this.getLeafIdsInOrder().filter((leafId) => leafId !== id),
			);
			const fallback = this.detachLeafFromTree(id);
			if (!fallback) {
				if (leafEl) leafEl.style.pointerEvents = "";
				return;
			}
			this.floating.delete(id);
			this.removeFollowMountLeaf(id);
			try {
				pt.fit.dispose();
				pt.term.dispose();
				scheduleReclaim();
			} catch {
				/* ignore */
			}
			this.terminals.delete(id);
			if (opts?.notifyDisposed !== false)
				this.opts.onPaneDisposed(id, pt.sessionId);
			this.mountAfterPaneDetach(id, fallback);
			this.playPaneMotion(motion);
			opts?.onRemoved?.();
		};

		if (leafEl) {
			leafEl.style.pointerEvents = "none";
			animateClass(leafEl, "pane-leaf--leaving", run);
		} else {
			run();
		}
		return true;
	}

	/**
	 * Swap positions of two leaf panes in the split tree. PTY/xterm instances stay bound to pane ids.
	 * @returns false if either id is missing or there is only one pane.
	 */
	swapPanes(idA: string, idB: string): boolean {
		if (idA === idB) return false;
		if (this.floating.has(idA) || this.floating.has(idB)) return false;
		if (!this.canFocusPane(idA) || !this.canFocusPane(idB)) return false;
		const motion = this.capturePaneMotion([idA, idB]);
		const next = swapLeafNodesInTree(this.tree, idA, idB);
		if (!next) return false;
		this.tree = next;
		this.mountTree();
		this.focusAfterLayout(idA);
		this.playPaneMotion(motion);
		this.opts.onPaneLayout?.();
		this.opts.onPaneReorder?.();
		return true;
	}

	private hasTiledPane(node: PaneNode): boolean {
		return node.kind === "leaf"
			? !this.floating.has(node.id)
			: this.hasTiledPane(node.a) || this.hasTiledPane(node.b);
	}

	/** Find the closest split with tiled panes on both sides, in the full tree. */
	private paneSplitPath(paneId: string): string | null {
		if (this.floating.has(paneId)) return null;
		let splitPath: string | null = null;
		const visit = (node: PaneNode, path: string): boolean => {
			if (node.kind === "leaf") return node.id === paneId;
			const inA = visit(node.a, `${path}a`);
			if (!inA && !visit(node.b, `${path}b`)) return false;
			// Unwind from the leaf: the first tiled sibling is the closest
			// visible split. No repeated ancestor searches or pruned-tree copies.
			if (splitPath === null && this.hasTiledPane(inA ? node.b : node.a)) {
				splitPath = path;
			}
			return true;
		};
		visit(this.tree, "");
		return splitPath;
	}

	canToggleSplitOrientation(paneId: string): boolean {
		return this.paneSplitPath(paneId) !== null;
	}

	/** Rotate only the pane's nearest visible split; terminals/sessions stay put. */
	toggleSplitOrientation(paneId: string): boolean {
		if (!this.canFocusPane(paneId)) return false;
		const path = this.paneSplitPath(paneId);
		if (path === null) return false;
		const split = getNodeByPath(this.tree, path);
		if (split.kind !== "split") return false;
		const affected: string[] = [];
		collectLeafIds(split, affected);
		const motion = this.capturePaneMotion(affected);
		this.tree = setNodeByPath(this.tree, path, {
			...split,
			dir: split.dir === "h" ? "v" : "h",
		});
		this.mountTree();
		this.focusAfterLayout(paneId);
		this.playPaneMotion(motion);
		return true;
	}

	private capturePaneMotion(
		ids = this.getLeafIdsInOrder(),
	): PaneMotionSnapshot {
		if (motionDisabled()) return new Map();
		const rects = new Map<string, DOMRect>();
		for (const id of ids) {
			const leaf = this.leafEl(id);
			if (leaf) rects.set(id, leaf.getBoundingClientRect());
		}
		return rects;
	}

	private playPaneMotion(snapshot: PaneMotionSnapshot): void {
		// Measure all panes before writing styles to avoid invalidating layout
		// between geometry reads. Start animations only after all writes finish.
		const moves: Array<{
			leaf: HTMLElement;
			dx: number;
			dy: number;
			sx: number;
			sy: number;
		}> = [];
		for (const [id, rect] of snapshot) {
			const leaf = this.leafEl(id);
			if (!leaf) continue;
			const after = paneLayoutRect(leaf);
			const dx = rect.left - after.left;
			const dy = rect.top - after.top;
			const sx = rect.width / Math.max(1, after.width);
			const sy = rect.height / Math.max(1, after.height);
			if (
				Math.abs(dx) < 0.5 &&
				Math.abs(dy) < 0.5 &&
				Math.abs(sx - 1) < 0.01 &&
				Math.abs(sy - 1) < 0.01
			) {
				continue;
			}
			moves.push({ leaf, dx, dy, sx, sy });
		}

		for (const { leaf, dx, dy, sx, sy } of moves) {
			leaf.style.setProperty("--pane-motion-dx", `${dx}px`);
			leaf.style.setProperty("--pane-motion-dy", `${dy}px`);
			leaf.style.setProperty("--pane-motion-sx", String(sx));
			leaf.style.setProperty("--pane-motion-sy", String(sy));
		}

		for (const { leaf } of moves) {
			animateClass(leaf, "pane-leaf--moving", () => {
				leaf.style.removeProperty("--pane-motion-dx");
				leaf.style.removeProperty("--pane-motion-dy");
				leaf.style.removeProperty("--pane-motion-sx");
				leaf.style.removeProperty("--pane-motion-sy");
			});
		}
	}

	toggleFocusedFloating(): boolean {
		return this.togglePaneFloating(this.focusedId);
	}

	togglePaneFollow(paneId: string): boolean {
		if (!this.canFocusPane(paneId)) return false;
		const state = this.floating.get(paneId);
		if (!state) return false;
		const leaf = this.floatingLeafEl(paneId);
		if (!leaf) return false;
		const next = !state.follow;
		const from = leaf.getBoundingClientRect();
		if (next) {
			const mount = this.opts.followMount;
			if (!mount) return false;
			const to = mount.getBoundingClientRect();
			state.x = from.left - to.left;
			state.y = from.top - to.top;
			state.follow = true;
			const fallback = this.firstTiledPane(this.tree);
			if (fallback && this.focusedId === paneId) {
				this.focusedId = fallback;
			}
		} else {
			const to = this.root.getBoundingClientRect();
			state.x = from.left - to.left;
			state.y = from.top - to.top;
			state.follow = false;
		}
		this.mountTree();
		const reparented = this.floatingLeafEl(paneId);
		const settleClass = next
			? "pane-leaf--floating-enter"
			: "pane-leaf--floating-return";
		if (reparented) animateClass(reparented, settleClass);
		this.focusAfterLayout(paneId, next);
		this.opts.onPaneReorder?.();
		return true;
	}

	togglePaneFloating(paneId: string): boolean {
		if (!this.canFocusPane(paneId)) return false;
		if (this.floating.has(paneId)) {
			const motion = this.capturePaneMotion();
			this.floating.delete(paneId);
			this.justTiled.add(paneId);
			this.mountTree();
			this.focusAfterLayout(paneId);
			this.playPaneMotion(motion);
			this.opts.onPaneLayout?.();
			this.opts.onPaneReorder?.();
			return true;
		}

		const ids: string[] = [];
		collectLeafIds(this.tree, ids);
		if (ids.length - this.floating.size <= 1) return false;
		const motion = this.capturePaneMotion();
		const leaf = this.root.querySelector(
			`.pane-leaf[data-pane-id="${CSS.escape(paneId)}"]`,
		) as HTMLElement | null;
		const hostRect = this.root.getBoundingClientRect();
		const rect = leaf?.getBoundingClientRect();
		const fallbackW = Math.max(320, Math.floor(hostRect.width * 0.48));
		const fallbackH = Math.max(220, Math.floor(hostRect.height * 0.48));
		const width = Math.max(
			220,
			Math.min(rect?.width ?? fallbackW, hostRect.width),
		);
		const height = Math.max(
			160,
			Math.min(rect?.height ?? fallbackH, hostRect.height),
		);
		const x = Math.max(
			-hostRect.left,
			Math.min(
				(rect?.left ?? hostRect.left + 24) - hostRect.left,
				window.innerWidth - hostRect.left - width,
			),
		);
		const y = Math.max(
			-hostRect.top,
			Math.min(
				(rect?.top ?? hostRect.top + 24) - hostRect.top,
				window.innerHeight - hostRect.top - height,
			),
		);
		this.floating.set(paneId, { x, y, width, height, z: this.floatingZ++ });
		this.justFloated.add(paneId);
		this.mountTree();
		this.focusAfterLayout(paneId);
		this.playPaneMotion(motion);
		this.opts.onPaneLayout?.();
		this.opts.onPaneReorder?.();
		return true;
	}

	getPaneTerminal(paneId: string): PaneTerminal | undefined {
		return this.terminals.get(paneId);
	}

	/** Leaf pane ids in tree order (split `a` before `b`). */
	getLeafIdsInOrder(): string[] {
		const out: string[] = [];
		collectLeafIds(this.tree, out);
		return out;
	}

	forEachPane(cb: (id: string, pt: PaneTerminal) => void): void {
		for (const [id, pt] of this.terminals) cb(id, pt);
	}

	layoutAll(): void {
		for (const [, pt] of this.terminals) {
			pt.fit.fit();
		}
	}

	remountPaneSurfaces(): void {
		this.mountTree();
	}

	private floatingMount(state: FloatingPaneState): HTMLElement {
		return state.follow && this.opts.followMount
			? this.opts.followMount
			: this.root;
	}

	private removeFollowMountLeaf(paneId: string): void {
		this.opts.followMount
			?.querySelectorAll(`.pane-leaf[data-pane-id="${CSS.escape(paneId)}"]`)
			.forEach((el) => {
				el.remove();
			});
	}

	/** Drop follow-layer shells before re-mounting (root is cleared; followMount is not). */
	private prepareFollowMount(): void {
		if (!this.opts.followMount) return;
		const ids: string[] = [];
		collectLeafIds(this.tree, ids);
		for (const id of ids) {
			if (this.floating.get(id)?.follow) continue;
			this.removeFollowMountLeaf(id);
		}
	}

	private floatingLeafEl(paneId: string): HTMLElement | null {
		const state = this.floating.get(paneId);
		if (!state) return null;
		return this.floatingMount(state).querySelector(
			`.pane-leaf--floating[data-pane-id="${CSS.escape(paneId)}"]`,
		) as HTMLElement | null;
	}

	private leafEl(paneId: string): HTMLElement | null {
		return (
			this.floatingLeafEl(paneId) ??
			(this.root.querySelector(
				`.pane-leaf[data-pane-id="${CSS.escape(paneId)}"]`,
			) as HTMLElement | null)
		);
	}

	private ownsLeafElement(leaf: HTMLElement): boolean {
		if (this.root.contains(leaf)) return true;
		const id = leaf.dataset.paneId;
		return !!id && !!this.floating.get(id)?.follow;
	}

	private floatBoundsRect(paneId: string): DOMRect {
		const state = this.floating.get(paneId);
		if (state?.follow && this.opts.followMount) {
			return this.opts.followMount.getBoundingClientRect();
		}
		return this.root.getBoundingClientRect();
	}

	dispose(): void {
		if (this.layoutDragDepth > 0) {
			this.layoutDragDepth = 0;
			this.root.classList.remove("pane-host--layout-dragging");
			this.opts.onPaneLayoutDrag?.(false);
		}
		this.root.removeEventListener(
			"pointerdown",
			this.onPaneAltDragPointerDown,
			true,
		);
		this.root.removeEventListener("pointerdown", this.onRootLeafPointerDown);
		this.opts.followMount?.removeEventListener(
			"pointerdown",
			this.onPaneAltDragPointerDown,
			true,
		);
		this.opts.followMount?.removeEventListener(
			"pointerdown",
			this.onFollowMountPointerDown,
			true,
		);
		this.resizeObs?.disconnect();
		this.resizeObs = null;
		for (const [id, pt] of this.terminals) {
			if (this.floating.get(id)?.follow) this.removeFollowMountLeaf(id);
			try {
				pt.fit.dispose();
				pt.term.dispose();
			} catch {
				/* ignore */
			}
			this.opts.onPaneDisposed(id, pt.sessionId);
		}
		this.terminals.clear();
		this.closingPanes.clear();
		this.root.remove();
		scheduleReclaim();
	}

	private mountTree(): void {
		this.leafGeometryCache = null;
		this.syncRatiosFromDom();
		this.root.replaceChildren();
		const tiledTree = this.pruneFloatingLeaves(this.tree);
		if (tiledTree) {
			const el = this.renderNode(tiledTree);
			this.root.appendChild(el);
		}
		this.prepareFollowMount();
		for (const paneId of this.getFloatingIdsInTreeOrder()) {
			const state = this.floating.get(paneId);
			if (!state) continue;
			// followMount (unlike root) is not cleared below — drop any prior copy.
			if (state.follow) this.removeFollowMountLeaf(paneId);
			const el = this.renderNode({ kind: "leaf", id: paneId });
			el.classList.add("pane-leaf--floating");
			if (state.follow) el.classList.add("pane-leaf--floating-follow");
			const animateFloatingEnter = this.justFloated.delete(paneId);
			el.style.left = `${state.x}px`;
			el.style.top = `${state.y}px`;
			el.style.width = `${state.width}px`;
			el.style.height = `${state.height}px`;
			el.style.zIndex = String(state.z);
			this.floatingMount(state).appendChild(el);
			if (animateFloatingEnter) {
				animateClass(el, "pane-leaf--floating-enter");
			}
		}
		this.wireFocus();
		if (this.opts.applyPaneFocusClasses && this.opts.getGlobalFocusedPaneId) {
			const globalId = this.opts.getGlobalFocusedPaneId();
			if (globalId) this.opts.applyPaneFocusClasses(globalId);
		} else {
			this.updateFocusClass();
		}
		this.opts.onPaneLayout?.();
	}

	private pruneFloatingLeaves(node: PaneNode): PaneNode | null {
		if (node.kind === "leaf") return this.floating.has(node.id) ? null : node;
		const a = this.pruneFloatingLeaves(node.a);
		const b = this.pruneFloatingLeaves(node.b);
		if (!a) return b;
		if (!b) return a;
		return { ...node, a, b };
	}

	private getFloatingIdsInTreeOrder(): string[] {
		const ids: string[] = [];
		collectLeafIds(this.tree, ids);
		return ids.filter((id) => this.floating.has(id));
	}

	private bringFloatingPaneToFront(paneId: string): void {
		const state = this.floating.get(paneId);
		if (!state) return;
		state.z = this.floatingZ++;
		const leaf = this.floatingLeafEl(paneId);
		if (leaf) leaf.style.zIndex = String(state.z);
		this.opts.onPaneReorder?.();
	}

	private wireFocus(): void {
		this.root
			.querySelectorAll<HTMLElement>(".pane-gutter")
			.forEach((gutter) => {
				gutter.addEventListener("pointerdown", (e) => {
					e.preventDefault();
					const splitEl = gutter.closest(".pane-split") as HTMLElement | null;
					if (!splitEl) return;
					const dir = splitEl.dataset.splitDir as "h" | "v" | undefined;
					if (!dir) return;
					this.beginSingleSplitResize(e, splitEl, dir);
				});
			});

		// Float resize handles live in the host root (regular floats) and the
		// follow layer (follow floats) — wire both.
		const resizeMounts = [this.root, this.opts.followMount].filter(
			(m): m is HTMLElement => !!m,
		);
		for (const mount of resizeMounts) {
			mount
				.querySelectorAll<HTMLElement>(".pane-corner-handle")
				.forEach((corner) => {
					const leaf = corner.closest(".pane-leaf") as HTMLElement | null;
					// The follow mount is shared by every live tab host. Only wire
					// handles on leaves this host owns; otherwise a foreign host's
					// follow DOM retains this host's closures and receives its
					// resize handling.
					if (!(leaf && this.ownsLeafElement(leaf))) return;
					corner.addEventListener("pointerdown", (e) => {
						e.preventDefault();
						e.stopPropagation();
						const paneId = leaf.dataset.paneId;
						if (paneId && this.floating.has(paneId)) {
							this.beginFloatingPaneResize(
								leaf,
								paneId,
								e,
								corner.dataset.edgeX as ResizeEdgeX | undefined,
								corner.dataset.edgeY as ResizeEdgeY | undefined,
							);
							return;
						}
						this.beginCornerResize(
							e,
							leaf,
							corner.dataset.edgeX as CornerEdge | undefined,
							corner.dataset.edgeY as CornerEdge | undefined,
						);
					});
				});

			mount
				.querySelectorAll<HTMLElement>(".pane-floating-resize")
				.forEach((edge) => {
					const leaf = edge.closest(".pane-leaf") as HTMLElement | null;
					if (!(leaf && this.ownsLeafElement(leaf))) return;
					edge.addEventListener("pointerdown", (e) => {
						e.preventDefault();
						e.stopPropagation();
						const paneId = leaf.dataset.paneId;
						if (!(paneId && this.floating.has(paneId))) return;
						this.beginFloatingPaneResize(
							leaf,
							paneId,
							e,
							edge.dataset.edgeX as ResizeEdgeX | undefined,
							edge.dataset.edgeY as ResizeEdgeY | undefined,
						);
					});
				});
		}
	}

	/** Ctrl+Alt+primary-button drag from a pane leaf to swap with another pane. */
	private beginPaneSwapDrag(
		leaf: HTMLElement,
		paneId: string,
		e: PointerEvent,
	): void {
		const DragThreshold = 6;
		const startX = e.clientX;
		const startY = e.clientY;
		let preview: HTMLElement | null = null;
		let dropTargetEl: HTMLElement | null = null;
		let active = false;
		const rect0 = leaf.getBoundingClientRect();
		const offsetX = e.clientX - rect0.left;
		const offsetY = e.clientY - rect0.top;

		const clearDropHighlight = (): void => {
			if (dropTargetEl) {
				dropTargetEl.classList.remove("pane-leaf--drop-target");
				dropTargetEl = null;
			}
		};

		const onMove = (ev: PointerEvent): void => {
			if (!active) {
				if (
					Math.hypot(ev.clientX - startX, ev.clientY - startY) < DragThreshold
				)
					return;
				active = true;
				this.paneDragActive = true;
				preview = document.createElement("div");
				preview.className = "pane-drag-preview";
				preview.style.width = `${rect0.width}px`;
				preview.style.height = `${rect0.height}px`;
				preview.style.left = `${rect0.left}px`;
				preview.style.top = `${rect0.top}px`;
				document.body.appendChild(preview);
				leaf.classList.add("pane-leaf--drag-source");
			}
			if (!preview) return;
			preview.style.left = `${ev.clientX - offsetX}px`;
			preview.style.top = `${ev.clientY - offsetY}px`;
			const under = document.elementFromPoint(ev.clientX, ev.clientY);
			const targetLeaf = under?.closest?.(".pane-leaf") as HTMLElement | null;
			if (targetLeaf === dropTargetEl) return;
			clearDropHighlight();
			if (
				targetLeaf &&
				targetLeaf !== leaf &&
				this.root.contains(targetLeaf) &&
				targetLeaf.dataset.paneId &&
				targetLeaf.dataset.paneId !== paneId
			) {
				targetLeaf.classList.add("pane-leaf--drop-target");
				dropTargetEl = targetLeaf;
			}
		};

		const onUp = (ev: PointerEvent): void => {
			window.removeEventListener("pointermove", onMove);
			window.removeEventListener("pointerup", onUp);
			if (preview) preview.remove();
			leaf.classList.remove("pane-leaf--drag-source");
			clearDropHighlight();
			this.paneDragActive = false;
			if (!active) return;
			const under = document.elementFromPoint(ev.clientX, ev.clientY);
			const targetLeaf = under?.closest?.(".pane-leaf") as HTMLElement | null;
			const tid = targetLeaf?.dataset.paneId;
			if (
				tid &&
				tid !== paneId &&
				targetLeaf &&
				this.root.contains(targetLeaf)
			) {
				this.swapPanes(paneId, tid);
			}
		};

		window.addEventListener("pointermove", onMove);
		window.addEventListener("pointerup", onUp, { once: true });
	}

	private beginFloatingPaneMove(
		leaf: HTMLElement,
		paneId: string,
		e: PointerEvent,
	): void {
		const state = this.floating.get(paneId);
		if (!state) return;
		this.paneDragActive = true;
		this.beginLayoutDrag();
		this.bringFloatingPaneToFront(paneId);
		state.width = leaf.offsetWidth || state.width;
		state.height = leaf.offsetHeight || state.height;
		leaf.classList.add("pane-leaf--floating-moving");
		const startX = e.clientX;
		const startY = e.clientY;
		const startLeft = state.x;
		const startTop = state.y;
		const onMove = (ev: PointerEvent): void => {
			const hostRect = this.floatBoundsRect(paneId);
			state.x = Math.max(
				-hostRect.left,
				Math.min(
					startLeft + ev.clientX - startX,
					window.innerWidth - hostRect.left - state.width,
				),
			);
			state.y = Math.max(
				-hostRect.top,
				Math.min(
					startTop + ev.clientY - startY,
					window.innerHeight - hostRect.top - state.height,
				),
			);
			leaf.style.left = `${state.x}px`;
			leaf.style.top = `${state.y}px`;
		};
		const onUp = (): void => {
			window.removeEventListener("pointermove", onMove);
			window.removeEventListener("pointerup", onUp);
			leaf.classList.remove("pane-leaf--floating-moving");
			this.paneDragActive = false;
			this.opts.onPaneReorder?.();
			this.endLayoutDrag(true);
		};
		window.addEventListener("pointermove", onMove);
		window.addEventListener("pointerup", onUp, { once: true });
	}

	private beginFloatingPaneResize(
		leaf: HTMLElement,
		paneId: string,
		e: PointerEvent,
		edgeX: ResizeEdgeX = "none",
		edgeY: ResizeEdgeY = "none",
	): void {
		const state = this.floating.get(paneId);
		if (!state) return;
		const minW = 220;
		const minH = 160;
		this.paneDragActive = true;
		this.beginLayoutDrag();
		this.bringFloatingPaneToFront(paneId);
		leaf.classList.add("pane-leaf--floating-resizing");

		const hostRect = this.floatBoundsRect(paneId);
		const startX = e.clientX;
		const startY = e.clientY;
		const startLeft = leaf.offsetLeft;
		const startTop = leaf.offsetTop;
		const startWidth = leaf.offsetWidth || state.width;
		const startHeight = leaf.offsetHeight || state.height;
		const minLeft = -hostRect.left;
		const minTop = -hostRect.top;
		const maxRight = window.innerWidth - hostRect.left;
		const maxBottom = window.innerHeight - hostRect.top;

		const onMove = (ev: PointerEvent): void => {
			const dx = ev.clientX - startX;
			const dy = ev.clientY - startY;
			let left = startLeft;
			let top = startTop;
			let width = startWidth;
			let height = startHeight;

			if (edgeX === "left") {
				left = Math.max(
					minLeft,
					Math.min(startLeft + dx, startLeft + startWidth - minW),
				);
				width = startWidth + startLeft - left;
			} else if (edgeX === "right") {
				width = Math.max(minW, Math.min(startWidth + dx, maxRight - startLeft));
			}

			if (edgeY === "top") {
				top = Math.max(
					minTop,
					Math.min(startTop + dy, startTop + startHeight - minH),
				);
				height = startHeight + startTop - top;
			} else if (edgeY === "bottom") {
				height = Math.max(
					minH,
					Math.min(startHeight + dy, maxBottom - startTop),
				);
			}

			state.x = left;
			state.y = top;
			state.width = width;
			state.height = height;
			leaf.style.left = `${left}px`;
			leaf.style.top = `${top}px`;
			leaf.style.width = `${width}px`;
			leaf.style.height = `${height}px`;
		};
		const onUp = (): void => {
			window.removeEventListener("pointermove", onMove);
			window.removeEventListener("pointerup", onUp);
			leaf.classList.remove("pane-leaf--floating-resizing");
			this.paneDragActive = false;
			this.opts.onPaneReorder?.();
			this.endLayoutDrag(true);
		};
		window.addEventListener("pointermove", onMove);
		window.addEventListener("pointerup", onUp, { once: true });
	}

	private beginSingleSplitResize(
		e: PointerEvent,
		splitEl: HTMLElement,
		dir: SplitResizeAxis,
	): void {
		this.beginLayoutDrag();
		const start = dir === "h" ? e.clientX : e.clientY;
		const rect = splitEl.getBoundingClientRect();
		const startRatio = Number(splitEl.dataset.ratio ?? "0.5");
		const onMove = (ev: PointerEvent): void => {
			const cur = dir === "h" ? ev.clientX : ev.clientY;
			const delta = cur - start;
			const span = dir === "h" ? rect.width : rect.height;
			this.applySplitRatio(
				splitEl,
				startRatio + delta / Math.max(1, span),
				false,
			);
		};
		const onUp = (): void => {
			window.removeEventListener("pointermove", onMove);
			window.removeEventListener("pointerup", onUp);
			this.endLayoutDrag(true);
		};
		window.addEventListener("pointermove", onMove);
		window.addEventListener("pointerup", onUp, { once: true });
	}

	private beginCornerResize(
		e: PointerEvent,
		leaf: HTMLElement,
		edgeX?: CornerEdge,
		edgeY?: CornerEdge,
	): void {
		const hInfo = edgeX
			? this.findAncestorSplitForLeaf(leaf, "h", edgeX)
			: null;
		const vInfo = edgeY
			? this.findAncestorSplitForLeaf(leaf, "v", edgeY)
			: null;
		if (!(hInfo || vInfo)) return;
		this.beginLayoutDrag();
		const startX = e.clientX;
		const startY = e.clientY;
		const onMove = (ev: PointerEvent): void => {
			if (hInfo) {
				const deltaX = ev.clientX - startX;
				this.applySplitRatio(
					hInfo.splitEl,
					hInfo.startRatio + (deltaX * hInfo.sign) / hInfo.span,
					false,
				);
			}
			if (vInfo) {
				const deltaY = ev.clientY - startY;
				this.applySplitRatio(
					vInfo.splitEl,
					vInfo.startRatio + (deltaY * vInfo.sign) / vInfo.span,
					false,
				);
			}
		};
		const onUp = (): void => {
			window.removeEventListener("pointermove", onMove);
			window.removeEventListener("pointerup", onUp);
			this.endLayoutDrag(true);
		};
		window.addEventListener("pointermove", onMove);
		window.addEventListener("pointerup", onUp, { once: true });
	}

	private findAncestorSplitForLeaf(
		leaf: HTMLElement,
		dir: SplitResizeAxis,
		edge: CornerEdge,
	): AncestorSplitInfo | null {
		let child: HTMLElement = leaf;
		let cur = leaf.parentElement as HTMLElement | null;
		while (cur && cur !== this.root) {
			if (
				cur.classList.contains("pane-split") &&
				cur.dataset.splitDir === dir
			) {
				const cells = cur.querySelectorAll(":scope > :not(.pane-gutter)");
				if (cells.length >= 2) {
					const firstCell = cells[0] as HTMLElement;
					const isFirst = firstCell.contains(child);
					const rect = cur.getBoundingClientRect();
					const span = Math.max(1, dir === "h" ? rect.width : rect.height);
					const growSign = isFirst ? 1 : -1;
					const edgeSign = edge === "right" || edge === "bottom" ? 1 : -1;
					return {
						splitEl: cur,
						dir,
						sign: growSign * edgeSign,
						span,
						startRatio: Number(cur.dataset.ratio ?? "0.5"),
					};
				}
			}
			child = cur;
			cur = cur.parentElement as HTMLElement | null;
		}
		return null;
	}

	private applySplitRatio(
		splitEl: HTMLElement,
		nextRatio: number,
		notify = true,
	): void {
		const next = Math.max(0.15, Math.min(0.85, nextRatio));
		splitEl.dataset.ratio = String(next);
		const cells = splitEl.querySelectorAll(":scope > :not(.pane-gutter)");
		if (cells.length >= 2) {
			(cells[0] as HTMLElement).style.flex = String(next);
			(cells[1] as HTMLElement).style.flex = String(1 - next);
		}
		const path = splitEl.dataset.splitPath;
		if (path !== undefined) {
			this.persistSingleRatio(path, next);
		}
		if (notify) this.opts.onPaneLayout?.();
	}

	private persistSingleRatio(path: string, ratio: number): void {
		if (this.floating.size > 0) return;
		const node = getNodeByPath(this.tree, path);
		if (node.kind !== "split") return;
		this.tree = setNodeByPath(this.tree, path, { ...node, ratio });
	}

	private syncRatiosFromDom(): void {
		const tiled = this.pruneFloatingLeaves(this.tree);
		if (!tiled) return;
		const rootEl = this.root.firstElementChild as HTMLElement | null;
		if (!rootEl) return;
		this.tree = this.syncRatiosWalk(tiled, rootEl, this.tree);
	}

	private syncRatiosWalk(
		pruned: PaneNode,
		el: HTMLElement,
		orig: PaneNode,
	): PaneNode {
		// Floating-only branches are collapsed in the DOM, but retained in the
		// stored tree. Follow the surviving branch before reading its ratio.
		if (orig.kind === "split") {
			if (!this.hasTiledPane(orig.a)) {
				return { ...orig, b: this.syncRatiosWalk(pruned, el, orig.b) };
			}
			if (!this.hasTiledPane(orig.b)) {
				return { ...orig, a: this.syncRatiosWalk(pruned, el, orig.a) };
			}
		}
		if (pruned.kind !== "split" || orig.kind !== "split") return orig;
		if (!el.classList.contains("pane-split")) return orig;
		const ratio = Number(el.dataset.ratio ?? "0.5");
		const cells = el.querySelectorAll<HTMLElement>(
			":scope > :not(.pane-gutter)",
		);
		const cellA = cells[0];
		const cellB = cells[1];
		return {
			...orig,
			ratio,
			a: cellA ? this.syncRatiosWalk(pruned.a, cellA, orig.a) : orig.a,
			b: cellB ? this.syncRatiosWalk(pruned.b, cellB, orig.b) : orig.b,
		};
	}

	private beginLayoutDrag(): void {
		this.layoutDragDepth += 1;
		if (this.layoutDragDepth === 1) {
			this.root.classList.add("pane-host--layout-dragging");
			this.opts.onPaneLayoutDrag?.(true);
		}
	}

	private endLayoutDrag(commitLayout: boolean): void {
		this.layoutDragDepth = Math.max(0, this.layoutDragDepth - 1);
		if (this.layoutDragDepth > 0) return;
		this.leafGeometryCache = null;
		// Keep transition suppression through the layout commit + one frame so
		// flex doesn't ease while xterm reflows (that was a common tear).
		if (commitLayout) {
			// Unsuspend terminal layout first so the fit fires on the very next
			// frame after the handle is dropped, rather than waiting for the
			// drag class to be cleared two frames later (that wait is what made
			// terminals "pause, then fit" on drop). The drag class stays on for
			// one more frame so flex still doesn't ease during the reflow.
			this.opts.onPaneLayoutDrag?.(false);
			this.opts.onPaneLayout?.();
			afterAnimationFrames(() => {
				if (this.layoutDragDepth !== 0) return;
				this.root.classList.remove("pane-host--layout-dragging");
			});
			return;
		}
		this.root.classList.remove("pane-host--layout-dragging");
		this.opts.onPaneLayoutDrag?.(false);
	}

	private applyLeafTheme(
		wrap: HTMLElement,
		paneId: string,
		pt: PaneTerminal,
	): void {
		const cssVars = this.opts.getPaneCssVars?.(paneId);
		if (cssVars) {
			for (const [key, value] of Object.entries(cssVars)) {
				if (key.startsWith("--")) wrap.style.setProperty(key, value);
			}
		}
		pt.term.options.theme = this.opts.getTheme(paneId);
		try {
			pt.term.refresh(0, pt.term.rows - 1);
		} catch {
			/* ignore before first fit */
		}
	}

	private renderNode(node: PaneNode, path = ""): HTMLElement {
		if (node.kind === "leaf") {
			const wrap = document.createElement("div");
			wrap.className = "pane-leaf";
			wrap.dataset.paneId = node.id;
			if (node.id === this.focusedId && !this.opts.applyPaneFocusClasses) {
				wrap.classList.add("pane-leaf--focused");
			}
			for (const [cls, edgeX, edgeY] of [
				["pane-corner-handle--nw", "left", "top"],
				["pane-corner-handle--ne", "right", "top"],
				["pane-corner-handle--sw", "left", "bottom"],
				["pane-corner-handle--se", "right", "bottom"],
			] as const) {
				const corner = document.createElement("div");
				corner.className = `pane-corner-handle ${cls}`;
				corner.dataset.edgeX = edgeX;
				corner.dataset.edgeY = edgeY;
				corner.setAttribute("aria-hidden", "true");
				wrap.appendChild(corner);
			}
			for (const [cls, edgeX, edgeY] of [
				["pane-floating-resize--left", "left", "none"],
				["pane-floating-resize--right", "right", "none"],
				["pane-floating-resize--top", "none", "top"],
				["pane-floating-resize--bottom", "none", "bottom"],
			] as const) {
				const edge = document.createElement("div");
				edge.className = `pane-floating-resize ${cls}`;
				edge.dataset.edgeX = edgeX;
				edge.dataset.edgeY = edgeY;
				edge.setAttribute("aria-hidden", "true");
				wrap.appendChild(edge);
			}

			let pt = this.terminals.get(node.id);
			let isNew = false;
			if (!pt) {
				isNew = true;
				const row = document.createElement("div");
				row.className = "pane-terminal-row";
				const host = document.createElement("div");
				host.className = "pane-terminal-host";
				row.appendChild(host);
				const restoredZoom = this.initialZoomFontSizes?.get(node.id);
				this.initialZoomFontSizes?.delete(node.id);
				const zoomFontSize =
					typeof restoredZoom === "number" &&
					restoredZoom === clampZoomFontSize(restoredZoom)
						? restoredZoom
						: undefined;
				const term = new Terminal({
					allowProposedApi: true,
					allowTransparency: false,
					altClickMovesCursor: this.opts.altClickMovesCursor,
					cursorBlink: this.opts.cursorBlink,
					cursorInactiveStyle: this.opts.cursorInactiveStyle ?? "outline",
					cursorStyle: this.opts.cursorStyle,
					cursorWidth: this.opts.cursorWidth ?? 1,
					cursorTrail: this.opts.cursorTrail,
					cursorTrailDecay: this.opts.cursorTrailDecay,
					cursorTrailStartThreshold: this.opts.cursorTrailStartThreshold,
					cursorTrailColor: this.opts.cursorTrailColor,
					drawBoldTextInBrightColors: this.opts.drawBoldTextInBrightColors,
					fastScrollSensitivity: this.opts.fastScrollSensitivity ?? 5,
					fontFamily: this.opts.fontStack,
					fontSize: zoomFontSize ?? this.opts.fontSize,
					fontWeight: (this.opts.fontWeight ?? "normal") as XtermFontWeight,
					fontWeightBold: (this.opts.fontWeightBold ??
						"bold") as XtermFontWeight,
					letterSpacing: this.opts.letterSpacing ?? 0,
					lineHeight: this.opts.lineHeight ?? 1,
					logLevel: "off",
					minimumContrastRatio: this.opts.minimumContrastRatio ?? 1,
					rescaleOverlappingGlyphs: false,
					scrollOnEraseInDisplay: false,
					scrollSensitivity: this.opts.scrollSensitivity ?? 1,
					smoothScrollDuration: this.opts.smoothScrollDuration,
					// Theme reapplied after onPaneCreated (profile themes may seed there).
					theme: this.opts.getTheme(node.id),
					scrollback: this.opts.scrollbackLines,
					linkHandler: this.opts.linkHandler ?? undefined,
					windowsMode: true,
					vtExtensions: { kittyKeyboard: true },
				} as ITerminalOptions);
				const fit = new FitAddon();
				term.loadAddon(fit);
				// Activates its "15-graphemes" provider on load.
				const graphemes = new UnicodeGraphemesAddon();
				term.loadAddon(graphemes);
				// LigaturesAddon must be loaded after open(); SerializeAddon only for hide/stash.
				term.open(host);
				// Re-hook the persisted PTY association (dismiss→rebuild→summon):
				// reuse the session id from the previous webview so `pty_ensure`
				// re-subscribes the live backend session instead of spawning a
				// fresh shell. When none is recorded (first run, new pane, or a
				// duplicated/closed slot), allocate a fresh session id.
				const persistedSessionId = this.initialSessionIds.get(node.id);
				this.initialSessionIds.delete(node.id);
				pt = {
					term,
					fit,
					host,
					row,
					paneId: node.id,
					sessionId: persistedSessionId || createSessionId(),
					zoomFontSize,
				};
				scheduleLigaturesAddon(pt);
				scheduleImageAddon(pt, this.opts.sideloadOpenconsole);
				this.setTerminal(node.id, pt);
				this.opts.onPaneCreated(node.id, pt);
				scheduleReclaim();
			}
			this.applyLeafTheme(wrap, node.id, pt);
			if (this.closingPanes.has(pt)) wrap.style.pointerEvents = "none";
			wrap.appendChild(pt.row);
			if (this.justTiled.delete(node.id)) {
				animateClass(wrap, "pane-leaf--floating-return");
			}
			if (isNew && !this.opts.suppressEnterAnimation?.()) {
				animateClass(wrap, "pane-leaf--entering");
			}
			return wrap;
		}

		const split = document.createElement("div");
		split.className = `pane-split pane-split--${node.dir}`;
		split.dataset.splitDir = node.dir;
		split.dataset.ratio = String(node.ratio);
		split.dataset.splitPath = path;
		split.style.display = "flex";
		split.style.flex = "1";
		split.style.minHeight = "0";
		split.style.minWidth = "0";
		split.style.flexDirection = node.dir === "h" ? "row" : "column";

		const a = this.renderNode(node.a, `${path}a`);
		a.style.flex = String(node.ratio);
		a.style.minWidth = "0";
		a.style.minHeight = "0";
		const gutter = document.createElement("div");
		gutter.className = `pane-gutter pane-gutter--${node.dir}`;
		gutter.title = "Resize";
		const b = this.renderNode(node.b, `${path}b`);
		b.style.flex = String(1 - node.ratio);
		b.style.minWidth = "0";
		b.style.minHeight = "0";

		split.appendChild(a);
		split.appendChild(gutter);
		split.appendChild(b);
		return split;
	}
}
