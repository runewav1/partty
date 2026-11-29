export function createThemeSwatches(colors: readonly string[]): HTMLElement {
	const palette = document.createElement("span");
	palette.className = "theme-modal-palette";
	palette.setAttribute("aria-hidden", "true");
	for (const color of colors) {
		const swatch = document.createElement("span");
		swatch.className = "theme-modal-swatch";
		swatch.style.backgroundColor = color;
		palette.appendChild(swatch);
	}
	return palette;
}
