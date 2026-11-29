import { animateClass } from "../util/motion";

type NotificationOptions = {
	bodyHtml: string;
	durationMs: number;
	transparent: boolean;
	actionLabel: string;
	onAcknowledge: () => void;
};

export function createNotificationStack(container: HTMLElement) {
	const pending: (() => void)[] = [];

	return {
		show(options: NotificationOptions): void {
			const toast = document.createElement("div");
			toast.className = "notification";
			toast.classList.toggle("notification--transparent", options.transparent);
			toast.title = options.actionLabel;
			toast.innerHTML = options.bodyHtml;

			const dismiss = () => {
				const index = pending.indexOf(acknowledge);
				if (index === -1) return false;
				pending.splice(index, 1);
				window.clearTimeout(timer);
				toast.inert = true;
				animateClass(toast, "notification--leaving", () => toast.remove());
				return true;
			};
			const acknowledge = () => {
				if (dismiss()) options.onAcknowledge();
			};
			const timer = window.setTimeout(dismiss, options.durationMs);

			toast.addEventListener("click", acknowledge);
			pending.push(acknowledge);
			container.prepend(toast);
		},

		acknowledgeLatest(repeat: boolean): boolean {
			const acknowledge = pending.at(-1);
			if (!acknowledge) return false;
			if (!repeat) acknowledge();
			return true;
		},
	};
}
