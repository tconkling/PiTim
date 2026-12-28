import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

// Channels of `pi.events`. The edit review extension sends both events, and the modes extension handles them. A handler
// must set its fields before its first `await`, because the sender reads them as soon as `emit` returns.
export const REVIEW_NEEDED_EVENT = "edit-review:is-needed";
export const SET_REVIEW_EVENT = "edit-review:set";

/** Sent before a change is written, to find out whether the user has to review it. */
export interface ReviewNeededEvent {
	// Absolute path of the file.
	filePath: string;
	// Set by the handler.
	isNeeded?: boolean;
}

/** Sent when the user turns the review of edits on or off. */
export interface SetReviewEvent {
	isOn: boolean;
	ctx: ExtensionContext;
	// Set by the handler after it has switched to manual or auto mode.
	isHandled: boolean;
}
