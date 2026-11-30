type FontAccessWindow = Window & {
	queryLocalFonts?: () => Promise<{ family: string }[]>;
};

const FALLBACK_FAMILIES = [
	"Arial",
	"Cascadia Code",
	"Cascadia Mono",
	"Consolas",
	"Courier New",
	"Segoe UI",
];

const CSS_FAMILY_KEYWORDS = new Set([
	"inherit",
	"initial",
	"unset",
	"revert",
	"revert-layer",
	"default",
	"serif",
	"sans-serif",
	"monospace",
	"cursive",
	"fantasy",
	"system-ui",
	"ui-serif",
	"ui-sans-serif",
	"ui-monospace",
	"ui-rounded",
	"emoji",
	"math",
	"fangsong",
]);

const PLAIN_FAMILY = /^[a-z_][\w-]*(?: [a-z_][\w-]*)*$/i;

export function installedFontStack(family: string): string {
	if (
		PLAIN_FAMILY.test(family) &&
		!CSS_FAMILY_KEYWORDS.has(family.toLowerCase())
	)
		return family;
	return `"${CSS.escape(family)}"`;
}

export async function loadLocalFontFamilies(): Promise<readonly string[]> {
	try {
		const fonts = await (window as FontAccessWindow).queryLocalFonts?.();
		const names = new Set(
			fonts?.map((font) => font.family.trim()).filter(Boolean),
		);
		if (names.size) return [...names].sort((a, b) => a.localeCompare(b));
	} catch {
		// The font action still accepts manually entered family names and stacks.
	}
	return FALLBACK_FAMILIES;
}
