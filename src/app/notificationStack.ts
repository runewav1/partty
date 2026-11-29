import { animateClass } from "../util/motion";

type NotificationOptions = {
	bodyHtml: string;
	durationMs?: number;
	transparent?: boolean;
	actionLabel?: string;
	onAcknowledge?: () => void;
};

export function createNotificationStack(container: HTMLElement) {
	const pending: { acknowledge?: () => void }[] = [];

	return {
		show(options: NotificationOptions): () => void {
			const toast = document.createElement("div");
			toast.className = "notification";
			if (options.transparent) toast.classList.add("notification--transparent");
			if (options.actionLabel) toast.title = options.actionLabel;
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
			const action = options.onAcknowledge;
			const entry = {
				acknowledge: action
					? () => {
							if (dismiss()) action();
						}
					: undefined,
			};
			const timer =
				options.durationMs === undefined
					? undefined
					: window.setTimeout(dismiss, options.durationMs);

			if (entry.acknowledge) toast.addEventListener("click", entry.acknowledge);
			pending.push(entry);
			container.prepend(toast);
			return dismiss;
		},

		acknowledgeLatest(repeat: boolean): boolean {
			const acknowledge = pending.findLast(
				(entry) => entry.acknowledge,
			)?.acknowledge;
			if (!acknowledge) return false;
			if (!repeat) acknowledge();
			return true;
		},
	};
}
