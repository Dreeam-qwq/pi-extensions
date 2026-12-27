import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// A host extension, not a second prediction backend.
export default function (pi: ExtensionAPI) {
	pi.events.on("pi-next-prompt:source", query => (globalThis as any)[Symbol.for("test.next-prompt.source")](query));
}
