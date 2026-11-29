import { animateClass } from "../util/motion";

type NotificationOptions = {
	bodyHtml: string;
	durationMs?: number;
	transparent?: boolean;
	clickLabel?: string;
	onAcknowledge?: () => void;
};

export function createNotificationStack(container: HTMLElement) {
	const pending: { dismiss: () => boolean; acknowledge: () => void }[] = [];

	return {
		get hasPending(): boolean {
			return pending.length > 0;
		},

		show(options: NotificationOptions): () => void {
			const toast = document.createElement("div");
			toast.className = "notification";
			if (options.transparent) toast.classList.add("notification--transparent");
			toast.innerHTML = options.bodyHtml;

			const dismiss = () => {
				const index = pending.indexOf(entry);
				if (index === -1) return false;
				pending.splice(index, 1);
				window.clearTimeout(timer);
				toast.inert = true;
				animateClass(toast, "notification--leaving", () => toast.remove());
				return true;
			};
			const entry = {
				dismiss,
				acknowledge: () => {
					if (dismiss()) options.onAcknowledge?.();
				},
			};
			const timer =
				options.durationMs === undefined
					? undefined
					: window.setTimeout(dismiss, options.durationMs);

			if (options.clickLabel) {
				toast.title = options.clickLabel;
				toast.addEventListener("click", entry.acknowledge);
			}
			pending.push(entry);
			container.prepend(toast);
			return dismiss;
		},

		acknowledgeLatest(): void {
			pending.at(-1)?.acknowledge();
		},

		dismissLatest(): void {
			pending.at(-1)?.dismiss();
		},

		clear(): void {
			for (const entry of pending.slice()) entry.dismiss();
		},
	};
}
